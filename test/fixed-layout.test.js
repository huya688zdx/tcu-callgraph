import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { layoutElk } from '../src/core/layout-elk.js';
import { restorePositions } from '../src/core/fixed-layout.js';
import { openWorkspace } from './fixtures/workspace.js';

const coords = nodes => nodes.map(n => [n.id, n.x, n.y]).sort();
const apart = (a, b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
function check(view, anchors) {
  const byId = new Map(view.nodes.map(n => [n.id, n]));
  for (const [id, x, y] of anchors) assert.deepEqual([byId.get(id).x, byId.get(id).y], [x, y], id);
  for (const [i, a] of view.nodes.entries()) {
    for (const b of view.nodes.slice(i + 1)) assert.ok(apart(a, b), a.id + ' / ' + b.id);
    for (const g of [...view.groups, ...view.containers]) {
      if (!g.root && g.id !== a.group && !a.group?.startsWith(g.id + '/')) continue;
      assert.ok(g.x <= a.x && g.y <= a.y && g.x + g.w >= a.x + a.w && g.y + g.h >= a.y + a.h, g.id + ' / ' + a.id);
    }
  }
}
test('真实布局增量补点：三种分组保留手拖坐标，重新布线，框仍容纳内容', async () => {
  const nodes = Array.from({ length: 9 }, (_, i) => ({ id: 'f' + i, file: 'app/path/a.c', name: 'f' + i }));
  const edges = nodes.slice(1).map(n => ({ from: 'f0', to: n.id, kind: 'call' }));
  for (const groupMode of ['flat', 'file', 'period']) {
    const options = { groupMode, group: groupMode !== 'flat', rootLabel: '工程' };
    const old = await layoutElk(nodes.slice(0, 4), edges, options);
    old.nodes[1].x += 6.25;
    const anchors = coords(old.nodes);
    const added = await layoutElk(nodes, edges, { ...options, anchors });
    check(added, anchors);
    assert.ok(added.edges.every(e => e.points.length >= 2));
    const reopened = await layoutElk(nodes, edges, { ...options, anchors: coords(added.nodes) });
    assert.deepEqual(coords(reopened.nodes), coords(added.nodes));
  }
});
test('已有三百个节点，再接入三十个与旧坐标冲突的节点', () => {
  const nodes = Array.from({ length: 330 }, (_, i) => ({ id: 's' + i, x: 60 + (i % 15) * 192,
    y: 90 + Math.floor(i % 300 / 15) * 100, w: 123, h: 56 }));
  const anchors = coords(nodes.slice(0, 300));
  const view = { nodes, groups: [], containers: [], edges: nodes.slice(300).map((n, i) => ({ from: nodes[i].id, to: n.id })) };
  restorePositions(view, anchors);
  check(view, anchors);
});
test('整图适配给可点击的顶部图例留出空间，首行节点中心可直接双击', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  await ws.srv.close();
  const tree = Array.from({ length: 80 }, (_, i) => 'void Shift' + i + '(void) { ' +
    [1, 2, 3].map(k => 3 * i + k).filter(j => j < 80).map(j => 'Shift' + j + '();').join(' ') + ' }');
  fs.writeFileSync(path.join(ws.one, 'Shift.c'), tree.reverse().join('\n'));
  await ws.start();
  await ws.post('/api/bookmarks', { name: 'TCU', roots: ['Shift.c::Shift0'], up: 0, down: 6, groupMode: 'flat' });
  const u = await ws.window({ width: 1680, height: 1000 });
  await u.open('TCU');
  const point = await u.evaluate(`(() => {
    const { view, cam } = window.__cg;
    const n = view.nodes.find(n => n.id === 'Shift.c::Shift0'), r = cv.getBoundingClientRect();
    const x = r.left + cam.x + (n.x + n.w / 2) * cam.k, y = r.top + cam.y + (n.y + n.h / 2) * cam.k;
    const clear = view.nodes.every(node => r.top + cam.y + node.y * cam.k >= legend.getBoundingClientRect().bottom);
    return { x, y, clear, count: view.nodes.length, target: document.elementFromPoint(x, y)?.id };
  })()`);
  assert.equal(point.count, 80);
  assert.equal(point.clear, true);
  assert.equal(point.target, 'cv');
  const { x, y } = point;
  for (const type of ['mousePressed', 'mouseReleased']) await u.br.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 2 });
  assert.equal(await u.evaluate('window.__cg.selected.node'), 'Shift.c::Shift0');
});

