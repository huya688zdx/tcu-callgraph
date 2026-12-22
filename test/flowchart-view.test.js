/** 流程图窗口的视角与操作：起始视角、缩放锚点、拖动、选中、沿分支走、看全图、换选项 / 改窗口 / 关闭重开后的位置。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { buildIndex } from '../src/core/index.js';
import { buildFlowchart } from '../src/core/flowchart.js';
import { captureView, keepInside, mainPath, markNode, openingView, overview, remaining,
  resumeView, reveal, sameNode, screenBox, zoomAround, zoomLimits } from '../web/lib/flowchart-view.js';

const SIZE = { w: 1200, h: 700 };
const near = (actual, expected, tolerance, message) => assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? ''} 实际 ${actual}，应为 ${expected} ± ${tolerance}`);

const steps = Array.from({ length: 24 }, (_, i) => `  if (level > ${i} && input[${i}] != LIMIT) { total += scale(input[${i}]); } else { total -= ${i}; }`).join('\n');
const CODE = `#define LIMIT 40
#define TWICE(x) ((x) * 2)
int scale(int v) { return TWICE(v); }
int tiny(int v) { v += 1; return v; }
int busy(int level, int *input) {
  int total = 0;
  while (level > 0) {
    switch (input[level]) {
      case 1: total += TWICE(level); break;
      case 2: total += 2; break;
      case 3: total = 0; break;
      default: total--; break;
    }
    level--;
  }
${steps}
  return total;
}
`;

function project(t, code = CODE) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-flowview-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'app.c'), code);
  return root;
}
const chart = (root, name, options = {}) => {
  const model = buildIndex(root);
  return buildFlowchart(model, model.functions.find(fn => fn.name === name), options);
};

test('视角计算：小图居中不放大，大图字可读、入口在上、主线在画面里', async t => {
  const root = project(t);
  const tiny = await chart(root, 'tiny'), busy = await chart(root, 'busy');
  const small = openingView(tiny, SIZE);
  assert.equal(small.zoom, 1);
  near(small.x * 2 + tiny.width, SIZE.w, 0.01);
  near(small.y * 2 + tiny.height, SIZE.h, 0.01);
  for (const size of [SIZE, { w: 960, h: 540 }, { w: 720, h: 660 }]) {
    const view = openingView(busy, size), start = screenBox(busy.nodes[0], view);
    assert.ok(view.zoom >= 0.85 && view.zoom <= 1, String(view.zoom));
    near(start.y, 20, 0.01);
    assert.ok(start.x >= 0 && start.x + start.w <= size.w);
    const line = mainPath(busy).slice(0, size === SIZE ? 4 : 3).map(node => screenBox(node, view));
    assert.ok(line.every(box => box.x >= 0 && box.x + box.w <= size.w), JSON.stringify(line));
  }
  const whole = overview(busy, SIZE);
  assert.ok(whole.zoom < 0.5);
  assert.equal(zoomLimits(busy, SIZE).min, whole.zoom, '最小就是整图');
  assert.equal(zoomLimits(tiny, SIZE).min, 0.5);
  assert.ok(whole.x >= 8 - 0.01 && whole.y >= 8 - 0.01);
});

const repeated = (count, first = '') => `int next(int v) { return v + 1; }\nint dup(int a, int *in) {\n  int t = 0;\n${first}${
  Array.from({ length: count }, (_, i) => `  if (in[${i}] > a) {\n    t++;\n  }\n  a = next(a);\n`).join('')}  return t;\n}\n`;
const drawn = (t, body, options) => chart(project(t, body.startsWith('int next') ? body : `#define BUMP(x) do { x += 1; x *= 2; } while (0)\nint f(int a, int b) {\n${body}\n}\n`),
  body.startsWith('int next') ? 'dup' : 'f', options);

test('换图后认回同一处语句：按次序对齐，认不准就不选', async t => {
  const plain = await drawn(t, repeated(24)), longer = await drawn(t, repeated(24, '  a += 5;\n  a -= 7;\n  if (a < 0) {\n    a = 0;\n  }\n  a = next(a);\n'));
  const bumps = graph => graph.nodes.filter(node => node.text === 't++;');
  for (const nth of [0, 3, 7, 12, 23]) {
    assert.equal(sameNode(longer, markNode(plain, bumps(plain)[nth])), bumps(longer)[nth]);
    assert.equal(sameNode(plain, markNode(longer, bumps(longer)[nth])), bumps(plain)[nth]);
  }
  assert.equal(sameNode(plain, markNode(longer, longer.nodes.find(node => node.text === 'a = 0;'))), null, '只有一边有的语句');

  const pick = async (from, text, nth, to, options) => {
    const a = await drawn(t, from), b = await drawn(t, to, options);
    const found = sameNode(b, markNode(a, a.nodes.filter(node => node.text === text)[nth]));
    return found && [found.text, b.nodes.filter(node => node.text === found.text).indexOf(found)];
  };
  // 中间那句删掉了，不能拿前后同样的语句顶替。
  assert.equal(await pick('if (a) { b++; }\nif (a > 1) { b++; }\nif (a > 2) { b++; }\nreturn b;', 'b++;', 1, 'if (a) { b++; }\nif (a > 2) { b++; }\nreturn b;'), null);
  // 一串同样的语句里多了一句，说不清是哪一句。
  assert.equal(await pick('b++;\nb++;\nb++;\nreturn b;', 'b++;', 1, 'b++;\nb++;\nb++;\nb++;\nreturn b;'), null);
  // 语句本身改过，上下文没变。
  assert.deepEqual(await pick('b = 1;\na -= 2;\nreturn b;', 'a -= 2;', 0, 'b = 1;\na -= 3;\nreturn b;'), ['a -= 3;', 0]);
  // 一处宏展开成几个方框，仍算同一处。
  const macro = 'b = 1;\nBUMP(a);\nb = 2;\nBUMP(a);\nreturn b;';
  const folded = await drawn(t, macro), open = await drawn(t, macro, { expandMacros: true });
  const call = folded.nodes.filter(node => node.text.startsWith('BUMP'))[1];
  assert.equal(sameNode(open, markNode(folded, call)), open.nodes.filter(node => node.text === 'a += 1;')[1]);
  assert.equal(sameNode(folded, markNode(open, open.nodes.filter(node => node.text === 'a *= 2;')[1])), call);

  // 认不出时不选，画面仍停在离它最近、还认得出的语句。
  const gone = longer.nodes.find(node => node.text === 'a = 0;'), start = plain.nodes[0], view = { zoom: 1, x: 300, y: 200 - gone.y };
  const back = resumeView(plain, captureView(longer, view, SIZE, gone), SIZE);
  assert.ok(back.y + start.y > -300 && back.y + start.y < SIZE.h, String(back.y));
});

test('「已全部显示」以每个方框都露全为准', async t => {
  const tiny = await chart(project(t), 'tiny'), view = openingView(tiny, SIZE), end = tiny.nodes.at(-1);
  assert.deepEqual(remaining(tiny, view, SIZE), { up: 0, down: 0, left: 0, right: 0 });
  assert.ok(remaining(tiny, { ...view, y: SIZE.h - end.y - end.h + 30 }, SIZE).down > 0);
  assert.equal(remaining(tiny, { ...view, y: SIZE.h - end.y - end.h }, SIZE).down, 0);
});

test('视角计算：缩放锁住一点、移动取最小、拖不丢、宏展开后按同一语句对回', async t => {
  const root = project(t), busy = await chart(root, 'busy'), expanded = await chart(root, 'busy', { expandMacros: true });
  const view = openingView(busy, SIZE), zoomed = zoomAround(view, 2, 300, 200);
  near((300 - zoomed.x) / 2, (300 - view.x) / view.zoom, 1e-9);
  near((200 - zoomed.y) / 2, (200 - view.y) / view.zoom, 1e-9);
  const block = { x: 100, y: 100, w: 200, h: 50 };
  const still = { x: 0, y: 0, zoom: 1 };
  assert.deepEqual(reveal(still, block, SIZE), still);
  assert.deepEqual(reveal(still, { ...block, x: 1100 }, SIZE, { pad: 10 }), { zoom: 1, x: -110, y: 0 });
  assert.deepEqual(reveal(still, { ...block, y: -30 }, SIZE, { pad: 10 }), { zoom: 1, x: 0, y: 40 });
  for (const far of [{ zoom: 1, x: 1e6, y: 1e6 }, { zoom: 1, x: -1e6, y: -1e6 }]) {
    const kept = keepInside(far, busy, SIZE);
    assert.ok(kept.x < SIZE.w && kept.x + busy.width > 0 && kept.y < SIZE.h && kept.y + busy.height > 0);
  }
  const watched = busy.nodes.find(node => node.text === 'total = 0;');
  const free = { zoom: 1, x: 400 - watched.x, y: 300 - watched.y };
  const saved = captureView(busy, free, SIZE, watched);
  const back = resumeView(expanded, saved, SIZE), same = expanded.nodes.find(node => node.text === 'total = 0;');
  near(same.x + same.w / 2 + back.x, 400 + watched.w / 2, 0.01);
  near(same.y + same.h / 2 + back.y, 300 + watched.h / 2, 0.01);
  assert.deepEqual(resumeView(busy, saved, SIZE), free);
});

/** 用真实的鼠标、键盘事件操作流程图窗口。 */
async function driver(chrome) {
  const { evaluate, waitFor, send, pressKey } = chrome;
  const resize = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await resize(1280, 860);
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'none', ...extra });
  const press = async (x, y, button = 'left', clickCount = 1) => {
    const buttons = { left: 1, right: 2, middle: 4 }[button];
    await mouse('mouseMoved', x, y);
    await mouse('mousePressed', x, y, { button, buttons, clickCount });
    await mouse('mouseReleased', x, y, { button, clickCount });
  };
  const drag = async (x, y, dx, dy, button = 'left') => {
    const buttons = { left: 1, middle: 4 }[button];
    await mouse('mouseMoved', x, y);
    await mouse('mousePressed', x, y, { button, buttons, clickCount: 1 });
    for (let i = 1; i <= 5; i++) await mouse('mouseMoved', x + dx * i / 5, y + dy * i / 5, { button, buttons });
    await mouse('mouseReleased', x + dx, y + dy, { button, clickCount: 1 });
    await settle();
  };
  await waitFor('window.__cg?.view?.nodes?.length');
  await evaluate(`window.__chart = {
    view() { const svg = document.querySelector('#flowchartCanvas svg'), v = document.getElementById('flowchartViewport').getBoundingClientRect(), m = svg.getScreenCTM();
      return { zoom: m.a, x: m.e - v.left, y: m.f - v.top, left: v.left, top: v.top, w: v.width, h: v.height }; },
    box(text, nth = 0) { const g = [...document.querySelectorAll('#flowchartCanvas [data-node]')].filter(g => [...g.querySelectorAll(':scope > text')].map(t => t.textContent).join(' ').startsWith(text))[nth];
      if (!g) return null; const r = g.querySelector('rect, polygon').getBoundingClientRect(); return { id: g.dataset.node, x: r.left, y: r.top, w: r.width, h: r.height }; },
    picked() { return document.querySelectorAll('#flowchartCanvas .flowchart-ring').length; },
    what() { return document.querySelector('.flowchart-what').textContent; },
  }; true`);
  const view = () => evaluate('__chart.view()');
  const box = (text, nth = 0) => evaluate(`__chart.box(${JSON.stringify(text)}, ${nth})`);
  // 按动画帧判断停下：机器很忙时两次定时取样之间可能一帧都没画，会误以为已经停了。
  const settle = () => evaluate(`(async () => {
    let last = '', same = 0;
    for (let frame = 0; frame < 900 && same < 12; frame++) {
      await new Promise(requestAnimationFrame);
      const now = JSON.stringify(__chart.view());
      same = now === last ? same + 1 : 0;
      last = now;
    }
    if (same < 12) throw new Error('视角一直在动');
  })()`);
  const button = async id => {
    const [x, y] = await evaluate(`(() => { const r = document.getElementById('flowchart${id}').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await press(x, y);
    await settle();
  };
  const samePlace = (a, b, tolerance = 1) => { for (const key of ['zoom', 'x', 'y']) near(b[key], a[key], key === 'zoom' ? 0.001 : tolerance, key); };
  const canvasState = () => evaluate('({ cam: __cg.cam, selected: __cg.selected })');
  const openFromMenu = async id => {
    const [x, y] = await evaluate(`(() => { const n = __cg.view.nodes.find(n => n.id === ${JSON.stringify(id)}), c = __cg.cam, r = document.getElementById('cv').getBoundingClientRect(); return [r.left + c.x + (n.x + n.w / 2) * c.k, r.top + c.y + (n.y + n.h / 2) * c.k]; })()`);
    await press(x, y, 'right');
    const item = await waitFor(`(() => { const b = [...document.querySelectorAll('#ctxMenu button')].find(b => b.textContent.includes('查看函数流程图')); if (!b) return null; const r = b.getBoundingClientRect(); return [r.left + 20, r.top + r.height / 2]; })()`);
    const before = await canvasState();
    await press(...item);
    await waitFor(`document.querySelector('#flowchartCanvas svg')`);
    await settle();
    return before;
  };
  const close = async () => { await pressKey({ key: 'Escape', code: 'Escape', vk: 27 }); await waitFor(`!document.getElementById('flowchartModal').classList.contains('show')`); };
  return { evaluate, waitFor, send, pressKey, resize, mouse, press, drag, view, box, settle, button, samePlace, canvasState, openFromMenu, close };
}

test('无头浏览器：流程图的缩放、拖动、选中、沿分支走、全览、关闭重开', async t => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const server = await launchServer({ target: project(t) });
  t.after(() => server.close());
  const busy = 'app.c::busy', tiny = 'app.c::tiny';
  await fetch(server.baseUrl + '/api/page', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roots: [busy, tiny], selected: busy, down: 0, up: 0 }) });
  const chrome = await launchCdp({ url: server.baseUrl, width: 1280, height: 860 });
  t.after(() => chrome.close());
  const { evaluate, send, pressKey, resize, mouse, press, drag, view, box, settle, button, samePlace, canvasState, openFromMenu, close, waitFor } = await driver(chrome);

  await t.test('小图居中且不放大', async () => {
    await openFromMenu(tiny);
    const v = await view(), start = await box('START'), end = await box('return v;');
    near(v.zoom, 1, 0.001);
    near(start.x + start.w / 2 - v.left, v.w / 2, 1);
    near(start.y - v.top, v.top + v.h - end.y - end.h, 1, '上下留白一样');
    assert.match(await evaluate(`document.getElementById('flowchartMore').textContent`), /已全部显示/);
    assert.equal(await evaluate(`document.getElementById('flowchartMap').hidden`), true);
    await close();
  });

  const before = await openFromMenu(busy);
  const opened = await view();
  await t.test('大图入口在上、字可读，并说明还有多少', async () => {
    const start = await box('START');
    assert.ok(opened.zoom >= 0.85 && opened.zoom <= 1);
    near(start.y - opened.top, 20, 1);
    const line = await box('while (level');
    assert.ok(start.x >= opened.left && line.x >= opened.left && line.x + line.w <= opened.left + opened.w, '入口和第一个判断都在画面里');
    assert.match(await evaluate(`document.getElementById('flowchartMore').textContent`), /共 \d+ 步 · 还有 ↓ [\d.]+/);
    assert.equal(await evaluate(`document.getElementById('flowchartMap').hidden`), false);
  });

  const point = [opened.left + opened.w * 0.55, opened.top + opened.h * 0.45];
  const under = v => [(point[0] - v.left - v.x) / v.zoom, (point[1] - v.top - v.y) / v.zoom];
  await t.test('Ctrl+滚轮和捏合以指针为中心，滚轮平移', async () => {
    for (const deltaY of [-120, -8, 120, 6]) {
      const a = await view();
      await mouse('mouseWheel', ...point, { deltaX: 0, deltaY, modifiers: 2 });
      await settle();
      const b = await view();
      assert.ok(deltaY < 0 ? b.zoom > a.zoom : b.zoom < a.zoom);
      near(under(b)[0], under(a)[0], 1); near(under(b)[1], under(a)[1], 1);
    }
    const a = await view();
    await mouse('mouseWheel', ...point, { deltaX: 0, deltaY: 100 });
    await settle();
    samePlace({ ...a, y: a.y - 100 }, await view());
  });

  await t.test('缩放有上下限，缩到底是整张图', async () => {
    for (let i = 0; i < 30; i++) await mouse('mouseWheel', ...point, { deltaX: 0, deltaY: -120, modifiers: 2 });
    await settle();
    near((await view()).zoom, 2.5, 0.001);
    for (let i = 0; i < 40; i++) await mouse('mouseWheel', ...point, { deltaX: 0, deltaY: 120, modifiers: 2 });
    await settle();
    assert.match(await evaluate(`document.getElementById('flowchartMore').textContent`), /已全部显示/);
  });

  await t.test('看全图、再按回到刚才位置、实际大小', async () => {
    await pressKey({ key: 'Home', code: 'Home', vk: 36 });
    await settle();
    samePlace(opened, await view());
    await button('Fit');
    const all = await view();
    assert.ok(all.zoom < 0.5);
    assert.equal(await evaluate(`document.getElementById('flowchartFit').textContent`), '回到刚才位置');
    await button('Fit');
    samePlace(opened, await view());
    await button('Fit');
    await button('Actual');
    near((await view()).zoom, 1, 0.001);
    assert.equal(await evaluate(`document.getElementById('flowchartZoomValue').textContent`), '100%');
    await pressKey({ key: 'Home', code: 'Home', vk: 36 });
    await settle();
  });

  await t.test('左键、中键、空格和方向键都能移动，拖完第一次点击有效', async () => {
    let a = await view();
    const at = [a.left + a.w * 0.15, a.top + a.h * 0.8];
    await drag(...at, 90, -70);
    samePlace({ ...a, x: a.x + 90, y: a.y - 70 }, await view());
    await drag(...at, -90, 70, 'middle');
    samePlace(a, await view());
    // 空格按住时从方框上起拖也只是平移，不选中。
    const start = await box('START');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await drag(start.x + 40, start.y + 20, 30, 40);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    samePlace({ ...a, x: a.x + 30, y: a.y + 40 }, await view());
    assert.equal(await evaluate('__chart.picked()'), 0);
    a = await view();
    await pressKey({ key: 'ArrowDown', code: 'ArrowDown', vk: 40 });
    await settle();
    samePlace({ ...a, y: a.y - 80 }, await view());
    const block = await box('int total');
    await press(block.x + block.w / 2, block.y + block.h / 2);
    assert.equal(await evaluate('__chart.picked()'), 1, '拖动后的第一次点击不能被吞掉');
    await pressKey({ key: 'Home', code: 'Home', vk: 36 });
    await settle();
  });

  await t.test('点选不移动画面；露出一半的方框只移动刚好的距离', async () => {
    let a = await view();
    const block = await box('while (level');
    await press(block.x + block.w / 2, block.y + block.h / 2);
    await settle();
    samePlace(a, await view(), 0.01);
    assert.match(await evaluate('__chart.what()'), /app\.c:\d+\s+while \(level > 0\)/);
    // 把它拖到只剩一半露在左侧。
    await drag(a.left + a.w * 0.9, a.top + 40, -(block.x - a.left) - block.w / 2, 0);
    a = await view();
    const half = await box('while (level');
    await press(half.x + half.w * 0.75, half.y + half.h / 2);
    await settle();
    const b = await view(), shown = await box('while (level');
    near(shown.x - a.left, 12, 1);
    samePlace({ ...a, x: a.x + shown.x - half.x }, b);
    await pressKey({ key: 'Home', code: 'Home', vk: 36 });
    await settle();
    // 缩略图压住刚点的方框时让到左边，画面仍不动。
    const map = await evaluate(`(() => { const r = document.getElementById('flowchartMap').getBoundingClientRect(); return { x: r.left, y: r.top }; })()`);
    const low = await box('while (level');
    await mouse('mouseWheel', a.left + 30, a.top + 60, { deltaX: low.x + low.w - map.x - 40, deltaY: low.y + low.h / 2 - map.y - 40 });
    await settle();
    a = await view();
    const covered = await box('while (level');
    await press(covered.x + covered.w / 2, covered.y + covered.h / 2);
    await settle();
    samePlace(a, await view(), 0.01);
    assert.ok(await evaluate(`document.getElementById('flowchartMap').getBoundingClientRect().right`) < covered.x);
    await pressKey({ key: 'Home', code: 'Home', vk: 36 });
    await settle();
  });

  await t.test('点分支一次走到目标，可以退回原处', async () => {
    const a = await view(), head = await box('while (level');
    await press(head.x + head.w / 2, head.y + head.h / 2);
    const label = await evaluate(`(() => { const e = [...document.querySelectorAll('#flowchartCanvas g[data-edge]')].find(g => g.textContent.trim() === 'OFF'); const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await press(...label);
    await settle();
    assert.match(await evaluate('__chart.what()'), /if \(level > 0 && input\[0\] != LIMIT\)/);
    const target = await box('if (level > 0'), b = await view();
    assert.ok(target.x >= b.left && target.x + target.w <= b.left + b.w && target.y >= b.top && target.y + target.h <= b.top + b.h, '目标完整可见');
    near(b.zoom, a.zoom, 0.001);
    await pressKey({ key: 'ArrowLeft', code: 'ArrowLeft', vk: 37, modifiers: 1 });
    await settle();
    samePlace(a, await view());
    assert.match(await evaluate('__chart.what()'), /while \(level > 0\)/);
    // 下方那一行的去向按钮也能走，switch 的多个分支列成一张表。
    await evaluate(`[...document.querySelectorAll('#flowchartWhat button')].find(b => b.textContent.startsWith('ON')).click()`);
    await settle();
    assert.match(await evaluate('__chart.what()'), /switch/);
    await evaluate(`[...document.querySelectorAll('#flowchartWhat button')].find(b => b.textContent.startsWith('去向')).click()`);
    assert.equal(await evaluate(`document.querySelectorAll('#flowchartCalls button').length`), 4);
    await pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
    assert.deepEqual(await evaluate(`[document.getElementById('flowchartCalls').hidden, document.getElementById('flowchartModal').classList.contains('show')]`), [true, true], 'Esc 先收列表');
  });

  await t.test('点调用框只选中，点角上的箭头才进入；返回后还在原处', async () => {
    const call = await waitFor(`(() => { const g = document.querySelector('#flowchartCanvas [data-call]'); return g && [...g.querySelectorAll(':scope > text')].map(t => t.textContent).join(' '); })()`);
    await evaluate(`document.querySelector('#flowchartCanvas [data-call]').focus()`);
    await pressKey({ key: 'Tab', code: 'Tab', vk: 9 });
    await settle();
    await pressKey({ key: 'Tab', code: 'Tab', vk: 9, modifiers: 8 });
    await settle();
    const a = await view(), block = await box(call);
    assert.equal(await evaluate('__chart.picked()'), 1, '键盘走到调用框时选中并露出来');
    await press(block.x + block.w / 2, block.y + block.h / 2);
    await settle();
    samePlace(a, await view(), 0.01);
    await press(block.x + block.w - 13, block.y + 12);
    await waitFor(`document.querySelector('#flowchartCanvas svg > title')?.textContent.startsWith('scale')`);
    await settle();
    await button('Back');
    await waitFor(`document.querySelector('#flowchartCanvas svg > title')?.textContent.startsWith('busy')`);
    await settle();
    samePlace(a, await view());
  });

  await t.test('展开宏和改窗口大小时，正在看的方框留在原处', async () => {
    await pressKey({ key: 'Home', code: 'Home', vk: 36 });
    await settle();
    const v = await view(), wanted = await box('total = 0;');
    await mouse('mouseWheel', v.left + 20, v.top + 60, { deltaX: wanted.x - v.left - v.w / 2, deltaY: wanted.y - v.top - v.h / 2 });
    await settle();
    const here = await box('total = 0;');
    await press(here.x + here.w / 2, here.y + here.h / 2);
    await evaluate(`document.querySelector('#flowchartCanvas svg').dataset.old = '1'`);
    await button('Expand');
    await waitFor(`document.querySelector('#flowchartCanvas svg:not([data-old])')`);
    await settle();
    const after = await box('total = 0;');
    near(after.x, here.x, 1); near(after.y, here.y, 1);
    assert.equal(await evaluate('__chart.picked()'), 1);
    const [cx, cy] = [after.x + after.w / 2 - v.left - v.w / 2, after.y + after.h / 2 - v.top - v.h / 2];
    await resize(1000, 700);
    await settle();
    const small = await view(), moved = await box('total = 0;');
    near(moved.x + moved.w / 2 - small.left - small.w / 2, cx, 2); near(moved.y + moved.h / 2 - small.top - small.h / 2, cy, 2);
    near(small.zoom, v.zoom, 0.001);
    await resize(1280, 860);
    await settle();
  });

  await t.test('画布在后面刷新时图和位置都不动', async () => {
    const a = await view();
    await evaluate(`document.querySelector('#flowchartCanvas svg').dataset.old = '1'; import('/lib/hooks.js').then(({ hooks }) => hooks.loadView([${JSON.stringify(busy)}, ${JSON.stringify(tiny)}], { up: 0, down: 0, incremental: true }))`);
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(await evaluate(`!!document.querySelector('#flowchartCanvas svg[data-old]')`), true);
    samePlace(a, await view());
  });

  await t.test('关闭后画布的视角和选中不变，重新打开回到原处', async () => {
    const a = await view(), canvas = await canvasState();
    await close();
    assert.deepEqual(await canvasState(), canvas);
    assert.deepEqual(canvas.selected, before.selected);
    await openFromMenu(busy);
    samePlace(a, await view());
    assert.equal(await evaluate('__chart.picked()'), 1);
    assert.equal(await evaluate(`document.getElementById('flowchartExpand').checked`), true);
    await close();
    // 从右侧详情打开，关闭后焦点回到那个按钮。
    await evaluate(`document.querySelector('[data-node-flowchart]').focus(); document.querySelector('[data-node-flowchart]').click()`);
    await waitFor(`document.querySelector('#flowchartCanvas svg')`);
    await settle();
    samePlace(a, await view());
    await close();
    assert.equal(await evaluate(`document.activeElement.hasAttribute('data-node-flowchart')`), true);
  });
});

