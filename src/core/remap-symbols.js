/** 符号 id 变化后改写存档：标注、隐藏项、布局、书签和时间轴快照里的引用一并换成新 id。 */
import { normalizeExpansions } from './expansion.js';
import { nodeWorlds, variantsOf } from './variants.js';

const plain = value => !!value && typeof value === 'object' && !Array.isArray(value);
const splitEdge = key => /^(.+?)->(.+?)(:-?\d+)?$/.exec(key);

/** 由「旧 id → 新 id 列表」得到改写器。edgeEnds 可按连线另一端筛掉不可能的组合。 */
export function symbolRemapper(idsOf, edgeEnds = (from, to) => idsOf(from).flatMap(a => idsOf(to).map(b => [a, b]))) {
  const nodeIds = ids => [...new Set((ids || []).flatMap(idsOf))];
  const edgeIds = (key) => {
    const [, from, to, line = ''] = splitEdge(key) || [];
    return from ? edgeEnds(from, to).map(([a, b]) => `${a}->${b}${line}`) : [key];
  };
  /** 新 id 上已有的记录优先，旧记录只补缺。 */
  const remapKeys = (entries, idsFor) => {
    const result = new Map(), kept = [];
    for (const [key, data] of Object.entries(entries || {})) {
      const ids = idsFor(key);
      if (ids.length === 1 && ids[0] === key) kept.push([key, data]);
      else for (const id of ids) result.set(id, data);
    }
    for (const [key, data] of kept) {
      const old = result.get(key);
      result.set(key, plain(old) && plain(data) ? { ...old, ...data } : data);
    }
    return Object.fromEntries(result);
  };
  const page = view => view && {
    ...view,
    roots: nodeIds(view.roots),
    vars: nodeIds(view.vars),
    ...(view.hiddenVars && { hiddenVars: nodeIds(view.hiddenVars) }),
    ...(view.memberIds && { memberIds: nodeIds(view.memberIds) }),
    ...(view.expansions && { expansions: normalizeExpansions(view.expansions.flatMap(scope => idsOf(scope.root).map(root => ({
      ...scope, root, ...(scope.taskTargets && { taskTargets: nodeIds(scope.taskTargets) }),
    })))) }),
    ...(view.selected && { selected: idsOf(view.selected)[0] }),
    ...(view.selectedEdge && { selectedEdge: edgeIds(view.selectedEdge)[0] }),
  };
  const layout = (slots) => {
    const result = new Map();
    const entries = Object.entries(slots || {}).filter(([key, slot]) => plain(slot) && key.includes('::')).map(([key, slot]) => {
      const mode = key.lastIndexOf('::');
      return { key, id: nodeIds(key.slice(0, mode).split('+')).join('+') + key.slice(mode), slot };
    });
    for (const { id, slot } of [...entries.filter(entry => entry.id !== entry.key), ...entries.filter(entry => entry.id === entry.key)]) {
      const prior = result.get(id);
      const manual = new Map();
      for (const edge of [...(prior?.manual || []), ...(slot.manual || [])]) {
        for (const [from, to] of edgeEnds(edge.from, edge.to)) if (from !== to) manual.set(`${from}->${to}:0`, { from, to });
      }
      result.set(id, {
        nodes: { ...prior?.nodes, ...remapKeys(slot.nodes, idsOf) },
        edges: { ...prior?.edges, ...remapKeys(slot.edges, edgeIds) },
        manual: [...manual.values()],
      });
    }
    return Object.fromEntries(result);
  };
  const overlay = live => ({
    ...live,
    nodes: remapKeys(live.nodes, idsOf),
    edges: remapKeys(live.edges, edgeIds),
    deleted: { nodes: remapKeys(live.deleted?.nodes, idsOf), edges: remapKeys(live.deleted?.edges, edgeIds) },
    layout: layout(live.layout),
  });
  return { page, overlay, edgeIds };
}

/**
 * 旧存档里的外部变量换成当前 id：车型目录出现、增减或改名后，var::g_mode 可能对应
 * var::@Z144::g_mode 和 var::@Z155::g_mode，也可能反过来。现存的 id 原样保留。
 * 需要模型已有完整的变量表。
 */
export function variableRemapper(model) {
  const space = variantsOf(model), { byId } = model._index;
  const shared = Map.groupBy([...(model._df?.defs || model.variables || [])].filter(v => !v.isStatic && !v.manual), v => v.name);
  const live = id => byId.has(id) || model._df?.byId.has(id);
  const idsOf = (id) => {
    const [, tag, name] = /^var::(?:@(.+)::)?([^:]+)$/.exec(id) || [];
    const found = name && !live(id) && shared.get(name);
    if (!found) return [id];
    const worlds = tag && space.maskOf([tag]);
    const same = worlds ? found.filter(v => space.mask(v.file) & worlds) : [];
    return (same.length ? same : found).map(v => v.id);
  };
  // 车型自己的函数只会读写本车型的变量。
  const edgeEnds = (from, to) => {
    const pairs = idsOf(from).flatMap(a => idsOf(to).map(b => [a, b]));
    const worldsOf = id => nodeWorlds(space, byId.get(id) || model._df?.byId.get(id));
    const possible = pairs.filter(([a, b]) => worldsOf(a) & worldsOf(b));
    return possible.length ? possible : pairs;
  };
  const remap = symbolRemapper(idsOf, edgeEnds);
  /** 画布上只有一个车型的函数时，公共的变量名换成这个车型的那一份，不带上别的车型的。 */
  const page = (view) => {
    const next = remap.page(view);
    const functions = [...next?.roots || [], ...(next?.expansions || []).map(({ root }) => root)].map(id => byId.get(id)).filter(node => node && node.kind !== 'var');
    if (!functions.length || !next.vars.length) return next;
    const here = functions.reduce((mask, node) => mask | nodeWorlds(space, node), 0n);
    const vars = next.vars.filter(id => view.vars.includes(id) || (nodeWorlds(space, byId.get(id) || model._df?.byId.get(id)) & here));
    return { ...next, vars: vars.length ? vars : next.vars };
  };
  return { idsOf, ...remap, page };
}

/** 存档里是否有当前模型不认识、可能因车型划分变化而失效的外部变量 id。 */
export function hasStaleVariables(text, model) {
  for (const [id] of String(text).matchAll(/var::(?:@[^"]+?::)?\w+(?![\w./-]|::)/g)) {
    if (!model._index.byId.has(id) && !model._df?.byId.has(id)) return true;
  }
  return false;
}
