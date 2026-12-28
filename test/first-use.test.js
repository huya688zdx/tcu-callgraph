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

/** 有人读 g_press，shift_mid 的数据才有去处；写它的还有 oil_mid。 */
const FLOW = { 'flow.c': 'extern int g_press;\nint press_show(void) { return g_press; }\n' };
const ask = (u, kind) => u.evaluate(`(() => { const el = document.querySelector('#askBar [data-ask="${kind}"]'); return el && { text: el.innerText.replace(/\\s+/g, ' ').trim(), title: el.title, pressed: el.getAttribute('aria-pressed') }; })()`);
const notice = (u) => u.evaluate("document.getElementById('addNotice').hidden ? '' : document.getElementById('addNotice').firstChild.textContent");
const answered = async (u, words) => {
  await u.click(`([...document.querySelectorAll('#askBar button')].find((b) => b.innerText.replace(/\\s+/g, ' ').trim().startsWith(${JSON.stringify(words)})))`);
  await u.br.waitFor("document.getElementById('askBar').getAttribute('aria-busy') !== 'true'");
  await u.settle();
};
/** 画布上现在突出显示的对端和线。 */
const lit = (u) => u.evaluate(`Promise.all([import('/lib/relation-focus.js'), import('/lib/scene-index.js'), import('/lib/state.js')]).then(([{ focusModel }, { sceneOf }, { state }]) => {
  const focus = focusModel(sceneOf(state.view), state), short = (id) => id.split('::').pop();
  return { nodes: [...focus.nodes].filter(([, item]) => item.state !== 'hover' && item.state !== 'recent').map(([id]) => short(id)).sort().join(), lines: focus.edges.size };
})`);

test('选中函数后旁边四句话：数字说明会加几个，点一下就画出来，再点一下恢复，撤销一步退掉', async (t) => {
  const ws = await openWorkspace(t, { bookmarks: false, extra: FLOW });
  if (!ws) return;
  await ws.post('/api/page', { roots: ['main.c::shift_mid'], up: 0, down: 0 });
  const u = await ws.window();
  await u.go();
  assert.equal(await u.evaluate("document.getElementById('askBar').hidden"), true, '没有选中就不出现');
  await u.evaluate("import('/lib/menu.js').then(({ selectNode }) => selectNode('main.c::shift_mid'))");
  await u.br.waitFor("document.querySelector('#askBar [data-ask=\"in\"] b')?.textContent");
  assert.deepEqual([(await ask(u, 'in')).text, (await ask(u, 'out')).text, (await ask(u, 'data')).text], ['谁调用了它 ＋1', '它调用了谁 ＋1', '数据流向哪里'],
    '变量还没分析过时不写数字，也不为了数字去分析');
  assert.equal(await u.evaluate("document.querySelector('[data-vars-later]')?.textContent"), '—', '没分析不能写成 0 个变量');

  await answered(u, '谁调用了它');
  assert.equal(await u.shown(), 'shift_mid+shift_top');
  assert.deepEqual(await ask(u, 'in'), { text: '谁调用了它 1', title: '都在画布上了：只标出它们，再点一下恢复', pressed: 'true' });
  assert.equal((await lit(u)).nodes, 'shift_mid,shift_top');
  await answered(u, '它调用了谁');
  assert.equal(await u.shown(), 'shift_leaf+shift_mid+shift_top');
  assert.deepEqual(await lit(u), { nodes: 'shift_leaf,shift_mid', lines: 1 }, '只突出这一种关系，刚才那句自动放开');
  assert.equal((await ask(u, 'in')).pressed, 'false');
  await answered(u, '它调用了谁');
  assert.deepEqual(await lit(u), { nodes: 'shift_leaf,shift_mid,shift_top', lines: 2 }, '再点一下恢复，什么也没少');

  await answered(u, '数据流向哪里');
  assert.match(await notice(u), /^已画出 2 个变量，加入 1 个函数(?:，1 个在画面外)?$/);
  assert.equal(await u.evaluate("window.__cg.view.nodes.filter((n) => n.kind === 'var').map((n) => n.name).sort().join()"), 'g_press,g_speed');
  assert.deepEqual(await lit(u), { nodes: 'g_press,g_speed,press_show,shift_leaf,shift_mid', lines: 4 }, '一直标到变量另一头的函数');
  const panel = await u.evaluate("document.getElementById('dataflow').innerText.replace(/\\s+/g, ' ')");
  assert.match(panel, /shift_mid 自己 .*g_press：写入 :4.*g_speed：读取 :4/, '自己在哪里读写单独列在最上面');
  assert.match(panel, /另有 1 个函数写入它/, '说明不只它一个在写');
  assert.equal(await u.evaluate("document.getElementById('undoBtn').title"), '撤销：画出 shift_mid 的数据流（Ctrl+Z）');
  await u.undo();
  assert.equal(await u.shown(), 'shift_leaf+shift_mid+shift_top');
  assert.equal((await ask(u, 'data')).text, '数据流向哪里 ＋3');
  assert.match((await ask(u, 'data')).title, /^加入 2 个变量和 1 个函数/);
  assert.deepEqual(await u.alerts(), []);
});