test('双击后手拖、添加、存书签、刷新、切换、重排、撤销均保留可恢复的位置', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  await ws.srv.close();
  fs.writeFileSync(path.join(ws.one, 'adc.c'), 'void sample(void) {}\nvoid adc_main(void) { sample(); }\n');
  await ws.start();
  await ws.post('/api/mcp-config', { level: 'readwrite' });
  const u = await ws.window();
  await u.open('换挡');
  await u.group('flat');
  const read = () => u.evaluate('window.__cg.view.nodes.map(n => [n.id,n.x,n.y]).sort()');
  const original = await read();
  const { x, y } = await u.evaluate(`(() => {
    const n = window.__cg.view.nodes[0], { x, y, k } = window.__cg.cam, r = document.getElementById('cv').getBoundingClientRect();
    return { x: r.left + x + (n.x + n.w / 2) * k, y: r.top + y + (n.y + n.h / 2) * k };
  })()`);
  await u.br.click(x, y);
  for (const type of ['mousePressed', 'mouseReleased']) await u.br.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 2 });
  await u.br.drag(x, y, x + 26, y + 36, { steps: 6 });
  await u.settle();
  const moved = await read();
  assert.notDeepEqual(moved, original);
  const cam = await u.evaluate('window.__cg.cam');
  await u.add('diag_clear');
  const manual = await read();
  assert.equal(manual.length, moved.length + 1);
  assert.deepEqual(manual.filter(([id]) => !id.endsWith('::diag_clear')), moved);
  assert.deepEqual(await u.evaluate('window.__cg.cam'), cam);
  const selected = await u.evaluate('window.__cg.selected.node');
  assert.ok(selected);
  for (const root of ['main.c::oil_top', 'adc.c::adc_main']) {
    const before = await read();
    const result = await ws.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'cg_compose_view', arguments: { mode: 'add', roots: [root], down: 2 } } });
    assert.ok(result.result && !result.result.isError, JSON.stringify(result));
    await u.br.waitFor(`window.__cg.view.nodes.some(n => n.id === ${JSON.stringify(root)})`).catch(async err => {
      throw new Error(err.message + JSON.stringify([result, await u.evaluate('window.requests.failed'), await u.toast(), await ws.page()]));
    });
    await u.settle();
    assert.deepEqual((await read()).filter(([id]) => before.some(([old]) => old === id)), before);
    assert.equal(await u.evaluate('window.__cg.selected.node'), selected);
    assert.deepEqual(await u.evaluate('window.__cg.cam'), cam);
  }
  const added = await read();
  assert.equal(added.length, manual.length + 5);
  await u.save();
  const mark = (await ws.get('/api/bookmarks')).list.find(b => b.name === '换挡');
  assert.deepEqual(mark.positions, added);
  await u.go();
  assert.deepEqual(await read(), added);
  await u.open('油压');
  await u.open('换挡');
  assert.deepEqual(await read(), added);
  assert.doesNotMatch(await u.canvas(), /\*/);
  await u.click('#resetLayout');
  await u.settle();
  assert.notDeepEqual(await read(), added);
  await u.undo();
  assert.deepEqual(await read(), added);
  await u.click('#resetLayout');
  await u.save();
  assert.equal((await ws.get('/api/bookmarks')).list.find(b => b.name === '换挡').positions, undefined);
});

test('跨车型新增同名函数时保留旧坐标，兄弟车型的目录框不压住彼此', async () => {
  const nodes = ['vehicle/x223/app/shift.c', 'vehicle/x222/app/shift.c', 'common/lib.c']
    .map(file => ({ file, id: file + '::Shift', name: 'Shift', w: 120, h: 44 }));
  const edges = nodes.slice(0, 2).map(n => ({ from: n.id, to: nodes[2].id, kind: 'call' }));
  const anchors = [[nodes[0].id, 290, 220], [nodes[2].id, 510, 220]];
  const view = await layoutElk(nodes, edges, { anchors });
  check(view, anchors);
  const frame = id => view.containers.find(c => c.id === 'vehicle/' + id);
  assert.ok(apart(frame('x223'), frame('x222')));
});

test('自动增量加图不把坐标固化进书签，手调负坐标仍在根框内', async t => {
  const nodes = [{ id:'entry', file:'a/x.c', name:'Entry' }];
  const view = await layoutElk(nodes, [], { anchors:[['entry',-200,-80]], rootLabel:'工程' });
  check(view, [['entry',-200,-80]]);
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await u.save();
  const b = (await ws.get('/api/bookmarks')).list.find(item => item.name === '换挡');
  assert.equal(b.positions, undefined);
  assert.ok(b.expansions.some(item => item.root.endsWith('::diag_clear')));
});

test('旧文件四周被占满时，新增不能把旧框直接拉过相邻文件', async () => {
  const files = ['a','b','c','d','e','a'];
  const nodes = files.map((file,i)=>({id:'n'+i,name:'n'+i,file:file+'.c',w:120,h:44}));
  const anchors = [[320,260],[100,260],[540,260],[320,134],[320,386]].map(([x,y],i)=>['n'+i,x,y]);
  const previous = await layoutElk(nodes.slice(0,5), [], { anchors });
  const view = await layoutElk(nodes, [], { anchors, previous });
  for (const [i, box] of view.groups.entries()) for (const other of view.groups.slice(i+1)) {
    assert.ok(apart(box,other), box.id + ' / ' + other.id);
  }
  assert.equal(view.nodes.length, 6);
});

test('负坐标文件在原位追加同文件函数，根框给节点和连线留出标题高度', async () => {
  const nodes = ['start', 'next'].map(id => ({ id, name: id, file: 'FS/ctrl.c' }));
  const anchors = [['start', -950, -440]];
  const view = await layoutElk(nodes, [{ from: 'start', to: 'next', kind: 'call' }], { anchors, rootLabel: '工程' });
  check(view, anchors);
  const next = view.nodes.find(n => n.id === 'next');
  assert.ok(next.x < -400 && next.y < -200);
  const root = view.containers.find(box => box.root);
  for (const box of [...view.groups, ...view.containers.filter(b => !b.root)]) assert.ok(box.y >= root.y + 32);
  for (const edge of view.edges) for (const [x, y] of edge.points) {
    assert.ok(x >= root.x && x <= root.x + root.w && y >= root.y + 32 && y <= root.y + root.h);
  }
});
