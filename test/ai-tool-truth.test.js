import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { toolBench } from './fixtures/ai-tool-bench.mjs';
import { mergeChats } from '../src/core/ai-chats.js';
import { competingBranches, variantBranchOf } from '../src/core/ai-variants.js';
import { outlineFunctions } from '../src/core/function-outline.js';
import { renderToolOutput } from '../src/core/ai-tool-view.js';
import { excerpt, searchSources } from '../src/core/ai-source-search.js';
import { readBuildConfigFile } from '../src/core/build-inspect.js';

const range = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const define = (name, body = '', type = 'void') => `${type} ${name}(void)\n{\n${body && `    ${body}\n`}}\n`;
const base = id => String(id).split('::').pop();
const gitIn = dir => (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]).toString();
const commitAll = dir => { const git = gitIn(dir); git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'init'); };

// 每个数量都已知的小工程：70 个调用者、45 个被调用者、60 个写入者和 60 个读取者。
const large = {
  'lib.c': 'int Lib_Sat(int x)\n{\n    return x;\n}\n',
  'users.c': 'int Lib_Sat(int x);\n' + range(70, i => define(`User_${i}`, `Lib_Sat(${i});`)).join(''),
  'big.c': range(45, i => define(`Leaf_${i}`)).join('') + `void Big(void)\n{\n${range(45, i => `    Leaf_${i}();\n`).join('')}}\n`,
  'hot.c': 'int g_Hot;\n' + range(60, i => define(`HotW_${i}`, `g_Hot = ${i};`)).join('') + range(60, i => define(`HotR_${i}`, 'return g_Hot;', 'int')).join(''),
  'sig.c': range(40, i => `int g_Sig${i};\n`).join('') + `void Sig_All(void)\n{\n${range(40, i => `    g_Sig${i} = 1;\n`).join('')}}\n`,
  'task.c': 'void Big(void);\nvoid Task_10ms(void)\n{\n    Big();\n}\n',
  'table.c': 'typedef void (*FP)(void);\n' + range(70, i => `static ${define(`Slot_${i}`)}`).join('') +
    `static const FP kBig[70] = {\n${range(70, i => `    Slot_${i}`).join(',\n')}\n};\nvoid Task_20ms(int i)\n{\n    kBig[i]();\n}\n` +
    'static FP s_cb;\nvoid Cb_Register(FP f)\n{\n    s_cb = f;\n}\nstatic void My_Callback(void)\n{\n}\nvoid Cb_Setup(void)\n{\n    Cb_Register(My_Callback);\n}\n' +
    'void Cb_Fire(void)\n{\n    s_cb();\n}\nvoid Cb_Param(FP f)\n{\n    f();\n}\n',
};

test('查询结果没有列全时写明数量，并能用 offset 取得其余部分', async t => {
  const { run, one, runSteps } = await toolBench(t, large, { config: { contextWindow: 131072 } });
  await one('find_symbols', { query: 'g_Hot', kind: 'var' });
  const { outputs: [callers, callees, big, flow, written], summaries } = await run([
    ['trace_upstream', { functions: ['Lib_Sat'] }], ['trace_upstream', { functions: ['Big'], direction: 'down' }], ['read_function', { name: 'Big' }],
    ['inspect_dataflow', { target: 'g_Hot' }], ['inspect_dataflow', { target: 'Sig_All' }],
  ], { language: 'en' });
  assert.equal(callers.traces[0].callerCount, 70);
  assert.equal(callers.traces[0].directCallers.length, 70);
  assert.deepEqual([callees.traces[0].calleeCount, callees.traces[0].directCallees.length], [45, 45]);
  assert.equal(callees.traces[0].downstreamPathsTruncated, true);
  assert.deepEqual([callees.traces[0].totalTasks, callees.traces[0].upstreamTasks], [undefined, undefined], '只查下游时不能说上游没有入口');
  assert.deepEqual([big.calls.length, big.truncated], [45, false]);
  assert.deepEqual([flow.writerCount, flow.readerCount, flow.writers.length, flow.readers.length], [60, 60, 60, 60]);
  assert.equal(flow.writers.find(item => item.id === 'hot.c::HotW_3').line, 16);
  assert.deepEqual([written.writeCount, written.writes.length, written.writes[0]], [40, 40, { id: 'var::g_Sig0', otherReaders: 0 }], '没人读的变量也要列出');
  assert.match(summaries[0], /Direct callers: 70/);
  assert.match(summaries[3], /writers: 60, readers: 60/);

  // 窗口小时由整理模块截断，省略数加上已列出的数量仍等于总数，offset 接着取。
  const small = await toolBench(t, { 'lib.c': large['lib.c'], 'users.c': 'int Lib_Sat(int x);\n' + range(320, i => define(`User_With_A_Rather_Long_Name_${i}`, `Lib_Sat(${i});`)).join('') });
  const seen = [];
  for (let offset = 0, guard = 0; guard < 20; guard++) {
    const { traces: [trace], more } = await small.one('trace_upstream', { functions: ['Lib_Sat'], offset });
    seen.push(...trace.directCallers.map(item => item.from));
    offset += trace.directCallers.length;
    assert.equal(offset + (trace.directCallersOmitted || 0), 320);
    if (!trace.directCallersOmitted) break;
    if (trace.directCallers.length < 100) assert.match(more, /offset/);
  }
  assert.equal(new Set(seen).size, 320);
});

