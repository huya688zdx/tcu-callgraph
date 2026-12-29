import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { toolBench } from './fixtures/ai-tool-bench.mjs';

const range = { baseRef: 'HEAD~1', targetRef: 'HEAD' };
const prompt = { prompt: '请把改动函数及相关全局变量的数据流链路加入画布' };

function gitInit(dir) {
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=test@example.invalid', ...args]);
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A');
  git('commit', '-qm', 'base');
  return git;
}

async function viewOf(bench) {
  const { page } = await bench.get('/api/page');
  return (await bench.post('/api/view?up=' + page.up + '&down=' + page.down, page)).json();
}

const states = view => Object.fromEntries(view.nodes.map(n => [n.name, n.change || 'existing']));
const varEdges = view => view.edges
  .filter(e => e.kind === 'var')
  .map(e => [e.from.split('::').at(-1), e.to.split('::').at(-1), e.via, e.change || 'existing'])
  .sort();

/**
 * 构造两条没有直接调用关系、靠全局变量 g_sig 连接的独立链路：
 *   Task_10ms -> Calc_A (写 g_sig)
 *   Task_20ms -> Handle_B -> Use_B (读 g_sig)
 */
async function twoChainFixture(t, mutate) {
  const baseFiles = {
    'shared/signals.c': 'int g_sig = 0;\nint g_flag = 0;\n',
    'chain_a.c': [
      'extern int g_sig;',
      'extern int g_flag;',
      'void Calc_A(void) {',
      '  if (g_flag == 0) {',
      '    g_sig = 10;',
      '  }',
      '}',
      'void Task_10ms(void) { Calc_A(); }',
      '',
    ].join('\n'),
    'chain_b.c': [
      'extern int g_sig;',
      'void Use_B(void) {',
      '  int limit = 5;',
      '  if (g_sig > limit) {',
      '    limit = 6;',
      '  }',
      '}',
      'void Handle_B(void) { Use_B(); }',
      'void Task_20ms(void) { Handle_B(); }',
      '',
    ].join('\n'),
  };
  let git;
  const bench = await toolBench(t, baseFiles, {
    prepare(dir) {
      git = gitInit(dir);
    },
  });
  bench.write(mutate(baseFiles));
  git('add', '-A');
  git('commit', '-qm', 'change');
  return bench;
}

test('读端改动时通过本地 AI API Git 入图，自动补入写端函数及其上游 TASK 链路且不误标未改节点', async t => {
  const bench = await twoChainFixture(t, files => ({
    'chain_b.c': files['chain_b.c'].replace('int limit = 5;', 'int limit = 8;'),
  }));
  const res = await bench.one('add_to_canvas', { fromGit: true, ...range, splitByGroup: false, includeAllBranches: true }, prompt);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.includeDataflow, true);
  const graph = await viewOf(bench);
  assert.deepEqual(states(graph), {
    Task_10ms: 'existing',
    Calc_A: 'existing',
    g_sig: 'existing',
    Task_20ms: 'existing',
    Handle_B: 'existing',
    Use_B: 'modified',
  });
  assert.deepEqual(varEdges(graph), [
    ['Calc_A', 'g_sig', '写', 'existing'],
    ['Use_B', 'g_sig', '读', 'existing'],
  ]);
});

test('写端仅改条件分支未改赋值行时，自动补入读端函数及其上游 TASK 链路', async t => {
  const bench = await twoChainFixture(t, files => ({
    'chain_a.c': files['chain_a.c'].replace('if (g_flag == 0)', 'if (g_flag == 1)'),
  }));
  const res = await bench.one('add_to_canvas', { fromGit: true, ...range, splitByGroup: false, includeAllBranches: true }, prompt);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.includeDataflow, true);
  const graph = await viewOf(bench);
  assert.deepEqual(states(graph), {
    Task_10ms: 'existing',
    Calc_A: 'modified',
    // 分支条件本身修改了对 g_flag 的比较，定义仍为既存；受此条件控制的写入也要保留。
    g_flag: 'existing',
    g_sig: 'existing',
    Task_20ms: 'existing',
    Handle_B: 'existing',
    Use_B: 'existing',
  });
  assert.deepEqual(varEdges(graph), [
    ['Calc_A', 'g_flag', '读', 'existing'],
    ['Calc_A', 'g_sig', '写', 'existing'],
    ['Use_B', 'g_sig', '读', 'existing'],
  ]);
});

