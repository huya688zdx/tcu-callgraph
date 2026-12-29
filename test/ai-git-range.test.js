import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { aiTranslator } from '../src/core/ai-messages.js';
import { gitDrawIntent } from '../src/core/ai-git-scope.js';
import { pickedRange } from '../web/lib/ai-git-picker.js';
import { mergeScope } from '../web/lib/scope-diff.js';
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
    return (await bench.post('/api/view?up=' + page.up + '&down=' + page.down, page)).json();
  };
  return { ...bench, view, draw: args => bench.one('add_to_canvas', { ...add, ...args }, prompt) };
}
const states = view => Object.fromEntries(view.nodes.map(n => [n.name, n.change || 'existing']));

test('指定提交区间在干净工作区也能给所选函数和新增连线上色', async t => {
  const { draw, view } = await fixture(t, false);
  const result = await draw({ ...range, functions: ['Entry', 'Added'], includeNewCalls: false });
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
  const result = await draw({ snapshotId, functions: ['Entry', 'Local'], includeNewCalls: false });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.targetRef, 'HEAD');
});

test('不指定区间仍使用工作区，追加不会给未点名的旧节点上色', async t => {
  const { one, draw, view } = await fixture(t);
  await one('add_to_canvas', { functions: ['Context'], includeTasks: false }, prompt);
  const result = await draw({ ...range, functions: ['Entry'], mode: 'add', includeNewCalls: false });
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
  const result = await draw({ ...range, snapshotId: changes.snapshotId, functions: ['Entry', 'Context'], vars: ['g_state'], includeNewCalls: false });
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

test('代码别名定位变更文件，核对同文件其他变更，未命中不退回全部改动', async t => {
  const bench = await fixture(t);
  bench.write({ 'shift.c': 'void Gear_Shift(void) {}\nvoid Unrelated(void) {}\n' });
  const options = { prompt: '把未提交修改的换挡部分画出来' };
  const { outputs: [changes, result] } = await bench.runSteps([
    [['get_git_changes', { keywords: ['gearshift'] }]], [['add_to_canvas', add]],
  ], options);
  assert.deepEqual(changes.changedFunctions.map(n => [n.name, n.keywordMatch]).sort(), [['Gear_Shift', true], ['Unrelated', false]]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(states(await bench.view()), { Gear_Shift: 'added', Unrelated: 'added' });
  // 首次入图刷新了工程，用新快照验证下一轮只传 snapshotId 仍保留关键词范围。
  const fresh = await bench.one('get_git_changes', { keywords: ['gearshift'] }, options);
  const again = await bench.draw({ snapshotId: fresh.snapshotId, mode: 'replace' });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual(states(await bench.view()), { Gear_Shift: 'added', Unrelated: 'added' });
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

test('关键词只发现文件，按指定快照列全新增、修改与删除，保留显式函数范围', async t => {
  const bench = await fixture(t);
  const options = { prompt: '画出本轮变更' };
  const query = { ...range, keywords: ['Entry', 'entry', 'Extra'], selectedFiles: ['app.c'] };
  const { outputs: [changes, result] } = await bench.runSteps([
    [['get_git_changes', query]], [['add_to_canvas', { ...add, includeNewCalls: false }]],
  ], options);
  assert.deepEqual(changes.changedFunctions.map(n => [n.name, n.change]).sort(), [['Added', 'added'], ['Entry', 'modified']]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(states(await bench.view()), { Entry: 'modified', Added: 'added' });
  const narrow = await bench.draw({ ...query, functions: ['Entry'], mode: 'replace', includeNewCalls: false });
  assert.equal(narrow.ok, true, JSON.stringify(narrow));
  assert.deepEqual(states(await bench.view()), { Entry: 'modified' });
  bench.write({ 'app.c': 'void Entry(void) { int a = 1; }\nvoid Local(void) {}\nint g_signal = 2;\n' });
  const dirty = await bench.one('get_git_changes', { keywords: ['g_signal'] }, options);
  assert.deepEqual(dirty.changedFunctions.map(n => [n.name, n.change]).sort(), [['Added', 'deleted'], ['Entry', 'modified']]);
  assert.deepEqual(dirty.changedVars.map(v => v.name), ['g_signal']);
});

test('关键词匹配到只改注释的文件时，不误报未改函数，也不扩大到其他目录的同名文件', async t => {
  const bench = await fixture(t, false);
  bench.write({ 'skip/extra.c': '// comment\nvoid Extra(void) { int x = 2; }\n',
    'extra.c': 'void Other(void) {}\n' });
  const args = { keywords: ['extra'], selectedFiles: ['skip/extra.c'] };
  const changes = await bench.one('get_git_changes', args, { prompt: '核对修改' });
  assert.deepEqual(changes.changedFiles.map(f => f.file), ['skip/extra.c']);
  assert.deepEqual(changes.changedFunctions, []);
  assert.deepEqual(changes.changedVars, []);
  assert.ok(!changes.noMatch && !changes.noChanges);
  const draw = await bench.draw(args);
  assert.equal(draw.ok, false);
  assert.equal(draw.noMatch, true);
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

// 同一份差分里，函数新增了对变量的引用，变量本身可能是修改、新增或既存。
async function ioFixture(t) {
  const bench = await fixture(t, false);
  const commit = message => {
    const git = (...args) => execFileSync('git', ['-C', bench.dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
    git('add', '-A');
    git('commit', '-qm', message);
  };
  bench.write({
    'app/io/ctrl.c': 'int IoStatus = 0;\nvoid Io(void) {}\n',
    'app/shared/data.c': 'int Demand = 0;\nint AlreadyThere = 0;\n',
    'app/io2/shift.c': 'void Shift(void) {}\n',
  });
  commit('original');
  bench.write({
    'app/io/ctrl.c': 'int IoStatus = 1;\nvoid Io(void) { IoStatus = Demand; }\nvoid IoNew(void) {}\n',
    'app/shared/data.c': 'int Demand = 2;\nint AlreadyThere = 0;\nint NewValue = 3;\n',
    'app/io2/shift.c': 'void Shift(void) { Demand++; Io(); IoNew(); NewValue = AlreadyThere; }\n',
  });
  commit('change');
  return bench;
}
const omitIoColor = { ...range, functions: ['Io', 'IoNew', 'Shift'], excludeColorPaths: ['app/io'] };
const ioStates = { Io: 'existing', IoNew: 'existing', IoStatus: 'existing',
  Shift: 'modified', Demand: 'modified', NewValue: 'added', AlreadyThere: 'existing' };

test('指定函数时，自动带入的变量按定义差分着色，IO 路径只跳过自己的节点与相连边', async t => {
  const { draw, view, run } = await ioFixture(t);
  const { outputs: [changes], events } = await run([['get_git_changes', range]]);
  assert.equal(changes?.ok, true, JSON.stringify({ changes, events }));
  assert.equal(changes.changedVars.find(v => v.name === 'Demand').change, 'modified');
  const result = await draw({ ...omitIoColor, snapshotId: changes.snapshotId });
  assert.equal(result.ok, true, JSON.stringify(result));
  const graph = await view();
  assert.deepEqual(states(graph), ioStates);
  assert.equal(result.colored.nodes, 3);
  assert.ok(graph.edges.some(e => e.from.includes('io2/') && e.to === 'var::Demand' && e.change === 'added'));
  assert.ok(graph.edges.filter(e => e.from.includes('app/io/') || e.to.includes('app/io/')).every(e => e.change === 'existing'));
});

test('重复从 Git 画图再排除 IO 颜色，清除上次 Git 着色，保留人工状态、颜色、标签', async t => {
  const { draw, view, post } = await ioFixture(t);
  assert.ok((await draw(range)).ok);
  const before = await view();
  assert.equal(states(before).IoNew, 'added');
  assert.equal(states(before).IoStatus, 'modified');
  const link = before.edges.find(e => e.to.endsWith('::IoNew'));
  assert.equal(link.change, 'added');
  const key = link.from + '->' + link.to + ':' + link.line;
  assert.ok((await post('/api/overlay', { edgeKey: key, data: { labels: [{ preset: 'task', text: 'TASK:10ms' }] } })).ok);
  assert.ok((await post('/api/overlay', { nodeId: 'app/io/ctrl.c::Io', data: { change: 'added', note: '人工保留', color: '#FFCCFF' } })).ok);
  const result = await draw({ ...omitIoColor, excludeColorPaths: ['APP\\IO\\'] });
  assert.ok(result.ok, JSON.stringify(result));
  const graph = await view();
  assert.deepEqual(states(graph), { ...ioStates, Io: 'added' });
  const manual = graph.nodes.find(n => n.name === 'Io');
  assert.deepEqual([manual.note, manual.color], ['人工保留', '#FFCCFF']);
  const edge = graph.edges.find(e => e.to === link.to);
  assert.equal(edge.change, 'existing');
  assert.equal(edge.labels[0].text, 'TASK:10ms');
  assert.ok(graph.edges.filter(e => e.from.includes('app/io/')).every(e => e.change === 'existing'));
});

test('先同步公共库再开发，保留相关库函数为既存绿，目录外新增变量为紫色，撤销可以恢复', async t => {
  const { dir, write, run, draw, view, post } = await fixture(t, false);
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=test@example.invalid', ...args]);
  write({ 'app/io/common.c': 'extern int CtlInput;\nvoid LibRead(void) { int x = CtlInput; }\nvoid Unrelated(void) {}\n' });
  git('add', '-A');
  git('commit', '-qm', 'sync library');
  write({ 'app/ctl/input.c': 'int CtlInput = 0;\nvoid CtlRun(void) { LibRead(); }\n' });
  git('add', '-A');
  git('commit', '-qm', 'add control');
  const args = { ...add, baseRef: 'HEAD~2', targetRef: 'HEAD', functions: ['CtlRun', 'LibRead'] };
  assert.ok((await draw(args)).ok);
  const before = await view();
  assert.equal(states(before).LibRead, 'added');
  const { outputs: [result], changeset } = await run([['add_to_canvas', { ...args, excludeColorPaths: ['app/io'] }]], prompt);
  assert.equal(result.ok, true, JSON.stringify(result));
  const graph = await view();
  assert.deepEqual(states(graph), { CtlRun: 'added', LibRead: 'existing', CtlInput: 'added' });
  const { exportNodeFill } = await import('../src/core/export-svg.js');
  assert.deepEqual(Object.fromEntries(graph.nodes.map(n => [n.name, exportNodeFill(n)])), {
    CtlRun: '#FFCCFF', LibRead: '#CCFFCC', CtlInput: '#FFCCFF',
  });
  assert.equal(graph.edges.length, 2);
  assert.ok(graph.edges.every(e => e.change === 'existing'));
  assert.ok(changeset);
  const undo = await post('/api/ai/undo-changeset', { changesetId: changeset });
  assert.equal(undo.status, 200);
  assert.deepEqual(states(await view()), states(before));
  assert.ok((await draw({ ...args, excludeColorPaths: ['app/io'] })).ok);
  assert.deepEqual(states(await view()), states(graph));
});

test('区间端点跟随勾选项，工作区可单选或跨过中间提交，首笔提交以空树为起点', () => {
  const history = ['C', 'B', 'A'].map(sha => ({ sha }));
  assert.equal(pickedRange(history, [], false), null);
  assert.deepEqual(pickedRange(history, [], true), { baseRef: 'C', targetRef: 'WORKTREE', excludeCommits: [] });
  assert.deepEqual(pickedRange(history, [1], false), { baseRef: 'A', targetRef: 'B', excludeCommits: [] });
  assert.deepEqual(pickedRange(history, [2], true), { baseRef: ':empty', targetRef: 'WORKTREE', excludeCommits: ['C', 'B'] });
});

test('端点净变化忽略中途改回的函数、变量和调用，跳过同步提交后可完全归零', async t => {
  const { dir, write, post, one, draw, view } = await fixture(t, false);
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' });
  const commit = (subject, files) => {
    write(files);
    git('add', '-A');
    git('commit', '-qm', subject);
  };
  const pick = (indices, worktree = false) => pickedRange(
    git('rev-list', 'HEAD').trim().split('\n').map(sha => ({ sha })), indices, worktree);
  const check = async (refs, files, names) => {
    const preview = await (await post('/api/git/selection-files', refs)).json();
    assert.deepEqual(preview, { ok: true, files });
    const query = await one('get_git_changes', refs, prompt);
    assert.equal(query.ok, true, JSON.stringify(query));
    assert.equal(query.noChanges, !files.length);
    assert.deepEqual(query.changedFiles.map(f => f.file).sort(), files);
    assert.deepEqual(query.changedFunctions.map(f => f.name).sort(), names);
    assert.deepEqual(query.changedVars, []);
    assert.deepEqual(query.addedCalls, []);
  };
  // 夹具的第二笔提交改了三个文件，新增 Added 和调用，同时改动了 g_state。
  const before = Object.fromEntries(['app.c', 'lib/ctx.c', 'skip/extra.c'].map(file => [file, git('show', 'HEAD~1:' + file)]));
  commit('sync', { 'external.c': 'void External(void) {}\n' });
  commit('restore', before);
  await check({ baseRef: 'HEAD~3', targetRef: 'HEAD' }, ['external.c'], ['External']);
  await check(pick([0, 2]), [], []);
  commit('net', { 'app.c': before['app.c'].replace('Local(void) {}', 'Local(void) { int i = 1; }') });
  await check(pick([0, 1, 2, 3]), ['app.c', 'external.c'], ['External', 'Local']);
  const selected = pick([0, 1, 3]);
  await check(selected, ['app.c'], ['Local']);
  assert.ok((await draw(selected)).ok);
  assert.deepEqual(states(await view()), { Local: 'modified' });
  write(before);
  await check(pick([0, 1, 3], true), [], []);
});

async function mixedHistory(t, overlap = false) {
  const bench = await fixture(t, false);
  const git = (...args) => execFileSync('git', ['-C', bench.dir, '-c', 'user.name=t', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();
  const commit = (msg, files) => {
    bench.write(files);
    git('add', '-A');
    git('commit', '-qm', msg);
  };
  const first = 'void First(void) { int i = 1; }\n\n// gap\n\nvoid Common(void) {}\n';
  commit('base', { 'part.c': first.replace('i = 1', 'i = 0') });
  commit('first', { 'part.c': first });
  commit('import', { 'part.c': overlap ? first.replace('i = 1', 'i = 2') : first.replace('Common(void) {}', 'Common(void) { int j = 2; }'),
    'lib/sync.c': 'void Link(void) {}\nvoid Unrelated(void) {}\n' });
  commit('last', { 'last.c': 'void Last(void) { Link(); }\n' });
  return { ...bench, git, refs: { baseRef: 'HEAD~3', targetRef: 'HEAD', excludeCommits: ['HEAD~1'] } };
}

test('跨过中间一次提交，同文件不同位置的改动分开统计，关联函数能作为既存节点展开', async t => {
  const { runSteps, git, refs, post, view, draw } = await mixedHistory(t);
  const head = git('rev-parse', 'HEAD');
  const preview = await (await post('/api/git/selection-files', refs)).json();
  assert.deepEqual(preview, { ok: true, files: ['last.c', 'part.c'] });
  assert.ok((await draw({ ...refs, excludeCommits: [] })).ok);
  assert.equal(states(await view()).Link, 'added');
  const { outputs: [query, result] } = await runSteps([
    [['get_git_changes', refs]], [['add_to_canvas', add]],
  ], prompt);
  assert.equal(query.ok, true, JSON.stringify(query));
  assert.deepEqual(query.changedFunctions.map(n => n.name).sort(), ['First', 'Last']);
  assert.deepEqual(query.excludedShas, [git('rev-parse', 'HEAD~1')]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.excludedShas, query.excludedShas);
  const graph = await view();
  assert.deepEqual(states(graph), { First: 'modified', Last: 'added', Link: 'existing' });
  assert.equal(graph.edges.find(e => e.to === 'lib/sync.c::Link').change, 'added');
  const dirty = await (await post('/api/git/selection-files', { ...refs, targetRef: 'WORKTREE' })).json();
  assert.deepEqual(dirty, preview);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('文件精确选择只限制改动起点，未选文件可以沿调用展开，空选和无匹配不扩大范围', async t => {
  const { runSteps, view, draw } = await fixture(t, false);
  const { outputs: [query, result] } = await runSteps([
    [['get_git_changes', { ...range, selectedFiles: ['./app.c'] }]],
    [['add_to_canvas', { ...add, down: 1 }]],
  ], prompt);
  assert.deepEqual(query.changedFiles.map(f => f.file), ['app.c']);
  assert.deepEqual(query.changedFunctions.map(n => n.name).sort(), ['Added', 'Entry']);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.selectedFiles, ['app.c']);
  const original = states(await view());
  assert.deepEqual(original, { Entry: 'modified', Context: 'existing', Extra: 'existing', Added: 'added' });
  for (const selectedFiles of [[], ['missing.c']]) {
    assert.equal((await draw({ ...range, selectedFiles })).ok, false);
    assert.deepEqual(states(await view()), original);
  }
});

test('排除提交有冲突、超出区间或与快照不符时停止，不改画布、工作区或暂存区', async t => {
  const { draw, git, refs, get, one } = await mixedHistory(t, true);
  const before = await get('/api/page?saved=1');
  const { snapshotId } = await one('get_git_changes', range);
  assert.equal((await draw({ ...range, snapshotId, excludeCommits: ['HEAD'] })).ok, false);
  assert.equal((await draw({ ...refs, excludeCommits: [refs.baseRef] })).ok, false);
  const conflict = await draw(refs);
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /重叠/);
  assert.deepEqual(await get('/api/page?saved=1'), before);
  assert.equal(git('status', '--porcelain'), '');
});

test('浏览器勾选不连续提交并精确选择文件，工具参数不能覆盖用户范围', async t => {
  try { resolveChromePath(); } catch (error) { return t.skip(error.message); }
  const bench = await mixedHistory(t);
  const requests = bench.prepareSteps([
    [['get_git_changes', { targetRef: 'WORKTREE', selectedFiles: ['lib/sync.c'] }]],
    [['add_to_canvas', { ...add, baseRef: 'HEAD', targetRef: 'WORKTREE' }]],
  ]);
  const browser = await launchCdp({ url: bench.srv.baseUrl, width: 1360, height: 840 });
  t.after(() => browser.close());
  await browser.waitFor('Boolean(window.__cg?.view)');
  await browser.evaluate('aiBtn.click()');
  await browser.waitFor('document.querySelector("[data-ai-quick=git]")?.offsetWidth');
  await browser.evaluate('document.querySelector("[data-ai-quick=git]").click()');
  await browser.waitFor('document.querySelector(".ai-git-picker summary")');
  await browser.evaluate('document.querySelector(".ai-git-picker summary").click()');
  await browser.waitFor('document.querySelector(".ai-git-commits input")');
  const click = (selector, i = 0) => browser.evaluate('document.querySelectorAll(' + JSON.stringify(selector) + ')[' + i + '].click()');
  await click('.ai-git-commits input', 2);
  await click('.ai-git-actions .sml');
  await browser.waitFor('document.querySelector(".ai-git-files input")');
  assert.deepEqual(await browser.evaluate('[...document.querySelectorAll(".ai-git-files label")].map(n => n.textContent)'), ['last.c', 'part.c']);
  await click('.ai-git-files .tx', 1);
  assert.equal(await browser.evaluate('document.querySelector(".ai-git-actions .pri").disabled'), true);
  await click('.ai-git-files input');
  await click('.ai-git-actions .pri');
  await browser.waitFor('aiNotice.querySelector(".b")?.offsetWidth');
  assert.equal(requests.length, 0);
  await browser.evaluate('aiNotice.querySelector(".b").click()');
  await browser.waitFor('aiMessages.textContent.includes("完成。")');
  assert.equal(requests.length, 3);
  assert.equal(await browser.evaluate('aiReadMode.getAttribute("aria-pressed")'), 'true');
  assert.deepEqual(states(await bench.view()), { Last: 'added', Link: 'existing' });
});

test('Git 默认向上找入口并补新增的直接调用，AI 可在空画布查询全工程并独立控制展开', async t => {
  const bench = await fixture(t, false);
  const source = [
    'void Old(void) {}', 'void Leaf(void) {}', 'void New(void) { Leaf(); }', 'void Peer(void) {}',
    'void ChangeMe(void) { Old(); }', 'void Task_Run(void) { ChangeMe(); Peer(); }',
  ].join('\n') + '\n';
  bench.write({ 'feature.c': source });
  const git = (...args) => execFileSync('git', ['-C', bench.dir, '-c', 'user.name=t', '-c', 'user.email=test@example.invalid', ...args]);
  git('add', '-A');
  git('commit', '-qm', 'original');
  bench.write({ 'feature.c': source.replace('Old();', 'Old(); New();') });
  git('commit', '-qam', 'new call');
  const { outputs: [changes, trace, added], requests } = await bench.runSteps([
    [['get_git_changes', range]],
    [['trace_upstream', { functions: ['ChangeMe'], direction: 'both', depth: 2 }]],
    [['add_to_canvas', { fromGit: true }]],
  ], prompt);
  assert.deepEqual(changes.addedCalls.map(e => [e.from, e.to, e.added]), [['feature.c::ChangeMe', 'feature.c::New', 1]]);
  assert.equal(trace.ok, true, JSON.stringify(trace));
  assert.equal(trace.snapshotId, changes.snapshotId);
  assert.ok(trace.traces[0].directCallees.some(c => c.to === 'feature.c::Old'));
  assert.ok(trace.traces[0].directCallers.some(c => c.from === 'feature.c::Task_Run'));
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.deepEqual(added.downstreamIds, ['feature.c::New']);
  const schema = requests[0].tools.find(t => t.function.name === 'add_to_canvas').function.parameters.properties;
  assert.equal(schema.includeNewCalls.type, 'boolean');
  const graph = await bench.view();
  assert.deepEqual(states(graph), { Task_Run: 'existing', ChangeMe: 'modified', New: 'existing' });
  assert.equal(graph.edges.find(e => e.to === 'feature.c::New').change, 'added');
  assert.ok((await bench.draw({ ...range, includeNewCalls: false })).ok);
  assert.deepEqual(states(await bench.view()), { ChangeMe: 'modified' });
  assert.ok((await bench.draw({ ...range, includeTasks: true, down: 2 })).ok);
  assert.deepEqual(states(await bench.view()), { Task_Run: 'existing', ChangeMe: 'modified', Old: 'existing', New: 'existing', Leaf: 'existing' });
  assert.equal((await bench.draw({ ...range, functions: ['ChangeMe'], excludePaths: ['feature.c'] })).ok, false);
});

test('只选变量定义文件，带入既存读写函数，不扩大到它们的其他改动', async t => {
  const { draw, view, one } = await ioFixture(t);
  const query = await one('get_git_changes', { ...range, selectedFiles: ['app/shared/data.c'] });
  assert.deepEqual(query.changedFunctions, []);
  const result = await draw({ snapshotId: query.snapshotId });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(states(await view()), { Io: 'existing', Shift: 'existing', Demand: 'modified', NewValue: 'added' });
});

async function flowFixture(t, change) {
  const bench = await fixture(t, false);
  const git = (...args) => execFileSync('git', ['-C', bench.dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  const original = {
    'shared/signals.c': 'int Raw;\nint Filtered;\nint Status;\nint Limit;\n',
    'source.c': 'void Sample(void) { Raw = 1; }\n',
    'middle.c': 'void Convert(void) { Filtered = Raw + 1; }\n',
    'sink.c': 'void Display(void) { int rpm = Filtered + 1; }\n',
    'alarm.c': 'void Alarm(void) { int alarm = Status; }\n',
  };
  bench.write(original);
  git('add', '-A');
  git('commit', '-qm', 'original dataflow');
  bench.write(change(original));
  git('add', '-A');
  git('commit', '-qm', 'changed dataflow');
  return bench;
}
const accessEdges = view => view.edges.filter(e => e.kind === 'var')
  .map(e => [e.from.split('::').at(-1), e.to.split('::').at(-1), e.via, e.change]).sort();
const signalEdges = [
  ['Convert', 'Filtered', '写', 'existing'], ['Convert', 'Raw', '读', 'existing'],
  ['Display', 'Filtered', '读', 'existing'], ['Sample', 'Raw', '写', 'existing'],
];

test('三个没有调用关系的改动函数通过两个既存全局变量连起来，查询、自动分组和画布一致', async t => {
  const bench = await flowFixture(t, files => ({
    'source.c': files['source.c'].replace('1', '2'),
    'middle.c': files['middle.c'].replace('1', '3'),
    'sink.c': files['sink.c'].replace('1', '4'),
  }));
  const { outputs: [query, trace, added], requests } = await bench.runSteps([
    [['get_git_changes', range]],
    [['inspect_dataflow', { target: 'Sample', peer: 'Display' }]],
    [['add_to_canvas', { fromGit: true }]],
  ], prompt);
  assert.equal(trace.ok, true, JSON.stringify(trace));
  assert.equal(trace.snapshotId, query.snapshotId);
  assert.deepEqual(trace.rwPaths[0].nodes, ['source.c::Sample', 'var::Raw', 'middle.c::Convert', 'var::Filtered', 'sink.c::Display']);
  const schema = requests[0].tools.find(t => t.function.name === 'add_to_canvas').function.parameters.properties;
  assert.equal(schema.includeDataflow.type, 'boolean');
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.bookmarks, undefined);
  const graph = await bench.view();
  assert.deepEqual(states(graph), { Sample: 'modified', Convert: 'modified', Display: 'modified', Raw: 'existing', Filtered: 'existing' });
  assert.deepEqual(accessEdges(graph), signalEdges);
  assert.equal(graph.edges.length, 4);
  assert.deepEqual(query.changedVars, []);
  assert.deepEqual(query.newlyReferencedVars, []);
  assert.deepEqual(query.dataflow.map(v => [v.name, v.writers, v.readers]).sort(), [
    ['Filtered', ['middle.c::Convert'], ['sink.c::Display']], ['Raw', ['source.c::Sample'], ['middle.c::Convert']],
  ]);
  assert.ok((await bench.draw({ ...range, functions: ['Sample', 'Convert', 'Display'] })).ok);
  assert.deepEqual(accessEdges(await bench.view()), signalEdges);
  assert.ok((await bench.draw({ ...range, includeDataflow: false })).ok);
  assert.deepEqual(states(await bench.view()), { Sample: 'modified', Convert: 'modified', Display: 'modified' });
});

test('两端修改，中间传递函数未变，跨文件数据流保留既存中间节点，排除路径后不会自动补回', async t => {
  const bench = await flowFixture(t, files => ({
    'source.c': files['source.c'].replace('1', '2'),
    'sink.c': files['sink.c'].replace('1', '7'),
  }));
  const result = await bench.draw({ ...range, splitByGroup: true, selectedFiles: ['source.c', 'sink.c'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.bookmarks, undefined);
  const graph = await bench.view();
  assert.deepEqual(states(graph), { Sample: 'modified', Convert: 'existing', Display: 'modified', Raw: 'existing', Filtered: 'existing' });
  assert.deepEqual(accessEdges(graph), signalEdges);
  assert.ok((await bench.draw({ ...range, excludePaths: ['shared'] })).ok);
  assert.deepEqual(states(await bench.view()), { Sample: 'modified', Display: 'modified' });
});

test('只新增写入关系时也补齐既存读取者，变量和读取关系保持既存', async t => {
  const bench = await flowFixture(t, files => ({ 'source.c': files['source.c'].replace('Raw = 1;', 'Raw = 1; Status = 1;') }));
  const result = await bench.draw(range);
  assert.equal(result.ok, true, JSON.stringify(result));
  const graph = await bench.view();
  assert.deepEqual(states(graph), { Sample: 'modified', Alarm: 'existing', Status: 'existing' });
  assert.deepEqual(accessEdges(graph), [['Alarm', 'Status', '读', 'existing'], ['Sample', 'Status', '写', 'added']]);
});

test('间接写入结构体成员只补齐读取同一成员的函数，其他成员不串入', async t => {
  const bench = await fixture(t, false);
  const git = (...args) => execFileSync('git', ['-C', bench.dir, '-c', 'user.name=t', '-c', 'user.email=test@example.invalid', ...args]);
  const original = [
    'typedef struct { int rpm, flag; } Sensor;',
    'Sensor state;',
    'void Update(void) { Sensor *p = &state; p->rpm = 1; }',
    'int Rpm(void) { const Sensor *p = &state; return p->rpm; }',
    'int Flag(void) { return state.flag; }',
  ].join('\n') + '\n';
  bench.write({ 'unit.c': original });
  git('add', '-A');
  git('commit', '-qm', 'original members');
  bench.write({ 'unit.c': original.replace('rpm = 1', 'rpm = 2') });
  git('commit', '-qam', 'changed write');
  const { outputs: [query, result] } = await bench.runSteps([
    [['get_git_changes', range]], [['add_to_canvas', { fromGit: true }]],
  ], prompt);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(query.dataflow.map(v => v.readers), [['unit.c::Rpm']]);
  const graph = await bench.view();
  assert.deepEqual(states(graph), { Update: 'modified', state: 'existing', Rpm: 'existing' });
  assert.deepEqual(accessEdges(graph), [['Rpm', 'state', '读', 'existing'], ['Update', 'state', '写', 'existing']]);
});

test('并发追加不同差分路径时合并中转目标，不恢复本地已移除的目标', () => {
  const path = (...taskTargets) => ({ roots: ['Task'], expansions: [{ root: 'Bridge', up: 0, down: 0, taskTargets }] });
  const merged = mergeScope(path('Removed'), path('Mine'), path('Removed', 'Theirs'));
  assert.deepEqual(merged.expansions, path('Mine', 'Theirs').expansions);
  const shared = mergeScope({ roots: ['Task'] }, path('Mine'), path('Theirs'));
  assert.deepEqual(shared.expansions, path('Mine', 'Theirs').expansions);
});

async function taskPathFixture(t) {
  const bench = await fixture(t, false);
  const git = (...args) => execFileSync('git', ['-C', bench.dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  const source = num => [
    'int Signal;',
    'void First(void) { int i = ' + num + '; }',
    'void Second(void) { int j = ' + num + '; }',
    'void Other(void) {}',
    'void Bridge(void) { Other(); First(); Second(); Signal = 1; }',
    'void Task_10ms(void) { Bridge(); }',
  ].join('\n') + '\n';
  bench.write({ 'path.c': source(1) });
  git('add', '-A');
  git('commit', '-qm', 'base');
  bench.write({ 'path.c': source(2) });
  git('commit', '-qam', 'two leaves');
  const id = name => 'path.c::' + name;
  const init = async roots => {
    const response = await bench.post('/api/page', { roots: roots.map(id), up: 0, down: 0, groupMode: 'file', vars: ['var::Signal'] });
    assert.ok((await response.json()).ok);
  };
  const append = async functions => {
    const result = await bench.draw({ ...range, mode: 'add', includeTasks: true, functions });
    assert.equal(result.ok, true, JSON.stringify(result));
    return bench.view();
  };
  return { ...bench, id, init, append };
}

const bridgeCalls = v => v.edges.filter(e => e.from === 'path.c::Bridge' && e.kind === 'direct')
  .map(e => e.to.split('::').at(-1)).sort();

test('Git 追加仅限 TASK 中转函数的路径出边，保留同屏兄弟节点、读写边和多个改动路径', async t => {
  const { init, append, id, get, post } = await taskPathFixture(t);
  await init(['Other']);
  const one = await append(['First']);
  assert.deepEqual(one.nodes.map(n => n.name).sort(), ['Bridge', 'First', 'Other', 'Signal', 'Task_10ms']);
  assert.deepEqual(bridgeCalls(one), ['First']);
  assert.ok(one.edges.some(e => e.from === id('Task_10ms') && e.to === id('Bridge')));
  assert.ok(one.edges.some(e => e.from === id('Bridge') && e.to === 'var::Signal' && e.via === '写'));
  const both = await append(['Second']);
  assert.deepEqual(bridgeCalls(both), ['First', 'Second']);
  const { page } = await get('/api/page');
  const { bookmark } = await (await post('/api/bookmarks', { ...page, name: '分支' })).json();
  assert.deepEqual(bridgeCalls(await (await post('/api/view', bookmark)).json()), ['First', 'Second']);
  const expansions = [...bookmark.expansions, { root: id('Bridge'), up: 0, down: 1 }];
  assert.deepEqual(bridgeCalls(await (await post('/api/view', { ...bookmark, expansions })).json()), ['First', 'Other', 'Second']);
});

test('Git 追加保留原画布已显示的中转调用，分组书签各自记录自己的路径', async t => {
  const { init, append, draw, get, post, id } = await taskPathFixture(t);
  await init(['Other', 'Bridge']);
  assert.deepEqual(bridgeCalls(await append(['First'])), ['First', 'Other']);
  const result = await draw({ ...range, includeTasks: true, groups: [
    { name: '甲', functions: ['First'] }, { name: '乙', functions: ['Second'] },
  ] });
  assert.ok(result.ok, JSON.stringify(result));
  const { list } = await get('/api/bookmarks');
  for (const [name, target] of [['甲', 'First'], ['乙', 'Second']]) {
    const mark = list.find(m => m.name === name);
    assert.ok(mark);
    const body = { ...mark, expansions: [...mark.expansions, { root: id('Other'), up: 0, down: 0 }] };
    const view = await (await post('/api/view?preview=1', body)).json();
    assert.deepEqual(bridgeCalls(view), [target]);
  }
});

test('POST 画布逐方向采用请求体层数，查询参数优先，旧 GET 保留默认值', async t => {
  const { get, post } = await toolBench(t, {
    'app.c': 'void Added(void) {}\nvoid Context(void) {}\nvoid Extra(void) {}\nvoid Entry(void) { Context(); Added(); Extra(); }\n',
  });
  const body = { roots: ['app.c::Added'], up: 0, down: 0 };
  const names = async (query, patch = {}) => (await (await post('/api/view' + query, { ...body, ...patch })).json()).nodes.map(n => n.name).sort();
  assert.deepEqual(await names(''), ['Added']);
  assert.deepEqual(await names('?up=1'), ['Added', 'Entry']);
  assert.deepEqual(await names('?up=', { up: 1 }), ['Added', 'Entry']);
  assert.deepEqual(await names('?up=0', { up: 1 }), ['Added']);
  assert.equal((await post('/api/view?up=', { ...body, up: 21 })).status, 400);
  assert.deepEqual(await names('?down=0', { roots: ['app.c::Entry'], down: 1 }), ['Entry']);
  assert.deepEqual(await names('?up=0', { roots: ['app.c::Entry'], down: 1 }), ['Added', 'Context', 'Entry', 'Extra']);
  assert.deepEqual((await get('/api/view?root=app.c%3A%3AAdded')).nodes.map(n => n.name).sort(), ['Added', 'Entry']);
  for (const up of [-1, 1.5, 21, '0']) assert.equal((await post('/api/view', { ...body, up })).status, 400);
});
