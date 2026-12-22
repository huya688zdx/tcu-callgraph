import test from 'node:test';
import assert from 'node:assert/strict';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';

const MAIN = 'main.c::main', GEAR = 'gear.c::Gear_Init', ADC = 'adc.c::Adc_Init';

/** 用真实鼠标和按键操作，焦点停在哪里与用户实际操作一致。 */
async function openAssistant(t) {
  const srv = await launchServer();
  t.after(srv.close);
  const post = (route, data) => fetch(srv.baseUrl + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  await post('/api/page', { roots: [MAIN], up: 0, down: 1, groupMode: 'file' });
  await post('/api/ai/config', { baseUrl: srv.baseUrl + '/v1', model: 'fixture' });
  // 相连的链路会合成一张图，两处分开放在两条回答里。
  await post('/api/ai/chats', { activeId: 'chat', threads: [{ id: 'chat', messages: [{
    role: 'assistant', text: '齿轮怎样初始化',
    chains: [{ id: 'a', title: '初始化', steps: [{ id: MAIN }, { id: GEAR }] }],
    presentation: { title: '导览', steps: [{ title: '入口', nodeIds: [MAIN] }, { title: '齿轮', nodeIds: [GEAR] }] },
  }, {
    role: 'assistant', text: '采样怎样初始化',
    chains: [{ id: 'b', title: '采样', steps: [{ id: MAIN }, { id: ADC }] }],
  }] }] });
  const page = await launchCdp({ url: srv.baseUrl });
  t.after(() => page.close());
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  const ready = async () => {
    await page.waitFor(`window.__cg?.view?.nodes.some(n => n.id === ${JSON.stringify(GEAR)})`);
    await page.evaluate("document.getElementById('aiBtn').click()");
    await page.waitFor("document.querySelectorAll('.ai-chain-card').length === 2");
    await page.evaluate("Promise.all(document.getElementById('aiDrawer').getAnimations().map(a => a.finished))");
  };
  await ready();
  const click = async selector => {
    const at = await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({ block: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    await page.click(at.x, at.y);
  };
  const escape = () => page.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  const seen = () => page.evaluate(`(() => ({
    overlay: window.__cg.aiOverlay?.nodeIds.map(id => id.split('::')[1]).join(' ') ?? null,
    pressed: [...document.querySelectorAll('.ai-chain-actions [aria-pressed="true"]')].map(b =>
      [...b.closest('.ai-chain-card').querySelectorAll('.ai-chain-node')].at(-1).dataset.name + '/' + b.textContent),
    bar: [...document.querySelectorAll('#aiOverlayFloat:not([hidden]) .what')].map(b => [...b.children].map(part => part.textContent).filter(Boolean).join(' '))[0] ?? null,
    hud: !document.getElementById('aiPresentationHud').hidden,
    drawer: document.getElementById('aiDrawer').classList.contains('show'),
  }))()`);
  return { page, click, escape, seen, ready };
}

const idle = { overlay: null, pressed: [], bar: null, hud: false, drawer: true };

test('助手高亮可以再点取消、按 Esc 取消、在画布提示条上取消', async t => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const { page, click, escape, seen, ready } = await openAssistant(t);
  const button = (n, act = 'h') => `.ai-msg.assistant:nth-child(${n + 1}) .ai-chain-actions [data-fb=${act}]`;
  const pixels = () => page.evaluate(`(async () => {
    const { state } = await import('/lib/state.js');
    const { draw } = await import('/lib/render.js');
    state.hover = null; draw();
    return document.getElementById('cv').toDataURL();
  })()`);
  const saved = () => page.evaluate(`(async () => {
    const { state } = await import('/lib/state.js');
    const { history } = await import('/lib/history.js');
    return JSON.stringify([state.view.nodes, state.view.edges.map(e => e.points), state.view.groups, state.roots,
      state.expansions, state.activeBookmark, state.selected, history.stack.length, history.idx]);
  })()`);
  const camera = () => page.evaluate('JSON.stringify(window.__cg.cam)');
  const plain = await pixels(), before = await saved(), at = await camera();

  await t.test('再点同一个按钮取消，画布回到原样', async () => {
    await click(button(0));
    assert.deepEqual(await seen(), { ...idle, overlay: 'main Gear_Init', pressed: ['Gear_Init/取消标出'], bar: '调用路径 main()Gear_Init()' });
    assert.notEqual(await pixels(), plain);
    await click(button(0));
    assert.deepEqual(await seen(), idle);
    assert.equal(await pixels(), plain);
  });

  await t.test('换一条路径时只保留最后一条；标出以后可以沿调用方向播放，停下仍然标着', async () => {
    await click(button(0));
    await click(button(1));
    assert.deepEqual((await seen()).pressed, ['Adc_Init/取消标出']);
    await click(button(1, 'p'));
    const flow = await seen();
    assert.deepEqual([flow.pressed, flow.bar], [['Adc_Init/取消标出', 'Adc_Init/停止播放'], '调用路径，播放中 main()Adc_Init()']);
    await click(button(1, 'p'));
    assert.deepEqual([(await seen()).pressed, await page.evaluate('window.__cg.aiOverlay.action')], [['Adc_Init/取消标出'], 'highlight']);
    await click(button(1));
    assert.deepEqual(await seen(), idle);
  });

  await t.test('焦点在助手里按 Esc 取消高亮，再按几次也不会收起助手', async () => {
    await click(button(0));
    assert.ok(await page.evaluate("Boolean(document.activeElement.closest('#aiDrawer'))"));
    await escape();
    assert.deepEqual(await seen(), idle);
    await escape();
    await escape();
    assert.deepEqual(await seen(), idle);
  });

  await t.test('输入法选字和上层弹窗的 Esc 都不会动到高亮', async () => {
    await click(button(0));
    await page.evaluate(`(() => {
      const input = document.getElementById('aiPromptInput');
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    })()`);
    assert.equal((await seen()).overlay, 'main Gear_Init');
    await page.evaluate("document.getElementById('projectBtn').click(); document.getElementById('aiPromptInput').focus()");
    assert.ok(await page.evaluate("Boolean(document.querySelector('.modal.show'))"));
    await escape();
    const after = await seen();
    assert.deepEqual([after.overlay, after.drawer], ['main Gear_Init', true]);
    assert.equal(await page.evaluate("Boolean(document.querySelector('.modal.show'))"), false);
  });

  await t.test('画布提示条的取消按钮、画布上的 Esc 与按钮状态同步', async () => {
    await click('#aiOverlayFloat [data-key=off]');
    assert.deepEqual(await seen(), idle);
    await click(button(1));
    await page.evaluate('document.activeElement.blur()');
    await escape();
    assert.deepEqual(await seen(), idle);
  });

  assert.equal(await camera(), at, '高亮和取消都不移动视角');

  await t.test('导览点了才开始，按 Esc 退出，标出路径会结束导览', async () => {
    await click(button(0, 'tour'));
    assert.deepEqual(await seen(), { ...idle, overlay: 'main', hud: true });
    await escape();
    assert.deepEqual(await seen(), idle);
    await click(button(0, 'tour'));
    await click(button(0));
    assert.deepEqual(await seen(), { ...idle, overlay: 'main Gear_Init', pressed: ['Gear_Init/取消标出'], bar: '调用路径 main()Gear_Init()' });
    await escape();
  });

  assert.equal(await saved(), before, '取消高亮不改布局、范围、书签、选中项和撤销记录');

  await t.test('重新渲染后按钮仍与画布一致，发送和刷新都不会带回旧高亮', async () => {
    await click(button(0));
    const english = await page.evaluate(`(async () => {
      const { setLang } = await import('/i18n.js');
      setLang('en');
      const texts = [...document.querySelectorAll('.ai-chain-actions [aria-pressed="true"]')].map(b => b.textContent);
      const bar = document.querySelector('#aiOverlayFloat .kd').textContent;
      setLang('zh');
      return { texts, bar };
    })()`);
    assert.deepEqual(english, { texts: ['Unmark'], bar: 'Call path' });
    await page.evaluate("document.getElementById('aiPromptInput').focus()");
    await escape();
    await page.evaluate(`(async () => {
      const { api } = await import('/lib/api.js');
      api.aiChat = async () => new Response(JSON.stringify({ type: 'done', answer: '好的。' }) + '\\n');
      const input = document.getElementById('aiPromptInput');
      input.value = '继续';
      document.getElementById('aiSendChat').click();
    })()`);
    await page.waitFor("[...document.querySelectorAll('.ai-msg-text')].some(el => el.textContent.includes('好的'))");
    assert.deepEqual(await seen(), idle);
    await page.send('Page.reload');
    await page.waitFor("document.readyState === 'complete' && !document.querySelector('.ai-chain-card')");
    await ready();
    assert.deepEqual(await seen(), idle);
  });
});
