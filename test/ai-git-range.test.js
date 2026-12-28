import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { aiTranslator } from '../src/core/ai-messages.js';
import { gitDrawIntent } from '../src/core/ai-git-scope.js';
import { getLang, setLang, t as translate } from '../web/i18n.js';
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

test('三语快捷入口都先选区间，按 Git 画图不误匹配普通函数名和已明确排除的工作区', t => {
  const initial = getLang();
  t.after(() => setLang(initial));
  for (const lang of ['zh-CN', 'ja', 'en']) {
    setLang(lang);
    assert.equal(gitDrawIntent(translate('ai.quickPrompt.git'), [], aiTranslator(lang)).refs, null);
  }
  const intent = prompt => gitDrawIntent(prompt, [], aiTranslator('zh-CN'));
  assert.equal(intent('根据git去画').refs, null);
  assert.equal(intent('画出 DigitalFilter 的上游'), null);
  assert.deepEqual(intent('把最近三次提交的改动画出来，不含工作区').refs, { baseRef: 'HEAD~3', targetRef: 'HEAD' });
  assert.deepEqual(intent('画出最近三次提交和未提交改动').refs, { baseRef: 'HEAD~3', targetRef: 'WORKTREE' });
});

async function chooseRange(bench, prompt, index = 0) {
  const { events, requests } = await bench.run([], { prompt });
  const question = events.find(e => e.type === 'question');
  assert.ok(question, JSON.stringify(events).slice(-1200));
  assert.equal(requests.length, 0);
  assert.equal(question.allowCustom, true);
  const history = [{ role: 'user', content: prompt }, { role: 'assistant', content: question.question }];
  return { question, next: { prompt: question.options[index].label, history } };
}

test('工作区干净时也先给出提交选项，选中后查询和入图沿用同一区间', async t => {
  const bench = await fixture(t, false);
  const { question, next } = await chooseRange(bench, '根据 Git 画图');
  assert.equal(question.options.some(o => o.label.includes('WORKTREE')), false);
  assert.match(question.options[0].description, /after/);
  assert.match(question.options[1].description, /before/);
  const { outputs: [changes, result] } = await bench.runSteps([
    [['get_git_changes', {}]], [['add_to_canvas', add]],
  ], next);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([result.baseRef, result.targetRef], [changes.baseRef, changes.targetRef]);
  assert.ok(next.prompt.includes(changes.baseRef + '..' + changes.targetRef));
  assert.deepEqual(states(await bench.view()), { Entry: 'modified', Added: 'added', Context: 'modified', Extra: 'modified', g_state: 'modified' });
  const first = await bench.one('get_git_changes', {}, { ...next, prompt: question.options[1].label });
  assert.equal(first.baseRef, ':empty');
  assert.ok(first.changedFunctions.some(f => f.name === 'Local' && f.change === 'added'));
});

test('模糊模块描述跨轮保留，按路径匹配函数和变量，命中多个别名也只添加一次', async t => {
  const bench = await fixture(t, false);
  const { next } = await chooseRange(bench, '把修改的 CT_X 部分画出来');
  const { outputs: [changes, result], requests } = await bench.runSteps([
    [['get_git_changes', {}]], [['add_to_canvas', add]],
  ], next);
  assert.match(requests[0].messages[0].content, /CT_X/);
  assert.deepEqual(changes.changedFunctions.map(n => n.name), ['Context']);
  assert.deepEqual(changes.changedVars.map(n => n.name), ['g_state']);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(states(await bench.view()), { Context: 'modified', g_state: 'modified' });
});

