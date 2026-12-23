import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { taskId, shiftId, threeVehicles, toolBench } from './fixtures/ai-tool-bench.js';

test('助手只读追问与 Tab 同权，按完整文件编号加入异车型定义，保留正文检索', async t => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const files = threeVehicles(), bench = await toolBench(t, files);
  const target = shiftId('x222'), file = target.split('::')[0];
  await bench.post('/api/page', { roots: [taskId('x223')], up: 0, down: 3 });
  const evidence = [{ file, startLine: 1, endLine: 6, source: files[file].split('\n').slice(0, 6).join('\n') }];
  await bench.post('/api/ai/chats', { activeId: 'one', threads: [
    { id: 'one', title: '换挡', updatedAt: 3, messages: [
      { role: 'user', text: '换挡由谁调用？' },
      { role: 'assistant', text: '查阅 `' + target + '` 的调用位置。', evidence, completed: true, tools: [{ name: 'inspect_function', ok: true }] },
    ] },
    { id: 'two', title: '另一个问题', updatedAt: 2, messages: [{ role: 'user', text: '检查冷机油压' }, { role: 'assistant', text: '待复核。', completed: true }] },
  ] });
  const br = await launchCdp({ url: bench.srv.baseUrl, width: 1580, height: 930 });
  t.after(() => br.close());
  const ev = code => br.evaluate(code), wait = code => br.waitFor(code);
  const shot = async name => {
    if (process.env.TCU_AI_PROOF_DIR) await br.screenshot(path.join(process.env.TCU_AI_PROOF_DIR, 'assistant-' + name + '.png'));
  };
  await wait('window.__cg?.view?.nodes.some(n => n.id === ' + JSON.stringify(shiftId('x223')) + ')');
  await ev('aiBtn.click()');
  await wait("aiModel.value === 'mock' && !aiFollowups.hidden && document.querySelector('.ai-msg-text .sym')");
  assert.equal(await ev("document.querySelector('.ai-msg-text .sym').dataset.aiSym"), target);
  assert.equal(await ev("document.querySelector('[data-end=sources]').title"), file + ':1–6');
  const shown = id => ev('__cg.view.nodes.some(n => n.id === ' + JSON.stringify(id) + ')');
  assert.equal(await shown(target), false);
  for (const w of [620, 340]) {
    await ev("document.getElementById('app').style.setProperty('--ai-dock-width', '" + w + "px')");
    await ev('Promise.all(aiDrawer.getAnimations().map(a=>a.finished))');
    assert.doesNotMatch(await ev("aiPromptInput.placeholder + aiFollowups.querySelector('.tx').title"), /apply_labels|find_symbols|_canvas/);
    assert.equal(await ev('aiFollowups.scrollWidth <= aiFollowups.clientWidth + 1'), true);
    await shot(w);
  }
  await ev("document.querySelector('.ai-msg-text .sym').click()");
  await wait("document.querySelector('[data-card=add]')");
  await shot('card');
  await ev("document.querySelector('[data-card=add]').click()");
  await wait('__cg.view.nodes.some(n=>n.id===' + JSON.stringify(target) + ')');
  assert.equal(await shown(shiftId('x251')), false);
  assert.equal(await shown(shiftId('x223')), true);
  await wait('__cg.aiOverlay?.nodeIds[0]===' + JSON.stringify(target));
  await shot('added');
  await br.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  await ev("aiThreads.click(); aiThreadSearch.value = '冷机油压'; aiThreadSearch.dispatchEvent(new Event('input'))");
  await wait("document.querySelector('.op[data-thread=two]')");
  assert.equal(await ev("document.querySelectorAll('.op[data-thread]').length"), 1);
  await shot('search');
  await ev("document.querySelector('.op[data-thread=two]').click()");
  await wait("aiMessages.textContent.includes('冷机油压') && !aiFollowups.hidden");
  await ev(`import('/lib/api.js').then(({ api }) => {
    const send = api.aiChat;
    window.proofTurns = [];
    api.aiChat = (body, signal) => { proofTurns.push(body); return send(body, signal); };
  })`);
  await ev('aiPromptInput.focus()');
  await br.pressKey({ key: 'Tab', code: 'Tab', vk: 9 });
  assert.equal(await ev('aiPromptInput.value'), await ev("aiFollowups.querySelector('.tx').textContent"));
  await ev('aiSendChat.click()');
  await wait("document.querySelector('#aiNotice .b.edit')");
  await shot('consent');
  assert.equal(await ev('proofTurns.length'), 0);
  await ev("document.querySelector('#aiNotice .b:not(.edit)').click()");
  assert.equal(await ev('proofTurns.length'), 0);
  await ev('aiSendChat.click()');
  await ev("document.querySelector('#aiNotice .b.edit').click()");
  await wait('proofTurns.length === 1 && aiStopChat.hidden && !aiFollowups.hidden');
  await ev("aiFollowups.querySelector('.tx').click()");
  assert.equal(await ev('proofTurns.length'), 1);
  await ev("document.querySelector('#aiNotice .b.edit').click()");
  await wait('proofTurns.length === 2 && aiStopChat.hidden');
  assert.deepEqual(await ev('proofTurns.map(turn => turn.accessMode)'), ['edit', 'edit']);
  assert.equal(await ev('proofTurns[0].prompt === proofTurns[1].prompt'), true);
  assert.equal(await ev("aiReadMode.getAttribute('aria-pressed')"), 'true');
});
