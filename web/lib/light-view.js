/**
 * 轻量导出携带的画布数据：只写看懂这张图要用的字段，打开后还原成绘制模块认识的视图（无 DOM 依赖）。
 *
 *   节点  [名称, 文件序号, 行号, x, y, w, h, 其余字段]
 *   连线  [起点序号, 终点序号, 行号, [x0, y0, x1, y1, …], 其余字段]
 *   文件路径、触发任务、比较的变更点各存一张表，别处只写序号；等于默认值的字段不写。
 *
 * 画布新增会画出来的字段时，除 scene-index.js 外也要在这里登记，测试会核对两边一致。
 */
import { callCountChange, isDataEdge } from './edge-flow.js';
import { nodeTag } from './node-tag.js';

/** 照原样保留的节点字段。 */
export const NODE_FIELDS = ['kind', 'displayName', 'params', 'typeText', 'isStatic', 'isConst', 'external', 'manual', 'headerSymbol', 'raw', 'macroParams', 'note', 'color', 'change', 'statusSource',
  'isTaskEntry', 'taskEntry', 'isIsr', 'multiRate', 'impact', 'impactRole', 'macroImpact', 'periodImpact', 'periodBefore', 'periodAfter', 'periods', 'versions', 'context', 'place', 'step', 'callLevel', 'levelCallers', 'skipChangeColor'];
export const EDGE_FIELDS = ['kind', 'via', 'cond', 'change', 'statusSource', 'resolution', 'inferred', 'reason', 'manual', 'orderGroup', 'step', 'named', 'levelEvidence', 'levelBack', 'variantBasis', 'siteId', 'variants', 'ambiguous', 'absent', 'setAside', 'skipChangeColor'];
const LABEL_FIELDS = ['id', 'preset', 'text', 'num', 'border', 'color', 'dx', 'dy', 'note'];
const DEFAULTS = { change: 'existing' };

/** 布局算出的坐标常带浮点尾差，四位小数已经分辨不出画面差别。 */
const round = (v) => Math.round(v * 1e4) / 1e4;
const box = (b) => [b.x, b.y, b.w, b.h].map(round);
const pick = (source, fields, defaults = {}) => Object.fromEntries(fields.filter((key) => {
  const v = source[key];
  return v != null && v !== false && v !== '' && v !== defaults[key];
}).map((key) => [key, source[key]]));
const clip = (value, max = 160) => { const text = String(value).replace(/\s+/g, ' ').trim(); return text.length > max ? text.slice(0, max - 1) + '…' : text; };

/** 去重表：add 返回序号。 */
function table() {
  const index = new Map(), items = [];
  return { items, add(item) {
    const key = JSON.stringify(item);
    if (!index.has(key)) index.set(key, items.push(item) - 1);
    return index.get(key);
  } };
}

const place = (v) => `${v.file || ''}${v.line ? `:${v.line}` : ''}`;
const places = (value) => [value].flat().filter(Boolean).map(place).filter(Boolean).join(' · ');

/**
 * more：Map(节点 id → [未入图的调用方, 未入图的被调用, 写入, 读取])。
 * 后两项对函数是它写入 / 读取的变量个数，对变量是写入 / 读取它的函数个数。
 * undrawn：Map(节点 id → 同样四组，都在图中但没有连线的对方 id)。
 */
