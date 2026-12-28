import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { chipLabels, describeChip, distinguishingPart, fitChips } from '../web/lib/ai-chips.js';
import { describeUsage, USAGE_PARTS } from '../web/lib/ai-context-usage.js';
import { ICON_NAMES, iconMarkup } from '../web/lib/ai-icons.js';
import { removeThread } from './fixtures/ai-actions.js';

const read = path => fs.readFileSync(new URL('../web/' + path, import.meta.url), 'utf8');

test('助手界面不用表情符号充当图标，每个图标都有图形', () => {
  // 允许文字里的箭头和对勾；其余图形符号在不同系统上样子不同。
  const symbols = /[\u2300-\u23ff\u25a0-\u26ff\u2702-\u2712\u2716-\u27bf\u2b00-\u2bff\ufe0f\u{1f000}-\u{1faff}]/u;
  for (const line of read('i18n.js').split('\n')) if (/^ {2}\["ai\.(?!rule\.)/.test(line)) assert.doesNotMatch(line, symbols, line.slice(0, 80));
  const modules = fs.readdirSync(new URL('../web/lib/', import.meta.url)).filter(name => name.startsWith('ai-')).map(name => read('lib/' + name).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')).join('\n');
  assert.doesNotMatch(modules, symbols);
  const html = read('index.html');
  const drawer = html.slice(html.indexOf('id="aiDrawer"'), html.indexOf('<aside id="right">'));
  assert.doesNotMatch(drawer, symbols);
  // 大部分图标由脚本画，写在标记里的只剩顶栏和输入区。
  const used = [...drawer.matchAll(/data-ai-icon="(\w+)"/g), ...modules.matchAll(/\bicon(?:Button)?\('(\w+)'/g)].map(match => match[1]);
  assert.ok(used.length > 40);
  for (const name of used) assert.ok(ICON_NAMES.includes(name), name);
  for (const name of ICON_NAMES) assert.match(iconMarkup(name), /viewBox="0 0 16 16".*aria-hidden="true".*<path d="M[^"]+"/);
});

test('助手样式只对助手生效：每条规则都从 #aiDrawer 或 .ax 开始，主界面没有 .ax', () => {
  const css = read('assistant.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const outer = [];
  // 只看最外层；@media 和 @container 里再往下看一层，关键帧和高亮名另有自己的名字。
  const walk = (text) => {
    for (let at = 0, open; (open = text.indexOf('{', at)) >= 0;) {
      const head = text.slice(at, open).trim();
      let depth = 1, end = open + 1;
      for (; depth; end++) depth += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0;
      if (/^@(media|container)/.test(head)) walk(text.slice(open + 1, end - 1));
      else outer.push(head);
      at = end;
    }
  };
  walk(css);
  assert.ok(outer.length > 3);
  for (const head of outer) for (const selector of head.startsWith('@') ? [head] : head.split(/,(?![^(]*\))/)) {
    assert.match(selector.trim(), /^(#aiDrawer|\.ax)(?![\w-])|^@keyframes ax-|^::highlight\(ai-/, selector);
  }
  const html = read('index.html');
  const drawer = html.slice(html.indexOf('id="aiDrawer"'), html.indexOf('<aside id="right">'));
  assert.doesNotMatch(html.replace(drawer, ''), /class="[^"]*\bax\b/);
});

test('芯片名称简短，同名项各自带能区分的标记', () => {
  const fn = (path, name = 'Cal_Get') => ({ kind: 'node', id: `${path}::${name}`, name, file: path });
  const items = [fn('vehicle/Z144/calib/cal.c'), fn('vehicle/Z155/calib/cal.c'), fn('common/lib/fix.c', 'Lib_Mul'),
    { kind: 'file', path: 'vehicle/Z144/calib/cal.c' }, { kind: 'file', containerKind: 'dir', path: 'common/app' },
    { kind: 'edge', edgeKey: 'k', from: 'a.c::A', to: 'b.c::B', labels: [{ preset: 'call', text: 'コール順1' }, { preset: 'task', text: 'TASK:10ms' }] },
    { kind: 'pair', ids: ['a.c::A', 'var::g_x'] }, { kind: 'dataflow', targetId: 'var::g_x' }];
  assert.deepEqual(chipLabels(items).map(chip => [chip.icon, chip.name, chip.tag]), [
    ['fn', 'Cal_Get', 'Z144'], ['fn', 'Cal_Get', 'Z155'], ['fn', 'Lib_Mul', ''], ['file', 'cal.c', ''], ['dir', 'app/', ''],
    ['edge', 'A → B', 'TASK:10ms'], ['pair', 'A ↔ g_x', ''], ['flow', 'g_x', ''],
  ]);
  const [only] = chipLabels([items[0]], { 'vehicle/Z144/calib/cal.c::Cal_Get': { tag: 'Z144', count: 6 } });
  assert.deepEqual([only.tag, only.sameName], ['Z144', 6], '只附加一项时，由服务端说明工程里还有同名定义');
  assert.equal(distinguishingPart('a/b/x.c', ['a/b/x.c', 'c/b/x.c']), 'a');
  assert.deepEqual(describeChip({ kind: 'node', nodeKind: 'var', id: 'var::g' }).icon, 'var');
});

test('任意宽度下，显示的芯片连同「+n」都不超过规定行数，且不会少放', () => {
  let seed = 5;
  const next = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
  const rowsOf = (list, width, gap) => { let rows = list.length ? 1 : 0, x = 0; for (const w of list) { const size = Math.min(w, width); if (x && x + gap + size > width) { rows++; x = size; } else x += (x ? gap : 0) + size; } return rows; };
  for (let i = 0; i < 3000; i++) {
    const widths = Array.from({ length: next(17) }, () => 40 + next(180)), width = 180 + next(500), rows = 1 + next(3), lead = next(2) ? 60 + next(120) : 0;
    const count = fitChips(widths, { width, gap: 4, rows, more: 48, lead });
    const head = lead ? [lead] : [];
    if (count === widths.length) assert.ok(rowsOf([...head, ...widths], width, 4) <= Math.max(rows, 1) || !widths.length);
    else {
      assert.ok(count === 0 || rowsOf([...head, ...widths.slice(0, count), 48], width, 4) <= rows);
      assert.ok(rowsOf([...head, ...widths.slice(0, count + 1), 48], width, 4) > rows, '还能再放一个');
    }
  }
});

test('占用率按可用输入计算，建议针对占用最多且可以减少的部分', () => {
  const limits = { window: 32000, reserved: 8000 };
  const usage = describeUsage({ system: 4000, history: 8000 }, limits);
  assert.deepEqual([usage.used, usage.available, usage.percent, usage.level, usage.advice], [12000, 24000, 50, 'normal', '']);
  assert.equal(describeUsage({ system: 4000, history: 14000 }, limits).level, 'warning');
  assert.deepEqual(['advice', 'level'].map(key => describeUsage({ system: 4000, history: 3000, code: 16000 }, limits)[key]), ['code', 'critical']);
  assert.equal(describeUsage({ system: 4000, history: 16000, code: 2000 }, limits).advice, 'history');
  assert.equal(describeUsage({ system: 3000, history: 900 }, { window: 5000, reserved: 500 }).advice, 'window');
  assert.equal(describeUsage({}, limits).percent, 0);
  const over = describeUsage({ system: 9000, history: 40000 }, limits);
  assert.ok(over.segments.reduce((sum, part) => sum + part.share, 0) + limits.reserved / over.scale <= 1.0001, '超出窗口时堆叠条仍画在条内');
  assert.ok(over.segments.every(part => USAGE_PARTS.includes(part.key)));
});

async function assistantPage(t, reply, { width = 1400, height = 900 } = {}) {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return null; }
  const requests = [];
  const llm = http.createServer(async (req, res) => {
    if (req.method === 'GET') return void res.end(JSON.stringify({ data: [{ id: 'mock' }] }));
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    await reply(body, res);
    if (!res.writableEnded) res.end();
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { llm.closeAllConnections(); llm.close(resolve); }));
  const srv = await launchServer();
  t.after(srv.close);
  const post = async (route, body) => (await fetch(srv.baseUrl + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const get = async route => (await fetch(srv.baseUrl + route)).json();
  await post('/api/ai/config', { baseUrl: 'http://127.0.0.1:' + llm.address().port, model: 'mock', toolMode: 'tools' });
  const browser = await launchCdp({ url: srv.baseUrl, width, height });
  t.after(() => browser.close());
  const open = async () => {
    await browser.waitFor('Boolean(window.__cg?.view)');
    await browser.evaluate('aiBtn.click()');
    await browser.waitFor("aiModel.value === 'mock' && Boolean(aiThreads.dataset.thread)");
    await browser.evaluate(`aiSettingsBack.click()`);
  };
  await open();
  await browser.evaluate("import('/lib/hooks.js').then(({ hooks }) => hooks.loadView(['main.c::main'], { up: 0, down: 1 }))");
  await browser.waitFor('__cg.view.nodes.length > 2');
  const send = text => browser.evaluate(`aiPromptInput.value = ${JSON.stringify(text)}; aiPromptInput.dispatchEvent(new Event('input')); aiSendChat.click()`);
  const idle = n => browser.waitFor(`aiStopChat.hidden && document.querySelectorAll('.ai-msg.assistant').length >= ${n}`);
  return { browser, requests, post, get, srv, open, send, idle };
}
const say = (res, content, extra = {}) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content, ...extra } }] })); };
const stream = res => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  return {
    text: content => res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + '\n\n'),
    call: (name, args) => res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c' + Math.random(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }) + '\n\n'),
    end: (reason = 'stop') => { res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: reason }] }) + '\n\ndata: [DONE]\n\n'); res.end(); },
  };
};