async function accessFixture(t, before, after) {
  let git;
  const bench = await toolBench(t, {
    'unit.c': before,
    'shared.c': 'int A, B, C;\nvoid SourceA(void) { A = 1; }\nvoid SourceB(void) { B = 2; }\nint SinkC(void) { return C; }\n',
  }, { prepare(dir) { git = gitInit(dir); } });
  bench.write({ 'unit.c': after });
  git('commit', '-qam', 'modify accesses');
  return bench;
}

test('Git 默认只补变动的访问和对端，同行不变访问、行号偏移和注释不扩大范围', async t => {
  const before = 'int F(void) {\n int r = A + 1; int s = B;\n return r + s;\n}\n';
  const bench = await accessFixture(t, before, before.replace('int r = A + 1;', '/* comment */\n int r = A + 2;'));
  const options = { fromGit: true, includeTasks: false, splitByGroup: false };
  const { outputs: [query, draw], requests } = await bench.runSteps([
    [['get_git_changes', range]], [['add_to_canvas', options]],
  ], prompt);
  assert.equal(draw.ok, true, JSON.stringify(draw));
  for (const name of ['get_git_changes', 'add_to_canvas']) {
    const schema = requests[0].tools.find(t => t.function.name === name).function.parameters.properties;
    assert.deepEqual(schema.dataflowScope.enum, ['changed', 'all']);
  }
  assert.deepEqual(query.accessChanges, [{ fnId: 'unit.c::F', variableId: 'var::A', kind: 'read',
    change: 'modified', beforeLine: 2, afterLine: 3 }]);
  assert.deepEqual(query.dataflow.map(v => v.name), ['A']);
  const expected = { F: 'modified', A: 'existing', SourceA: 'existing' };
  assert.deepEqual(states(await viewOf(bench)), expected);
  const full = await bench.one('get_git_changes', { ...range, dataflowScope: 'all' }, prompt);
  assert.deepEqual(full.dataflow.map(v => v.name).sort(), ['A', 'B']);
  for (const extra of [{ dataflowScope: 'all' }, { vars: ['B'] }]) {
    assert.ok((await bench.one('add_to_canvas', { ...options, ...range, ...extra }, prompt)).ok);
    assert.deepEqual(states(await viewOf(bench)), { ...expected, B: 'existing', SourceB: 'existing' });
  }
  const result = await bench.runSteps([[['get_git_changes', range]], [['add_to_canvas', {
    functions: ['F'], mode: 'replace', includeDataflow: true, includeTasks: false,
  }]]], prompt);
  assert.ok(result.outputs[1].ok);
  assert.deepEqual(Object.keys(states(await viewOf(bench))).sort(), ['A', 'F', 'SourceA']);
});

test('工作区差分追加保留已有书签和手动节点，撤销回到追加前', async t => {
  const bench = await accessFixture(t, 'int F(void) { return 0; }\n', 'int F(void) { int s = B; return A + 1; }\n');
  bench.write({ 'unit.c': 'int F(void) { int s = B; return A + 2; }\n' });
  const initial = await bench.one('add_to_canvas', { functions: ['SinkC'], bookmarkName: '原图', includeTasks: false },
    { prompt: '新建书签原图' });
  assert.ok(initial.ok);
  const page = async () => (await bench.get('/api/page?saved=1')).page;
  const { id, name, revision } = (await bench.get('/api/bookmarks')).list[0];
  await bench.post('/api/page', { ...await page(), activeBookmark: { id, name, revision }, canvas: 'before-append' });
  const original = await page();
  assert.ok(original.activeBookmark?.id);
  const marks = await bench.get('/api/bookmarks');
  const result = await bench.run([['add_to_canvas', { fromGit: true, baseRef: 'HEAD', targetRef: 'WORKTREE',
    mode: 'replace', bookmarkName: '误建', includeTasks: false }]], { prompt: '把工作区改动补到当前图' });
  assert.ok(result.outputs[0].ok);
  assert.equal((await page()).activeBookmark.id, original.activeBookmark.id);
  assert.deepEqual(states(await viewOf(bench)), { SinkC: 'existing', A: 'existing', F: 'modified', SourceA: 'existing' });
  const after = await bench.get('/api/bookmarks');
  assert.deepEqual(after.list, marks.list);
  assert.deepEqual(after.drafts.map(d => d.scope.vars), [['var::A']]);
  assert.ok((await (await bench.post('/api/ai/undo-changeset', { changesetId: result.changeset })).json()).ok);
  assert.deepEqual(states(await viewOf(bench)), { SinkC: 'existing' });
  assert.equal((await page()).activeBookmark.id, original.activeBookmark.id);
});

