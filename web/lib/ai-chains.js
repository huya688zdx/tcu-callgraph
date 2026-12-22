/**
 * 一条回答里的全部链路合成几张图。只算数据，不碰页面。
 *
 * 服务端按「一次追踪」「一对读写」「一条边」分开送来，同一处会出现好几次。这里合起来：
 * 连在一起的调用是一张，每个变量的读写是一张，经过几个变量的数据路径是一张；一条边只画一次。
 * 旧对话没有调用行号、也没有版本标记，缺的写明没有记录，不去猜。
 */

export const isVar = id => id.startsWith('var::');
const pairOf = (from, to) => `${from}->${to}`;
const VERSION = /^\[(before|after)\]\s*/;

/** 一条链路在画布上是哪些边。带行号的是确切的调用位置；旧对话只有两端。 */
export function chainEdgeKeys(chain, nodeIds) {
  if (chain.edgeKeys?.length) return chain.edgeKeys;
  // 旧版单边导览卡把完整调用点键存在 id 中，其他旧链路只保留了端点。
  if (chain.id?.startsWith('pres_edge:')) return [chain.id.slice('pres_edge:'.length)];
  // 画布上的读写都从函数指向变量。
  return nodeIds.slice(1).map((to, i) => (isVar(nodeIds[i]) ? pairOf(to, nodeIds[i]) : pairOf(nodeIds[i], to)));
}

/** 相连的调用归到一起。 */
function connected(edges) {
  const group = new Map();
  const rootOf = (id) => { let at = id; while (group.get(at) !== at) at = group.get(at); return at; };
  for (const { from, to } of edges) {
    for (const id of [from, to]) if (!group.has(id)) group.set(id, id);
    const [a, b] = [rootOf(from), rootOf(to)];
    if (a !== b) group.set(b, a);
  }
  const parts = new Map();
  for (const edge of edges) {
    const root = rootOf(edge.from);
    if (!parts.has(root)) parts.set(root, []);
    parts.get(root).push(edge);
  }
  return [...parts.values()];
}

const same = (paths, at) => (paths.every(path => path.ids.at(at) === paths[0].ids.at(at)) ? paths[0].ids.at(at) : null);
/** 从起点一路写到终点最多写这么多条；再多由图和「查看全部」说明。 */
const MAX_PATHS = 200;

function callDrawing(edges, given, whole) {
  const out = new Map(), into = new Set(edges.map(edge => edge.to));
  for (const edge of edges) { if (!out.has(edge.from)) out.set(edge.from, []); out.get(edge.from).push(edge); }
  for (const list of out.values()) list.sort((a, b) => (a.lines[0] || Infinity) - (b.lines[0] || Infinity));
  const nodes = [...new Set(edges.flatMap(edge => [edge.from, edge.to]))], roots = nodes.filter(id => !into.has(id));

  // 逐层的行。被几处调用的函数只展开一次，别处写明「见上」；绕回来的调用标成循环。
  const rows = [], drawn = new Set();
  const walk = (id, depth, parent, edge, trail) => {
    const again = drawn.has(id), at = rows.length;
    rows.push({ id, depth, parent, edge, ...(again && { again: true, loop: trail.includes(id) }) });
    if (again) return;
    drawn.add(id);
    const next = out.get(id) || [];
    for (const call of next) walk(call.to, depth + (next.length > 1 ? 1 : 0), at, call, [...trail, id]);
  };
  for (const id of roots) walk(id, 0, null, null, []);
  for (const id of nodes) if (!drawn.has(id)) walk(id, 0, null, null, []); // 只剩循环，没有起点

  // 送来的如果是一段一段的，就从起点接到终点。whole 表示每条都已经是完整的。
  let paths = given, cut = false;
  if (!given.length || (!whole && given.some(path => (roots.length && !roots.includes(path.ids[0])) || out.has(path.ids.at(-1))))) {
    paths = [];
    const go = (ids, possible) => {
      if (paths.length >= MAX_PATHS) { cut = true; return; }
      const next = (out.get(ids.at(-1)) || []).filter(edge => !ids.includes(edge.to));
      if (!next.length) { if (ids.length > 1) paths.push({ ids, possible }); return; }
      for (const edge of next) go([...ids, edge.to], possible || edge.possible);
    };
    for (const id of roots.length ? roots : nodes.slice(0, 1)) go([id], false);
  }
  const byPair = new Map(edges.map(edge => [pairOf(edge.from, edge.to), edge]));
  for (const path of paths) path.edgeKeys = path.ids.slice(1).flatMap((to, i) => byPair.get(pairOf(path.ids[i], to))?.keys || []);
  return { kind: 'call', nodes: rows.filter(row => !row.again).map(row => row.id), rows, paths, cut, edgeKeys: edges.flatMap(edge => edge.keys), sink: same(paths, -1), source: same(paths, 0) };
}

