import test from 'node:test';
import assert from 'node:assert/strict';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';

test('拖动函数时只有相连的线跟着走，松手后线路合法，取消则恢复原样', async (t) => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const server = await launchServer();
  t.after(() => server.close());
  const chrome = await launchCdp({ url: server.baseUrl });
  t.after(() => chrome.close());
  await chrome.waitFor('Boolean(window.__cg?.hooks || document.querySelector("#cv"))');
  const result = await chrome.evaluate(`(async () => {
    const { state, els, cam } = await import('/lib/state.js'), { draw } = await import('/lib/render.js');
    const { hooks } = await import('/lib/hooks.js'), { pathCrossesBody, portAt } = await import('/core/routing.js');
    await hooks.loadView(['main.c::main'], { up: 0, down: 5 });
    const view = state.view, degree = (n) => view.edges.filter((e) => e.from === n.id || e.to === n.id).length;
    const node = view.nodes.filter((n) => n.kind !== 'var').reduce((a, b) => degree(b) > degree(a) ? b : a);
    const related = view.edges.filter((e) => e.from === node.id || e.to === node.id), rest = view.edges.filter((e) => !related.includes(e));
    const snapshot = (edges) => JSON.stringify(edges.map((e) => e.points)), before = snapshot(view.edges), place = [node.x, node.y];
    cam.k = 1;
    cam.x = els.cv.clientWidth / 2 - node.x - node.w / 2;
    cam.y = els.cv.clientHeight / 2 - node.y - node.h / 2;
    draw();
    els.cv.setPointerCapture = () => {};
    const fire = (type, dx, dy) => {
      const box = els.cv.getBoundingClientRect();
      els.cv.dispatchEvent(new PointerEvent(type, { pointerId: 1, buttons: type === 'pointerup' ? 0 : 1, bubbles: true,
        clientX: box.left + els.cv.clientWidth / 2 + dx, clientY: box.top + els.cv.clientHeight / 2 + dy }));
    };
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
    const attached = () => related.every((e) => [[e.from, e.points[0]], [e.to, e.points.at(-1)]].every(([id, p]) => {
      const n = view.nodes.find((m) => m.id === id);
      return ['left', 'right', 'top', 'bottom'].some((side) => portAt(n, side).every((v, k) => Math.abs(v - p[k]) < 0.01));
    }));
    const drag = async (end) => {
      state.moveTarget = { kind: 'node', item: node, view };
      fire('pointerdown', 0, 0);
      const others = snapshot(rest), frames = [];
      for (let i = 1; i <= 12; i++) {
        fire('pointermove', i * 9, i * 5);
        await frame();
        frames.push(attached() && snapshot(rest) === others);
      }
      const moved = node.x !== place[0] || node.y !== place[1];
      fire(end, 108, 60);
      return { frames, moved };
    };
    const cancelled = await drag('pointercancel');
    const restored = snapshot(view.edges) === before && node.x === place[0] && node.y === place[1];
    const dropped = await drag('pointerup');
    const crossing = view.edges.filter((e) => view.nodes.some((n) => pathCrossesBody(e.points, n))).length;
    return { relations: related.length, cancelled, restored, dropped, attached: attached(), crossing, stays: node.x !== place[0] || node.y !== place[1] };
  })()`);
  assert.ok(result.relations >= 3, JSON.stringify(result));
  for (const { frames, moved } of [result.cancelled, result.dropped]) assert.ok(moved && frames.every(Boolean), JSON.stringify(result));
  assert.ok(result.restored, '取消后节点和折线都回到按下之前');
  assert.ok(result.stays && result.attached, '松手后节点留在新位置，线仍接在端口上');
  assert.equal(result.crossing, 0, '松手后没有线穿过函数');
});
