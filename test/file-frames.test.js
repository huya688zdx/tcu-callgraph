import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutElk } from '../src/core/layout-elk.js';
import { exportSvg } from '../src/core/export-svg.js';
import { frameId, frameOf, framesOf, frameTitle, isFurther, pathOf } from '../src/core/file-pieces.js';
import { applySelection } from '../web/lib/selection-state.js';

const further = frameId('src/a.c', 2);
const node = (id, group, x, y) => ({ id, name: id, file: 'src/a.c', kind: 'fn', group, x, y, w: 120, h: 44 });
/** src/a.c 有两个框，第二个离得远 */
const view = () => ({ width: 1000, height: 400, layoutDirection: 'RIGHT',
  nodes: [node('f', 'src/a.c', 60, 100), node('g', 'src/a.c', 240, 100), node('h', further, 760, 200)],
  edges: [{ from: 'f', to: 'g', kind: 'direct', line: 1, points: [[180, 122], [240, 122]] },
    { from: 'g', to: 'h', kind: 'direct', line: 2, points: [[360, 122], [560, 122], [560, 222], [760, 222]] }],
  groups: [{ id: 'src/a.c', label: 'a.c', depth: 2, x: 50, y: 66, w: 320, h: 90 },
    { id: further, path: 'src/a.c', label: 'a.c', depth: 2, x: 750, y: 166, w: 140, h: 90 }],
  containers: [{ id: 'src', label: 'src', depth: 1, x: 40, y: 30, w: 870, h: 240 }] });

test('框的编号和文件路径分开：没有 path 的旧框编号就是路径', () => {
  const [main, more] = view().groups;
  assert.deepEqual([pathOf(main), pathOf(more), isFurther(main), isFurther(more)], ['src/a.c', 'src/a.c', false, true]);
  assert.deepEqual([frameTitle(main, '续'), frameTitle(more, '续')], ['a.c', 'a.c · 续']);
  assert.equal(frameOf(view().groups, 'src/a.c').id, 'src/a.c');
  assert.equal(framesOf(view().groups, more).length, 2);
  assert.ok(more.id.startsWith('src/') && !more.id.startsWith('src/a.c/'), '按前缀找上级目录的代码不受影响');

  const s = { view: view() };
  applySelection(s, { node: 'h', group: further });
  assert.deepEqual(s.ctxBox, { kind: 'file', id: further, path: 'src/a.c', of: 'h' });
  applySelection(s, { node: 'f', group: 'src/a.c' });
  assert.deepEqual(s.ctxBox, { kind: 'file', id: 'src/a.c', of: 'f' }, '第一个框存的内容和以前一样');
});

test('一个文件的几个框在刷新和新增后都留在原处，没有函数的框消失', async () => {
  const previous = view(), strip = ({ x, y, group, ...n }) => n, nodes = previous.nodes.map(strip), edges = previous.edges.map(({ points, ...e }) => e);
  const same = await layoutElk(nodes, edges, { previous: view() });
  assert.deepEqual(same.nodes.map(n => [n.id, n.group, n.x, n.y]), previous.nodes.map(n => [n.id, n.group, n.x, n.y]));
  assert.deepEqual(same.groups.map(g => [g.id, g.path, g.x]), previous.groups.map(g => [g.id, g.path, g.x]));

  const added = await layoutElk([...nodes, { id: 'k', name: 'k', file: 'src/a.c', kind: 'fn' }], [...edges, { from: 'g', to: 'k', kind: 'direct', line: 3 }], { previous: view() });
  const at = new Map(added.nodes.map(n => [n.id, n]));
  assert.equal(at.get('h').group, further);
  assert.deepEqual([at.get('h').x, at.get('h').y], [760, 200]);
  assert.equal(added.groups.find(g => g.id === further).path, 'src/a.c');

  const fewer = await layoutElk(nodes.slice(0, 2), edges.slice(0, 1), { previous: view() });
  assert.deepEqual(fewer.groups.map(g => g.id), ['src/a.c']);
});

test('导出时另外的框用虚线边，标题注明是续框', () => {
  const svg = exportSvg(view());
  assert.match(svg, /a\.c · 续/);
  assert.equal(svg.match(/rx="12"[^>]*stroke-dasharray/g).length, 1);
});