test('芯片：候选、附加、固定三种状态，键盘可达，悬停高亮、单击定位，发送后随消息显示', async t => {
  const page = await assistantPage(t, (_body, res) => say(res, '好的。'));
  if (!page) return;
  const { browser, requests, send, idle, get } = page;
  const key = async (name, code, vk) => { await browser.pressKey({ key: name, code, vk }); };
  await browser.evaluate(`window.pick = detail => document.dispatchEvent(new CustomEvent('cg:selection-changed', { detail }));
    window.fn = (id, extra = {}) => ({ kind: 'node', id, name: id.split('::').pop(), file: id.split('::')[0], ...extra });
    window.chips = () => [...document.querySelectorAll('.ai-pinned-chip')].filter(chip => !chip.hidden).map(chip => chip.querySelector('.nm').dataset.n);`);
  const real = await browser.evaluate('__cg.view.nodes.filter(n => n.kind !== "var").slice(0, 2).map(n => ({ id: n.id, name: n.name, file: n.file }))');
  await browser.evaluate(`pick(fn(${JSON.stringify(real[0].id)}))`);
  // 空白页上已经写着它和常问的几件，输入框上方不再重复；画布上点了线，那一行才说线。
  assert.deepEqual(await browser.evaluate("[aiSelectionRow.hidden, aiPinnedList.hidden, document.querySelector('.blank .subj .ful').textContent, document.querySelectorAll('.blank [data-blank-job]').length]"), [true, true, `${real[0].name}()`, 4]);
  await browser.evaluate("pick({ kind: 'file', path: 'can.c' })");
  assert.deepEqual(await browser.evaluate("[aiSelectionRow.hidden, Boolean(document.querySelector('.blank .subj'))]"), [false, false]);
  await browser.evaluate(`pick(fn(${JSON.stringify(real[0].id)}))`);
  await browser.evaluate('aiPinSelection.click()');
  assert.deepEqual(await browser.evaluate('[Boolean(document.getElementById("aiPinSelection")), chips().length]'), [false, 1], '带入以后不再重复显示名字，只留对它的常用问题');

  // 每个只有图标的按钮都要有名称，提示里有完整 ID。
  const names = await browser.evaluate(`[...aiDrawer.querySelectorAll('button')].filter(b => b.offsetWidth && !b.textContent.trim()).filter(b => !b.getAttribute('aria-label')).map(b => b.id || b.className)`);
  assert.deepEqual(names, []);
  assert.ok((await browser.evaluate("document.querySelector('.ai-pinned-chip .ai-chip-main').title")).includes(real[0].id));

  await browser.evaluate(`document.querySelector('.ai-pinned-chip').dispatchEvent(new MouseEvent('mouseenter'))`);
  assert.equal(await browser.evaluate("import('/lib/state.js').then(m => m.state.aiHover?.nodeId)"), real[0].id);
  await browser.evaluate(`document.querySelector('.ai-pinned-chip').dispatchEvent(new MouseEvent('mouseleave'))`);
  assert.equal(await browser.evaluate("import('/lib/state.js').then(m => m.state.aiHover)"), null);
  await browser.evaluate("document.querySelector('.ai-pinned-chip .ai-chip-main').click()");
  await browser.waitFor(`import('/lib/state.js').then(m => m.state.selected === ${JSON.stringify(real[0].id)})`);

  // 键盘：左右移动，P 固定，Delete 移除，焦点留在相邻的芯片上。
  await browser.evaluate(`for (const id of ['a/x.c::Alpha', 'b/x.c::Beta', 'c/x.c::Gamma']) { pick(fn(id)); aiPinSelection.click(); } document.querySelector('.ai-pinned-chip .ai-chip-main').focus()`);
  await key('ArrowRight', 'ArrowRight', 39);
  await key('p', 'KeyP', 80);
  assert.equal(await browser.evaluate("document.activeElement.closest('.ai-pinned-chip').classList.contains('is-pinned')"), true);
  await key('ArrowRight', 'ArrowRight', 39);
  await key('Delete', 'Delete', 46);
  assert.deepEqual(await browser.evaluate('chips()'), [real[0].name, 'Alpha', 'Gamma']);
  assert.equal(await browser.evaluate("document.activeElement.closest('.ai-pinned-chip')?.querySelector('.nm').dataset.n"), 'Gamma');
  assert.equal(await browser.evaluate("[...document.querySelectorAll('.ai-chip-main')].filter(b => b.tabIndex === 0 && b.closest('.ai-pinned-chip')).length"), 1);

  await send('看看这些');
  await idle(1);
  assert.match(requests.at(-1).messages.at(-1).content, /a\/x\.c::Alpha/);
  assert.deepEqual(await browser.evaluate('chips()'), ['Alpha'], '固定的留下，其余发送后移除');
  assert.deepEqual(await browser.evaluate("[...document.querySelectorAll('.ai-msg.user .about .nm')].map(b => b.textContent)"), [real[0].name + '()', 'Alpha()', 'Gamma()']);
  const saved = (await get('/api/ai/chats')).threads[0].messages[0].sentContext;
  assert.deepEqual(saved.map(chip => chip.id), [real[0].id, 'a/x.c::Alpha', 'c/x.c::Gamma']);
});

