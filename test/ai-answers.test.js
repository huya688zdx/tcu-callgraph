import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openThread } from './fixtures/ai-actions.js';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { shiftId, taskId, threeVehicles, toolBench } from './fixtures/ai-tool-bench.js';

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
const FILE = 'vehicle/x223/app/shift.c';
const ANSWER = `\`${shiftId('x223')}\` 由 \`Task_10ms\` 触发，三款都有 \`Shift_Main\`，见 ${FILE}:6。

- 查表见 \`shift.c:7\`
- 公共函数 \`Lib_Sat\` 和变量 \`g_Slip\`，宏 \`CFG_MAX\`

| 车型 | 位置 |
|---|---|
| x222 | \`vehicle/x222/app/shift.c:6\` |

顺序是 \`${taskId('x223')}\` → \`${shiftId('x223', 'Shift_Main')}\` → \`${shiftId('x223')}\`。`;

async function answersPage(t, { width = 1400, height = 800, tail = '' } = {}) {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return null; }
  const bench = await toolBench(t, threeVehicles(), { prepare: (root) => {
    git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
    const file = path.join(root, FILE);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('g_Slip + gear + 1;', 'g_Slip + gear + 7;'));
  } });
  await bench.post('/api/page', { roots: [taskId('x223')], up: 0, down: 3 });
  const about = id => ({ role: 'user', text: '这是什么', sentContext: [{ icon: 'fn', name: id.split('::').pop(), id }] });
  await bench.post('/api/ai/chats', { activeId: 'one', threads: [
    { id: 'one', title: '一款', updatedAt: 3, messages: [about(shiftId('x223')), { role: 'assistant', text: ANSWER + tail, completed: true }] },
    { id: 'all', title: '三款', updatedAt: 2, messages: [{ role: 'user', text: '都有哪些' }, { role: 'assistant', text: ANSWER, completed: true }] },
  ] });
  const browser = await launchCdp({ url: bench.srv.baseUrl, width, height });
  t.after(() => browser.close());
  const size = (w, h) => browser.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await size(width, height);
  await browser.waitFor(`window.__cg?.view?.nodes.some(n => n.id === ${JSON.stringify(shiftId('x223'))})`, { timeoutMs: 30000 });
  await browser.evaluate('aiBtn.click()');
  await browser.waitFor("document.querySelector('.ai-msg-text .sym')");
  const key = (name, vk) => browser.pressKey({ key: name, code: name, vk });
  const thread = async (id) => {
    await browser.evaluate(openThread(id));
    await browser.waitFor("document.querySelector('.ai-msg-text .sym')");
  };
  /** 正文里每个指代：写出来的车型、文字、读屏文字里说在不在画布上。 */
  const refs = () => browser.evaluate(`[...document.querySelectorAll('.ai-msg-text .sym, .ai-msg-text .src')].map(el => [el.querySelector('.tag')?.textContent || '', el.querySelector('.nm, .nmw, .f').textContent, /在画布上$/.exec(el.ariaLabel) ? !/不在画布上$/.test(el.ariaLabel) : null])`);
  return { ...bench, browser, key, thread, refs, size };
}

