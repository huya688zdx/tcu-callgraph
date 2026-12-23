import test from 'node:test';
import assert from 'node:assert/strict';
import { eventPage } from './fixtures/ai-page.js';
import { shiftId } from './fixtures/ai-tool-bench.js';

test('时间轴上助手改的一条回到当时的提问，回执也能打开时间轴里的这几条', async t => {
  const page = await eventPage(t);
  if (!page) return;
  const { browser, ev, setCalls, post, srv } = page;
  const send = async (text, calls = []) => {
    setCalls(calls);
    const before = await ev("document.querySelectorAll('.ai-msg.assistant').length");
    await ev(`aiPromptInput.value = ${JSON.stringify(text)}; aiPromptInput.dispatchEvent(new Event('input')); aiSendChat.click()`);
    await browser.waitFor(`document.querySelectorAll('.ai-msg.assistant').length > ${before} && aiStopChat.hidden && !document.querySelector('.ai-msg.assistant:last-child .spin')`, { timeoutMs: 20000 });
  };
  await ev('aiAccessMode.click()');
  await send('先随便问一句');
  const other = shiftId('x222');
  await send('把 x222 的换挡加进来', [['add_to_canvas', { functions: [other], includeTasks: false }], ['apply_labels', { labels: [{ target: shiftId('x223'), labels: ['コール順1'] }] }], ['manage_bookmarks', { action: 'save', name: '对照' }]]);
  const change = await ev("document.querySelector('.ai-change').dataset.changeset");
  const events = (await (await fetch(srv.baseUrl + '/api/events?limit=50')).json()).events, marked = events.filter(event => event.ctx?.changesetId === change);
  assert.ok(marked.some(event => event.op === 'view.compose') && marked.some(event => event.op === 'bookmark.save'), JSON.stringify(events.map(event => [event.op, event.actor, event.ctx])));
  assert.ok(marked.every(event => event.actor === 'ai'), '别人写下的不带这个编号');
  assert.equal(events.filter(event => event.actor === 'ai' && !event.ctx?.changesetId).length, 0);

  // 换到别的对话，收起助手，再从时间轴回来。
  await ev('aiNewChat.click(); aiDrawerClose.click(); timelineBtn.click()');
  await browser.waitFor("Boolean(document.querySelector('#timelineList .ev-turn'))");
  await ev("document.querySelector('#timelineList .ev-turn').click()");
  await browser.waitFor("aiDrawer.classList.contains('show') && document.activeElement?.closest('.ai-change')");
  assert.deepEqual(await ev("[document.activeElement.closest('.ai-change').dataset.changeset, document.querySelector('#timelineModal').classList.contains('show'), __cg.at || 0]"), [change, false, 0], '只回到提问，不进入回看');

  // 画布后来又改过：不能一键撤销，回执里给出时间轴，只列这次提问改的。
  assert.ok((await post('/api/overlay', { nodeId: other, data: { note: '后来改的' } })).ok);
  await browser.send('Page.reload');
  await page.open();
  await browser.waitFor("Boolean(document.querySelector('.ai-change [data-change=timeline]'))");
  assert.equal(await ev("Boolean(document.querySelector('.ai-change .ai-undo-btn'))"), false);
  await ev("document.querySelector('.ai-change [data-change=timeline]').click()");
  await browser.waitFor("timelineModal.classList.contains('show') && Boolean(document.querySelector('#timelineList .ev'))");
  assert.deepEqual(await ev("[document.querySelectorAll('#timelineList .ev:not(:has(.ev-turn))').length, document.querySelectorAll('#tlChips .on').length, /这次提问/.test(tlCount.textContent)]"), [0, 0, true]);
  // 「全部」回到完整的时间轴。
  await ev("document.querySelector('#tlChips [data-level=\"\"][data-ops=\"\"]').click()");
  await browser.waitFor("document.querySelectorAll('#timelineList .ev:not(:has(.ev-turn))').length > 0");
});

test('对话删掉以后，时间轴上那一条只说明对话不在了', async t => {
  const page = await eventPage(t);
  if (!page) return;
  const { browser, ev } = page;
  await ev("import('/lib/hooks.js').then(({ hooks }) => hooks.showTurn('gone-turn'))");
  await browser.waitFor("!aiNotice.hidden && /对话已经不在/.test(aiNotice.textContent)");
});
