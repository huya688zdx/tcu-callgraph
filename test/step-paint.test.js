import test from 'node:test';
import assert from 'node:assert/strict';
import { FAMILIES } from '../src/core/frames.js';
import { familiesOf, fileNames, piecesOf } from '../src/core/file-pieces.js';
import { stepView } from '../src/core/step-picture.js';
import { toSvg } from '../src/core/step-svg.js';
import { FADED, FULL, LINE, MID, PAPER, TONES, boxPaint, framePaint, lineLook, linePaint, linesInOrder, markPaint, middle, toCanvas } from '../src/core/step-paint.js';
import { estimateTextWidth } from '../src/core/labels.js';
import { exportSvg } from '../src/core/export-svg.js';
import { packView, unpackView } from '../web/lib/light-view.js';
import { t } from '../web/i18n.js';

const measure = (text, size) => estimateTextWidth(text, size), tools = { measure, say: t };
const COL = 230;

/** 两个任务、一个共享函数、一条回边、一次可能的调用、一次只写名字的调用；a.c 在第 0、1 列相接，又在第 3 列单独一块 */
function scene() {
  const node = (id, file, col, y, extra = {}) => [id, { id, name: id, file, col, x: col * COL, y, w: 150, h: 38, tail: 0, step: col, ...extra }];
  const nodes = new Map([node('Task_1ms', 'FS/a.c', 0, 0, { entry: true, names: [[{ to: 'Clock', text: '2→Clock' }]], tail: 15 }), node('Task_10ms', 'app/b.c', 0, 120, { entry: true }),
    node('Ctrl', 'FS/a.c', 1, 0), node('X::Step', 'app/b.c', 1, 120), node('Filter', 'lib/f.c', 2, 60), node('Late', 'FS/a.c', 3, 60), node('Clock', 'lib/f.c', 3, 200)]);
  const mid = (id) => nodes.get(id).y + 19, out = (id) => nodes.get(id).x + 150, into = (id) => nodes.get(id).x;
  const line = (from, to, net, extra = {}) => ({ from, to, key: `${from}\n${to}`, net, order: 1, points: [[out(from), mid(from)], [out(from) + 30, mid(from)], [out(from) + 30, mid(to)], [into(to), mid(to)]], ...extra });
  const lines = [line('Task_1ms', 'Ctrl', 'src:Task_1ms', { main: 1, points: [[150, 19], [230, 19]] }), line('Task_10ms', 'X::Step', 'src:Task_10ms', { points: [[150, 139], [230, 139]] }),
    line('Ctrl', 'Filter', 'bus:Filter'), line('X::Step', 'Filter', 'bus:Filter'), line('Filter', 'Late', 'maybe:Filter', { possible: true, points: [[610, 79], [690, 79]] }),
    line('Late', 'Ctrl', 'back:1', { back: true, points: [[690, 85], [670, 85], [670, -40], [400, -40], [400, 25], [380, 25]] }),
    { from: 'Task_1ms', to: 'Clock', key: 'Task_1ms\nClock', order: 2, named: true }];
  const facts = { Task_1ms: { entries: ['Task_1ms'], period: '1ms' }, Task_10ms: { entries: ['Task_10ms'], period: '10ms' }, Ctrl: { entries: ['Task_1ms'], here: 1, all: 1, unknown: 3 },
    'X::Step': { entries: ['Task_10ms'] }, Filter: { entries: ['Task_1ms', 'Task_10ms'], here: 2, all: 5 }, Late: { entries: ['Task_1ms'] }, Clock: { entries: ['Task_1ms'], here: 1, all: 9 } };
  return { cols: [0, 1, 2, 3].map((step) => ({ step, x: step * COL, w: 150 })), nodes, lines, digits: ['Task_1ms', 'Task_10ms'], tones: new Map([['bus:Filter', 1]]), view: {},
    graph: { at: new Map([...nodes.values()].map((n) => [n.id, { id: n.id, name: n.name, file: n.file, line: 10, ...facts[n.id] }])) } };
}
function view(state = scene()) {
  const nodes = [...state.nodes.values()].map(({ id, name, file }) => ({ id, name, file, line: 10, kind: 'fn', change: 'existing' }));
  const edges = state.lines.map((c, i) => ({ from: c.from, to: c.to, kind: 'direct', line: i + 1, change: 'existing' }));
  return stepView({ root: 'Task_1ms', roots: ['Task_1ms'], nodes, edges }, state, { marks: [{ kind: 'back', word: 'edge.back', x: 540, y: -40 }, { kind: 'order', text: '1', x: 170, y: 10 }] });
}
const texts = (steps) => steps.filter((s) => s.op === 'text').map((s) => s.text);