test('同名的函数和文件标出是哪一个；这一问没有限定车型时写明有几个，绝不猜', async t => {
  const page = await answersPage(t);
  if (!page) return;
  const { browser, thread, refs } = page;
  // 变量要等工程第一次分析完才认得出，在那之前是普通代码。
  await browser.waitFor("document.querySelector('.ai-msg-text [data-ai-sym^=\"var::\"]')");
  assert.deepEqual(await refs(), [
    ['', 'Shift_Calc()', true], ['', 'Task_10ms()', true], ['', 'Shift_Main()', true], ['', 'shift.c:6', null],
    ['', 'shift.c:7', null], ['', 'Lib_Sat()', true], ['', 'g_Slip', false], ['', 'shift.c:6', null],
    ['', 'Task_10ms()', true], ['', 'Shift_Main()', true], ['', 'Shift_Calc()', true],
  ], '这一问说的就是 x223，正文里不重复写；表格那一行已经写着 x222');
  assert.equal(await browser.evaluate("document.querySelector('.ai-msg-text .pc').textContent"), 'CFG_MAX', '工程里没有的名字是普通代码');
  const label = await browser.evaluate("(({ title, ariaLabel }) => [title, ariaLabel])(document.querySelector('.ai-msg-text .sym'))");
  assert.deepEqual(label, [shiftId('x223'), '函数 x223 Shift_Calc，在画布上']);

  await thread('all');
  assert.deepEqual((await refs()).slice(0, 5), [['x223', 'Shift_Calc()', true], ['×3', 'Task_10ms()', null], ['×3', 'Shift_Main()', null], ['', 'shift.c:6', null], ['×3', 'shift.c:7', null]]);
  // 点开先选，选了才标出来；画布上正好有 x223 也不替读者选。标出不改画布的选中项。
  await browser.evaluate("document.querySelectorAll('.ai-msg-text .sym')[2].click()");
  assert.deepEqual(await browser.evaluate("[...document.querySelectorAll('.card .pickl .vr')].map(b => [b.children[1].textContent, b.children[2].title, b.children[2].textContent, b.children[3].textContent])"),
    [['x222', 'vehicle/x222/app/shift.c', 'app/shift.c:9', '不在画布上'], ['x223', FILE, 'app/shift.c:9', '在画布上'], ['x251', 'vehicle/x251/app/shift.c', 'app/shift.c:9', '不在画布上']]);
  assert.deepEqual(await browser.evaluate("[__cg.aiOverlay, document.querySelectorAll('.card .cl, .card .rel').length]"), [null, 0], '没有选定以前不给源码');
  await browser.evaluate("document.querySelectorAll('.card .pickl .vr')[1].click()");
  assert.deepEqual(await browser.evaluate('[__cg.aiOverlay.nodeIds, __cg.selected.node]'), [[shiftId('x223', 'Shift_Main')], null]);
  assert.equal(await browser.evaluate("document.querySelector('.card [aria-pressed=true]').textContent"), 'x223');
});