test('带入项：实际内宽刚好容纳第三项时保留它，窄到只显示部分时方向键仍能到达并删除正确对象', async t => {
  const page = await assistantPage(t, (_body, res) => say(res, '好的。'));
  if (!page) return;
  const { browser } = page;
  await browser.evaluate(`(() => {
    for (const name of ['Start', 'Alpha', 'Beta', 'Gamma', 'End']) {
      document.dispatchEvent(new CustomEvent('cg:selection-changed', { detail: { kind: 'node', id: 'a.c::' + name, name, file: 'a.c' } }));
      aiPinSelection.click();
    }
    window.items = () => [...document.querySelectorAll('.ai-pinned-chip')];
    window.focusName = () => document.activeElement.closest('.ai-pinned-chip')?.querySelector('.nm').dataset.n;
    const style = getComputedStyle(aiPinnedList);
    const room = aiPinnedList.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      - 3 * parseFloat(style.columnGap) - aiContextToggle.getBoundingClientRect().width;
    items().forEach(el => { el.style.width = (room / 3 - 0.1) + 'px'; });
    items()[0].querySelector('.ai-chip-main').focus();
  })()`);
  const step = (key, vk) => browser.pressKey({ key, code: key === 'p' ? 'KeyP' : key, vk });
  const active = () => browser.evaluate('focusName()');
  await step('p', 80);
  assert.equal(await browser.evaluate('items()[2].hidden'), false);
  await step('ArrowRight', 39);
  await step('ArrowRight', 39);
  assert.equal(await active(), 'Beta');
  await step('ArrowRight', 39);
  assert.equal(await active(), 'Gamma');
  await step('p', 80);
  assert.equal(await active(), 'Gamma');
  await step('Delete', 46);
  assert.equal(await active(), 'End');
  assert.deepEqual(await browser.evaluate("items().map(c => c.querySelector('.nm').dataset.n)"), ['Start', 'Alpha', 'Beta', 'End']);
  await step('ArrowRight', 39);
  assert.equal(await active(), 'Start');
  await step('ArrowLeft', 37);
  assert.equal(await active(), 'End');
  assert.equal(await browser.evaluate("items().filter(c => c.querySelector('.ai-chip-main').tabIndex === 0 && !c.hidden).length"), 1);

  // 删除后剩下三项。末项稍宽，放得下清单图标，放不下带数字的 +1。
  await browser.evaluate("items()[3].style.width = (parseFloat(items()[3].style.width) + 8) + 'px'");
  await step('ArrowLeft', 37);
  assert.equal(await active(), 'Beta');
  await step('Delete', 46);
  assert.equal(await active(), 'End');
  assert.deepEqual(await browser.evaluate("items().filter(c => !c.hidden).map(c => c.querySelector('.nm').dataset.n)"), ['Start', 'Alpha', 'End']);
  assert.equal(await browser.evaluate("aiContextToggle.textContent"), '');
  assert.ok(await browser.evaluate("!aiContextToggle.hidden && aiContextToggle.getAttribute('aria-label') && aiPinnedList.scrollWidth <= aiPinnedList.clientWidth"));
});

