import test from 'node:test';
import assert from 'node:assert/strict';
import { openThread } from './fixtures/ai-actions.js';
import { eventPage } from './fixtures/ai-page.js';
import { shiftId } from './fixtures/ai-tool-bench.js';

const X = shiftId('x223');
const said = text => ({ role: 'assistant', text, completed: true, mode: 'read' });
const threads = [
  { id: 'one', title: '甲', customTitle: true, updatedAt: 3, messages: [{ role: 'user', text: '甲的旧问题' }, said('甲的旧回答。')] },
  { id: 'two', title: '乙', customTitle: true, updatedAt: 2, messages: [{ role: 'user', text: '乙的旧问题' }, said('乙的旧回答。')] },
  { id: 'three', title: '丙', customTitle: true, updatedAt: 1, messages: [{ role: 'user', text: '丙的旧问题' }, said('丙的旧回答。')] },
];
const read = (type, callId, more = {}) => ({ type, callId, name: 'read_function', op: 'read_function', group: callId, access: 'read', ids: [X], ...(type === 'tool_end' && { ok: true, outcome: 'ok', summary: '读到', file: X.split('::')[0], range: [1, 9], ms: 5 }), ...more });
const notice = "aiNotice.hidden ? '' : aiNotice.textContent";
const saved = async page => (await (await fetch(page.srv.baseUrl + '/api/ai/chats')).json()).threads;

test('打开别的对话不停下回答：接着写、回来是同一个元素，答完通知并存在原来的对话里', async t => {
  const page = await eventPage(t, { threads });
  if (!page) return;
  const { browser, ev, ask, push, settled } = page;
  await ev('aiAccessMode.click()');
  await ask('甲的新问题');
  await push(read('tool_start', 'a'));
  assert.equal(await ev('aiRunState.hidden'), true, '看得见执行记录时顶栏不重复写');
  await ev("document.querySelector('.ai-msg.assistant:last-child').id = 'mine'");

  await ev(openThread('two'));
  await browser.waitFor('!aiRunState.hidden');
  assert.deepEqual(await ev("[aiThreads.textContent, aiRunState.children[1].textContent, aiStopChat.hidden, aiAccessMode.getAttribute('aria-pressed'), aiMessages.contains(document.getElementById('mine'))]"),
    ['乙', '第 1 步', true, 'false', false], '乙没有在回答，权限也没有跟过来');
  assert.match(await ev('aiRunState.title'), /「甲」/);
  await push(read('tool_end', 'a'), read('tool_start', 'b'), read('tool_start', 'c', { group: 'b' }));
  await browser.waitFor("aiRunState.children[1].textContent === '同时做 2 步'");
  await push(read('tool_end', 'b'), read('tool_end', 'c', { group: 'b' }), { type: 'text_delta', delta: '甲的新结论。\n\n`Shift_Calc` 每次都' });
  await browser.waitFor("aiRunState.children[1].textContent === '写回答'");
  assert.doesNotMatch(await ev('aiMessages.textContent'), /甲的新结论/);
  await ev('aiThreads.click()');
  assert.deepEqual(await ev("[...document.querySelectorAll('.op')].map(el => [el.dataset.thread, Boolean(el.querySelector('.run'))])"), [['one', true], ['two', false], ['three', false]]);

  // 从顶栏回到正在回答的对话：还是那个元素，接着写。
  await ev('aiThreads.click(); aiRunState.click()');
  assert.deepEqual(await ev("[aiThreads.textContent, document.querySelector('.ai-msg.assistant:last-child').id, aiStopChat.hidden]"), ['甲', 'mine', false]);
  await push({ type: 'text_delta', delta: '限幅。' });
  await browser.waitFor("/每次都限幅。/.test(aiMessages.lastElementChild.textContent)");
  assert.equal(await ev("document.querySelector('.ai-msg.assistant:last-child .sym')?.dataset.many"), '3', '离开期间问清楚的名字补上了');
  // 执行记录滚出视野，顶栏才写；点它回到那一行。
  await push({ type: 'text_delta', delta: ('\n\n' + '再写一段。'.repeat(30)).repeat(12) });
  await ev('aiMessages.scrollTop = aiMessages.scrollHeight');
  await browser.waitFor('!aiRunState.hidden');
  await ev('aiRunState.click()');
  await browser.waitFor('aiRunState.hidden');
  assert.equal(await ev("document.activeElement.matches('.logh')"), true);

  // 在后台答完：提示一声，存在甲里，乙不受影响。
  await ev(openThread('two'));
  await push({ type: 'done', answer: '甲的新结论。\n\n`Shift_Calc` 每次都限幅。', modeUsed: 'edit' });
  await ev('over()');
  await browser.waitFor("/「甲」答完了/.test(" + notice + ")");
  assert.deepEqual(await ev('[aiRunState.hidden, aiPromptInput.disabled, document.querySelectorAll(".ai-msg").length]'), [true, false, 2]);
  await ev('aiThreads.click()');
  assert.match(await ev("document.querySelector('.op[data-thread=one]').textContent"), /答完了，还没看/);
  await ev('aiThreads.click()');
  await browser.waitFor("fetch('/api/ai/chats').then(r => r.json()).then(r => r.threads.find(thread => thread.id === 'one').messages.length === 4)");
  const stored = await saved(page), one = stored.find(thread => thread.id === 'one');
  assert.deepEqual([one.messages[2].text, one.messages[2].pendingTurn, one.messages[3].text, one.messages[3].mode, stored.find(thread => thread.id === 'two').messages.length], ['甲的新问题', undefined, '甲的新结论。\n\n`Shift_Calc` 每次都限幅。', 'edit', 2]);
  await ev("aiNotice.querySelector('.b').click()");
  assert.deepEqual(await ev(`[aiThreads.textContent, ${notice}, document.querySelectorAll('.ai-msg').length]`), ['甲', '', 4]);
  await settled();
  const once = await ev("aiMessages.lastElementChild.textContent.replace(/\\d+ 秒/g, '')");
  await ev(openThread('two') + ';' + openThread('one'));
  await settled();
  assert.equal(await ev("aiMessages.lastElementChild.textContent.replace(/\\d+ 秒/g, '')"), once);
});