test('画布的数据流面板显示指针读写的完整成员名，只加入读取对应成员的函数', async t => {
  const ws = await openWorkspace(t, { bookmarks: false, extra: { 'gear.c': `
typedef struct { struct { int rpm, mode; } gear; } Car;
Car car;
Car *p = &car;
void write_rpm(void) { p->gear.rpm = 1; }
int read_rpm(void) { Car *q = p; return (*q).gear.rpm; }
int read_mode(void) { return car.gear.mode; }` } });
  if (!ws) return;
  await ws.post('/api/page', { roots: ['gear.c::write_rpm'], up: 0, down: 0 });
  const u = await ws.window();
  await u.go();
  await u.evaluate("import('/lib/menu.js').then(({ selectNode }) => selectNode('gear.c::write_rpm'))");
  await u.br.waitFor("document.querySelector('#askBar [data-ask=data]')");
  await answered(u, '数据流向哪里');
  assert.equal(await u.evaluate("window.__cg.view.nodes.map(n => n.name).sort().join()"), 'car,read_rpm,write_rpm');
  const panel = await u.evaluate("document.getElementById('dataflow').innerText");
  assert.match(panel, /car\.gear\.rpm：写入/);
  assert.match(panel, /read_rpm/);
  assert.doesNotMatch(panel, /read_mode/);
});

test('没找到也有回答；它自己没有共用变量时指给看它调用的函数', async (t) => {
  const ws = await openWorkspace(t, { bookmarks: false, extra: FLOW });
  if (!ws) return;
  await ws.post('/api/page', { roots: ['main.c::shift_top'], up: 0, down: 0 });
  const u = await ws.window();
  await u.go();
  await u.evaluate("import('/lib/menu.js').then(({ selectNode }) => selectNode('main.c::shift_top'))");
  await u.br.waitFor("document.querySelector('#askBar [data-ask=\"in\"] b')?.textContent");
  assert.equal((await ask(u, 'in')).text, '谁调用了它 没找到');
  await answered(u, '谁调用了它');
  assert.match(await notice(u), /^没有找到谁调用它。.*函数指针/, '不说成没有调用');
  await answered(u, '数据流向哪里');
  assert.equal(await notice(u), '它自己没有读写和别的函数共用的变量，它调用的 shift_mid 有');
  await u.click(button('看 shift_mid 的数据流'));
  await u.br.waitFor("window.__cg.selected.node === 'main.c::shift_mid' && document.querySelector('#askBar [data-ask=\"data\"]')?.getAttribute('aria-pressed') === 'true'");
  assert.equal(await u.shown(), 'press_show+shift_leaf+shift_mid+shift_top');
});