const LONG = `#define LIMIT 40
#define READY(v) ((v) > 0 && (v) <= 8)
int scale(int v) { return v * 2; }
int next(int v) { return v + 1; }
void first_call(int v) { scale(v); }
void last_call(int v) { scale(v); }
int gear(int state, int *in, int speed) {
  int total = 0;
  if (READY(in[0]) && speed > LIMIT && speed < LIMIT * 4 && in[1] != in[2] && (in[3] & 0x0F) == 0x03) {
    total = scale(in[0]) + next(in[1]);
  }
  while (state > 0) {
    switch (in[state]) {
${Array.from({ length: 8 }, (_, i) => `      case ${i + 1}: total += ${i + 2}; break;`).join('\n')}
      default: total--; break;
    }
    state--;
  }
  for (int i = 0; i < 8; i++) { if (in[i] == total) continue; if (in[i] < 0) return -1; total += in[i]; }
  return total;
}
int huge(int a, int *in) {
  int t = 0;
  first_call(a);
${Array.from({ length: 80 }, (_, i) => `  if (a > ${i} && in[${i}] != LIMIT) { t += ${i}; } else { t -= in[${i}]; }\n  t ^= ${i};`).join('\n')}
  last_call(t);
  return t;
}
int tiny(int v) { v += 1; return v; }
`;

