import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { lineDiff } from '../src/core/line-diff.js';
import { shiftId, taskId, threeVehicles, toolBench, VEHICLES } from './fixtures/ai-tool-bench.js';

test('逐行比较：按区段套用后得到新文本，区段不相邻，改动行数不超过最少需要', () => {
  let seed = 7;
  const random = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const text = size => Array.from({ length: size }, () => 'abcde'[random(5)]);
  const least = (a, b) => {
    let row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) row = row.reduce((next, up, j) => [...next, j ? a[i - 1] === b[j - 1] ? row[j - 1] : 1 + Math.min(up, next[j - 1]) : i], []);
    return row.at(-1);
  };
  for (let round = 0; round < 300; round++) {
    const a = text(random(14)), b = random(4) ? text(random(14)) : a.toSpliced(random(a.length + 1), random(3), ...text(random(3)));
    const hunks = lineDiff(a, b), built = [];
    let at = 0;
    for (const { a: [from, removed], b: [to, added] } of hunks) {
      assert.ok(built.length === 0 || from > at, '相邻的改动合成一段');
      built.push(...a.slice(at, from));
      assert.equal(built.length, to);
      built.push(...b.slice(to, to + added));
      at = from + removed;
    }
    assert.deepEqual([...built, ...a.slice(at)], b);
    assert.equal(hunks.reduce((n, part) => n + part.a[1] + part.b[1], 0), least(a, b));
  }
  assert.deepEqual(lineDiff(text(30), text(30).map(line => line + '!'), 5), [{ a: [0, 30], b: [0, 30] }], '差别太大时整段列为不同');
});

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
const X = shiftId('x223');

test('一次查询说明全部名字：同名定义逐个给出位置、车型和周期，没有的名字不出现', async t => {
  const files = threeVehicles();
  for (const v of VEHICLES) files[`vehicle/${v}/inc/veh_cfg.h`] = '#define CFG_MAX 1\n';
  const { post } = await toolBench(t, files);
  const describe = async body => (await post('/api/ai/describe', body)).json();
  const early = await describe({ names: ['Shift_Calc', 'g_Slip'] });
  assert.deepEqual([Object.keys(early.names), early.variablesPending], [['Shift_Calc'], true], '变量分析完成前注明还没查过变量');
  const { names, labels, variablesPending } = await describe({ ids: [X], waitVariables: true, names: ['Shift_Calc', 'Shift_Calc()', X, 'Lib_Sat', 'g_Slip', 'veh_cfg.h', 'x222/inc/veh_cfg.h', 'signals.c', 'CFG_MAX', 'nope', 'x.c::nope', '__proto__', 7, null] });
  assert.equal(variablesPending, undefined);
  assert.deepEqual(labels, { [X]: { tag: 'x223', count: 3 } });
  assert.deepEqual(Object.keys(names), ['Shift_Calc', 'Shift_Calc()', X, 'Lib_Sat', 'g_Slip', 'veh_cfg.h', 'x222/inc/veh_cfg.h', 'signals.c']);
  assert.equal(names.Shift_Calc.count, 3);
  assert.deepEqual(names.Shift_Calc.candidates.map(item => [item.id, item.tag, item.line, item.end]), VEHICLES.map(v => [shiftId(v), v, 4, 8]));
  assert.deepEqual(names.Shift_Calc.candidates[1].periods, [{ task: taskId('x223'), us: 10000, kind: 'task' }]);
  assert.deepEqual(names['Shift_Calc()'], names.Shift_Calc);
  assert.deepEqual(names[X], { count: 1, candidates: [names.Shift_Calc.candidates[1]] }, '完整 ID 只对应它自己，仍写明另有同名');
  assert.deepEqual([names.Lib_Sat.count, names.Lib_Sat.candidates[0].tag], [1, undefined]);
  assert.equal(names.g_Slip.candidates[0].kind, 'var');
  assert.deepEqual(names['veh_cfg.h'].candidates.map(item => [item.kind, item.file, item.tag]), VEHICLES.map(v => ['file', `vehicle/${v}/inc/veh_cfg.h`, v]));
  assert.deepEqual([names['x222/inc/veh_cfg.h'].count, names['signals.c'].count], [1, 1]);
  assert.equal((await describe({ ids: [X] })).names, undefined, '没有问名字时保持原来的返回');
});