test('选定车型后只数、只加这个车型的函数；变量的「更多」里也能查看读写', async (t) => {
  const map = (v) => `int g_map = ${v};\nint Map_Get(void) { return g_map; }\nvoid Map_Set(void) { g_map = ${v}; }\n`;
  const ws = await openWorkspace(t, { bookmarks: false, extra: { 'veh/X3-6/map.c': map(36), 'veh/X2-8/map.c': map(28), 'veh/X5-1/map.c': map(51), 'run.c': 'int Map_Get(void);\nvoid Run(void) { Map_Get(); }\n' } });
  if (!ws) return;
  await ws.post('/api/page', { roots: ['run.c::Run'], up: 0, down: 0 });
  const u = await ws.window();
  await u.go();
  await u.br.waitFor("document.querySelector('#variantPicker select')?.options.length > 3");
  await u.evaluate("import('/lib/menu.js').then(({ selectNode }) => selectNode('run.c::Run'))");
  await u.br.waitFor("document.querySelector('#askBar [data-ask=\"out\"] b')?.textContent === '＋3'");
  await u.evaluate("(() => { const s = document.querySelector('#variantPicker select'); s.value = 'X3-6'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
  await u.br.waitFor("document.querySelector('#askBar [data-ask=\"out\"] b')?.textContent === '＋1'");
  await answered(u, '它调用了谁');
  assert.deepEqual(await u.evaluate("window.__cg.view.nodes.map((n) => n.id).sort()"), ['run.c::Run', 'veh/X3-6/map.c::Map_Get'], '不把别的车型的同名函数一起画上去');

  await u.evaluate("import('/lib/menu.js').then(({ selectNode }) => selectNode('veh/X3-6/map.c::Map_Get'))");
  await u.br.waitFor("document.querySelector('#askBar [data-ask=\"in\"] b')?.textContent");
  await answered(u, '数据流向哪里');
  const variable = await u.evaluate("window.__cg.view.nodes.find((n) => n.kind === 'var')?.id");
  assert.match(variable, /g_map/);
  assert.ok((await u.evaluate("window.__cg.view.nodes.map((n) => n.id)")).every((id) => !/X2-8|X5-1/.test(id)));
  await u.evaluate(`import('/lib/menu.js').then(({ selectNode }) => selectNode(${JSON.stringify(variable)}))`);
  await u.br.waitFor("document.querySelector('#askBar [data-ask=\"writers\"]')");
  await u.click(button('更多'));
  await u.evaluate("[...document.querySelectorAll('#ctxMenu button, .ctx-menu button, [role=menuitem]')].find((b) => b.getClientRects().length && b.textContent.includes('查看读写')).click()");
  await u.br.waitFor("/Map_Get/.test(document.getElementById('dataflow').innerText) && /Map_Set/.test(document.getElementById('dataflow').innerText)");
  assert.deepEqual(await u.alerts(), []);
});

test('图例的位置、大小和文字不变，点一下只看这一种线，选中函数时就是旁边那一句', async (t) => {
  const ws = await openWorkspace(t, { bookmarks: false });
  if (!ws) return;
  await ws.post('/api/page', { roots: ['main.c::shift_top'], up: 0, down: 2, vars: ['var::g_press'] });
  const u = await ws.window();
  await u.go();
  // 同一页里把按钮换回原来的写法，量两次：位置和大小都不能变
  const sizes = await u.evaluate(`(() => {
    const legend = document.getElementById('legend'), main = document.querySelector('main').getBoundingClientRect();
    const measure = () => { const r = legend.getBoundingClientRect(); return [r.x - main.x, r.y - main.y, r.width, r.height, ...[...legend.children].filter(el => el.id !== 'clearLegend').map((el) => el.querySelector('em').getBoundingClientRect().x)].map(Math.round).join(); };
    const text = legend.innerText.replace(/\\s+/g, ' ').trim(), now = measure(), buttons = [...legend.querySelectorAll('button[data-lines]')];
    const spans = buttons.map((b) => { const s = document.createElement('span'); s.append(...[...b.childNodes].map((n) => n.cloneNode(true))); b.replaceWith(s); return s; });
    const before = measure();
    spans.forEach((s, i) => s.replaceWith(buttons[i]));
    return { text, now, before };
  })()`);
  assert.equal(sizes.text, '函数调用 数据流向 回边 新增 删除');
  assert.equal(sizes.now, sizes.before);
  const pressed = () => u.evaluate("[...document.querySelectorAll('#legend [data-lines]')].map((b) => b.getAttribute('aria-pressed')).join()");
  const only = () => u.evaluate(`Promise.all([import('/lib/relation-focus.js'), import('/lib/scene-index.js'), import('/lib/state.js')]).then(([{ focusModel }, { sceneOf }, { state }]) => {
    const { linesOnly, edges } = focusModel(sceneOf(state.view), state); return [linesOnly, [...edges.keys()].map((e) => e.kind === 'var').join()].join(' '); })`);
  await u.click(button('数据流向'));
  assert.deepEqual([await pressed(), await only()], ['false,true', 'true true']);
  await u.click(button('函数调用'));
  assert.deepEqual([await pressed(), await only()], ['true,false', 'true false,false']);
  await u.click(button('函数调用'));
  assert.deepEqual([await pressed(), await only()], ['false,false', 'false ']);
  await u.evaluate("import('/lib/menu.js').then(({ selectNode }) => selectNode('main.c::shift_mid'))");
  await u.settle();
  await u.click(button('数据流向'));
  assert.equal(await u.evaluate("import('/lib/state.js').then(({state})=>state.ask)"), null);
  assert.equal(await pressed(), 'false,true');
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

  await answered(u, '看源码');
  await u.br.waitFor("document.querySelector('#sourcePane .src-row')");
  assert.equal((await pane()).name, 'shift_mid()');
  await u.click(button('收起'));
  assert.equal(await pane(), null);

  // 文件不在了也要说清楚，不能点了没反应
  fs.rmSync(path.join(ws.one, 'main.c'));
  await answered(u, '看源码');
  await u.br.waitFor("document.querySelector('#sourcePane [role=alert]')");
  assert.match(await u.evaluate("document.querySelector('#sourcePane [role=alert]').textContent"), /^打不开这段源码：./);
});
