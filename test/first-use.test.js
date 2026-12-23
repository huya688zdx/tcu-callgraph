/**
 * 第一次使用：不看说明也知道从哪里开始、点了会怎样、怎么退回去。
 * 找控件只凭屏幕上看得见的字，和没用过的人一样。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { openWorkspace } from './fixtures/workspace.js';

/** 屏幕上写着这几个字、点得到的按钮。 */
const button = (text) => `([...document.querySelectorAll('button')].find((b) => b.innerText.trim().startsWith(${JSON.stringify(text)}) && b.getClientRects().length && !b.disabled))`;

test('空画布写明从哪里开始，自带示例旁边就能换成自己的工程', async (t) => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const srv = await launchServer();
  t.after(srv.close);
  await fetch(srv.baseUrl + '/api/page', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roots: [], expansions: [], empty: true }) });
  const br = await launchCdp({ url: 'about:blank', width: 1440, height: 900 });
  t.after(() => br.close());
  await br.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('callgraph.language', 'zh-CN')" });
  await br.send('Page.navigate', { url: srv.baseUrl });
  await br.waitFor("window.__cg?.view && !document.getElementById('canvasEmptyGuide').hidden && !document.getElementById('emptyGuideExample').hidden");
  const said = await br.evaluate("document.getElementById('canvasEmptyGuide').innerText");
  for (const words of ['从一个函数开始', '谁调用了它', '它调用了谁', '数据流向哪里', '看源码', '现在打开的是自带的示例工程']) assert.ok(said.includes(words), words);
  assert.equal(await br.evaluate("document.querySelectorAll('#canvasGuideWords svg').length"), 4, '每个词前面有和画布上一样的图');
  assert.equal(await br.evaluate("getComputedStyle(document.getElementById('canvasBar')).display"), 'none', '还没有东西可撤销、可缩放');

  await br.evaluate(`${button('搜索函数')}.click()`);
  assert.equal(await br.evaluate('document.activeElement.id'), 'search');
  await br.evaluate(`${button('打开我的工程')}.click()`);
  await br.waitFor("document.querySelector('#projectModal.show') && document.activeElement.id === 'projectPath'");
  assert.equal(await br.evaluate("document.getElementById('projectOpen').textContent"), '打开', '网页里没有系统的文件夹窗口，照实写「打开」');
});

test('左下角的按钮：撤销写明是哪一步，缩放不会跑到空白，图移走了一下就回来', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  const count = () => u.evaluate("document.getElementById('canvasCount').textContent");
  const seen = () => u.evaluate(`import('/lib/camera.js').then(({ onScreen }) => window.__cg.view.nodes.filter(onScreen).length)`);
  const still = () => u.br.waitFor(`import('/lib/state.js').then(({ cam }) => { const now = [cam.x, cam.y, cam.k].join(), same = window.lastCam === now; window.lastCam = now; return same; })`, { interval: 200 });
  assert.equal(await count(), '3 个函数 · 2 条线');
  assert.ok(await u.evaluate('window.__cg.cam.k') <= 1, '小图不放大到 200%');
  assert.equal(await seen(), 3);

  await u.add('diag_clear');
  assert.equal(await count(), '4 个函数 · 2 条线');
  assert.equal(await u.evaluate("document.getElementById('undoBtn').title"), '撤销：加入 diag_clear（Ctrl+Z）');
  assert.equal(await u.evaluate(button('重做') + ' === undefined'), true, '没有可重做的就不出现');
  await u.click(button('撤销'));
  assert.equal(await count(), '3 个函数 · 2 条线');
  assert.match(await u.evaluate("document.getElementById('addNotice').textContent"), /^已撤销：加入 diag_clear/);
  assert.equal(await u.evaluate("document.getElementById('redoBtn').title"), '重做：加入 diag_clear（Ctrl+Y）');
  await u.click(button('重做'));
  assert.equal(await count(), '4 个函数 · 2 条线');

  // 连按放大：总有函数留在画面里
  for (let i = 0; i < 4; i++) { await u.click(button('＋')); await still(); assert.ok(await seen() > 0, `第 ${i + 1} 次放大`); }
  await u.click("(document.getElementById('zoomText'))");
  await still();
  assert.equal(await u.evaluate("document.getElementById('zoomText').textContent"), '100%');

  // 把图拖到画面外，按钮自己变成一句提醒
  await u.evaluate(`Promise.all([import('/lib/state.js'), import('/lib/render.js')]).then(([{ cam }, { draw }]) => { cam.x = -5000; draw({ repaint: true }); })`);
  await u.br.waitFor(button('图在画面外，看全部'));
  await u.click(button('图在画面外，看全部'));
  await still();
  assert.equal(await seen(), 4);
  await u.br.waitFor(button('看全部'));
});

