import test from 'node:test';
import assert from 'node:assert/strict';
import { openThread } from './fixtures/ai-actions.js';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { shiftId, taskId, threeVehicles, toolBench } from './fixtures/ai-tool-bench.js';

const TASK = taskId('x223'), MAIN = shiftId('x223', 'Shift_Main'), CALC = shiftId('x223');
const ANSWER = `顺序是 \`${TASK}\` → \`${MAIN}\` → \`${CALC}\`。

${Array.from({ length: 40 }, (_, i) => `第 ${i} 段说明。`).join('\n\n')}

最后算比例的是 \`${CALC}\`。`;

async function linkPage(t, { down = 3, width = 1400, height = 800 } = {}) {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return null; }
  const bench = await toolBench(t, threeVehicles());
  await bench.post('/api/page', { roots: [TASK], up: 0, down });
  await bench.post('/api/ai/chats', { activeId: 'one', threads: [
    { id: 'one', title: '一', updatedAt: 3, messages: [{ role: 'user', text: '第一问' }, { role: 'assistant', text: '先答一句。' }, { role: 'user', text: '顺序' }, { role: 'assistant', text: ANSWER, completed: true }] },
    { id: 'two', title: '二', updatedAt: 2, messages: [{ role: 'user', text: '别的' }, { role: 'assistant', text: '别的回答。', completed: true }] },
  ] });
  const browser = await launchCdp({ url: bench.srv.baseUrl, width, height });
  t.after(() => browser.close());
  const size = (w, h) => browser.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await size(width, height);
  await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await browser.waitFor(`window.__cg?.view?.nodes.some(n => n.id === ${JSON.stringify(TASK)})`, { timeoutMs: 30000 });
  await browser.evaluate('aiBtn.click()');
  await browser.waitFor("document.querySelector('.ai-msg-text .go')");
  const ev = code => browser.evaluate(code);
  const press = key => ev(`document.querySelector('.cv-bar:not([hidden]) [data-key=${key}]').click()`);
  /** 提示条的说明和按钮。 */
  const bar = () => ev(`(bar => bar && [[...bar.querySelectorAll('.kd, .who')].map(el => el.textContent).join(' '), [...bar.querySelectorAll('[data-key]')].map(el => el.dataset.key).join(' ')])([...document.querySelectorAll('.cv-bar')].find(el => !el.hidden) || null)`);
  const marked = () => ev('__cg.aiOverlay?.nodeIds ?? null');
  const camera = () => ev('JSON.stringify([__cg.cam.x, __cg.cam.y, __cg.cam.k].map(n => Math.round(n * 100)))');
  const settled = async () => { await new Promise(resolve => setTimeout(resolve, 120)); return camera(); };
  return { ...bench, browser, ev, press, bar, marked, camera, settled, size };
}

test('标出不移动镜头、不改选中项；看不见时才移过去，移过能回到原画面；能回到上一处', async t => {
  const page = await linkPage(t);
  if (!page) return;
  const { ev, press, bar, marked, camera, settled } = page;
  const start = await camera(), sym = "document.querySelectorAll('.ai-msg-text .sym')";
  await ev("document.querySelector('.go').click()");
  assert.deepEqual([await bar(), await marked()], [['调用路径 x223Task_10ms()Shift_Calc()', 'camera text off'], [TASK, MAIN, CALC]]);
  assert.equal(await settled(), start);
  await ev(`${sym}[1].click()`);
  assert.deepEqual([await bar(), await marked(), await ev('__cg.selected.node')], [['函数 x223Shift_Main()', 'camera text previous off'], [MAIN], null]);
  assert.deepEqual(await ev(`[...${sym}].map(el => el.classList.contains('live'))`), [false, true, false, false]);
  await press('previous');
  assert.deepEqual([await marked(), await ev("document.querySelector('.go').getAttribute('aria-pressed')")], [[TASK, MAIN, CALC], 'true']);
  assert.equal((await bar())[1], 'camera text off', '没有更早的了');
  // 再点一次收起卡片，标记还在；Esc 先收卡片，再取消标记。
  await ev(`${sym}[1].click()`);
  assert.deepEqual([await marked(), await ev("Boolean(document.querySelector('.card'))")], [[TASK, MAIN, CALC], false]);
  await ev(`${sym}[1].focus(); ${sym}[1].click()`);
  const esc = () => page.browser.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  await esc();
  assert.deepEqual([await marked(), await ev("Boolean(document.querySelector('.card'))"), await ev(`document.activeElement === ${sym}[1]`)], [[MAIN], false, true]);
  await esc();
  assert.deepEqual([await marked(), await bar()], [null, null]);

  // 移出视野以后再点，镜头过去；回到原画面恢复位置和比例。
  await ev("import('/lib/state.js').then(async m => { Object.assign(m.cam, { x: -9000, y: -9000, k: 0.8 }); (await import('/lib/render.js')).draw(); })");
  const away = await camera();
  await ev(`${sym}[2].click()`);
  assert.notEqual(await settled(), away);
  const seen = await ev(`import('/lib/camera.js').then(({ boxInViewport }) => boxInViewport(__cg.view.nodes.find(n => n.id === ${JSON.stringify(CALC)})))`);
  assert.equal(seen, true);
  await press('camera');
  assert.equal(await settled(), away);
});

