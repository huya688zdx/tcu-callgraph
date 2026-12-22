import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeChats, sanitizeChats } from '../src/core/ai-chats.js';

test('对话保存：长回答和长对话不再悄悄截断，只传改过的对话也能还原全部', () => {
  const long = 'x'.repeat(20000);
  const saved = sanitizeChats({ activeId: 'a', threads: [{ id: 'a', updatedAt: 1, messages: [{ role: 'user', text: '问' }, { role: 'assistant', text: long }] },
    { id: 'b', updatedAt: 2, messages: Array.from({ length: 230 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'm' + i })) }] });
  assert.equal(saved.threads[0].messages[1].text, long);
  assert.equal(saved.threads[1].messages.length, 200);
  assert.equal(saved.threads[1].omittedMessages, 30);
  const huge = sanitizeChats({ activeId: 'a', threads: [{ id: 'a', messages: [{ role: 'assistant', text: 'y'.repeat(60100) }] }] });
  assert.equal(huge.threads[0].messages[0].textOmitted, 100);
  assert.deepEqual(sanitizeChats(huge), huge, '再次保存不会累加省略数');

  const { chats, missing } = mergeChats(saved, { partial: true, activeId: 'c', order: ['c', 'a', 'gone'], threads: [{ id: 'c', updatedAt: 3, messages: [{ role: 'user', text: '新' }] }] });
  assert.deepEqual(chats.threads.map(thread => thread.id), ['c', 'a']);
  assert.deepEqual(chats.threads[1], saved.threads[0]);
  assert.deepEqual(missing, ['gone']);

  const heavy = { activeId: 't0', threads: Array.from({ length: 30 }, (_, i) => ({ id: 't' + i, updatedAt: i, messages: Array.from({ length: 60 }, () => ({ role: 'assistant', text: 'z'.repeat(4000) })) })) };
  const bounded = sanitizeChats(heavy);
  assert.equal(bounded.threads.find(thread => thread.id === 't0').messages.length, 60, '当前对话最后处理');
  assert.ok(JSON.stringify(bounded).length < 4_400_000);
  for (const thread of bounded.threads) assert.equal(thread.messages.length + (thread.omittedMessages || 0), 60);
});
