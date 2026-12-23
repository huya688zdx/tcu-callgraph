/**
 * 画布和书签的关系：换画布的每一条路都要同时决定画布属于哪个书签，
 * 否则下一次保存会写进别的书签。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fn, openWorkspace } from './fixtures/workspace.js';

test('撤销书签切换时画布和绑定一起回来，再保存不会写进另一个书签', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.open('油压');
  await u.undo();
  assert.equal(await u.canvas(), '换挡 r1 | shift_top /  / file');
  await u.save();
  assert.deepEqual(await ws.scopes(), { 换挡: 'shift_top /  / file', 油压: 'oil_top /  / file' });

  // 同一个书签里撤销：绑定留在刚保存的版本上，撤销的结果是未保存改动。
  await u.add('diag_clear');
  await u.save();
  await u.undo();
  assert.match(await u.canvas(), /^换挡 r\d \* \| shift_top \/  \/ file$/);
  assert.equal((await ws.scopes()).换挡, 'shift_top / diag_clear / file');
  // 未命名的画布也一样，退回去就不再属于任何书签。
  await u.undo();
  assert.equal(await u.canvas(), '- | diag_read /  / file');
});

test('撤销只退回画布上的改动，不改回另存或脱离之前的归属', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await u.saveAs('丙');
  await u.closePanel();
  await u.undo();
  assert.equal(await u.canvas(), '丙 r1 * | shift_top /  / file');
  await u.add('adc_poll');
  await u.save();
  assert.deepEqual(await ws.marks(), { 换挡: 'r1 shift_top /  / file', 油压: 'r1 oil_top /  / file', 丙: 'r2 shift_top / adc_poll / file' });

  await u.group('period');
  await u.panel();
  await u.click("([...document.querySelectorAll('#bookmarkSummary button')].find((b) => b.textContent === '脱离书签'))");
  await u.closePanel();
  await u.undo();
  assert.equal(await u.canvas(), '- | shift_top / adc_poll / file');
  await u.undo();
  assert.equal(await u.canvas(), '- | shift_top /  / file');
});

test('一路撤销到自己保存之前，显示为未保存的差别，不说成别处更新', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.open('油压');
  await u.open('换挡');
  await u.add('diag_clear');
  await u.save();
  for (let i = 0; i < 3; i++) await u.undo();
  assert.equal(await u.canvas(), '换挡 r2 * | shift_top /  / file');
  assert.match(await u.toolbar(), /^🔖 换挡 · 未保存/);
  assert.equal((await ws.drafts()).换挡, undefined, '同样的内容已经在画布上');
});

test('切换书签途中画布与绑定始终成对，这时保存或刷新都不会错绑', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.hold('/api/page');
  await u.row('油压', '.bm-open');
  await u.held();
  assert.equal(await u.canvas(), '油压 r1 | oil_top /  / file');
  assert.equal(await ws.page(), '油压 | oil_top /  / file');
  await u.closePanel();
  await u.save();
  assert.deepEqual(await ws.scopes(), { 换挡: 'shift_top /  / file', 油压: 'oil_top /  / file' });
  await u.go();
  assert.equal(await u.canvas(), '油压 r1 | oil_top /  / file');
});

test('恢复历史后画布归当时的书签，刷新前后一致；书签已删除时不绑定', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await ws.post('/api/overlay', { nodeId: fn('shift_mid'), data: { note: '换挡时的备注' } });
  const noted = (await ws.events())[0].id;
  await u.open('油压');
  await u.add('adc_poll');
  await u.review(noted);
  await u.click('#reviewRestore');
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top / diag_clear / file');
  await u.save();
  assert.deepEqual(await ws.scopes(), { 换挡: 'shift_top / diag_clear / file', 油压: 'oil_top /  / file' });

  // 服务端已恢复、页面还没装上画布就刷新，结果要和不刷新一样：对照书签的当前版本仍有改动。
  const opened = (await ws.events()).find((e) => e.op === 'bookmark.save' && e.ctx.bookmarkName === '油压').id;
  await ws.post('/api/bookmarks/update', { id: ws.油压.id, expectedRevision: 1, roots: [fn('oil_mid')] });
  await u.review(opened);
  await u.hold('/api/restore');
  await u.click('#reviewRestore');
  await u.held();
  assert.equal(await ws.page(), '油压 | oil_top /  / file');
  await u.go();
  assert.equal(await u.canvas(), '油压 r2 * | oil_top /  / file');

  await ws.post('/api/bookmarks/delete', { id: ws.换挡.id });
  await u.review(noted);
  await u.click('#reviewRestore');
  assert.equal(await u.canvas(), '- | shift_top / diag_clear / file');
});

test('回到最新时取回本窗口的画布，不换成另一个窗口的', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await u.review((await ws.events()).find((e) => e.ctx?.bookmarkName === '油压').id);
  const other = await ws.window();
  await other.open('油压');
  await other.add('adc_poll');
  assert.equal(await ws.page(), '油压 | oil_top / adc_poll / file');
  await u.click('#reviewExit');
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top / diag_clear / file');
  await u.save();
  assert.deepEqual(await ws.scopes(), { 换挡: 'shift_top / diag_clear / file', 油压: 'oil_top /  / file' });
});

test('只用「直接加入」搭起来的画布可以另存、更新和记录检查点', async (t) => {
  const ws = await openWorkspace(t, { bookmarks: false });
  if (!ws) return;
  const u = await ws.window();
  assert.equal(await u.button(), '', '空画布没有可保存的内容');
  await u.add('shift_top');
  await u.add('shift_mid');
  await u.save();
  await u.type('#bookmarkName', '我的图');
  await u.click('#bookmarkSave');
  assert.equal(await u.feedback(), '已保存');
  assert.match(await u.evaluate("document.querySelector('.bm .meta').textContent"), /加入：shift_top, shift_mid/);
  await u.closePanel();
  await u.go();
  assert.equal(await u.canvas(), '我的图 r1 |  / shift_top+shift_mid / file');
  await u.click('#timelineBtn');
  await u.click('#tlCheckpointBtn');
  assert.ok((await ws.events()).some((e) => e.op === 'view.checkpoint' && e.after.view.expansions.length === 2));
  await u.click('#timelineModal .modal-close');
  await u.alone('oil_top');
  await u.open('我的图');
  assert.equal(await u.shown(), 'shift_mid+shift_top');

  // 移走唯一的入口后仍能更新；移空以后没有内容可存。
  await u.alone('oil_top');
  await u.add('adc_poll');
  await u.saveAs('油压');
  await u.closePanel();
  await u.remove('oil_top');
  await u.save();
  assert.equal((await ws.scopes()).油压, ' / adc_poll / file');
  await u.click('#clearCanvas');
  assert.equal(await u.button(), '');
  assert.equal((await ws.scopes()).油压, ' / adc_poll / file');
});

test('仅看此函数、清空和 AI 替换都另起未命名画布，原书签保持不变，撤销可回到原画布', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  await ws.post('/api/mcp-config', { level: 'readwrite' });
  const u = await ws.window();
  const compose = async (mode, name) => {
    const { page } = await ws.get('/api/page?saved=1');
    await ws.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'cg_compose_view', arguments: { mode, roots: [fn(name)], down: 0, reason: '测试' } } });
    await u.br.waitFor(`window.__cg.view.nodes.some((n) => n.id === ${JSON.stringify(fn(name))})`);
    await u.settle();
    assert.notEqual((await ws.get('/api/page?saved=1')).page.revision, page.revision);
  };
  await u.open('换挡');
  await u.add('diag_clear');
  const mine = '换挡 r1 * | shift_top / diag_clear / file';
  for (const [name, leave, expected] of [
    ['仅看此函数', () => u.alone('adc_poll'), '- | adc_poll /  / file'],
    ['清空画布', () => u.click('#clearCanvas'), '- |  /  / file'],
    ['AI 替换', () => compose('replace', 'adc_poll'), '- | adc_poll /  / file'],
  ]) {
    await leave();
    assert.equal(await u.canvas(), expected, name);
    await u.save();
    await u.closePanel();
    assert.deepEqual(await ws.marks(), { 换挡: 'r1 shift_top /  / file', 油压: 'r1 oil_top /  / file' }, name);
    await u.undo();
    assert.equal(await u.canvas(), mine, name);
  }
  await compose('add', 'diag_read');
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top / diag_clear+diag_read / file', 'AI 追加仍是这个书签的改动');
  assert.equal(await ws.page(), '换挡 | shift_top / diag_clear+diag_read / file');
});

test('进入比较的等待期间，原画布不会先被清空', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const [before, after] = ['before', 'after'].map((name) => path.join(ws.dir, name));
  for (const root of [before, after]) fs.cpSync(ws.one, root, { recursive: true });
  const source = path.join(after, 'main.c');
  fs.writeFileSync(source, fs.readFileSync(source, 'utf8').replace('g_temp = 2', 'g_temp = 3'));
  const u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  const mine = '换挡 r1 * | shift_top / diag_clear / file';
  await u.evaluate(`(async () => {
    const { api } = await import('/lib/api.js'), { hooks } = await import('/lib/hooks.js');
    const { preview } = await api.compare(${JSON.stringify({ projectPath: ws.one, beforePath: before, afterPath: after })});
    const { roots } = await api.applyComparison({ previewId: preview.id, selectedIds: ['${fn('oil_leaf')}'], retainIds: [] });
    window.requests.hold = '/api/view';
    window.entering = hooks.applyComparison(roots);
  })()`);
  await u.held();
  assert.equal(await u.canvas(), mine);
  // 等过一次定时存档
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await u.release();
  await u.evaluate('window.entering');
  assert.equal(await u.shown(), 'oil_leaf');
  await u.go();
  await u.click('#compareExit');
  assert.equal(await u.canvas(), mine);
});

test('上一步还在存档时按撤销，等它做完就退回，不会没有反应', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  const mine = '换挡 r1 * | shift_top / diag_clear / file';
  await u.hold('/api/page');
  await u.click('#clearCanvas');
  await u.held();
  assert.equal(await u.canvas(), '- |  /  / file');
  await u.undo();
  await u.release();
  assert.equal(await u.canvas(), mine);
  assert.equal(await ws.page(), '换挡 | shift_top / diag_clear / file');
});

test('AI 追加函数的同时用户改了画布，两边的改动都留下', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  await ws.post('/api/mcp-config', { level: 'readwrite' });
  const u = await ws.window();
  const compose = (args) => ws.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cg_compose_view', arguments: args } });
  const arrived = async (name) => {
    await u.br.waitFor(`window.__cg.view.nodes.some((n) => n.id === ${JSON.stringify(fn(name))})`);
    await u.settle();
  };
  await u.open('换挡');
  await compose({ mode: 'add', functionIds: [fn('adc_poll')] });
  await u.group('period');
  await arrived('adc_poll');
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top / adc_poll / period');

  // 用户的改动还在取图时 AI 的改动到了：等它装上再合并，不能让那次请求作废。
  await u.hold('/api/view');
  await u.add('diag_clear');
  await u.held();
  await compose({ mode: 'add', functionIds: [fn('diag_read')] });
  await new Promise((resolve) => setTimeout(resolve, 900));
  await u.release();
  await arrived('diag_read');
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top / adc_poll+diag_clear+diag_read / period');
  await u.br.waitFor('performance.now() - window.requests.at > 900');
  assert.equal(await ws.page(), '换挡 | shift_top / adc_poll+diag_clear+diag_read / period');

  // 增减、深度和变量各自合并，两边都改的以用户为准
  const merged = await u.evaluate(`import('/lib/scope-diff.js').then(({ mergeScope }) => {
    const e = (root, down = 0) => ({ root, up: 0, down });
    const base = { roots: ['a'], expansions: [e('b'), e('c')], up: 0, down: 2, groupMode: 'file', vars: ['v'], hiddenVars: [] };
    return mergeScope(base, { ...base, expansions: [e('b', 1), e('c'), e('d')], groupMode: 'flat', vars: [] },
      { ...base, roots: ['a', 'x'], expansions: [e('b'), e('y')], down: 1, groupMode: 'period', vars: ['v', 'w'] });
  })`);
  assert.deepEqual(merged, { roots: ['a', 'x'], expansions: [{ root: 'b', up: 0, down: 1 }, { root: 'd', up: 0, down: 0 }, { root: 'y', up: 0, down: 0 }],
    up: 0, down: 1, groupMode: 'flat', group: false, vars: ['w'], hiddenVars: [], empty: false });
});

test('加入函数时等着的工夫换了书签，不会加到后来那个书签上', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.hold('/api/node');
  await u.add('diag_clear');
  await u.held();
  await u.open('油压');
  await u.release();
  assert.equal(await u.canvas(), '油压 r1 | oil_top /  / file');
  assert.match((await u.alerts()).join(), /未能加入函数/);
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r1 | shift_top /  / file');
});

test('连按几次撤销就退几步，不因为上一步没做完而漏掉', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  for (const name of ['diag_clear', 'adc_poll', 'oil_leaf']) await u.add(name);
  await u.evaluate('document.activeElement.blur()');
  for (let i = 0; i < 3; i++) await u.br.pressKey({ key: 'z', code: 'KeyZ', vk: 90, modifiers: 2 });
  await u.br.waitFor('!window.requests.open && performance.now() - window.requests.at > 600');
  assert.equal(await u.canvas(), '换挡 r1 | shift_top /  / file');
});

test('撤销刚把函数放回来、还在存档时就按删除，存完照样删掉；换选了别的就不删', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window(), leaf = JSON.stringify(fn('shift_leaf')), mid = JSON.stringify(fn('shift_mid'));
  const shown = `window.__cg.view.nodes.some(n => n.id === ${leaf})`;
  const press = (key, code, vk, modifiers) => u.br.pressKey({ key, code, vk, modifiers });
  const pick = (id) => u.evaluate(`import('/lib/menu.js').then(m => m.selectNode(${id}))`);
  await u.open('换挡');
  await u.evaluate('document.activeElement.blur()');
  await pick(leaf);
  await press('Delete', 'Delete', 46);
  await u.br.waitFor(`!${shown}`);
  for (const other of [true, false]) {
    await u.settle();
    await u.hold('/api/page');
    await press('z', 'KeyZ', 90, 2);
    await u.br.waitFor(`${shown} && window.__cg.selected.node === ${leaf} && window.requests.held.length`, { interval: 20 });
    await press('Delete', 'Delete', 46);
    if (other) await pick(mid);
    await u.release();
    await u.settle();
    if (!other) await u.br.waitFor(`!${shown}`);
    else {
      assert.equal(await u.evaluate(shown), true);
      await pick(leaf);
      await press('Delete', 'Delete', 46);
      await u.br.waitFor(`!${shown}`);
    }
  }
});
