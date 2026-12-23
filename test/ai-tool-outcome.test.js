import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describeCall, toolOutcome } from '../src/core/ai-tool-outcome.js';
import { AGENT_TOOLS, runAiAgent } from '../src/core/ai-agent.js';
import { toolErrorCode } from '../src/core/ai-errors.js';
import { shiftId, taskId, threeVehicles, toolBench, VEHICLES } from './fixtures/ai-tool-bench.js';

const X = shiftId('x223'), TASK = taskId('x223');
const all = (name = 'Shift_Calc') => VEHICLES.map(v => shiftId(v, name));
const FACTS = ['op', 'action', 'ids', 'query', 'names', 'file', 'range', 'outcome', 'count', 'shown', 'total', 'files', 'tables', 'kinds', 'reach',
  'writes', 'reads', 'pending', 'candidates', 'branches', 'parts', 'effect', 'errorCode', 'remark', 'reviewing', 'repeated'];
/** 只留结局字段；error 是给人看的文字，另行断言存在。 */
const factsOf = event => Object.fromEntries(FACTS.filter(key => event[key] !== undefined).map(key => [key, event[key]]));
const ends = events => events.filter(event => event.type === 'tool_end');

/** 每行一次调用和它应有的全部结局字段。每批最多 6 个，合并查询互不影响。 */
async function check(run, rows, options) {
  for (let first = 0; first < rows.length; first += 6) {
    const batch = rows.slice(first, first + 6), { events } = await run(batch.map(([name, args]) => [name, args]), options);
    const done = ends(events);
    assert.equal(done.length, batch.length, JSON.stringify(events.filter(event => event.type === 'error')));
    batch.forEach(([name, args, expected], i) => {
      assert.deepEqual(factsOf(done[i]), { op: name, ids: [], ...expected }, name + ' ' + JSON.stringify(args));
      if (expected.errorCode && expected.outcome !== 'none') assert.ok(done[i].error, name);
      assert.ok(Number.isInteger(done[i].ms));
    });
  }
}
const dup = (names = all()) => ({ outcome: 'dup', count: 3, candidates: names, errorCode: 'ambiguous' });

