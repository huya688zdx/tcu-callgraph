import test from 'node:test';
import assert from 'node:assert/strict';
import { openThread } from './fixtures/ai-actions.js';
import { eventPage } from './fixtures/ai-page.js';
import { shiftId } from './fixtures/ai-tool-bench.js';
import { findIn, plainText, threadFacts, titleOf } from '../web/lib/ai-history.js';

const X = shiftId('x223'), BAD = '<img src=x onerror=alert(1)>', DAY = 864e5;
const said = (text, more = {}) => ({ role: 'assistant', text, completed: true, ...more });

test('搜索：去掉标记和目录再找，命中写明第几问；完整编号和查过的函数也找得到', () => {
  assert.equal(plainText('**结论**：见 `vehicle/x223/app/shift.c::Shift_Calc` 和 vehicle/x223/app/shift.c:9\n\n|a|b|\n|---|--:|\n```c\nint a;\n```'), '结论：见 Shift_Calc 和 shift.c:9 a b');
  const messages = [{ role: 'user', text: '降档怎么算' }, said('按油温修正。'), { role: 'user', text: '/flow g_Slip' }, said('由十毫秒任务写入，**每次**都限幅。', { tools: [{ name: 'read_function', ids: [X] }] })];
  assert.deepEqual(findIn(messages, '油温', '油温'), { n: 0 });
  assert.deepEqual(findIn(messages, '标题', '油温'), { n: 1, text: '按油温修正。' });
  assert.deepEqual(findIn(messages, '标题', 'g_slip'), { n: 2, text: 'g_Slip' });
  assert.deepEqual(findIn(messages, '标题', 'vehicle/x223'), { n: 2, text: '由十毫秒任务写入，每次都限幅。' });
  assert.equal(findIn(messages, '标题', '没有的词'), null);
  // 名字是第一问的第一句；命令写成人话，只说「这个」的写明是谁。
  assert.deepEqual([{ text: '请帮我看看 `g_Slip` 是谁写的？要列出行号' }, { text: '/flow g_Slip' }, { text: '/git' }, { text: '这个函数是干什么的？', selectionSummary: `节点 ${X}` }, { text: '扭矩限制在哪', selectionSummary: `节点 ${X}` },
    { text: '长说明', show: '谁调用了它：x223 Shift_Calc()' }, { text: '字'.repeat(90) }].map(titleOf),
    ['看看 g_Slip 是谁写的', '变量谁写谁读：g_Slip', '分析 Git 改动', 'Shift_Calc：这个函数是干什么的', '扭矩限制在哪', '谁调用了它：x223 Shift_Calc()', '字'.repeat(59) + '…']);
  assert.deepEqual(threadFacts({ bookmarkName: '基线', messages: [{ role: 'user', text: '问', sentContext: [{ kind: 'node', id: X }, { kind: 'file', id: 'vehicle/x999/a.c' }] }, said('答', { changeset: { id: 'c' }, questionOptions: [{ label: 'a' }] })] }, { tagOf: () => 'x223' }),
    { asked: 1, book: '基线', tags: ['x223'], edit: true, bad: false, ask: true });
});

