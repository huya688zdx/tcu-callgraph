/** 书签在别处被改名、改范围或删除：不冒充还在，也不让用户卡在保存失败里。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fn, openWorkspace } from './fixtures/workspace.js';

test('页面关着时书签被改名或删除，重新打开后绑定与书签现状一致', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await u.leave();
  await ws.post('/api/bookmarks/rename', { id: ws.换挡.id, name: '换挡-新名' });
  await u.go();
  assert.equal(await u.canvas(), '换挡-新名 r2 * | shift_top / diag_clear / file');
  await u.save();
  assert.deepEqual(await u.alerts(), []);
  assert.equal((await ws.marks())['换挡-新名'], 'r3 shift_top / diag_clear / file');

  await u.open('油压');
  await u.add('adc_poll');
  await u.leave();
  await ws.post('/api/bookmarks/delete', { id: ws.油压.id });
  await ws.post('/api/bookmarks', { name: '油压', roots: [fn('diag_read')] });
  await u.go();
  assert.equal(await u.canvas(), '- | oil_top / adc_poll / file');
  assert.match(await u.toast(), /书签「油压」已被删除/);
  await u.save();
  assert.equal((await ws.scopes()).油压, 'diag_read /  / file', '同名的新书签不能被当成原来那个');
});

test('书签开着时在别处被删除，画布保留并说明去向；撤销跳转带回的旧绑定也会核对', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.open('油压');
  await ws.post('/api/bookmarks/delete', { id: ws.换挡.id });
  await u.undo();
  await u.br.waitFor("[...document.querySelectorAll('[role=status]')].some((el) => el.textContent.includes('书签「换挡」已被删除'))");
  assert.equal(await u.canvas(), '- | shift_top /  / file');
  await u.open('油压');
  await ws.post('/api/bookmarks/delete', { id: ws.油压.id });
  await u.br.waitFor("[...document.querySelectorAll('[role=status]')].some((el) => el.textContent.includes('书签「油压」已被删除'))");
  assert.equal(await u.canvas(), '- | oil_top /  / file');
});

test('书签在别处改过范围时给出三个出口，每个都做到它说的事', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  const mine = 'shift_top / diag_clear / file';
  // 每次都从「我改了一半，别处又存了一版」开始。theirs 是别处存的入口。
  const collide = async (theirs) => {
    await u.closePanel();
    await u.open('油压');
    const { list, drafts } = await ws.get('/api/bookmarks');
    for (const d of drafts) await ws.post('/api/drafts/delete', { canvas: d.canvas });
    const now = list.find((b) => b.name === '换挡');
    const base = await ws.post('/api/bookmarks/update', { id: now.id, expectedRevision: now.revision, roots: [fn('shift_top')], expansions: [] });
    await u.settle();
    await u.open('换挡');
    await u.add('diag_clear');
    const saved = await ws.post('/api/bookmarks/update', { id: now.id, expectedRevision: base.bookmark.revision, roots: [fn(theirs)] });
    await u.br.waitFor("document.getElementById('bookmarkBtn').textContent.includes('已在别处更新')");
    assert.match(await u.canvas(), /^换挡 r\d+ \* \| shift_top \/ diag_clear \/ file$/, '画布上的改动原样留着');
    await u.save();
    assert.equal((await ws.scopes()).换挡, theirs + ' /  / file', '保存不会悄悄盖掉别处的版本');
    assert.match(await u.evaluate("document.getElementById('bookmarkSummary').textContent"),
      new RegExp(`你的改动：\\+1 个函数（diag_clear）.*别处的改动：\\+1 个函数（${theirs}）`));
    return saved.bookmark.revision;
  };
  const choose = (label) => u.click(`([...document.querySelectorAll('#bookmarkSummary button')].find((b) => b.textContent === '${label}'))`);

  let revision = await collide('oil_leaf');
  await choose('用我的覆盖');
  assert.equal((await ws.marks()).换挡, `r${revision + 1} ${mine}`);
  assert.equal(await u.canvas(), `换挡 r${revision + 1} | ${mine}`);

  revision = await collide('oil_mid');
  await choose('放弃我的，载入最新');
  await u.click('.confirm-modal [data-cancel]');
  assert.match(await u.canvas(), /shift_top \/ diag_clear \/ file$/);
  await choose('放弃我的，载入最新');
  await u.click('.confirm-modal [data-ok]');
  assert.equal(await u.canvas(), `换挡 r${revision} | oil_mid /  / file`);
  await u.closePanel();
  await u.undo();
  assert.equal(await u.canvas(), `换挡 r${revision} * | ${mine}`, '放弃之后还能撤销找回');

  await collide('adc_poll');
  await choose('另存我的…');
  await u.br.send('Input.insertText', { text: '我的换挡' });
  await u.click('#bookmarkSave');
  assert.equal(await u.canvas(), `我的换挡 r1 | ${mine}`);
  assert.equal((await ws.scopes()).换挡, 'adc_poll /  / file');

  // 页面关着时被改，重新打开也认得出；草稿依据的是旧版本时同样处理。
  await u.open('换挡');
  await u.add('diag_read');
  await u.leave();
  const now = (await ws.get('/api/bookmarks')).list.find((b) => b.name === '换挡');
  await ws.post('/api/bookmarks/update', { id: now.id, expectedRevision: now.revision, roots: [fn('oil_top')] });
  await u.go();
  assert.match(await u.toolbar(), /换挡 · 已在别处更新 \| 处理…/);
  await u.open('油压');
  await u.open('换挡');
  assert.match(await u.toolbar(), /换挡 · 已在别处更新 \| 处理…/);
  assert.equal((await ws.scopes()).换挡, 'oil_top /  / file');
});

test('书签显示不出来时说明原因，画布和别的书签不受影响', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  await ws.post('/api/bookmarks', { name: '坏的', roots: [fn('adc_poll')] });
  const db = new DatabaseSync(path.join(ws.dir, 'callgraph.db'));
  db.prepare('UPDATE bookmark SET expansions = ? WHERE name = ?').run(JSON.stringify([{ root: fn('diag_read'), up: 99, down: 1 }]), '坏的');
  db.close();
  const u = await ws.window();
  await u.open('换挡');
  await u.group('period');
  await u.open('坏的');
  assert.match(await u.feedback(), /打开书签失败：局部展开需要/);
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top /  / period');
  await u.closePanel();
  await u.alone('adc_poll');
  await u.add('diag_read');
  await u.open('油压');
  assert.equal(Object.keys(await ws.drafts()).length, 2, '坏书签不能挡住草稿');
});
