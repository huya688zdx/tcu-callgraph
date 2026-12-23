import test from 'node:test';
import assert from 'node:assert/strict';
import { eventPage } from './fixtures/ai-page.js';
import { shiftId, taskId, threeVehicles, VEHICLES } from './fixtures/ai-tool-bench.js';

const X = shiftId('x223'), all = VEHICLES.map(v => shiftId(v));
const BAD = '<img src=x onerror=alert(1)>';
const step = (type, callId, name, more = {}) => ({ type, callId, name, op: name, group: 1, access: 'read', ids: [], ...(type === 'tool_end' && { ok: true, outcome: 'ok', summary: '摘要', ms: 5 }), ...more });
const LONG = n => `第 ${n} 问的结论。\n\n接着说原因，写了一段。\n\n- 第一点\n- 第二点\n\n最后一段。`;
const turn = (n, more = {}) => [{ role: 'user', text: `第 ${n} 个问题` }, { role: 'assistant', text: LONG(n), completed: true, mode: 'read', ...more }];
const shown = "[...document.querySelectorAll('.ai-msg.assistant')].map(el => [el.classList.contains('brief'), [...el.querySelectorAll('.ai-msg-text > *')].filter(p => p.offsetHeight).map(p => p.textContent).join('|')])";
const last = selector => `document.querySelector('.ai-msg.assistant:last-child ${selector}')`;

test('较早的回答只留结论、没有查成的和改过画布的；点开、从目录跳过去看全文，最新的一条从不收', async t => {
  const page = await eventPage(t, { threads: [{ id: 'one', title: '一', updatedAt: 2, messages: [
    ...turn(1, { tools: [{ name: 'trace_upstream', op: 'trace_upstream', ok: false, outcome: 'fail', ids: [X], error: '30 秒内没有返回', summary: '失败' }] }),
    ...turn(2, { changeset: { id: 'change-1', ops: ['add_to_canvas'] } }), { role: 'user', text: BAD }, { role: 'assistant', text: '短答。', completed: true }, ...turn(4)] }] });
  if (!page) return;
  const { browser, ev, ask, push } = page;
  await browser.waitFor("document.querySelectorAll('.ai-msg.brief').length === 2");
  let now = await ev(shown);
  assert.match(now[0][1], /^第 1 问的结论。\|x223 没有查完.*30 秒内没有返回 再查一次 x223$/);
  assert.match(now[1][1], /^第 2 问的结论。\|画布已改/);
  assert.deepEqual([now[2], now[3][0], now[3][1].split('|').length], [[false, '短答。'], false, 4]);
  assert.equal(await ev("document.querySelectorAll('.q img, .outline img').length"), 0);
  // 展开以后再收起，按钮留在原处。
  await ev("aiMessages.scrollTop = 0; document.querySelector('.unfold').click()");
  assert.equal((await ev(shown))[0][0], false);
  await ev("document.querySelector('.unfold').scrollIntoView({ block: 'start' })");
  const y = "document.querySelector('.unfold').getBoundingClientRect().top";
  const before = await ev(y);
  await ev("document.querySelector('.unfold').click()");
  assert.ok(Math.abs(await ev(y) - before) < 2);
  // 目录里点第二问：展开并到顶部。
  await ev("document.querySelector('.outline [data-go=\"2\"]').click()");
  await browser.waitFor("Math.abs(document.querySelector('.ai-msg.user[data-turn=\"2\"]').getBoundingClientRect().top - aiMessages.getBoundingClientRect().top) < 2");
  assert.equal((await ev(shown))[1][0], false);
  assert.equal(await ev("document.querySelector('.outline [aria-current]').dataset.go"), '2');

  // 再问一问：原来最新的一条收起，新问题到顶部，之后页面不自己动。
  await ask('第五个问题');
  await push({ type: 'text_delta', delta: '新的结论。\n\n' });
  const top = () => ev("document.querySelector('.ai-msg.user:nth-last-child(2)').getBoundingClientRect().top - aiMessages.getBoundingClientRect().top");
  assert.ok(Math.abs(await top()) < 2);
  assert.equal((await ev(shown))[3][0], true);
  for (let i = 0; i < 12; i++) await push({ type: 'text_delta', delta: `又写了一段，第 ${i} 段。`.repeat(8) + '\n\n' });
  assert.ok(Math.abs(await top()) < 2, '写的过程中不滚动');
  await browser.waitFor("document.querySelector('.tail')?.dataset.k === 'run'");
  await ev("document.querySelector('.tail').click()");
  await push({ type: 'text_delta', delta: '跟着看的一段。'.repeat(40) + '\n\n' });
  await browser.waitFor('aiMessages.scrollHeight - aiMessages.scrollTop - aiMessages.clientHeight < 4');
  await ev('aiMessages.scrollTop -= 120');
  await push({ type: 'text_delta', delta: '不跟了。'.repeat(40) + '\n\n' });
  assert.ok(await ev('aiMessages.scrollHeight - aiMessages.scrollTop - aiMessages.clientHeight > 40'), '读者往上滚就不再跟着');
  await push({ type: 'done', answer: '新的结论。\n\n完。' });
  await ev('over()');
  await browser.waitFor("aiStopChat.hidden && !document.querySelector('.tail')");
});

