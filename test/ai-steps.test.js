import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_TOOLS } from '../src/core/ai-agent.js';
import { describeCall } from '../src/core/ai-tool-outcome.js';
import { ICON_NAMES } from '../web/lib/ai-icons.js';
import { doubtsOf, OUTCOME_ICONS, outcomeWord, plainError, progressOf, reasonsOf, resultOf, settledWords, settleSteps, stepOf, verbOf } from '../web/lib/ai-steps.js';

const A = 'vehicle/x222/app/shift.c::Calc', B = 'vehicle/x223/app/shift.c::Calc', TASK = 'vehicle/x223/os/os.c::Task_10ms';
const tool = (name, outcome, more = {}) => ({ callId: 'c' + (tool.n = (tool.n || 0) + 1), name, op: name, access: 'read', ok: !['fail', 'block', 'dup'].includes(outcome), outcome, ids: [], summary: '摘要', ...more });
const text = (...args) => resultOf(stepOf(tool(...args))).text;

test('每个工具、每种结局都有自己的说法和图形，界面上不出现工具内部的名字', () => {
  for (const { name } of AGENT_TOOLS) {
    if (name === 'ask_user') continue; // 提问结束这一轮，不是步骤
    for (const args of [{}, { query: 'x' }, { direction: 'down' }, { action: 'inspect' }, { action: 'clear' }, { remove: true }]) {
      const verb = verbOf(stepOf({ name, access: 'read', ok: true, outcome: 'ok', ...describeCall(name, args) }));
      assert.ok(verb && !verb.includes('_') && !verb.startsWith('ai.'), `${name} ${JSON.stringify(args)} → ${verb}`);
    }
  }
  for (const [outcome, icon] of Object.entries(OUTCOME_ICONS)) {
    assert.ok(ICON_NAMES.includes(icon), icon);
    assert.ok(!outcomeWord(outcome).startsWith('ai.'), outcome);
  }
  assert.equal(new Set(Object.values(OUTCOME_ICONS)).size, Object.keys(OUTCOME_ICONS).length, '形状各不相同，不靠颜色分辨');
  assert.equal(verbOf(stepOf(tool('some_new_tool', 'ok'))), 'some_new_tool');
});

test('结果一栏：读到哪几行、到哪个任务、几写几读、改了什么；没读全的写明一共多少', () => {
  assert.deepEqual(resultOf(stepOf(tool('read_function', 'ok', { ids: [B], file: 'a.c', range: [14, 31] }))), { text: '14–31 行', to: 'src' });
  assert.equal(text('read_function', 'part', { file: 'a.c', range: [5, 124], shown: 120, total: 304 }), '5–124 行 / 304');
  assert.equal(text('read_function', 'ok', { ids: [A, B], count: 2 }), '2 个函数');
  assert.deepEqual(resultOf(stepOf(tool('trace_upstream', 'ok', { ids: [B], reach: [TASK], count: 4, total: 1 }))), { text: '到 Task_10ms，4 次调用', to: 'fig' });
  assert.equal(text('trace_upstream', 'ok', { ids: [B], reach: [TASK, TASK + '2'], count: 4, total: 12 }), '到 12 个任务');
  assert.equal(text('trace_upstream', 'ok', { ids: [B], count: 3 }), '3 个直接调用者');
  assert.equal(text('inspect_dataflow', 'ok', { ids: ['var::g'], writes: 3, reads: 4 }), '3 写 4 读');
  assert.equal(text('read_source', 'part', { op: 'search_source', query: 'g_', shown: 25, total: 63, count: 63 }), '只读了前 25 处，共 63 处');
  assert.equal(text('get_git_changes', 'ok', { count: 0 }), '没有改动');
  assert.equal(text('get_git_changes', 'part', { count: 3, files: 2, pending: true }), '还在分析');
  assert.equal(text('add_to_canvas', 'edit', { access: 'edit', count: 3, effect: { added: 3, labels: 1 } }), '加入 3 个、1 条标签');
  assert.equal(text('add_to_canvas', 'ok', { access: 'edit', count: 0 }), '已经在画布上', '没有 effect 就是没有变化，不能写成改了画布');
  assert.equal(text('add_to_canvas', 'dup', { access: 'edit', branches: ['vehicle/x222', 'vehicle/x223'] }), '要先选车型');
  assert.equal(text('arrange_canvas', 'fail', { access: 'edit', errorCode: 'offCanvas' }), '画布上没有');
  assert.equal(resultOf(stepOf(tool('run_subagent', 'run')), [{ running: true }, { running: false, ok: true }]).text, '1/2 路');
  assert.equal(resultOf(stepOf(tool('run_subagent', 'some')), [{ ok: false }, { ok: true }]).text, '1/2 路完成');
});