test('查询类工具：成功、重名、找不到、没有结果、不完整、部分成功都以字段说明', async t => {
  const wide = Array.from({ length: 30 }, (_, i) => i);
  const { run } = await toolBench(t, { ...threeVehicles(), 'common/wide.c': `${wide.map(i => `void Wide_Leaf${i}(void) {}`).join('\n')}\nvoid Wide_Root(void)\n{\n${wide.map(i => `    Wide_Leaf${i}();`).join('\n')}\n}\n` });
  await run([['find_symbols', { query: 'g_Slip', kind: 'var' }]]);
  await check(run, [
    ['read_function', { name: X }, { ids: [X], file: 'vehicle/x223/app/shift.c', range: [4, 8], outcome: 'ok' }],
    ['read_function', { name: 'Lib_Sat' }, { ids: ['common/lib.c::Lib_Sat'], file: 'common/lib.c', range: [1, 4], outcome: 'ok' }],
    ['read_function', { name: 'Shift_Calc' }, { query: 'Shift_Calc', ...dup() }],
    ['read_function', { name: 'Shift_Cal' }, { query: 'Shift_Cal', outcome: 'none', candidates: all(), errorCode: 'notFound' }],
    ['read_function', { names: all() }, { ids: all(), outcome: 'ok', count: 3 }],
    ['read_function', { names: [X, 'Shift_Calc', 'NoSuch_Thing'] }, { ids: [X], query: 'Shift_Calc', file: 'vehicle/x223/app/shift.c', outcome: 'some', count: 1, candidates: all(),
      parts: [{ query: 'Shift_Calc', errorCode: 'ambiguous', candidates: all(), count: 3 }, { query: 'NoSuch_Thing', errorCode: 'notFound' }] }],
    ['read_function', { name: 'Lib_Long' }, { ids: ['common/lib.c::Lib_Long'], file: 'common/lib.c', range: [5, 124], outcome: 'part', shown: 120, total: 304 }],
    ['read_function', {}, { outcome: 'fail', errorCode: 'other' }],

    ['read_source', { file: 'common/lib.c', startLine: 1, endLine: 4 }, { file: 'common/lib.c', range: [1, 4], outcome: 'ok' }],
    ['read_source', { file: 'common/lib.c' }, { file: 'common/lib.c', range: [1, 120], outcome: 'part', shown: 120, total: 308 }],
    ['read_source', { file: 'common/lib.c', startLine: 300, endLine: 900 }, { file: 'common/lib.c', range: [300, 308], outcome: 'ok' }],
    ['read_source', { file: 'secret\\x.c' }, { file: 'secret/x.c', outcome: 'none', errorCode: 'notFound' }],
    ['read_source', { query: 'MARK', limit: 5 }, { op: 'search_source', query: 'MARK', outcome: 'part', count: 61, shown: 5, total: 61 }],
    ['read_source', { query: 'nothing_here' }, { op: 'search_source', query: 'nothing_here', outcome: 'none', count: 0 }],

    ['find_symbols', { query: 'Shift_Calc' }, { query: 'Shift_Calc', outcome: 'ok', count: 3 }],
    ['find_symbols', { query: 'Fan_Leaf', limit: 3 }, { query: 'Fan_Leaf', outcome: 'part', count: 8, shown: 3, total: 8 }],
    ['find_symbols', { query: 'Shift_Calculator' }, { query: 'Shift_Calculator', outcome: 'none', count: 0, candidates: all() }],
    ['find_symbols', {}, { op: 'inspect_canvas', outcome: 'ok', count: 0 }],

    ['trace_upstream', { functions: [X] }, { ids: [X], outcome: 'ok', count: 2, total: 1, reach: [TASK] }],
    ['trace_upstream', { functions: [X], direction: 'down' }, { op: 'trace_downstream', action: 'down', ids: [X], outcome: 'ok', count: 1 }],
    ['trace_upstream', { functions: ['Lib_Sat'], direction: 'both' }, { action: 'both', ids: ['common/lib.c::Lib_Sat'], outcome: 'ok', count: 3, total: 3, reach: VEHICLES.map(taskId) }],
    ['trace_upstream', { functions: ['Shift_Calc'] }, { query: 'Shift_Calc', ...dup() }],
    ['trace_upstream', { functions: [X, 'Zzz_None'] }, { ids: [X], query: 'Zzz_None', outcome: 'some', count: 2, total: 1, reach: [TASK], parts: [{ query: 'Zzz_None', errorCode: 'notFound' }] }],
    ['trace_upstream', { functions: ['Fan_Root'], direction: 'down' }, { op: 'trace_downstream', action: 'down', ids: ['common/fan.c::Fan_Root'], outcome: 'ok', count: 8 }],
    ['trace_upstream', { functions: ['Wide_Root'], direction: 'down' }, { op: 'trace_downstream', action: 'down', ids: ['common/wide.c::Wide_Root'], outcome: 'part', count: 24 }],
    ['trace_upstream', { functions: ['Fan_Root'] }, { ids: ['common/fan.c::Fan_Root'], outcome: 'none', count: 0 }],
    ['trace_upstream', { functions: ['Fan_Leaf0'] }, { ids: ['common/fan.c::Fan_Leaf0'], outcome: 'ok', count: 1 }],

    ['inspect_dataflow', { target: 'g_Slip' }, { ids: ['var::g_Slip'], outcome: 'ok', writes: 1, reads: 3 }],
    ['inspect_dataflow', { target: X }, { ids: [X], outcome: 'ok', writes: 1, reads: 2 }],
    ['inspect_dataflow', { target: 'g_Unused' }, { ids: ['var::g_Unused'], outcome: 'none', writes: 0, reads: 0 }],
    ['inspect_dataflow', { target: 'Input_Update', peer: X }, { ids: ['common/signals.c::Input_Update', X], outcome: 'ok', count: 1 }],
    ['inspect_dataflow', { target: 'Lib_Sat', peer: 'Lib_Long' }, { ids: ['common/lib.c::Lib_Sat', 'common/lib.c::Lib_Long'], outcome: 'none', count: 0 }],
    ['inspect_dataflow', { target: 'Input_Update', peer: 'Shift_Calc' }, { ids: ['common/signals.c::Input_Update'], query: 'Shift_Calc', ...dup() }],

    ['inspect_indirect_calls', { function: 'Disp_Run' }, { ids: ['common/dispatch.c::Disp_Run'], outcome: 'ok', count: 1, tables: 1 }],
    ['inspect_indirect_calls', { table: 's_DispTab' }, { query: 's_DispTab', outcome: 'ok', count: 1, tables: 1 }],
    ['inspect_indirect_calls', { function: 'Lib_Sat' }, { ids: ['common/lib.c::Lib_Sat'], outcome: 'none', count: 0, tables: 0 }],

    ['inspect_build_config', {}, { outcome: 'ok', count: 1 }],
    ['inspect_build_config', { action: 'read', file: 'build/opts.mk' }, { action: 'read', file: 'build/opts.mk', range: [1, 41], outcome: 'ok' }],
    ['inspect_build_config', { action: 'read', file: 'build/opts.mk', query: 'MARK' }, { action: 'read', file: 'build/opts.mk', query: 'MARK', outcome: 'part', count: 40, shown: 30, total: 40 }],
    ['inspect_build_config', { action: 'read', file: 'build/opts.mk', query: 'zzz' }, { action: 'read', file: 'build/opts.mk', query: 'zzz', outcome: 'none', count: 0 }],
    ['inspect_build_config', { action: 'read', file: 'no.mk' }, { action: 'read', file: 'no.mk', outcome: 'none', errorCode: 'notFound' }],

    ['present_logic', { root: X, addToCanvas: false }, { ids: [X], outcome: 'ok', count: 5 }],
    ['present_logic', { root: 'Shift_Calc', addToCanvas: false }, { query: 'Shift_Calc', ...dup(), branches: VEHICLES.map(v => 'vehicle/' + v) }],
    ['canvas_visual', { action: 'highlight', nodeIds: [X, 'Shift_Calc', 'Lib_Sat', 'nope'] }, { action: 'highlight', ids: [X, 'common/lib.c::Lib_Sat'], query: 'Shift_Calc', outcome: 'some', count: 2, candidates: all(),
      parts: [{ query: 'Shift_Calc', errorCode: 'ambiguous', candidates: all(), count: 3 }, { query: 'nope', errorCode: 'notFound' }] }],
    ['canvas_visual', { action: 'clear' }, { action: 'clear', outcome: 'ok' }],
    ['arrange_canvas', { action: 'inspect' }, { op: 'inspect_layout', action: 'inspect', outcome: 'fail', errorCode: 'offCanvas' }],
    ['diagnose_canvas', { check: 'labels' }, { action: 'labels', outcome: 'ok', count: 0 }],
    ['manage_bookmarks', { action: 'list' }, { action: 'list', outcome: 'ok', count: 0 }],
    ['get_git_changes', {}, { outcome: 'fail', errorCode: 'other' }],
    ['no_such_tool', { a: 1 }, { outcome: 'fail', errorCode: 'other' }],
  ]);
  const { events } = await run([['canvas_visual', { action: 'highlight', nodeIds: ['Lib_Sat', 'nope'] }]]);
  assert.deepEqual(events.find(event => event.type === 'canvas_overlay').nodeIds, ['common/lib.c::Lib_Sat', 'nope'], '没有重名的名称换成完整 ID 才能亮起');
});