test('工作区有修改时提供组合选项，明确说了最近一次或未提交时直接使用对应区间', async t => {
  const bench = await fixture(t);
  const { question } = await chooseRange(bench, '请根据 Git 改动画图');
  assert.equal(question.options.filter(o => o.label.includes('WORKTREE')).length, 2);
  const committed = await bench.one('get_git_changes', { targetRef: 'WORKTREE' }, { prompt: '把最近一次提交的改动画出来' });
  assert.equal(committed.targetRef, 'HEAD');
  assert.equal(committed.changedFunctions.some(n => n.name === 'Local'), false);
  const dirty = await bench.one('get_git_changes', {}, { prompt: '把 Git 未提交改动画出来' });
  assert.deepEqual(dirty.changedFunctions.map(n => n.name), ['Local']);
  const both = await bench.one('get_git_changes', {}, { prompt: '把最近两次提交画出来' });
  assert.equal(both.baseRef, ':empty');
  assert.equal(both.targetRef, 'HEAD');
  const read = await bench.run([], { prompt: '只分析 Git 改动，不要画图', accessMode: 'read' });
  assert.equal(read.events.some(e => e.type === 'question'), false);
});

test('可用代码别名补充中文描述，查询未命中也不能在入图时退回全部改动', async t => {
  const bench = await fixture(t);
  bench.write({ 'shift.c': 'void Gear_Shift(void) {}\nvoid Unrelated(void) {}\n' });
  const options = { prompt: '把未提交修改的换挡部分画出来' };
  const { outputs: [changes, result] } = await bench.runSteps([
    [['get_git_changes', { keywords: ['gearshift'] }]], [['add_to_canvas', add]],
  ], options);
  assert.deepEqual(changes.changedFunctions.map(n => n.name), ['Gear_Shift']);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(states(await bench.view()), { Gear_Shift: 'added' });
  const before = await bench.get('/api/page?saved=1');
  const { outputs: [empty, skipped] } = await bench.runSteps([
    [['get_git_changes', { keywords: ['no_such_module'] }]], [['add_to_canvas', add]],
  ], { prompt: '把 Git 未提交改动画出来' });
  assert.equal(empty.noMatch, true);
  assert.ok(empty.sampleNames.includes('Gear_Shift'));
  assert.equal(empty.noChanges, false);
  assert.equal(skipped.ok, false);
  assert.equal(skipped.noMatch, true);
  assert.deepEqual(await bench.get('/api/page?saved=1'), before);
});

for (const manual of [false, true]) test('浏览器从 Git 开始，' + (manual ? '手填范围并保留模块' : '点选提交') + '后只授权本次改图', async t => {
  try { resolveChromePath(); } catch (error) { return t.skip(error.message); }
  const bench = await fixture(t, false);
  const requests = bench.prepareSteps([[['get_git_changes', {}]], [['add_to_canvas', add]]]);
  const browser = await launchCdp({ url: bench.srv.baseUrl, width: 1360, height: 840 });
  t.after(() => browser.close());
  await browser.waitFor('Boolean(window.__cg?.view)');
  await browser.evaluate('aiBtn.click()');
  await browser.waitFor('document.querySelector("[data-ai-quick=git]")?.offsetWidth');
  const send = text => browser.evaluate(`aiPromptInput.value = ${JSON.stringify(text)}; aiPromptInput.dispatchEvent(new Event('input')); aiSendChat.click()`);
  if (manual) await send('把修改的 ctx 部分画出来');
  else await browser.evaluate('document.querySelector("[data-ai-quick=git]").click()');
  await browser.waitFor('document.querySelector(".ai-q-opt:enabled")');
  assert.match(await browser.evaluate('document.querySelector(".ai-q-opt").textContent'), /after/);
  if (manual) await send('HEAD~1..HEAD');
  else await browser.evaluate('document.querySelector(".ai-q-opt").click()');
  await browser.waitFor('aiNotice.querySelector(".b")?.offsetWidth');
  assert.equal(requests.length, 0);
  await browser.evaluate('aiNotice.querySelector(".b").click()');
  await browser.waitFor('aiMessages.textContent.includes("完成。")');
  assert.equal(await browser.evaluate('aiReadMode.getAttribute("aria-pressed")'), 'true');
  assert.equal(requests.length, 3);
  const graph = states(await bench.view());
  if (manual) assert.deepEqual(graph, { Context: 'modified', g_state: 'modified' });
  else assert.equal(graph.Entry, 'modified');
});