test('一次给出的名字、连线和子调查没有处理完时逐个列出', async t => {
  const { run, one } = await toolBench(t, large, { config: { contextWindow: 131072 } });
  const { outputs: [read, traced, edges, sub] } = await run([
    ['read_function', { names: range(9, i => `User_${i}`) }], ['trace_upstream', { functions: range(23, i => `User_${i}`) }],
    ['add_call_edge', { edges: range(45, i => ({ from: 'Cb_Fire', to: `User_${i}` })), addToCanvas: false }],
    ['run_subagent', { tasks: range(5, i => ({ title: 'T' + i, goal: 'g' })) }],
  ], { prompt: '请补全这些连线' });
  assert.deepEqual([read.items.length, read.notRead.map(base)], [6, ['User_6', 'User_7', 'User_8']]);
  assert.deepEqual([traced.traces.length, traced.functions.length, traced.notTraced.map(base)], [20, 20, ['User_20', 'User_21', 'User_22']]);
  assert.equal(edges.addedCount, 45);
  assert.deepEqual([sub.count, sub.notRun], [3, ['T3', 'T4']]);

  const { outputs: [removed, absent], summaries } = await run([
    ['add_call_edge', { edges: [{ from: 'Cb_Fire', to: 'User_0' }, { from: 'Big', to: 'User_1' }], remove: true }],
    ['add_call_edge', { edges: [{ from: 'Big', to: 'User_1' }], remove: true }],
  ], { prompt: '请删除这些连线', language: 'en' });
  assert.deepEqual([removed.removedCount, removed.edges.length, removed.notRemoved], [1, 1, [{ from: 'big.c::Big', to: 'users.c::User_1' }]]);
  assert.equal(absent.ok, false);
  assert.match(summaries[0], /: 1/);
  assert.equal((await one('trace_upstream', { functions: ['User_0'] })).traces[0].callerCount, 0);
});

test('指针表和回调：没有连线的调用点照样说明，不会得出「没有调用者」', async t => {
  const { run, one } = await toolBench(t, large, { config: { contextWindow: 131072 } });
  await one('find_symbols', { query: 'g_Hot', kind: 'var' });
  const { outputs: [linked, table, found, callback, fire, param, absent, noTable] } = await run([
    ['trace_upstream', { functions: ['Slot_3'] }], ['trace_upstream', { functions: ['Slot_69'] }], ['find_symbols', { query: 'Slot_69' }],
    ['trace_upstream', { functions: ['My_Callback'] }], ['inspect_indirect_calls', { function: 'Cb_Fire' }], ['inspect_indirect_calls', { function: 'Cb_Param' }],
    ['inspect_indirect_calls', { function: 'Nope_Fn' }], ['inspect_indirect_calls', { table: 'kNope' }],
  ]);
  assert.equal(linked.traces[0].callerCount, 1);
  assert.equal(linked.traces[0].tableCallers, undefined);
  const [slot] = table.traces;
  assert.deepEqual(slot.tableCallers.map(item => [base(item.from), item.table]), [['Task_20ms', 'kBig']]);
  assert.equal(slot.totalTasks, 1);
  assert.deepEqual(slot.chains[0].path.map(base), ['Task_20ms', 'Slot_69']);
  assert.equal(found.matches[0].tableCallers, 1);
  assert.match(callback.traces[0].mentions[0].text, /Cb_Register\(My_Callback\)/);
  assert.deepEqual([fire.indirectCalls[0].resolution, fire.indirectCalls[0].through], ['unresolved', 'variable']);
  assert.deepEqual([param.indirectCalls[0].resolution, param.indirectCalls[0].through], ['unresolved', 'parameter']);
  assert.deepEqual([absent.ok, noTable.ok], [false, false]);
});

