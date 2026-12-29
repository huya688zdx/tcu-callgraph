import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fn, openWorkspace } from './fixtures/workspace.js';
import { toolBench } from './fixtures/ai-tool-bench.mjs';
import { sameViewScope } from '../src/core/view-scope.js';

test('可恢复的本图成员与从未入图的邻居不能判作相同草稿', () => {
  const base = { roots: ['Task'], up: 0, down: 1, omitted: ['n:A', 'n:B'] };
  const scope = { ...base, memberIds: ['Task', 'A'] };
  assert.equal(sameViewScope(scope, { ...base, memberIds: ['Task', 'B'] }), false);
  assert.equal(sameViewScope(scope, { ...base, memberIds: ['A'] }), true);
});

test('原成员局部移出后保存、关闭、重开，恢复只找回该成员，不引入排除项和新调用', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const task = fn('shift_top'), a = fn('shift_mid'), b = fn('shift_leaf');
  const { bookmark } = await ws.post('/api/bookmarks', {
    name: '局部', roots: [task], up: 0, down: 2, omitted: ['n:' + b],
  });
  assert.deepEqual(bookmark.memberIds, [a, task]);
  const u = await ws.window();
  await u.open('局部');
  assert.equal(await u.shown(), 'shift_mid+shift_top');
  await u.remove('shift_mid');
  await u.save();
  assert.equal(await u.shown(), 'shift_top');
  await u.leave();
  await ws.srv.close();
  const file = path.join(ws.one, 'main.c');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('shift_mid();', 'shift_mid(); diag_read();'));
  await ws.start();
  await u.go();
  await u.open('油压');
  await u.open('局部');
  assert.equal(await u.shown(), 'shift_top');
  await u.evaluate("document.getElementById('showOmitted').click()");
  await u.settle();
  assert.equal(await u.shown(), 'shift_mid+shift_top');
  const saved = (await ws.get('/api/bookmarks')).list.find(bm => bm.id === bookmark.id);
  assert.deepEqual(saved.memberIds, [a, task]);
  assert.deepEqual(saved.omitted, ['n:' + b, 'n:' + a]);
  await u.save();
  await u.go();
  assert.equal(await u.shown(), 'shift_mid+shift_top');
  assert.deepEqual(await ws.drafts(), {});
});

test('保存书签后源码多出调用，重开、恢复本图移出项和追加后更新都不引入新邻居', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  const original = 'shift_leaf+shift_mid+shift_top';
  assert.equal(await u.shown(), original);
  await u.saveAs('固定');
  await u.closePanel();
  assert.equal(await u.canvas(), '固定 r1 | shift_top /  / file');
  await u.leave();
  await ws.srv.close();
  const file = path.join(ws.one, 'main.c');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('shift_mid();', 'shift_mid(); diag_read();'));
  await ws.start();
  const dynamic = await ws.post('/api/view', { roots: [fn('shift_top')], up: 0, down: 2 });
  assert.ok(dynamic.nodes.some(n => n.id === fn('diag_read')));
  await u.go();
  assert.equal(await u.shown(), original);
  await u.open('油压');
  await u.open('固定');
  assert.equal(await u.shown(), original);
  await u.remove('shift_leaf');
  assert.equal(await u.shown(), 'shift_mid+shift_top');
  await u.evaluate("document.getElementById('showOmitted').click()");
  await u.settle();
  assert.equal(await u.shown(), original);
  await u.add('diag_clear');
  await u.save();
  assert.equal(await u.canvas(), '固定 r2 | shift_top / diag_clear / file');
  await u.go();
  assert.equal(await u.shown(), 'diag_clear+' + original);
  const saved = (await ws.get('/api/bookmarks')).list.find(b => b.name === '固定');
  assert.deepEqual(saved.memberIds, ['diag_clear', 'shift_leaf', 'shift_mid', 'shift_top'].map(fn));
  assert.equal(saved.down, 2);
  assert.deepEqual(await ws.drafts(), {});
});

test('成员限制只约束自动加入，空列表仍保留入口、指定变量和显式局部函数', async t => {
  const ws = await openWorkspace(t, { bookmarks: false });
  if (!ws) return;
  const scope = { roots: [fn('shift_top')], up: 0, down: 2, memberIds: [], vars: ['var::g_speed'],
    expansions: [{ root: fn('shift_leaf'), up: 0, down: 0 }] };
  const graph = await ws.post('/api/view', scope);
  assert.deepEqual(graph.nodes.map(n => n.name).sort(), ['g_speed', 'shift_leaf', 'shift_top']);
  assert.ok(graph.edges.some(e => e.kind === 'var' && e.via === '写'));
  for (const memberIds of ['bad', [1], Array(601).fill('x')]) {
    assert.equal((await ws.post('/api/view', { ...scope, memberIds })).ok, false);
    assert.equal((await ws.post('/api/bookmarks', { ...scope, name: '无效', memberIds })).ok, false);
  }
  assert.deepEqual((await ws.get('/api/bookmarks')).list, []);
});

test('MCP 追加入口按指定层数扩充书签成员，只展开这次的新入口', async t => {
  const ws = await openWorkspace(t, { bookmarks: false });
  if (!ws) return;
  await ws.post('/api/mcp-config', { level: 'readwrite' });
  const scope = { roots: [fn('shift_top')], up: 0, down: 2, memberIds: [fn('shift_top')] };
  for (const [root, up, down, omitted, expected] of [
    ['oil_top', 0, 0, [], ['oil_top']],
    ['oil_top', 0, 1, [], ['oil_mid', 'oil_top']],
    ['oil_leaf', 2, 0, [], ['oil_leaf', 'oil_mid', 'oil_top']],
    ['oil_top', 0, 2, ['n:' + fn('oil_leaf')], ['oil_mid', 'oil_top']],
  ]) {
    await ws.post('/api/page', { ...scope, omitted });
    const { page } = await ws.post('/api/mcp-compose', { mode: 'add', roots: [fn(root)], up, down });
    const view = await ws.post('/api/view', page);
    assert.deepEqual(view.nodes.map(n => n.name).sort(), [...expected, 'shift_top']);
    assert.ok(!page.memberIds.includes(fn('shift_mid')));
    if (omitted.length) assert.ok(!page.memberIds.includes(fn('oil_leaf')));
  }
});

test('AI 追加和移除只处理本书签可见函数，不能把同入口的其他分支补回', async t => {
  const { post, get, one } = await toolBench(t, { 'main.c': [
    'void A(void) {}', 'void B(void) {}', 'void C(void) {}', 'void D(void) {}',
    'void Task(void) { A(); B(); D(); }',
  ].join('\n') });
  const scope = { roots: [fn('Task')], up: 0, down: 1, memberIds: [fn('Task'), fn('A'), fn('D')], omitted: ['n:' + fn('D')] };
  assert.ok((await (await post('/api/page', scope)).json()).ok);
  const names = async () => {
    const { page } = await get('/api/page');
    return (await (await post('/api/view', page)).json()).nodes.map(n => n.name).sort();
  };
  assert.deepEqual(await names(), ['A', 'Task']);
  const add = await one('add_to_canvas', { functions: ['C'], includeTasks: false, mode: 'add' }, { prompt: '把函数 C 加入画布' });
  assert.ok(add?.ok, JSON.stringify(add));
  assert.deepEqual(await names(), ['A', 'C', 'Task']);
  const remove = await one('remove_from_canvas', { functions: ['C'] }, { prompt: '将函数 C 从画布移除' });
  assert.ok(remove?.ok, JSON.stringify(remove));
  assert.deepEqual(await names(), ['A', 'Task']);
});
