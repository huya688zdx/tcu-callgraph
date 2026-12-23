import test from 'node:test';
import assert from 'node:assert/strict';
import { analysisJob } from '../src/core/analysis-jobs.js';
import { loadModel, subgraph } from '../src/core/index.js';
import { LayoutCache, cachedLayout, layoutKey } from '../src/core/layout-cache.js';
import { layoutElk } from '../src/core/layout-elk.js';
import { seeded, tcuGraph } from '../scripts/lib/tcu-graph.mjs';

const copy = v => JSON.parse(JSON.stringify(v));
const demo = () => {
  const model = loadModel('samples/demo'), main = model.functions.find(f => f.name === 'main');
  const { nodes, edges } = subgraph(model, main.id, { up: 0, down: 2 });
  return { nodes: nodes.map(({ bodyTokens, ...n }) => copy(n)), edges: copy(edges) };
};

test('命中的结果与重新计算逐字段相同，互不影响', async () => {
  const cache = new LayoutCache(), { nodes, edges } = demo(), options = { rootLabel: 'demo' };
  const direct = await layoutElk(nodes, edges, options), first = await cachedLayout(nodes, edges, options, { cache });
  const second = await cachedLayout(copy(nodes), copy(edges), options, { cache });
  assert.deepEqual([cache.hits, cache.misses], [1, 1]);
  assert.deepEqual(first, direct);
  assert.deepEqual(second, direct);
  // 调用方会在结果上补标注、挪坐标，不能写回缓存。
  second.nodes[0].x += 500;
  second.edges[0].points[0][0] += 500;
  second.groups[0].w += 500;
  assert.deepEqual(await cachedLayout(nodes, edges, options, { cache }), direct);
});

test('增量布局、空位快照和分组方式各自成键，来回切换都是原画面', async () => {
  const cache = new LayoutCache(), { nodes, edges } = demo(), run = (list, options) => {
    const ids = new Set(list.map(n => n.id));
    return cachedLayout(copy(list), copy(edges.filter(e => ids.has(e.from) && ids.has(e.to))), { rootLabel: 'demo', ...copy(options) }, { cache });
  };
  const some = nodes.slice(0, -1), start = await run(some, {}), grown = await run(nodes, { previous: start }), removed = await run(some, { previous: grown });
  const flat = await run(nodes, { group: false, groupMode: 'flat' }), period = await run(nodes, { groupMode: 'period' });
  assert.equal(cache.hits, 0);
  assert.deepEqual(await run(nodes, { previous: start }), grown);
  assert.deepEqual(await run(some, { previous: grown }), removed);
  assert.deepEqual(await run(nodes, { group: false, groupMode: 'flat' }), flat);
  assert.deepEqual(await run(nodes, { groupMode: 'period' }), period);
  assert.deepEqual(await run(some, {}), start);
  assert.equal(cache.hits, 5);
});

/** 除坐标和路径外原样带出的字段，改了不必重排。 */
test('逐个改动真实节点和连线的每个字段：指纹没变，坐标和路径也一定没变', async () => {
  const { nodes, edges } = demo(), key = layoutKey(nodes, edges, {}), shape = v => ({ w: v.width, h: v.height, at: v.nodes.map(n => [n.id, n.x, n.y, n.w, n.h]), lines: v.edges.map(e => e.points) });
  const base = shape(await layoutElk(nodes, edges, {}));
  const change = v => typeof v === 'number' ? v + 977 : typeof v === 'boolean' ? !v : typeof v === 'string' ? v + '_changed_name' : Array.isArray(v) ? [...v, 'x'] : { changed: true };
  let kept = 0;
  for (const list of ['nodes', 'edges']) for (const field of new Set({ nodes, edges }[list].flatMap(Object.keys))) {
    if (['id', 'from', 'to'].includes(field)) continue;
    const next = { nodes: copy(nodes), edges: copy(edges) };
    next[list].forEach((o, i) => { if (i % 2 === 0) o[field] = change(o[field]); });
    if (layoutKey(next.nodes, next.edges, {}) !== key) continue;
    kept++;
    assert.deepEqual(shape(await layoutElk(next.nodes, next.edges, {})), base, `${list}.${field} 影响布局，却没有进入指纹`);
  }
  assert.ok(kept >= 3, '至少有几个只供展示的字段');
});