test('「没有找到」只在真的查过之后才说', async t => {
  const { run } = await toolBench(t, { 'vehicle/Z144/cal.c': define('Cal_Get'), 'vehicle/Z155/cal.c': define('Cal_Get'), 'main.c': 'int tab[] = { 1, 2, };\nvoid Foo(void) {}\n',
    'wide.c': `int a; /* ${'x'.repeat(320)} NEEDLE_AT_END */\n`, 'long.c': range(300, i => `int v${i};`).join('\n') + '\n' });
  const { outputs: [byVehicle, noFile, noPath, exact, wide, part, tail] } = await run([
    ['read_source', { query: 'Cal_Get', paths: ['Z144'] }], ['read_source', { file: 'mian.c', query: 'Foo' }], ['read_source', { query: 'Foo', paths: ['nowhere'] }],
    ['read_source', { query: '2, }' }], ['read_source', { query: 'NEEDLE_AT_END' }], ['read_source', { file: 'long.c', startLine: 1, endLine: 300 }], ['read_source', { file: 'long.c', startLine: 290, endLine: 400 }],
  ]);
  assert.deepEqual(byVehicle.matches.map(match => match.file), ['vehicle/Z144/cal.c']);
  assert.deepEqual([noFile.ok, noPath.ok], [false, false]);
  assert.equal(exact.total, 1);
  assert.match(wide.matches[0].text, /^….*NEEDLE_AT_END \*\/$/);
  assert.match(wide.matches[0].context, /NEEDLE_AT_END/);
  assert.deepEqual([part.endLine, part.truncated, tail.endLine, tail.truncated], [200, true, 300, false]);
});

test('源码在扫描后改过：按当前文件定位函数，不会把别的代码当成它', async t => {
  const original = '\nstatic int s_Local(int x)\n{\n    return x + 1;\n}\nint Pub_B(void)\n{\n    return s_Local(2);\n}\n' + define('Gone_Fn');
  const { write, one, runSteps } = await toolBench(t, { 'b.c': original, 'a.c': define('Pub_A') });
  assert.equal((await one('read_function', { name: 'Pub_B' })).editedAfterScan, undefined);
  await sleep(20);
  write({ 'b.c': '/* 新增 */\nint New_Fn(void)\n{\n    return 7;\n}\n' + original.replace('s_Local(2)', 'New_Fn()').replace(define('Gone_Fn'), '') });
  const read = await one('read_function', { name: 'Pub_B' });
  assert.deepEqual([read.startLine, read.endLine, read.source], [11, 14, 'int Pub_B(void)\n{\n    return New_Fn();\n}']);
  assert.match(read.editedAfterScan, /扫描后改过/);
  const gone = await one('read_function', { name: 'Gone_Fn' });
  assert.equal(gone.ok, false);
  assert.match(gone.error, /b\.c 在扫描后改过，当前文件里找不到 Gone_Fn/);
  const batch = await one('read_function', { names: ['Gone_Fn', 'Pub_A'] });
  assert.deepEqual(batch.items.map(item => item.ok), [false, true]);
  const found = await one('find_symbols', { query: 'New_Fn' });
  assert.deepEqual([found.total, found.notScannedYet], [0, [{ id: 'b.c::New_Fn', name: 'New_Fn', file: 'b.c', line: 2 }]]);
  const same = [['read_source', { file: 'a.c', startLine: 1, endLine: 2 }]];
  const { outputs } = await runSteps([same, same, () => { write({ 'a.c': '/* X */\n' + define('Pub_A') }); return same; }]);
  assert.deepEqual(outputs.map(output => output.repeated ? '重复' : output.source.split('\n')[0]), ['void Pub_A(void)', '重复', '/* X */']);
});

test('读单个文件时每次都检查真实路径', { skip: process.platform === 'win32' && '需要创建符号链接的权限' }, async t => {
  const { dir, write, runSteps } = await toolBench(t, { 'later.c': define('later_fn') });
  const outside = dir + '-outside.c';
  fs.writeFileSync(outside, 'int SECRET_OUTSIDE;\n');
  t.after(() => fs.rmSync(outside, { force: true }));
  const { outputs } = await runSteps([[['read_source', { file: 'later.c' }], ['read_source', { query: 'later_fn' }]], () => {
    fs.rmSync(path.join(dir, 'later.c'));
    fs.symlinkSync(outside, path.join(dir, 'later.c'));
    return [['read_source', { file: 'later.c', startLine: 1, endLine: 2 }], ['read_source', { query: 'SECRET' }], ['read_function', { name: 'later_fn' }]];
  }]);
  assert.equal(outputs[0].ok, true);
  assert.doesNotMatch(JSON.stringify(outputs.slice(2)), /SECRET_OUTSIDE;/);
  assert.equal(outputs[2].ok, false);
  void write;
});

