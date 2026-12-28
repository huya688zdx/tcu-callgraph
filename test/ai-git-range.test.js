import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { toolBench } from './fixtures/ai-tool-bench.mjs';

const range = { baseRef: 'HEAD~1', targetRef: 'HEAD' };
const add = { fromGit: true, includeTasks: false, splitByGroup: false, includeAllBranches: true };
const prompt = { prompt: '请把指定 Git 提交区间的修改加入画布并着色' };
async function fixture(t, dirty = true) {
  const bench = await toolBench(t, {
    'app.c': 'void Entry(void) {}\nvoid Local(void) {}\n',
    'lib/ctx.c': 'void Context(void) {}\nint g_state = 1;\n',
    'skip/extra.c': 'void Extra(void) {}\n',
  }, { prepare(dir) {
    const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=test@example.invalid', ...args]);
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('add', '-A');
    git('commit', '-qm', 'before');
  } });
  const app = 'void Entry(void) { Context(); Added(); Extra(); }\nvoid Local(void) {}\nvoid Added(void) {}\n';
  bench.write({ 'app.c': app, 'lib/ctx.c': 'void Context(void) { int x = 1; }\nint g_state = 2;\n',
    'skip/extra.c': 'void Extra(void) { int x = 2; }\n' });
  execFileSync('git', ['-C', bench.dir, '-c', 'user.name=t', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'after']);
  if (dirty) bench.write({ 'app.c': app.replace('Local(void) {}', 'Local(void) { int only_here = 1; }') });
  const view = async () => {
    const { page } = await bench.get('/api/page');
    return (await bench.post('/api/view?up=0&down=0', page)).json();
  };
  return { ...bench, view, draw: args => bench.one('add_to_canvas', { ...add, ...args }, prompt) };
}
const states = view => Object.fromEntries(view.nodes.map(n => [n.name, n.change || 'existing']));

