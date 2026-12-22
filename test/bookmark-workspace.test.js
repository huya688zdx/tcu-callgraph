/**
 * 画布和书签的关系：换画布的每一条路都要同时决定画布属于哪个书签，
 * 否则下一次保存会写进别的书签。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openWorkspace } from './fixtures/workspace.js';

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
