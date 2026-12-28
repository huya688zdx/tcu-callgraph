/** 基于 GraphIR 的全局变量与跨函数数据流查询。 */
import { rebuildIndex } from './index.js';
import { taskPeriods } from './task-periods.js';
import { getParser } from './parsers/registry.js';
import { accessesOverlap, applyDataflow, validateDataflow } from './parsers/ir.js';
import { distinguish, nodeWorlds, variantsOf } from './variants.js';

const MAX_VARS = 16;
const MAX_PEERS = 24;
const MAX_NODES = 90;

export async function buildDataflowIndex(model) {
  if (model._df) return model._df;
  if (model._dfPending) return model._dfPending;
  const parser = getParser(model.parserId);
  const analyze = parser?.buildDataflow || getParser('builtin').buildDataflow;
  const pending = Promise.resolve().then(async () => {
    const df = validateDataflow(await analyze.call(parser, model));
    if (!parser || parser.id === 'builtin' || parser.buildDataflow) {
      applyDataflow(model, df);
      rebuildIndex(model);
    }
    model._df = df;
    return df;
  });
  model._dfPending = pending;
  try {
    return await pending;
  } finally {
    model._dfPending = null;
  }
}

const fnNodeOf = (model, id) => {
  const n = model._index.byId.get(id);
  if (!n) return null;
  const { bodyTokens, ...rest } = n;
  return { ...rest, kind: rest.kind === 'var' ? 'var' : 'fn', ...distinguish(model, n) };
};

/**
 * 查询函数或全局变量的数据流关系
 * @param {object} model
 * @param {string} fnId 函数或变量的节点 id
 * @param {'out'|'in'|'both'} dir out=它的写影响到谁；in=谁的状态影响它
 */