test('写入类工具：报告画布实际变化，已在画布上的对象不算新增', async t => {
  const { run, srv } = await toolBench(t, threeVehicles());
  const asked = { prompt: '把 x223 的降档链路加入画布' };
  const branches = VEHICLES.map(v => 'vehicle/' + v);
  const one = (name, args, expected, options = asked) => check(run, [[name, args, expected]], options);
  await one('arrange_canvas', { action: 'tidy' }, { action: 'tidy', outcome: 'fail', errorCode: 'offCanvas' });
  await one('add_to_canvas', { functions: ['Shift_Calc'] }, { query: 'Shift_Calc', ...dup(), branches });
  await one('add_to_canvas', { functions: [X] }, { ids: [X], outcome: 'dup', candidates: all(), branches, errorCode: 'ambiguous' }, { prompt: '加入画布' });
  await one('add_to_canvas', { functions: [X] }, { action: 'add', ids: [TASK, X, shiftId('x223', 'Shift_Main')], outcome: 'edit', count: 3, effect: { added: 3, labels: 1 } });
  await one('add_to_canvas', { functions: [X] }, { action: 'add', ids: [X], outcome: 'ok', count: 0 });
  await one('add_to_canvas', { functions: ['Lib_Long', 'Missing_Fn'] }, { action: 'add', ids: ['common/lib.c::Lib_Long'], query: 'Missing_Fn', outcome: 'some', count: 1,
    parts: [{ query: 'Missing_Fn', errorCode: 'notFound' }], effect: { added: 1 } });
  await one('add_to_canvas', { functions: ['Missing_Fn'] }, { query: 'Missing_Fn', outcome: 'none', errorCode: 'notFound' });

  const main = shiftId('x223', 'Shift_Main');
  await one('apply_labels', { items: [{ from: TASK, to: main, preset: 'free', text: '入口' }] }, { ids: [TASK, main], outcome: 'edit', count: 1, kinds: ['free'], effect: { labels: 1 } });
  await one('apply_labels', { items: [{ from: TASK, to: main, preset: 'free', text: '入口' }] }, { ids: [TASK, main], outcome: 'ok', count: 0, kinds: ['free'] });
  await one('apply_labels', { items: [{ from: X, to: TASK, preset: 'task', text: 'TASK:10ms' }] }, { ids: [X, TASK], outcome: 'none', errorCode: 'notFound' });
  const twice = ['Task_10ms', 'Shift_Main'];
  await one('apply_labels', { items: [{ from: twice[0], to: twice[1], preset: 'task', text: 'x' }] }, { query: twice[0], names: twice, outcome: 'dup', errorCode: 'ambiguous',
    candidates: [...VEHICLES.map(taskId), ...all('Shift_Main')], parts: [{ query: twice[0], errorCode: 'ambiguous', candidates: VEHICLES.map(taskId), count: 3 },
      { query: twice[1], errorCode: 'ambiguous', candidates: all('Shift_Main'), count: 3 }] });

  const edge = { from: 'common/dispatch.c::Disp_Run', to: 'common/fan.c::Fan_Root' }, ids = [edge.from, edge.to];
  await one('add_call_edge', { edges: [edge] }, { action: 'add', ids, outcome: 'edit', count: 1, effect: { added: 2, edges: 1 } });
  await one('add_call_edge', { edges: [edge] }, { action: 'add', ids, outcome: 'ok', count: 0 });
  await one('add_call_edge', { edges: [edge], remove: true }, { action: 'remove', ids, outcome: 'edit', count: 1, effect: { edgesRemoved: 1 } });
  await one('add_call_edge', { edges: [edge], remove: true }, { ids, outcome: 'none', errorCode: 'notFound' });
  await one('add_call_edge', { edges: [{ from: edge.from, to: 'Shift_Calc' }] }, { ids: [edge.from], query: 'Shift_Calc', ...dup() });

  await one('arrange_canvas', { action: 'move', moves: [{ id: 'Fan_Leaf3', dx: 300 }] }, { action: 'move', ids: ['common/fan.c::Fan_Leaf3'], query: 'Fan_Leaf3', outcome: 'fail', errorCode: 'offCanvas' });
  await one('arrange_canvas', { action: 'move_group', group: 'no/such', dx: 5 }, { action: 'move_group', query: 'no/such', outcome: 'fail', errorCode: 'offCanvas' });
  const { events } = await run([['arrange_canvas', { action: 'tidy' }], ['arrange_canvas', { action: 'inspect' }], ['arrange_canvas', { action: 'reset' }]], asked);
  const [tidied, inspected, reset] = ends(events);
  assert.equal(tidied.outcome, 'edit');
  assert.equal(tidied.count, 6);
  assert.equal(tidied.effect.moved, 6);
  assert.deepEqual([inspected.op, inspected.outcome, inspected.count], ['inspect_layout', 'ok', 6]);
  assert.deepEqual([reset.outcome, reset.effect], ['edit', { moved: 6 }]);

  await one('present_logic', { root: 'common/fan.c::Fan_Root' }, { ids: ['common/fan.c::Fan_Root'], outcome: 'edit', count: 2, effect: { added: 8 } });
  await one('manage_bookmarks', { action: 'save', name: '降档' }, { action: 'save', query: '降档', outcome: 'edit', effect: { bookmarks: 1 } });
  await one('manage_bookmarks', { action: 'delete', id: 999 }, { action: 'delete', outcome: 'none', errorCode: 'notFound' });
  await one('manage_bookmarks', { action: 'checkpoint', name: '点' }, { action: 'checkpoint', query: '点', outcome: 'ok' });
  await one('remove_from_canvas', { functions: ['Fan_Root', 'Marks_Fn', 'Zzz_None'] }, { ids: ['common/fan.c::Fan_Root'], query: 'Marks_Fn', outcome: 'some', count: 1,
    parts: [{ query: 'Marks_Fn', errorCode: 'offCanvas' }, { query: 'Zzz_None', errorCode: 'notFound' }], effect: { removed: 1 } });
  await one('remove_from_canvas', { functions: ['Marks_Fn'] }, { query: 'Marks_Fn', outcome: 'none', count: 0, remark: '当前画布上没有匹配该条件的函数' });

  // 替换画布同时有新增和移除；报告的数量与页面实际状态一致。
  const { events: replaced } = await run([['add_to_canvas', { functions: ['Lib_Sat'], mode: 'replace', includeTasks: false }]], asked);
  const [end] = ends(replaced), page = await (await fetch(srv.baseUrl + '/api/page')).json();
  assert.deepEqual([end.action, end.outcome, end.ids, end.effect.added], ['replace', 'edit', ['common/lib.c::Lib_Sat'], 1]);
  assert.ok(end.effect.removed > 5);
  assert.deepEqual((page.state || page.page || page).roots, ['common/lib.c::Lib_Sat']);
});

