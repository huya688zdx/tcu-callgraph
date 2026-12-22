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

  // 放弃改动回到保存的样子，撤销可以找回。
  await u.click('#bookmarkDiscard');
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
  await u.panel();
  await u.click('.bm-draft .bm-delete');
  assert.deepEqual(await ws.drafts(), {});
});

test('把书签的画布移空后离开，不留下空草稿', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.remove('shift_top');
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
