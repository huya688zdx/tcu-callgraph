import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { chipLabels, describeChip, distinguishingPart, fitChips } from '../web/lib/ai-chips.js';
import { describeUsage, USAGE_PARTS } from '../web/lib/ai-context-usage.js';
import { ICON_NAMES, iconMarkup } from '../web/lib/ai-icons.js';

const read = path => fs.readFileSync(new URL('../web/' + path, import.meta.url), 'utf8');

test('助手界面不用表情符号充当图标，每个图标都有图形', () => {
  // 允许文字里的箭头和对勾；其余图形符号在不同系统上样子不同。
  const symbols = /[\u2300-\u23ff\u25a0-\u26ff\u2702-\u2712\u2716-\u27bf\u2b00-\u2bff\ufe0f\u{1f000}-\u{1faff}]/u;
  for (const line of read('i18n.js').split('\n')) if (/^ {2}\["ai\.(?!rule\.)/.test(line)) assert.doesNotMatch(line, symbols, line.slice(0, 80));
  assert.doesNotMatch(read('lib/ai-settings.js').replace(/^\s*\/\/.*$/gm, ''), symbols);
  const html = read('index.html');
  const drawer = html.slice(html.indexOf('id="aiDrawer"'), html.indexOf('<aside id="right">'));
  assert.doesNotMatch(drawer, symbols);
  const used = [...drawer.matchAll(/data-ai-icon="(\w+)"/g)].map(match => match[1]);
  assert.ok(used.length > 10);
  for (const name of used) assert.ok(ICON_NAMES.includes(name), name);
  for (const name of ICON_NAMES) assert.match(iconMarkup(name), /viewBox="0 0 16 16".*aria-hidden="true".*<path d="M[^"]+"/);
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
    await browser.waitFor("aiModel.value === 'mock' && aiChatSelect.options.length > 0");
    await browser.evaluate(`document.querySelector('[data-ai-tab="chat"]').click()`);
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
    window.chips = () => [...document.querySelectorAll('.ai-pinned-chip')].filter(chip => !chip.hidden).map(chip => chip.querySelector('.ai-chip-name').textContent);`);
  const real = await browser.evaluate('__cg.view.nodes.filter(n => n.kind !== "var").slice(0, 2).map(n => ({ id: n.id, name: n.name, file: n.file }))');
  await browser.evaluate(`pick(fn(${JSON.stringify(real[0].id)}))`);
  assert.deepEqual(await browser.evaluate('[aiCandidatePill.hidden, aiPinnedList.hidden, getComputedStyle(aiCandidatePill).borderStyle]'), [false, true, 'dashed']);
  await browser.evaluate('aiPinSelection.click()');
  assert.deepEqual(await browser.evaluate('[aiCandidatePill.hidden, chips().length]'), [true, 1], '加入后不再重复显示候选');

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
  assert.equal(await browser.evaluate("document.activeElement.closest('.ai-pinned-chip')?.querySelector('.ai-chip-name').textContent"), 'Gamma');
  assert.equal(await browser.evaluate("[...document.querySelectorAll('.ai-chip-main')].filter(b => b.tabIndex === 0 && b.closest('.ai-pinned-chip')).length"), 1);

  await send('看看这些');
  await idle(1);
  assert.match(requests.at(-1).messages.at(-1).content, /a\/x\.c::Alpha/);
  assert.deepEqual(await browser.evaluate('chips()'), ['Alpha'], '固定的留下，其余发送后移除');
  assert.deepEqual(await browser.evaluate("[...document.querySelectorAll('.ai-msg.user .ai-msg-att-file')].map(b => b.textContent)"), [real[0].name, 'Alpha', 'Gamma']);
  const saved = (await get('/api/ai/chats')).threads[0].messages[0].sentContext;
  assert.deepEqual(saved.map(chip => chip.id), [real[0].id, 'a/x.c::Alpha', 'c/x.c::Gamma']);
});

test('芯片过多时收成两行加「+n」，展开、收起和变窄后仍可操作', async t => {
  const page = await assistantPage(t, (_body, res) => say(res, '好的。'));
  if (!page) return;
  const { browser } = page;
  await browser.evaluate(`(() => {
    for (let i = 0; i < 14; i++) {
      const id = 'vehicle/Z' + (140 + i) + '/calib/cal_shift_point.c::Cal_GetShiftPointInterpolated';
      document.dispatchEvent(new CustomEvent('cg:selection-changed', { detail: { kind: 'node', id, name: 'Cal_GetShiftPointInterpolated', file: id.split('::')[0] } }));
      aiPinSelection.click();
    }
  })()`);
  const layout = () => browser.evaluate(`(() => {
    const chips = [...document.querySelectorAll('.ai-pinned-chip')], shown = chips.filter(c => !c.hidden), drawer = aiDrawer.getBoundingClientRect();
    return { total: chips.length, shown: shown.length, more: aiContextToggle.hidden ? '' : aiContextCount.textContent, expanded: aiContextToggle.getAttribute('aria-expanded'),
      rows: new Set(shown.map(c => c.offsetTop)).size, tags: shown.map(c => c.querySelector('.ai-chip-tag')?.textContent), height: aiChipRow.offsetHeight,
      inside: [...shown, aiContextToggle].every(c => !c.offsetWidth || (c.getBoundingClientRect().right <= drawer.right && c.getBoundingClientRect().left >= drawer.left)) };
  })()`);
  for (const width of [420, 340, 560]) {
    await browser.evaluate(`document.getElementById('app').style.setProperty('--ai-dock-width', '${width}px')`);
    await browser.waitFor(`Math.abs(aiDrawer.offsetWidth - ${width}) < 60`);
    await browser.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const state = await layout();
    assert.equal(state.total, 14);
    assert.ok(state.rows <= 2 && state.shown >= 1, JSON.stringify(state));
    assert.equal(state.more, '+' + (14 - state.shown));
    assert.equal(state.inside, true, JSON.stringify(state));
    assert.equal(state.tags[0], 'Z140');
  }
  await browser.evaluate('aiContextToggle.click()');
  const open = await layout();
  assert.deepEqual([open.shown, open.expanded], [14, 'true']);
  assert.ok(open.height <= 230, '展开后在区域内滚动');
  await browser.evaluate('aiContextToggle.click()');
  assert.ok((await layout()).shown < 14);
  await browser.evaluate('aiContextToggle.click(); aiClearContext.click()');
  assert.equal((await layout()).total, 0);
});

test('上下文占用：键盘可展开明细，附加代码后上升，接近上限时给出下一步', async t => {
  const page = await assistantPage(t, (_body, res) => say(res, '好的。'));
  if (!page) return;
  const { browser, post, open } = page;
  const percent = () => browser.evaluate('parseInt(aiContextText.textContent)');
  const settle = () => browser.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const idle = await percent();
  assert.ok(idle > 5 && idle < 40, `固定占用 ${idle}%`);
  await browser.evaluate(`(() => {
    const files = new DataTransfer();
    files.items.add(new File([Array.from({ length: 400 }, (_, i) => 'int value_' + i + ' = ' + i + ';').join('\\n')], 'table.c'));
    aiTextFileInput.files = files.files;
    aiTextFileInput.dispatchEvent(new Event('change'));
  })()`);
  await browser.waitFor("document.querySelector('.ai-att-range input')");
  await settle();
  const attached = await percent();
  assert.ok(attached > idle, `${idle} -> ${attached}`);
  await browser.evaluate('aiPromptInput.focus(); aiContextBadge.focus()');
  await browser.pressKey({ key: 'Enter', code: 'Enter', vk: 13, text: '\r' });
  await browser.waitFor('!aiContextPopover.hidden');
  assert.equal(await browser.evaluate("aiContextBadge.getAttribute('aria-expanded')"), 'true');
  assert.match(await browser.evaluate('aiContextPopover.textContent'), /系统提示与工具.*附加代码.*预留给回答.*剩余/s);
  await browser.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  assert.equal(await browser.evaluate("aiContextPopover.hidden && aiDrawer.classList.contains('show')"), true, 'Esc 先关明细，不关面板');

  const project = await (await fetch(await browser.evaluate("location.origin + '/api/project'"))).json();
  await post('/api/ai/chats', { projectId: project.id, activeId: 'full', threads: [{ id: 'full', title: '满', messages: Array.from({ length: 18 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: '温度标定说明'.repeat(280) })) }] });
  await browser.send('Page.reload');
  await open();
  await browser.waitFor("aiContextBadge.classList.contains('danger') || aiContextBadge.classList.contains('warn')");
  assert.equal(await browser.evaluate("aiCompactChat.classList.contains('suggest')"), true);
  await browser.evaluate('aiContextBadge.click()');
  assert.match(await browser.evaluate("aiContextPopover.querySelector('.ai-ctx-next').textContent"), /压缩/);
  assert.equal(await browser.evaluate("aiContextPopover.querySelector('.ai-ctx-next button').textContent"), '立即压缩');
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
  assert.equal(await browser.evaluate("document.querySelector('.ai-step-note').textContent"), '我先查一下。');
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

test('200 条消息的对话只渲染最近一段，向上翻时补齐且不跳动；保存只上传当前对话', async t => {
  const page = await assistantPage(t, (_body, res) => say(res, '新的回答。'));
  if (!page) return;
  const { browser, post, get, send, open, requests } = page;
  const project = await get('/api/project');
  const messages = Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: '第' + i + '条 ' + '内容。'.repeat(20) }));
  await post('/api/ai/chats', { projectId: project.id, activeId: 'long', threads: [
    { id: 'long', title: '长', updatedAt: 9, omittedMessages: 7, messages }, { id: 'other', title: '旧', updatedAt: 1, messages: messages.slice(0, 4) }] });
  await browser.send('Page.reload');
  await open();
  const shown = () => browser.evaluate("document.querySelectorAll('#aiMessages > .ai-msg').length");
  assert.equal(await shown(), 30);
  assert.match(await browser.evaluate("document.querySelector('.ai-earlier').textContent"), /170/);
  const moved = await browser.evaluate(`(() => {
    const anchor = aiMessages.querySelector('.ai-msg');
    aiMessages.scrollTop = 200;
    const before = anchor.getBoundingClientRect().top;
    document.querySelector('.ai-earlier button').click();
    return Math.abs(anchor.getBoundingClientRect().top - before);
  })()`);
  assert.ok(moved < 2, `${moved}px`);
  assert.equal(await shown(), 70);
  for (let i = 0; i < 4; i++) await browser.evaluate("document.querySelector('.ai-earlier button')?.click()");
  assert.equal(await shown(), 200);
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
  await browser.evaluate('aiDeleteChat.click()');
  await browser.waitFor("document.querySelector('.confirm-modal [data-ok]')");
  await browser.evaluate("document.querySelector('.confirm-modal [data-ok]').click()");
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
  await browser.waitFor('!aiPaneApi.hidden && !aiSetupIntro.hidden');
  await browser.evaluate(`document.querySelector('[data-ai-tab="chat"]').click(); aiPromptInput.value = '先写好的问题'; aiPromptInput.dispatchEvent(new Event('input')); aiSendChat.click()`);
  const visible = id => browser.evaluate(`(() => { const r = ${id}.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return Boolean(${id}.textContent) && ${id}.contains(hit); })()`);
  assert.equal(await browser.evaluate('aiPaneApi.hidden'), false);
  assert.equal(await visible('aiApiStatus'), true, '缺少配置的提示要看得见');
  await browser.evaluate("aiBaseUrl.value = 'http://127.0.0.1:1/v1'; aiModel.value = 'x'; aiTestConn.click()");
  await browser.waitFor("!aiTestConn.disabled && aiApiStatus.classList.contains('err')");
  assert.match(await browser.evaluate('aiApiStatus.textContent'), /启动本地模型服务/);
  assert.equal(await visible('aiApiStatus'), true);
  await browser.evaluate(`aiBaseUrl.value = 'http://127.0.0.1:${llm.address().port}/v1'; aiModel.value = 'local-27b'; aiTestConn.click()`);
  await browser.waitFor("!aiTestConn.disabled && !aiApiStatus.classList.contains('err')");
  await browser.evaluate('aiSaveApi.click()');
  await browser.waitFor('!aiPaneChat.hidden');
  assert.deepEqual(await browser.evaluate('[aiPromptInput.value, document.activeElement.id, aiSetupBanner.hidden]'), ['先写好的问题', 'aiPromptInput', true]);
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
  assert.equal(await browser.evaluate("document.querySelectorAll('.ai-step.blocked').length"), 1);
  await browser.evaluate("document.querySelector('[data-ai-redo]').click()");
  await browser.evaluate("document.querySelector('.confirm-modal [data-ok]').click()");
  await idle(2);
  assert.equal(await browser.evaluate("aiAccessMode.getAttribute('aria-pressed')"), 'false');
  assert.equal(await browser.evaluate("document.querySelectorAll('.ai-msg.assistant:last-child .ai-step.blocked').length"), 0);
  assert.equal(await browser.evaluate("document.querySelectorAll('[data-ai-redo]').length"), 0);
  await browser.waitFor(`__cg.view.nodes.some(n => n.id === ${JSON.stringify(target)}) && __cg.view.nodes.length > ${nodes}`);

  drop = true;
  await send('继续');
  await browser.waitFor("document.querySelector('.ai-msg.error.partial .ai-recovery')");
  const colors = await browser.evaluate("(() => { const p = [...document.querySelectorAll('.ai-msg.error.partial .ai-msg-text > p')]; return p.map(x => [x.textContent, getComputedStyle(x).color]); })()");
  assert.equal(colors.length, 2);
  assert.equal(colors[0][0], '已经写了一半的回答。');
  assert.notEqual(colors[0][1], colors[1][1]);
});