export async function dataflowFor(model, fnId, dir = 'out') {
  const idx = await buildDataflowIndex(model);
  const fn = model._index.byId.get(fnId);
  if (!fn) throw new Error('函数或变量不存在');
  const variable = idx.byId.get(fnId);
  const acc = idx.fnAccess.get(fnId);
  if (!acc && !variable) return { ok: true, fn: { id: fn.id, name: fn.name }, vars: [], nodes: [], edges: [], empty: true };

  const nodes = new Map();
  const edges = [];
  const vars = [];
  const seenEdge = new Set();
  const addNode = (n) => {
    if (!n || nodes.has(n.id)) return;
    nodes.set(n.id, n);
  };
  addNode(fnNodeOf(model, fnId));

  const pushEdge = (from, to, kind, via, rec) => {
    const k = `${from}|${to}|${kind}|${via}`;
    if (seenEdge.has(k)) return;
    seenEdge.add(k);
    edges.push({ from, to, kind, via, line: firstLine(rec), callee: via, df: true,
      ...(!rec?.whole && rec?.fields.size ? { fields: [...rec.fields] } : {}) });
  };

  const labels = ({ variant, place } = {}) => ({ ...(variant === undefined ? {} : { variant }), ...(place ? { place } : {}) });
  const firstLine = (rec) => (rec && rec.lines.size ? Math.min(...rec.lines) : 0);

  const periods = taskPeriods(model);
  // 经公共变量连起来的两端也要能出现在同一个车型里。
  const space = variantsOf(model), here = nodeWorlds(space, variable || fn);
  const coexists = id => space.none || (model._index.byId.has(id) && (nodeWorlds(space, model._index.byId.get(id)) & here) !== 0n);
  const emitVar = (varId, rec, mode) => {
    const def = idx.byId.get(varId);
    if (!def) return null;
    const writes = mode === 'write';
    const related = writing => [...(writing ? idx.writers : idx.readers).get(varId) || []]
      .filter(id => id !== fnId && coexists(id) &&
        accessesOverlap(def, rec, idx.fnAccess.get(id)?.[writing ? 'writes' : 'reads'].get(varId)));
    const peers = related(!writes);
    const list = peers.slice(0, MAX_PEERS);
    if (!list.length) return null;

    addNode({
      id: def.id,
      name: def.name,
      kind: 'var',
      file: def.file,
      line: def.line,
      typeText: def.typeText,
      isStatic: def.isStatic,
      isConst: def.isConst,
      params: [],
      dfVar: true,
    });

    const entry = {
      fnTaskPeriods: periods.get(fnId) || [],
      id: def.id,
      name: def.name,
      typeText: def.typeText,
      file: def.file,
      line: def.line,
      mode,
      fields: [...(rec?.fields || [])],
      indirect: !!rec?.indirect,
      peers: [],
      // 和它一样写入（或读取）这个变量的还有几个函数：只看它自己这一侧，会以为只有它在写
      others: related(writes).length,
      truncated: peers.length > list.length,
    };

    if (mode === 'write') {
      pushEdge(fnId, def.id, 'df-write', def.name, rec);
      for (const peer of list) {
        const pn = fnNodeOf(model, peer);
        if (pn) addNode(pn);
        pushEdge(def.id, peer, 'df-read', def.name, idx.fnAccess.get(peer)?.reads.get(varId));
        entry.peers.push({ id: peer, name: pn?.name || peer, file: pn?.file || '', ...labels(pn), taskPeriods: periods.get(peer) || [] });
      }
    } else {
      for (const peer of list) {
        const pn = fnNodeOf(model, peer);
        if (pn) addNode(pn);
        pushEdge(peer, def.id, 'df-write', def.name, idx.fnAccess.get(peer)?.writes.get(varId));
        entry.peers.push({ id: peer, name: pn?.name || peer, file: pn?.file || '', ...labels(pn), taskPeriods: periods.get(peer) || [] });
      }
      pushEdge(def.id, fnId, 'df-read', def.name, rec);
    }
    return entry;
  };

  const wantOut = dir === 'out' || dir === 'both';
  const wantIn = dir === 'in' || dir === 'both';

  if (variable) {
    let truncated = false;
    for (const [enabled, access, kind] of [[wantIn, idx.writers, 'df-write'], [wantOut, idx.readers, 'df-read']]) {
      if (!enabled) continue;
      const writers = kind === 'df-write';
      const ids = access.get(fnId) || new Set();
      const peers = [];
      for (const id of ids) {
        if (peers.length >= MAX_PEERS) { truncated = true; break; }
        const peer = fnNodeOf(model, id);
        if (!peer) continue;
        addNode(peer);
        const rec = idx.fnAccess.get(id)?.[writers ? 'writes' : 'reads'].get(fnId);
        pushEdge(writers ? id : fnId, writers ? fnId : id, kind, variable.name, rec);
        peers.push({ id, name: peer.name, file: peer.file, ...labels(peer), taskPeriods: periods.get(id) || [] });
      }
      if (peers.length) vars.push({ id: fnId, name: fn.name, mode: writers ? 'write' : 'read', peers });
    }
    return { ok: true, fn: { id: fn.id, name: fn.name, file: fn.file, line: fn.line, ...distinguish(model, fn) }, dir, vars,
      nodes: [...nodes.values()], edges, writes: idx.writers.get(fnId)?.size || 0,
      reads: idx.readers.get(fnId)?.size || 0, truncated };
  }

  let truncated = false;
  if (wantOut) {
    for (const [varId, rec] of acc.writes) {
      if (vars.length >= MAX_VARS) { truncated = true; break; }
      const e = emitVar(varId, rec, 'write');
      if (e) vars.push(e);
    }
  }
  if (wantIn) {
    for (const [varId, rec] of acc.reads) {
      if (vars.length >= MAX_VARS) { truncated = true; break; }
      const e = emitVar(varId, rec, 'read');
      if (e) vars.push(e);
    }
  }

  // 节点上限：超出时截断，保留被分析函数本身
  let list = [...nodes.values()];
  if (list.length > MAX_NODES) {
    list = list.slice(0, MAX_NODES);
    truncated = true;
  }
  const keep = new Set(list.map((n) => n.id));

  return {
    ok: true,
    fn: { id: fn.id, name: fn.name, file: fn.file, line: fn.line, ...distinguish(model, fn) },
    dir,
    vars,
    nodes: list,
    edges: edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
    writes: acc.writes.size,
    reads: acc.reads.size,
    truncated,
  };
}

