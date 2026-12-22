/** 一个工程开几个窗口：各改各的，刷新、关窗、重启都不丢，也不互相冒充。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fn, openWorkspace } from './fixtures/workspace.js';

const mine = 'shift_top / diag_clear / file', theirs = 'oil_top / adc_poll / file';

test('最近画布被别的窗口顶掉时，没保存的改动转成草稿，全部关掉再启动也找得回', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const a = await ws.window();
  await a.open('换挡');
  await a.add('diag_clear');
  const b = await ws.window();
  assert.equal(await b.canvas(), `换挡 r1 * | ${mine}`, '新窗口接着最近的画布');
  await b.open('油压');
  await b.add('adc_poll');
  assert.equal(await ws.page(), `油压 | ${theirs}`);
  assert.equal((await ws.drafts()).换挡, mine);

  // 甲窗口存过之后，它被顶掉时留下的旧样子不能再冒出来。
  await a.add('diag_read');
  await b.group('period');
  await a.save();
  assert.equal((await ws.drafts()).换挡, undefined);
  await a.group('period');
  await a.close();
  await b.add('diag_read');
  await b.close();
  await ws.srv.close();
  await ws.start();
  const u = await ws.window();
  assert.equal(await u.canvas(), '油压 r1 * | oil_top / adc_poll+diag_read / period');
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r2 * | shift_top / diag_clear+diag_read / period');
});

test('只有一个窗口时，刷新或重启后接着改不会留下多余的草稿', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  let u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await u.go();
  await u.add('diag_read');
  assert.equal((await ws.drafts()).换挡, undefined);
  await u.close();
  await ws.srv.close();
  await ws.start();
  u = await ws.window();
  await u.add('adc_poll');
  assert.equal((await ws.drafts()).换挡, undefined);
  await u.save();
  await u.open('油压');
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r2 | shift_top / diag_clear+diag_read+adc_poll / file');
});

test('别的窗口恢复历史后，本窗口会得到提示，没保存的改动存成草稿', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const a = await ws.window(), b = await ws.window();
  await b.open('油压');
  await a.review((await ws.events()).find((e) => e.ctx?.bookmarkName === '换挡').id);
  await a.click('#reviewRestore');
  assert.equal(await a.canvas(), '换挡 r1 | shift_top /  / file');
  await b.add('adc_poll');
  await b.br.waitFor("document.body.innerText.includes('载入最新画布')");
  await b.settle();
  assert.equal(await b.canvas(), `油压 r1 * | ${theirs}`, '画布不会自己跳走');
  assert.equal((await ws.drafts()).油压, theirs);
  assert.equal(await ws.page(), '换挡 | shift_top /  / file');
  await b.click("([...document.querySelectorAll('[role=status] button')].find((el) => el.textContent === '载入最新画布'))");
  assert.equal(await b.canvas(), '换挡 r1 | shift_top /  / file');
  await b.open('油压');
  assert.equal(await b.canvas(), `油压 r1 * | ${theirs}`);
});

test('页面没开着时 AI 替换画布，没保存的改动也转成草稿', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  await ws.post('/api/mcp-config', { level: 'readwrite' });
  let u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await u.close();
  await ws.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'cg_compose_view', arguments: { mode: 'replace', roots: [fn('adc_poll')], down: 0 } } });
  u = await ws.window();
  assert.equal(await u.canvas(), '- | adc_poll /  / file');
  await u.open('换挡');
  assert.equal(await u.canvas(), `换挡 r1 * | ${mine}`);
});

test('一个窗口在回看时，另一个窗口的改动照常进时间轴', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const a = await ws.window(), b = await ws.window();
  await b.open('换挡');
  await a.review((await ws.events()).find((e) => e.ctx?.bookmarkName === '油压').id);
  await b.add('diag_clear');
  const [last] = await ws.events();
  assert.equal(last.op, 'view.snapshot');
  assert.equal(last.ctx.bookmarkName, '换挡');
  assert.equal(last.after.view.expansions.length, 1);
});

for (const [target, restored] of [['油压', '油压 r1 | oil_top /  / file'], ['换挡', '换挡 r1 | shift_top /  / file']]) {
  test(`别的窗口恢复「${target}」的历史，本窗口没保存的画布转成草稿并得到提示，不用等下一次改动`, async (t) => {
    const ws = await openWorkspace(t);
    if (!ws) return;
    const a = await ws.window(), b = await ws.window();
    const edited = 'shift_top / diag_clear / period';
    await b.open('换挡');
    await b.add('diag_clear');
    await b.group('period');
    await a.review((await ws.events()).find((e) => e.op === 'bookmark.save' && e.ctx.bookmarkName === target).id);
    await a.click('#reviewRestore');
    assert.equal((await ws.drafts()).换挡, edited, '和恢复在同一个事务里存下');
    await b.br.waitFor("document.body.innerText.includes('载入最新画布')");
    assert.equal(await b.canvas(), `换挡 r1 * | ${edited}`);
    await b.go();
    assert.equal(await b.canvas(), restored);
    await b.row(target === '换挡' ? '「换挡」没保存的改动' : '换挡', '.bm-open');
    assert.equal(await b.canvas(), `换挡 r1 * | ${edited}`);
  });
}

test('回看期间别的窗口恢复了同一个书签的历史，回到最新时改动留成草稿，点提示就能取回', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const a = await ws.window();
  await a.open('换挡');
  await a.add('diag_clear');
  const b = await ws.window();
  const at = (await ws.events()).find((e) => e.op === 'bookmark.save' && e.ctx.bookmarkName === '换挡').id;
  await a.review(at);
  await b.review(at);
  await b.click('#reviewRestore');
  await a.br.waitFor("document.getElementById('reviewBar').textContent.includes('已在别处恢复成历史')");
  await a.click('#reviewExit');
  assert.equal(await a.canvas(), '换挡 r1 | shift_top /  / file');
  assert.match(await a.toast(), /「换挡」没保存的改动已存成草稿/);
  await a.click("([...document.querySelectorAll('[role=status] button')].find((el) => el.textContent === '打开草稿'))");
  assert.equal(await a.canvas(), `换挡 r1 * | ${mine}`);
  await a.undo();
  await a.undo();
  assert.equal(await a.canvas(), `换挡 r1 * | ${mine}`, '撤销也能回到回看前的画布');
});

test('另一个窗口改了书签没保存就关掉，本窗口打开时直接看到那份改动', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const a = await ws.window();
  await a.open('油压');
  const b = await ws.window();
  await b.open('换挡');
  await b.add('diag_clear');
  await b.close();
  await a.panel();
  assert.match(await a.evaluate("[...document.querySelectorAll('.bm')].find((r) => r.textContent.includes('换挡')).textContent"), /有未保存草稿/);
  await a.open('换挡');
  assert.equal(await a.canvas(), `换挡 r1 * | ${mine}`);
  assert.match(await a.toast(), /这是「换挡」上次没保存的改动/);
  assert.deepEqual(await ws.drafts(), {}, '已经在画布上，不另留一份');
  await a.add('adc_poll');
  await a.open('油压');
  assert.deepEqual(await ws.drafts(), { 换挡: 'shift_top / diag_clear+adc_poll / file' });

  // 不打开它，只是在本窗口接着改：那份画布仍转成草稿。
  const c = await ws.window();
  await c.alone('shift_mid');
  await c.add('diag_read');
  await c.close();
  await a.add('adc_poll');
  assert.equal((await ws.drafts())[''], 'shift_mid / diag_read / file');
});

test('两个窗口接着同一份画布各改各的，早先的样子不会顶掉或带走后来的改动', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const latest = 'shift_top / diag_clear / flat';
  let a = await ws.window();
  await a.open('换挡');
  await a.add('diag_clear');
  const b = await ws.window();
  assert.equal(await b.canvas(), `换挡 r1 * | ${mine}`);
  await b.open('油压');
  await a.group('flat');
  await b.undo();
  assert.equal(await b.canvas(), `换挡 r1 * | ${mine}`);
  assert.equal((await ws.drafts()).换挡, latest);
  await a.close();
  a = await ws.window();
  assert.equal(await a.canvas(), `换挡 r1 * | ${mine}`, '最近画布是乙窗口的');
  assert.equal((await ws.drafts()).换挡, latest, '甲关掉前的改动仍在草稿里');
  await a.row('「换挡」没保存的改动', '.bm-open');
  assert.equal(await a.canvas(), `换挡 r1 * | ${latest}`);

  // 乙没再动过，只是挪了一下视角又报了一次旧样子；甲关掉后，后来的改动仍找得回。
  await a.add('adc_poll');
  await b.evaluate("import('/lib/state.js').then(({ cam }) => { cam.x += 40; })");
  for (let i = 0; i < 50 && await ws.page() !== `换挡 | ${mine}`; i++) await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await ws.page(), `换挡 | ${mine}`);
  await a.close();
  await b.go();
  assert.equal((await ws.drafts()).换挡, 'shift_top / diag_clear+adc_poll / flat');
  a = await ws.window();
  await a.save();
  await a.open('油压');
  await a.open('换挡');
  assert.equal(await a.canvas(), '换挡 r1 * | shift_top / diag_clear+adc_poll / flat', '保存乙的那份不带走它');
});

test('闲着的第二个窗口接着同一份画布：保存之后它那份旧样子不再冒出来，没保存时它的内容不丢', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const a = await ws.window();
  await a.open('换挡');
  await a.add('diag_clear');
  const b = await ws.window();
  // 甲把改动退回保存的样子，乙的屏幕上还是没保存的那份：乙关掉也找得回。
  await a.undo();
  assert.equal(await a.canvas(), '换挡 r1 | shift_top /  / file');
  assert.equal((await ws.drafts()).换挡, mine);
  await a.add('adc_poll');
  await a.save();
  assert.deepEqual(await ws.drafts(), {});
  assert.equal(await b.canvas(), `换挡 r1 * | ${mine}`);
});
