/**
 * 一个函数或变量的完整关系清单：谁调用了它、它调用了谁、谁读写它、它读写什么、通向它的每条任务路径。
 *
 * 直接从静态图读，不经过模型，一条不少；有上限时写明总数。确定程度（cert）和来源（origin）是两件事：
 * cert   sure 源码里就是这样 | maybe 经函数表或指针调用，运行时才定是不是它
 * origin source 解析器从源码得到 | added 助手或用户补上的连线
 * 找不到是谁的间接调用不算「没有」，单独列在 unknown 里。
 */
import { traceToTasks } from './task-trace.js';
import { certainEdge, periodsOf } from './ai-lookup.js';
import { variantLens } from './ai-variants.js';

export const LIST_KINDS = ['callers', 'callees', 'access', 'uses', 'paths'];
const MAX_ITEMS = 5000;
/** 每处最多带几个行号。 */
const MAX_LINES = 20;

const unique = list => [...new Set(list)];
const nodeOf = (model, id) => model._index.byId.get(id) || model._df?.byId?.get(id);

function describe(model, lens, id) {
  const node = nodeOf(model, id), twin = node && lens.distinguish(node);
  return { id, kind: node?.kind === 'var' ? 'var' : 'fn', name: node?.name || id.split('::').pop(), ...(twin && { tag: twin.tag }), ...(node?.external && { external: true }) };
}
const periodsFor = (model, id) => { const node = nodeOf(model, id); return node ? periodsOf(model, node) : []; };

/** 调用关系按对方合成一项：同一个函数里调用几次，行号都在。有一次是确定的，就不再是候选。 */
function calls(model, lens, edges, other, siteFile) {
  return [...Map.groupBy(edges, edge => edge[other])].map(([id, group]) => {
    const sure = group.filter(certainEdge), own = group.filter(edge => !edge.inferred), via = (sure.length ? sure : group).map(edge => edge.via).find(Boolean);
    return { ...describe(model, lens, id), file: siteFile ?? nodeOf(model, id)?.file ?? '', lines: unique(group.map(edge => edge.line || 0)).filter(Boolean).sort((a, b) => a - b).slice(0, MAX_LINES),
      cert: sure.length ? 'sure' : 'maybe', origin: own.length ? 'source' : 'added', ...(via && !sure.length && { via }) };
  });
}

/** 函数表里登记着它，却没有找到谁通过那张表调用。表里只写名字，同名的几个以同一个文件里的为准。 */
function idleTables(model, node) {
  const alone = model._index.byName.get(node.name)?.length === 1;
  return (model.fnptrTables || []).filter(table => Object.values(table.map || {}).includes(node.name) && (alone || table.file === node.file) &&
    !(model.indirectCalls || []).some(call => call.table?.name === table.name && call.table.file === table.file && call.candidates?.some(item => item.id === node.id)))
    .map(({ name, file, line }) => ({ table: name, file, line: line || 0 }));
}
const siteOf = ({ caller, file, line, expr }) => ({ from: caller, file, line, expr });