test('源码就地展开：引用的行、未提交的旧行、所在函数；Esc 逐个收起，焦点和位置还原，不关助手', async t => {
  // Windows 与 Linux 字体行高不同，明确提供足够长的正文，并核实初始位置不是被浏览器钳到 0。
  const page = await answersPage(t, { height: 560, tail: '\n\n补充说明。'.repeat(6) });
  if (!page) return;
  const { browser, key, thread } = page;
  const src = n => `document.querySelectorAll('.ai-msg-text .src')[${n}]`;
  const rows = () => browser.evaluate("[...document.querySelectorAll('.ex .cl')].map(r => [r.className, r.children[0].textContent, r.children[1].textContent.trim()])");
  assert.equal(await browser.evaluate('aiMessages.scrollTop = 20; aiMessages.scrollTop'), 20);
  await browser.evaluate(`${src(0)}.focus({ preventScroll: true }); ${src(0)}.click()`);
  await browser.waitFor("document.querySelectorAll('.ex .cl').length > 5");
  const shown = await rows();
  assert.deepEqual(shown.filter(([kind]) => kind !== 'cl'), [['cl del', '6', 'g_Ratio = g_Slip + gear + 1;'], ['cl ins on', '6', 'g_Ratio = g_Slip + gear + 7;']]);
  assert.deepEqual([shown[0][1], shown.at(-1)[1]], ['2', '10']);
  assert.equal(await browser.evaluate("document.querySelector('.ex .exf .sym').dataset.aiSym"), shiftId('x223'));
  assert.equal(await browser.evaluate(`${src(0)}.getAttribute('aria-expanded')`), 'true');
  const near = await browser.evaluate(`document.querySelector('.ex').getBoundingClientRect().top - ${src(0)}.getBoundingClientRect().bottom`);
  assert.ok(near >= 0 && near < 40, `源码应紧接在这句话下面，相距 ${near}`);
  await browser.evaluate("document.querySelectorAll('.ex .ib')[1].click()");
  await browser.waitFor("document.querySelectorAll('.ex .cl').length > 10");
  assert.equal((await rows()).at(-1)[1], '12', '往下十行到文件末尾为止');

  // 表格和列表里各展开一处。
  await browser.evaluate(`${src(2)}.focus({ preventScroll: true }); ${src(2)}.click()`);
  await browser.waitFor("document.querySelector('.exr .cl.on')");
  assert.ok(await browser.evaluate("(({ width }, wrap) => width <= wrap.clientWidth)(document.querySelector('.exr .ex').getBoundingClientRect(), document.querySelector('.ai-table-wrap'))"));
  await browser.evaluate(`${src(1)}.focus({ preventScroll: true }); ${src(1)}.click()`);
  await browser.waitFor("document.querySelector('li > .ex .cl.on')");
  for (const left of [2, 1, 0]) {
    await key('Escape', 27);
    assert.deepEqual(await browser.evaluate("[document.querySelectorAll('.ex').length, document.activeElement.className, aiDrawer.classList.contains('show')]"), [left, 'src' + (left === 1 ? ' cell' : ''), true]);
  }
  assert.equal(await browser.evaluate('aiMessages.scrollTop'), 20, '收起后回到原来的位置');

  // 同名文件先选是哪一个，再在同一个框里打开。
  await thread('all');
  await browser.evaluate("document.querySelector('.src[data-files]').click()");
  await browser.waitFor("document.querySelectorAll('.ex .pick').length === 3");
  await browser.evaluate("document.querySelectorAll('.ex .pick')[2].click()");
  await browser.waitFor("document.querySelector('.ex .cl.on')");
  assert.deepEqual(await browser.evaluate("[document.querySelector('.ex .tag').textContent, document.querySelector('.ex .cl.on i').textContent]"), ['x251', '7']);
  // 文件没了，说明原因，不留下空框。
  await key('Escape', 27);
  fs.rmSync(path.join(page.dir, 'vehicle/x251/app/shift.c'));
  await browser.evaluate("document.querySelector('.src[data-files]').click(); document.querySelectorAll('.ex .pick')[2].click()");
  await browser.waitFor("/读不到/.test(document.querySelector('.ex .exc').textContent)");
});

test('路径在正文里整条标出和取消，不移动镜头；画布变化后方块跟着变；复制得到完整编号', async t => {
  const page = await answersPage(t);
  if (!page) return;
  const { browser, key } = page;
  const overlay = "import('/lib/state.js').then(m => m.state.aiOverlay?.nodeIds || null)";
  const camera = await browser.evaluate('JSON.stringify(__cg.cam)');
  await browser.evaluate("document.querySelector('.go').focus(); document.querySelector('.go').click()");
  assert.deepEqual(await browser.evaluate(overlay), [taskId('x223'), shiftId('x223', 'Shift_Main'), shiftId('x223')]);
  assert.deepEqual(await browser.evaluate("[document.querySelector('.go').textContent, document.querySelector('.go').getAttribute('aria-pressed')]"), ['取消标出', 'true']);
  assert.equal(await browser.evaluate('JSON.stringify(__cg.cam)'), camera);
  await key('Escape', 27);
  assert.deepEqual([await browser.evaluate(overlay), await browser.evaluate("document.querySelector('.go').textContent")], [null, '在画布上标出']);

  await browser.evaluate("document.querySelector('.ai-msg-text .sym').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))");
  assert.equal(await browser.evaluate("import('/lib/state.js').then(m => m.state.aiHover?.nodeId)"), shiftId('x223'));
  await browser.evaluate("document.querySelector('.ai-msg-text .sym').dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))");
  assert.equal(await browser.evaluate("import('/lib/state.js').then(m => m.state.aiHover)"), null);

  const here = "[...document.querySelectorAll('.ai-msg-text .sym')].filter(el => /，在画布上$/.test(el.ariaLabel)).length";
  assert.equal(await browser.evaluate(here), 7);
  await browser.evaluate(`import('/lib/hooks.js').then(({ hooks }) => hooks.loadView([${JSON.stringify(taskId('x223'))}], { up: 0, down: 0 }))`);
  await browser.waitFor(`${here} === 2`);

  const copied = await browser.evaluate(`(() => {
    const data = new DataTransfer();
    getSelection().selectAllChildren(document.querySelector('.ai-msg-text'));
    document.querySelector('.ai-msg-text p').dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData('text/plain');
  })()`);
  assert.ok(copied.startsWith(`${shiftId('x223')} 由 ${taskId('x223')} 触发`), copied.slice(0, 120));
  assert.ok(copied.includes(FILE + ':6') && copied.includes('vehicle/x222/app/shift.c:6') && /→/.test(copied) && !/在画布上标出|…/.test(copied), copied);
});