test('带入的东西再多也只占一行：放不下的收进「+n」，清单里有全部，可以移除、固定、写明关系；同名的合成一格', async t => {
  const page = await assistantPage(t, (_body, res) => say(res, '好的。'));
  if (!page) return;
  const { browser, requests, send, idle } = page;
  await browser.evaluate(`(() => {
    window.pick = (id) => { document.dispatchEvent(new CustomEvent('cg:selection-changed', { detail: { kind: 'node', id, name: id.split('::')[1], file: id.split('::')[0] } })); aiPinSelection.click(); };
    for (let i = 0; i < 14; i++) pick('app/shift_' + i + '.c::Cal_GetShiftPoint' + i);
  })()`);
  const layout = () => browser.evaluate(`(() => {
    const chips = [...document.querySelectorAll('.ai-pinned-chip')], shown = chips.filter(c => !c.hidden), drawer = aiDrawer.getBoundingClientRect();
    return { total: chips.length, shown: shown.length, more: aiContextToggle.textContent, rows: new Set(shown.map(c => c.offsetTop)).size, height: aiPinnedList.offsetHeight,
      inside: [...shown, aiContextToggle].every(c => c.getBoundingClientRect().right <= drawer.right && c.getBoundingClientRect().left >= drawer.left) };
  })()`);
  for (const width of [420, 340, 560]) {
    await browser.evaluate(`document.getElementById('app').style.setProperty('--ai-dock-width', '${width}px')`);
    await browser.waitFor(`Math.abs(aiDrawer.offsetWidth - ${width}) < 60`);
    await browser.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const state = await layout();
    assert.equal(state.total, 14);
    assert.ok(state.rows <= (await browser.evaluate('aiDrawer.clientWidth') < 380 ? 2 : 1) && state.shown >= 1, JSON.stringify(state));
    assert.equal(state.more, '+' + (14 - state.shown));
    assert.equal(state.inside, true, JSON.stringify(state));
  }
  await browser.evaluate('aiContextToggle.click()');
  assert.equal(await browser.evaluate("document.querySelectorAll('.pop .arow').length"), 14);
  assert.match(await browser.evaluate("document.querySelector('.pop .arow').textContent"), /Cal_GetShiftPoint0\(\)app\/shift_0\.c/);
  // 清单里固定一项、写明关系、移除一项，清单留在原处。
  await browser.evaluate("document.querySelectorAll('.pop .arow')[1].querySelector('[aria-pressed]').click()");
  await browser.evaluate("document.querySelectorAll('.pop .arow')[2].querySelectorAll('.ib')[1].click()");
  await browser.evaluate("document.querySelector('[data-relation=compare]').click()");
  assert.deepEqual(await browser.evaluate("[document.querySelectorAll('.pop .arow').length, document.querySelector('[data-relation=compare]').getAttribute('aria-pressed'), document.querySelector('.want')?.textContent]"), [13, 'true', '互相比较']);
  await browser.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  assert.deepEqual(await browser.evaluate("[document.querySelectorAll('.pop:not([hidden])').length, document.activeElement.id]"), [0, 'aiContextToggle']);
  await send('比一比');
  await idle(1);
  assert.match(requests.at(-1).messages.at(-1).content, /共 13 项/);
  assert.equal(await browser.evaluate("document.querySelector('.ai-pinned-chip .nm').dataset.n"), 'Cal_GetShiftPoint1');
  await browser.evaluate("for (const v of ['x222', 'x223', 'x251']) pick('vehicle/' + v + '/app/a.c::Same_Name')");
  assert.deepEqual(await browser.evaluate("[...document.querySelectorAll('.ai-pinned-chip')].map(c => c.querySelector('.ai-chip-main').textContent)"), ['Cal_GetShiftPoint1()', 'x222x223x251Same_Name()']);
  await browser.evaluate('aiContextToggle.click(); aiClearContext.click()');
  assert.deepEqual(await browser.evaluate('[document.querySelectorAll(".ai-pinned-chip").length, aiPinnedList.hidden, document.activeElement.id]'), [0, true, 'aiPromptInput']);
});

