import test from 'node:test';
import assert from 'node:assert/strict';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { shiftId, taskId, threeVehicles, toolBench, VEHICLES } from './fixtures/ai-tool-bench.js';

const SAT = 'common/lib.c::Lib_Sat', TASK = taskId('x223'), MAIN = shiftId('x223', 'Shift_Main'), CALC = shiftId('x223');

/** 打开助手的真实页面。ask 让模型按给定的调用查一轮。 */
async function figurePage(t, { files = threeVehicles(), page, threads, width = 1400, height = 900 } = {}) {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return null; }
  const bench = await toolBench(t, files);
  await bench.post('/api/page', page || { roots: [TASK], up: 0, down: 3 });
  if (threads) await bench.post('/api/ai/chats', { activeId: threads[0].id, threads });
  const browser = await launchCdp({ url: bench.srv.baseUrl, width, height });
  t.after(() => browser.close());
  const ev = code => browser.evaluate(code);
  const size = (w, h) => browser.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await size(width, height);
  const open = async () => {
    await browser.waitFor('window.__cg?.view?.nodes.length > 0', { timeoutMs: 30000 });
    await ev('aiBtn.click()');
    await browser.waitFor("aiModel.value === 'mock'");
  };
  await open();
  let asked = 0;
  const ask = async (calls, about) => {
    bench.setCalls(calls);
    if (about) await ev(`document.dispatchEvent(new CustomEvent('cg:selection-changed', { detail: { kind: 'node', id: ${JSON.stringify(about)}, name: ${JSON.stringify(about.split('::').pop())} } })); aiPinSelection.click()`);
    await ev(`aiPromptInput.value = '查一下'; aiPromptInput.dispatchEvent(new Event('input')); aiSendChat.click()`);
    await browser.waitFor(`aiStopChat.hidden && document.querySelectorAll('.ai-msg.assistant').length === ${++asked}`, { timeoutMs: 30000 });
    await browser.waitFor("document.querySelector('.ai-msg.assistant:last-child .figs')");
    await settled();
  };
  /** 名字的车型标记问回来以后图会补上，等它不再变。 */
  const settled = async () => { for (let last = '', now; (now = await ev("[...document.querySelectorAll('.figs')].map(el => el.innerHTML).join()")) !== last; last = now) await new Promise(resolve => setTimeout(resolve, 150)); };
  const card = (n = 0) => `document.querySelectorAll('.ai-msg.assistant:last-child .ai-chain-card')[${n}]`;
  /** 标题、每一行的字、按钮。 */
  const read = (n = 0) => ev(`(el => ({ title: el.querySelector('.ti').textContent, rows: [...el.querySelectorAll('.kr, .fr, .lk')].map(row => [...row.querySelectorAll('.role, .tag, .nm, .tx, .site .f, .mut, .maybe, .inf, .pd')].map(part => part.textContent).filter(Boolean).join(' ')), acts: [...el.querySelectorAll('[data-fb]')].map(b => b.textContent) }))(${card(n)})`);
  const press = async (act, n = 0) => { await ev(`${card(n)}.querySelector('[data-fb=${act}]').click()`); await settled(); };
  return { ...bench, browser, ev, ask, card, read, press, open, settled, size, marked: () => ev('__cg.aiOverlay?.nodeIds ?? null') };
}

test('调用路径：三款车同名的合写一行，点开各是各的；调用位置就地展开源码；整张图和单独一条都能标出', async t => {
  const page = await figurePage(t);
  if (!page) return;
  const { browser, ev, ask, card, read, press, marked } = page;
  await ask([['trace_upstream', { functions: [SAT] }]], SAT);
  assert.deepEqual(await read(), { title: '谁调用了它3 条路径', rows: ['x222 x223 x251 Task_10ms() Shift_Main() Shift_Calc()'], acts: ['查看全部 3 条路径', '看调用位置', '在画布上标出 4 个'] });
  await press('l');
  assert.deepEqual((await read()).rows, VEHICLES.map(v => `${v} Task_10ms() Shift_Main() Shift_Calc()`));

  await ev(`${card()}.querySelectorAll('.kr')[1].querySelector('.mark').click()`);
  assert.deepEqual([await marked(), await ev(`[...${card()}.querySelectorAll('.kr.live')].length`), await ev("[...document.querySelectorAll('#aiOverlayFloat .who > *')].map(el => el.textContent).filter(Boolean)")],
    [[TASK, MAIN, CALC, SAT], 1, ['x223', 'Task_10ms()', 'Lib_Sat()']]);
  await press('h');
  assert.equal((await marked()).length, 10, '整张图换掉单独那一条');
  assert.deepEqual([await ev(`${card()}.classList.contains('live')`), (await read()).acts.slice(1)], [true, ['看调用位置', '取消标出', '沿调用方向播放']]);
  await press('h');
  assert.equal(await marked(), null);

  await press('s');
  const { rows } = await read();
  assert.deepEqual(rows.slice(0, 7), ['x222 Task_10ms() 10 ms', 'os.c:5', 'x222 Shift_Main()', 'shift.c:11', 'x222 Shift_Calc()', 'shift.c:7', 'Lib_Sat()']);
  assert.equal(rows.at(-1), 'Lib_Sat() 上面已展开', '公共函数只画一次，每个来源都看得到');
  await ev(`${card()}.querySelectorAll('.lk .src')[4].click()`);
  await browser.waitFor("document.querySelector('.figs .ex .cl.on')");
  assert.deepEqual(await ev("[document.querySelector('.figs .ex .cl.on').textContent.trim(), document.querySelector('.figs .ex .exf .sym').dataset.aiSym]"), ['11    Shift_Calc(1);', MAIN]);

  // 重开对话看到的和刚答完时一样。
  await browser.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  await press('s');
  const live = await ev("document.querySelector('.figs').innerHTML");
  await browser.send('Page.reload');
  await browser.waitFor("document.readyState === 'complete' && !document.querySelector('.figs')");
  await page.open();
  await browser.waitFor("document.querySelector('.figs')");
  await page.settled();
  assert.equal(await ev("document.querySelector('.figs').innerHTML"), live);
});

