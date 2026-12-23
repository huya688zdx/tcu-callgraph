import test from 'node:test';
import assert from 'node:assert/strict';
import { eventPage } from './fixtures/ai-page.js';
import { shiftId } from './fixtures/ai-tool-bench.js';
import { readableQuestion, titleOf } from '../web/lib/ai-history.js';

test('引用的话和要问的分开：标题只写要问的', () => {
  assert.deepEqual(readableQuestion({ text: '> 限幅 0–921\n> 第二行\n\n这个上限从哪来？' }), { quote: '限幅 0–921\n第二行', text: '这个上限从哪来？' });
  assert.equal(titleOf({ text: '> 限幅 0–921\n\n上限从哪来？再说一句' }), '上限从哪来');
  // 只有引用、或者比较符号开头的一行，照原样。
  assert.deepEqual(readableQuestion({ text: '> 只有引用' }), { text: '> 只有引用' });
  assert.deepEqual(readableQuestion({ text: '/git > a' }).command, '/git');
});

test('选中回答里的一段，引用进输入框：写完整编号，留着已经写好的字，发出去以后分开显示', async t => {
  const page = await eventPage(t);
  if (!page) return;
  const { browser, ev, ask, push } = page;
  await ask('滑差怎么算');
  await push({ type: 'done', answer: `由 \`${shiftId('x223')}\` 计算，<img src=x onerror=boom()> 不生效。\n\n第二段说明。` });
  await ev('over()');
  await browser.waitFor("aiStopChat.hidden && Boolean(document.querySelector('.ai-msg.assistant .ai-msg-text .sym'))");
  await ev(`(() => {
    aiPromptInput.value = '哪里写入？'; aiPromptInput.dispatchEvent(new Event('input'));
    const first = document.querySelector('.ai-msg.assistant .ai-msg-text p'), range = document.createRange();
    range.selectNodeContents(first); getSelection().removeAllRanges(); getSelection().addRange(range);
    aiMessages.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  })()`);
  await browser.waitFor("document.querySelector('.quote')?.hidden === false");
  assert.deepEqual(await ev("(() => { const a = document.querySelector('.quote').getBoundingClientRect(), b = aiMessages.getBoundingClientRect(); return [a.top >= b.top, a.bottom <= b.bottom, a.right <= b.right, b.width > 380]; })()"), [true, true, true, true], '按钮整个看得见，不挤占正文');
  await ev("document.querySelector('.quote').click()");
  const value = await ev('aiPromptInput.value');
  assert.ok(value.startsWith(`> 由 ${shiftId('x223')} 计算`), value);
  assert.ok(value.endsWith('\n\n哪里写入？'));
  assert.deepEqual(await ev("[document.querySelector('.quote').hidden, document.activeElement.id, getSelection().toString()]"), [true, 'aiPromptInput', '']);

  await ev('aiSendChat.click()');
  await browser.waitFor("document.querySelectorAll('.ai-msg.user').length === 2");
  assert.deepEqual(await ev("[...document.querySelectorAll('.ai-msg.user:nth-last-child(2) :is(.q, .qt)')].map(el => el.className + ':' + el.textContent.slice(0, 12))"), ['q:哪里写入？', `qt:由 ${shiftId('x223')}`.slice(0, 15)]);
  assert.equal(await ev("document.querySelectorAll('#aiMessages img').length"), 0);
  assert.ok((await ev('window.sent.prompt')).startsWith('> 由 '), '模型收到引用和问题');
});
