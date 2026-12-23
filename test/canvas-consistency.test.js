/** 画布状态的一致性：操作做完之后，高亮、悬停、屏外小签和命中都要与此刻的画面对得上。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { demo, open } from './fixtures/canvas-page.js';

const mouse = (page, type, x, y, extra = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }), ...extra });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('拖动画布时停一下再松手，屏外小签照样回来', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  await run(`${demo} T.selectNode('a'); Object.assign(T.cam, { k: 2, x: 40, y: 60 }); const n = T.state.view.nodes.find(n => n.id === 'd'); n.x = 3000; T.state.view.edges[2].points = [[180,82],[260,82],[260,262],[3000,262]]; T.draw();`);
  const hints = () => run(`const cv = T.els.cv; const s = new Set(); for (let y = 30; y < cv.clientHeight; y += 4) for (let x = 4; x < cv.clientWidth; x += 9) { const h = T.hintAt(x, y); if (h) s.add(h.names.join()); } return [...s];`);
  assert.deepEqual(await hints(), ['Fn_d']);
  const [x, y] = await run('return T.point(60, 220)');
  await mouse(page, 'mouseMoved', x, y);
  await mouse(page, 'mousePressed', x, y, { buttons: 1 });
  for (let i = 1; i <= 6; i++) { await mouse(page, 'mouseMoved', x + 7 * i, y + 3 * i, { buttons: 1 }); await pause(20); }
  await pause(320); // 停住不动，期间的补画会把边条清掉
  await mouse(page, 'mouseReleased', x + 42, y + 18);
  assert.deepEqual(await hints(), ['Fn_d']);
});

test('撤销、删除、换入口之后，原来那个函数的文件框不会顶替成选中对象，变量清单的范围仍在', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  const main = 'main.c::main';
  await run(`await T.hooks.loadView(['${main}'], { up: 0, down: 1 }); T.stopCamAnim(); T.fit();`);
  // 文件框的标题栏被点选时整条变成选中色
  const now = () => run(`const s = T.state, { cam, els } = T, d = devicePixelRatio, g = s.view.groups.find(g => g.id === s.ctxBox?.id), n = g && els.ctx.getImageData(Math.round(((g.x + g.w - 12) * cam.k + cam.x) * d), Math.round(((g.y + 6) * cam.k + cam.y) * d), 1, 1).data;
    return { selected: s.selected, scope: s.ctxBox?.id ?? null, lit: n ? n[2] > n[0] + 60 && n[0] < 60 : false };`);
  const click = async (id) => { const at = await run(`return T.at('${id}')`); await page.click(...at); };
  const press = (key, code, vk, modifiers = 0) => page.pressKey({ key, code, vk, modifiers });
  await click(main);
  assert.deepEqual(await now(), { selected: main, scope: 'main.c', lit: false });
  await run(`T.state.view.nodes[0].x += 6; (await import('/lib/history.js')).pushHistory(); T.draw();`);
  await press('z', 'KeyZ', 90, 2);
  assert.deepEqual(await now(), { selected: main, scope: 'main.c', lit: false }, '撤销拖动后函数仍选中，文件框不顶替它');
  const other = await run(`return T.state.view.nodes.find(n => n.id !== '${main}' && n.kind !== 'var').id`);
  await run(`await T.hooks.loadView(['${other}'], { up: 0, down: 0 }); T.selectNode('${other}'); await T.hooks.loadView(['${main}'], { up: 0, down: 1 }); T.stopCamAnim(); T.draw();`);
  assert.equal((await now()).lit, false, '换入口');
  await click(other);
  const size = await run('return T.state.view.nodes.length');
  await press('Delete', 'Delete', 46);
  await page.waitFor(`T.state.view.nodes.length === ${size - 1}`);
  const after = await now();
  assert.deepEqual([after.selected, after.lit], [null, false], '删除');
  assert.ok(after.scope);
  // 自己点选的框照旧高亮，一次 Esc 清掉
  const [x, y] = await run(`T.stopCamAnim(); T.fit(); const g = T.state.view.groups[0]; return T.point(g.x + g.w - 20, g.y + 10)`);
  await page.click(x, y);
  assert.equal((await now()).lit, true);
  await press('Escape', 'Escape', 27);
  assert.equal((await now()).scope, null);
});

test('缩到不画标签的比例时标签点不到也拖不动，缩略比例下只剩用户放的标签', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  const seen = await run(`${demo}
    T.state.view.edges[2].labels = [{ id: 'a0', preset: 'task', text: 'TASK:10ms', border: '#2C2C2A', color: '#2C2C2A', dx: 0, dy: 0 }];
    const texts = (fn) => { const out = [], P = CanvasRenderingContext2D.prototype, f = P.fillText; P.fillText = function (s, ...a) { out.push(s); return f.call(this, s, ...a); }; fn(); P.fillText = f; return out; };
    const hits = () => T.state.view.edges.map(e => { const r = e._lbs?.[0]?.rect; return Boolean(r && T.labels.hitLabel({ x: r.x + r.w / 2, y: r.y + r.h / 2 })); });
    const out = {};
    for (const k of [1, 0.36, 0.15]) for (const id of [null, 'a']) {
      T.cam.k = k; T.selectNode(id);
      const drawn = texts(() => T.draw({ repaint: true }));
      out[k + (id ? ' 选中' : '')] = [hits(), drawn.some(s => s.includes('TASK:10ms')), drawn.filter(s => /^(コール順)?\\d+$/.test(s)).length];
    }
    return out;`);
  assert.deepEqual(seen, {
    1: [[true, true, true], true, 3], '1 选中': [[true, true, true], true, 3],
    0.36: [[false, false, true], true, 0], '0.36 选中': [[true, true, true], true, 3],
    0.15: [[false, false, false], false, 0], '0.15 选中': [[false, false, false], false, 0],
  });
});

test('像素比变化而窗口尺寸不变时，下一次重绘就换成新的位图尺寸', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  const metrics = (deviceScaleFactor) => page.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor, mobile: false });
  await metrics(1.5);
  await run(`${demo} T.resize();`);
  for (const dpr of [1, 2, 1.25]) {
    await metrics(dpr);
    await pause(400);
    assert.deepEqual(await run(`T.draw({ cameraOnly: true }); const { cv } = T.els; return [devicePixelRatio, cv.width, cv.height]`),
      await run(`const { cv } = T.els; return [${dpr}, Math.round(cv.clientWidth * ${dpr}), Math.round(cv.clientHeight * ${dpr})]`));
  }
});

test('手动连线途中撤销，起点换成同一个函数的新对象，点对面照样连上', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  await run(`${demo} const H = await import('/lib/history.js'); H.history.stack = []; H.history.idx = -1; H.pushHistory(); const n = T.state.view.nodes[0]; n.x += 30; H.pushHistory(); T.hooks.startManualLink(n); H.undo();`);
  assert.deepEqual(await run(`const { linkFrom, view } = T.state; return [linkFrom?.id, view.nodes.includes(linkFrom), linkFrom?.x]`), ['a', true, 40]);
  const [x, y] = await run(`return T.at('far')`);
  await page.click(x, y);
  assert.equal(await run(`return T.state.view.edges.some(e => e.manual && e.from === 'a' && e.to === 'far')`), true);
  // 起点已经不在画布上时直接结束连线
  await run(`T.hooks.startManualLink(T.state.view.nodes[0]); T.state.view.nodes = T.state.view.nodes.slice(1); T.state.view.edges = []; T.draw();`);
  assert.deepEqual(await run(`return [T.state.linkFrom, T.state.linkMode, T.els.cv.classList.contains('linking')]`), [null, null, false]);
});

test('滚轮移动画面后，悬停高亮跟着指针下的对象走', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  await run(demo);
  const [x, y] = await run(`return T.at('c')`);
  await mouse(page, 'mouseMoved', x, y);
  assert.equal(await run('return T.state.hover'), 'c');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: -140 });
  await pause(1200);
  const under = `(await import('/lib/interact.js')).hitTest({ clientX: ${x}, clientY: ${y} })?.id ?? null`;
  assert.deepEqual(await run(`return [T.state.hover, T.cam.y !== 60]`), [await run(`return ${under}`), true]);
  assert.notEqual(await run('return T.state.hover'), 'c');
  await run(`Object.assign(T.cam, { x: 20, y: 60, k: 1 }); T.fit();`);
  assert.equal(await run('return T.state.hover'), await run(`return ${under}`), '适应画布同样重新判断');
});

test('标签页隐藏期间的重绘不占用位图内存，回到前台后画面是最新的', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  const sizes = await run(`${demo} T.draw(); T.draw();
    const used = () => [...document.querySelectorAll('canvas')].filter(c => c !== T.els.cv).reduce((sum, c) => sum + c.width * c.height, 0);
    const out = [used() > 0];
    let hidden = true; Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
    T.state.view.nodes[0].name = 'Renamed'; T.draw(); T.draw({ cameraOnly: true });
    out.push(used());
    hidden = false; document.dispatchEvent(new Event('visibilitychange')); T.draw(); const seen = T.pixels();
    T.state.view = structuredClone(T.state.view); T.draw(); T.draw(); const fresh = T.pixels();
    out.push(seen.every((v, i) => Math.abs(v - fresh[i]) < 9)); return out;`);
  assert.deepEqual(sizes, [true, 0, true]);
});

test('旧存档里没改过的选中色跟随新的默认值，改过的保留；之后只存改过的项', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  const full = `const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) => typeof v === 'object' ? flat(v, p + k + '.') : [[p + k, v]]); const old = { ...Object.fromEntries(flat(T.THEME)), 'node.selected': '#185FA5', 'fill.existing': '#abcdef' };`;
  await run(`${full} localStorage.setItem('cg.theme.v1', JSON.stringify(old));`);
  const theme = async () => { await page.send('Page.reload'); await pause(300); await page.waitFor('Boolean(window.__cg?.view)'); return page.evaluate(`import('/lib/state.js').then(({ THEME }) => [THEME.node.selected.toLowerCase(), THEME.fill.existing])`); };
  assert.deepEqual(await theme(), ['#0b2e6b', '#abcdef']);
  await page.evaluate(`document.getElementById('styleBtn').click()`);
  await page.waitFor(`document.querySelector('#styleBody [data-flag="node.fnDash"][value="false"], #styleBody [data-flag="node.fnDash"]')`);
  await page.evaluate(`[...document.querySelectorAll('#styleBody [data-flag="node.fnDash"]')].find(b => b.value === 'false').click()`);
  assert.deepEqual(await page.evaluate(`JSON.parse(localStorage.getItem('cg.theme.v1'))`), { version: 2, 'node.fnDash': false, 'fill.existing': '#abcdef' });
  await page.evaluate(`localStorage.setItem('cg.theme.v1', JSON.stringify({ version: 2, 'node.selected': '#185fa5' }))`);
  assert.deepEqual(await theme(), ['#185fa5', '#CCFFCC'], '新存档里的旧蓝色是用户自己选的');
});

test('删除还没存完就按撤销，做完后照样恢复', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  await run(`await T.hooks.loadView(['main.c::main'], { up: 0, down: 1 }); T.stopCamAnim(); T.fit(); T.selectNode('main.c::main');
    const { api } = await import('/lib/api.js'), report = api.reportPage; api.reportPage = async (...a) => { await new Promise(r => setTimeout(r, 1500)); return report(...a); };`);
  const size = await run('return T.state.view.nodes.length');
  await page.pressKey({ key: 'Delete', code: 'Delete', vk: 46 });
  await page.waitFor(`T.state.view.nodes.length === ${size - 1}`);
  await page.pressKey({ key: 'z', code: 'KeyZ', vk: 90, modifiers: 2 });
  await page.waitFor(`T.state.view.nodes.length === ${size}`, { timeoutMs: 15000 });
});