test('只读拦下的修改等人确认：写明对象，允许只算这一次；再往后变成一行说明', async t => {
  const page = await eventPage(t);
  if (!page) return;
  const { browser, ev, ask, push } = page;
  const blocked = step('tool_end', 'a', 'add_to_canvas', { access: 'edit', ok: false, blocked: true, outcome: 'block', errorCode: 'readOnly', error: '只读', ids: [...all, taskId('x222')] });
  await ask('把它们放到画布上');
  await push(step('tool_start', 'a', 'add_to_canvas', { access: 'edit' }), blocked, { type: 'done', answer: '现在是只读，没有加入。' });
  await ev('over()');
  await browser.waitFor(last('.box[data-wait] .b') + '?.disabled === false');
  assert.equal(await ev(last('.box .r1') + '.textContent'), '等你确认：把 4 项加到画布');
  assert.equal(await ev(`[...${last('.box')}.querySelectorAll('.names .one')].map(el => [...el.querySelectorAll('.tag')].map(tag => tag.textContent).join(' ') + ' ' + el.querySelector('.nm').textContent).join('|')`), 'x222 x223 x251 Shift_Calc()|x222 Task_10ms()');
  assert.equal(await ev(last('.box .b') + '.textContent'), '允许，加入这 4 项');
  assert.equal(await ev("document.querySelectorAll('.ai-caveat').length"), 0, '同一件事不说两遍');
  // 看不见时下面有一条提示。
  await ev("document.querySelector('.ai-msg.assistant:last-child .ai-msg-text').style.paddingBottom = '2000px'; aiMessages.scrollTop = 0; aiMessages.dispatchEvent(new Event('scroll'))");
  await browser.waitFor("document.querySelector('.tail')?.dataset.k === 'ask'");
  await ev(last('.box .b') + '.click()');
  await browser.waitFor("window.sent.accessMode === 'edit'");
  assert.deepEqual(await ev("[sent.prompt, sent.readOnly === true, aiAccessMode.getAttribute('aria-pressed')]"), ['把它们放到画布上', false, 'false'], '输入栏的权限不变');
  await browser.waitFor("document.querySelectorAll('.box[data-wait]').length === 0");
  assert.equal(await ev("document.querySelector('.note1').textContent"), '只读，画布没有改动');
});

