import test from 'node:test';
import assert from 'node:assert/strict';
import { openWorkspace } from './fixtures/workspace.js';

test('助手历史长清单可查全、保留警告、展开步骤并按正文切换对话', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const items = Array.from({ length: 24 }, (_, i) => '- `module.c::Check_' + i + '`').concat('- 未确认运行顺序');
  const tools = [{ name: 'inspect_function', target: 'main.c::shift_mid', access: 'read', ok: true,
    durationMs: 42, digest: 'id=main.c::shift_mid', summary: 'shift_mid → shift_leaf' },
    { name: 'read_source', access: 'read', ok: false, summary: '当前文件无法读取' }];
  const messages = [{ role: 'user', text: '检查调用位置' }, { role: 'assistant', text: items.join('\n'), tools, completed: true }];
  await ws.post('/api/ai/chats', { activeId: 'a', threads: [{ id: 'a', title: '位置', messages },
    { id: 'b', title: '其他', messages: [{ role: 'user', text: '查询换挡分支' }] }] });
  const u = await ws.window();
  await u.click('#aiBtn');
  await u.click('[data-ai-tab=chat]');
  await u.br.waitFor("document.querySelector('.ai-results-toggle')");
  const visible = () => u.evaluate("Array.from(document.querySelectorAll('.ai-msg-text li:not([hidden])'), row => row.textContent)");
  assert.ok(await u.evaluate(`(() => {
    const q = document.querySelector('.ai-msg.user'), a = document.querySelector('.ai-msg.assistant');
    return q.getBoundingClientRect().left > a.getBoundingClientRect().left &&
      getComputedStyle(q).backgroundColor !== getComputedStyle(a).backgroundColor;
  })()`), '提问靠右，底色与回答不同');
  assert.equal((await visible()).length, 4);
  assert.equal((await visible()).at(-1), '未确认运行顺序');
  assert.equal(await u.evaluate("document.querySelector('.ai-investigate').open"), false);
  assert.match(await u.evaluate("document.querySelector('.ai-step-warning').innerText"), /无法读取/);
  await u.click('.ai-results-toggle');
  assert.equal((await visible()).length, 25);
  await u.type('.ai-results-filter', 'Check_23');
  assert.deepEqual(await visible(), ['module.c::Check_23']);
  await u.click('.ai-investigate summary');
  assert.match(await u.evaluate("document.querySelector('.ai-step-head').innerText"), /42 ms/);
  assert.equal(await u.evaluate("document.querySelector('.ai-tool-digest').innerText"), 'id=main.c::shift_mid');
  await u.click('#aiFindChat');
  await u.type('#aiFindInput', '换挡分支');
  await u.click('#aiFindList button');
  assert.equal(await u.evaluate("document.querySelector('.ai-msg.user').textContent.trim()"), '查询换挡分支');
});