test('一次加入几个，有的落在画面外：说明有几个，点一下就过去，也能马上撤销', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window({ width: 960, height: 640 });
  await u.open('换挡');
  await u.evaluate(`Promise.all([import('/lib/state.js'), import('/lib/render.js')]).then(([{ cam }, { draw }]) => { Object.assign(cam, { k: 2, x: -20, y: -60 }); draw({ repaint: true }); })`);
  const cam = () => u.evaluate('JSON.stringify(window.__cg.cam)');
  const spot = () => u.evaluate("(() => { const n = window.__cg.view.nodes.find((node) => node.name === 'shift_top'), { x, y, k } = window.__cg.cam; return [n.x * k + x, n.y * k + y].map(Math.round).join(); })()");
  await u.evaluate("import('/lib/menu.js').then(({ selectNode }) => selectNode('main.c::shift_top'))");
  const before = await spot();
  await u.hook("hooks.addFunction(['main.c::oil_leaf', 'main.c::diag_read', 'main.c::adc_poll'])");
  assert.equal(await spot(), before, '加入以后，选中的函数停在屏幕上原来的地方');
  const said = await u.evaluate("document.getElementById('addNotice').innerText");
  assert.match(said, /^已加入 3 个，\d 个在画面外/);
  const at = await cam();
  await u.click(button('定位新增'));
  await u.br.waitFor(`import('/lib/camera.js').then(({ onScreen }) => ['oil_leaf', 'diag_read', 'adc_poll', 'shift_top'].every((name) => onScreen(window.__cg.view.nodes.find((n) => n.name === name))))`);
  assert.notEqual(await cam(), at);
  assert.equal(await u.evaluate("document.getElementById('addNotice').hidden"), true);
  await u.click(button('撤销'));
  assert.equal(await u.shown(), 'shift_leaf+shift_mid+shift_top');
});

test('窗口窄于 900 时画布独占一行，文件和详情在下面并排', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window({ width: 760, height: 900 });
  await u.open('换挡');
  const box = (selector) => u.evaluate(`(() => { const { x, y, width, height } = document.querySelector('${selector}').getBoundingClientRect(); return { x, y, width, height }; })()`);
  const [main, left, right] = [await box('main'), await box('#left'), await box('#right')];
  assert.ok(main.width >= 740, `画布宽 ${main.width}`);
  assert.ok(left.y >= main.y + main.height - 1 && right.y >= main.y + main.height - 1, '两侧的栏在画布下面');
  assert.ok(Math.abs(left.y - right.y) < 1 && right.x >= left.x + left.width - 1, '两栏并排');
});

test('点行号就在画布下方打开源码，要看的那一行标黄；Esc 收起，画面、点选和焦点都回到原处', async (t) => {
  const ws = await openWorkspace(t, { bookmarks: false });
  if (!ws) return;
  await ws.post('/api/page', { roots: ['main.c::shift_top'], up: 0, down: 2 });
  const u = await ws.window();
  await u.go();
  await u.evaluate("import('/lib/menu.js').then(({ selectNode }) => selectNode('main.c::shift_mid'))");
  await u.br.waitFor("document.querySelector('#edges .src-link')");
  const pane = () => u.evaluate("(() => { const p = document.getElementById('sourcePane'); return p.hidden ? null : { place: p.querySelector('.src-path')?.textContent, name: p.querySelector('.src-head b')?.textContent, line: p.querySelector('.src-row.on code')?.textContent ?? null, rows: p.querySelectorAll('.src-row').length }; })()");
  const cam = () => u.evaluate('JSON.stringify(window.__cg.cam)');
  const before = await cam();
  await u.click("(document.querySelector('#edges .src-link'))");
  await u.br.waitFor("document.querySelector('#sourcePane .src-row.on')");
  assert.deepEqual(await pane(), { place: 'main.c:5', name: 'shift_top()', line: 'void shift_top(void) { shift_mid(); }', rows: 1 }, '调用它的那一行，写明在哪个函数里');
  // 源码盖住画布下半部时，选中的函数仍要看得见
  assert.equal(await u.evaluate("(() => { const n = window.__cg.view.nodes.find((node) => node.name === 'shift_mid'), { y, k } = window.__cg.cam; return (n.y + n.h) * k + y <= document.querySelector('main').clientHeight - document.getElementById('sourcePane').offsetHeight; })()"), true);
  await u.key('Escape', 'Escape', 27);
  assert.equal(await pane(), null);
  await u.br.waitFor(`JSON.stringify(window.__cg.cam) === ${JSON.stringify(before)}`);
  assert.equal(await u.evaluate('window.__cg.selected.node'), 'main.c::shift_mid', 'Esc 先收源码，不清点选');

  // 文件不在了也要说清楚，不能点了没反应
  fs.rmSync(path.join(ws.one, 'main.c'));
  await u.click("(document.querySelector('#edges .src-link'))");
  await u.br.waitFor("document.querySelector('#sourcePane [role=alert]')");
  assert.match(await u.evaluate("document.querySelector('#sourcePane [role=alert]').textContent"), /^打不开这段源码：./);
});