test('对话列表：按内容搜到那一问并标出每一处；改名、删除后恢复；状态和车型写在每一条里', async t => {
  const now = Date.now(), long = '说明一段。'.repeat(60);
  const page = await eventPage(t, { threads: [
    { id: 'now', title: '刚才的', customTitle: true, updatedAt: now, messages: [{ role: 'user', text: '第一问' }, said('短答')] },
    { id: 'deep', title: '深处', customTitle: true, updatedAt: now - DAY, bookmarkName: '书签甲', messages: [{ role: 'user', text: '甲' }, said(`开头。\n\n${long}\n\n冷机油压偏低。`), { role: 'user', text: '乙' }, said(`又一条。\n\n${long}\n\n再说一次冷机油压。`, { changeset: { id: 'gone-change-1', ops: [] } }), { role: 'user', text: '丙' }, said('完。')] },
    { id: 'bad', title: BAD, customTitle: true, updatedAt: now - 3 * DAY, messages: [{ role: 'user', text: '会失败' }, { role: 'assistant', text: '模型接口报错（500）', error: true }] },
  ] });
  if (!page) return;
  const { browser, ev, srv } = page;
  const press = (key, vk) => browser.pressKey({ key, code: key, vk });
  await browser.waitFor("aiThreads.textContent === '刚才的'");
  await ev('aiThreads.click()');
  assert.deepEqual(await ev("[...document.querySelectorAll('.gh')].map(el => el.textContent)"), ['今天', '昨天', '更早']);
  assert.deepEqual(await ev("[...document.querySelectorAll('.op')].map(el => el.querySelector('.t2').textContent)"), ['1 问', '改过画布书签甲3 问', '没有答完1 问']);
  assert.deepEqual(await ev("[document.querySelectorAll('.sheet img').length, document.activeElement.id]"), [0, 'aiThreadSearch']);
  const onTop = sel => ev(`(r => document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).closest(${JSON.stringify(sel)}) !== null)(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect())`);
  assert.equal(await onTop('#aiThreadSheet .sh .ib'), true, '返回按钮没有被顶栏盖住');
  await ev("document.querySelector('[data-filter=open]').click()");
  assert.deepEqual(await ev("[...document.querySelectorAll('.op')].map(el => el.dataset.thread)"), ['bad']);
  await ev("document.querySelector('[data-filter=all]').click()");

  // 按内容搜：到那一问、展开、标出两处、滚到第一处。
  await ev("aiThreadSearch.focus(); aiThreadSearch.value = '冷机油压'; aiThreadSearch.dispatchEvent(new Event('input'))");
  assert.deepEqual(await ev("[...document.querySelectorAll('.op')].map(el => [el.dataset.thread, el.querySelector('.t3 mark').textContent])"), [['deep', '冷机油压']]);
  await press('Enter', 13);
  await browser.waitFor("document.querySelector('.finding .num')?.textContent === '1/2'");
  assert.deepEqual(await ev("[aiThreads.dataset.thread, Boolean(document.querySelector('.sheet:not([hidden])')), document.querySelector('.ai-msg.assistant[data-turn=\"1\"]').classList.contains('brief')]"), ['deep', false, false]);
  const seen = () => ev("(r => { const v = aiMessages.getBoundingClientRect(), b = r.getBoundingClientRect(); return b.top >= v.top && b.bottom <= v.bottom; })([...CSS.highlights.get('ai-hit')][0])");
  assert.equal(await seen(), true);
  await ev("document.querySelectorAll('.finding .ib')[1].click()");
  assert.deepEqual([await ev("document.querySelector('.finding .num').textContent"), await seen()], ['2/2', true]);
  await ev('aiMessages.focus()');
  await press('Escape', 27);
  assert.deepEqual(await ev("[Boolean(document.querySelector('.finding')), CSS.highlights.has('ai-find'), aiDrawer.classList.contains('show')]"), [false, false, true]);

  // 顶栏写明改过几次；点开到那条回执。
  assert.equal(await ev('aiChanges.textContent'), '画布已改 1 次');
  await ev('aiChanges.click()');
  await ev("document.querySelector('.pop .mrow .tx').click()");
  assert.equal(await ev("document.querySelector('.ai-change').classList.contains('flash') || document.querySelector('.flash') !== null"), true);

  // F2 改名，输入法选字的回车不算；在列表里也能改。
  await ev('aiThreads.focus()');
  await press('F2', 113);
  await ev("aiRenameInput.value = '新名字'; aiRenameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))");
  assert.equal(await ev('aiRenameInput.hidden'), false);
  await press('Enter', 13);
  assert.deepEqual(await ev('[aiThreads.textContent, aiRenameInput.hidden, document.activeElement.id]'), ['新名字', true, 'aiThreads']);
  await ev("aiThreads.click(); aiThreadSearch.value = ''; aiThreadSearch.dispatchEvent(new Event('input')); document.querySelector('.op[data-thread=now]').parentElement.querySelectorAll('.acts .ib')[0].click()");
  await ev("document.querySelector('.tr > input').value = '列表里改的'");
  await press('Enter', 13);
  assert.equal(await ev("document.activeElement.dataset.thread + document.activeElement.querySelector('.t1 .el').textContent"), 'now列表里改的');

  // 删除后 10 秒内可以恢复，恢复的是完整内容；正在看的被删就换到最近的一个。
  await ev("document.querySelector('.op[data-thread=deep]').parentElement.querySelectorAll('.acts .ib')[1].click()");
  assert.deepEqual(await ev("[aiThreads.dataset.thread, document.querySelectorAll('.op').length, document.querySelector('.undobar').textContent]"), ['now', 2, '已删除「新名字」恢复']);
  await browser.waitFor("fetch('/api/ai/chats').then(r => r.json()).then(r => r.threads.length === 2)");
  await ev("document.querySelector('.undobar .b').click()");
  await browser.waitFor("fetch('/api/ai/chats').then(r => r.json()).then(r => r.threads.length === 3)");
  const { threads } = await (await fetch(srv.baseUrl + '/api/ai/chats')).json();
  assert.deepEqual([threads.find(thread => thread.id === 'deep').title, threads.find(thread => thread.id === 'deep').messages.length, threads.find(thread => thread.id === 'now').title], ['新名字', 6, '列表里改的']);
  await press('Escape', 27);
  assert.deepEqual(await ev("[Boolean(document.querySelector('.sheet:not([hidden])')), document.activeElement.id]"), [false, 'aiThreads']);
  await ev(openThread('bad'));
  assert.deepEqual(await ev("[aiThreads.textContent, document.querySelectorAll('.head img').length]"), [BAD, 0]);
});

