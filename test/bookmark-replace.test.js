/** 覆盖或删除不在画布上的书签：先说清会改掉什么，做完还能撤销。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fn, openWorkspace } from './fixtures/workspace.js';

const dialog = (label) => `([...document.querySelectorAll('.confirm-modal button')].find((b) => b.textContent === '${label}'))`;
const undo = "(document.querySelector('#bookmarkFeedback button'))";

test('用画布替换别的书签要确认，写明变化，取消不写，写完可撤销', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  const before = { 换挡: 'shift_top /  / file', 油压: 'oil_top /  / file' };
  await u.open('换挡');
  await u.add('diag_clear');
  await u.row('油压', '.bm-replace');
  const message = await u.evaluate("document.querySelector('.confirm-modal').innerText");
  assert.match(message, /用当前画布替换「油压」？/);
  assert.match(message, /现在保存的是：入口：oil_top/);
  assert.match(message, /\+2 个函数（shift_top, diag_clear），-1 个函数（oil_top）/);
  await u.click(dialog('取消'));
  assert.deepEqual(await ws.scopes(), before);
  assert.match(await u.canvas(), /^换挡 r1 \* /);

  await u.row('油压', '.bm-replace');
  await u.click(dialog('替换'));
  assert.deepEqual(await ws.scopes(), { ...before, 油压: 'shift_top / diag_clear / file' });
  assert.equal(await u.canvas(), '油压 r2 | shift_top / diag_clear / file');
  await u.click(undo);
  assert.deepEqual(await ws.scopes(), before);
  assert.equal(await u.canvas(), '换挡 r1 * | shift_top / diag_clear / file', '绑定和未保存改动也回到替换前');

  // 确认框打开期间别处又存了一版：拒绝写入，不能盖掉用户没看过的内容。
  await u.row('油压', '.bm-replace');
  const { revision } = (await ws.get('/api/bookmarks')).list.find((b) => b.name === '油压');
  await ws.post('/api/bookmarks/update', { id: ws.油压.id, expectedRevision: revision, roots: [fn('adc_poll')] });
  await u.click(dialog('替换'));
  assert.match(await u.feedback(), /「油压」刚在别处更新过，没有写入/);
  assert.equal((await ws.scopes()).油压, 'adc_poll /  / file');
});

test('删除书签可撤销，编号、绑定和草稿都对得上', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('油压');
  await u.add('adc_poll');
  await u.open('换挡');
  await u.add('diag_clear');
  await u.row('换挡', '.bm-delete');
  assert.equal(await u.canvas(), '- | shift_top / diag_clear / file');
  await u.closePanel();
  await u.panel();
  await u.click(undo);
  assert.equal(await u.canvas(), '换挡 r2 * | shift_top / diag_clear / file');
  await u.closePanel();
  await u.save();
  assert.equal((await ws.marks()).换挡, 'r3 shift_top / diag_clear / file');

  await u.row('油压', '.bm-delete');
  await u.click(undo);
  const back = (await ws.get('/api/bookmarks')).list.find((b) => b.name === '油压');
  assert.deepEqual([back.id, back.createdAt], [ws.油压.id, ws.油压.createdAt]);
  await u.open('油压');
  assert.match(await u.canvas(), /^油压 r\d \* \| oil_top \/ adc_poll \/ file$/, '草稿仍归它');

  // 名字已经被别的书签占用时不覆盖
  await u.row('换挡', '.bm-delete');
  await ws.post('/api/bookmarks', { name: '换挡', roots: [fn('diag_read')] });
  await u.settle();
  await u.click(undo);
  assert.match(await u.feedback(), /撤销失败：已经有另一个「换挡」/);
  assert.equal((await ws.scopes()).换挡, 'diag_read /  / file');
});

test('助手的 /bookmark 只新建，重名不覆盖，变量显隐一起保存', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.toggleVar('g_speed');
  await u.toggleVar('g_speed');
  assert.match(await u.canvas(), /^换挡 r1 \* /, '取消勾选也是范围改动');
  await u.click('#aiBtn');
  const command = async (name) => {
    await u.evaluate(`(() => { const el = document.getElementById('aiPromptInput'); el.value = '/bookmark ${name}';
      el.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('aiSendChat').click(); })()`);
    await u.settle();
    return u.evaluate("document.getElementById('aiChatStatus').textContent");
  };
  assert.match(await command('油压'), /名称已存在/);
  assert.equal((await ws.marks()).油压, 'r1 oil_top /  / file');
  assert.match(await command('丙'), /已保存书签「丙」/);
  const saved = (await ws.get('/api/bookmarks')).list.find((b) => b.name === '丙');
  assert.deepEqual(saved.hiddenVars, ['var::g_speed']);
  assert.match(await u.canvas(), /^丙 r1 \| /, '和面板的另存一样，画布归新书签');
  assert.equal((await ws.marks()).换挡, 'r1 shift_top /  / file');
});

test('面板里每个会丢东西的操作都能撤销，连着做几个也各有各的撤销', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  const undoOf = (text) => `([...document.querySelectorAll('#bookmarkFeedback div')].find((el) => el.textContent.includes('${text}'))?.querySelector('button'))`;
  await u.alone('adc_poll');
  await u.add('diag_clear');
  await u.open('换挡');
  await u.panel();
  await u.click('.bm-draft .bm-delete');
  assert.deepEqual(await ws.drafts(), {});
  await u.row('油压', '.bm-delete');
  await u.row('换挡', '.bm-delete');
  assert.deepEqual(await ws.marks(), {});
  await u.closePanel();
  await u.panel();
  await u.click(undoOf('已删除书签「油压」'));
  await u.click(undoOf('已放弃草稿'));
  await u.click(undoOf('已删除书签「换挡」'));
  assert.deepEqual(await ws.scopes(), { 换挡: 'shift_top /  / file', 油压: 'oil_top /  / file' });
  assert.deepEqual(await ws.drafts(), { '': 'adc_poll / diag_clear / file' });
  assert.equal(await u.evaluate("document.querySelectorAll('#bookmarkFeedback button').length"), 0);
  await u.closePanel();

  // 用我的覆盖别处的版本，也能放回对方的
  assert.match(await u.canvas(), /^换挡 r2 \| /);
  await u.add('diag_read');
  await ws.post('/api/bookmarks/update', { id: ws.换挡.id, expectedRevision: 2, roots: [fn('oil_leaf')] });
  await u.br.waitFor("document.getElementById('bookmarkBtn').textContent.includes('已在别处更新')");
  await u.save();
  await u.click("([...document.querySelectorAll('#bookmarkSummary button')].find((b) => b.textContent === '用我的覆盖'))");
  assert.equal((await ws.marks()).换挡, 'r4 shift_top / diag_read / file');
  await u.click(undoOf('已替换「换挡」'));
  assert.equal((await ws.marks()).换挡, 'r5 oil_leaf /  / file');
  assert.equal(await u.canvas(), '换挡 r5 * | shift_top / diag_read / file', '我的改动还在画布上');
});