test('读写：先写入后读取，写明在哪一行、什么周期；不在画布上的一次加上并标出', async t => {
  const page = await figurePage(t, { page: { roots: ['common/marks.c::Marks_Fn'], up: 0, down: 0 } });
  if (!page) return;
  const { browser, ev, ask, read, press, marked } = page;
  await ask([['inspect_dataflow', { target: 'g_Slip' }]], 'var::g_Slip');
  assert.deepEqual(await read(), { title: '谁读写它1 写 3 读', rows: ['写 Input_Update() signals.c:5', '读 x222 x223 x251 Shift_Calc() 10 ms'], acts: ['加到画布'] });
  await press('a');
  await browser.waitFor("document.querySelector('#aiOverlayFloat .done')", { timeoutMs: 30000 });
  assert.deepEqual([(await marked()).length, await ev("document.querySelector('#aiOverlayFloat .done').textContent"), await ev("__cg.view.nodes.some(n => n.id === 'var::g_Slip')"), (await read()).acts], [5, '已加入 5 个', true, ['取消标出', '沿数据方向播放']]);
});

test('旧对话：没有行号的写明没有记录，已经删掉的函数按当时的名字显示；任何文字都不当成标记；窄窗不溢出', async t => {
  const gone = 'old/gone.c::Old_Gone', bad = '<img src=x onerror=alert(1)>';
  const long = 'vehicle/x223/app/shift.c::Shift_CalcDownshiftInterruptTorqueCompensationRatioWithAVeryLongTailName';
  const page = await figurePage(t, { threads: [{ id: 'old', title: '旧', updatedAt: 1, messages: [{ role: 'user', text: '问' }, { role: 'assistant', text: '答', chains: [
    { id: 'a', title: 'x', kind: 'call', steps: [{ id: TASK, name: 'Task_10ms' }, { id: gone, name: bad, file: 'old/gone.c' }, { id: long, name: long.split('::')[1] }] },
    { id: 'b', title: 'y', kind: 'dataflow', steps: [{ id: long }, { id: 'var::g_Slip' }] },
  ] }] }] });
  if (!page) return;
  const { ev, read, press, settled, size } = page;
  await settled();
  assert.equal(await ev("document.querySelectorAll('.figs img').length"), 0);
  assert.ok((await read()).rows[0].includes(`${bad}()`));
  await press('s');
  assert.deepEqual((await read()).rows.filter(row => /记录/.test(row)), ['调用位置未记录', '调用位置未记录']);
  await ev("document.querySelectorAll('.ai-chain-title[aria-expanded=false]').forEach(el => el.click())");
  for (const [width, lang] of [[1400, 'zh-CN'], [901, 'ja'], [420, 'en'], [320, 'ja'], [320, 'zh-CN']]) {
    await size(width, 800);
    await ev(`import('/i18n.js').then(m => m.setLang('${lang}'))`);
    await settled();
    const wide = await ev("(right => [...document.querySelectorAll('.figs *')].filter(el => el.getClientRects().length && el.getBoundingClientRect().right > right + 1).map(el => el.className + ' ' + el.textContent))(document.querySelector('.figs').getBoundingClientRect().right)");
    assert.deepEqual([wide, await ev('aiMessages.scrollWidth <= aiMessages.clientWidth + 1')], [[], true], `${width} ${lang}`);
  }
});