test('旧访问仅列出删除位置，不把已删关系或同函数不变关系补回；新增写入补对端', async t => {
  const bench = await accessFixture(t,
    'int F(void) {\n int r = A;\n return B;\n}\n',
    'int F(void) {\n C = 5;\n return B;\n}\n');
  const query = await bench.one('get_git_changes', range, prompt);
  assert.deepEqual(query.accessChanges.map(s => [s.variableId, s.kind, s.change, s.beforeLine, s.afterLine]).sort(),
    [['var::A', 'read', 'deleted', 2, null], ['var::C', 'write', 'added', null, 2]]);
  assert.deepEqual(query.dataflow.map(v => v.name), ['C']);
  assert.ok((await bench.one('add_to_canvas', { fromGit: true, snapshotId: query.snapshotId }, prompt)).ok);
  assert.deepEqual(states(await viewOf(bench)), { C: 'existing', F: 'modified', SinkC: 'existing' });
});

test('只改局部返回值或删去读写中的写入，不误报剩余原有读为新增', async t => {
  const bench = await accessFixture(t,
    'int F(void) { A = 1; int x = A; return x + 2; }\nint G(void) { int y = B; return y; }\n',
    'int F(void) { int x = A; return x + 3; }\nint G(void) { int y = B; return y + 1; }\n');
  const query = await bench.one('get_git_changes', range, prompt);
  assert.deepEqual(query.accessChanges.map(s => [s.variableId, s.kind, s.change]), [['var::A', 'write', 'deleted']]);
  assert.deepEqual(query.newlyReferencedVars, []);
  assert.deepEqual(query.dataflow, []);
  assert.ok((await bench.one('add_to_canvas', { fromGit: true, ...range, splitByGroup: false }, prompt)).ok);
  assert.deepEqual(states(await viewOf(bench)), { F: 'modified', G: 'modified' });
});

test('同一指针指向的两个成员仅改其中一处，不扩展另一成员的读取者', async t => {
  const before = [
    'typedef struct { int rpm; int flag; } Sensor;',
    'Sensor state;',
    'void Update(void) { Sensor *p = &state; p->rpm = 1; p->flag = 2; }',
    'int Rpm(void) { return state.rpm; }',
    'int Flag(void) { return state.flag; }',
  ].join('\n') + '\n';
  const bench = await accessFixture(t, before, before.replace('rpm = 1', 'rpm = 3'));
  const query = await bench.one('get_git_changes', range, prompt);
  assert.deepEqual(query.accessChanges.map(s => [s.variableId, s.field, s.change]), [['var::state', 'rpm', 'modified']]);
  assert.deepEqual(query.dataflow.map(v => v.readers), [['unit.c::Rpm']]);
  assert.ok((await bench.one('add_to_canvas', { fromGit: true, ...range }, prompt)).ok);
  assert.deepEqual(states(await viewOf(bench)), { Update: 'modified', state: 'existing', Rpm: 'existing' });
});