test('Git 初步结果只比较改动文件的函数定义，不受行号移动影响', async t => {
  const defs = range(6, i => define(`Fn_${i}`, `work(${i});`));
  const bench = await toolBench(t, { 'shift.c': defs.join(''), 'gone.c': define('Old_Fn'), 'far.c': define('Far_Fn') }, { prepare: commitAll });
  const { quickGitSources } = await import('../src/core/git-compare.js');
  const next = [...defs];
  next[4] = next[4].replace('work(4)', 'work(40)');
  next.splice(2, 1);
  bench.write({ 'shift.c': '/* note */\n'.repeat(40) + next.join('') + define('Brand_New'), 'new.c': define('Untracked_Fn') });
  fs.rmSync(path.join(bench.dir, 'gone.c'));
  const files = await quickGitSources(bench.dir);
  const changes = files.flatMap(({ file, before, after }) => {
    const [old, now] = [before, after].map(source => source ? outlineFunctions(source.toString(), file) : new Map());
    return [...[...now].filter(([name, fn]) => old.get(name)?.value !== fn.value).map(([name]) => [name, old.has(name) ? 'modified' : 'added']),
      ...[...old.keys()].filter(name => !now.has(name)).map(name => [name, 'deleted'])];
  }).sort();
  const expected = [['Brand_New', 'added'], ['Fn_2', 'deleted'], ['Fn_4', 'modified'], ['Old_Fn', 'deleted'], ['Untracked_Fn', 'added']];
  assert.deepEqual(changes, expected);
  // 完整比较给出同样的结论。
  const exact = await bench.one('get_git_changes', {});
  assert.deepEqual(exact.changedFunctions.map(fn => [fn.name, fn.change]).sort(), expected);
  assert.deepEqual(exact.totals, { files: 3, functions: 5, vars: 0 });
});