test('按车型和名称搜索函数、变量、文件和目录，写明各类总数', async t => {
  const { srv, post } = await toolBench(t, threeVehicles());
  const search = async query => (await fetch(srv.baseUrl + '/api/search?' + new URLSearchParams(query))).json();
  const found = await search({ q: 'x223 shift', kinds: 'fn,var,file,dir', limit: 1 });
  assert.deepEqual(found.totals, { fn: 2, var: 0, file: 1, dir: 0 });
  assert.deepEqual(found.items.map(item => [item.kind, item.id, item.tag, item.count]), [['fn', X, 'x223', 3], ['file', 'vehicle/x223/app/shift.c', 'x223', 3]]);
  const dirs = await search({ q: 'x223', kinds: 'dir' });
  assert.deepEqual(dirs.items.map(item => item.id), ['vehicle/x223', 'vehicle/x223/os', 'vehicle/x223/app']);
  assert.equal((await search({ q: 'g_Slip', kinds: 'var' })).variablesPending, true);
  await post('/api/ai/source', { id: 'var::g_Slip' });
  const variable = await search({ q: 'g_Slip', kinds: 'var' });
  assert.deepEqual([variable.items[0].kind, variable.totals.var, variable.variablesPending], ['var', 1, undefined]);
  assert.ok(Array.isArray(await search({ q: 'Shift' })), '原有搜索的返回不变');
});