test('改过画布的回执在结论下面：改了什么、没做成什么；能不能撤销由服务端说了算', async t => {
  const page = await eventPage(t);
  if (!page) return;
  const { browser, ev, ask, push, open } = page;
  await ev(`import('/lib/api.js').then(({ api }) => { window.states = { 'change-9': 'ready' }; api.aiUndoState = async ids => ({ ok: true, projectId: __cg.view.projectId, states: Object.fromEntries(ids.map(id => [id, states[id]])) }); api.aiUndoChangeset = async () => window.undoReply; })`);
  await ask('放到画布上');
  await push(step('tool_start', 'a', 'add_to_canvas', { access: 'edit' }), step('tool_end', 'a', 'add_to_canvas', { access: 'edit', outcome: 'edit', ids: all, effect: { added: 5 } }),
    step('tool_start', 'b', 'apply_labels', { access: 'edit' }), step('tool_end', 'b', 'apply_labels', { access: 'edit', outcome: 'edit', effect: { labels: 2 } }),
    step('tool_start', 'c', 'arrange_canvas', { access: 'edit' }), step('tool_end', 'c', 'arrange_canvas', { access: 'edit', ok: false, outcome: 'fail', query: 'Shift_Gone', error: '画布上没有这个节点。' }),
    { type: 'changeset', changesetId: 'change-9', ops: ['add_to_canvas'] }, { type: 'text_delta', delta: '已经放上去了。\n\n顺序如下' });
  assert.deepEqual(await ev("[...document.querySelectorAll('.ai-msg-text > *')].map(el => el.tagName)"), ['P', 'SECTION', 'P'], '和第二段一起出现');
  assert.equal(await ev("document.querySelector('.ai-undo-btn').disabled"), true, '还在回答，不能撤销');
  await push({ type: 'done', answer: '已经放上去了。\n\n顺序如下' });
  await ev('over()');
  await browser.waitFor("aiStopChat.hidden && document.querySelector('.ai-undo-btn')?.disabled === false");
  assert.equal(await ev("document.querySelector('.ai-change .r1').textContent"), '画布已改：加入 5 个、2 条标签');
  assert.match(await ev("document.querySelector('.ai-change .bad').textContent"), /^移动节点 Shift_Gone：画布上没有这个节点。 这一步没有做$/);
  assert.equal(await ev("document.querySelectorAll('.ai-caveat').length"), 0);
  await ev("document.querySelector('[data-change=which]').focus(); document.querySelector('[data-change=which]').click()");
  await browser.waitFor("document.querySelector('.ai-change .names .tag')");
  assert.match(await ev("document.querySelector('.ai-change .names').parentElement.textContent"), /x222x223x251Shift_Calc\(\) ，另有 2 个沿调用关系一起加入/);
  await ev("document.querySelector('[data-change=mark]').click()");
  assert.deepEqual(await ev("[document.querySelector('[data-change=mark]').getAttribute('aria-pressed'), document.activeElement.dataset.change]"), ['true', 'which']);
  // 撤不掉：说明原因，不再给按钮。
  await ev("undoReply = { ok: false, error: '画布已变化' }; states['change-9'] = 'conflict'; document.querySelector('.ai-undo-btn').click()");
  await browser.waitFor("/撤销会丢掉那些改动/.test(document.querySelector('.ai-change').textContent)");
  assert.equal(await ev("document.querySelectorAll('.ai-undo-btn').length"), 0);
  assert.equal(await ev("document.querySelectorAll('.ruler .m.edit').length"), 1);

  // 重开：先核对，问到以后才写能不能撤销。真实服务端没有登记过这次改动。
  await browser.send('Page.reload');
  await open();
  await browser.waitFor("/程序重启过/.test(document.querySelector('.ai-change')?.textContent)");
  assert.equal(await ev("document.querySelector('.ai-change .r1').textContent"), '画布已改：加入 5 个、2 条标签');
  await ev(`import('/lib/api.js').then(({ api }) => { api.aiUndoState = async ids => { await new Promise(resolve => { window.answer = resolve; }); return { ok: true, projectId: __cg.view.projectId, states: { 'change-9': 'ready' } }; }; api.aiUndoChangeset = async () => ({ ok: true, canvasChanged: false }); aiNewChat.click(); })`);
  await ev("aiThreads.click(); document.querySelector('.tr:not(.on) .op').click()");
  await browser.waitFor("Boolean(window.answer) && document.querySelector('.ai-change')");
  await ev('answer()');
  await browser.waitFor("document.querySelector('.ai-undo-btn')?.disabled === false");
  await ev("document.querySelector('.ai-undo-btn').click()");
  await browser.waitFor("Boolean(document.querySelector('.ai-change.off'))");
  assert.match(await ev("document.querySelector('.ai-change').textContent"), /已撤销/);
  await browser.waitFor("document.querySelectorAll('.ruler .m.edit').length === 0");
});