test('改动函数很多时：摘要写真实数量，入图说明哪些没有加入', async t => {
  const names = range(85, i => `Chg_${i}`), source = value => names.map((name, i) => define(name, `int x = ${i + value}; (void)x;`)).join('');
  const { dir, write, run, get } = await toolBench(t, { 'chg.c': source(0) }, { prepare: commitAll, config: { contextWindow: 131072 } });
  write({ 'chg.c': source(1000) });
  const { outputs: [changes], summaries } = await run([['get_git_changes', {}]], { language: 'en' });
  assert.deepEqual([changes.totals.functions, changes.changedFunctions.length + (changes.changedFunctionsOmitted || 0)], [85, 85]);
  assert.match(summaries[0], /Changed functions: 85/);
  const shown = async () => { const { page } = await get('/api/page?saved=1'); return new Set([...page.roots, ...page.expansions.map(item => item.root)]); };
  const { outputs: [added], summaries: [summary] } = await run([['add_to_canvas', { fromGit: true, splitByGroup: false, includeAllBranches: true, includeTasks: false }]], { prompt: '请把改动加入画布', language: 'en' });
  assert.deepEqual([added.addedCount, added.notAdded.length, (await shown()).size], [80, 5, 80]);
  assert.match(summary, /Added to canvas \(80 items.*80 total.*Over the limit, not added: 5/);
  const { outputs: [explicit] } = await run([['add_to_canvas', { functions: names, includeTasks: false, mode: 'replace' }]], { prompt: '请把函数加入画布' });
  const onCanvas = await shown();
  assert.deepEqual(new Set([...onCanvas, ...explicit.notAdded].map(base)), new Set(names));
  const { outputs: [rest] } = await run([['add_to_canvas', { functions: explicit.notAdded, includeTasks: false, mode: 'add' }]], { prompt: '请把其余函数加入画布' });
  assert.equal(rest.notAdded, undefined);
  assert.equal((await shown()).size, 85);
  // 自动分组时，互不相关的改动各成书签，全部有着落。
  const { outputs: [split] } = await run([['add_to_canvas', { fromGit: true, includeTasks: false }]], { prompt: '请把改动加入画布' });
  assert.equal(split.notAdded, undefined, JSON.stringify(split.notAdded));
  assert.equal(split.bookmarks.length, 85);
  void dir;
});

const twins = Object.fromEntries(['Z144', 'Z155'].flatMap(name => [[`vehicle/${name}/calib/cal.c`, define('Cal_Get')],
  [`vehicle/${name}/app/veh.c`, `void Cal_Get(void);\nvoid Shared_Lib(void);\nvoid Veh_Main(void)\n{\n    Cal_Get();\n    Shared_Lib();\n}\n`]]));

test('移除同名函数前先确认是哪一个，名字不对或移除变量时如实说明', async t => {
  const { run, get } = await toolBench(t, { ...twins, 'common/shared.c': define('Shared_Lib', 'g_Shared = 1;').replace('void', 'int g_Shared;\nvoid') });
  const edit = { prompt: '请修改画布' };
  await run([['add_to_canvas', { functions: Object.keys(twins).filter(file => file.includes('calib')).map(file => file + '::Cal_Get').concat('Shared_Lib'), vars: ['g_Shared'], includeAllBranches: true, includeTasks: false }]], edit);
  const before = (await get('/api/page?saved=1')).page;
  const { outputs: [twice, typo] } = await run([['remove_from_canvas', { functions: ['Cal_Get'] }], ['remove_from_canvas', { functions: ['Typo_Name'] }]], edit);
  assert.deepEqual([twice.ok, twice.needsVehicleChoice, twice.ambiguous[0].candidates.length], [false, true, 2]);
  assert.deepEqual([typo.removedCount, typo.notFound], [0, ['Typo_Name']]);
  assert.deepEqual((await get('/api/page?saved=1')).page.expansions, before.expansions);
  const { outputs: [removed] } = await run([['remove_from_canvas', { functions: ['vehicle/Z144/calib/cal.c::Cal_Get', 'g_Shared', 'Nope'] }]], edit);
  assert.deepEqual([removed.removedCount, removed.removed.sort(), removed.notFound], [2, ['var::g_Shared', 'vehicle/Z144/calib/cal.c::Cal_Get'], ['Nope']]);
  assert.deepEqual((await get('/api/page?saved=1')).page.vars, []);
  // 画布上只剩一个 Cal_Get，短名就不再有歧义。
  assert.equal((await run([['remove_from_canvas', { functions: ['Cal_Get'] }]], edit)).outputs[0].removedCount, 1);
});

test('只在调用者分属不同车型时询问，普通模块目录不算车型', async t => {
  const { run } = await toolBench(t, { ...twins, 'common/shared.c': define('Shared_Lib'), 'app/s.c': define('Plain_Fn'),
    'bsw/d.c': 'void Plain_Fn(void);\n' + define('Diag_Caller', 'Plain_Fn();'), 'os/o.c': 'void Plain_Fn(void);\n' + define('Task_5ms', 'Plain_Fn();') });
  const { outputs: [plain, shared, traced, picked] } = await run([
    ['add_to_canvas', { functions: ['Plain_Fn'] }], ['add_to_canvas', { functions: ['Shared_Lib'] }], ['trace_upstream', { functions: ['Shared_Lib'] }],
    ['add_to_canvas', { functions: ['Shared_Lib'], includePaths: ['Z144'], mode: 'replace' }],
  ], { prompt: '请把函数加入画布' });
  assert.equal(plain.ok, true, plain.error);
  const branches = ['vehicle/Z144', 'vehicle/Z155'];
  assert.deepEqual([shared.needsVehicleChoice, shared.pathBranches.map(branch => branch.prefix).sort()], [true, branches]);
  assert.deepEqual(traced.pathBranches.map(branch => branch.prefix).sort(), branches);
  assert.ok(picked.ok && picked.roots.every(id => !id.includes('Z155')), JSON.stringify(picked));

  const model = files => ({ files: files.map(rel => ({ rel })), _index: {} });
  const branchesOf = files => { const m = model(files); return [...competingBranches(files.map(file => variantBranchOf(m, file)).filter(Boolean))].sort(); };
  assert.deepEqual(branchesOf(['src/z144/a.c', 'src/z145/b.c', 'src/common/c.c']), ['src/z144', 'src/z145']);
  assert.deepEqual(branchesOf(['p/left/x/a.c', 'p/left/b.c', 'p/right/x/a.c', 'p/right/b.c', 'p/lib/z.c']), ['p/left', 'p/right'], '相同的文件结构');
  assert.deepEqual(branchesOf(['bsw/can/init.c', 'bsw/can/can_drv.c', 'bsw/lin/init.c', 'bsw/lin/lin_drv.c', 'sched/10ms/a.c', 'sched/100ms/b.c']), []);
  assert.deepEqual(branchesOf(['vehicle/Z144/a.c', 'board/rh850/b.c']), [], '不同层的目录不构成选择');
});

test('隐藏的函数在各项查询里都查得到并注明，不会说成不存在', async t => {
  const { run, post, get } = await toolBench(t, { 'a.c': 'int g_V;\nstatic void s_Local(void)\n{\n}\nvoid Pub_A(void)\n{\n    s_Local();\n    g_V = 1;\n}\nvoid Task_10ms(void)\n{\n    Pub_A();\n}\nvoid Reader(void)\n{\n    int x = g_V; (void)x;\n}\n' });
  const id = 'a.c::Pub_A';
  assert.ok((await (await post('/api/delete', { nodes: [id] })).json()).ok);
  const { outputs: [found, read, traced, down, flow, added], changeset } = await run([
    ['find_symbols', { query: 'Pub_A' }], ['read_function', { name: 'Pub_A' }], ['trace_upstream', { functions: ['s_Local'] }],
    ['trace_upstream', { functions: ['Task_10ms'], direction: 'down' }], ['inspect_dataflow', { target: 'g_V', dir: 'in' }], ['add_to_canvas', { functions: ['Pub_A'] }],
  ], { prompt: '请把函数加入画布' });
  assert.deepEqual([found.total, read.ok, base(traced.traces[0].directCallers[0].from), flow.writerCount], [1, true, 'Pub_A', 1]);
  assert.deepEqual(down.traces[0].downstreamPaths.map(list => list.map(base)), [['Task_10ms', 'Pub_A', 's_Local']]);
  for (const output of [found, read, traced, down, flow]) assert.deepEqual(output.hiddenOnCanvas, [id]);
  assert.deepEqual([added.ok, added.shownAgain], [true, [id]], '点名加入就恢复显示，并写明恢复了哪一个');
  assert.equal((await get('/api/node?id=' + encodeURIComponent(id))).hidden, false);
  assert.equal((await post('/api/ai/undo-changeset', { changesetId: changeset })).status, 200);
  assert.equal((await get('/api/node?id=' + encodeURIComponent(id))).hidden, true, '撤销这一轮以后又回到移出的状态');
});

test('比较模式下查找结果写明改动状态和行号所属的版本', async t => {
  const { run, post, write } = await toolBench(t, { 'a.c': define('Pub_A') + define('Keep_Fn') }, { prepare: commitAll });
  write({ 'a.c': define('Keep_Fn') + define('New_Fn') });
  const { preview } = await (await post('/api/compare', { mode: 'git', baseRef: 'HEAD', targetRef: 'WORKTREE' })).json();
  assert.ok((await (await post('/api/compare/apply', { previewId: preview.id, selectedIds: preview.candidates.filter(item => item.change !== 'existing').map(item => item.id) })).json()).ok);
  const { outputs } = await run(['Pub_A', 'New_Fn', 'Keep_Fn'].map(query => ['find_symbols', { query }]));
  assert.deepEqual(outputs.map(({ matches: [match] }) => [match.change, match.lineVersion]), [['deleted', 'before'], ['added', 'after'], [undefined, undefined]]);
});

test('改图可以一轮一轮往回撤；中间有用户修改时仍然拒绝', async t => {
  const { run, post, get } = await toolBench(t, { 'main.c': ['Foo', 'Bar', 'Lone', 'Lone2', 'Lone3'].map(name => define(name)).join('') });
  const undo = async changesetId => { const response = await post('/api/ai/undo-changeset', { changesetId }); return response.status; };
  const add = async (name, extra) => (await run([['add_to_canvas', { functions: [name], includeTasks: false, ...extra }]], { prompt: '请把函数加入画布' })).changeset;
  const shown = async () => { const { page } = await get('/api/page?saved=1'); return [...page.roots, ...page.expansions.map(item => item.root)].map(base); };
  await post('/api/page', { roots: ['main.c::Bar'], up: 0, down: 0 });
  const first = await add('Lone', { bookmarkName: '共用' }), second = await add('Lone2', { bookmarkName: '共用' }), third = await add('Lone3', { mode: 'add' });
  assert.equal(await undo(first), 409, '后面还有别的改动');
  assert.deepEqual([await undo(third), await undo(second), await undo(first)], [200, 200, 200]);
  assert.deepEqual(await shown(), ['Bar']);
  assert.deepEqual((await get('/api/bookmarks')).list, []);
  const again = await add('Lone', { mode: 'add' });
  await post('/api/overlay', { nodeId: 'main.c::Foo', data: { note: '用户标注' } });
  const last = await add('Lone2', { mode: 'add' });
  assert.deepEqual([await undo(last), await undo(again)], [200, 409]);
});

test('两个窗口保存对话：互不删除，都改过的合并，只按明确的名单删除', async t => {
  const say = (...texts) => texts.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text }));
  const thread = (id, messages, rev) => ({ id, title: id, updatedAt: 1, messages, ...(rev && { rev }) });
  const texts = item => item.messages.map(message => message.text);
  const save = (saved, update) => mergeChats(saved, { partial: true, ...update });
  const start = save(null, { activeId: 't1', order: ['t1'], threads: [thread('t1', say('q1', 'a1'))] });
  assert.deepEqual(start.revs, { t1: 1 });
  const b = save(start.chats, { activeId: 't2', order: ['t2', 't1'], threads: [thread('t2', say('b?', 'b!')), thread('t1', say('q1', 'a1', 'B 问', 'B 答'), 1)] });
  assert.deepEqual([b.merged, b.revs], [[], { t2: 1, t1: 2 }]);
  const a = save(b.chats, { activeId: 't1', order: ['t1'], threads: [thread('t1', say('q1', 'a1', 'A 问', 'A 答'), 1)] });
  assert.deepEqual(a.chats.threads.map(item => item.id), ['t1', 't2'], '另一个窗口新建的对话保留');
  assert.deepEqual(a.others, ['t2']);
  assert.deepEqual(texts(a.chats.threads[0]), ['q1', 'a1', 'B 问', 'B 答', 'A 问', 'A 答']);
  assert.deepEqual(a.merged.map(item => [item.id, item.rev]), [['t1', 3]]);
  // 没有换上合并结果就再次保存，仍按旧版本处理，不会盖掉 B，也不会重复 A。
  const later = save(a.chats, { order: ['t1'], threads: [thread('t1', say('q1', 'a1', 'A 问', 'A 答', 'A 再问'), 1)] });
  assert.deepEqual(texts(later.chats.threads[0]), ['q1', 'a1', 'B 问', 'B 答', 'A 问', 'A 答', 'A 再问']);
  // 版本是最新时按上传内容保存，压缩和重新生成才能替换旧消息。
  const compacted = save(later.chats, { order: ['t1'], threads: [thread('t1', say('摘要'), 4)] });
  assert.deepEqual([texts(compacted.chats.threads[0]), compacted.merged], [['摘要'], []]);
  assert.deepEqual(save(compacted.chats, { order: ['t2'], deleted: ['t1'], threads: [] }).chats.threads.map(item => item.id), ['t2']);

  const many = save(null, { activeId: 'k0', order: range(203, i => 'k' + i), threads: range(203, i => ({ ...thread('k' + i, say('q')), updatedAt: i + 1 })) });
  assert.equal(many.chats.threads.length, 200);
  assert.deepEqual(many.dropped.map(item => item.id), ['k1', 'k2', 'k3'], '移除最早的，当前对话除外');
  assert.equal(save(null, { order: range(45, i => 'm' + i), threads: range(45, i => thread('m' + i, say('q'))) }).chats.threads.length, 45);
});

