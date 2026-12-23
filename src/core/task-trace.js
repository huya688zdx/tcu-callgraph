import { projectTasks } from './task-periods.js';

import { nodeWorlds, stepWorlds, variantsOf } from './variants.js';

const callKinds = new Set(['direct', 'macro', 'fnptr']);

const isTraced = edge => callKinds.has(edge.kind);
const graphs = new WeakMap();
/** 反向调用边的整数邻接表，按边的取舍规则各存一份。索引重建会换新的 inAdj，旧表随之失效。 */
function reverseCalls(inAdj, accepts = isTraced) {
  if (!graphs.has(inAdj)) graphs.set(inAdj, new Map());
  const saved = graphs.get(inAdj).get(accepts);
  if (saved) return saved;
  const ids = new Map(), names = [], edges = [], callers = [], from = [], to = [];
  const numberOf = id => {
    let at = ids.get(id);
    if (at === undefined) { at = names.length; ids.set(id, at); names.push(id); }
    return at;
  };
  for (const [callee, list] of inAdj) {
    const at = numberOf(callee);
    from[at] = edges.length;
    for (const edge of list) if (accepts(edge)) { edges.push(edge); callers.push(numberOf(edge.from)); }
    to[at] = edges.length;
  }
  const starts = new Int32Array(names.length), ends = new Int32Array(names.length);
  for (let i = 0; i < names.length; i++) { starts[i] = from[i] ?? 0; ends[i] = to[i] ?? 0; }
  const graph = { ids, names, edges, callers: Int32Array.from(callers), starts, ends };
  graphs.get(inAdj).set(accepts, graph);
  return graph;
}

const isCall = edge => edge.kind !== 'var' && !edge.headerReference;
/** 目标函数上方 depth 层以内的调用者，以及通向各任务入口的最短链路上的函数。一次反向搜索覆盖全部目标。 */
export function nearbyCallers(model, targets, depth) {
  const { ids, names, callers, starts, ends } = reverseCalls(model._index.inAdj, isCall);
  // next 记录下一跳；目标自身指向自己，-1 表示走不到。
  const next = new Int32Array(ids.size).fill(-1), level = new Int32Array(ids.size), queue = new Int32Array(ids.size);
  const found = new Set();
  let length = 0;
  for (const id of targets) {
    const at = ids.get(id);
    if (at !== undefined && next[at] === -1) { next[at] = at; queue[length++] = at; }
  }
  for (let i = 0; i < length; i++) {
    const node = queue[i];
    for (let k = starts[node]; k < ends[node]; k++) {
      const caller = callers[k];
      if (next[caller] !== -1) continue;
      next[caller] = node;
      level[caller] = level[node] + 1;
      if (level[caller] <= depth) found.add(names[caller]);
      queue[length++] = caller;
    }
  }
  const taskIds = new Set();
  for (const { id } of projectTasks(model)) {
    let node = ids.get(id) ?? -1;
    if (node < 0 || next[node] === -1 || next[node] === node) continue;
    taskIds.add(id);
    for (; next[node] !== node; node = next[node]) found.add(names[node]);
  }
  return { callers: found, taskIds };
}

/** 公共库函数的上游常有几万个函数。用整数数组记录最短下一跳，比逐个字符串查 Map 快几十倍。 */
function nextHops(inAdj, id) {
  const { ids, edges, callers, starts, ends } = reverseCalls(inAdj);
  const start = ids.get(id), hop = new Int32Array(ids.size).fill(-1);
  if (start === undefined) return { has: other => other === id, get: () => null };
  const TARGET = edges.length, queue = new Int32Array(ids.size);
  hop[start] = TARGET;
  queue[0] = start;
  for (let i = 0, length = 1; i < length; i++) {
    for (let k = starts[queue[i]], end = ends[queue[i]]; k < end; k++) {
      const caller = callers[k];
      if (hop[caller] !== -1) continue;
      hop[caller] = k;
      queue[length++] = caller;
    }
  }
  const at = other => { const n = ids.get(other); return n === undefined ? -1 : hop[n]; };
  return { has: other => at(other) !== -1, get: other => edges[at(other)] ?? null };
}

