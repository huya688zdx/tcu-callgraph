/**
 * 撤销和重做：一条时间线，新的先退，没有时间限制；退回去的画面和当时一模一样。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUndoList, withPresentNotes } from '../web/lib/undo-list.js';
import { fn, openWorkspace } from './fixtures/workspace.js';

test('时间线：新的一步断掉重做，最多一百步，只有最近三十步留着整张图', () => {
  let changes = 0;
  const list = createUndoList(() => { changes++; });
  for (let i = 1; i <= 105; i++) list.push({ step: i, view: { i } });
  assert.equal(list.next(false).step, 105);
  assert.deepEqual([list.save().back.length, list.save().back[0].step], [100, 6]);
  assert.deepEqual(list.save().back.filter((entry) => entry.view).map((entry) => entry.step), Array.from({ length: 30 }, (_, i) => 76 + i));

  list.moved(false, { step: 105, from: 'after' });
  list.moved(false, { step: 104, from: 'after' });
  assert.deepEqual([list.next(false).step, list.next(true).step], [103, 104]);
  list.moved(true, { step: 104 });
  assert.deepEqual([list.next(false).step, list.next(true).step], [104, 105]);

  const saved = list.save();
  list.push({ step: 200 });
  assert.equal(list.next(true), undefined, '走了新的一步，原来退掉的不能再重做');
  list.load(saved);
  assert.deepEqual([list.next(false).step, list.next(true).step], [104, 105]);
  list.branch();
  assert.equal(list.next(true), undefined, '画面内拖动一下也一样');
  const before = changes;
  list.branch();
  assert.equal(changes, before, '没有可以重做的就不用通知');
  list.load();
  assert.equal(list.next(false), undefined);
});

test('拿回当时的画面时，位置照旧，备注、状态和标签以现在的为准', () => {
  const key = (edge) => `${edge.from}->${edge.to}`;
  const kept = { nodes: [{ id: 'a', x: 1, note: '旧' }, { id: 'b', x: 2, color: 'red' }, { id: 'gone', x: 3, note: '留着' }],
    edges: [{ from: 'a', to: 'b', points: [[0, 0]], labels: [{ id: 1 }] }] };
  const present = { nodes: [{ id: 'a', x: 90, note: '新' }, { id: 'b', x: 91 }, { id: 'c', x: 92 }],
    edges: [{ from: 'a', to: 'b', points: [[9, 9]], labels: null }] };
  assert.deepEqual(withPresentNotes(kept, present, key), {
    nodes: [{ id: 'a', x: 1, note: '新' }, { id: 'b', x: 2 }, { id: 'gone', x: 3, note: '留着' }],
    edges: [{ from: 'a', to: 'b', points: [[0, 0]], labels: null }] });
});

/** 画面的样子：每个函数和变量的位置、连线、视角、点选。 */
const picture = (u) => u.evaluate(`(() => {
  const { view, cam, selected } = window.__cg, round = (v) => Math.round(v * 1000) / 1000;
  return ({ nodes: view.nodes.map(({ id, x, y, w, h }) => [id, x, y, w, h]).sort(), edges: view.edges.map((e) => [e.from, e.to, e.points]),
    cam: [cam.x, cam.y, cam.k].map(round), selected: selected.node });
})()`);
const spot = (u, name) => u.evaluate(`(() => { const { x, y } = window.__cg.view.nodes.find((n) => n.name === '${name}'); return [x, y]; })()`);
const next = (u, redoing = false) => u.evaluate(`import('/lib/hooks.js').then(({ hooks }) => hooks.undoLabel(${redoing}))`);
const redo = (u) => u.key('y', 'KeyY', 89, 2);
/** 双击解锁后按住拖动，和用户一样。 */
async function drag(u, name, dx, dy) {
  const [x, y] = await u.evaluate(`(() => {
    const n = window.__cg.view.nodes.find((node) => node.name === '${name}'), { x, y, k } = window.__cg.cam, r = document.getElementById('cv').getBoundingClientRect();
    return [r.left + x + (n.x + n.w / 2) * k, r.top + y + (n.y + n.h / 2) * k];
  })()`);
  const mouse = (type, clickCount) => u.br.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount });
  for (const count of [1, 2]) { await mouse('mousePressed', count); await mouse('mouseReleased', count); }
  await u.br.drag(x, y, x + dx, y + dy);
  await u.settle();
  // 松手后线条还会在后台修整一次，算在这一步里
  await u.br.waitFor("import('/lib/refine-later.js').then(({ pendingRefine }) => !pendingRefine(window.__cg.view))");
}

