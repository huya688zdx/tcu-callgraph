import test from 'node:test';
import assert from 'node:assert/strict';
import { drawingsOf } from '../web/lib/ai-chains.js';

const steps = (...ids) => ids.map(id => ({ id, name: id.split('::').pop() }));
const call = (path, lines = [], extra = {}) => ({ kind: 'call', steps: steps(...path), ...(lines.length && { edgeKeys: path.slice(1).map((to, i) => `${path[i]}->${to}:${lines[i]}`) }), ...extra });
const flow = (...path) => ({ kind: 'dataflow', steps: steps(...path) });
const draw = (chains, extra) => drawingsOf({ chains, ...extra }).drawings;
const [T, U, A, B, C, D] = ['T', 'U', 'A', 'B', 'C', 'D'].map(name => `a.c::${name}`), V = 'var::g_v', W = 'var::g_w';

test('相连的调用合成一张，重复的边只画一次，每处调用的行号都在', () => {
  const [drawing, ...rest] = draw([call([T, A, B], [3, 9]), call([U, A, B], [5, 9]), call([A, B], [12])]);
  assert.equal(rest.length, 0);
  assert.deepEqual(drawing.nodes, [T, A, B, U]);
  assert.deepEqual(drawing.edgeKeys, [`${T}->${A}:3`, `${A}->${B}:9`, `${A}->${B}:12`, `${U}->${A}:5`]);
  assert.deepEqual(drawing.rows.map(row => [row.id, row.depth, row.edge?.lines ?? null, row.again ?? false]), [[T, 0, null, false], [A, 0, [3], false], [B, 0, [9, 12], false], [U, 0, null, false], [A, 0, [5], true]]);
  // A → B 单独送来过一次，但路径从起点写起。
  assert.deepEqual([drawing.sink, drawing.source, drawing.paths.map(path => path.ids)], [B, null, [[T, A, B], [U, A, B]]]);
  assert.deepEqual(drawing.paths[1].edgeKeys, [`${U}->${A}:5`, `${A}->${B}:9`, `${A}->${B}:12`]);
});

test('一段一段送来的接成完整的路径；不相连的各成一张', () => {
  const drawings = draw([call([A, B], [2]), call([B, C], [4]), call([B, D], [6]), call([T, U], [1])]);
  assert.deepEqual(drawings.map(d => d.paths.map(path => path.ids)), [[[A, B, C], [A, B, D]], [[T, U]]]);
  assert.deepEqual([drawings[0].source, drawings[0].sink], [A, null]);
  assert.deepEqual(drawings[0].rows.map(row => [row.id, row.depth, row.parent]), [[A, 0, null], [B, 0, 0], [C, 1, 1], [D, 1, 1]]);
});

test('循环调用画得完，绕回去的一行标成循环，没有起点也有第一行', () => {
  const [drawing] = draw([call([A, B, C], [1, 2]), call([C, B], [3])]);
  assert.deepEqual(drawing.rows.map(row => [row.id, row.loop ?? false]), [[A, false], [B, false], [C, false], [B, true]]);
  assert.deepEqual(drawing.paths.map(path => path.ids), [[A, B, C]]);
  const [ring] = draw([call([A, B], [1]), call([B, A], [2])]);
  assert.deepEqual([ring.rows.map(row => row.id), ring.paths.map(path => path.ids), ring.nodes], [[A, B, A], [[A, B]], [A, B]]);
});

test('变量的读写按变量各成一张；经过几个变量的数据路径保持顺序', () => {
  const drawings = draw([flow(A, V), flow(V, B), flow(V, C), flow(A, V), flow(U, V, D), flow(A, W, B, V, C)]);
  assert.deepEqual(drawings.map(d => d.kind), ['flow', 'data']);
  assert.deepEqual([drawings[1].variable, drawings[1].writers, drawings[1].readers], [V, [A, U], [B, C, D]]);
  // 画布上的读写都从函数指向变量。
  assert.deepEqual(drawings[1].edgeKeys, [`${A}->${V}`, `${B}->${V}`, `${C}->${V}`, `${U}->${V}`, `${D}->${V}`]);
  assert.deepEqual([drawings[0].paths[0].ids, drawings[0].source, drawings[0].sink], [[A, W, B, V, C], A, C]);
});

