/** 没保存的改动属于它的书签：换画布、刷新、重启、切工程都要找得回来，保存或放弃后不能再冒出来。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openWorkspace } from './fixtures/workspace.js';

test('切走再打开书签时带回没保存的分组、函数和变量，重启与切工程后仍在', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  let u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await u.toggleVar('g_speed');
  await u.group('period');
  const mine = 'shift_top / diag_clear / period / g_speed';
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine);
  await u.open('油压');
  assert.equal(await u.canvas(), '油压 r1 | oil_top /  / file');
  assert.equal((await ws.drafts()).换挡, mine);
  await u.panel();
  assert.match(await u.evaluate("[...document.querySelectorAll('.bm')].find((r) => r.textContent.includes('换挡')).textContent"), /有未保存草稿/);
  await u.closePanel();

  await u.openProject(ws.two);
  await u.openProject(ws.one);
  await u.go();
  await ws.srv.close();
  await u.close();
  await ws.start();
  u = await ws.window();
  assert.equal(await u.canvas(), '油压 r1 | oil_top /  / file');
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine);
  assert.equal((await ws.drafts()).换挡, undefined, '摆回画布后不再另留一份');
  await u.go();
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine);

  // 面板和工具栏共用确认逻辑，取消不能改变草稿。
  await u.panel();
  await u.click("([...document.querySelectorAll('#bookmarkSummary button')].find(b=>b.textContent==='放弃改动'))");
  await u.click('.confirm-modal [data-cancel]');
  await u.closePanel();
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine);
  // 放弃改动回到保存的样子，撤销可以找回。
  await u.click('#bookmarkDiscard');
  await u.click('.confirm-modal [data-cancel]');
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine);
  await u.click('#bookmarkDiscard');
  await u.click('.confirm-modal [data-ok]');
  assert.equal(await u.canvas(), '换挡 r1 | shift_top /  / file');
  await u.undo();
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine);
  await u.save();
  await u.open('油压');
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r2 | ' + mine);
  assert.equal((await ws.drafts()).换挡, undefined);
});

test('未命名画布和被替换的画布也存成草稿，撤销带回后不留旧的一份', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.add('adc_poll');
  await u.open('换挡');
  assert.deepEqual(await ws.drafts(), { '': 'diag_read / adc_poll / file' });
  await u.undo();
  assert.equal(await u.canvas(), '- | diag_read / adc_poll / file');
  assert.deepEqual(await ws.drafts(), {}, '撤销已经把它带回画布');

  await u.open('换挡');
  await u.add('diag_clear');
  await u.alone('oil_top');
  assert.deepEqual(await ws.drafts(), { '': 'diag_read / adc_poll / file', 换挡: 'shift_top / diag_clear / file' });
  await u.panel();
  await u.click('.bm-draft .bm-open');
  assert.equal(await u.canvas(), '- | diag_read / adc_poll / file');
  assert.deepEqual(await ws.drafts(), { 换挡: 'shift_top / diag_clear / file' });

  // 书签删掉后草稿还在，按原名列出，打开时是未命名画布。
  await ws.post('/api/bookmarks/delete', { id: ws.换挡.id });
  await u.panel();
  await u.settle();
  assert.match(await u.evaluate("document.querySelector('.bm-draft').textContent"), /换挡（书签已删除）/);
  await u.click('.bm-draft .bm-open');
  assert.equal(await u.canvas(), '- | shift_top / diag_clear / file');
  await u.open('油压');
  assert.deepEqual(await ws.drafts(), { 换挡: 'shift_top / diag_clear / file', '': 'diag_read / adc_poll / file' }, '各留各的，书签没了仍记着原来的名字');
  await u.panel();
  await u.click('.bm-draft .bm-delete');
  await u.click('.bm-draft .bm-delete');
  assert.deepEqual(await ws.drafts(), {});
});

test('把书签的画布移空后离开，不留下空草稿', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.remove('shift_top');
  assert.equal(await u.shown(), 'shift_leaf+shift_mid');
  await u.remove('shift_mid');
  await u.remove('shift_leaf');
  assert.equal(await u.canvas(), '换挡 r1 * |  /  / file');
  await u.open('油压');
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r1 | shift_top /  / file');
});

test('恢复历史点时，正在改的书签留下草稿', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.group('period');
  const at = (await ws.events()).find((e) => e.ctx?.bookmarkName === '油压').id;
  await u.review(at);
  await u.click('#reviewRestore');
  assert.equal(await u.canvas(), '油压 r1 | oil_top /  / file');
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top /  / period');
});

test('别的窗口存下的草稿不会被本窗口的保存删掉', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  const other = await ws.window();
  await other.open('换挡');
  await other.add('diag_read');
  await other.open('油压');
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top / diag_read / file', '草稿跟着书签走，哪个窗口打开都看得到');
  await other.open('换挡');
  await other.add('adc_poll');
  await other.open('油压');
  await u.save();
  assert.equal((await ws.drafts()).换挡, 'shift_top / adc_poll / file');
});

const savedEvent = async (ws, name) => (await ws.events()).find((e) => e.op === 'bookmark.save' && e.ctx?.bookmarkName === name).id;
const draftOf = (name) => `「${name}」没保存的改动`;

test('恢复历史后，恢复前没保存的改动仍列在当前书签下，切换、刷新和保存都不会带走它', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  const mine = 'shift_top / diag_clear / period';
  await u.open('换挡');
  await u.add('diag_clear');
  await u.group('period');
  await u.review(await savedEvent(ws, '换挡'));
  await u.click('#reviewRestore');
  assert.equal(await u.canvas(), '换挡 r1 | shift_top /  / file');
  await u.open('油压');
  assert.equal((await ws.drafts()).换挡, mine);
  await u.go();
  await u.undo();
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine);

  // 恢复出来的画布另改一份，两份各留各的；存哪一份都只收走那一份。
  await u.review(await savedEvent(ws, '换挡'));
  await u.click('#reviewRestore');
  await u.add('adc_poll');
  await u.open('油压');
  assert.equal((await ws.drafts()).换挡, 'shift_top / adc_poll / file ; ' + mine);
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top / adc_poll / file', '打开书签带回最近的一份');
  await u.go();
  await u.save();
  assert.equal((await ws.drafts()).换挡, mine);
  await u.row(draftOf('换挡'), '.bm-open');
  assert.match(await u.canvas(), /^换挡 r1 \* \| shift_top \/ diag_clear \/ period$/);
  assert.equal((await ws.drafts()).换挡, undefined);
  await u.open('油压');
  assert.equal((await ws.drafts()).换挡, mine);
});

test('打开草稿后撤销，草稿回到列表里', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  const loose = 'adc_poll / diag_clear / period';
  await u.alone('adc_poll');
  await u.add('diag_clear');
  await u.group('period');
  await u.open('油压');
  await u.go();
  await u.open('未命名画布');
  assert.equal(await u.canvas(), '- | ' + loose);
  assert.deepEqual(await ws.drafts(), {});
  await u.undo();
  assert.equal(await u.canvas(), '油压 r1 | oil_top /  / file');
  assert.deepEqual(await ws.drafts(), { '': loose });

  await u.open('换挡');
  await u.add('diag_read');
  await u.open('油压');
  await ws.post('/api/bookmarks/delete', { id: ws.换挡.id });
  await u.go();
  await u.open('换挡（书签已删除）');
  await u.undo();
  await u.go();
  assert.deepEqual(await ws.drafts(), { 换挡: 'shift_top / diag_read / file', '': loose }, '书签没了的草稿也一样，仍记着原来的名字');
});

test('替换别的书签后，它原来的草稿仍在，保存、刷新都不删', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('油压');
  await u.group('period');
  await u.open('换挡');
  await u.add('diag_clear');
  await u.row('油压', '.bm-replace');
  await u.click("(document.querySelector('.confirm-modal [data-ok]'))");
  await u.closePanel();
  await u.go();
  assert.equal(await u.canvas(), '油压 r2 | shift_top / diag_clear / file');
  await u.add('adc_poll');
  await u.save();
  assert.deepEqual(await ws.drafts(), { 油压: 'oil_top /  / period' });
  await u.row(draftOf('油压'), '.bm-open');
  assert.match(await u.canvas(), /^油压 .*\| oil_top \/  \/ period$/);
});

test('几份未命名画布各留各的；点一下就能重开的、和书签一模一样的不留', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.alone('adc_poll');
  await u.add('diag_clear');
  await u.add('diag_read');
  await u.open('油压');
  await u.alone('shift_mid');
  await u.alone('adc_poll');
  await u.add('oil_mid');
  await u.open('换挡');
  assert.deepEqual(await ws.drafts(), { '': 'adc_poll / oil_mid / file ; adc_poll / diag_clear+diag_read / file' });
  await u.add('diag_read');
  await u.save();
  await u.panel();
  await u.click("([...document.querySelectorAll('#bookmarkSummary button')].find((b) => b.textContent === '脱离书签'))");
  await u.open('油压');
  assert.deepEqual(await ws.drafts(), { '': 'adc_poll / oil_mid / file ; adc_poll / diag_clear+diag_read / file' });

  for (let i = 0; i < 25; i++) {
    await ws.post('/api/drafts', { canvas: 'c' + i, scope: { roots: ['main.c::adc_poll'], expansions: [{ root: 'main.c::oil_leaf', up: 0, down: i % 20 }], up: i } });
  }
  assert.equal((await ws.get('/api/bookmarks')).drafts.length, 20, '面板写明只留最近 20 份');
  await u.panel();
  assert.match(await u.evaluate("document.querySelector('.bm-older').textContent"), /更早的草稿（19）.*最近 20 份/s);
});

test('AI 在回看期间替换画布，回到最新后撤销仍能取回原画布', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  await ws.post('/api/mcp-config', { level: 'readwrite' });
  const u = await ws.window();
  await u.open('换挡');
  await u.group('period');
  await u.review(await savedEvent(ws, '油压'));
  await ws.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'cg_compose_view', arguments: { mode: 'replace', roots: ['main.c::oil_leaf'], down: 0 } } });
  await u.click('#reviewExit');
  assert.equal(await u.canvas(), '- | oil_leaf /  / period');
  await u.undo();
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top /  / period');
  await u.open('油压');
  assert.equal((await ws.drafts()).换挡, 'shift_top /  / period');
});

test('「放弃改动」的提示只管它说的那份画布，换了画布就收起来', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  const button = "[...document.querySelectorAll('body > [role=status] button')].find((el) => el.textContent === '放弃改动' && el.parentElement.style.opacity === '1')";
  await u.open('换挡');
  await u.add('diag_clear');
  await u.open('油压');
  await u.open('换挡');
  assert.ok(await u.evaluate(`!!${button}`));
  await u.open('油压');
  assert.equal(await u.evaluate(`!!${button}`), false);
  await u.open('换挡');
  await u.click(`(${button})`);
  await u.click('.confirm-modal [data-ok]');
  assert.equal(await u.canvas(), '换挡 r1 | shift_top /  / file');
  assert.equal(await u.evaluate(`!!${button}`), false, '用过之后也收起来');

  // 点下去之后、列表回来之前换了画布：不能把新画布上的改动当成要放弃的。
  await u.undo();
  await u.panel();
  await u.hold('/api/bookmarks');
  await u.evaluate(`void import('/lib/hooks.js').then(({ hooks }) => hooks.applyBookmark({ id: ${ws.换挡.id} }, { discard: true }))`);
  await u.held();
  await u.closePanel();
  await u.alone('oil_top');
  await u.add('adc_poll');
  await u.release();
  assert.equal(await u.canvas(), '换挡 r1 | shift_top /  / file');
  assert.equal((await ws.drafts())[''], 'oil_top / adc_poll / file');
});
