import { isDataEdge } from '../../web/lib/edge-flow.js';

// 只改变排布约束，保留原始调用关系。先排直接调用，再尝试纳入不确定的分派。
// 一旦成环，最后连回上游的一段标成回边，不能让环把整条主链压成同一层。
export function callLevels(nodes, edges) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const ids = [...byId.keys()].sort();
  const links = new Map(ids.map(id => [id, new Set()]));
  const parents = new Map(ids.map(id => [id, new Set()]));
  const callers = new Map(ids.map(id => [id, new Set()]));
  const entries = new Set(nodes.filter(n => n.isTaskEntry || n.taskEntry).map(n => n.id));
  const calls = [], variables = [];
  for (const edge of edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) continue;
    if (isDataEdge(edge)) { variables.push(edge); continue; }
    const unknown = edge.resolution === 'unresolved' || edge.to.startsWith('ext::fnptr::');
    const possible = unknown || edge.resolution === 'possible' || edge.inferred || edge.variantBasis === 'directory' ||
      (edge.kind === 'fnptr' && edge.resolution !== 'exact');
    if (possible) edge.levelEvidence = unknown ? 'unknown' : 'possible';
    callers.get(edge.to).add(edge.from);
    calls.push(edge);
  }
  const reaches = (from, target) => {
    const seen = new Set([from]);
    for (const id of seen) {
      if (id === target) return true;
      for (const next of links.get(id)) seen.add(next);
    }
    return false;
  };
  const add = (a, b) => {
    links.get(a).add(b);
    parents.get(b).add(a);
  };
  // 从入口向外遍历，避免输入顺序恰好把入口边当成回边。
  const outgoing = new Map(ids.map(id => [id, []]));
  for (const edge of calls) outgoing.get(edge.from).push(edge);
  const order = new Set([...entries, ...ids.filter(id => !callers.get(id).size)]);
  for (const id of order) {
    for (const e of outgoing.get(id)) if (!e.levelEvidence) order.add(e.to);
  }
  for (const id of ids) order.add(id);
  for (const possible of [false, true]) for (const id of order) {
    for (const e of outgoing.get(id)) {
      if (!!e.levelEvidence !== possible) continue;
      if (reaches(e.to, id)) e.levelBack = true;
      else add(id, e.to);
    }
  }
  // 变量跟随使用者。不让读写关系倒过来改变函数的深度。
  for (const e of variables) {
    if (byId.get(e.to).kind === 'var' && byId.get(e.from).kind !== 'var' && !reaches(e.to, e.from)) add(e.from, e.to);
  }
  const left = new Map(ids.map(id => [id, parents.get(id).size]));
  const queue = [...order].filter(id => left.get(id) === 0);
  const columns = [];
  for (const id of queue) {
    const node = byId.get(id);
    node.callLevel = Math.max(-1, ...[...parents.get(id)].map(p => byId.get(p).callLevel)) + 1;
    node.levelCallers = callers.get(id).size;
    (columns[node.callLevel] ??= []).push(node);
    for (const child of links.get(id)) {
      left.set(child, left.get(child) - 1);
      if (!left.get(child)) queue.push(child);
    }
  }
  let x = 52;
  const positions = [], row = new Map();
  for (const column of columns) {
    const center = n => {
      const previous = [...parents.get(n.id)].map(id => row.get(id));
      return previous.length ? previous.reduce((sum, y) => sum + y, 0) / previous.length : 0;
    };
    column.sort((a, b) => center(a) - center(b));
    let y = 52;
    for (const node of column) {
      y = Math.max(y, center(node));
      positions.push([node.id, x, y]);
      row.set(node.id, y);
      y += node.h + 44;
    }
    x += Math.max(...column.map(n => n.w)) + 100;
  }
  return positions;
}