test('指定提交区间在干净工作区也能给所选函数和新增连线上色', async t => {
  const { draw, view } = await fixture(t, false);
  const result = await draw({ ...range, functions: ['Entry', 'Added'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.editable, true);
  assert.equal(result.targetRef, 'HEAD');
  const graph = await view();
  assert.deepEqual(states(graph), { Entry: 'modified', Added: 'added' });
  assert.equal(graph.edges.find(e => e.to === 'app.c::Added').change, 'added');
});

test('同轮沿用查询区间，保留不着色的上下文和变量，排除路径不入图', async t => {
  const { runSteps, view } = await fixture(t);
  const { outputs: [changes, result] } = await runSteps([
    [['get_git_changes', range]],
    [['add_to_canvas', { ...add, functions: ['Entry', 'Added', 'Context', 'Local', 'Extra'], vars: ['g_state'],
      excludePaths: ['skip'], excludeColorPaths: ['LIB\\'] }]],
  ], prompt);
  assert.ok(changes.snapshotId);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.targetRef, 'HEAD');
  const graph = await view();
  assert.deepEqual(states(graph), { Entry: 'modified', Added: 'added', Local: 'existing', Context: 'existing', g_state: 'existing' });
  assert.equal(graph.edges.find(e => e.to.endsWith('::Context')).change, 'existing');
  assert.equal(graph.edges.find(e => e.to.endsWith('::Added')).change, 'added');
});

test('快照与引用冲突或快照过期时不退回工作区，不改画布', async t => {
  const { one, draw, get } = await fixture(t);
  const { snapshotId } = await one('get_git_changes', range);
  const before = await get('/api/page?saved=1');
  assert.equal((await draw({ snapshotId, targetRef: 'WORKTREE' })).ok, false);
  assert.equal((await draw({ snapshotId: 'expired' })).ok, false);
  assert.deepEqual(await get('/api/page?saved=1'), before);
  const result = await draw({ snapshotId, functions: ['Entry', 'Local'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.targetRef, 'HEAD');
});

test('不指定区间仍使用工作区，追加不会给未点名的旧节点上色', async t => {
  const { one, draw, view } = await fixture(t);
  await one('add_to_canvas', { functions: ['Context'], includeTasks: false }, prompt);
  const result = await draw({ ...range, functions: ['Entry'], mode: 'add' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(states(await view()), { Context: 'existing', Entry: 'modified' });
  const worktree = await draw({});
  assert.equal(worktree.targetRef, 'WORKTREE');
  assert.deepEqual(states(await view()), { Local: 'modified' });
});

test('排除画布路径也适用于旧画布和 down 展开的邻居，保留路径的手工标注不变', async t => {
  const { draw, one, view, post } = await fixture(t);
  await one('add_to_canvas', { functions: ['Extra'], includeTasks: false }, prompt);
  await post('/api/overlay', { nodeId: 'lib/ctx.c::Context', data: { change: 'added', note: '人工保留' } });
  const result = await draw({ ...range, mode: 'add', functions: ['Entry', 'Context'], down: 1,
    excludePaths: ['skip'], excludeColorPaths: ['lib/ctx.c'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  const graph = await view();
  assert.equal(graph.nodes.some(n => n.name === 'Extra'), false);
  assert.equal(graph.nodes.find(n => n.name === 'Context').change, 'added');
  assert.equal(graph.nodes.find(n => n.name === 'Context').note, '人工保留');
  assert.equal(graph.edges.find(e => e.to.endsWith('::Context')).change, 'existing');
});

test('比较画布对排除着色的节点和关联边保留真实变更状态，导出仍用原色', async t => {
  const { draw, post, get } = await fixture(t);
  const preview = await (await post('/api/compare', { mode: 'git', ...range })).json();
  assert.ok(preview.preview?.id, JSON.stringify(preview.error));
  const active = await (await post('/api/compare/apply', { previewId: preview.preview.id, selectedIds: ['app.c::Entry'] })).json();
  assert.equal(active.ok, true, JSON.stringify(active.error));
  const result = await draw({ ...range, functions: ['Entry', 'Added', 'Context'], excludeColorPaths: ['lib'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.editable, false);
  const graph = await get('/api/view');
  const ctx = graph.nodes.find(n => n.name === 'Context'), edge = graph.edges.find(e => e.to === ctx.id);
  assert.deepEqual([ctx.change, ctx.skipChangeColor, edge.change, edge.skipChangeColor], ['modified', true, 'added', true]);
  const { exportNodeFill } = await import('../src/core/export-svg.js');
  const { edgeStyle } = await import('../web/lib/edge-flow.js');
  assert.equal(exportNodeFill(ctx), '#CCFFCC');
  assert.equal(edgeStyle(edge), 'direct');
  assert.equal(edgeStyle(graph.edges.find(e => e.to.endsWith('::Added'))), 'added');
});

test('工作区有修改时，空的已提交区间不回退；同一快照可以显式传回', async t => {
  const { draw, one, get, view } = await fixture(t);
  const before = await get('/api/page?saved=1');
  const empty = await draw({ baseRef: 'HEAD', targetRef: 'HEAD' });
  assert.equal(empty.ok, false);
  assert.doesNotMatch(empty.error, /工作区|WORKTREE/);
  assert.deepEqual(await get('/api/page?saved=1'), before);
  const changes = await one('get_git_changes', range);
  const result = await draw({ ...range, snapshotId: changes.snapshotId, functions: ['Entry', 'Context'], vars: ['g_state'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(states(await view()), { Entry: 'modified', Context: 'modified', g_state: 'modified' });
});

test('显式分组按区间着色，保留的上下文不会被写入变更分类', async t => {
  const { draw, view } = await fixture(t);
  const result = await draw({ ...range, groups: [
    { name: '主流程', functions: ['Entry', 'Context'] },
    { name: '新增模块', functions: ['Added'] },
  ], excludeColorPaths: ['lib'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.bookmarks.length, 2);
  assert.deepEqual(states(await view()), { Entry: 'modified', Context: 'existing' });
  assert.deepEqual(result.colored, { nodes: 2, edges: 0 }, '不同书签之间的线不着色');
});

test('显式历史区间优先于本轮工作区查询，不把区间之后的提交和未提交修改算进去', async t => {
  const { dir, write, runSteps, view } = await fixture(t);
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'later']);
  write({ 'dirty.c': 'void Dirty(void) {}\n' });
  const args = { ...add, baseRef: 'HEAD~2', targetRef: 'HEAD~1' };
  const { outputs: [changes, result], requests } = await runSteps([
    [['get_git_changes', {}]],
    [['add_to_canvas', args]],
  ], prompt);
  assert.ok(changes.changedFunctions.some(n => n.name === 'Dirty'));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([result.baseRef, result.targetRef], ['HEAD~2', 'HEAD~1']);
  const colors = states(await view());
  assert.equal(colors.Entry, 'modified');
  assert.equal(colors.Added, 'added');
  assert.equal(colors.Dirty, undefined);
  assert.equal(colors.Local, undefined);
  const schema = requests[0].tools.find(tool => tool.function.name === 'add_to_canvas').function.parameters.properties;
  assert.deepEqual([schema.baseRef.type, schema.targetRef.type, schema.excludeColorPaths.type], ['string', 'string', 'array']);
});