test('边写边认出名字；窄窗、三种语言和拖动宽度后，名字都不超出所在的行', async t => {
  const page = await answersPage(t);
  if (!page) return;
  const { browser, size } = page;
  await browser.waitFor("document.querySelector('.ai-msg-text [data-ai-sym^=\"var::\"]')");
  await browser.evaluate(`(async () => {
    const { api } = await import('/lib/api.js');
    window.parts = ${JSON.stringify(ANSWER)}.match(/[^]{1,7}/g);
    api.aiChat = async () => new Response(new ReadableStream({ async start(c) {
      const send = event => c.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\\n'));
      for (const delta of parts) { send({ type: 'text_delta', delta }); await new Promise(r => setTimeout(r, 12)); }
      send({ type: 'done', answer: ${JSON.stringify(ANSWER)} });
      c.close();
    } }));
    // 已经是链接的不会再变回文字，也不会先是代码后变成链接。
    window.changed = [];
    new MutationObserver(list => { for (const { removedNodes } of list) for (const node of removedNodes) if (node.nodeType === 1 && !node.closest('.twait') && node.matches('.sym, .src, .pc, p, li, .nb')) changed.push(node.outerHTML.slice(0, 80)); })
      .observe(aiMessages, { childList: true, subtree: true });
    aiPromptInput.value = '再说一遍'; aiPromptInput.dispatchEvent(new Event('input')); aiSendChat.click();
  })()`);
  await browser.waitFor("aiStopChat.hidden && document.querySelectorAll('.ai-msg.assistant').length === 2");
  await browser.waitFor("document.querySelector('.ai-msg.assistant:last-child .go')");
  assert.deepEqual(await browser.evaluate('changed'), []);
  assert.deepEqual(await browser.evaluate("[...document.querySelectorAll('.ai-msg.assistant')].map(m => m.querySelector('.ai-msg-text').textContent)").then(([a, b]) => a === b), false, '第二问没有带入对象，同名的不再确定');
  assert.equal(await browser.evaluate("document.querySelectorAll('.ai-msg.assistant:last-child .sym[data-many]').length"), 2);
  for (const [width, lang] of [[1400, 'zh-CN'], [901, 'ja'], [390, 'en'], [320, 'zh-CN']]) {
    await size(width, 700);
    await browser.evaluate(`import('/i18n.js').then(m => m.setLang('${lang}'))`);
    await browser.waitFor('aiMessages.clientWidth > 0');
    await new Promise(resolve => setTimeout(resolve, 200));
    const wide = await browser.evaluate("[...document.querySelectorAll('.ai-msg-text .sym, .ai-msg-text .src, .ai-msg-text .nm')].filter(el => !el.closest('table') && (el.scrollWidth > el.clientWidth + 1 && el.clientWidth || el.getBoundingClientRect().right > el.closest('.ai-msg-text').getBoundingClientRect().right + 1)).map(el => el.textContent)");
    assert.deepEqual([wide, await browser.evaluate('aiMessages.scrollWidth <= aiMessages.clientWidth + 1')], [[], true], `${width} ${lang}`);
  }
});