export function packView(view, more = new Map(), undrawn = new Map()) {
  const files = table(), tasks = table(), points = table(), at = new Map(view.nodes.map((n, i) => [n.id, i]));
  const changes = new Map((view.comparison?.changePoints || []).map((p) => [p.id, p]));
  const runs = (list) => list.map(({ task, us, kind, source }) => tasks.add([task || '', us || 0, kind || '', clip(source || '', 48)]));
  const nodes = view.nodes.map((n) => {
    const extra = pick(n, NODE_FIELDS, { ...DEFAULTS, kind: 'fn' });
    if (n.id !== `${n.file}::${n.name}`) extra.id = n.id;
    if (n.group !== n.file) extra.group = n.group ?? null;
    if (extra.params && !extra.params.length) delete extra.params;
    if (nodeTag(n)) extra.variant = nodeTag(n);
    if (n.taskPeriods?.length) extra.runs = runs(n.taskPeriods);
    if (n.previousTaskPeriods) extra.priorRuns = runs(n.previousTaskPeriods); // 空表示「以前没有」，不能省
    if (n.crossPeriod) { const { writerUs, readerUs, hasIsr, protected: guarded } = n.crossPeriod; extra.cross = [writerUs, readerUs, +!!hasIsr, +!!guarded]; }
    if (view.comparison) {
      const reasons = [n.reasons].flat().filter(Boolean).map((r) => clip(typeof r === 'object' ? r.reason || r.text || r.name || '' : r)).filter(Boolean);
      const causes = [...n.impactChainIds || []].map((id) => changes.get(id)).filter(Boolean).map((p) => {
        const diff = p.beforeValue != null || p.afterValue != null ? [p.beforeValue, p.afterValue].map((v) => clip([v ?? '—'].flat().join(' / '), 48)).join(' → ') : '';
        return points.add([p.name || p.id, p.kind === 'function' ? clip(p.summary || diff) : diff || clip(p.summary || '')]);
      });
      const before = places(n.locations?.before), after = places(n.locations?.after);
      if (reasons.length) extra.reasons = reasons;
      if (causes.length) extra.causes = causes;
      if (before !== after) extra.moved = [before, after];
    }
    const outside = more.get(n.id);
    if (outside?.some(Boolean)) extra.more = outside;
    if (undrawn.has(n.id)) extra.undrawn = undrawn.get(n.id).map((ids) => ids.map((id) => at.get(id)));
    return [n.name, files.add(n.file || ''), n.line || 0, ...box(n), extra];
  });
  const edges = view.edges.map((e) => {
    const extra = pick(e, EDGE_FIELDS, { ...DEFAULTS, kind: 'direct' });
    if (e.callNumbers?.length) extra.order = e.callNumbers;
    const count = view.comparison && callCountChange(e);
    if (count) extra.count = count;
    const labels = Array.isArray(e.labels) ? e.labels : e.labels || e.label ? [e.labels || e.label] : [];
    if (labels.length) extra.labels = labels.filter(Boolean).map((l) => Object.fromEntries(LABEL_FIELDS.filter((key) => l[key] !== undefined && l[key] !== '').map((key) => [key, l[key]])));
    // 同一对函数的多处调用收在一条线上：把各处的行号和条件都写出来。
    if (e.calls?.length > 1) extra.sites = e.calls.map((c) => (c.cond ? [c.line, c.cond] : c.line));
    return [at.get(e.from), at.get(e.to), e.line || 0, (e.points || []).flat().map(round), extra];
  });
  const trim = (row) => { if (!Object.keys(row.at(-1)).length) row.pop(); return row; };
  return {
    size: [round(view.width || 0), round(view.height || 0)], root: at.get(view.root) ?? -1, comparison: Boolean(view.comparison) || undefined, groupMode: view.groupMode, steps: view.steps,
    files: files.items, tasks: tasks.items, points: points.items, nodes: nodes.map(trim), edges: edges.map(trim),
    groups: view.groups?.map((g) => trim([g.id, g.label, ...box(g), pick(g, ['kind', 'depth', 'root', 'path', 'piece'])])),
    containers: view.containers?.map((c) => trim([c.id, c.label, ...box(c), pick(c, ['kind', 'depth', 'root'])])),
  };
}