test('随机的双窗口续写：每一条问答都保留，且各自的先后顺序不变', () => {
  let seed = 7;
  const next = n => (seed = (Math.imul(seed ^ (seed >>> 13), 0x5bd1e995) + 0x9e3779b9) >>> 0) % n;
  for (let round = 0; round < 200; round++) {
    let saved = null, serial = 0;
    const windows = [0, 1].map(() => ({ messages: [], rev: undefined, asked: [] }));
    for (let step = 0; step < 12; step++) {
      const at = next(2), win = windows[at];
      const text = `w${at}-${serial++}`;
      win.asked.push(text);
      win.messages.push({ role: 'user', text });
      if (next(4)) win.messages.push({ role: 'assistant', text: 're ' + text });
      const result = mergeChats(saved, { partial: true, order: ['t'], threads: [{ id: 't', updatedAt: 1, messages: win.messages, rev: win.rev }] });
      saved = result.chats;
      const stored = saved.threads[0];
      if (!result.merged.length) win.rev = stored.rev;
      else if (next(2)) { win.messages = stored.messages.map(message => ({ ...message })); win.rev = stored.rev; }
    }
    const all = saved.threads[0].messages.filter(message => message.role === 'user').map(message => message.text);
    assert.equal(all.length, serial, JSON.stringify(all));
    for (const { asked } of windows) assert.deepEqual(all.filter(text => asked.includes(text)), asked);
  }
});

