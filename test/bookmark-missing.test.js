/** 书签里的函数在当前代码里找不到（改名、换分支）：说清楚，不当成用户移走的，也不替用户抹掉。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openWorkspace } from './fixtures/workspace.js';

/** 改源码再重启服务，相当于换了分支后重新打开 */
async function recode(ws, change) {
  await ws.srv.close();
  const file = path.join(ws.one, 'main.c');
  fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
  await ws.start();
}
const guide = "document.getElementById('canvasEmptyGuide').innerText.replace(/\\s+/g, ' ')";
const removed = (src) => src.replace('void diag_clear(void) { }\n', '');

test('书签里的函数不在当前代码里，书签仍是已保存，更新时保留它，代码换回来就恢复', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.add('diag_clear');
  await u.save();
  await u.open('油压');
  await u.leave();
  await recode(ws, removed);
  await u.go();
  await u.open('换挡');
  assert.equal(await u.canvas(), '换挡 r2 | shift_top / diag_clear / file');
  assert.match(await u.toast(), /当前代码里找不到 1 项：diag_clear/);
  await u.open('油压');
  assert.deepEqual(await ws.drafts(), {}, '没有动过就没有草稿');

  await u.open('换挡');
  await u.add('adc_poll');
  await u.go();
  await u.save();
  assert.equal((await ws.marks()).换挡, 'r3 shift_top / adc_poll+diag_clear / file');
  await u.leave();
  await recode(ws, (src) => src + 'void diag_clear(void) { }\n');
  await u.go();
  assert.equal(await u.shown(), 'adc_poll+diag_clear+shift_leaf+shift_mid+shift_top');

  // 用户明确不要了才移走，和别的改动一样能撤销
  await u.leave();
  await recode(ws, removed);
  await u.go();
  await u.panel();
  assert.match(await u.evaluate("document.querySelector('.bm-missing').textContent"), /diag_clear.*移出找不到的/);
  await u.click("(document.querySelector('.bm-missing button'))");
  await u.closePanel();
  assert.equal(await u.canvas(), '换挡 r3 * | shift_top / adc_poll / file');
  await u.undo();
  assert.equal(await u.canvas(), '换挡 r3 | shift_top / adc_poll+diag_clear / file');
});

test('书签唯一的入口改了名，空画布说明找不到哪个函数、接下来怎么办', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.leave();
  await recode(ws, (src) => src.replaceAll('oil_top', 'oil_main'));
  await u.go();
  await u.open('油压');
  assert.equal(await u.canvas(), '油压 r1 | oil_top /  / file');
  assert.match(await u.evaluate(guide), /画布上的函数在当前代码里找不到 oil_top 可能改了名/);
  await u.evaluate("import('/i18n.js').then((m) => m.setLang('en'))");
  assert.match(await u.evaluate(guide), /not in the current code oil_top may have been renamed/);
  await u.evaluate("import('/i18n.js').then((m) => m.setLang('zh-CN'))");
  await u.add('oil_main');
  await u.click('#clearCanvas');
  assert.match(await u.evaluate(guide), /从一个函数开始/);
});
