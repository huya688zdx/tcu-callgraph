import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { shiftId, taskId, threeVehicles, toolBench, VEHICLES } from './fixtures/ai-tool-bench.js';

const X = shiftId('x223');
const files = () => ({ ...threeVehicles(),
  // 5ms 任务经函数表到达 Tab_A，10ms 任务直接调用；Tab_Idle 只登记在表里，没有人用那张表。
  'common/tab.c': `extern int g_Slip;
static void Tab_A(void) { g_Slip = 2; }
static void Tab_B(void) {}
static void Tab_Idle(void) {}
static void (* const s_Tab[2])(void) = { Tab_A, Tab_B };
static void (* const s_Idle[1])(void) = { Tab_Idle };
void Task_5ms(void)
{
    s_Tab[g_Slip]();
}
void Task_10ms_Tab(void)
{
    Tab_A();
    Tab_A();
}
static void (*s_Hook)(void);
void Tab_Hook(void)
{
    (*s_Hook)();
}
` });
const tab = name => `common/tab.c::${name}`;

test('完整清单：调用者和被调用者一个不少，候选单独标出，不知道是谁的调用不当成没有', async t => {
  const { post } = await toolBench(t, files());
  const list = async (kind, id) => (await post('/api/ai/list', { kind, id })).json();
  const up = await list('callers', X);
  assert.deepEqual([up.total, up.unknown], [1, []]);
  assert.deepEqual(up.items[0], { id: shiftId('x223', 'Shift_Main'), kind: 'fn', name: 'Shift_Main', tag: 'x223', file: 'vehicle/x223/app/shift.c', lines: [11], cert: 'sure', origin: 'source', periods: [{ task: taskId('x223'), us: 10000, kind: 'task' }] });
  assert.deepEqual((await list('callers', 'common/lib.c::Lib_Sat')).items.map(item => item.tag), VEHICLES);
  const down = await list('callees', 'common/fan.c::Fan_Root');
  assert.deepEqual([down.total, down.items[0].name, down.items[0].file, down.items[0].lines], [8, 'Fan_Leaf0', 'common/fan.c', [11]], '位置是调用发生的地方');

  const a = await list('callers', tab('Tab_A'));
  assert.deepEqual(a.items.map(item => [item.name, item.lines, item.cert, Boolean(item.via)]), [['Task_5ms', [9], 'maybe', true], ['Task_10ms_Tab', [13, 14], 'sure', false]]);
  const calls = await list('callees', tab('Task_5ms'));
  assert.deepEqual(calls.items.map(item => [item.name, item.cert, item.periods.map(period => [period.us, period.maybe === true])]), [['Tab_A', 'maybe', [[5000, true], [10000, false]]], ['Tab_B', 'maybe', [[5000, true]]]], '只经函数表到达的周期写成可能');
  const idle = await list('callers', tab('Tab_Idle'));
  assert.deepEqual([idle.total, idle.unknown.map(item => [item.table, item.file])], [0, [['s_Idle', 'common/tab.c']]]);
  const hook = await list('callees', tab('Tab_Hook'));
  assert.deepEqual([hook.total, hook.unknown.map(({ from, file, line }) => [from, file, line])], [0, [[tab('Tab_Hook'), 'common/tab.c', 19]]]);

  assert.equal((await post('/api/ai/list', { kind: 'callers', id: 'x.c::none' })).status, 404);
  assert.equal((await post('/api/ai/list', { kind: 'nope', id: X })).status, 400);
  assert.equal((await post('/api/ai/list', { kind: 'callers', id: X }, { headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' } })).status, 403);
});

test('读写清单和数字：变量还没分析时先答其余的；通向一个函数的每条任务路径', async t => {
  const { post } = await toolBench(t, files());
  const ask = async body => (await post('/api/ai/list', body)).json();
  const early = await ask({ id: X, counts: ['callers', 'callees', 'uses'] });
  assert.deepEqual([early.counts.callers, early.counts.callees], [{ total: 1, maybe: 0, unknown: 0 }, { total: 1, maybe: 0, unknown: 0 }]);
  assert.deepEqual([early.counts.uses, early.variablesPending], [undefined, true], '没分析到就写明，不写成没有');
  const late = await ask({ id: X, counts: ['uses'], waitVariables: true });
  assert.deepEqual([late.counts.uses.total > 0, late.variablesPending], [true, undefined]);
  const uses = await ask({ kind: 'uses', id: X });
  assert.deepEqual(uses.items.map(item => [item.name, item.write, item.lines]), [['g_Ratio', true, [6]], ['g_Slip', false, [6]], ['g_Ratio', false, [7]]].sort((a, b) => b[1] - a[1] || a[2] - b[2]));
  const access = await ask({ kind: 'access', id: 'var::g_Slip' });
  assert.deepEqual(access.items.filter(item => item.write).map(item => item.name).sort(), ['Input_Update', 'Tab_A']);
  assert.equal((await ask({ id: 'var::g_Slip', counts: ['access'] })).counts.access.total, access.total);

  const paths = await ask({ kind: 'paths', id: 'common/lib.c::Lib_Sat' });
  assert.deepEqual(paths.items.map(item => item.path), VEHICLES.map(v => [taskId(v), shiftId(v, 'Shift_Main'), shiftId(v), 'common/lib.c::Lib_Sat']));
  assert.deepEqual([paths.items[0].cert, paths.items[0].edgeKeys.length, paths.items[0].tag], ['sure', 3, 'x222']);
});

test('追踪和间接调用的步骤写明没有确认的部分：几个只是候选、哪一处不知道是谁、跨周期只是推断', async t => {
  const { run } = await toolBench(t, { ...files(), 'common/race.c': 'extern int g_Slip;\nint Race_Fast(void) { return g_Slip; }\nvoid Task_1ms(void)\n{\n    Race_Fast();\n}\n' });
  const step = async (name, args) => (await run([[name, args]])).events.find(event => event.type === 'tool_end');
  const traced = await step('trace_upstream', { functions: [tab('Tab_A')] });
  assert.deepEqual([traced.callers, traced.uncertain], [2, [{ cert: 'maybe', count: 1, via: ['s_Tab[g_Slip]'] }]]);
  assert.deepEqual([(await step('trace_upstream', { functions: [X] })).callers, (await step('trace_upstream', { functions: [X] })).uncertain], [1, undefined]);
  assert.deepEqual((await step('inspect_indirect_calls', { function: tab('Tab_Hook') })).uncertain, [{ cert: 'unknown', from: tab('Tab_Hook'), file: 'common/tab.c', line: 19, via: ['(*s_Hook)'] }]);
  assert.deepEqual((await step('inspect_dataflow', { target: 'g_Slip' })).uncertain, [{ cert: 'inferred', kind: 'race' }]);
  assert.equal((await step('inspect_dataflow', { target: 'g_Unused' })).uncertain, undefined);
  const { outputs } = await run([['trace_upstream', { functions: [tab('Tab_A')] }]]);
  assert.equal(JSON.stringify(outputs).includes('_step'), false, '给界面的事实不发给模型');
});

test('几百个调用者一次给全，数字和清单一致', async t => {
  const n = 640;
  const { post } = await toolBench(t, { 'lib.c': 'int Lib_Pop(int x) { return x; }\n', 'use.c': Array.from({ length: n }, (_, i) => `void Use_${i}(void) { Lib_Pop(${i}); }`).join('\n') + '\n' });
  const list = await (await post('/api/ai/list', { kind: 'callers', id: 'lib.c::Lib_Pop' })).json();
  assert.deepEqual([list.total, list.items.length, list.truncated], [n, n, undefined]);
  assert.equal((await (await post('/api/ai/list', { id: 'lib.c::Lib_Pop', counts: ['callers'] })).json()).counts.callers.total, n);
});

test('Git 改动的清单不受回答里 200 个的上限限制', async t => {
  const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
  const body = k => Array.from({ length: 230 }, (_, i) => `int Many_${i}(void) { return ${i + k}; }`).join('\n') + '\n';
  const { post } = await toolBench(t, { 'many.c': body(0) }, { prepare: dir => { git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base'); fs.writeFileSync(path.join(dir, 'many.c'), body(1)); } });
  const list = await (await post('/api/ai/list', { kind: 'changes' })).json();
  assert.deepEqual([list.total, list.items.length, list.files, list.items[0].change], [230, 230, 1, 'modified']);
  const none = await toolBench(t, { 'a.c': 'void A(void) {}\n' });
  assert.equal((await (await none.post('/api/ai/list', { kind: 'changes' })).json()).unavailable, true, '不是 Git 工程时写明，而不是写没有改动');
});
