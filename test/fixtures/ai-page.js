import { launchCdp, resolveChromePath } from '../../scripts/lib/cdp.mjs';
import { taskId, threeVehicles, toolBench } from './ai-tool-bench.js';

/** 真实页面和服务，模型的回复换成测试一条条送入的事件。 */
export async function eventPage(t, { threads, files = threeVehicles(), prepare, width = 1400, height = 900 } = {}) {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return null; }
  const bench = await toolBench(t, files, { prepare });
  await bench.post('/api/page', { roots: [taskId('x223')], up: 0, down: 3 });
  if (threads) await bench.post('/api/ai/chats', { activeId: threads[0].id, threads });
  const browser = await launchCdp({ url: bench.srv.baseUrl, width, height });
  t.after(() => browser.close());
  const ev = code => browser.evaluate(code);
  const size = (w, h) => browser.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await size(width, height);
  const open = async () => {
    await browser.waitFor('window.__cg?.view?.nodes.length > 2', { timeoutMs: 30000 });
    await ev('aiBtn.click()');
    await browser.waitFor("aiModel.value === 'mock'");
    await ev("aiSettingsBack.click()");
  };
  await open();
  const settled = async (what = 'aiMessages') => { for (let last = '', now; (now = await ev(`${what}.innerHTML`)) !== last; last = now) await new Promise(resolve => setTimeout(resolve, 150)); };
  const ask = async (text = '差在哪') => {
    await ev(`import('/lib/api.js').then(({ api }) => {
      window.push = null;
      api.aiChat = async (body, signal) => new Response(new ReadableStream({ start(c) {
        window.sent = body;
        window.push = events => { for (const event of events) c.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\\n')); };
        window.over = () => c.close();
        signal.addEventListener('abort', () => { try { c.error(new DOMException('aborted', 'AbortError')); } catch {} });
      } }));
      aiPromptInput.value = ${JSON.stringify(text)}; aiPromptInput.dispatchEvent(new Event('input')); aiSendChat.click();
    })`);
    await browser.waitFor('Boolean(window.push)');
  };
  const push = async (...events) => { await ev(`push(${JSON.stringify(events)})`); await new Promise(resolve => setTimeout(resolve, 120)); };
  const line = () => ev("(el => [...el.querySelectorAll(':scope > :not(.spin, .clk)')].map(part => part.textContent).join(' '))(document.querySelector('.ai-msg.assistant:last-child .logh .lt'))");
  const rows = () => ev("[...document.querySelectorAll('.ai-msg.assistant:last-child .ai-steps > li')].map(li => li.matches('.why, .note') ? li.className + ': ' + li.textContent : [li.className.replace('ai-step ', ''), ...['vb', 'ob', 'rs'].map(name => li.querySelector('.' + name)?.textContent)].filter(Boolean).join(' | '))");
  return { ...bench, browser, ev, size, open, ask, push, line, rows, settled };
}
