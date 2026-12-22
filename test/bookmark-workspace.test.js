/**
 * 画布和书签的关系：换画布的每一条路都要同时决定画布属于哪个书签，
 * 否则下一次保存会写进别的书签。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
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