test('会改画布的入口先问一次，只对那一次有效；@ 从整个工程里找，写明是哪一个，已经带入的标出来', async t => {
  const page = await assistantPage(t, (_body, res) => say(res, '好的。'));
  if (!page) return;
  const { browser, idle } = page;
  await browser.evaluate("import('/lib/api.js').then(({ api }) => { const send = api.aiChat; api.aiChat = (body, signal) => { window.sent = body; return send(body, signal); }; })");
  const node = await browser.evaluate('(({ id, name, file }) => ({ kind: "node", id, name, file }))(__cg.view.nodes.find(n => n.kind !== "var"))');
  await browser.evaluate(`document.dispatchEvent(new CustomEvent('cg:selection-changed', { detail: ${JSON.stringify(node)} })); aiSelectionQuestions.click()`);
  assert.deepEqual(await browser.evaluate("[...document.querySelectorAll('.pop [data-job]')].map(b => [b.querySelector('.grow').firstChild.textContent, Boolean(b.querySelector('.e1'))])"),
    [['谁调用了它', false], ['它调用了谁', false], ['数据流向哪里', false], ['解释这个函数', false], ['改了会影响谁', false], ['把上下游加到画布', true]]);
  await browser.evaluate("[...document.querySelectorAll('.pop [data-job]')].at(-1).click()");
  assert.match(await browser.evaluate('aiNotice.textContent'), /现在是只读.*把上下游加到画布.*只允许这一次.*不用/);
  assert.equal(await browser.evaluate('Boolean(window.sent)'), false);
  await browser.evaluate("document.querySelector('#aiNotice .b.edit').click()");
  await idle(1);
  assert.deepEqual(await browser.evaluate("[sent.accessMode, sent.uiContext.items.map(item => item.id), aiAccessMode.getAttribute('aria-pressed'), aiNotice.hidden, document.querySelector('.q').textContent]"),
    ['edit', [node.id], 'false', true, `把上下游加到画布：${node.name}`]);

  const type = text => browser.evaluate(`aiPromptInput.focus(); aiPromptInput.value = ${JSON.stringify(text)}; aiPromptInput.setSelectionRange(${text.length}, ${text.length}); aiPromptInput.dispatchEvent(new Event('input'))`);
  await type('比较@gear_');
  await browser.waitFor("!aiSlashMenu.hidden && /工程里的其他/.test(aiSlashMenu.textContent)");
  const rows = "[...aiSlashMenu.querySelectorAll('.mi')].map(row => row.title)";
  const found = await browser.evaluate(rows);
  assert.ok(found.length > 1 && found.every(title => /gear_/i.test(title)), found.join());
  await browser.pressKey({ key: 'ArrowDown', code: 'ArrowDown', vk: 40 });
  const chosen = await browser.evaluate("aiSlashMenu.querySelector('[aria-selected=true]').title");
  assert.equal(chosen, found[1]);
  await browser.pressKey({ key: 'Enter', code: 'Enter', vk: 13, text: '\r' });
  const name = chosen.split('::').at(-1);
  assert.deepEqual(await browser.evaluate("[aiPromptInput.value, aiSlashMenu.hidden, document.querySelector('.ai-pinned-chip .nm').dataset.n]"), [`比较${name} `, true, name]);
  await type(`比较${name} 和 @${name}`);
  await browser.waitFor(`[...aiSlashMenu.querySelectorAll('.mi[aria-disabled=true]')].some(row => row.title === ${JSON.stringify(chosen)} && /已带入/.test(row.textContent))`);
  await browser.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  assert.deepEqual(await browser.evaluate("[aiSlashMenu.hidden, document.activeElement.id, aiDrawer.classList.contains('show')]"), [true, 'aiPromptInput', true]);
  // 命令菜单：会改画布的带铅笔。空输入框里按 ↑ 取回上一问。
  await type('/');
  assert.deepEqual(await browser.evaluate("[...aiSlashMenu.querySelectorAll('.mi:has(.e1)')].map(row => row.dataset.cmd)"), ['/present', '/labels', '/bookmark']);
  await type('');
  await browser.pressKey({ key: 'ArrowUp', code: 'ArrowUp', vk: 38 });
  // ↑ 恢复的是用户实际看到的问题，内部工具指令只在发送时交给模型。
  assert.equal(await browser.evaluate('aiPromptInput.value'), '把上下游加到画布：' + node.name);
  assert.match(await browser.evaluate('sent.prompt'), /调用者/);
});