test('没有执行的写入说明原因和原计划的对象', async t => {
  const { run } = await toolBench(t, threeVehicles());
  const planned = [['add_to_canvas', { functions: [X, 'Shift_Calc'] }]], base = { op: 'add_to_canvas', ids: [X], query: 'Shift_Calc', outcome: 'block' };
  for (const [options, errorCode] of [[{ accessMode: 'read' }, 'readOnly'], [{ prompt: '为什么没有加入画布' }, 'noReason'], [{ prompt: '链路少了一段' }, 'noTarget']]) {
    const { events } = await run(planned, options);
    const [end] = ends(events);
    assert.deepEqual(factsOf(end), { ...base, errorCode });
    assert.ok(end.blocked && end.error);
    assert.ok(!events.some(event => event.type === 'changeset'));
  }
});

test('Git 改动：干净、有改动、数量超过一次列出的上限', async t => {
  const files = { ...threeVehicles(), 'many.c': Array.from({ length: 230 }, (_, i) => `int Many_${i}(void) { return ${i}; }`).join('\n') + '\n' };
  const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
  const { run, dir } = await toolBench(t, files, { prepare: root => { git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base'); } });
  const ask = async () => { const { events } = await run([['get_git_changes', { baseRef: 'HEAD', targetRef: 'WORKTREE' }]]); return factsOf(ends(events)[0]); };
  const base = { op: 'get_git_changes', ids: [], query: 'HEAD..WORKTREE' };
  assert.deepEqual(await ask(), { ...base, outcome: 'ok', count: 0, files: 0 });
  fs.writeFileSync(path.join(dir, 'many.c'), files['many.c'].replaceAll('return ', 'return 1 + '));
  assert.deepEqual(await ask(), { ...base, outcome: 'part', count: 230, shown: 200, total: 230, files: 1 });
});

test('分头调查：每一路都带对象、当前步骤和失败原因，结果保持提出时的顺序', async t => {
  const isTrack = body => /子调查|x\d{3} 的读写/.test(JSON.stringify(body.messages.slice(0, 2)));
  const reply = (body, res) => {
    const text = JSON.stringify(body.messages);
    if (!isTrack(body)) return false;
    const vehicle = /x\d{3}(?= 的读写)/.exec(text)[0];
    const send = message => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message }] })); };
    const call = { tool_calls: [{ id: 'c0', type: 'function', function: { name: 'read_function', arguments: JSON.stringify({ name: shiftId(vehicle) }) } }] };
    if (body.messages.at(-1).role !== 'tool') send(call);
    else if (vehicle === 'x251') { res.statusCode = 500; res.end('{"error":{"message":"CUDA out of memory"}}'); }
    else setTimeout(() => send({ content: vehicle + ' 查完' }), vehicle === 'x222' ? 600 : 0);
    return true;
  };
  const { run } = await toolBench(t, threeVehicles(), { reply });
  const tasks = VEHICLES.map(v => ({ title: v + ' 的读写', goal: `核实 ${v} 的读写任务`, seedSymbols: [shiftId(v)] }));
  const { events } = await run([['run_subagent', { tasks }]]);
  const [end] = ends(events), start = events.find(event => event.type === 'tool_start');
  assert.deepEqual(factsOf(end), { op: 'run_subagent', ids: all(), outcome: 'some', count: 2, total: 3 });
  assert.deepEqual(events.filter(event => event.type === 'subagent_start').map(event => [event.callId, event.ids]), all().map(id => [start.callId, [id]]));
  const running = events.find(event => event.type === 'subagent_tool'), progress = events.find(event => event.type === 'subagent_progress');
  assert.deepEqual([running.op, running.ids.length, running.steps], ['read_function', 1, 0]);
  assert.deepEqual([progress.outcome, progress.steps], ['ok', 1]);
  const saved = events.at(-1).subagents;
  assert.deepEqual(saved.map(item => [item.title, item.ok, item.steps, item.errorCode, item.status]),
    [['x222 的读写', true, 1, undefined, undefined], ['x223 的读写', true, 1, undefined, undefined], ['x251 的读写', false, 1, 'transport', 500]]);
  assert.ok(saved.every(item => item.goal && item.callId === start.callId && !item.chains));
  assert.match(saved[2].error, /out of memory/);

  const { events: failed } = await run([['run_subagent', { tasks: tasks.slice(2) }]]);
  assert.deepEqual(factsOf(ends(failed)[0]), { op: 'run_subagent', ids: [shiftId('x251')], outcome: 'fail', count: 0, total: 1, errorCode: 'transport' });
});

