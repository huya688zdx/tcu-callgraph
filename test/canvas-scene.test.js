/** 画布的无 DOM 部分：场景索引、位图覆盖、名称缩写、状态推导和点选转移。随机用例的种子固定，失败可复现。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sceneOf, segmentDistance } from '../web/lib/scene-index.js';
import { coverPlan } from '../web/lib/layer-cache.js';
import { createNamer } from '../web/lib/short-name.js';
import { NODE_STATES, EDGE_STATES } from '../web/lib/visual-states.js';
import { classifySelectionRelations, focusModel, sharedRoles } from '../web/lib/relation-focus.js';
import { placePlate } from '../web/lib/plate.js';
import { stretchPath } from '../web/lib/hierarchy.js';
import { nodeTagBox } from '../web/lib/node-tag.js';
import { applySelection, escapeLayer, nextTrunkPick, nextEndpointPick } from '../web/lib/selection-state.js';
import { offscreenHints, placeHints, exitPoint } from '../web/lib/offscreen-hints.js';

function random(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}

function randomView(r, count) {
  const nodes = Array.from({ length: count }, (_, i) => ({ id: 'n' + i, name: 'fn' + i, kind: r.next() < 0.2 ? 'var' : 'fn', change: 'existing',
    group: `d${r.int(3)}/f${r.int(6)}.c`, x: r.int(4000) - 800, y: r.int(3000) - 600, w: 120 + r.int(80), h: 44 }));
  const edges = Array.from({ length: count * 2 }, (_, i) => {
    const a = r.pick(nodes), b = r.pick(nodes);
    const via = r.pick(['读', '写', '读写', undefined]);
    const points = [[a.x + a.w, a.y + 22]];
    for (let j = r.int(4); j >= 0; j--) points.push(r.next() < 0.5 ? [r.int(4000) - 800, points.at(-1)[1]] : [points.at(-1)[0], r.int(3000) - 600]);
    if (r.next() < 0.15) points.push([b.x, b.y + 22]); // 偶尔有斜线和零长度段
    if (r.next() < 0.1) points.push([...points.at(-1)]);
    return { from: a.id, to: b.id, line: i, kind: b.kind === 'var' ? 'var' : 'direct', ...(b.kind === 'var' && via ? { via } : {}), points };
  });
  return { nodes, edges, groups: [], containers: [] };
}

const byBrute = {
  nodeAt: (v, x, y) => v.nodes.findLast((n) => x >= n.x && x <= n.x + n.w && y >= n.y && y <= n.y + n.h) || null,
  nodesIn: (v, a) => v.nodes.filter((n) => n.x <= a.right && n.x + n.w >= a.left && n.y <= a.bottom && n.y + n.h >= a.top),
  edgesIn: (v, a) => v.edges.filter((e) => e.points.some((p, i) => i && Math.min(p[0], e.points[i - 1][0]) <= a.right && Math.max(p[0], e.points[i - 1][0]) >= a.left &&
    Math.min(p[1], e.points[i - 1][1]) <= a.bottom && Math.max(p[1], e.points[i - 1][1]) >= a.top)),
  edgesAt: (v, x, y, radius, tie) => {
    const far = v.edges.map((e) => Math.min(...e.points.slice(1).map((p, i) => segmentDistance(x, y, e.points[i], p))));
    const nearest = Math.min(...far);
    return nearest > radius ? [] : v.edges.filter((_, i) => far[i] <= Math.min(radius, nearest + tie));
  },
};

test('场景索引与逐个检查全图的结果一致，任何就地修改后都不会返回旧结果', () => {
  for (let seed = 1; seed <= 12; seed++) {
    const r = random(seed), view = randomView(r, 20 + r.int(140));
    const check = (what) => {
      const scene = sceneOf(view);
      for (let i = 0; i < 25; i++) {
        const near = r.next() < 0.7 ? r.pick(view.nodes) : null;
        const x = near ? near.x + r.int(200) - 10 : r.int(4400) - 900, y = near ? near.y + r.int(70) - 10 : r.int(3400) - 700;
        const area = { left: x, top: y, right: x + r.int(1800), bottom: y + r.int(1200) };
        assert.equal(scene.nodeAt(x, y), byBrute.nodeAt(view, x, y), what);
        assert.deepEqual(scene.nodesIn(area).map((n) => n.id), byBrute.nodesIn(view, area).map((n) => n.id), what);
        assert.deepEqual(scene.edgesIn(area).map((e) => e.line), byBrute.edgesIn(view, area).map((e) => e.line), what);
        const radius = 2 + r.int(60), tie = r.next() * 2;
        assert.deepEqual(scene.edgesAt(x, y, radius, tie).map((e) => e.line), byBrute.edgesAt(view, x, y, radius, tie).map((e) => e.line), what);
      }
      for (const n of view.nodes) {
        assert.equal(scene.node(n.id), n);
        assert.deepEqual(scene.edgesOf(n.id), view.edges.filter((e) => e.from === n.id || e.to === n.id), what);
      }
    };
    check('初始');
    const edits = {
      移动节点: () => { const n = r.pick(view.nodes); n.x += r.int(400) - 200; n.y += r.int(400) - 200; },
      改折线: () => { const e = r.pick(view.edges), p = r.pick(e.points); p[0] += 37; },
      删连线: () => { view.edges.splice(r.int(view.edges.length), 1); },
      删节点: () => { const [n] = view.nodes.splice(r.int(view.nodes.length), 1); view.edges = view.edges.filter((e) => e.from !== n.id && e.to !== n.id); },
      撤销换回新对象: () => { view.nodes = view.nodes.map((n) => ({ ...n })); view.edges = view.edges.map((e) => ({ ...e, points: e.points.map((p) => [...p]) })); },
      改接端点: () => { r.pick(view.edges).to = r.pick(view.nodes).id; },
    };
    for (let step = 0; step < 8; step++) { const name = r.pick(Object.keys(edits)); edits[name](); check(`${seed}:${name}`); }
  }
});

test('外观、标签和位置的修改各自只推进自己的版本号，没有修改时全部不动', () => {
  const view = randomView(random(3), 30);
  view.groups = [{ id: 'd0/f0.c', label: 'f0.c', x: 0, y: 0, w: 10, h: 10 }];
  view.edges[0].labels = [{ id: 'a0', preset: 'task', text: 'TASK:1ms' }];
  const scene = sceneOf(view);
  const change = (edit) => {
    const before = [scene.geomRev, scene.lookRev, scene.labelRev];
    edit();
    sceneOf(view);
    return [scene.geomRev, scene.lookRev, scene.labelRev].map((v, i) => v > before[i]);
  };
  assert.deepEqual(change(() => {}), [false, false, false]);
  assert.deepEqual(change(() => { view.nodes[0].x += 0.25; }), [true, false, false]);
  assert.deepEqual(change(() => { view.edges[1].points.push([1, 2]); }), [true, false, false]);
  for (const field of ['name', 'displayName', 'change', 'color', 'note', 'typeText', 'impactRole', 'crossPeriod', 'variant', 'place', 'taskEntry', 'external', 'manual', 'file', 'line']) {
    assert.deepEqual(change(() => { view.nodes[2][field] = field + '!'; }), [false, true, false], field);
  }
  assert.deepEqual(change(() => { view.edges[2].change = 'added'; }), [false, true, false]);
  assert.deepEqual(change(() => { view.groups[0].label = '改名'; }), [false, true, false]);
  assert.deepEqual(change(() => { view.comparison = { id: 1 }; }), [false, true, false]);
  assert.deepEqual(change(() => { view.edges[0].labels[0].text = 'TASK:2ms'; }), [false, false, true]);
  assert.deepEqual(change(() => { view.edges[0].labels[0].dx = 4; }), [false, false, true]);
  assert.deepEqual(change(() => { view.edges[3].labels = [{ id: 'a0', preset: 'free', text: 'x' }]; }), [false, false, true]);
});

test('平移时位图覆盖：视口内的每个像素都画过，且不重复画还有效的部分', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const r = random(seed), margin = r.pick([0, 7, 20]), view = { w: 30 + r.int(30), h: 20 + r.int(30) };
    const size = { w: view.w + margin * 2, h: view.h + margin * 2 };
    let valid = null, x = 0, y = 0, painted = new Set(), total = 0;
    for (let step = 0; step < 60; step++) {
      const need = { l: x, t: y, r: x + view.w, b: y + view.h };
      const plan = coverPlan(valid, need, size, margin);
      if (plan.fresh) painted = new Set();
      const keep = plan.valid;
      for (const key of painted) { const [px, py] = key.split(',').map(Number); if (px < keep.l || px >= keep.r || py < keep.t || py >= keep.b) painted.delete(key); }
      for (const s of plan.strips) for (let px = s.l; px < s.r; px++) for (let py = s.t; py < s.b; py++) {
        assert.ok(!painted.has(px + ',' + py), '重复绘制 ' + seed);
        painted.add(px + ',' + py);
        total++;
      }
      valid = plan.valid;
      assert.ok(valid.r - valid.l <= size.w && valid.b - valid.t <= size.h, '超出位图');
      assert.equal(painted.size, (valid.r - valid.l) * (valid.b - valid.t));
      assert.ok(valid.l <= need.l && valid.t <= need.t && valid.r >= need.r && valid.b >= need.b, '视口没有盖满');
      const jump = r.next() < 0.08 ? 200 : 9;
      x += r.int(jump * 2 + 1) - jump;
      y += r.int(jump * 2 + 1) - jump;
    }
    assert.ok(total > 0);
  }
});

// 约等宽的测宽：窄字符窄一些，足以暴露按字符数估算的错误。
const namer = () => createNamer((c) => (/[il1.,_]/.test(c) ? 0.3 : /[A-ZMW…]/.test(c) ? 0.68 : 0.54));

test('缩小后不同的函数名写法仍不同，放得下时写全名，两行时在下划线处折行', () => {
  const plan = (names, width, lines = 1) => namer().plan(names.map((name) => ({ name, suffix: '()', width, lines }))).map((l) => l.join('|'));
  assert.deepEqual(plan(['Task_1ms'], 20), ['Task_1ms()']);
  assert.deepEqual(plan(['Task_1ms'], 4.4), ['Task_1ms'], '先省括号');
  assert.deepEqual(plan(['Shift_CalcOutputSpd23'], 8, 2), ['Shift_Calc|OutputSpd23']);
  assert.deepEqual(plan(['Lib_Fixmath_Mul'], 7, 2), ['Lib_|Fixmath_Mul']);
  const tasks = plan(['Task_1ms', 'Task_5ms', 'Task_10ms', 'Task_20ms', 'Task_100ms'], 3.4);
  assert.deepEqual(tasks, ['…1ms', '…5ms', '…10ms', '…20ms', '…100ms']);
  assert.deepEqual(plan(['Task_1ms', 'Task_5ms', 'Task_10ms', 'Task_20ms', 'Task_100ms'], 1.65), ['1ms', '5ms', '', '', ''], '数字不切开，放不下就不写');
  // 差别只在中间时也要露出来
  const middle = plan(['Shift_Update_TargetGear_Fast', 'Shift_Filter_TargetGear_Fast', 'Shift_Limit_TargetGear_Fast'], 4.6);
  assert.equal(new Set(middle).size, 3, middle.join(' '));
});

test('随机函数名：写法不超宽，同一目录里名称不同则写法不同，放大时写出的部分只增不减，数字不切开', () => {
  const VERB = ['Update', 'Calc', 'Get', 'Set', 'Check', 'Init', 'Filter', 'Limit'], NOUN = ['TargetGear', 'LinePress', 'ClutchTq', 'SlipSpeed', 'OilTemp'];
  let shortened = 0, blank = 0, total = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const r = random(seed), n = namer(), lines = 1 + r.int(2);
    const items = Array.from({ length: 10 + r.int(150) }, () => { const mod = r.pick(['Shift', 'Clutch', 'Lib_Fixmath', 'Nvm']); return { scope: 'app/' + mod + r.int(3), name: `${mod}_${r.pick(VERB)}${r.pick(NOUN)}${r.pick(['', '_1ms', '_10ms', String(r.int(40))])}` }; });
    const before = new Map();
    for (let width = 2; width < 14; width *= 1.06) {
      const out = n.plan(items.map((item) => ({ ...item, suffix: '()', width, lines })));
      const labels = new Map();
      out.forEach((l, i) => {
        const { scope, name } = items[i], label = l.join('\n'), text = l.join('').replace(/…/g, '');
        for (const line of l) assert.ok(n.textWidth(line) <= width + 1e-9, `${name} → ${line}`);
        total++;
        if (label.includes('…')) shortened++;
        if (!label) { blank++; assert.ok(!before.get(scope + name), `${name} 放大后反而消失`); return; }
        assert.ok(name.includes(text) || text === name + '()', `${name} → ${label} 是连续的一段`);
        assert.ok(text.includes(before.get(scope + name) || ''), `${name}：${before.get(scope + name)} → ${text}`);
        before.set(scope + name, text);
        const at = name.indexOf(text);
        if (at >= 0) assert.ok(!(/\d/.test(name[at - 1]) && /\d/.test(text[0])) && !(/\d$/.test(text) && /[\da-z]/.test(name[at + text.length] || '')), `${name} → ${label} 切开了数字`);
        const key = scope + '\n' + label;
        if (!labels.has(key)) labels.set(key, new Set());
        labels.get(key).add(name);
      });
      for (const [label, set] of labels) assert.equal(set.size, 1, `种子 ${seed} 宽 ${width.toFixed(1)}：${[...set]} 都写成 ${label}`);
    }
  }
  assert.ok(shortened > 5000 && blank < total * 0.35, `${shortened} ${blank} / ${total}`);
});

const base = () => ({ view: null, selected: null, selectedEdge: null, selectedLabel: null, multiSelection: null, pairFlow: null, ctxBox: null, hover: null, hoverEdges: null });
const demo = () => {
  const node = (id, group = 'a/x.c', extra = {}) => ({ id, name: id, group, kind: 'fn', x: 0, y: 0, w: 100, h: 40, ...extra });
  const edge = (from, to, extra = {}) => ({ from, to, line: 1, kind: 'direct', points: [[0, 0], [10, 0]], ...extra });
  return { nodes: [node('up'), node('sel', 'a/b/y.c'), node('down', 'c/z.c'), node('mutual'), node('v', 'v.c', { kind: 'var' }), node('other', 'q/w.c')],
    edges: [edge('up', 'sel'), edge('sel', 'down'), edge('sel', 'mutual', { line: 2 }), edge('mutual', 'sel', { line: 3 }), edge('sel', 'v', { kind: 'var' }), edge('sel', 'sel', { line: 9 }), edge('up', 'other', { line: 4 })],
    groups: [], containers: [] };
};
const model = (view, patch) => focusModel(sceneOf(view), { ...base(), view, ...patch });
const states = (m) => Object.fromEntries([...m.nodes].map(([id, item]) => [id, item.state]));

test('选中函数：只有它是选中状态，调用方、被调用、互相和方向不明各有标记，无关对象不出现', () => {
  const view = demo(), m = model(view, { selected: 'sel' });
  assert.equal(m.kind, 'node');
  assert.ok(m.dim);
  assert.deepEqual(states(m), { sel: 'selected', up: 'caller', down: 'callee', mutual: 'both', v: 'neutral' });
  assert.deepEqual(m.counts, { in: 1, out: 1, both: 1, neutral: 1 });
  assert.deepEqual([...m.edges.keys()].map((e) => e.line), [1, 1, 2, 3, 1, 9]);
  assert.ok(!m.labelEdges.has(view.edges[6]), '无关连线的标签隐藏');
  assert.deepEqual([...m.boxes].sort(), ['a', 'a/b', 'a/b/y.c', 'a/x.c', 'c', 'c/z.c', 'v.c']);
  // 指着列表里的一行、对面的函数或那条线，突出的是同一条关系
  for (const pointer of [{ hoverRelation: { peerId: 'down' } }, { hover: 'down' }, { hoverEdges: [view.edges[1]] }]) {
    const hovered = model(view, { selected: 'sel', ...pointer });
    assert.deepEqual([...hovered.edges].filter(([, item]) => item.strong).map(([e]) => e), [view.edges[1]]);
    assert.ok([...hovered.edges].every(([, item]) => item.strong !== item.quiet));
    assert.ok(hovered.nodes.get('down').hover);
  }
});

test('连线、多选、两点追踪、AI、新加入与落点各自推导，选中的函数不会和其它状态混用', () => {
  const view = demo(), [e] = view.edges;
  assert.deepEqual(states(model(view, { selectedEdge: e })), { up: 'from', sel: 'to' });
  // 标签和连线指向撤销前的旧对象时按键找回当前对象
  assert.deepEqual([...model(view, { selectedEdge: { ...e }, selectedLabel: 'up->sel:1#a0' }).edges.keys()], [e]);
  const trunk = [view.edges[1], view.edges[2]];
  assert.deepEqual(states(model(view, { selectedEdge: trunk[0], multiSelection: { trunk: true, hits: trunk, edges: new Set() } })), { sel: 'from', down: 'to', mutual: 'to' });
  const multi = model(view, { multiSelection: { kind: 'nodes', nodes: new Set(['up', 'sel']) } });
  assert.deepEqual(states(multi), { up: 'multi', sel: 'multi' });
  assert.deepEqual([...multi.edges.keys()], [e, view.edges[5]], '只强调两端都选中的线');
  const pair = { ids: ['up', 'down'], result: { edgeIndices: [0, 1], flowEdgeIndices: [0, 1] }, colors: new Map() };
  const traced = model(view, { pairFlow: pair, selected: 'other' });
  assert.deepEqual(states(traced), { up: 'pair', sel: 'onpath', down: 'pair' });
  assert.deepEqual([traced.nodes.get('up').text, traced.nodes.get('down').text], ['1', '2']);
  const ai = model(view, { aiOverlay: { action: 'highlight', nodeIds: ['down', 'other'], edgeKeys: ['up->sel:1'] }, selected: 'sel' });
  assert.equal(ai.nodes.get('other').state, 'ai');
  assert.equal(ai.nodes.get('down').state, 'callee', '用户点选的关系优先于 AI 标记');
  assert.ok(ai.nodes.get('down').ai && !ai.nodes.get('up').ai, 'AI 标记另外记下，与关系标记并存');
  assert.equal(ai.edges.get(e).state, 'relation');
  assert.ok(ai.edges.get(e).band, '线上仍叠加荧光带');
  const steps = model(view, { presentation: { activeIndex: 1, steps: [{ nodeIds: ['up'] }, { nodeIds: ['sel', 'down'], edgeKeys: ['sel->down'] }] } });
  assert.ok(steps.dim);
  assert.deepEqual([steps.nodes.get('sel').step, steps.nodes.get('down').step, steps.nodes.has('up')], [1, 2, false]);
  assert.equal(model(view, { recent: { nodes: new Set(['up']), edges: new Set() } }).nodes.get('up').state, 'recent');
  assert.equal(model(view, { linkFrom: view.nodes[0], hover: 'down' }).nodes.get('down').state, 'drop');
  const box = model(view, { ctxBox: { kind: 'file', id: 'a/x.c' } });
  assert.deepEqual([box.kind, box.dim, box.nodes.size], ['box', false, 0]);
  assert.equal(model(view, { ctxBox: { kind: 'file', id: 'a/x.c', of: 'up' } }).kind, 'none', '函数带出的框只是变量范围，不算选中');
  // 已经不在画布上的选中项不应让整张图退淡
  assert.equal(model(view, { selected: 'gone' }).dim, false);
});

test('随机图上按索引推导的关系与扫描全表一致', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const r = random(seed), view = randomView(r, 10 + r.int(60)), scene = sceneOf(view);
    for (const n of view.nodes) {
      const fast = classifySelectionRelations(view, n.id, scene), slow = classifySelectionRelations(view, n.id);
      const plain = (x) => [[...x.edgeRoles].map(([e, role]) => [e.line, role]), [...x.nodeRoles].sort(), [...x.activeBoxes].sort()];
      assert.deepEqual(plain(fast), plain(slow));
    }
  }
});

test('样式表：每种状态的外框与标记组合互不相同，选中框最粗且独有白缝和名牌', () => {
  const looks = Object.entries(NODE_STATES).map(([name, s]) => [name, JSON.stringify([s.mark || '', s.text || '', s.ring, s.halo, s.gap || 0])]);
  // 去掉颜色后仍然两两可分：灰度截图和色弱用户也能区分
  assert.equal(new Set(looks.map(([, look]) => look)).size, looks.length, JSON.stringify(looks));
  const { selected, ...others } = NODE_STATES;
  assert.ok(Object.values(others).every((s) => s.ring < selected.ring && !s.gap && !s.plate));
  assert.ok(Object.entries(EDGE_STATES).every(([name, s]) => name === 'selected' || (s.width < EDGE_STATES.selected.width && !s.casing)));
});

test('点选转移：每次先清空旧状态，再点已选中的对象保持不变', () => {
  const view = demo(), s = { ...base(), view, moveTarget: { kind: 'node' }, trunkHits: view.edges, prevTrunkHits: view.edges, trunkFocusNode: 'up', directPairEdge: true, hoverRelation: {}, selectedLabel: 'x#y' };
  const rest = (keep) => ['selected', 'selectedEdge', 'selectedLabel', 'multiSelection', 'moveTarget', 'hoverRelation', 'trunkHits', 'prevTrunkHits', 'trunkFocusNode', 'ctxBox']
    .filter((key) => !keep.includes(key)).every((key) => s[key] == null) && !s.directPairEdge;
  applySelection(s, { node: 'sel', group: 'a/b/y.c' });
  assert.equal(s.selected, 'sel');
  assert.deepEqual(s.ctxBox, { kind: 'file', id: 'a/b/y.c', of: 'sel' });
  assert.ok(rest(['selected', 'ctxBox']));
  const again = structuredClone({ ...s, view: null });
  applySelection(s, { node: 'sel', group: 'a/b/y.c' });
  assert.deepEqual({ ...s, view: null }, again);
  applySelection(s, { edge: view.edges[0], labelId: 'a0' });
  assert.equal(s.selectedLabel, 'up->sel:1#a0');
  assert.ok(rest(['selectedEdge', 'selectedLabel']));
  applySelection(s, { edge: view.edges[1], trunkHits: view.edges.slice(1, 3), trunkGroup: view.edges.slice(1, 3) });
  assert.ok(s.multiSelection.trunk && s.multiSelection.view === view);
  applySelection(s, { nodes: new Set(['up']) });
  assert.ok(rest(['multiSelection']));
  applySelection(s, { nodes: new Set() });
  assert.ok(rest([]), '多选减到空等于清空');
  applySelection(s, { box: { kind: 'dir', id: 'a' } });
  assert.ok(rest(['ctxBox']));
  applySelection(s, null);
  assert.ok(rest([]));
});

test('Esc 每次只退一层；共线干线与端点按固定次序循环', () => {
  const s = { ...base(), dragNode: {}, moveTarget: {}, aiOverlay: {}, pairFlow: {}, selected: 'a' };
  const order = [];
  for (let layer; (layer = escapeLayer(s)); order.push(layer)) {
    Object.assign(s, { gesture: { dragNode: null }, move: { moveTarget: null }, guide: { aiOverlay: null }, pair: { pairFlow: null }, selection: { selected: null } }[layer]);
  }
  assert.deepEqual(order, ['gesture', 'move', 'guide', 'pair', 'selection']);
  const hits = ['e1', 'e2', 'e3'];
  let state = { continuing: false }, seen = [];
  for (let i = 0; i < 6; i++) {
    const next = nextTrunkPick(hits, state);
    seen.push(next.group ? 'all' : next.edge);
    state = { continuing: true, selectedEdge: next.edge, group: next.group };
  }
  assert.deepEqual(seen, ['all', 'e1', 'e2', 'e3', 'all', 'e1']);
  const [a, b, c] = [{ from: 'n', to: 'x' }, { from: 'n', to: 'y' }, { from: 'z', to: 'y' }];
  state = {}; seen = [];
  for (let next; (next = nextEndpointPick([a, b, c], 'n', state)); state = { selectedEdge: next.edge, group: next.group, focusNode: 'n' }) seen.push(next.group ? next.group.length : next.edge.to);
  assert.deepEqual(seen, [2, 'x', 'y'], '轮完一圈后交给普通点击去选中函数');
  assert.equal(nextEndpointPick([a, b, c], 'other', {}), null);
});

test('伸出屏幕的关系在穿出位置给出提示：贴边、不重叠、不遗漏', () => {
  const view = { w: 800, h: 500 };
  assert.equal(exitPoint([[10, 10], [200, 10]], { x: 0, y: 0, k: 1 }, view), null);
  assert.deepEqual(exitPoint([[400, 200], [400, 300], [1200, 300]], { x: 0, y: 0, k: 1 }, view), { x: 800, y: 300, side: 'right' });
  for (let seed = 1; seed <= 40; seed++) {
    const r = random(seed), camera = { x: 400, y: 250, k: 0.3 + r.next() * 1.4 };
    const links = Array.from({ length: 1 + r.int(60) }, (_, i) => {
      const x = r.int(6000) - 3000, y = r.int(4000) - 2000, mid = r.int(600) - 300;
      return { id: 'p' + i, name: 'peer' + i, role: r.pick(['in', 'out']), points: [[0, 0], [mid, 0], [mid, y], [x, y]], x, y };
    });
    const inside = ({ x, y }) => { const px = x * camera.k + camera.x, py = y * camera.k + camera.y; return px >= 0 && px <= view.w && py >= 0 && py <= view.h; };
    const byId = new Map(links.map((l) => [l.id, l]));
    const hints = placeHints(offscreenHints(links, camera, view, (id) => inside(byId.get(id))), (h) => 40 + h.names[0].length * 5, view);
    const named = hints.flatMap((h) => h.ids).sort();
    assert.deepEqual(named, links.filter((l) => !inside(l)).map((l) => l.id).sort());
    for (const h of hints) assert.ok(h.x >= 0 && h.y >= 0 && h.x + h.w <= view.w && h.y + h.h <= view.h, JSON.stringify(h));
    for (const side of ['left', 'right']) {
      const column = hints.filter((h) => h.side === side).sort((a, b) => a.y - b.y);
      column.forEach((h, i) => assert.ok(!i || h.y >= column[i - 1].y + column[i - 1].h, '同一侧重叠'));
    }
  }
});

test('名牌总在看得见的范围里，有空位时不压任何障碍', () => {
  const meets = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (let seed = 1; seed <= 200; seed++) {
    const r = random(seed), area = { left: 0, top: 0, right: 800, bottom: 500 }, frame = { x: r.int(680), y: r.int(450), w: 120, h: 44 };
    const size = { w: 60 + r.int(160), h: 16 }, near = Array.from({ length: r.int(4) }, () => ({ x: frame.x - 80 + r.int(260), y: frame.y - 40 + r.int(120), w: 40, h: 14, cost: 5 }));
    const at = placePlate(frame, size, area, near, { gap: 1, straddle: r.next() < 0.5 });
    assert.ok(at.x >= 0 && at.y >= 0 && at.x + at.w <= 800 && at.y + at.h <= 500);
    assert.ok(!near.some((b) => meets(at, b)), `种子 ${seed}`);
  }
});

test('共用干线的角色、车型标签的位置和拉伸接头', () => {
  const line = (...points) => ({ points });
  assert.deepEqual(sharedRoles([[line([0, 0], [0, 90]), 'in'], [line([0, 40], [0, 200]), 'out']]), ['in', 'out']);
  assert.deepEqual(sharedRoles([[line([0, 0], [0, 40]), 'in'], [line([0, 40], [0, 200]), 'out'], [line([5, 0], [5, 90]), 'both']]), [], '只是首尾相接或平行的不算');
  assert.deepEqual(sharedRoles([[line([0, 0], [0, 90]), 'in'], [line([0, 0], [0, 90]), 'in']]), [], '同一种颜色叠在一起没有关系');
  const node = { x: 0, y: 0, w: 140, h: 44 }, tag = nodeTagBox(node, 30, 16);
  assert.ok(tag.y >= node.h - 2 && tag.x + tag.w <= node.w, '车型标签挂在框外，不压第二行名称');
  for (const src of [[[0, 0], [100, 0]], [[0, 0], [0, 80]], [[0, 0], [50, 0], [50, 80]], [[0, 0], [30, 0], [30, 60], [90, 60]]]) for (const from of [true, false]) {
    const out = stretchPath(src, from, 13, 7), [kept, moved] = from ? [src.at(-1), src[0]] : [src[0], src.at(-1)];
    assert.deepEqual(from ? out.at(-1) : out[0], kept);
    assert.deepEqual(from ? out[0] : out.at(-1), [moved[0] + 13, moved[1] + 7]);
    out.slice(1).forEach((p, i) => assert.ok(p[0] === out[i][0] || p[1] === out[i][1], JSON.stringify([src, out])));
  }
});

test('不同关系的屏外小签分别计数，只有同一个函数既调用又被调用才写成互相', () => {
  const to = (id, role, y) => ({ id, role, name: id, points: [[400, 250], [400, y], [2000, y]] }), camera = { x: 0, y: 0, k: 1 }, view = { w: 800, h: 500 };
  const only = (links) => offscreenHints(links, camera, view, () => false).map((h) => [h.role, h.counts]);
  assert.deepEqual(only([to('a', 'in', 300), to('b', 'in', 301), to('c', 'out', 302)]), [['mixed', { in: 2, out: 1 }]]);
  assert.deepEqual(only([to('a', 'in', 300), to('a', 'out', 301)]), [['both', { both: 1 }]]);
  assert.deepEqual(only([to('a', 'out', 300), to('b', 'out', 301)]), [['out', { out: 2 }]]);
});