test('构建配置：行号与内容一致，搜索写明总数，密码不外传', t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'cg-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  write('long.mk', range(110, i => `LINE_${i + 1} = ${'v'.repeat(180)}`).join('\n') + '\n');
  write('opts.txt', range(80, i => `-DFLAG_${i}`).join('\n') + '\n');
  let start = 1, lines = [];
  for (let guard = 0; guard < 5; guard++) {
    const page = readBuildConfigFile(dir, { file: 'long.mk', startLine: start, endLine: 200 });
    lines.push(...page.content.split('\n'));
    assert.match(page.content, new RegExp(`\\n${page.endLine}: LINE_${page.endLine} = v{180}$`));
    assert.equal(page.truncated, page.endLine < 110);
    if (!page.truncated) break;
    start = page.endLine + 1;
  }
  assert.deepEqual(lines.map(line => Number(line.split(':')[0])), range(110, i => i + 1));
  const hits = readBuildConfigFile(dir, { file: 'opts.txt', query: 'FLAG' });
  assert.deepEqual([hits.matches.length, hits.total, hits.truncated], [30, 80, true]);

  for (const [file, text] of [['secrets.json', '{"password":"HIDEME"}'], ['credentials.ini', 'token=HIDEME'], ['.vscode/sftp.json', '{"password":"HIDEME"}'],
    ['.git/config.txt', 'HIDEME'], ['conf/api_token.txt', 'HIDEME'], ['id_rsa.txt', 'HIDEME']]) {
    write(file, text);
    const result = readBuildConfigFile(dir, { file });
    assert.equal(result.ok, false, file);
    assert.doesNotMatch(JSON.stringify(result), /HIDEME/);
  }
  write('deploy.sh', 'export AWS_SECRET=HIDEME1\nCC=ccv850\nAPI_KEY: "HIDEME2"\ncurl https://bob:HIDEME3@example.invalid/x\nPWD := $(shell pwd)\nFTP_PASSWORD=$(PASS)\nTOKENIZER = flex\n');
  const deploy = readBuildConfigFile(dir, { file: 'deploy.sh' });
  assert.doesNotMatch(deploy.content, /HIDEME/);
  assert.equal(deploy.maskedLines, 3);
  for (const kept of ['CC=ccv850', 'PWD := $(shell pwd)', 'FTP_PASSWORD=$(PASS)', 'TOKENIZER = flex']) assert.ok(deploy.content.includes(kept), kept);
  assert.equal(readBuildConfigFile(dir, { file: 'deploy.sh', query: 'HIDEME' }).total, 0);
  write('.settings/language.settings.xml', '<project/>');
  assert.equal(readBuildConfigFile(dir, { file: '.settings/language.settings.xml' }).ok, true);
});