test('文件框由位置推出：相邻两列等高处相接，隔开的另成一块并编号', () => {
  const pieces = piecesOf(scene()), a = pieces.filter((p) => p.path === 'FS/a.c');
  assert.deepEqual(a.map((p) => [p.id, p.index, p.count, p.ids, p.before, p.after]),
    [['FS/a.c', 1, 2, ['Task_1ms', 'Ctrl'], false, true], ['FS/a.c#2', 2, 2, ['Late'], true, false]]);
  assert.equal(a[0].rects.length, 2);
  assert.deepEqual(a[0].joints, [{ x: 150, y: -24, w: 80, h: 70 }]);
  assert.deepEqual([a[0].x, a[0].y, a[0].w, a[0].h], [-8, -24, 396, 85], '框把函数下面写的名字也围进去');

  // 中间有线穿过、或隔得太远，就不能框在一起
  const state = scene(), low = { ...state.nodes.get('Late'), id: 'Low', name: 'Low', y: 200 };
  state.nodes.delete('Clock');
  state.nodes.set('Low', low);
  assert.equal(piecesOf(state).filter((p) => p.path === 'FS/a.c').length, 2);
  state.lines.push({ from: 'Ctrl', to: 'Clock', net: 'src:Ctrl', points: [[380, 150], [900, 150]] });
  assert.equal(piecesOf(state).filter((p) => p.path === 'FS/a.c').length, 3);
  assert.deepEqual(piecesOf({ ...state, nodes: new Map([...state.nodes].reverse()) }), piecesOf(state), '与输入次序无关');
});

test('重名文件写出不同的那一级目录，目录颜色各配一种花纹', () => {
  const names = fileNames(['FS/X3-6/ctrl.c', 'FS/X2-8-1/ctrl.c', 'lib/f.c']);
  assert.deepEqual(names.get('FS/X3-6/ctrl.c'), { name: 'ctrl.c', dir: 'X3-6', twin: true });
  assert.deepEqual(names.get('lib/f.c'), { name: 'f.c', dir: 'lib', twin: false });
  assert.equal(new Set(FAMILIES.map((f) => f.dash.join())).size, FAMILIES.length, '灰度打印时花纹单独就分得开');
  const family = familiesOf(['a/x.c', 'a/x.c', 'b/y.c', 'c/z.c']);
  assert.equal(new Set(family.values()).size, 3);
});

test('接到画布：每个函数在自己的框里，只写名字的调用留在数据里但没有线', () => {
  const v = view(), late = v.nodes.find((n) => n.id === 'Late');
  assert.equal(late.group, 'FS/a.c#2');
  assert.deepEqual(v.groups.filter((g) => g.path === 'FS/a.c').map((g) => g.id), ['FS/a.c', 'FS/a.c#2']);
  const named = v.edges.find((e) => e.to === 'Clock');
  assert.deepEqual([named.points, named.named], [[], true]);
  assert.deepEqual(v.steps.columns.map((c) => [c.n, c.first]), [[0, 'entry'], [1, undefined], [2, undefined], [3, undefined]]);
  assert.deepEqual(v.steps.dots.map((d) => d.ink), [TONES[1]], '两条线汇合处有圆点');
  assert.deepEqual(JSON.parse(JSON.stringify(v)), v, '可以随画面保存和发送');
  assert.deepEqual(v.nodes.find((n) => n.id === 'Filter').step, { title: 'Filter', callers: [2, 5], digits: '①②', note: ':10' });
});

test('第二行和框下的名字按缩放取舍：全文、只留周期和数字、只剩名字', () => {
  const v = view(), n = v.nodes.find((x) => x.id === 'Filter'), task = v.nodes.find((x) => x.id === 'Task_1ms'), ctrl = v.nodes.find((x) => x.id === 'Ctrl');
  assert.deepEqual(texts(boxPaint(n, n.step, { ...tools, k: FULL })).slice(0, 3), ['Filter', '①②', '2/5 个调用者']);
  assert.deepEqual(texts(boxPaint(n, n.step, { ...tools, k: MID })), ['Filter', '①②']);
  assert.deepEqual(texts(boxPaint(n, n.step, { ...tools, k: 0.3 })), ['Filter']);
  assert.deepEqual(texts(boxPaint(task, task.step, { ...tools, k: 1 })), ['Task_1ms', '① 1ms', ':10', '2→Clock']);
  const far = boxPaint(task, task.step, { ...tools, k: 0.3 }).filter((s) => s.op === 'text');
  assert.ok(far.find((s) => s.text === '① 1ms').x < task.x, '缩小后周期写在入口框的左边');
  assert.ok(texts(boxPaint(ctrl, ctrl.step, { ...tools, k: 1 })).includes('?3'));
  assert.ok(boxPaint(ctrl, ctrl.step, { ...tools, k: 0.3 }).some((s) => s.op === 'dot'), '没找到目标的指针调用在任何缩放下都看得出');
  // 名字太长时留开头和结尾，不伸出框外
  const long = { ...n, step: { ...n.step, title: 'Transmission_Clutch_Pressure_Control_Filter_LowPass', twins: 7 } };
  for (const k of [1, 0.5, 0.3]) for (const s of boxPaint(long, long.step, { ...tools, k }).filter((o) => o.op === 'text' && o.size > 10)) {
    const w = measure(s.text, s.size), left = s.align === 'center' ? s.x - w / 2 : s.align === 'right' ? s.x - w : s.x;
    assert.ok(left >= n.x - 0.5 && left + w <= n.x + n.w + 0.5, `${s.text} 伸出了框`);
  }
  assert.match(middle('Transmission_Filter_LowPass', (s) => s.length, 12), /^Tran.+Pass$/);
});

