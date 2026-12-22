import test from 'node:test';
import assert from 'node:assert/strict';
import { eventPage as logPage } from './fixtures/ai-page.js';
import { shiftId, taskId, VEHICLES } from './fixtures/ai-tool-bench.js';

const X = shiftId('x223'), TASK = taskId('x223'), MAIN = shiftId('x223', 'Shift_Main'), all = VEHICLES.map(v => shiftId(v));
const BAD = '<img src=x onerror=alert(1)>';
const start = (callId, name, group, more = {}) => ({ type: 'tool_start', callId, name, op: name, group, at: Date.now(), access: 'read', ids: [], ...more });
const end = (callId, name, group, outcome, more = {}) => ({ type: 'tool_end', callId, name, op: name, group, access: 'read', ok: !['fail', 'dup', 'block'].includes(outcome), outcome, ids: [], ms: 120, summary: '摘要 ' + name, digest: name + ' digest', arguments: { secret: 1 }, evidence: [], ...more });
const chain = { id: 'up', kind: 'call', title: 'x', steps: [{ id: TASK, name: 'Task_10ms' }, { id: MAIN, name: 'Shift_Main', edgeKind: 'call' }, { id: X, name: 'Shift_Calc', edgeKind: 'call' }], edgeKeys: [`${TASK}->${MAIN}:5`, `${MAIN}->${X}:11`] };

