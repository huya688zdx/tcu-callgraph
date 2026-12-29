import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { toolBench } from './fixtures/ai-tool-bench.mjs';

async function twoBookmarks(t) {
  const bench = await toolBench(t, { 'app.c': 'void Before(void) {}\n' }, { prepare(dir) {
    const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=test@example.invalid', ...args]);
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('add', '-A');
    git('commit', '-qm', 'before');
  } });
  bench.write({ 'app.c': 'void Before(void) {}\nvoid Leaf(void) {}\nvoid A(void) { Leaf(); }\nvoid B(void) {}\nvoid Extra(void) {}\n' });
  const initial = await bench.one('add_to_canvas', { fromGit: true, includeTasks: false, groups: [
    { name: '油压图', functions: ['A', 'Leaf'] }, { name: '诊断图', functions: ['B'] },
  ] }, { prompt: '按未提交修改新建油压和诊断两个书签' });
  assert.equal(initial.ok, true, JSON.stringify(initial));
  const marks = async () => (await bench.get('/api/bookmarks')).list;
  const original = await marks();
  assert.equal(original.length, 2);
  const a = original.find(b => b.name === '油压图');
  const { id, name, revision } = a;
  const page = async () => (await bench.get('/api/page?saved=1')).page;
  await bench.post('/api/page', { roots: a.roots, expansions: a.expansions, vars: a.vars, up: a.up, down: a.down,
    group: true, groupMode: 'file', activeBookmark: { id, name, revision }, canvas: 'canvas-a' });
  return { ...bench, marks, original, page, id };
}

test('本地 AI 追加保留当前 Git 书签、原有连接和其他图，模型误传另存或替换也可撤销', async t => {
  const { run, page, post, id, marks, original } = await twoBookmarks(t);
  const before = await page();
  assert.equal(before.activeBookmark.id, id);
  const add = () => run([['add_to_canvas', {
    functions: ['Extra'], includeTasks: false, fromGit: true, mode: 'replace', bookmarkName: '模型自取的新书签',
  }]], { prompt: '这张图漏了 Extra，请补到当前画布里' });
  const first = await add();
  assert.equal(first.outputs[0].ok, true, JSON.stringify(first.outputs));
  const after = await page();
  assert.equal(after.activeBookmark?.id, id);
  assert.equal(after.canvas, before.canvas);
  assert.deepEqual(after.roots, before.roots);
  const view = await (await post('/api/view', after)).json();
  assert.deepEqual(view.nodes.map(n => n.name).sort(), ['A', 'Extra', 'Leaf']);
  assert.ok(view.edges.some(e => e.from === 'app.c::A' && e.to === 'app.c::Leaf'));
  assert.deepEqual(await marks(), original);
  const undo = await post('/api/ai/undo-changeset', { changesetId: first.changeset });
  assert.ok((await undo.json()).ok);
  assert.equal((await page()).activeBookmark?.id, id);
  assert.deepEqual((await page()).expansions, before.expansions);
  await add();
  await add();
  assert.deepEqual((await page()).expansions, after.expansions);
  assert.deepEqual(await marks(), original);
});

test('当前画布追加时不自动拆分，也不能另用书签工具保存到其他图', async t => {
  const { one, page, marks, original, id } = await twoBookmarks(t);
  const request = { prompt: '把遗漏的改动加入当前图，不要新建书签' };
  const result = await one('add_to_canvas', { fromGit: true, splitByGroup: true, includeTasks: false }, request);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.updatedCurrentCanvas, true);
  assert.equal((await page()).activeBookmark?.id, id);
  const other = original.find(b => b.id !== id);
  for (const args of [{ action: 'save', name: '追加副本' }, { action: 'update', id: other.id }]) {
    const blocked = await one('manage_bookmarks', args, request);
    assert.equal(blocked.ok, false);
  }
  assert.deepEqual(await marks(), original);
});

test('两张图之间目标不清先提问，模型思考期间切图也不写入新页面', async t => {
  const { run, page, post, marks, original, id } = await twoBookmarks(t);
  const before = await page();
  const add = [['add_to_canvas', { functions: ['Extra'], includeTasks: false, bookmarkName: '误建图' }]];
  const question = await run(add, { prompt: '请把 Extra 加入刚才两张图的其中一张' });
  const asked = question.events.find(e => e.type === 'question');
  assert.deepEqual(asked.options.map(o => o.label), ['油压图']);
  const wrong = await run(add, { prompt: '诊断图', history: [{ role: 'assistant', content: asked.question }] });
  assert.ok(wrong.events.some(e => e.type === 'question'));
  const named = await run(add, { prompt: '给诊断图补上 Extra' });
  assert.ok(named.events.some(e => e.type === 'question'));
  assert.deepEqual(await page(), before);
  const other = original.find(b => b.id !== id);
  const switched = await run(async () => {
    await post('/api/page', { ...before, roots: other.roots, expansions: other.expansions, canvas: 'canvas-b',
      activeBookmark: { id: other.id, name: other.name, revision: other.revision } });
    return add;
  }, { prompt: '给当前图补上 Extra' });
  assert.equal(switched.outputs[0].ok, false);
  assert.equal((await page()).activeBookmark.id, other.id);
  assert.deepEqual((await page()).expansions, other.expansions);
  assert.deepEqual(await marks(), original);
});

test('明确指定另存时可以新建书签', async t => {
  const { one, marks } = await twoBookmarks(t);
  const result = await one('add_to_canvas', { functions: ['Extra'], includeTasks: false, bookmarkName: '新建图' },
    { prompt: '用 Extra 单独新建书签新建图' });
  assert.equal(result.ok, true);
  assert.equal((await marks()).length, 3);
});