test('回到原文：滚回点出它的那句话并取得焦点；换了对话会先打开那个对话', async t => {
  const page = await linkPage(t);
  if (!page) return;
  const { browser, ev, press } = page;
  await ev("document.querySelector('.go').focus(); document.querySelector('.go').click(); aiMessages.scrollTop = 1e6");
  const near = () => ev("(at => { const view = aiMessages.getBoundingClientRect(); return at.top >= view.top && at.bottom <= view.bottom && document.activeElement === document.querySelector('.go'); })(document.querySelector('.go').getBoundingClientRect())");
  assert.equal(await near(), false);
  await press('text');
  assert.equal(await near(), true);
  await ev(openThread('two'));
  await browser.waitFor("!document.querySelector('.go')");
  assert.ok(await ev('__cg.aiOverlay'), '换对话不取消画布上的标记');
  await press('text');
  await browser.waitFor("aiThreads.dataset.thread === 'one'");
  assert.equal(await near(), true, '重画过的对话里按标的是哪一处找到同一个按钮');
  assert.equal(await ev("document.querySelector('.go').getAttribute('aria-pressed')"), 'true');
});

test('缺的节点由用户自己加上，加完能撤回；历史画面里不能加', async t => {
  const page = await linkPage(t, { down: 0 });
  if (!page) return;
  const { browser, ev, press, bar, marked } = page;
  const onCanvas = () => ev('__cg.view.nodes.map(n => n.id).sort()');
  const before = await onCanvas();
  await ev("document.querySelector('.go').click()");
  assert.deepEqual((await bar())[1], 'add camera text off');
  assert.match(await ev("document.querySelector('#aiOverlayFloat [data-key=add]').textContent"), /缺 2 个/);
  await press('add');
  await browser.waitFor("document.querySelector('#aiOverlayFloat .done')", { timeoutMs: 30000 });
  assert.deepEqual([await ev("document.querySelector('#aiOverlayFloat .done').textContent"), (await onCanvas()).filter(id => [MAIN, CALC].includes(id)).length, await ev('__cg.selected.node')], ['已加入 2 个', 2, null]);
  assert.deepEqual(await marked(), [TASK, MAIN, CALC]);
  await press('undo');
  await browser.waitFor(`__cg.view.nodes.length === ${before.length}`, { timeoutMs: 30000 });
  assert.deepEqual(await onCanvas(), before);
  await new Promise(resolve => setTimeout(resolve, 400)); // 撤回收尾时提示条还会再画一次
  await ev("import('/lib/state.js').then(async m => { m.state.at = 5; document.dispatchEvent(new CustomEvent('cg:ai-overlay-changed')); m.state.at = 0; })");
  assert.deepEqual([(await bar())[1], await ev("document.querySelector('#aiOverlayFloat .mut').textContent")], ['camera text off', '2 个不在这个画面里']);
});

test('提示条不挡图例、不超出画布；单窗里放在底部，放不下就一个一个看，能回到助手', async t => {
  const page = await linkPage(t);
  if (!page) return;
  const { browser, ev, press, size } = page;
  await ev("document.querySelector('.go').click()");
  const fits = () => ev(`(() => { const bar = [...document.querySelectorAll('.cv-bar')].find(el => !el.hidden).getBoundingClientRect(), view = document.querySelector('main').getBoundingClientRect(), legend = document.getElementById('legend').getBoundingClientRect();
    return [bar.left >= view.left && bar.right <= view.right && bar.bottom <= view.bottom, bar.top >= legend.bottom]; })()`);
  for (const lang of ['zh-CN', 'ja', 'en']) for (const width of [1400, 1024, 901]) {
    await size(width, 800);
    await ev(`import('/i18n.js').then(m => m.setLang('${lang}'))`);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(await fits(), [true, true], `${lang} ${width}`);
  }
  await ev("import('/i18n.js').then(m => m.setLang('zh-CN'))");
  await size(390, 844);
  await ev("document.querySelector('.go').click(); document.querySelector('.go').click()");
  assert.equal(await ev("aiDrawer.classList.contains('show')"), false, '单窗里换到画布');
  assert.deepEqual(await fits(), [true, true]);
  const keys = () => ev("[...document.querySelectorAll('#aiOverlayFloat [data-key]')].map(el => el.dataset.key).join(' ')");
  assert.equal(await keys(), 'assistant prev next off');
  const centred = async () => { await new Promise(resolve => setTimeout(resolve, 120)); return ev(`(({ cam, view }) => view.nodes.filter(n => { const x = cam.x + (n.x + n.w / 2) * cam.k; return Math.abs(x - document.getElementById('cv').clientWidth / 2) < 2; }).map(n => n.id))(__cg)`); };
  assert.ok((await centred()).includes(TASK));
  await press('next');
  assert.ok((await centred()).includes(MAIN));
  assert.ok(await ev('__cg.cam.k >= 1.25'));
  await press('assistant');
  assert.deepEqual(await ev("[aiDrawer.classList.contains('show'), document.activeElement === document.querySelector('.go')]"), [true, true]);
});