test('执行中始终一行，高度不变；点开后每一步都在，行不替换、不移动，原因等同组都结束才写；重开和刚答完一样', async t => {
  const page = await logPage(t);
  if (!page) return;
  const { browser, ev, ask, push, line, rows, settled, srv } = page;
  await ask();
  const top = () => ev("document.querySelector('.ai-msg.assistant:last-child .ai-msg-text').getBoundingClientRect().top - document.querySelector('.logh').getBoundingClientRect().top");
  assert.equal(await line(), '等待模型');
  await push({ type: 'status', text: '正在重试（1/2）…' });
  assert.equal(await line(), '正在重试（1/2）…');
  await push({ type: 'thinking_delta', delta: '先按名字读。' });
  assert.equal(await line(), '思考中');
  await ev("window.turning = document.querySelector('.logh .spin')");
  await push({ type: 'thinking_delta', delta: '重名再说。' });
  assert.equal(await ev("document.querySelector('.logh .spin') === turning"), true, '字没变时不重画这一行');
  await push({ type: 'thinking', text: '先按名字读。' }, { type: 'text_delta', delta: '先读一次 `Shift_Calc`。' });
  assert.equal(await line(), '正在写回答');
  await push(start('a', 'read_function', 1, { query: 'Shift_Calc' }), start('b', 'find_symbols', 1, { query: BAD }));
  assert.equal(await line(), '第 2 步：读取函数，同时 2 个');
  assert.equal(await ev("document.querySelectorAll('.ai-step').length"), 0, '没有点开时不画步骤');

  await ev(`document.querySelector('.logh').click();
    window.seen = new Map(); window.moved = [];
    window.look = () => { for (const li of document.querySelectorAll('.ai-step[data-call]')) { const key = li.dataset.call, top = Math.round(li.getBoundingClientRect().top - document.querySelector('.logh').getBoundingClientRect().top); if (!seen.has(key)) seen.set(key, [li, top]); else if (seen.get(key)[0] !== li || seen.get(key)[1] !== top) moved.push([key, seen.get(key)[1], top]); } };
    new MutationObserver(look).observe(document.querySelector('.ai-steps'), { childList: true, subtree: true, attributes: true });`);
  assert.deepEqual(await rows(), ['thinking | 思路 | 先按名字读。', 'note: 先读一次 Shift_Calc。', 'run | 读取函数 | Shift_Calc | 进行中', `run | 查找名称 | ${BAD} | 进行中`]);
  await push(end('a', 'read_function', 1, 'dup', { query: 'Shift_Calc', count: 3, candidates: all, errorCode: 'ambiguous' }));
  assert.equal((await rows()).filter(row => row.startsWith('why')).length, 0, '同一组还有没结束的，原因先不写');
  await push(end('b', 'find_symbols', 1, 'none', { query: BAD, count: 0 }));
  await browser.waitFor("/x251/.test(document.querySelector('.ai-steps .why')?.textContent)"); // 车型标记要问过服务端才有
  assert.deepEqual((await rows()).slice(2), ['dup | 读取函数 | Shift_Calc | 重名', `none | 查找名称 | ${BAD} | 没找到`, 'why: “Shift_Calc”有 3 个同名定义：x222x223x251', 'wait']);
  await push(start('c', 'read_function', 2, { ids: all }), start('d', 'trace_upstream', 2, { ids: [X] }));
  // 展开一步的详情，之后别的步骤更新时它和焦点都留着。
  await ev("(b => { b.focus(); b.click(); })(document.querySelector('[data-call=a] .tog')); seen.clear(); moved.length = 0; look()");
  await push(end('d', 'trace_upstream', 2, 'ok', { ids: [X], reach: [TASK], count: 2, total: 1, callers: 1 }), end('c', 'read_function', 2, 'ok', { ids: all, count: 3 }), { type: 'chains', chains: [chain] });
  assert.deepEqual(await ev("[document.querySelectorAll('.det').length, document.activeElement === document.querySelector('[data-call=a] .tog'), document.querySelector('.det').textContent.includes('Shift_Calc'), document.querySelectorAll('.ai-log img').length]"), [1, true, true, 0]);
  await push(start('s', 'run_subagent', 3), ...VEHICLES.map((v, i) => ({ type: 'subagent_start', id: 's' + i, callId: 's', title: v, goal: '核实 ' + v, ids: [all[i]] })), { type: 'subagent_tool', id: 's1', callId: 's', name: 'trace_upstream', op: 'trace_upstream', steps: 0 });
  assert.deepEqual([await line(), await ev("[...document.querySelectorAll('.ai-subagent-card')].map(el => [el.className, el.textContent])")],
    ['第 5 步：分头调查 0/3 路', [['ai-subagent-card run', 'x222第 1 步'], ['ai-subagent-card run', 'x223追踪上游第 1 步'], ['ai-subagent-card run', 'x251第 1 步']]]);
  await push(...VEHICLES.map((v, i) => ({ type: 'subagent_end', id: 's' + i, callId: 's', title: v, goal: '核实 ' + v, ids: [all[i]], ok: v !== 'x251', steps: 2, summary: '查完了', ...(v === 'x251' && { error: 'HTTP 503', status: 503 }) })), end('s', 'run_subagent', 3, 'some', { count: 2, total: 3 }));
  assert.equal((await rows()).at(-2), 'why: x251 没有查成：模型服务正在重新加载或太忙（503）');
  assert.deepEqual(await ev('look(), moved'), [], '已有的行没有被替换，也没有移动');

  // 正文开始以后，没有查成的写在结论下面，和第二段一起出现，写好的文字不动。
  await push({ type: 'text_delta', delta: '结论是查表方式相同，x251 没有对比到。' });
  assert.deepEqual([await line(), await ev("Boolean(document.querySelector('.ai-caveat'))"), await ev("document.querySelector('.logh').offsetHeight")], ['查了 5 步，正在写回答', false, 24]);
  const at = await top();
  await push({ type: 'text_delta', delta: '\n\n第二段。' });
  assert.equal(await top(), at);
  assert.deepEqual(await ev("[...document.querySelectorAll('.ai-msg-text > *')].map(el => el.className || el.tagName)"), ['lead', 'ai-caveat ax bad', 'P']);
  assert.equal(await ev("document.querySelector('.ai-caveat').textContent"), 'x251 没有查成。 模型服务正在重新加载或太忙（503）');
  await push({ type: 'done', answer: '结论是查表方式相同，x251 没有对比到。\n\n第二段。', chains: [chain], readComplete: true, metrics: { totalTokens: 1200, tokPerSec: 30, elapsedMs: 21000 } });
  await ev('over()');
  await browser.waitFor("aiStopChat.hidden && document.querySelector('.figs')");
  assert.equal(await line(), '查了 5 步，21 秒 1 次搜索没有结果');
  assert.equal(await ev("document.querySelector('.logf').textContent"), '只读 · 1.2k tokens · 30 tokens/s');

  // 结果能带读者去看下面那张图，收着就展开。
  await ev("document.querySelector('.ai-chain-title').click(); document.querySelector('[data-call=d] [data-made=fig]').click()");
  assert.deepEqual(await ev("[document.querySelector('.ai-chain-title').getAttribute('aria-expanded'), document.activeElement.closest('.ai-chain-card') !== null]"), ['true', true]);

  // 保存下来的够画出同样的记录；参数和内部标记不保存。
  const saved = (await (await fetch(srv.baseUrl + '/api/ai/chats')).json()).threads[0].messages[1];
  assert.deepEqual(saved.tools.map(step => step.note ?? [step.outcome, step.fixedBy ?? null]), ['先读一次 `Shift_Calc`。', ['dup', 'c'], ['none', null], ['ok', null], ['ok', null], ['some', null]]);
  assert.deepEqual([saved.mode, saved.readComplete, saved.subagents.map(sub => [sub.callId, sub.ok, sub.status ?? null]), JSON.stringify(saved).includes('secret')], ['read', true, [['s', true, null], ['s', true, null], ['s', false, 503]], false]);
  await ev("document.querySelector('[data-call=a] .tog').click(); document.activeElement.blur()");
  await settled();
  const live = await ev("document.querySelector('.ai-msg.assistant').innerHTML");
  await browser.send('Page.reload');
  await browser.waitFor("document.readyState === 'complete' && !document.querySelector('.ai-msg')");
  await page.open();
  await browser.waitFor("document.querySelector('.ai-log')");
  await settled();
  await ev("document.querySelector('.logh').click()");
  await settled();
  const clean = html => html.replaceAll(' style="visibility: hidden;"', '').replaceAll(' style=""', '').replace(/ class="ai-chain-card flash"/, ' class="ai-chain-card"');
  assert.equal(clean(await ev("document.querySelector('.ai-msg.assistant').innerHTML")), clean(live));
});