test('候选的调用标在是候选的那一段；有一次来自确定的调用就不再是候选', () => {
  const maybe = (chain, ...at) => ({ ...chain, possible: true, steps: chain.steps.map((step, i) => (i ? { ...step, edgeKind: at.includes(i) ? 'possible' : 'call' } : step)) });
  const [drawing] = draw([maybe(call([T, A, B], [1, 2]), 2)]);
  assert.deepEqual([drawing.rows.map(row => row.edge?.possible ?? null), drawing.paths[0].possible], [[null, false, true], true]);
  const [sure] = draw([maybe(call([A, B], [2]), 1), call([T, A, B], [1, 2])]);
  assert.deepEqual(sure.rows.map(row => row.edge?.possible ?? null), [null, false, false]);
  // 旧对话只说整条里有候选，不知道是哪一段：不给任何一段下结论。
  const [old] = draw([call([T, A, B], [1, 2], { possible: true })]);
  assert.deepEqual([old.rows.map(row => row.edge?.possible ?? null), old.paths[0].possible], [[null, null, null], true]);
});

test('旧对话：没有调用行号、单边导览、改动前后的标题', () => {
  const [bare] = draw([call([T, A])]);
  assert.deepEqual([bare.edgeKeys, bare.rows[1].edge.lines], [[`${T}->${A}`], []]);
  const [site] = draw([{ id: `pres_edge:${T}->${A}:7`, steps: steps(T, A) }]);
  assert.deepEqual([site.edgeKeys, site.rows[1].edge.lines], [[`${T}->${A}:7`], [7]]);
  const before = call([T, A], [3], { title: '[before] T → A' }), after = call([T, A], [5], { title: '[after] T → A' });
  const both = draw([before, after]);
  assert.deepEqual(both.map(d => [d.same, d.version, d.rows[1].edge.lines, d.edgeKeys]), [[true, undefined, [5], [`${T}->${A}:5`, `${T}->${A}:3`]]]);
  const changed = draw([before, call([T, B], [5], { traceVersion: 'after' })]);
  assert.deepEqual(changed.map(d => [d.version, d.nodes]), [['before', [T, A]], ['after', [T, B]]]);
  assert.deepEqual(draw([{ steps: steps(T) }, {}, null]), [], '只有一个函数没有图');
});

test('导览里的边补进同一张图，读写的方向看不出来所以不补', () => {
  const presentation = { steps: [{ nodeIds: [A, B], edgeKeys: [`${A}->${B}:2`, `${B}->${C}:4`, `${C}->${V}:0`] }] };
  const drawings = draw([call([A, B], [2])], { presentation });
  assert.deepEqual(drawings.map(d => d.nodes), [[A, B, C]]);
});

test('路径太多时只写到上限并说明，图里的边一条不少', () => {
  const layers = Array.from({ length: 9 }, (_, i) => [`l${i}.c::A`, `l${i}.c::B`]), chains = [];
  for (let i = 1; i < layers.length; i++) for (const from of layers[i - 1]) for (const to of layers[i]) chains.push(call([from, to], [1]));
  const [drawing] = draw(chains);
  assert.deepEqual([drawing.cut, drawing.paths.length, drawing.edgeKeys.length], [true, 200, 32]);
});

test('每条都已完整的清单不再拼接：任务里再调用任务，也各算一条', () => {
  const chains = [call([T, U, A], [1, 2]), call([U, A], [2])];
  assert.deepEqual(draw(chains).map(d => d.paths.map(path => path.ids)), [[[T, U, A]]]);
  assert.deepEqual(draw(chains, { whole: true }).map(d => d.paths.map(path => path.ids)), [[[T, U, A], [U, A]]]);
});