test('停下和没答完：写明停在哪里、为什么、画布动过没有，能重试才给重试；正文不混进报错', async t => {
  const page = await eventPage(t);
  if (!page) return;
  const { browser, ev, ask, push, open } = page;
  await ev(`import('/lib/api.js').then(({ api }) => { api.aiTurnStatus = async () => window.turnStatus; })`);
  await ev("turnStatus = { state: 'settled', canRetry: true }");
  await ask('第一问');
  await push({ type: 'text_delta', delta: '写了一半的话。' });
  await ev('aiStopChat.click()');
  await browser.waitFor("aiStopChat.hidden && document.querySelector('.cutoff')");
  assert.equal(await ev("document.querySelector('.ai-msg-text').textContent"), '写了一半的话。');
  assert.match(await ev("document.querySelector('.cutoff').textContent"), /^你在这里停止了回答.*接着写.*重试本轮.*恢复到输入框$/);
  assert.equal(await ev("document.querySelectorAll('.ai-msg.error').length"), 0);

  await ask('第二问');
  await ev("turnStatus = { state: 'settled', canRetry: false }");
  await push({ type: 'text_delta', delta: '又是一半。\n\n第二段。' }, { type: 'error', error: '模型接口报错（500）：model runner: out of memory', errorCode: 'transport', status: 500 });
  await ev('over()');
  await browser.waitFor("aiStopChat.hidden && document.querySelector('.box.bad')");
  assert.match(await ev(last('.box.bad .r1') + '.textContent'), /^回答到一半断了.*模型显存不足（500）.*不确定画布有没有被改动.*原文$/);
  assert.equal(await ev(last('.ai-msg-text') + '.textContent'), '又是一半。第二段。');
  await ev(last('.box.bad .tx') + '.click()');
  assert.equal(await ev(last('.box.bad pre') + '.textContent'), '模型接口报错（500）：model runner: out of memory');
  assert.deepEqual(await ev(`[...${last('.box.bad')}.querySelectorAll('[data-recovery]')].map(b => b.dataset.recovery)`), ['inspect', 'restore']);
  assert.match(await ev("document.querySelector('.cutoff').textContent"), /^你在这里停止了回答$/, '不是最新的一条就没有按钮');
  const live = await ev("[...document.querySelectorAll('.ai-msg')].map(el => el.textContent.replace(/\\d+ 秒/g, '')).join('\\n')");

  // 选择题按数字选；旧对话末尾那句「已停止」不当正文。
  await browser.send('Page.reload');
  await open();
  await browser.waitFor("document.querySelector('.box.bad')");
  assert.equal(await ev("[...document.querySelectorAll('.ai-msg')].map(el => el.textContent.replace(/\\d+ 秒/g, '')).join('\\n')"), live, '重开和刚结束一样');
  await ask('第三问');
  await push({ type: 'question', question: '加哪一款？', options: [{ label: '只加 x222' }, { label: BAD, description: '第二项' }] });
  await ev('over()');
  await browser.waitFor(last('.ai-q-opt') + '?.disabled === false');
  await ev(last('.ai-q-opt') + '.focus()');
  await browser.pressKey({ key: '2', code: 'Digit2', vk: 50, text: '2' });
  await browser.waitFor(`document.querySelectorAll('.ai-msg.user').length === 4`);
  assert.deepEqual(await ev("[document.querySelector('.ai-msg.user:nth-last-child(2) .q').textContent, document.querySelectorAll('.ai-q-opt.chosen, .ai-q-opt:not(:disabled)').length, document.querySelectorAll('.ai-msg img').length]"), [BAD, 1, 0]);
});