test('一次只答一个：别处还在回答时由读者选停掉它还是等它，问题留在输入框里', async t => {
  const page = await eventPage(t, { threads });
  if (!page) return;
  const { browser, ev, ask, push } = page;
  await ask('甲的新问题');
  await push({ type: 'text_delta', delta: '甲写了一半。' });
  await ev(openThread('two'));
  const type = text => ev(`window.sent = null; aiPromptInput.value = ${JSON.stringify(text)}; aiPromptInput.dispatchEvent(new Event('input')); aiSendChat.click()`);
  await type('乙的新问题');
  await browser.waitFor("/「甲」还在回答，一次只能答一个/.test(" + notice + ")");
  assert.deepEqual(await ev("[aiPromptInput.value, window.sent, document.querySelectorAll('.ai-msg').length]"), ['乙的新问题', null, 2]);
  await ev("aiNotice.querySelectorAll('.b')[1].click()");
  assert.deepEqual(await ev(`[aiPromptInput.value, ${notice}, aiRunState.hidden]`), ['乙的新问题', '', false], '等它：什么都不停');

  await ev('aiSendChat.click()');
  await ev("aiNotice.querySelector('.b').click()");
  await browser.waitFor("window.sent?.prompt === '乙的新问题'");
  assert.deepEqual(await ev("[sent.threadId, aiPromptInput.value, aiStopChat.hidden]"), ['two', '', false]);
  await push({ type: 'text_delta', delta: '乙的回答。' }, { type: 'done', answer: '乙的回答。' });
  await ev('over()');
  await browser.waitFor('aiStopChat.hidden');
  assert.equal(await ev(notice), '', '自己停下的不再提示');
  await ev(openThread('one'));
  assert.match(await ev('aiMessages.lastElementChild.textContent'), /甲写了一半。你在这里停止了回答/);
  const stored = await saved(page);
  assert.deepEqual(['one', 'two'].map(id => stored.find(thread => thread.id === id).messages.at(-1)).map(message => [message.text.split('\n')[0], message.stopped === true]), [['甲写了一半。', true], ['乙的回答。', false]]);
});

test('在后台没答完也说一声；有事等着决定时排在后面；删掉、换工程时先问', async t => {
  const page = await eventPage(t, { threads });
  if (!page) return;
  const { browser, ev, ask, push } = page;
  await ask('甲的新问题');
  await ev(openThread('two'));
  await ev("document.dispatchEvent(new CustomEvent('cg:bookmark-changed', { detail: { bookmark: { id: 'bm', name: '另一个书签' } } }))");
  assert.match(await ev(notice), /另一个书签/);
  await push({ type: 'error', error: '模型接口报错（500）', status: 500 });
  await ev('over()');
  await browser.waitFor('aiRunState.hidden');
  assert.match(await ev(notice), /另一个书签/, '先决定眼前这件事');
  await ev("[...aiNotice.querySelectorAll('.b')].at(-1).click()");
  assert.match(await ev(notice), /「甲」没有答完/);

  // 换工程先问；不换就接着答。
  await ev(openThread('three'));
  await ask('丙的新问题');
  const leave = button => ev(`import('/lib/hooks.js').then(async ({ hooks }) => { const answer = hooks.leaveProject(); document.querySelector('.confirm-modal ${button}').click(); return answer; })`);
  assert.equal(await leave('[data-cancel]'), false);
  assert.equal(await ev('aiStopChat.hidden'), false);
  assert.equal(await leave('[data-ok]'), true);

  // 删掉正在回答的对话会先停下它，恢复以后那一问写明停过。
  await ev(openThread('two') + "; aiThreads.click(); document.querySelector('.op[data-thread=three]').parentElement.querySelectorAll('.acts .ib')[1].click()");
  assert.match(await ev("document.querySelector('.ask1').textContent"), /正在回答/);
  await ev("document.querySelector('.ask1 .bad').click()");
  await browser.waitFor("aiRunState.hidden && document.querySelectorAll('.op').length === 2");
  await ev("document.querySelector('.undobar .b').click()");
  await browser.waitFor("document.querySelectorAll('.op').length === 3");
  await ev("document.querySelector('.op[data-thread=three]').click()");
  assert.equal(await ev("document.querySelectorAll('.ai-msg.user').length"), 2);
  assert.equal(await ev('import("/lib/hooks.js").then(({ hooks }) => hooks.leaveProject())'), true, '没有在回答就不问');
});