export function unpackView(pack) {
  const task = (i) => { const [name, us, kind, source] = pack.tasks[i]; return { task: name, us, kind, source }; };
  const nodes = pack.nodes.map(([name, file, line, x, y, w, h, extra = {}]) => {
    const { runs, priorRuns, cross, causes, ...rest } = extra, path = pack.files[file];
    return { id: `${path}::${name}`, name, file: path, line, x, y, w, h, kind: 'fn', group: path, ...DEFAULTS, ...rest,
      ...(runs && { taskPeriods: runs.map(task) }), ...(priorRuns && { previousTaskPeriods: priorRuns.map(task) }),
      ...(cross && { crossPeriod: { writerUs: cross[0], readerUs: cross[1], hasIsr: !!cross[2], protected: !!cross[3] } }),
      ...(causes && { causes: causes.map((i) => pack.points[i]) }) };
  });
  for (const n of nodes) if (n.undrawn) n.undrawn = n.undrawn.map((list) => list.map((i) => nodes[i].id));
  const edges = pack.edges.map(([from, to, line, flat, extra = {}]) => {
    const { order, ...rest } = extra, points = [];
    for (let i = 0; i < flat.length; i += 2) points.push([flat[i], flat[i + 1]]);
    return { from: nodes[from].id, to: nodes[to].id, line, points, kind: 'direct', ...DEFAULTS, ...rest, ...(order && { callNumbers: order }) };
  });
  const boxes = (list) => list?.map(([id, label, x, y, w, h, extra]) => ({ id, label, x, y, w, h, ...extra }));
  return { nodes, edges, groups: boxes(pack.groups), containers: boxes(pack.containers), width: pack.size[0], height: pack.size[1],
    root: nodes[pack.root]?.id ?? null, comparison: pack.comparison ? {} : null, groupMode: pack.groupMode, ...(pack.steps && { steps: pack.steps }) };
}

/** 图外还有多少：details 为 Map(函数 id → { inEdges, outEdges })，variables 为工程的变量清单。 */
export function outsideCounts(view, details, variables) {
  const shown = new Set(view.nodes.map((n) => n.id)), idOf = (peer) => (typeof peer === 'string' ? peer : peer.id);
  const outside = (ids) => new Set(ids.filter((id) => !shown.has(id))).size;
  const more = new Map(view.nodes.map((n) => [n.id, [0, 0, 0, 0]])), written = new Map(), read = new Map();
  for (const v of variables) for (const [list, map, slot] of [[v.writers, written, 2], [v.readers, read, 3]]) {
    const ids = (list || []).map(idOf);
    if (shown.has(v.id)) more.get(v.id)[slot] = outside(ids);
    else for (const id of ids) if (shown.has(id)) map.set(id, (map.get(id) || new Set()).add(v.id));
  }
  for (const [id, d] of details) {
    const calls = (list) => (list || []).filter((e) => !isDataEdge(e)), counts = more.get(id);
    if (!counts) continue;
    counts[0] = outside(calls(d.inEdges).map((e) => e.from));
    counts[1] = outside(calls(d.outEdges).map((e) => e.to));
    counts[2] = written.get(id)?.size || 0;
    counts[3] = read.get(id)?.size || 0;
  }
  return more;
}

/** 两端都在图中、但图上没有连线的关系（例如连线被删掉、宏只画到实际函数）：不写出来，数目会被当成齐全的。 */
export function undrawnRelations(view, details, variables) {
  const shown = new Set(view.nodes.map((n) => n.id)), found = new Map(), key = (...parts) => parts.join('\n');
  const drawn = new Set(view.edges.flatMap((e) => (isDataEdge(e) ? [key('data', e.from, e.to), key('data', e.to, e.from)] : [key('call', e.from, e.to)])));
  const add = (id, slot, peer) => {
    if (!found.has(id)) found.set(id, [new Set(), new Set(), new Set(), new Set()]);
    found.get(id)[slot].add(peer);
  };
  for (const [id, d] of details) for (const [list, slot, end] of [[d.inEdges, 0, 'from'], [d.outEdges, 1, 'to']]) {
    for (const e of list || []) if (!isDataEdge(e) && shown.has(e[end]) && !drawn.has(key('call', e.from, e.to))) add(id, slot, e[end]);
  }
  for (const v of variables) if (shown.has(v.id)) for (const [list, slot] of [[v.writers, 2], [v.readers, 3]]) {
    for (const peer of list || []) {
      const id = peer.id ?? peer;
      if (!shown.has(id) || drawn.has(key('data', id, v.id))) continue;
      add(v.id, slot, id);
      add(id, slot, v.id);
    }
  }
  return new Map([...found].map(([id, lists]) => [id, lists.map((list) => [...list])]));
}