test('无头浏览器：流程图窗口里滚动、触摸、键盘和改变大小时不丢位置', async t => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const server = await launchServer({ target: project(t, LONG) });
  t.after(() => server.close());
  const id = name => 'app.c::' + name;
  await fetch(server.baseUrl + '/api/page', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roots: ['gear', 'huge', 'tiny'].map(id), selected: id('gear'), down: 0, up: 0 }) });
  const chrome = await launchCdp({ url: server.baseUrl, width: 1440, height: 900 });
  t.after(() => chrome.close());
  const { evaluate, waitFor, send, pressKey, resize, mouse, press, view, box, settle, button, samePlace, close } = await driver(chrome);
  await resize(1440, 900);
  const key = (name, vk, modifiers = 0) => pressKey({ key: name, code: name === ' ' ? 'Space' : name, vk, modifiers });
  const open = async name => {
    await evaluate(`import('/lib/flowchart.js').then(m => { m.openFlowchart('${id(name)}'); })`);
    await waitFor(`document.querySelector('#flowchartCanvas svg > title')?.textContent.startsWith('${name}')`);
    await settle();
    await key('Home', 36);
    await settle();
  };
  /** 一次滚动：每个动画帧一个滚轮事件，返回每帧图移动了多少。 */
  const flick = (steps, extra = {}) => evaluate(`(async () => {
    const out = [], canvas = document.getElementById('flowchartCanvas');
    let last = __chart.view();
    for (const deltaY of ${JSON.stringify(steps)}) {
      await new Promise(requestAnimationFrame);
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true, clientX: 700, clientY: 480, ...${JSON.stringify(extra)} }));
      await new Promise(done => setTimeout(done));
      const now = __chart.view();
      out.push(last.y - now.y);
      last = now;
    }
    return out;
  })()`);
  const pause = () => new Promise(done => setTimeout(done, 260));
  const scrollTo = async (text, top) => { const b = await box(text), v = await view(); await pause(); await flick([b.y - v.top - top], { deltaX: b.x + b.w / 2 - v.left - v.w / 2 }); await settle(); await pause(); return box(text); };
  const pick = async text => { const b = await box(text); await press(b.x + b.w / 2, b.y + b.h / 2); await settle(); return b; };
  const what = () => evaluate('__chart.what()');
  const macros = async () => { const at = await evaluate(`(() => { const r = document.querySelector('#flowchartMacros summary').getBoundingClientRect(); return [r.left + 30, r.top + 6]; })()`); await press(...at); await settle(); };
  const whole = async text => { const b = await box(text), v = await view(); return b.y >= v.top - 0.5 && b.y + b.h <= v.top + v.h + 0.5 && b.x >= v.left - 0.5 && b.x + b.w <= v.left + v.w + 0.5; };

  await t.test('触控板快速滑动每一帧都跟手', async () => {
    await open('huge');
    await pause();
    const steps = [6, 14, 30, 48, 62, 75, 80, 78, 70, 62, 55, 52, 49, 44, 30, 14, 5];
    const moved = await flick(steps);
    for (const [i, step] of steps.entries()) near(moved[i], step, 1.5, `第 ${i} 帧`);
  });

  await t.test('手指按住拖动一直跟着，两指张合可以缩放', async () => {
    await key('Home', 36);
    await settle();
    const touch = (type, points) => send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], i) => ({ x, y, id: i })) });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    const block = await box('first_call'), [x, y] = [block.x + block.w / 2, block.y + block.h / 2 + 200];
    const a = await view();
    await touch('touchStart', [[x, y]]);
    for (let i = 1; i <= 8; i++) await touch('touchMove', [[x, y - i * 20]]);
    await touch('touchEnd', []);
    await settle();
    const b = await view();
    samePlace({ ...a, y: a.y - 160 }, b, 2);
    await touch('touchStart', [[x, y]]);
    await touch('touchStart', [[x, y], [x + 100, y + 100]]);
    for (let i = 1; i <= 5; i++) await touch('touchMove', [[x - i * 10, y - i * 10], [x + 100 + i * 10, y + 100 + i * 10]]);
    await touch('touchEnd', []);
    await settle();
    const c = await view(), middle = [x + 50, y + 50];
    near(c.zoom, 2, 0.05);
    near((middle[0] - c.left - c.x) / c.zoom, (middle[0] - b.left - b.x) / b.zoom, 2);
    near((middle[1] - c.top - c.y) / c.zoom, (middle[1] - b.top - b.y) / b.zoom, 2);
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await evaluate(`document.getElementById('flowchartActual').click()`);
    await settle();
  });

  await t.test('按住左键时滚动过，接着拖从当前位置继续', async () => {
    await key('Home', 36);
    await settle();
    await pause();
    const v = await view(), at = [v.left + 100, v.top + v.h / 2];
    await mouse('mouseMoved', ...at);
    await mouse('mousePressed', ...at, { button: 'left', buttons: 1, clickCount: 1 });
    await flick([400]);
    await settle();
    const a = await view();
    near(a.y, v.y - 400, 1);
    await mouse('mouseMoved', at[0] + 6, at[1], { button: 'left', buttons: 1 });
    const b = await view();
    await mouse('mouseReleased', at[0] + 6, at[1], { button: 'left', clickCount: 1 });
    samePlace({ ...a, x: a.x + 6 }, b);
  });

  await t.test('大图里 Tab 能走到最远的调用框，并把它露出来', async () => {
    await key('Home', 36);
    await settle();
    await evaluate(`document.getElementById('flowchartViewport').focus()`);
    for (const name of ['first_call', 'last_call']) {
      await key('Tab', 9);
      await settle();
      assert.match(await evaluate(`document.activeElement.querySelector('title')?.textContent ?? document.activeElement.id`), new RegExp(name));
      assert.ok(await whole(name), name + ' 完整可见');
    }
    await close();
  });

  await t.test('空格打开键盘走到的调用框', async () => {
    await open('gear');
    await evaluate(`document.getElementById('flowchartViewport').focus()`);
    await key('Tab', 9);
    await settle();
    await key(' ', 32);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('#flowchartCalls button')].map(b => b.textContent)`), ['scale', 'next']);
    await pressKey({ key: 'Enter', code: 'Enter', vk: 13, text: '\r' });
    await waitFor(`document.querySelector('#flowchartCanvas svg > title')?.textContent.startsWith('scale')`);
    await button('Back');
    await waitFor(`document.querySelector('#flowchartCanvas svg > title')?.textContent.startsWith('gear')`);
    await settle();
  });

  await t.test('切到别的标签页再回来，画面不动', async () => {
    await evaluate(`document.getElementById('flowchartViewport').focus()`);
    await key('Tab', 9);
    await pause();
    await flick([900]);
    await settle();
    const a = await view();
    const { result } = await send('Target.createTarget', { url: 'about:blank' });
    await new Promise(done => setTimeout(done, 300));
    await send('Page.bringToFront');
    await new Promise(done => setTimeout(done, 300));
    await settle();
    samePlace(a, await view());
    await send('Target.closeTarget', { targetId: result.targetId });
  });

  await t.test('Ctrl+滚轮：同样的距离分几次滚，缩放一样多', async () => {
    const zooms = [];
    for (const steps of [[-120], Array(8).fill(-15), [-39, -41, -40]]) {
      await evaluate(`document.getElementById('flowchartActual').click()`);
      await settle();
      await flick(steps, { ctrlKey: true });
      await settle();
      zooms.push((await view()).zoom);
    }
    near(zooms[0], 1.2, 0.02);
    for (const zoom of zooms) near(zoom, zooms[0], 0.02);
    await evaluate(`document.getElementById('flowchartActual').click()`);
    await settle();
  });

  await t.test('去向列表打开时每一项都点得到', async () => {
    await key('Home', 36);
    await settle();
    await scrollTo('switch', 200);
    await pick('switch');
    assert.equal(await evaluate(`document.getElementById('flowchartMap').hidden`), false);
    await evaluate(`[...document.querySelectorAll('#flowchartWhat button')].find(b => b.textContent.startsWith('去向')).click()`);
    const covered = `[...document.querySelectorAll('#flowchartCalls button')].filter(b => { const r = b.getBoundingClientRect();
      return [0.05, 0.5, 0.95].some(f => document.elementFromPoint(r.left + r.width * f, r.top + r.height / 2) !== b); }).map(b => b.textContent)`;
    assert.deepEqual(await evaluate(covered), []);
    const last = await evaluate(`(() => { const r = [...document.querySelectorAll('#flowchartCalls button')].at(-1).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await press(...last);
    await settle();
    assert.match(await what(), /default:/);
  });

  await t.test('回到入口后打开宏列表或改窗口，入口不动', async () => {
    await scrollTo('state--;', 300);
    await pick('state--;');
    await key('Home', 36);
    await settle();
    const top = async () => (await box('START')).y - (await view()).top;
    near(await top(), 20, 1);
    await macros();
    near(await top(), 20, 1);
    await macros();
    await resize(1430, 900);
    await settle();
    near(await top(), 20, 1);
    await resize(1440, 900);
    await settle();
  });

  await t.test('选中的方框在下沿时，打开宏列表或改小窗口仍看得到，改回来回到原处', async () => {
    await scrollTo('state--;', 560);
    await pick('state--;');
    const a = await view(), b = await box('state--;');
    await macros();
    assert.ok(await whole('state--;'));
    assert.ok(b.y - (await box('state--;')).y <= Math.max(0, b.y + b.h + 12 - (await view()).top - (await view()).h) + 1, '只移动刚好的距离');
    await macros();
    samePlace(a, await view());
    await resize(1100, 640);
    await settle();
    assert.ok(await whole('state--;'));
    await resize(1440, 900);
    await settle();
    samePlace(a, await view());
  });

  await t.test('展开宏以后仍可沿分支退回', async () => {
    await key('Home', 36);
    await settle();
    await pick('if (READY');
    await evaluate(`[...document.querySelectorAll('#flowchartWhat button')].find(b => b.textContent.startsWith('ON')).click()`);
    await settle();
    await evaluate(`document.querySelector('#flowchartCanvas svg').dataset.old = '1'`);
    await button('Expand');
    await waitFor(`document.querySelector('#flowchartCanvas svg:not([data-old])')`);
    await settle();
    await evaluate(`[...document.querySelectorAll('#flowchartWhat button')].find(b => b.textContent === '← 退回').click()`);
    await settle();
    assert.match(await what(), /if \(/);
    assert.equal(await evaluate('__chart.picked()'), 1);
  });

  await t.test('窄窗口里 ON 和 OFF 始终完整', async () => {
    for (const [width, height] of [[1024, 640], [390, 740]]) {
      await resize(width, height);
      await settle();
      const labels = await evaluate(`[...document.querySelectorAll('#flowchartWhat .branch')].map(b => { const l = b.querySelector('b'), r = l.getBoundingClientRect(), o = b.getBoundingClientRect(), row = document.querySelector('.flowchart-info').getBoundingClientRect();
        return [l.textContent.trim(), l.scrollWidth <= l.clientWidth + 1 && r.left >= o.left && r.right <= o.right && o.right <= row.right && o.bottom <= row.bottom && o.top >= row.top]; })`);
      assert.deepEqual(labels, [['ON →', true], ['OFF →', true]], width + ' 宽');
    }
    await resize(1440, 900);
    await close();
  });

  await t.test('最后一个方框被切掉时不说已全部显示', async () => {
    await open('tiny');
    const more = () => evaluate(`document.getElementById('flowchartMore').textContent`);
    assert.match(await more(), /已全部显示/);
    const end = await box('return v;'), v = await view();
    await pause();
    await flick([-(v.top + v.h - end.y - end.h) - 30]);
    await settle();
    assert.match(await more(), /还有 ↓ 0\.1/);
    await close();
  });
});