const readers = {
  callers(model, lens, node, { shown }) {
    const open = (model.indirectCalls || []).filter(call => call.resolution === 'unresolved' && call.candidates?.some(item => item.id === node.id));
    return { items: calls(model, lens, (model._index.inAdj.get(node.id) || []).filter(edge => shown(edge, edge.from)), 'from'), unknown: [...open.map(siteOf), ...idleTables(model, node)] };
  },
  callees(model, lens, node, { shown }) {
    const open = (model.indirectCalls || []).filter(call => call.caller === node.id && call.resolution === 'unresolved');
    return { items: calls(model, lens, (model._index.outAdj.get(node.id) || []).filter(edge => shown(edge, edge.to)), 'to', node.file || ''), unknown: open.map(siteOf) };
  },
  access(model, lens, node, { hidden }) {
    const { readers: read, writers: written, fnAccess } = model._df || {};
    const side = (index, write) => [...(index?.get(node.id) || [])].filter(id => !hidden(id)).map((id) => {
      const record = fnAccess.get(id)?.[write ? 'writes' : 'reads'].get(node.id);
      return { ...describe(model, lens, id), file: nodeOf(model, id)?.file || '', lines: [...(record?.lines || [])].sort((a, b) => a - b).slice(0, MAX_LINES), write, cert: 'sure', origin: 'source' };
    });
    return { items: [...side(written, true), ...side(read, false)], unknown: [] };
  },
  uses(model, lens, node) {
    const record = model._df?.fnAccess?.get(node.id);
    const side = (map, write) => [...(map || [])].map(([id, { lines }]) => ({ ...describe(model, lens, id), kind: 'var', file: node.file || '', lines: [...lines].sort((a, b) => a - b).slice(0, MAX_LINES), write, cert: 'sure', origin: 'source' }));
    return { items: [...side(record?.writes, true), ...side(record?.reads, false)], unknown: [] };
  },
  paths(model, lens, node, { worlds }) {
    const { upstreamChains } = traceToTasks(model, node.id, { limit: Infinity, worlds });
    return { unknown: [], items: upstreamChains.filter(({ path }) => path.length > 1).map(({ path, edges }) => ({ ...describe(model, lens, path[0]), path, edgeKeys: edges.map(edge => edge.edgeKey), cert: edges.every(certainEdge) ? 'sure' : 'maybe', origin: 'source' })) };
  },
};

/**
 * hidden(id)：用户从工程里移除了的节点。isCall(edge)：这条边算不算调用证据。worlds：选定的车型，任务路径只走它。
 * 返回 { items, total, truncated, unknown }；没有这个节点时返回 null。
 * 每项的 file 和 lines 是调用或读写发生的地方，periods 是对方所在的任务周期，maybe 表示只经过候选调用到达。
 */
export function relationList(model, { kind, id }, { lens = variantLens(model), hidden = () => false, isCall = () => true, worlds } = {}) {
  const node = nodeOf(model, id);
  if (!node || !readers[kind]) return null;
  const { items, unknown } = readers[kind](model, lens, node, { hidden, worlds, shown: (edge, other) => isCall(edge) && !hidden(other) });
  return { total: items.length, items: items.slice(0, MAX_ITEMS).map(item => ({ ...item, periods: periodsFor(model, item.id) })), ...(items.length > MAX_ITEMS && { truncated: true }), unknown };
}

/**
 * 查过调用关系以后没有确认的部分，写在回答的结论下面：
 * { cert: 'unknown', from, file, line, via } 有一处调用不知道是谁；{ cert: 'maybe', count, via } 有几个只是候选、经哪几张表。
 */
export function uncertainCallers(model, id, { hidden = () => false, isCall = () => true } = {}) {
  const node = nodeOf(model, id);
  if (!node) return { total: 0, uncertain: [] };
  const { items, unknown } = readers.callers(model, { distinguish: () => null }, node, { hidden, shown: (edge, other) => isCall(edge) && !hidden(other) }), maybe = items.filter(item => item.cert === 'maybe');
  return { total: items.length, uncertain: [...unknownSites(unknown.filter(site => site.from)), ...(maybe.length ? [{ cert: 'maybe', count: maybe.length, via: unique(maybe.map(item => item.via).filter(Boolean)).slice(0, 4) }] : [])] };
}
/** 不知道调用了谁的几处，最多列 4 处，总数写在第一处上。 */
export const unknownSites = sites => sites.slice(0, 4).map(({ from, caller, file, line, expr }, i) => ({ cert: 'unknown', from: from || caller, file, line, via: expr ? [expr] : [], ...(!i && sites.length > 1 && { count: sites.length }) }));

/** 函数卡上写在各关系旁边的数字。 */
export function relationCounts(model, id, kinds, options = {}) {
  const lens = { distinguish: () => null }, out = {};
  for (const kind of kinds) {
    const list = readers[kind] && nodeOf(model, id) ? readers[kind](model, lens, nodeOf(model, id), { hidden: options.hidden || (() => false), worlds: options.worlds, shown: (edge, other) => (options.isCall?.(edge) ?? true) && !options.hidden?.(other) }) : null;
    if (list) out[kind] = { total: list.items.length, maybe: list.items.filter(item => item.cert === 'maybe').length, unknown: list.unknown.length };
  }
  return out;
}