test('点开源码：范围、所在函数、未提交的旧行；只读已索引的文件，不受外部程序级别影响', async t => {
  const files = { ...threeVehicles(), 'secret.txt': 'secret', 'sjis.c': Buffer.concat([Buffer.from('/* '), Buffer.from([0x8a, 0xd6, 0x90, 0x94]), Buffer.from(' */\nvoid sjis_fn(void) {}\n')]) };
  const { post, dir } = await toolBench(t, files, { prepare: root => {
    git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
    const file = path.join(root, 'vehicle/x223/app/shift.c');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('gear + 1;', 'gear + 7;\n    g_Ratio += 1;').replace('void Shift_Main', '/* 新增 */\nvoid Shift_Main'));
    fs.writeFileSync(path.join(root, 'untracked.c'), 'void New_Fn(void) {}\n');
  } });
  const ask = async body => { const res = await post('/api/ai/source', body); return { status: res.status, ...await res.json() }; };
  await post('/api/mcp-access', { level: 'off' });
  const file = 'vehicle/x223/app/shift.c';
  const part = await ask({ file, from: 5, to: 8 });
  assert.deepEqual([part.file, part.from, part.to, part.total, part.base], [file, 5, 8, 14, 'HEAD']);
  assert.deepEqual(part.lines, ['{', '    g_Ratio = g_Slip + gear + 7;', '    g_Ratio += 1;', '    return Lib_Sat(g_Ratio);']);
  assert.deepEqual(part.changes, [{ line: 6, count: 2, oldLine: 6, old: ['    g_Ratio = g_Slip + gear + 1;'] }]);
  assert.deepEqual(part.enclosing, { id: X, name: 'Shift_Calc', line: 4, end: 9 });
  assert.deepEqual((await ask({ file, from: 1, to: 14 })).changes.map(change => [change.line, change.count, change.old.length]), [[6, 2, 1], [10, 1, 0]]);
  assert.deepEqual((await ask({ file, from: 11, to: 13 })).changes, [], '范围以外的改动不列出');
  assert.equal((await ask({ file: file.replaceAll('/', '\\'), from: 13, to: 900 })).to, 14);

  const whole = await ask({ id: X });
  assert.deepEqual([whole.id, whole.from, whole.to, whole.tag, whole.line], [X, 4, 9, 'x223', 4]);
  const variable = await ask({ id: 'var::g_Slip' });
  assert.ok(variable.from <= variable.line && variable.to >= variable.line && variable.lines[variable.line - variable.from].includes('g_Slip'));
  assert.match((await ask({ file: 'sjis.c' })).lines[0], /関数/);
  const fresh = await ask({ file: 'untracked.c' });
  assert.deepEqual([fresh.base, fresh.changes], [undefined, undefined], '没有基准时不声称没有改动');
  assert.deepEqual([(await ask({ id: 'common/lib.c::Lib_Long' })).to, (await ask({ file: 'common/lib.c', from: 9999 })).from], [308, 308]);

  const pair = await ask({ a: shiftId('x222'), b: X });
  assert.deepEqual([pair.a.tag, pair.b.tag, pair.differing], ['x222', 'x223', 2]);
  assert.deepEqual(pair.diff, [{ aLine: 6, aCount: 1, bLine: 6, bCount: 2 }]);

  for (const [body, status] of [[{ file: 'secret.txt' }, 404], [{ file: '../' + path.basename(dir) + '/secret.txt' }, 404], [{ file: path.join(dir, 'secret.txt') }, 404], [{ id: 'x.c::none' }, 404], [{ a: X, b: 'x.c::none' }, 404]]) {
    const result = await ask({ ...body, language: 'en' });
    assert.deepEqual([result.status, result.ok, result.errorCode, /[\u4e00-\u9fff]/.test(result.error)], [status, false, 'notFound', false], JSON.stringify(body));
  }
  assert.equal((await ask({})).status, 400);
  assert.equal((await post('/api/ai/source', { file }, { headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await post('/api/ai/source', { file }, { headers: { 'Content-Type': 'application/json', 'X-Callgraph-Project': '999' } })).status, 409);
});

test('长函数只给前 400 行并注明', async t => {
  const { post } = await toolBench(t, { 'long.c': `int Long_Fn(int x)\n{\n${'    x++;\n'.repeat(600)}    return x;\n}\n` });
  const view = await (await post('/api/ai/source', { id: 'long.c::Long_Fn' })).json();
  assert.deepEqual([view.lines.length, view.to, view.total, view.truncated], [400, 400, 604, true]);
});

test('撤销状态：可撤销、画布已变、已撤销、已失效', async t => {
  const { run, post } = await toolBench(t, threeVehicles());
  const change = async calls => (await run(calls, { prompt: '加入画布 x223' })).events.find(event => event.type === 'changeset').changesetId;
  const states = async (...ids) => (await (await post('/api/ai/undo-state', { ids })).json()).states;
  const first = await change([['add_to_canvas', { functions: [X] }]]);
  assert.deepEqual(await states(first, 'never-happened-1'), { [first]: 'ready', 'never-happened-1': 'expired' });
  const second = await change([['add_to_canvas', { functions: ['Fan_Root'] }]]);
  assert.deepEqual(await states(first, second), { [first]: 'conflict', [second]: 'ready' });
  assert.equal((await post('/api/ai/undo-changeset', { changesetId: first })).status, 409, '与实际撤销的结论一致');
  assert.equal((await post('/api/ai/undo-changeset', { changesetId: second })).status, 200);
  assert.deepEqual(await states(second), { [second]: 'undone' });
  const saved = await change([['manage_bookmarks', { action: 'save', name: '甲' }]]);
  assert.deepEqual(await states(saved), { [saved]: 'ready' });
  await change([['manage_bookmarks', { action: 'save', name: '甲' }], ['add_to_canvas', { functions: ['Lib_Long'] }]]);
  assert.deepEqual(await states(saved), { [saved]: 'conflict' });
  assert.equal(Object.keys(await states(...Array.from({ length: 40 }, (_, i) => 'id-number-' + i))).length, 30);
});