test('本地 AI API 查 get_git_changes 后漏传 fromGit 与 snapshotId，仍自动开启数据流追踪补入跨链路对端', async t => {
  const bench = await twoChainFixture(t, files => ({
    'chain_b.c': files['chain_b.c'].replace('int limit = 5;', 'int limit = 9;'),
  }));
  const { outputs: [query, added] } = await bench.runSteps([
    [['get_git_changes', range]],
    [['add_to_canvas', { functions: ['Use_B'], includeAllBranches: true }]],
  ], prompt);
  assert.ok(query.snapshotId);
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.includeDataflow, true);
  const graph = await viewOf(bench);
  assert.ok(graph.nodes.some(n => n.name === 'g_sig'), JSON.stringify(graph.nodes.map(n => n.name)));
  assert.ok(graph.nodes.some(n => n.name === 'Calc_A'), JSON.stringify(graph.nodes.map(n => n.name)));
  assert.ok(graph.nodes.some(n => n.name === 'Task_10ms'), JSON.stringify(graph.nodes.map(n => n.name)));
  assert.ok(graph.nodes.some(n => n.name === 'Handle_B'), JSON.stringify(graph.nodes.map(n => n.name)));
  assert.ok(graph.nodes.some(n => n.name === 'Task_20ms'), JSON.stringify(graph.nodes.map(n => n.name)));
});

test('本地 AI API 普通入图显式传 includeDataflow: true 时（无 Git 差分）补齐读写对端及上游链', async t => {
  const bench = await toolBench(t, {
    'shared/signals.c': 'int g_sig = 0;\n',
    'chain_a.c': 'extern int g_sig;\nvoid Calc_A(void) { g_sig = 10; }\nvoid Task_10ms(void) { Calc_A(); }\n',
    'chain_b.c': 'extern int g_sig;\nvoid Use_B(void) { int v = g_sig; (void)v; }\nvoid Handle_B(void) { Use_B(); }\nvoid Task_20ms(void) { Handle_B(); }\n',
  });
  const res = await bench.one('add_to_canvas', {
    functions: ['Use_B'],
    includeDataflow: true,
    includeAllBranches: true,
  }, { prompt: '请把 Use_B 和它的数据流链路加入画布' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.includeDataflow, true);
  const graph = await viewOf(bench);
  assert.deepEqual(
    graph.nodes.map(n => n.name).sort(),
    ['Calc_A', 'Handle_B', 'Task_10ms', 'Task_20ms', 'Use_B', 'g_sig'],
  );
  assert.deepEqual(varEdges(graph), [
    ['Calc_A', 'g_sig', '写', 'existing'],
    ['Use_B', 'g_sig', '读', 'existing'],
  ]);
});

test('显式传 includeDataflow: false 时仍可关闭数据流追踪', async t => {
  const bench = await twoChainFixture(t, files => ({
    'chain_b.c': files['chain_b.c'].replace('int limit = 5;', 'int limit = 7;'),
  }));
  const res = await bench.one('add_to_canvas', {
    fromGit: true,
    ...range,
    includeDataflow: false,
    splitByGroup: false,
    includeAllBranches: true,
  }, prompt);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.includeDataflow, false);
  const graph = await viewOf(bench);
  assert.deepEqual(states(graph), {
    Task_20ms: 'existing',
    Handle_B: 'existing',
    Use_B: 'modified',
  });
});

test('excludePaths 排除变量目录或对端目录后不会被数据流补回', async t => {
  const bench = await twoChainFixture(t, files => ({
    'chain_b.c': files['chain_b.c'].replace('int limit = 5;', 'int limit = 7;'),
  }));
  const noShared = await bench.one('add_to_canvas', {
    fromGit: true,
    ...range,
    excludePaths: ['shared'],
    splitByGroup: false,
    includeAllBranches: true,
  }, prompt);
  assert.equal(noShared.ok, true, JSON.stringify(noShared));
  assert.deepEqual(states(await viewOf(bench)), {
    Task_20ms: 'existing',
    Handle_B: 'existing',
    Use_B: 'modified',
  });

  const noPeer = await bench.one('add_to_canvas', {
    fromGit: true,
    ...range,
    excludePaths: ['chain_a.c'],
    splitByGroup: false,
    includeAllBranches: true,
  }, prompt);
  assert.equal(noPeer.ok, true, JSON.stringify(noPeer));
  const graph = await viewOf(bench);
  assert.equal(graph.nodes.some(n => n.name === 'Calc_A'), false);
  assert.equal(graph.nodes.some(n => n.name === 'Task_10ms'), false);
});