test('影响布局的输入任意一处不同，指纹就不同', () => {
  const { nodes, edges } = tcuGraph({ functions: 40 }), seen = new Map(), add = (name, n, e, o) => { const k = layoutKey(n, e, o); assert.ok(!seen.has(k), `${name} 与 ${seen.get(k)} 撞键`); seen.set(k, name); };
  add('原样', nodes, edges, {});
  add('分组', nodes, edges, { group: false });
  add('周期', nodes, edges, { groupMode: 'period' });
  add('根标题', nodes, edges, { rootLabel: 'x' });
  add('节点顺序', [nodes[1], nodes[0], ...nodes.slice(2)], edges, {});
  add('连线顺序', nodes, [edges[1], edges[0], ...edges.slice(2)], {});
  add('少一条线', nodes, edges.slice(1), {});
  const previous = { nodes: nodes.map((n, i) => ({ id: n.id, file: n.file, x: i, y: 0, w: 120, h: 44 })), edges: edges.map(e => ({ ...e, points: [[0, 0], [5, 0]] })), groups: [], containers: [], width: 900, height: 500 };
  add('旧画面', nodes, edges, { previous });
  const rnd = seeded(7);
  for (let i = 0; i < 60; i++) {
    const p = copy(previous), n = p.nodes[Math.floor(rnd() * p.nodes.length)], e = p.edges[Math.floor(rnd() * p.edges.length)];
    if (i % 3 === 0) n.x += 0.5 + i; else if (i % 3 === 1) e.points[1][1] += 1 + i; else p.width += 1 + i;
    add('旧画面改动 ' + i, nodes, edges, { previous: p });
  }
  for (const [name, patch] of [['类型', { kind: 'fnptr' }], ['颜色', { color: '#ff0000' }], ['变更', { change: 'added' }], ['手工线', { custom: true, points: [[1, 2], [3, 2]] }], ['手工线路径', { custom: true, points: [[1, 2], [4, 2]] }], ['钉面', { fromSide: 'top' }], ['调用顺序', { callNumbers: ['3'] }]]) {
    add(name, nodes, edges.map((e, i) => i ? e : { ...e, ...patch }), {});
  }
});

test('只保留最近用过的若干份，总量也有上限', () => {
  const cache = new LayoutCache({ limit: 3, weight: 100 }), view = n => ({ width: 1, height: 1, groups: [], containers: [], nodes: n, edges: [] });
  const list = k => Array.from({ length: k }, (_, i) => ({ id: 'n' + i }));
  for (const k of ['a', 'b', 'c']) cache.set(k, list(10), [], view(list(10)));
  assert.ok(cache.get('a', list(10), []));
  cache.set('d', list(10), [], view(list(10)));
  assert.deepEqual(['a', 'b', 'c', 'd'].map(k => !!cache.get(k, list(10), [])), [true, false, true, true]);
  cache.set('big', list(80), [], view(list(80)));
  assert.ok(cache.total <= 100);
  assert.ok(cache.get('big', list(80), []));
  cache.set('huge', list(200), [], view(list(200)));
  assert.equal(cache.get('huge', list(200), []), null, '超过总量上限的不存');
});

test('布局线程重复同一请求时直接返回上次结果', async () => {
  const { nodes, edges } = tcuGraph({ functions: 30 }), args = () => copy([nodes, edges, { rootLabel: 'demo' }]);
  const first = await analysisJob('layout', args), start = performance.now(), second = await analysisJob('layout', args), ms = performance.now() - start;
  assert.deepEqual(second, first);
  assert.ok(ms < 60, `命中用了 ${ms.toFixed(1)} ms`);
});

test('排版缓存区分手动锚点、自动重排和不同车型的证据', async () => {
  const cache = new LayoutCache(), { nodes, edges } = demo();
  const run = opts => cachedLayout(nodes, edges, opts, { cache });
  const auto = await run({});
  const anchors = auto.nodes.map(({id,x,y}) => [id, x + 88, y + 51]);
  assert.notEqual(layoutKey(nodes, edges), layoutKey(nodes, edges, { anchors }));
  const saved = await run({ anchors });
  assert.deepEqual(saved.nodes.map(({id,x,y}) => [id,x,y]), anchors);
  assert.deepEqual(await run({}), auto);
  assert.deepEqual(await run({ anchors }), saved);
  const uncertain = edges.map((e,i)=>i ? e : { ...e, ambiguous: true });
  assert.notEqual(layoutKey(nodes, edges), layoutKey(nodes, uncertain));
});