test('用量平时在模型菜单里，七成以上才显示在输入区；附加文件后上升，快满时给出下一步', async t => {
  const page = await assistantPage(t, (_body, res) => say(res, '好的。'));
  if (!page) return;
  const { browser, post, open } = page;
  const percent = () => browser.evaluate("(() => { aiQuickModel.click(); const text = document.querySelector('[data-model=usage]')?.textContent; aiQuickModel.click(); return parseInt(text.match(/\\d+/)[0]); })()");
  const idle = await percent();
  assert.ok(idle > 5 && idle < 40, `固定占用 ${idle}%`);
  assert.equal(await browser.evaluate('aiContextBadge.hidden'), true);
  await browser.evaluate(`(() => {
    const files = new DataTransfer();
    files.items.add(new File([Array.from({ length: 400 }, (_, i) => 'int value_' + i + ' = ' + i + ';').join('\\n')], 'table.c'));
    aiTextFileInput.files = files.files;
    aiTextFileInput.dispatchEvent(new Event('change'));
  })()`);
  await browser.waitFor("/table\\.c1–200 行/.test(document.querySelector('.ai-pinned-chip')?.textContent)");
  const attached = await percent();
  assert.ok(attached > idle, `${idle} -> ${attached}`);
  await browser.evaluate("aiQuickModel.focus(); aiQuickModel.click(); document.querySelector('[data-model=usage]').click()");
  assert.match(await browser.evaluate('aiContextPopover.textContent'), /固定说明和工具.*附加的文件.*预留给回答.*剩余/s);
  await browser.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  assert.equal(await browser.evaluate("!document.getElementById('aiContextPopover') && aiDrawer.classList.contains('show')"), true, 'Esc 先关明细，不关面板');

  const project = await (await fetch(await browser.evaluate("location.origin + '/api/project'"))).json();
  await post('/api/ai/chats', { projectId: project.id, activeId: 'full', threads: [{ id: 'full', title: '满', messages: Array.from({ length: 18 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: '温度标定说明'.repeat(280), ...(i ? {} : { sentContext: [{ kind: 'node', icon: 'fn', id: 'gear.c::Gear_Init', name: 'Gear_Init' }] }) })) }] });
  await browser.send('Page.reload');
  await open();
  await browser.waitFor('!aiContextBadge.hidden && /\\d+%/.test(aiContextBadge.textContent)');
  await browser.evaluate('aiContextBadge.click()');
  assert.match(await browser.evaluate("aiContextPopover.querySelector('.ai-ctx-next').textContent"), /整理/);
  assert.deepEqual(await browser.evaluate("[aiCompactChat.textContent, aiCompactChat.classList.contains('pri')]"), ['整理较早的对话', true]);
  await browser.evaluate("aiPromptInput.value = '草稿'; document.querySelector('[data-usage=carry]').click()");
  assert.deepEqual(await browser.evaluate("[document.querySelectorAll('.ai-msg').length, document.querySelector('.ai-pinned-chip .nm').dataset.n, aiPromptInput.value, /带上 1 项/.test(aiNotice.textContent)]"), [0, 'Gear_Init', '草稿', true]);
});

test('流式回答：已显示的内容和选区保持不变，过渡短句进步骤，长说明随回答保留', async t => {
  const long = '结论先说：' + 'Shift 由 10ms 任务触发，随后依次调用。'.repeat(12);
  let release, step = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const page = await assistantPage(t, async (body, res) => {
    const out = stream(res);
    if (!step++) { out.text('我先查一下。'); out.call('find_symbols', { query: 'gear' }); return out.end('tool_calls'); }
    if (step === 2) { out.text(long); out.call('find_symbols', { query: 'can' }); return out.end('tool_calls'); }
    out.text('第一段固定内容。\n\n第二段');
    await gate;
    for (let i = 0; i < 60; i++) out.text('继续' + i + '。');
    out.end();
  });
  if (!page) return;
  const { browser, send, idle, get } = page;
  await send('说明一下');
  await browser.waitFor("document.querySelector('.ai-msg.assistant .ai-msg-text')?.textContent.includes('第二段')");
  // 执行记录平时只有一行，步骤点开才画出来。
  await browser.evaluate("document.querySelector('.logh').click()");
  assert.equal(await browser.evaluate("document.querySelector('.ai-steps .note').textContent"), '我先查一下。');
  assert.ok((await browser.evaluate("document.querySelector('.ai-msg-text').textContent")).startsWith('结论先说'));
  const chosen = await browser.evaluate(`(() => {
    window.kept = [...document.querySelectorAll('.ai-msg-text p')].find(p => p.textContent === '第一段固定内容。');
    getSelection().selectAllChildren(kept);
    return getSelection().toString();
  })()`);
  release();
  await idle(1);
  const after = await browser.evaluate("({ text: document.querySelector('.ai-msg-text').textContent, selection: getSelection().toString(), same: kept.isConnected })");
  assert.ok(after.text.includes('结论先说') && after.text.endsWith('继续59。'), after.text.slice(-40));
  assert.deepEqual([after.selection, after.same], [chosen, true]);
  const saved = (await get('/api/ai/chats')).threads[0].messages[1].text;
  assert.ok(saved.startsWith('结论先说') && saved.endsWith('继续59。') && !saved.includes('我先查一下'));
});