test('一百问的对话只画最近的回答，往上翻时补上，正在看的不跳；位置条和标尺说得出在第几问', async t => {
  const page = await eventPage(t, { threads: [{ id: 'long', title: '长', updatedAt: 1, omittedMessages: 6, messages: Array.from({ length: 100 }, (_, i) => turn(i + 1, i === 49 ? { error: true, text: '模型失败' } : {})).flat() }] });
  if (!page) return;
  const { browser, ev } = page;
  const count = "document.querySelectorAll('.ai-msg.assistant:not(.lazy)').length";
  await browser.waitFor("document.querySelectorAll('.ai-msg.user').length === 100");
  assert.ok(await ev(count) <= 20, String(await ev(count)));
  assert.ok(Math.abs(await ev("document.querySelector('.ai-msg.user[data-turn=\"100\"]').getBoundingClientRect().top - aiMessages.getBoundingClientRect().top")) < 2, '打开时在最新一问');
  assert.match(await ev("document.querySelector('#aiMessages > .ai-omitted').textContent"), /6/);
  assert.equal(await ev("document.querySelectorAll('.ruler .m').length"), 10, '问题太多时标尺只留每十问一格和有事的');
  assert.equal(await ev("document.querySelectorAll('.ruler .m.bad').length"), 1);
  // 一屏一屏往上翻，盯着的那一行只按滚动的距离移动。
  const jumps = await ev(`(async () => {
    const out = [], nap = () => new Promise(resolve => setTimeout(resolve, 60));
    for (let i = 0; i < 25; i++) {
      const view = aiMessages.getBoundingClientRect(), mark = [...document.querySelectorAll('.q')].find(el => el.getBoundingClientRect().top > view.top - 5), at = mark.getBoundingClientRect().top;
      aiMessages.scrollTop -= 250;
      await nap();
      out.push(Math.round(mark.getBoundingClientRect().top - at - 250));
    }
    return out;
  })()`);
  assert.deepEqual(jumps.filter(Boolean), []);
  await ev("document.querySelector('.outline [data-go=\"30\"]').click()");
  await browser.waitFor("document.querySelector('.outline [aria-current]')?.dataset.go === '30'");
  assert.equal(await ev("document.querySelector('.ai-msg.assistant[data-turn=\"30\"]').classList.contains('brief')"), false);
  await ev("aiMessages.focus(); aiMessages.scrollTop += 60");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await ev("document.querySelector('.here .go')?.textContent"), '30/100第 30 个问题');
  await browser.pressKey({ key: 'ArrowUp', code: 'ArrowUp', vk: 38, modifiers: 1 });
  await browser.waitFor("Math.abs(document.querySelector('.ai-msg.user[data-turn=\"30\"]').getBoundingClientRect().top - aiMessages.getBoundingClientRect().top) < 2");
  await browser.pressKey({ key: 'ArrowUp', code: 'ArrowUp', vk: 38, modifiers: 1 });
  await browser.waitFor("Math.abs(document.querySelector('.ai-msg.user[data-turn=\"29\"]').getBoundingClientRect().top - aiMessages.getBoundingClientRect().top) < 2");
});

test('依据写明读过几处、有几个没读；改过源码的标出来；窄窗和三种语言下不溢出', async t => {
  const file = 'vehicle/x223/app/shift.c', evidence = [{ file, startLine: 4, endLine: 8, source: '旧\n的\n五\n行\n源码' }];
  const page = await eventPage(t, { threads: [{ id: 'one', title: '一', updatedAt: 1, messages: [
    { role: 'user', text: '这是什么', sentContext: [{ icon: 'fn', kind: 'node', name: 'Shift_Calc', id: X }], attachedFiles: [{ name: 'notes.csv', content: 'a,b\n1,2', startLine: 1, endLine: 2, totalLines: 2 }], imageCount: 1 },
    { role: 'assistant', text: `\`${X}\` 由 \`${taskId('x223')}\` 调用，还用到 \`${shiftId('x223', 'Shift_Main')}\`。`, completed: true, readComplete: true, evidence },
  ] }] });
  if (!page) return;
  const { browser, ev, size, settled } = page;
  await browser.waitFor("/没读源码/.test(document.querySelector('.end .tx')?.textContent)");
  assert.equal(await ev("document.querySelector('.end .tx').textContent"), '依据：1 处源码，另有 2 个没读源码 · shift.c:4–8');
  assert.equal(await ev("document.querySelector('.end .tx').title"), file + ':4–8');
  assert.equal(await ev("document.querySelector('.meta').textContent"), '关于x223Shift_Calc()notes.csv1–2 行1 张截图，没有随对话保存');
  await ev("document.querySelector('.ai-msg-att-file').click()");
  assert.deepEqual(await ev("[...document.querySelectorAll('.ai-msg.user .cl > span')].map(el => el.textContent)"), ['a,b', '1,2']);
  await ev("document.querySelector('.end .tx').click()");
  await browser.waitFor("document.querySelector('.pop .chg1')?.hidden === false");
  assert.match(await ev("document.querySelector('.pop').textContent"), /读过的源码.*shift\.c:4–8.*没有读过它们的源码.*Task_10ms.*Shift_Main.*去读这几个/);
  await browser.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  assert.deepEqual(await ev("[document.querySelectorAll('.pop:not([hidden])').length, document.activeElement.dataset.end]"), [0, 'sources']);
  for (const [width, lang] of [[1400, 'zh-CN'], [901, 'ja'], [390, 'en'], [320, 'ja']]) {
    await size(width, 700);
    await ev(`import('/i18n.js').then(m => m.setLang('${lang}'))`);
    await settled();
    const wide = await ev("(right => [...document.querySelectorAll('#aiMessages *')].filter(el => el.getClientRects().length && el.getBoundingClientRect().right > right + 1 && !el.closest('svg, .sr')).map(el => el.className + ' ' + el.textContent.slice(0, 40)))(aiMessages.getBoundingClientRect().right)");
    assert.deepEqual([wide, await ev('aiMessages.scrollWidth <= aiMessages.clientWidth + 1')], [[], true], `${width} ${lang}`);
  }
});