test('路径放不下时保留起点和终点，写明中间省略了几个', () => {
  const chain = range(15, i => ({ id: `common/app/deep_module/deep_source.c::Quite_Long_Function_Name_Level_${i}` }).id);
  const output = { ok: true, direction: 'up', traces: range(6, k => ({ id: chain.at(-1) + k, chains: range(8, i => ({ taskId: chain[0], path: [...chain.slice(0, 14), chain.at(-1) + k + i] })), callerCount: 400,
    directCallers: range(300, i => ({ from: chain[i % 15], kind: 'direct', line: i })), directCallersOmitted: 100 })) };
  for (const maxChars of [2500, 4000, 8000]) {
    const text = renderToolOutput('trace_upstream', output, { maxChars, hint: '续查' });
    assert.ok(text.length <= maxChars);
    for (const trace of JSON.parse(text).traces || []) {
      assert.equal(trace.directCallers.length + trace.directCallersOmitted, 400);
      for (const list of trace.chains) {
        const gap = list.findIndex(item => item.startsWith('…[-'));
        assert.deepEqual([list[0], base(list.at(-1)).startsWith('Quite_Long_Function_Name_Level_14')], [chain[0], true]);
        assert.equal(gap < 0 ? list.length : list.length - 1 + Number(/\d+/.exec(list[gap])[0]), 15);
      }
    }
  }
});

test('长行摘录总包含命中的文字', async () => {
  for (const at of [0, 50, 219, 400, 990]) {
    const line = 'x'.repeat(at) + 'NEEDLE' + 'y'.repeat(1000 - at);
    const cut = excerpt(line, 220, 'needle');
    assert.ok(cut.includes('NEEDLE') && cut.length <= 222, `${at} ${cut.length}`);
    assert.equal(cut.startsWith('…'), !line.startsWith(cut.replace(/…$/, '')));
  }
  assert.equal(excerpt('short', 220, 'none'), 'short');
  const { matches: [match] } = await searchSources({ files: ['a.c'], query: 'needle', readBytes: async () => Buffer.from(`before\n${'z'.repeat(500)}needle\nafter`) });
  assert.ok(match.text.includes('needle') && match.context.split('\n')[1].includes('needle'));
});

test('函数轮廓：按条件各写一遍的取会编译的那一份，注释和排版不算改动', () => {
  const source = '/* 头 */\nstatic int\nAdd(int a, int b)\n{\n    return a + b;\n}\nTASK(Fast)\n{\n    Add(1, 2);\n}\n#if X\nvoid Twice(void) { one(); }\n#else\nvoid Twice(void) { two(); }\n#endif\n';
  const outline = outlineFunctions(source, 'a.c');
  assert.deepEqual([...outline].map(([name, fn]) => [name, fn.line, fn.endLine]), [['Add', 3, 6], ['Fast', 7, 10], ['Twice', 14, 14]]);
  const moved = outlineFunctions('\n\n// 说明\n' + source.replace('a + b', 'a  +  b /* 和 */'), 'a.c');
  assert.equal(moved.get('Add').value, outline.get('Add').value);
  assert.equal(moved.get('Add').line, 6);
  assert.notEqual(outlineFunctions(source.replace('static int', 'int'), 'a.c').get('Add').value, outline.get('Add').value);
});

test('组图后的自动补位只认一次，同版手动挪动仍然挡住撤销', async t => {
  const { run, post, get } = await toolBench(t, { 'main.c': ['Foo', 'Bar', 'Tail'].map(name => define(name)).join('') });
  const undo = async changesetId => (await post('/api/ai/undo-changeset', { changesetId })).status;
  const add = async name => (await run([['add_to_canvas', { functions: [name], includeTasks: false, mode: 'add' }]],
    { prompt: '请把函数加入画布' })).changeset;
  const saved = async () => (await get('/api/page?saved=1')).page;
  const place = async positions => {
    const page = await saved();
    const result = await post('/api/page', { ...page, placedRevision: page.revision, positions });
    assert.equal(result.status, 200);
  };
  const root = ['main.c::Foo', 111, 90], more = [root, ['main.c::Bar', 421, 86]];
  await post('/api/page', { roots: [root[0]], positions: [root], up: 0, down: 0 });
  const first = await add('Bar');
  await place(more);
  const second = await add('Tail');
  await place([...more, ['main.c::Tail', 721, 90]]);
  assert.equal(await undo(second), 200);
  assert.deepEqual((await saved()).positions, [...more].reverse());
  assert.equal(await undo(first), 200);
  assert.deepEqual((await saved()).positions, [root]);
  const third = await add('Bar');
  await place(more);
  // 即便陈旧请求还带着首次补位的版本，之后的新坐标仍属于用户。
  await place([root, ['main.c::Bar', 520, 75]]);
  assert.equal(await undo(third), 409);
  assert.deepEqual((await saved()).positions[0], ['main.c::Bar', 520, 75]);
});