test('200 条消息的对话：远处的回答先占位，省略的条数写在开头；保存只上传当前对话', async t => {
  const page = await assistantPage(t, (_body, res) => say(res, '新的回答。'));
  if (!page) return;
  const { browser, post, get, send, open, requests } = page;
  const project = await get('/api/project');
  const messages = Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: '第' + i + '条 ' + '内容。'.repeat(20) }));
  await post('/api/ai/chats', { projectId: project.id, activeId: 'long', threads: [
    { id: 'long', title: '长', updatedAt: 9, omittedMessages: 7, messages }, { id: 'other', title: '旧', updatedAt: 1, messages: messages.slice(0, 4) }] });
  await browser.send('Page.reload');
  await open();
  await browser.waitFor("document.querySelectorAll('#aiMessages > .ai-msg').length === 200");
  assert.ok(await browser.evaluate("document.querySelectorAll('.ai-msg.lazy').length") >= 70, '翻到附近才画，见 ai-thread.test.js');
  assert.match(await browser.evaluate("document.querySelector('#aiMessages > .ai-omitted').textContent"), /7/);

  await browser.evaluate(`(() => { window.saves = []; const original = fetch; window.fetch = (url, options) => { if (url === '/api/ai/chats' && options?.method === 'POST') saves.push(JSON.parse(options.body)); return original(url, options); }; })()`);
  await send('再问一句');
  await browser.waitFor("aiStopChat.hidden && aiMessages.lastElementChild.textContent.includes('新的回答。')");
  await browser.waitFor('saves.length >= 2');
  // 32k 窗口带 20 条历史，模型要知道前面还有多少条。
  assert.match(requests.at(-1).messages[0].content, /更早的 180 条对话因窗口不足没有附上/);
  const saves = await browser.evaluate('saves.map(body => [body.partial, body.order, body.threads.map(thread => thread.id)])');
  for (const [partial, order, ids] of saves) assert.deepEqual([partial, [...order].sort(), ids], [true, ['long', 'other'], ['long']]);
  const stored = await get('/api/ai/chats');
  assert.equal(stored.threads.find(thread => thread.id === 'other').messages.length, 4);
  const long = stored.threads.find(thread => thread.id === 'long');
  assert.deepEqual([long.messages.length, long.messages.at(-1).text, long.omittedMessages], [200, '新的回答。', 9]);
});

test('另一个窗口同时续写和新建对话：保存时合并并提示，删除只作用于本窗口删掉的对话', async t => {
  const page = await assistantPage(t, (_body, res) => say(res, 'A 答'));
  if (!page) return;
  const { browser, post, get, send, open } = page;
  const project = await get('/api/project');
  const messages = (...texts) => texts.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text }));
  await post('/api/ai/chats', { projectId: project.id, activeId: 't1', threads: [
    { id: 't1', title: '一', updatedAt: 9, messages: messages('q1', 'a1') }, { id: 't3', title: '三', updatedAt: 1, messages: messages('q3', 'a3') }] });
  await browser.send('Page.reload');
  await open();
  const [t1] = (await get('/api/ai/chats')).threads;
  const other = await post('/api/ai/chats', { projectId: project.id, partial: true, activeId: 't2', order: ['t2', 't1', 't3'], threads: [
    { id: 't2', title: '二', updatedAt: 20, messages: messages('q2', 'a2') }, { ...t1, messages: [...t1.messages, ...messages('B 问', 'B 答')] }] });
  assert.deepEqual(other.merged, []);
  await send('A 问');
  await browser.waitFor("aiStopChat.hidden && aiMessages.textContent.includes('A 答') && aiMessages.textContent.includes('B 答')");
  const stored = async () => (await get('/api/ai/chats')).threads;
  const texts = thread => thread.messages.map(message => message.text);
  const saved = await stored();
  assert.deepEqual(saved.map(thread => thread.id).sort(), ['t1', 't2', 't3']);
  assert.deepEqual(texts(saved.find(thread => thread.id === 't1')), ['q1', 'a1', 'B 问', 'B 答', 'A 问', 'A 答']);
  // 换上合并结果后继续提问，不会重复或再次合并。
  await send('A 再问');
  await browser.waitFor("aiStopChat.hidden && aiMessages.querySelectorAll('.ai-msg.assistant').length === 4");
  await browser.waitFor("fetch('/api/ai/chats').then(r => r.json()).then(r => r.threads.find(thread => thread.id === 't1').messages.length === 8)");
  await browser.evaluate(removeThread('t1'));
  await browser.waitFor("fetch('/api/ai/chats').then(r => r.json()).then(r => !r.threads.some(thread => thread.id === 't1'))");
  assert.deepEqual((await stored()).map(thread => thread.id).sort(), ['t2', 't3'], '没有载入的 t2 仍然保留');
});

