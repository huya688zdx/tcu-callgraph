import { accessesOverlap } from './parsers/ir.js';
import { nodeWorlds, variantsOf } from './variants.js';

/**
 * 在目标版本里找改动点之间的读写关系。可编辑画布还要确认当前版本保留了相同的访问。
 * 变量是否要显示和定义是否被改动是两个独立判断。
 */
export function gitDataflow(comparison, fnIds, varIds, { live, visible, worlds } = {}) {
  const target = comparison?.afterModel, df = target?._df;
  const dataflow = [], newlyReferencedVars = [];
  if (!df) return { dataflow, newlyReferencedVars };
  const current = live?._df ?? df, space = variantsOf(target);
  const selected = new Set(fnIds), selectedVars = new Set(varIds);
  const variables = new Set(selectedVars), additions = new Map();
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
    for (const edge of comparison.model._index.outAdj.get(fn) || []) {
      if (edge.kind !== 'var' || edge.change !== 'added') continue;
      if (!additions.has(edge.to)) additions.set(edge.to, new Map());
      additions.get(edge.to).set(fn, edge.via);
    }
  }

  for (const id of variables) {
    const def = df.byId.get(id);
    if (!def || !mask(id) || !current.byId.has(id)) continue;
    const changed = comparison.model._index.byId.get(id);
    const added = additions.get(id);
    const definition = changed?.change === 'added' || changed?.change === 'modified';
    const impacted = changed?.impactChainIds?.some(seed => selected.has(seed) || selectedVars.has(seed));
    const access = (fn, kind) => df.fnAccess.get(fn)?.[kind].get(id);
    const eligible = (fn, kind) => (mask(fn) & mask(id)) && current.fnAccess.get(fn)?.[kind].has(id);
    const connects = (writer, reader) => writer !== reader && (mask(writer) & mask(reader) & mask(id)) &&
      accessesOverlap(def, access(writer, 'writes'), access(reader, 'reads')) &&
      (current === df || accessesOverlap(current.byId.get(id), current.fnAccess.get(writer).writes.get(id),
        current.fnAccess.get(reader).reads.get(id)));
    const allWriters = [...(df.writers.get(id) || [])].filter(fn => eligible(fn, 'writes'));
    const allReaders = [...(df.readers.get(id) || [])].filter(fn => eligible(fn, 'reads'));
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
        const expand = added?.has(writer) || impacted;
        if (definition || expand) writers.add(writer);
        for (const reader of expand ? allReaders : pickedReaders) {
          if (!connects(writer, reader)) continue;
          writers.add(writer);
          readers.add(reader);
        }
      }
      for (const reader of pickedReaders) {
        if (definition || added?.has(reader)) readers.add(reader);
        if (!added?.has(reader) && !impacted) continue;
        for (const writer of allWriters) {
          if (!connects(writer, reader)) continue;
          writers.add(writer);
          readers.add(reader);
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
  return { dataflow, newlyReferencedVars };
}

/** 分组以读写两端为准，同一中间函数可以把两段数据流串在一起。 */
export function flowForGroup(dataflow, fnIds, varIds) {
  const functions = new Set(fnIds), variables = new Set(varIds);
  return dataflow.filter(v => variables.has(v.id) || v.writers.some(id => functions.has(id)) || v.readers.some(id => functions.has(id)));
}