test('键盘：Ctrl+I 开关助手，Alt+K 列表，Alt+N 新对话；设置盖在对话上，Esc 回来，输入的字还在', async t => {
  const page = await eventPage(t);
  if (!page) return;
  const { browser, ev } = page;
  const press = (key, code, vk, modifiers = 0) => browser.pressKey({ key, code, vk, modifiers });
  await ev("aiPromptInput.focus(); aiPromptInput.value = '草稿'; aiPromptInput.dispatchEvent(new Event('input')); aiSettings.click()");
  assert.deepEqual(await ev("[aiSettingsSheet.hidden, aiPaneApi.hidden, document.activeElement.dataset.aiTab]"), [false, false, 'model']);
  assert.equal(await ev("(r => document.elementFromPoint(r.x + 12, r.y + 12).closest('#aiSettingsBack') !== null)(aiSettingsBack.getBoundingClientRect())"), true, '返回按钮没有被顶栏盖住');
  await press('ArrowRight', 'ArrowRight', 39);
  assert.deepEqual(await ev("[aiPaneApi.hidden, aiPaneMcp.hidden, document.querySelector('[data-ai-tab=mcp]').getAttribute('aria-selected')]"), [true, false, 'true']);
  await press('Escape', 'Escape', 27);
  assert.deepEqual(await ev('[aiSettingsSheet.hidden, document.activeElement.id, aiPromptInput.value]'), [true, 'aiSettings', '草稿']);
  await press('k', 'KeyK', 75, 1);
  assert.equal(await ev("Boolean(document.getElementById('aiThreadSheet'))"), true);
  await press('k', 'KeyK', 75, 1);
  assert.equal(await ev("Boolean(document.getElementById('aiThreadSheet'))"), false);
  await press('i', 'KeyI', 73, 2);
  assert.equal(await ev("aiDrawer.classList.contains('show')"), false);
  await press('i', 'KeyI', 73, 2);
  assert.deepEqual(await ev("[aiDrawer.classList.contains('show'), document.activeElement.id]"), [true, 'aiPromptInput']);
});

test('正在回答的对话删除前先问；名字问到以后列表留在原处，不打断改名', async t => {
  const page = await eventPage(t, { threads: [{ id: 'one', title: '甲', customTitle: true, updatedAt: 2, messages: [{ role: 'user', text: '问' }, said('答')] }, { id: 'two', title: '乙', customTitle: true, updatedAt: 1, messages: [{ role: 'user', text: '这个函数做什么', selectionSummary: `节点 ${X}` }, said('答')] }] });
  if (!page) return;
  const { browser, ev, ask, push } = page;
  await ask('查一下');
  await push({ type: 'text_delta', delta: '写到一半' });
  await ev("aiThreads.click(); document.querySelector('.op[data-thread=one]').parentElement.querySelectorAll('.acts .ib')[1].click()");
  assert.deepEqual(await ev("[document.querySelector('.ask1 .grow').textContent, document.querySelectorAll('.op').length, aiStopChat.hidden]"), ['正在回答。删除会先停下它。', 1, false]);
  await ev("document.querySelectorAll('.ask1 .b')[1].click()");
  assert.deepEqual(await ev("[document.activeElement.dataset.thread, aiStopChat.hidden]"), ['one', false], '不删就继续回答');
  await ev("document.querySelector('.op[data-thread=one]').parentElement.querySelectorAll('.acts .ib')[1].click(); document.querySelector('.ask1 .b').click()");
  await browser.waitFor('aiStopChat.hidden');
  assert.deepEqual(await ev("[aiThreads.dataset.thread, document.querySelectorAll('.op').length]"), ['two', 1]);
  await browser.waitFor("document.querySelector('.op .tag')?.textContent === 'x223'");
  await ev("document.querySelector('.op').parentElement.querySelectorAll('.acts .ib')[0].click(); document.querySelector('.tr > input').value = '改到一半'; aiRenameInput.dispatchEvent(new Event('blur')); document.dispatchEvent(new Event('cg:canvas-selection'))");
  assert.equal(await ev("document.querySelector('.tr > input').value"), '改到一半');
});