test('高频全局变量触发扇出保护，不拉入全部 15 个读者但正常双端变量仍完整补入', async t => {
  const hotReaders = Array.from({ length: 15 }, (_, i) => `void HotRead_${i}(void) { int x = g_hot; (void)x; }`).join('\n');
  const baseFiles = {
    'shared/signals.c': 'int g_sig = 0;\nint g_hot = 0;\n',
    'writer.c': 'extern int g_sig;\nextern int g_hot;\nvoid Calc_A(void) {\n  g_sig = 1;\n  g_hot = 1;\n}\nvoid Task_10ms(void) { Calc_A(); }\n',
    'reader.c': 'extern int g_sig;\nvoid Use_B(void) { int y = g_sig; (void)y; }\nvoid Task_20ms(void) { Use_B(); }\n',
    'hot.c': `extern int g_hot;\n${hotReaders}\n`,
  };
  let git;
  const bench = await toolBench(t, baseFiles, { prepare(dir) { git = gitInit(dir); } });
  bench.write({
    'writer.c': baseFiles['writer.c'].replace('g_sig = 1;\n  g_hot = 1;', 'g_sig = 2;\n  g_hot = 2;'),
  });
  git('add', '-A');
  git('commit', '-qm', 'update writer');

  const res = await bench.one('add_to_canvas', { fromGit: true, ...range, splitByGroup: false, includeAllBranches: true }, prompt);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.contextTruncated, true);
  const graph = await viewOf(bench);
  const names = graph.nodes.map(n => n.name);
  assert.ok(names.includes('Calc_A'));
  assert.ok(names.includes('g_sig'));
  assert.ok(names.includes('Use_B'));
  assert.ok(names.includes('Task_20ms'));
  const includedHot = names.filter(n => n.startsWith('HotRead_'));
  assert.equal(includedHot.length, 0, `高频变量不应扇出拉入全部读者，实际拉入: ${includedHot.join(', ')}`);
});

test('结构体成员精准重叠且补入对端上游中转节点不带兄弟调用边', async t => {
  const baseFiles = {
    'types.h': 'typedef struct { int rpm; int flag; } Sensor;\n',
    'state.c': '#include "types.h"\nSensor g_state;\n',
    'writer.c': '#include "types.h"\nextern Sensor g_state;\nvoid Calc_A(void) { g_state.rpm = 100; }\nvoid Task_10ms(void) { Calc_A(); }\n',
    'reader.c': [
      '#include "types.h"',
      'extern Sensor g_state;',
      'void Rpm(void) { int r = g_state.rpm; (void)r; }',
      'void Flag(void) { int f = g_state.flag; (void)f; }',
      'void Sibling(void) {}',
      'void Bridge_Rpm(void) { Sibling(); Rpm(); }',
      'void Task_Rpm(void) { Bridge_Rpm(); }',
      '',
    ].join('\n'),
  };
  let git;
  const bench = await toolBench(t, baseFiles, { prepare(dir) { git = gitInit(dir); } });
  bench.write({
    'writer.c': baseFiles['writer.c'].replace('rpm = 100', 'rpm = 200'),
  });
  git('add', '-A');
  git('commit', '-qm', 'update rpm');

  const res = await bench.one('add_to_canvas', { fromGit: true, ...range, splitByGroup: false, includeAllBranches: true }, prompt);
  assert.equal(res.ok, true, JSON.stringify(res));
  const graph = await viewOf(bench);
  const names = graph.nodes.map(n => n.name).sort();
  assert.deepEqual(names, ['Bridge_Rpm', 'Calc_A', 'Rpm', 'Task_10ms', 'Task_Rpm', 'g_state']);
  assert.equal(names.includes('Flag'), false);
  assert.equal(names.includes('Sibling'), false);
  const bridgeOut = graph.edges.filter(e => e.from === 'reader.c::Bridge_Rpm' && e.kind === 'direct').map(e => e.to);
  assert.deepEqual(bridgeOut, ['reader.c::Rpm']);
});
