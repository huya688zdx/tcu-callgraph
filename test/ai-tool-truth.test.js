import test from 'node:test';
import assert from 'node:assert/strict';
import { toolBench } from './fixtures/ai-tool-bench.mjs';
import { mergeChats } from '../src/core/ai-chats.js';

const range = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const define = (name, body = '', type = 'void') => `${type} ${name}(void)\n{\n${body && `    ${body}\n`}}\n`;
const base = id => String(id).split('::').pop();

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