test('旧对话的步骤：只写确定的，截断的编号不用，不猜数量', () => {
  const old = more => stepOf({ name: 'read_function', ok: true, summary: '读取了 3 个函数', ...more });
  assert.deepEqual(old({ target: `${A} · ${B}` }).ids, [A, B]);
  const cut = `${A} · vehicle/x223/app/shift_ctrl_with_a_long_name.c::Shift_CalcDownshiftInterruptTorqueCompensationRatio`.slice(0, 100);
  assert.deepEqual(old({ target: cut }).ids, [A], '顶到长度上限的最后一个是半截');
  assert.deepEqual([old({ target: 'move' }).query, old({ target: 'read · build/opts.mk' }).file, old({ target: 'Shift_Calc' }).query], [undefined, 'build/opts.mk', 'Shift_Calc']);
  assert.deepEqual([old({}).outcome, old({ access: 'edit' }).outcome, old({ ok: false }).outcome, old({ ok: false, blocked: true }).outcome], ['ok', 'edit', 'fail', 'block']);
  assert.equal(resultOf(old({ target: A })).text, '');
  assert.deepEqual(reasonsOf(old({ ok: false, summary: '失败：画布上没有' })), [{ text: '画布上没有' }], '结果一栏已经写了失败');
  assert.equal(doubtsOf([old({ ok: false, target: A })])[0].kind, 'old', '不知道后面补上没有，不用红色');
  assert.deepEqual([stepOf({ note: '先看一眼' }).kind, stepOf({ fallback: '换了方式' }).kind], ['note', 'fallback']);
});

test('原因：重名列出候选，没找到给最接近的，逐个名字说明；模型报错说成人话', () => {
  const [dup] = reasonsOf(stepOf(tool('read_function', 'dup', { query: 'Calc', count: 3, candidates: [A, B], errorCode: 'ambiguous', fixedBy: 'c9' })));
  assert.deepEqual([dup.text, dup.candidates, dup.tail], ['“Calc”有 3 个同名定义：', [A, B], ' 后面已经查到。']);
  assert.match(reasonsOf(stepOf(tool('find_symbols', 'none', { query: 'Cal', candidates: [A], ok: true })))[0].text, /最接近的是/);
  assert.deepEqual(reasonsOf(stepOf(tool('find_symbols', 'none', { query: 'Cal', count: 0 }))), [], '搜了没有结果，结果一栏已经写明');
  assert.deepEqual(reasonsOf(stepOf(tool('read_function', 'some', { ids: [A], parts: [{ query: 'Calc', errorCode: 'ambiguous', candidates: [A, B], count: 3 }, { query: 'Nope', errorCode: 'notFound' }] }))).map(reason => reason.text),
    ['“Calc”有 3 个同名定义：', '工程里没有“Nope”。']);
  assert.match(reasonsOf(stepOf(tool('add_to_canvas', 'dup', { branches: ['vehicle/x222', 'vehicle/x251'] })))[0].text, /x222、x251/);
  assert.equal(reasonsOf(stepOf(tool('run_subagent', 'some')), [{ title: 'x251', ok: false, error: '模型接口报错（500）：model runner: out of memory', status: 500 }])[0].text, 'x251 没有查成：模型显存不足（500）');
  assert.deepEqual([plainError('HTTP 503 loading'), plainError('fetch failed'), plainError('参数  不对')], ['模型服务正在重新加载或太忙（503）', '连不上模型服务', '参数 不对']);
});

