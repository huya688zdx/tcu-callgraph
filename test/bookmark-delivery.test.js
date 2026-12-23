/** 草稿存得慢、存不下、切走了工程：没保存的改动不能丢，也不能落到别处。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openWorkspace } from './fixtures/workspace.js';

const mine = 'shift_top / diag_clear / period';
const toastText = "[...document.querySelectorAll('body > [role=status]')].map((el) => el.textContent).join(' ')";
const waitToast = (u, text) => u.br.waitFor(`(${toastText}).includes(${JSON.stringify(text)})`, { interval: 50 });
async function edited(ws) {
  const u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await u.group('period');
  return u;
}

test('草稿没存下时不盖掉原来的画布，说明是哪一份，存下后自动补上', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await edited(ws);
  await u.failing('/api/drafts');
  await u.open('油压');
  assert.equal(await u.canvas(), '油压 r1 | oil_top /  / file');
  await waitToast(u, '「换挡」没保存的改动还没存下：连不上服务');
  await new Promise((resolve) => setTimeout(resolve, 1700));
  assert.equal(await ws.page(), '换挡 | ' + mine, '存下之前最近画布仍是原来那份');
  await u.go();
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine);

  await u.failing('/api/drafts');
  await u.open('油压');
  await waitToast(u, '还没存下');
  await u.click("([...document.querySelectorAll('[role=status] button')].find((el) => el.textContent === '回到那份画布'))");
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine);
  await u.open('油压');
  await u.failing(null);
  await waitToast(u, '已存成草稿');
  await u.settle();
  assert.deepEqual([await ws.page(), await ws.drafts()], ['油压 | oil_top /  / file', { 换挡: mine }]);
});

test('数据库被别的程序占着时切换书签，放开后草稿补上', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await edited(ws);
  await u.panel();
  const db = new DatabaseSync(path.join(ws.dir, 'callgraph.db'));
  // 工作区的 after 先注册，届时就要删除目录。Windows 上必须先关掉这里的第二个连接。
  try {
    db.exec('BEGIN IMMEDIATE');
    await u.open('油压');
    await waitToast(u, '数据库正被其他程序占用');
    db.exec('ROLLBACK');
  } finally {
    db.close();
  }
  await waitToast(u, '已存成草稿');
  await u.settle();
  assert.deepEqual([await ws.page(), await ws.drafts()], ['油压 | oil_top /  / file', { 换挡: mine }]);
});

test('草稿还在路上就重新打开书签，带回的仍是没保存的改动', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await edited(ws);
  await u.stall('/api/drafts');
  await u.open('油压');
  await u.held();
  assert.equal(await ws.page(), '换挡 | ' + mine);
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine);
  await u.release();
  await u.add('adc_poll');
  await u.save();
  await u.settle();
  assert.deepEqual([await ws.marks(), await ws.drafts()],
    [{ 换挡: 'r2 shift_top / diag_clear+adc_poll / period', 油压: 'r1 oil_top /  / file' }, {}]);
});

test('切工程时还在排队的草稿送到自己的工程', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await edited(ws);
  await u.stall('/api/drafts');
  await u.open('油压');
  await u.held();
  await u.group('period');
  await u.alone('adc_poll');
  await u.openProject(ws.two);
  await u.release();
  await u.br.waitFor('!window.requests.open && performance.now() - window.requests.at > 900');
  assert.deepEqual(await ws.drafts(), {});
  await u.openProject(ws.one);
  assert.equal(await u.canvas(), '换挡 r1 * | ' + mine, '草稿存下之前最近画布没有换掉，回来时接着它');
  assert.deepEqual(await ws.drafts(), { 油压: 'oil_top /  / period' });
});