test('取消后不再发送事件，已发出的开始事件足以写明停在哪一步', async t => {
  const { post, run, setCalls } = await toolBench(t, threeVehicles(), { reply: body => /悬而未决/.test(JSON.stringify(body.messages.slice(0, 2))) });
  setCalls([['run_subagent', { tasks: [{ title: '悬而未决', goal: '悬而未决', seedSymbols: ['Lib_Sat'] }] }]]);
  const abort = new AbortController(), seen = [];
  const res = await post('/api/ai/chat', { prompt: '请检查' }, { signal: abort.signal });
  await assert.rejects(async () => {
    let text = '';
    for await (const chunk of res.body) {
      text += Buffer.from(chunk).toString();
      if (!text.includes('subagent_start')) continue;
      seen.push(...text.trim().split('\n').map(JSON.parse));
      abort.abort();
    }
  });
  const start = seen.find(event => event.type === 'tool_start');
  assert.deepEqual([start.op, start.ids, start.group, start.access], ['run_subagent', ['common/lib.c::Lib_Sat'], 1, 'read']);
  assert.ok(Math.abs(Date.now() - start.at) < 60_000);
  assert.ok(!seen.some(event => event.type === 'tool_end'));
  assert.equal(ends((await run([['read_function', { name: X }]])).events)[0].outcome, 'ok', '取消不影响下一轮');
  assert.equal(toolOutcome('read_function', { name: X }, { ok: false, error: '已取消', _step: { aborted: true } }).outcome, 'stop');
});