function drawingsOfVersion(chains, extraKeys, whole) {
  const calls = new Map(), access = new Map(), flows = new Map(), given = new Map();
  const call = (from, to, key, possible) => {
    const pair = pairOf(from, to);
    if (!calls.has(pair)) calls.set(pair, { from, to, lines: [], keys: [], possible: null });
    const edge = calls.get(pair), line = Number(/:(\d+)$/.exec(key)?.[1]) || 0;
    if (!edge.keys.includes(key)) edge.keys.push(key);
    if (line && !edge.lines.includes(line)) edge.lines.push(line);
    // 有一次来自确定的调用，就不再是候选；不知道是哪一段的（null）不下结论，由整条路径说明。
    edge.possible = possible === null ? edge.possible : edge.possible === null ? possible : edge.possible && possible;
  };
  const use = (variable, role, fn, key) => {
    if (!access.has(variable)) access.set(variable, { writers: [], readers: [], keys: [] });
    const entry = access.get(variable);
    if (!entry[role].includes(fn)) entry[role].push(fn);
    if (!entry.keys.includes(key)) entry.keys.push(key);
  };
  const keyFor = (keys, from, to) => keys.filter(key => key === pairOf(from, to) || key.startsWith(pairOf(from, to) + ':'));

  for (const chain of chains) {
    const ids = chain.steps.map(step => step.id), vars = new Set(ids.filter(isVar)), keys = chainEdgeKeys(chain, ids);
    const told = ids.length === 2 || chain.steps.some(step => step.edgeKind === 'possible');
    if (vars.size > 1 || (vars.size && ids.length > 3)) {
      const ends = pairOf(ids[0], ids.at(-1));
      if (!flows.has(ends)) flows.set(ends, []);
      flows.get(ends).push({ ids, edgeKeys: keys, possible: false, vars });
      continue;
    }
    if (!vars.size && ids.length > 1 && !given.has(ids.join())) given.set(ids.join(), { ids, possible: chain.possible === true });
    ids.slice(1).forEach((to, i) => {
      const from = ids[i];
      if (isVar(to) || isVar(from)) {
        const [variable, role, fn] = isVar(to) ? [to, 'writers', from] : [from, 'readers', to];
        use(variable, role, fn, keyFor(keys, fn, variable)[0] || pairOf(fn, variable));
        return;
      }
      const possible = chain.steps[i + 1].edgeKind === 'possible' || (ids.length === 2 && chain.possible === true) || (chain.possible && !told ? null : false);
      for (const key of keyFor(keys, from, to).length ? keyFor(keys, from, to) : [pairOf(from, to)]) call(from, to, key, possible);
    });
  }
  // 两个函数之间只经过一个变量，写成这个变量的读写就够了。
  for (const [ends, paths] of flows) {
    if (new Set(paths.flatMap(path => [...path.vars])).size > 1) continue;
    flows.delete(ends);
    for (const { ids } of paths) ids.slice(1).forEach((to, i) => use(isVar(to) ? to : ids[i], isVar(to) ? 'writers' : 'readers', isVar(to) ? ids[i] : to, pairOf(isVar(to) ? ids[i] : to, isVar(to) ? to : ids[i])));
  }
  // 导览里的边比单独送来的多，同一张图里补全；读写的方向在边上看不出来，不补。
  for (const key of extraKeys) {
    const [from, to] = endsOf(key);
    if (from && !isVar(from) && !isVar(to)) call(from, to, key, null);
  }

  const drawings = connected([...calls.values()]).map((edges) => {
    const inside = new Set(edges.flatMap(edge => [edge.from, edge.to]));
    return callDrawing(edges, [...given.values()].filter(path => inside.has(path.ids[0])), whole);
  });
  for (const paths of flows.values()) {
    drawings.push({ kind: 'flow', paths, cut: false, nodes: [...new Set(paths.flatMap(path => path.ids))], edgeKeys: [...new Set(paths.flatMap(path => path.edgeKeys))], source: paths[0].ids[0], sink: paths[0].ids.at(-1) });
  }
  for (const [variable, { writers, readers, keys }] of access) {
    drawings.push({ kind: 'data', variable, writers, readers, nodes: [...new Set([...writers, variable, ...readers])], edgeKeys: keys });
  }
  return drawings;
}

const endsOf = key => /^(.+?)->(.+?)(?::\d+)?$/.exec(key)?.slice(1) || [];
const shapeOf = chains => [...new Set(chains.flatMap(({ steps }) => steps.slice(1).map((step, i) => pairOf(steps[i].id, step.id))))].sort().join('\n');

/**
 * 这条回答的图，按出现的先后。每张都有 nodes（全部编号）和 edgeKeys（画布上的边）；
 * call：rows 逐层的行、paths 每条路径、sink / source 共同的终点和起点；data：variable、writers、readers；
 * flow：经过几个变量的 paths。比较视图里前后不同时各成一张并带 version；相同时只画一张，same 为真。
 * 只有单个函数的链路没有图。steps 是编号 → 名字、文件和行，工程里已经没有的函数靠它写名字。
 * whole：每条链路都是从头到尾完整的，不再拼接，一条都不少。
 */
export function drawingsOf({ chains = [], presentation, whole = false } = {}) {
  const usable = chains.map(chain => ({ ...chain, steps: (chain?.steps || []).filter(step => step?.id) })).filter(chain => chain.steps.length > 1);
  const steps = new Map(chains.flatMap(chain => chain?.steps || []).map(step => [step.id, step]));
  const byVersion = { '': [], before: [], after: [] };
  for (const chain of usable) byVersion[['before', 'after'].includes(chain.traceVersion) ? chain.traceVersion : VERSION.exec(chain.title || '')?.[1] || ''].push(chain);
  const tour = (presentation?.steps || []).flatMap(step => step.edgeKeys || []);
  const unchanged = byVersion.before.length && byVersion.after.length && shapeOf(byVersion.before) === shapeOf(byVersion.after);
  const drawings = [];
  for (const [version, list] of Object.entries(byVersion)) {
    if (unchanged && version === 'before') continue;
    const both = unchanged && version === 'after', old = both ? byVersion.before.flatMap(chain => chainEdgeKeys(chain, chain.steps.map(step => step.id))) : [];
    for (const drawing of drawingsOfVersion(list, list.length ? tour : [], whole)) {
      const inside = new Set(drawing.nodes), keys = old.filter(key => !drawing.edgeKeys.includes(key) && endsOf(key).every(id => inside.has(id)));
      drawings.push({ ...drawing, edgeKeys: [...drawing.edgeKeys, ...keys], ...(both ? { same: true } : version && { version }) });
    }
  }
  return { drawings, steps };
}