const luminance = (hex) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
const fade = (hex, a) => '#' + [1, 3, 5].map((i) => Math.round(parseInt(PAPER.slice(i, i + 2), 16) * (1 - a) + parseInt(hex.slice(i, i + 2), 16) * a).toString(16).padStart(2, '0')).join('');

test('退淡的函数名仍读得出，正文颜色足够深', () => {
  const v = view();
  for (const n of v.nodes) for (const fill of ['#EAF3E3', '#FFFFFF', '#C0DD97', '#F6C9CC']) {
    const steps = boxPaint(n, n.step, { ...tools, look: { fill } }), body = steps.find((s) => s.op === 'rect' && s.w === n.w);
    const [title] = steps.filter((s) => s.op === 'text'), below = steps.filter((s) => s.op === 'text' && s.y > n.y + n.h);
    assert.ok(contrast(fade(title.fill, FADED.over), fade(body.fill, FADED.over)) >= 3, `${fill} 上退淡的函数名`);
    for (const s of below) assert.ok(contrast(fade(s.fill, FADED.over), PAPER) >= 3, '退淡的框下名字');
  }
  for (const g of v.groups) for (const s of framePaint(g.piece, tools).filter((x) => x.op === 'text' && x.align !== 'center')) assert.ok(contrast(s.fill, PAPER) >= 4.5);
});

test('不看颜色也分得清：主链粗、函数调用统一实心箭头、回边写着字', () => {
  const v = view(), look = (from, to) => lineLook(v.edges.find((e) => e.from === from && e.to === to).step), points = [[0, 0], [50, 0]];
  const [main, call, maybe, back] = [look('Task_1ms', 'Ctrl'), look('Task_10ms', 'X::Step'), look('Filter', 'Late'), look('Late', 'Ctrl')];
  assert.ok(main.width > call.width * 2);
  assert.deepEqual(linePaint(points, maybe), linePaint(points, call));
  assert.equal(linePaint(points, call).at(-1).fill, call.ink);
  assert.equal(back.ink, LINE.back);
  assert.deepEqual(texts(markPaint(v.steps.marks[0], tools)), ['回边']);
  assert.deepEqual(linesInOrder(v.edges).map(({ e }) => e.to).at(-1), 'Ctrl', '主链画在最上面');
});

test('步骤视图的主链、回边、候选和汇流线沿用变更色，删除的线带叉', () => {
  const v = view();
  v.edges[0].change = 'added';
  v.edges[1].change = 'deleted';
  const svg = exportSvg(v);
  for (const { e, look } of linesInOrder(v.edges)) {
    const line = svg.split(`data-from="${e.from}" data-to="${e.to}">`)[1].split('</g>')[0];
    assert.equal(line.match(/stroke="([^"]+)"/)[1], e.change === 'added' ? '#D9303E' : '#2C2C2A');
    if (e.change === 'deleted') assert.equal(linePaint(e.points, look).length, 4, '线、两笔叉号和箭头');
    if (e.step.possible) assert.match(line, /fill="#2C2C2A"/);
  }
});

test('画布、SVG 和离线页面画的是同一份步骤', () => {
  const v = view(), svg = exportSvg(v);
  for (const n of v.nodes) for (const text of texts(boxPaint(n, n.step, tools))) assert.ok(svg.includes(`>${text.replace('>', '&gt;')}</text>`), text);
  for (const g of v.groups) assert.ok(svg.includes(toSvg(framePaint(g.piece, { measure }))), g.id);
  assert.doesNotMatch(svg, /NaN|undefined/);
  assert.match(svg, /data-from="Late" data-to="Ctrl"/);
  assert.doesNotMatch(svg, /コール順/, '次序已写成线上的小数字');

  const back = unpackView(JSON.parse(JSON.stringify(packView(v))));
  assert.equal(exportSvg(back), svg, '离线页面还原后画面不变');

  // 画布逐条执行同样的步骤
  const drawn = [], ctx = new Proxy({}, { get: (_, key) => (typeof key === 'string' && /^(fill|stroke)Text$/.test(key) ? (text) => key === 'fillText' && drawn.push(text) : () => {}), set: () => true });
  toCanvas(ctx, v.groups.flatMap((g) => framePaint(g.piece, tools)), 'sans-serif');
  assert.deepEqual(drawn, v.groups.flatMap((g) => texts(framePaint(g.piece, tools))));
});
