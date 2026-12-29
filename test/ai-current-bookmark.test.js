import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { toolBench } from './fixtures/ai-tool-bench.mjs';
import { canvasEditIntent, requestsBookmarkUpdate } from '../src/core/ai-agent.js';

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

test('分句匹配保存与另存请求，否定拆分、询问保存方法不会授权写入', () => {
  const page = { activeBookmark: { id: 1 }, vars: ['g'] };
  for (const text of ['给当前图补上 Extra，不要拆成新的书签', '补上 Extra，怎么保存书签？',
    'この図に Extra を追加、ブックマークを保存しないで', "Add Extra to this graph, don't split or save the current bookmark"]) {
    assert.equal(canvasEditIntent(text, page), 'current', text);
    assert.equal(requestsBookmarkUpdate(text), false, text);
  }
  for (const text of ['补上 Extra，保存到当前书签', 'この図に追加、ブックマークを保存して',
    'Add Extra and save the current bookmark']) assert.equal(requestsBookmarkUpdate(text), true, text);
  assert.equal(canvasEditIntent('把 A 和 B 分别画到新书签', page), 'new');
});

test('补图默认不保存，明确不保存时模型也不能更新或删除当前书签', async t => {
  const { runSteps, one, id, page, marks, original } = await twoBookmarks(t);
  const add = ['add_to_canvas', { functions: ['Extra'], includeTasks: false }];
  const update = ['manage_bookmarks', { action: 'update', id }];
  const { outputs } = await runSteps([[add], [update]], { prompt: '把Extra补到当前图，不要保存书签' });
  assert.equal(outputs[0].ok, true);
  assert.equal(outputs[1].ok, false);
  assert.equal((await page()).activeBookmark.id, id);
  const request = { prompt: '当前图追加 Extra' };
  assert.equal((await one(...update, request)).ok, false);
  assert.equal((await one('manage_bookmarks', { action: 'delete', id }, request)).ok, false);
  assert.deepEqual(await marks(), original);
  const saved = await one(...update, { prompt: '把 Extra 补到当前图并保存当前书签' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const next = await marks();
  assert.equal(next.length, 2);
  assert.equal(next.find(b => b.id === id).revision, original.find(b => b.id === id).revision + 1);
  assert.deepEqual(next.find(b => b.id !== id), original.find(b => b.id !== id));
});

test('不要拆成新书签仍属于补图，不能被模型误传的替换和另存参数覆盖', async t => {
  const { one, id, page, marks, original } = await twoBookmarks(t);
  const before = await page();
  const result = await one('add_to_canvas', {
    functions: ['Extra'], includeTasks: false, mode: 'replace', bookmarkName: '误拆图',
  }, { prompt: '当前图追加 Extra，不要拆成新的书签' });
  assert.equal(result.ok, true, JSON.stringify(result));
  const after = await page();
  assert.equal(after.activeBookmark?.id, id);
  assert.deepEqual(after.roots, before.roots);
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