test('首次配置：结果紧挨按钮可见，保存后回到对话并保留写好的问题', async t => {
  try { resolveChromePath(); } catch (error) { return t.skip(error.message); }
  const llm = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.method === 'GET' ? { data: [{ id: 'local-27b' }] } : { model: 'local-27b', choices: [{ message: { content: 'ok' } }] })); }); });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { llm.closeAllConnections(); llm.close(resolve); }));
  const srv = await launchServer();
  t.after(srv.close);
  const browser = await launchCdp({ url: srv.baseUrl, width: 1400, height: 720 });
  t.after(() => browser.close());
  await browser.waitFor('Boolean(window.__cg?.view)');
  await browser.evaluate('aiBtn.click()');
  // 还没有连接模型时，空白的对话里就是这张表单，不用先去设置页。
  await browser.waitFor("aiSettingsSheet.hidden && Boolean(document.querySelector('#aiMessages .ai-form')?.offsetWidth)");
  await browser.evaluate(`aiPromptInput.value = '先写好的问题'; aiPromptInput.dispatchEvent(new Event('input')); aiSendChat.click()`);
  const visible = id => browser.evaluate(`(() => { const r = ${id}.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return Boolean(${id}.textContent) && ${id}.contains(hit); })()`);
  assert.equal(await visible('aiApiStatus'), true, '缺少配置的提示要看得见');
  // 设置页用的是同一份：打开时搬过去，写到一半的内容不丢。
  await browser.evaluate("aiBaseUrl.value = 'http://127.0.0.1:2/v1'; aiSettings.click()");
  assert.deepEqual(await browser.evaluate("[aiPaneApi.contains(aiBaseUrl), aiBaseUrl.value, document.querySelectorAll('.ai-form').length]"), [true, 'http://127.0.0.1:2/v1', 1]);
  await browser.evaluate('aiSettingsBack.click()');
  assert.deepEqual(await browser.evaluate('[aiMessages.contains(aiBaseUrl), aiBaseUrl.value]'), [true, 'http://127.0.0.1:2/v1']);
  await browser.evaluate("aiBaseUrl.value = 'http://127.0.0.1:1/v1'; aiModel.value = 'x'; aiTestConn.click()");
  await browser.waitFor("!aiTestConn.disabled && aiApiStatus.classList.contains('err')");
  assert.match(await browser.evaluate('aiApiStatus.textContent'), /启动本地模型服务/);
  assert.equal(await visible('aiApiStatus'), true);
  // 连不上也先存下来，并且说清楚两件事。
  await browser.evaluate("aiModel.value = 'x'; aiSaveApi.click()");
  await browser.waitFor("!aiSaveApi.disabled && aiApiStatus.classList.contains('err')");
  assert.match(await browser.evaluate('aiApiStatus.textContent'), /^已保存。.*启动本地模型服务/s);
  assert.equal((await (await fetch(srv.baseUrl + '/api/ai/config')).json()).config.model, 'x');
  assert.equal(await browser.evaluate('aiMessages.contains(aiBaseUrl)'), true, '没有测通时表单还在，结果看得见');
  await browser.evaluate(`aiBaseUrl.value = 'http://127.0.0.1:${llm.address().port}/v1'; aiModel.value = 'local-27b'; aiTestConn.click()`);
  await browser.waitFor("!aiTestConn.disabled && !aiApiStatus.classList.contains('err')");
  await browser.evaluate('aiSaveApi.click()');
  await browser.waitFor("!document.querySelector('#aiMessages .ai-form') && document.activeElement === aiPromptInput");
  assert.equal(await browser.evaluate('aiPromptInput.value'), '先写好的问题');
});

test('只读模式拦下的修改可一键授权重做，断线时已收到的内容仍按正文显示', async t => {
  let drop = false;
  let target = '';
  const page = await assistantPage(t, (body, res) => {
    if (drop) { stream(res).text('已经写了一半的回答。'); return new Promise(resolve => setTimeout(() => { res.destroy(); resolve(); }, 60)); }
    if (body.messages.at(-1).role === 'tool') return say(res, '处理完毕。');
    return say(res, '', { tool_calls: [{ id: 'c', type: 'function', function: { name: 'add_to_canvas', arguments: JSON.stringify({ functions: [target], includeTasks: false, includeAllBranches: true }) } }] });
  });
  if (!page) return;
  const { browser, send, idle } = page;
  target = await browser.evaluate("fetch('/api/search?q=can').then(r => r.json()).then(r => r.find(f => !f.id.startsWith('header::') && !__cg.view.nodes.some(n => n.id === f.id))?.id)");
  assert.ok(target);
  await send('请把 ' + target + ' 加入画布');
  await idle(1);
  const nodes = await browser.evaluate('__cg.view.nodes.length');
  // 没有执行的修改在一个框里等确认，不用点开过程；点开后那一步标着没有执行。
  assert.match(await browser.evaluate("document.querySelector('.box[data-wait]').textContent"), /等你确认：把 1 项加到画布.*没有执行/);
  const blocked = "(box => { box.querySelector('.logh[aria-expanded=false]')?.click(); return box.querySelectorAll('.ai-step.blocked').length; })(document.querySelector('.ai-msg.assistant:last-child'))";
  assert.equal(await browser.evaluate(blocked), 1);
  await browser.evaluate("document.querySelector('[data-ai-redo]').click()");
  await idle(2);
  assert.equal(await browser.evaluate("aiAccessMode.getAttribute('aria-pressed')"), 'false', '只允许这一次，输入栏的权限不变');
  assert.equal(await browser.evaluate(blocked), 0);
  assert.equal(await browser.evaluate("document.querySelectorAll('[data-ai-redo]').length"), 0);
  await browser.waitFor(`__cg.view.nodes.some(n => n.id === ${JSON.stringify(target)}) && __cg.view.nodes.length > ${nodes}`);

  drop = true;
  await send('继续');
  await browser.waitFor("document.querySelector('.ai-msg.error.partial .ai-recovery')");
  assert.equal(await browser.evaluate("document.querySelector('.ai-msg.error.partial .ai-msg-text').textContent"), '已经写了一半的回答。');
  assert.match(await browser.evaluate("document.querySelector('.ai-msg.error.partial .box.bad').textContent"), /回答到一半断了/);
});