const config = { baseUrl: 'http://mock', model: 'mock', toolMode: 'tools', contextWindow: 32768 };
/** steps 是每一步的工具调用，编号每步都从头开始，和不少本地模型一样。 */
function scripted(steps) {
  let step = 0;
  return async () => {
    const calls = steps[step++];
    return new Response(JSON.stringify({ choices: [{ message: calls ? { tool_calls: calls.map(([name, args], i) => ({ id: 'c' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } })) } : { content: '完' } }] }),
      { headers: { 'content-type': 'application/json' } });
  };
}

test('同一步的调用同组，编号在一轮内不重复；执行端补充的事实不发给模型', async () => {
  const events = [], bodies = [];
  const fetchImpl = scripted([[['find_symbols', { query: 'a' }], ['find_symbols', { query: 'b' }]], [['find_symbols', { query: 'a' }], ['read_function', { name: 'x' }]]]);
  const result = await runAiAgent({ config, prompt: '查', onEvent: event => events.push(event),
    fetchImpl: (url, init) => { bodies.push(init.body); return fetchImpl(); },
    executeTool: async (name, args) => {
      if (name === 'read_function') throw Object.assign(new Error('坏了'), { _step: { errorCode: 'comparison' } });
      return { ok: true, matches: [{ id: 'f.c::' + args.query, name: args.query }], total: 1, _step: { facts: { ids: ['f.c::hidden_fact'] } } };
    } });
  const starts = events.filter(event => event.type === 'tool_start'), done = ends(events);
  assert.deepEqual(starts.map(event => [event.callId, event.group, event.query ?? null]), [['c0', 1, 'a'], ['c1', 1, 'b'], ['c0#2', 2, 'a'], ['c1#2', 2, 'x']]);
  assert.deepEqual(done.map(event => event.callId), starts.map(event => event.callId));
  assert.deepEqual(done.map(event => Boolean(event.repeated)), [false, false, true, false]);
  assert.deepEqual([done[3].outcome, done[3].errorCode, done[3].error], ['fail', 'comparison', '坏了']);
  assert.ok(bodies.length === 3 && !/hidden_fact|\\"_step/.test(bodies.join('')));
  const { arguments: args, ...logged } = result.toolLog[0];
  assert.deepEqual({ type: 'tool_end', ...logged }, done[0], '结束时的记录与逐条事件一致');
});

test('读过的源码没有全部留在摘录里时，不给出 readComplete', async () => {
  const lines = n => Array.from({ length: n }, (_, i) => 'int a' + i + ';').join('\n');
  const runWith = async (steps, output) => (await runAiAgent({ config, prompt: '查', fetchImpl: scripted(steps), executeTool: async name => name === 'run_subagent' ? { ok: true, results: [{ ok: true }] } : output })).readComplete;
  const read = n => ({ ok: true, id: 'a.c::f', file: 'a.c', startLine: 1, endLine: n, source: lines(n) });
  assert.equal(await runWith([[['read_function', { name: 'f' }]]], read(20)), true);
  assert.equal(await runWith([[['read_function', { name: 'f' }]]], read(121)), undefined, '单段最多保存 120 行');
  assert.equal(await runWith([Array.from({ length: 6 }, (_, i) => ['read_function', { name: 'f' + i }]), [['read_function', { name: 'g' }]]], read(5)), undefined, '最多保存 6 段');
  assert.equal(await runWith([[['run_subagent', { tasks: [] }]]], read(5)), undefined, '子调查读过的内容不在摘录里');
  assert.equal(await runWith([], null), true);
});

test('送给模型时被截断的结果标为不完整', async () => {
  const events = [];
  await runAiAgent({ config, prompt: '查', onEvent: event => events.push(event), fetchImpl: scripted([[['find_symbols', { query: 'x' }]], [['find_symbols', { query: 'y' }]]]),
    executeTool: async (name, { query }) => ({ ok: true, total: 1, matches: [{ id: 'a.c::' + query, note: (query === 'x' ? '"truncated":true ' : '') + 'z'.repeat(query === 'x' ? 10 : 90_000) }] }) });
  assert.deepEqual(ends(events).map(event => event.outcome), ['ok', 'part']);
});

test('任意参数和结果都得到有效的结局，ID 不截断、列表不超限', () => {
  const outcomes = new Set(['ok', 'edit', 'dup', 'none', 'part', 'some', 'fail', 'block', 'stop']);
  const junk = [undefined, null, '', 'x', 7, [], [null, 3, {}], {}, { a: 1 }], long = 'd/'.repeat(300) + 'a.c::f';
  const keys = ['name', 'names', 'functions', 'vars', 'edges', 'items', 'groups', 'moves', 'nodes', 'nodeIds', 'edgeKeys', 'tasks', 'target', 'peer', 'root', 'targets', 'query', 'file', 'matches',
    'traces', 'results', 'resolved', 'positions', 'removed', 'ambiguous', 'notFound', 'pathBranches', 'similar', 'counts', 'presentation', '_step', 'changedFiles', 'tables', 'rwPaths', 'error', 'note'];
  for (const { name } of [...AGENT_TOOLS, { name: 'unknown' }]) {
    for (const value of junk) for (const ok of [true, false]) for (const key of keys) {
      const facts = toolOutcome(name, { [key]: value }, { ok, [key]: value }, { access: 'edit' });
      assert.ok(outcomes.has(facts.outcome), name + key);
      assert.ok(Array.isArray(facts.ids));
      assert.doesNotThrow(() => JSON.stringify(facts));
    }
    for (const value of junk) assert.ok(outcomes.has(toolOutcome(name, value, value).outcome));
    const many = Array.from({ length: 50 }, (_, i) => `a.c::f${i}`);
    const facts = describeCall(name, { functions: [long, ...many], names: [long, ...many], nodeIds: [long, ...many], name: long, target: long });
    assert.ok(facts.ids.length <= 16 && !facts.ids.some(id => id.length > 320));
  }
  assert.equal(toolErrorCode('没有登记的报错'), '');
  assert.equal(toolErrorCode('未找到函数：abc'), 'notFound');
});