/** 从当前工程、同一版本的查询行生成模型证据。显式选中行不受摘要截取影响。 */
export function dataflowAttachment(flow, dir, focus) {
  const targetId = flow.fn.id;
  const vars = new Map(), writers = new Set(), readers = new Set(), edges = [];
  let focused = null;
  for (const v of flow.vars) {
    if (v.id.length > 200) continue;
    if (vars.size < 12) vars.set(v.id, { id: v.id, name: v.name.slice(0, 120) });
    const tag = v.version ? '[' + v.version + '] ' : '';
    for (const peer of v.peers) {
      if (peer.id.length > 200) continue;
      // 变量根的一行只有一次访问。函数根的一行经变量连接写者与读者。
      const rootFunction = v.id === targetId ? null : targetId;
      const peerWrites = rootFunction ? v.mode === 'read' : v.mode === 'write';
      const writer = peerWrites ? peer.id : rootFunction;
      const reader = peerWrites ? rootFunction : peer.id;
      const path = tag + [writer, v.id, reader].filter(Boolean).join(' → ');
      if (writer && writers.size < 10) writers.add(tag + writer);
      if (reader && readers.size < 10) readers.add(tag + reader);
      if (edges.length < 16) edges.push(path);
      if (focus?.varId === v.id && focus.peerId === peer.id && focus.mode === v.mode &&
          (focus.version ?? null) === (v.version ?? null)) {
        focused = { varId: v.id, peerId: peer.id, mode: v.mode, version: v.version, path };
      }
    }
  }
  if (focus != null && !focused) return null;
  return { kind: 'dataflow', targetId, targetName: flow.fn.name.slice(0, 120), dir, vars: [...vars.values()],
    writers: [...writers], readers: [...readers], edges, focused };
}

/**
 * 全工程的全局变量 / 常量清单（供右侧面板勾选）
 * 与 sharedVariables 不同：不过滤「有没有跨函数共享」，常量、只在单个函数里用到的也算
 */
export async function listGlobals(model) {
  const idx = await buildDataflowIndex(model);
  const nameOf = (id) => model._index.byId.get(id)?.name || id;
  return idx.defs
    .map((d) => ({
      id: d.id,
      ...distinguish(model, { ...d, kind: 'var' }),
      name: d.name,
      typeText: d.typeText,
      file: d.file,
      line: d.line,
      isConst: d.isConst,
      isStatic: d.isStatic,
      writers: [...(idx.writers.get(d.id) || [])].map((id) => ({ id, name: nameOf(id) })),
      readers: [...(idx.readers.get(d.id) || [])].map((id) => ({ id, name: nameOf(id) })),
    }))
    .sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
}

/** 全局共享变量清单（供报告/统计用） */
export async function sharedVariables(model) {
  const idx = await buildDataflowIndex(model);
  const space = variantsOf(model), worlds = id => nodeWorlds(space, model._index.byId.get(id));
  const out = [];
  for (const def of idx.defs) {
    const w = idx.writers.get(def.id) || new Set();
    const r = idx.readers.get(def.id) || new Set();
    if (!w.size && !r.size) continue;
    const crossFn = [...w].some(id => [...r].some(rid => rid !== id && (worlds(rid) & worlds(id)) &&
      accessesOverlap(def, idx.fnAccess.get(id)?.writes.get(def.id), idx.fnAccess.get(rid)?.reads.get(def.id))));
    if (!crossFn) continue;
    out.push({
      id: def.id,
      name: def.name,
      typeText: def.typeText,
      file: def.file,
      line: def.line,
      isConst: def.isConst,
      writers: [...w].map((id) => model._index.byId.get(id)?.name || id),
      readers: [...r].map((id) => model._index.byId.get(id)?.name || id),
    });
  }
  return out.sort((a, b) => b.readers.length + b.writers.length - (a.readers.length + a.writers.length));
}
