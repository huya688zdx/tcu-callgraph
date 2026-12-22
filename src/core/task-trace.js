import { projectTasks } from './task-periods.js';
import { nodeWorlds, stepWorlds, variantsOf } from './variants.js';

const callKinds = new Set(['direct', 'macro', 'fnptr']);

/**
 * 所有入口共享一次反向广搜；每个调用者仅保留通向目标的一个最短下一跳。
 * 车型目录互斥，下一跳按世界分别记录：Z144 的调用者不会接到 Z155 的被调者上。
 */
export function traceToTasks(model, id, { offset = 0, limit = 32, worlds } = {}) {
  const { byId, inAdj } = model._index;
  const space = variantsOf(model);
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
        ...(edge.ambiguous ? { ambiguous: true } : {}),
        edgeKey: `${from}->${to}:${line}` });
      path.push(to);
      if (edge.foreign) at = hop.below;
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