test('后面补上了的不再算问题：读到候选、同一查询成功、直接补查了失败的那一路', () => {
  const steps = [tool('read_function', 'dup', { query: 'Calc', candidates: [A, B] }), tool('trace_upstream', 'fail', { ids: [B] }), tool('inspect_dataflow', 'fail', { ids: ['var::g'] }),
    tool('run_subagent', 'some'), { note: '改用完整路径' }, tool('read_function', 'ok', { ids: [B] }), tool('trace_upstream', 'ok', { ids: [B], count: 1 })];
  const subs = [{ callId: steps[3].callId, title: 'x222', ok: false, ids: [A] }, { callId: steps[3].callId, title: 'x223', ok: false, ids: [B], error: '超时' }];
  settleSteps(steps, subs);
  assert.deepEqual(steps.map(step => step.fixedBy), [steps[5].callId, steps[6].callId, undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual(subs.map(sub => sub.fixedBy), [undefined, steps[5].callId], '只有 x223 后面查到了，x222 还缺着');
  // 读过这个函数不等于追踪过它的上游：别的做法不算补上。
  const other = [tool('trace_upstream', 'fail', { ids: [B] }), tool('read_function', 'ok', { ids: [B] })];
  settleSteps(other);
  assert.equal(other[0].fixedBy, undefined);
  // 分两段读完同一个文件。
  const halves = [tool('read_source', 'part', { file: 'a.c', range: [1, 120], shown: 120, total: 308 }), tool('read_source', 'ok', { file: 'a.c', range: [121, 308] })];
  settleSteps(halves);
  assert.equal(halves[0].fixedBy, halves[1].callId);
});

test('结论下面只写影响结论的：失败在前，补上了的、搜了没有结果的不写', () => {
  const doubts = doubtsOf([
    tool('read_source', 'part', { op: 'search_source', query: 'g_Clutch_', shown: 25, total: 63 }), tool('read_function', 'dup', { query: 'Calc', candidates: [A], fixedBy: 'c1' }),
    tool('find_symbols', 'none', { query: 'Nope' }), tool('trace_upstream', 'fail', { ids: [B], error: '30 秒内没有返回' }), tool('add_to_canvas', 'block', { access: 'edit', ids: [B], error: '现在是只读' }), tool('read_function', 'ok', { ids: [B] }),
  ].map(stepOf), [{ title: 'x251 的读写任务', ok: false, error: 'out of memory' }, { title: 'x222', ok: false, fixedBy: 'c3' }]);
  assert.deepEqual(doubts.map(({ kind, title, text: why }) => [kind, title, why]), [
    ['fail', '追踪上游 Calc 没有成功。', '30 秒内没有返回'], ['fail', 'x251 的读写任务 没有查成。', '模型显存不足'],
    ['block', '加入画布 Calc 没有执行。', '现在是只读'], ['doubt', '没有读全。', '搜索源码 g_Clutch_ 只读了前 25 处，共 63 处'],
  ]);
});

test('没有确认的写明白：不知道是谁的调用、几个候选、说到风险时才提醒是推断；同一处只写一次', () => {
  const site = { cert: 'unknown', from: A, file: 'a.c', line: 9, via: ['s_Hook'] };
  const steps = [tool('trace_upstream', 'ok', { ids: [B], uncertain: [site, { cert: 'maybe', count: 12, via: ['s_Tab[i]', 's_Two[i]'] }] }), tool('inspect_indirect_calls', 'ok', { ids: [B], uncertain: [site] }), tool('inspect_dataflow', 'ok', { ids: ['var::g'], uncertain: [{ cert: 'inferred', kind: 'race' }] }),
    tool('trace_upstream', 'fail', { ids: [A, B], error: '超时' })].map(stepOf);
  const plain = doubtsOf(steps, [], { tagOf: () => 'x251' });
  assert.deepEqual(plain.map(item => [item.kind, item.title]), [['fail', 'x251 没有查完。'], ['doubt', '1 处调用没有确认。'], ['doubt', '12 个只是候选。']]);
  assert.deepEqual(plain[1].parts, [{ id: A }, ' 在 ', { file: 'a.c', line: 9 }, ' 调用 ', { code: 's_Hook' }, '，源码里没有找到登记的是哪个函数，这一处没有算进来。']);
  assert.deepEqual([plain[0].action.tag, plain[2].action], ['x251', { list: B, n: 12 }]);
  assert.equal(doubtsOf(steps, [], { about: '有跨周期风险吗' }).at(-1).title, '这个风险是推断的。');
  assert.equal(doubtsOf(steps)[0].title, '追踪上游 2 个函数和变量 没有成功。', '不属于同一款车时照样说是哪一步');
  assert.deepEqual(settledWords([tool('read_source', 'fail', { fixedBy: 'c1' }), tool('find_symbols', 'none', { query: 'x' }), tool('find_symbols', 'none', { query: 'y', fixedBy: 'c2' }), tool('read_function', 'fail')].map(stepOf)), ['1 步没成功，后面已补上', '1 次搜索没有结果']);
  assert.deepEqual(progressOf([tool('read_source', 'run')].map(stepOf)), { found: '', failed: null });
});