test('无头浏览器：换到修改前认得同一处；画不出来时选项退回，图和选项始终一致', async t => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const server = await launchServer();
  t.after(() => server.close());
  const post = async (url, body) => (await fetch(server.baseUrl + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const cond = head => `int cond(int a) {\n${head}    a = 2;\n  }\n  return a;\n}\n`;
  const beforePath = project(t, repeated(24) + cond('#ifdef FEATURE_X\n  if (a > 1) {\n#else\n  if (a > 2) {\n#endif\n'));
  const afterPath = project(t, repeated(24, '  a += 5;\n  a -= 7;\n  a *= 3;\n  if (a < 0) {\n    a = 0;\n  }\n  a = next(a);\n') + cond('  if (a > 1) {\n'));
  const prepared = await post('/api/compare', { beforePath, afterPath });
  assert.ok((await post('/api/compare/apply', { previewId: prepared.preview.id, selectedIds: ['app.c::dup', 'app.c::cond'] })).ok);
  const chrome = await launchCdp({ url: server.baseUrl, width: 1440, height: 900 });
  t.after(() => chrome.close());
  const { evaluate, waitFor, pressKey, press, view, box, settle, samePlace, close } = await driver(chrome);
  const open = async name => {
    await evaluate(`import('/lib/flowchart.js').then(m => { m.openFlowchart('app.c::${name}'); })`);
    await waitFor(`document.querySelector('#flowchartCanvas svg > title')?.textContent.startsWith('${name}')`);
    await settle();
  };
  const choose = version => evaluate(`(() => { const v = document.getElementById('flowchartVersion'); document.querySelector('#flowchartCanvas svg').dataset.old = '1'; v.value = '${version}'; v.dispatchEvent(new Event('change')); })()`);
  // 选中的是第几个 t++;
  const picked = () => evaluate(`(() => { const r = document.querySelector('.flowchart-ring').getBoundingClientRect();
    return [...document.querySelectorAll('#flowchartCanvas [data-node]')].filter(g => g.querySelector(':scope > text').textContent === 't++;')
      .findIndex(g => { const b = g.querySelector('rect').getBoundingClientRect(); return Math.abs(b.x + b.width / 2 - r.x - r.width / 2) < 2 && Math.abs(b.y + b.height / 2 - r.y - r.height / 2) < 2; }); })()`);

  await t.test('重复的语句换版本后仍是同一处，位置不变', async () => {
    await open('dup');
    const b = await box('t++;', 3), v = await view();
    await evaluate(`document.getElementById('flowchartCanvas').dispatchEvent(new WheelEvent('wheel', { deltaY: ${b.y - v.top - 300}, bubbles: true, cancelable: true }))`);
    await settle();
    const here = await box('t++;', 3);
    await press(here.x + here.w / 2, here.y + here.h / 2);
    await settle();
    assert.equal(await picked(), 3);
    for (const version of ['before', 'after']) {
      await choose(version);
      await waitFor(`document.querySelector('#flowchartCanvas svg:not([data-old])')`);
      await settle();
      assert.equal(await picked(), 3, version);
      const now = await box('t++;', 3);
      near(now.x + now.w / 2, here.x + here.w / 2, 1); near(now.y, here.y, 1);
    }
  });

  await t.test('焦点在版本列表时，方向键只操作列表', async () => {
    const a = await view();
    await evaluate(`document.querySelector('#flowchartVersionLabel .fsel-btn').focus()`);
    for (const [key, vk] of [['ArrowDown', 40], ['ArrowDown', 40], ['ArrowUp', 38], ['End', 35], ['Home', 36]]) await pressKey({ key, code: key, vk });
    await settle();
    samePlace(a, await view(), 0.01);
    await pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
    await close();
  });

  await t.test('修改前画不出来：选项退回修改后，图、位置和导出都不变', async () => {
    await open('cond');
    const a = await view();
    await choose('before');
    await waitFor(`document.getElementById('flowchartStatus').textContent.includes('修改前')`);
    await settle();
    assert.deepEqual(await evaluate(`[document.getElementById('flowchartVersion').value, document.querySelector('#flowchartVersionLabel .fsel-btn').textContent,
      document.getElementById('flowchartExport').disabled, !!document.querySelector('#flowchartCanvas svg[data-old]')]`), ['after', '修改后', false, true]);
    assert.match(await evaluate(`document.getElementById('flowchartStatus').textContent`), /画不出来.*无法解析/);
    samePlace(a, await view());
    await press(a.left + 30, a.top + a.h - 30);
    assert.equal(await evaluate(`document.getElementById('flowchartStatus').hidden`), true, '看过说明后点一下就收起');
  });
});

test('无头浏览器：比较视图里方框颜色只由变更状态决定，导出和屏幕一致；选中不改颜色', async t => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const server = await launchServer();
  t.after(() => server.close());
  const post = async (url, body) => (await fetch(server.baseUrl + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const beforePath = project(t, 'int f(int a) {\n  int b = 1;\n  a += old(a);\n  if (a > 3) b = 2;\n  return b;\n}\n');
  const afterPath = project(t, 'int f(int a) {\n  int b = 1;\n  if (a > 4) b = 2;\n  b += 7;\n  while (b < a) b++;\n  return b;\n}\n');
  const prepared = await post('/api/compare', { beforePath, afterPath });
  assert.ok((await post('/api/compare/apply', { previewId: prepared.preview.id, selectedIds: ['app.c::f'] })).ok);
  const chrome = await launchCdp({ url: server.baseUrl });
  t.after(() => chrome.close());
  const { evaluate, waitFor } = chrome;
  await waitFor(`window.__cg?.view?.nodes?.length`);
  await evaluate(`window.showSaveFilePicker = async () => ({ createWritable: async () => ({ write: async blob => { window.__saved = await blob.text(); }, close: async () => {} }) }); import('/lib/flowchart.js').then(m => { m.openFlowchart('app.c::f'); })`);
  const seen = new Set();
  for (const version of ['after', 'before']) {
    await waitFor(`document.querySelector('#flowchartCanvas svg')`);
    await evaluate(`(() => { const v = document.getElementById('flowchartVersion'); if (v.value === '${version}') return; document.querySelector('#flowchartCanvas svg').dataset.old = '1'; v.value = '${version}'; v.dispatchEvent(new Event('change')); })()`);
    await waitFor(`document.querySelector('#flowchartCanvas svg:not([data-old])')`);
    const graph = await fetch(`${server.baseUrl}/api/flowchart?version=${version}&id=${encodeURIComponent('app.c::f')}`).then(r => r.json());
    const colours = { existing: 'rgb(204, 255, 204)', modified: 'rgb(255, 255, 153)', added: 'rgb(255, 204, 255)', deleted: 'rgb(191, 191, 191)' };
    const expected = graph.nodes.map(node => { seen.add(node.change); return [colours[node.change || 'existing'], 'rgb(58, 58, 54)']; });
    const read = `[...document.querySelectorAll('#flowchartCanvas [data-node]')].map(g => { const c = getComputedStyle(g.querySelector('rect, polygon')); return [c.fill, c.stroke]; })`;
    assert.deepEqual(await evaluate(read), expected, version);
    await evaluate(`document.querySelectorAll('#flowchartCanvas [data-node]')[1].dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    assert.equal(await evaluate(`document.querySelectorAll('.flowchart-ring').length`), 1);
    assert.deepEqual(await evaluate(read), expected, '选中后 ' + version);
    await evaluate(`window.__saved = null; document.getElementById('flowchartExport').click()`);
    const exported = await waitFor('window.__saved');
    const hex = { existing: '#ccffcc', modified: '#ffff99', added: '#ffccff', deleted: '#bfbfbf' };
    assert.deepEqual([...exported.matchAll(/<g fill="(#\w{6})" stroke="#3a3a36" stroke-width="1\.3">/gi)].map(m => m[1].toLowerCase()), graph.nodes.map(node => hex[node.change || 'existing']));
    assert.doesNotMatch(exported, /flowchart-ring|data-node|data-edge|transparent/);
  }
  assert.deepEqual([...seen].sort(), ['added', 'deleted', 'existing', 'modified']);
});