/** 所有入口共享一次反向广搜；每个调用者仅保留通向目标的一个最短下一跳。 */
function traceCommon(model, id, { offset = 0, limit = 32 } = {}) {
  const { byId, inAdj } = model._index;
  const target = byId.get(id);
  const callable = target && target.kind !== 'var';
  let next = new Map();
  if (callable && !target.headerSymbol) next = nextHops(inAdj, id);
  else if (callable) {
    next.set(id, null);
    const queue = [id];
    for (let i = 0; i < queue.length; i++) {
      const callee = queue[i];
      // 普通函数的宏/指针调用已经按调用点绑定。宏节点自身只接受实际引用它的调用点；
      // 把宏定义的所有可能目标相互拼接，会为不同宏实参虚构调用路径。
      const callers = i === 0 && target.headerSymbol
        ? (model.headerEdges || []).filter(e => e.to === id)
        : inAdj.get(callee) || [];
      for (const edge of callers) {
        if (!callKinds.has(edge.kind) || next.has(edge.from)) continue;
        next.set(edge.from, edge);
        queue.push(edge.from);
      }
    }
  }

  const entries = new Map();
  if (callable) for (const task of projectTasks(model)) {
    if (!next.has(task.id)) continue;
    if (!entries.has(task.id)) entries.set(task.id, { ...task, periods: [] });
    entries.get(task.id).periods.push({ kind: task.kind, us: task.us, source: task.source, evidence: task.evidence });
  }
  const upstreamTasks = Array.from(entries.values()).slice(offset, offset + limit);
  const upstreamChains = upstreamTasks.map(task => {
    const path = [task.id], edges = [];
    for (let edge = next.get(task.id); edge; edge = next.get(edge.to)) {
      const { from, to, line, kind, via, macroDefinitions, cond } = edge;
      edges.push({ from, to, line, kind, via, macroDefinitions, cond,
        ...(edge.resolution ? { resolution: edge.resolution } : {}), ...(edge.inferred ? { inferred: true } : {}),
        edgeKey: `${from}->${to}:${line}` });
      path.push(to);
    }
    return { taskId: task.id, path, edges };
  });
  const nextOffset = offset + upstreamTasks.length < entries.size ? offset + upstreamTasks.length : null;
  return {
    upstreamTasks, upstreamChains, totalTasks: entries.size, nextOffset, traceTruncated: nextOffset !== null,
    traceStatus: !callable ? 'not-callable' : entries.size ? 'found' : 'no-task',
  };
}

/**
 * 所有入口共享一次反向广搜；每个调用者仅保留通向目标的一个最短下一跳。
 * 车型目录互斥，下一跳按世界分别记录：Z144 的调用者不会接到 Z155 的被调者上。
 */
export function traceToTasks(model, id, { offset = 0, limit = 32, worlds } = {}) {
  const { byId, inAdj } = model._index;
  const space = variantsOf(model);
  if (space.none) return traceCommon(model, id, { offset, limit });
  const target = byId.get(id);
  const callable = target && target.kind !== 'var';
  const next = new Map(); // 函数 → [{ worlds, edge, below }]，各项世界互不相交，below 是下一跳所处的世界
  const natural = nodeWorlds(space, target);
  if (callable) {
    const start = worlds === undefined ? natural : worlds & natural || natural;
    const queue = [{ id, worlds: start }];
    next.set(id, [{ worlds: start, edge: null }]);
    for (let i = 0; i < queue.length; i++) {
      const { id: callee, worlds: reached } = queue[i];
      // 普通函数的宏/指针调用已经按调用点绑定。宏节点自身只接受实际引用它的调用点；
      // 把宏定义的所有可能目标相互拼接，会为不同宏实参虚构调用路径。
      const callers = i === 0 && target.headerSymbol
        ? (model.headerEdges || []).filter(e => e.to === id)
        : inAdj.get(callee) || [];
      for (const edge of callers) {
        if (!callKinds.has(edge.kind)) continue;
        const hops = next.get(edge.from) || [];
        const fresh = hops.reduce((mask, hop) => mask & ~hop.worlds, stepWorlds(space, reached, edge, byId.get(edge.from)));
        if (!fresh) continue;
        next.set(edge.from, [...hops, { worlds: fresh, edge, below: reached }]);
        queue.push({ id: edge.from, worlds: fresh });
      }
    }
  }

  const entries = new Map();
  if (callable) for (const task of projectTasks(model)) {
    if (!next.has(task.id)) continue;
    if (!entries.has(task.id)) entries.set(task.id, { ...task, periods: [] });
    entries.get(task.id).periods.push({ kind: task.kind, us: task.us, source: task.source, evidence: task.evidence });
  }
  const upstreamTasks = Array.from(entries.values()).slice(offset, offset + limit);
  const upstreamChains = upstreamTasks.map(task => {
    const path = [task.id], edges = [];
    let hop = next.get(task.id)[0], at = hop.worlds;
    const reached = at === natural ? [] : space.keys(at);
    while (hop.edge) {
      const { edge } = hop, { from, to, line, kind, via, macroDefinitions, cond, variants } = edge;
      edges.push({ from, to, line, kind, via, macroDefinitions, cond, ...(variants ? { variants } : {}),
        ...(edge.resolution ? { resolution: edge.resolution } : {}), ...(edge.inferred ? { inferred: true } : {}),
        edgeKey: `${from}->${to}:${line}` });
      path.push(to);
      hop = next.get(to).find(item => item.worlds & at);
    }
    return { taskId: task.id, path, edges, ...(reached.length ? { variants: reached } : {}) };
  });
  const nextOffset = offset + upstreamTasks.length < entries.size ? offset + upstreamTasks.length : null;
  return {
    upstreamTasks, upstreamChains, totalTasks: entries.size, nextOffset, traceTruncated: nextOffset !== null,
    traceStatus: !callable ? 'not-callable' : entries.size ? 'found' : 'no-task',
  };
}