test('选中、带入、提示让输入区变高变矮，正在读的那一问停在原处', async t => {
  const page = await eventPage(t, { threads: [{ id: 'one', title: '长', updatedAt: 1, messages: Array.from({ length: 4 }, (_, i) => turn(i + 1)).flat() }] });
  if (!page) return;
  const { browser, ev } = page, top = () => ev("(q => Math.round(q.getBoundingClientRect().top - aiMessages.getBoundingClientRect().top))(document.querySelector('.ai-msg.user[data-turn=\"4\"]'))");
  const rest = () => new Promise(resolve => setTimeout(resolve, 200));
  await rest();
  assert.equal(await top(), 0);
  const heights = new Set();
  const pick = i => `(n => document.dispatchEvent(new CustomEvent('cg:selection-changed', { detail: { kind: 'node', id: n.id, name: n.name, file: n.file, nodeKind: 'fn' } })))(__cg.view.nodes[${i}])`;
  for (const act of [pick(0), 'aiPinSelection.click()', pick(1), 'aiPinSelection.click()', `${pick(2)}; aiPinSelection.click()`, "aiPromptInput.value = 'a\\nb\\nc\\nd'; aiPromptInput.dispatchEvent(new Event('input'))", "aiPromptInput.value = ''; aiPromptInput.dispatchEvent(new Event('input'))", 'aiContextToggle.click(); aiClearContext.click()']) {
    await ev(act);
    await rest();
    assert.equal(await top(), 0, act);
    heights.add(await ev('aiMessages.clientHeight'));
  }
  assert.ok(heights.size > 2, '输入区的高度确实变过');
  await browser.evaluate('aiMessages.scrollTop -= 200');
  await rest();
  const before = await top();
  await ev(pick(3));
  await rest();
  assert.equal(await top(), before, '读到一半也不动');
});

test('宽的时候旁边有目录：换到别的对话，名字按扣掉目录以后的宽度取写法', async t => {
  const long = 'Shift_CalcDownshiftInterruptTorqueCompensationRatio', id = `common/long.c::${long}`;
  const thread = (name, at) => ({ id: name, title: name, updatedAt: at, messages: [1, 2].flatMap(n => [{ role: 'user', text: `第 ${n} 问` }, { role: 'assistant', completed: true, text: `\`${id}\` 计算比例。` }]) });
  const page = await eventPage(t, { threads: [thread('one', 2), thread('two', 1)], files: { ...threeVehicles(), 'common/long.c': `int ${long}(int x)\n{\n    return x;\n}\n` } });
  if (!page) return;
  const { browser, ev } = page;
  await ev("document.getElementById('app').style.setProperty('--ai-dock-width', '640px')");
  await browser.waitFor("aiOutline.offsetWidth > 100");
  const names = () => ev("[...document.querySelectorAll('.ai-msg.assistant .nm')].map(el => [el.textContent, el.scrollWidth > el.clientWidth + 1])");
  await browser.waitFor("[...document.querySelectorAll('.ai-msg.assistant .nm')].every(el => el.textContent.includes('…'))");
  const first = await names();
  await ev("aiThreads.click(); document.querySelector('.op[data-thread=two]').click()");
  await browser.waitFor("aiThreads.dataset.thread === 'two' && document.querySelectorAll('.ai-msg.assistant .nm').length === 2");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(await names(), first);
  assert.ok(first.every(([, cut]) => !cut));
});
