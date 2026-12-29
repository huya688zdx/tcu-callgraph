import { accessesOverlap } from './parsers/ir.js';
import { nodeWorlds, variantsOf } from './variants.js';

const DEFAULT_MAX_PEERS_PER_VAR = 12;
const DEFAULT_MAX_TOTAL_PEERS = 24;

/**
 * 收集目标函数/变量涉及的全局变量跨函数读写关系。
 * - 有 comparison（Git 差分）时保留新增边、受影响链和改动函数（含读端改动/写端仅改条件）的跨函数连接；
 * - 无 comparison（普通入图显式开启数据流）时直接从种子函数出发补齐读写对端；
 * - 对非显式选中的高频全局变量做单变量与全局外部对端扇出上限保护。
 */
function collectDataflow({
  target,
  live,
  comparison = null,
  fnIds,
  varIds,
  visible,
  worlds,
  maxPeersPerVar = DEFAULT_MAX_PEERS_PER_VAR,
  maxTotalPeers = DEFAULT_MAX_TOTAL_PEERS,
}) {
  const df = target?._df;
  const dataflow = [], newlyReferencedVars = [];
  let truncated = false;
  if (!df) return { dataflow, newlyReferencedVars, truncated };
  const current = live?._df ?? df, space = variantsOf(target);
  const selected = new Set(fnIds), selectedVars = new Set(varIds);
  const variables = new Set(selectedVars), additions = new Map();
  const hasDirectVarImpact = new Set();
  const masks = new Map();
  const currentNode = id => (live ?? target)._index.byId.has(id) && target._index.byId.has(id);
  const mask = id => {
    if (!masks.has(id)) masks.set(id, (!visible || visible(id)) && currentNode(id)
      ? nodeWorlds(space, target._index.byId.get(id)) & (worlds ?? space.all) : 0n);
    return masks.get(id);
  };
  for (const fn of selected) {
    if (!mask(fn)) continue;
    const access = df.fnAccess.get(fn);
    if (!access) continue;
    for (const id of access.reads.keys()) variables.add(id);
    for (const id of access.writes.keys()) variables.add(id);
    if (!comparison) continue;
    for (const edge of comparison.model._index.outAdj.get(fn) || []) {
      if (edge.kind !== 'var' || edge.change !== 'added') continue;
      hasDirectVarImpact.add(fn);
      if (!additions.has(edge.to)) additions.set(edge.to, new Map());
      additions.get(edge.to).set(fn, edge.via);
    }
  }
  if (comparison) {
    for (const node of comparison.model._index.byId.values()) {
      if (node.kind !== 'var' || !node.impactChainIds?.length) continue;
      for (const seed of node.impactChainIds) {
        if (selected.has(seed)) hasDirectVarImpact.add(seed);
      }
    }
  }
  const isChanged = fn => !comparison || ['modified', 'added'].includes(comparison.model._index.byId.get(fn)?.change);

  const externalPeersSeen = new Set();
  for (const id of variables) {
    const def = df.byId.get(id);
    if (!def || !mask(id) || !current.byId.has(id)) continue;
    const changed = comparison?.model._index.byId.get(id);
    const added = additions.get(id);
    const definition = changed?.change === 'added' || changed?.change === 'modified';
    const impacted = Boolean(changed?.impactChainIds?.some(seed => selected.has(seed) || selectedVars.has(seed)));
    const access = (fn, kind) => df.fnAccess.get(fn)?.[kind].get(id);
    const eligible = (fn, kind) => (mask(fn) & mask(id)) && current.fnAccess.get(fn)?.[kind].has(id);
    const connects = (writer, reader) => writer !== reader && (mask(writer) & mask(reader) & mask(id)) &&
      accessesOverlap(def, access(writer, 'writes'), access(reader, 'reads')) &&
      (current === df || accessesOverlap(current.byId.get(id), current.fnAccess.get(writer).writes.get(id),
        current.fnAccess.get(reader).reads.get(id)));
    const allWriters = [...(df.writers.get(id) || [])].filter(fn => eligible(fn, 'writes')).sort();
    const allReaders = [...(df.readers.get(id) || [])].filter(fn => eligible(fn, 'reads')).sort();
    const pickedReaders = allReaders.filter(fn => selected.has(fn));
    const writers = new Set(), readers = new Set();
    if (selectedVars.has(id)) {
      // 变量本身是用户选择的变更点，保留所有直接读写者，单边读或写也要显示。
      for (const fn of allWriters) writers.add(fn);
      for (const fn of allReaders) readers.add(fn);
    } else {
      // 只从所选端点出发，避免对高频全局变量的全部读写者两两配对。
      for (const writer of allWriters) {
        if (!selected.has(writer)) continue;
        // 写端新增边/命中影响链时按精确结果扩展；若写端函数自身修改但未命中直接变量差分，仅在存在跨函数对端时补齐。
        const directExpand = Boolean(added?.has(writer) || impacted);
        const expand = Boolean(!comparison || directExpand || (isChanged(writer) && !hasDirectVarImpact.has(writer)));
        if (definition || directExpand) writers.add(writer);
        for (const reader of expand ? allReaders : pickedReaders) {
          if (!connects(writer, reader)) continue;
          writers.add(writer);
          readers.add(reader);
        }
      }
      for (const reader of pickedReaders) {
        // 读端函数改动（如阈值/分支调整）时，反向补齐写入该既存全局变量的对端函数；无对端的孤立变量不塞入画布。
        const directExpand = Boolean(added?.has(reader) || impacted);
        const expand = Boolean(!comparison || directExpand || isChanged(reader));
        if (definition || added?.has(reader)) readers.add(reader);
        if (!expand) continue;
        for (const writer of allWriters) {
          if (!connects(writer, reader)) continue;
          writers.add(writer);
          readers.add(reader);
        }
      }
      // 扇出保护：单变量外部对端超上限时跳过该变量的外部扇出，仅保留已选函数之间的连接。
      const candidatePeers = [...new Set([...writers, ...readers].filter(fn => !selected.has(fn)))].sort();
      if (candidatePeers.length > maxPeersPerVar) {
        truncated = true;
        const drop = new Set(candidatePeers);
        for (const fn of drop) {
          writers.delete(fn);
          readers.delete(fn);
        }
        // 放弃外部扇出后，若没有已选内部的真实连接且非定义/新增访问，不保留孤立端点。
        if (!definition && !added?.size) {
          const hasInternalPair = [...writers].some(w => [...readers].some(r => connects(w, r)));
          if (!hasInternalPair) {
            writers.clear();
            readers.clear();
          }
        }
      } else {
        const newPeers = candidatePeers.filter(fn => !externalPeersSeen.has(fn));
        const remaining = Math.max(0, maxTotalPeers - externalPeersSeen.size);
        if (newPeers.length > remaining) {
          truncated = true;
          const allowed = new Set([...externalPeersSeen, ...newPeers.slice(0, remaining)]);
          for (const fn of candidatePeers) {
            if (allowed.has(fn)) continue;
            writers.delete(fn);
            readers.delete(fn);
          }
        }
        for (const fn of candidatePeers) {
          if (writers.has(fn) || readers.has(fn)) externalPeersSeen.add(fn);
        }
      }
    }
    if (!writers.size && !readers.size) continue;
    const { name, file, line } = def;
    dataflow.push({ id, name, file, line, writers: [...writers], readers: [...readers] });
    if (added) {
      const usedBy = [...added.keys()].filter(fn => writers.has(fn) || readers.has(fn));
      if (usedBy.length) newlyReferencedVars.push({ id, name, file, line,
        via: new Set(usedBy.map(fn => added.get(fn))).size > 1 ? '读写' : added.get(usedBy[0]), usedBy,
        writers: [...writers].filter(fn => !selected.has(fn)).slice(0, 6) });
    }
  }
  return { dataflow, newlyReferencedVars, truncated };
}

/**
 * 在目标版本里找改动点之间的读写关系。可编辑画布还要确认当前版本保留了相同的访问。
 * 变量是否要显示和定义是否被改动是两个独立判断。
 */
export function gitDataflow(comparison, fnIds, varIds, opts = {}) {
  const target = comparison?.afterModel;
  if (!target?._df) return { dataflow: [], newlyReferencedVars: [], truncated: false };
  return collectDataflow({ target, comparison, fnIds, varIds, ...opts });
}

/** 在当前工程模型中直接按种子函数/变量收集跨函数全局变量读写关系。 */
export function modelDataflow(model, fnIds, varIds, opts = {}) {
  if (!model?._df) return { dataflow: [], newlyReferencedVars: [], truncated: false };
  return collectDataflow({ target: model, live: model, comparison: null, fnIds, varIds, ...opts });
}

/** 分组以读写两端为准，同一中间函数可以把两段数据流串在一起。 */
export function flowForGroup(dataflow, fnIds, varIds) {
  const functions = new Set(fnIds), variables = new Set(varIds);
  return dataflow.filter(v => variables.has(v.id) || v.writers.some(id => functions.has(id)) || v.readers.some(id => functions.has(id)));
}