test('没有展开时执行中写两句：刚查到什么、哪一步没成；开始写回答就收起；没查成的能只重做那一步', async t => {
  const page = await logPage(t);
  if (!page) return;
  const { browser, ev, ask, push, line } = page, now = () => ev("[...document.querySelectorAll('.nowl p')].map(p => p.textContent)");
  await ask('改这个会影响谁');
  await push(start('a', 'trace_upstream', 1, { ids: [X] }));
  assert.deepEqual(await now(), []);
  await push(end('a', 'trace_upstream', 1, 'ok', { ids: [X], reach: [TASK], count: 2, total: 1, uncertain: [{ cert: 'maybe', count: 2, via: ['s_Tab[i]'] }, { cert: 'unknown', from: MAIN, file: MAIN.split('::')[0], line: 11, via: ['s_Hook'] }] }));
  assert.deepEqual(await now(), ['刚查到：追踪上游 Shift_Calc，到 Task_10ms，2 次调用']);
  await push(start('b', 'read_source', 2, { file: 'common/none.h' }), end('b', 'read_source', 2, 'fail', { file: 'common/none.h', error: '文件不在工程里' }), start('c', 'trace_upstream', 3, { ids: [shiftId('x251')] }), end('c', 'trace_upstream', 3, 'fail', { ids: [shiftId('x251')], error: '30 秒内没有返回' }));
  assert.deepEqual(await now(), ['刚查到：追踪上游 Shift_Calc，到 Task_10ms，2 次调用', '2 步没成功，最近一步：追踪上游 Shift_Calc，30 秒内没有返回']);
  assert.equal(await line(), '第 3 步完成，整理结果');
  await push(start('d', 'read_source', 4, { file: 'common/none.h' }), end('d', 'read_source', 4, 'ok', { file: 'common/none.h', range: [1, 3] }), { type: 'text_delta', delta: '有风险。' });
  assert.deepEqual(await now(), [], '开始写回答就收起，不推动文字');
  await push({ type: 'done', answer: '有风险。\n\n第二段。', metrics: { elapsedMs: 4000 } });
  await ev('over()');
  await browser.waitFor("aiStopChat.hidden && document.querySelector('.ai-caveat [data-doubt]') && /x251/.test(document.querySelector('.ai-caveat').textContent)");
  assert.equal(await line(), '查了 4 步，4 秒 1 步没成功，后面已补上');
  assert.deepEqual(await ev("[...document.querySelectorAll('.ai-caveat p')].map(p => p.textContent)"), [
    'x251 没有查完。 它的 1 个函数影响哪些任务还不知道，结论里没有算。追踪上游：30 秒内没有返回 再查一次 x251',
    '1 处调用没有确认。 x223Shift_Main() 在 shift.c:11 调用 s_Hook，源码里没有找到登记的是哪个函数，这一处没有算进来。',
    '2 个只是候选。 经 s_Tab[i] 调用，运行时才定是哪一个。 看这 2 个',
  ]);
  await ev("document.querySelector('[data-doubt=list]').click()");
  assert.equal(await ev("document.querySelector('#aiListWin .swh b').textContent"), '谁调用了 Shift_Calc()');
  await ev("document.querySelector('[data-doubt=retry]').click()");
  await browser.waitFor("window.sent?.readOnly === true");
  assert.match(await ev('sent.prompt'), /trace_upstream vehicle\/x251\/app\/shift\.c::Shift_Calc。只重做这一步/);
  assert.equal(await ev("document.querySelector('.ai-msg.user:nth-last-child(2) .q').textContent"), '再查一次 x251');
});