test('拖动、加入、移出、勾变量按先后一步一步退，再一步一步重做，画面和当时一样', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  const seen = [await picture(u)], names = [];
  const did = async (action, name) => {
    await action();
    assert.equal(await next(u), name);
    assert.equal(await next(u, true), '', '新的一步之后没有可重做的');
    names.push(name);
    seen.push(await picture(u));
  };
  await did(() => drag(u, 'shift_leaf', 0, 90), '移动位置');
  await did(() => u.add('diag_clear'), '加入 diag_clear');
  // 在界面上勾选前要先点文件框，点选会变；这里只看次序
  await did(() => u.hook("hooks.toggleVar('var::g_speed', true)"), '画出变量 g_speed');
  await did(() => u.add('adc_poll'), '加入 adc_poll');
  await did(() => u.remove('shift_mid'), '移出 shift_mid');
  assert.equal(new Set(seen.map((view) => JSON.stringify(view))).size, seen.length, '每一步画面都变了');

  // 以前删除过了 20 秒就退不回来
  await u.evaluate('(() => { const now = Date.now; Date.now = () => now() + 25_000; })()');
  for (let i = names.length - 1; i >= 0; i--) {
    await u.undo();
    // 拖动之前要先双击选中，撤销拖动以后仍选中它
    assert.deepEqual(await picture(u), i ? seen[i] : { ...seen[0], selected: fn('shift_leaf') }, `撤销「${names[i]}」以后`);
    assert.equal(await next(u, true), names[i]);
  }
  await redo(u);
  assert.deepEqual(await picture(u), seen[1]);
  await u.key('Z', 'KeyZ', 90, 10);
  assert.deepEqual(await picture(u), seen[2], 'Ctrl+Shift+Z 也是重做');
  for (let i = 3; i < seen.length; i++) {
    await redo(u);
    assert.deepEqual(await picture(u), seen[i], `重做「${names[i - 1]}」以后`);
  }
  await redo(u);
  assert.deepEqual(await picture(u), seen.at(-1), '没有可重做的了，画面不动');
  assert.deepEqual(await u.alerts(), []);
});

test('撤销后又做了新的一步，就不能再重做原来的', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await u.undo();
  assert.equal(await next(u, true), '加入 diag_clear');
  await drag(u, 'shift_leaf', 0, 90);
  assert.equal(await next(u, true), '');
  const moved = await spot(u, 'shift_leaf');
  await redo(u);
  assert.equal(await u.shown(), 'shift_leaf+shift_mid+shift_top');
  assert.deepEqual(await spot(u, 'shift_leaf'), moved);
  await u.undo();
  assert.notDeepEqual(await spot(u, 'shift_leaf'), moved);
  assert.equal(await next(u), '换成另一张图', '再往前是打开书签那一步');
});

test('撤销时服务端跟着恢复：移出只在本图生效，删掉的连线回来，后来写的备注留着', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  const hidden = async (name) => (await ws.get('/api/node?id=' + encodeURIComponent(fn(name)))).hidden;
  // 撤销恢复局部排除，其他画布的函数保持可见。
  await u.remove('shift_leaf');
  assert.equal(await hidden('shift_leaf'), false);
  assert.equal(await u.shown(), 'shift_mid+shift_top');
  await u.add('shift_leaf');
  assert.equal(await hidden('shift_leaf'), false);
  await u.undo();
  assert.equal(await hidden('shift_leaf'), false);
  assert.equal(await u.shown(), 'shift_mid+shift_top');
  await u.undo();
  assert.equal(await hidden('shift_leaf'), false);
  assert.equal(await u.shown(), 'shift_leaf+shift_mid+shift_top');

  // 选中一条连线删掉，撤销后画布和服务端都回来
  const edges = () => u.evaluate("window.__cg.view.edges.map((e) => e.from.split('::')[1] + '>' + e.to.split('::')[1]).sort().join()");
  const all = await edges();
  await u.evaluate("import('/lib/hooks.js').then(({ hooks }) => hooks.selectEdge(window.__cg.view.edges.find((e) => e.to.endsWith('::shift_leaf'))))");
  await u.key('Delete', 'Delete', 46);
  assert.equal(await edges(), 'shift_top>shift_mid');
  assert.equal(await next(u), '移出一条连线');
  await u.undo();
  assert.equal(await edges(), all);
  assert.equal((await ws.get('/api/view?root=' + encodeURIComponent(fn('shift_top')) + '&down=2')).edges.length, 2);

  // 加入之后写的备注，不会因为撤销加入而从画面上消失
  await u.add('diag_clear');
  await u.evaluate(`import('/lib/api.js').then(async ({ api }) => { await api.overlay({ nodeId: '${fn('shift_mid')}', data: { note: '后来写的' } });
    window.__cg.view.nodes.find((n) => n.name === 'shift_mid').note = '后来写的'; })`);
  await u.undo();
  assert.equal(await u.evaluate("window.__cg.view.nodes.find((n) => n.name === 'shift_mid').note"), '后来写的');
  await drag(u, 'shift_leaf', 0, 80);
  assert.equal(await next(u), '移动位置');
  await u.undo();
  assert.equal(await next(u), '换成另一张图', '拿回来的画面不会多算一步');
  assert.deepEqual(await u.alerts(), []);
});