test('停止和出错：没做完的步骤标成已停止，已经查到的路径留着，重开后也是这样', async t => {
  const page = await logPage(t);
  if (!page) return;
  const { browser, ev, ask, push, line, rows, srv } = page;
  await ask();
  await push(start('a', 'trace_upstream', 1, { ids: [X] }), end('a', 'trace_upstream', 1, 'ok', { ids: [X], reach: [TASK], count: 2, total: 1 }), { type: 'chains', chains: [chain] }, start('b', 'read_source', 2, { file: 'common/lib.c' }));
  await ev('aiStopChat.click()');
  await browser.waitFor("aiStopChat.hidden && document.querySelector('.figs')");
  await ev("document.querySelector('.logh').click()");
  assert.match(await line(), /^查了 2 步(，\d+ 秒)?$/);
  await browser.waitFor("document.querySelector('.ai-steps .tag')"); // 车型标记要问过服务端才有
  assert.deepEqual(await rows(), ['ok | 追踪上游 | x223Shift_Calc() | 到 Task_10ms，2 次调用', 'stop | 读取源码 | lib.c | 已停止']);
  const [thread] = (await (await fetch(srv.baseUrl + '/api/ai/chats')).json()).threads, saved = thread.messages.at(-1);
  assert.deepEqual([saved.stopped, saved.error ?? false, saved.chains.length, saved.tools.map(step => step.outcome)], [true, false, 1, ['ok', 'stop']]);

  await ask('再来');
  await push(start('a', 'read_source', 1, { file: 'common/lib.c' }), { type: 'error', error: '模型接口报错（500）：out of memory', errorCode: 'transport', status: 500 });
  await ev('over()');
  await browser.waitFor("aiStopChat.hidden && document.querySelector('.ai-msg.error')");
  const failed = (await (await fetch(srv.baseUrl + '/api/ai/chats')).json()).threads[0].messages.at(-1);
  assert.deepEqual([failed.error, failed.errorCode, failed.errorStatus], [true, 'transport', 500]);
});

test('旧对话的步骤照样能看，失败用中性的样子；窄窗和三种语言下不溢出', async t => {
  const long = 'vehicle/x223/app/shift.c::Shift_CalcDownshiftInterruptTorqueCompensationRatio';
  const page = await logPage(t, { threads: [{ id: 'old', title: '旧', updatedAt: 1, messages: [{ role: 'user', text: '问' }, { role: 'assistant', text: '答一。\n\n答二。', completed: true, thinking: '想了想', metrics: { elapsedMs: 9000, totalTokens: 10 }, tools: [
    { name: 'read_function', ok: true, target: X, access: 'read', summary: '读取了 1 个函数' }, { name: 'trace_upstream', ok: false, target: long, access: 'read', summary: '失败：' + BAD },
    { name: 'add_to_canvas', ok: false, blocked: true, target: long, access: 'edit', summary: '只读，没有执行' }, { name: 'add_to_canvas', ok: true, target: X, access: 'edit', summary: '加入了 3 个' },
    { name: 'read_function', ok: true, outcome: 'ok', op: 'read_function', access: 'read', ids: VEHICLES.map(v => `vehicle/${v}/app/shift.c::Shift_CalcDownshiftInterruptTorqueCompensationRatio`), count: 3, summary: '' },
  ], subagents: [] }] }] });
  if (!page) return;
  const { ev, rows, size, settled } = page;
  await page.browser.waitFor("document.querySelector('.logh')");
  assert.equal(await page.line(), '做了 5 步，9 秒');
  await ev("document.querySelector('.logh').click()");
  await settled();
  const shown = await rows();
  assert.deepEqual([shown[1], shown[2].split(' | ').at(-1), shown[3], shown[4].split(' | ').at(-1), shown.at(-2).split(' | ').at(-1)], ['ok | 读取函数 | x223Shift_Calc()', '失败', 'why: ' + BAD, '没有执行', '改了画布']);
  assert.deepEqual(await ev("[document.querySelectorAll('.ai-step.lost').length, document.querySelectorAll('.ai-msg img').length, [...document.querySelectorAll('.ai-caveat p')].map(p => p.className), document.querySelectorAll('.box[data-wait]').length]"), [0, 0, ['old'], 1], '只读拦下的修改在等确认的框里，不在这里重复');
  for (const [width, lang] of [[1400, 'zh-CN'], [901, 'ja'], [420, 'en'], [320, 'ja'], [320, 'zh-CN']]) {
    await size(width, 800);
    await ev(`import('/i18n.js').then(m => m.setLang('${lang}'))`);
    await settled();
    await ev("document.querySelector('.logh[aria-expanded=false]')?.click()");
    const wide = await ev("(right => [...document.querySelectorAll('.ai-log *, .ai-caveat *')].filter(el => el.getClientRects().length && el.getBoundingClientRect().right > right + 1).map(el => el.className + ' ' + el.textContent.slice(0, 40)))(document.querySelector('.ai-log').getBoundingClientRect().right)");
    assert.deepEqual([wide, await ev('aiMessages.scrollWidth <= aiMessages.clientWidth + 1')], [[], true], `${width} ${lang}`);
  }
});
