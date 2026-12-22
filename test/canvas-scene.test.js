/** 画布的无 DOM 部分：场景索引、位图覆盖、名称缩写、状态推导和点选转移。随机用例的种子固定，失败可复现。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sceneOf, segmentDistance } from '../web/lib/scene-index.js';
import { coverPlan } from '../web/lib/layer-cache.js';
import { createNamer } from '../web/lib/short-name.js';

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
  for (const field of ['name', 'displayName', 'change', 'color', 'note', 'typeText', 'impactRole', 'crossPeriod', 'variant', 'taskEntry', 'external', 'manual', 'file', 'line']) {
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
  assert.equal(new Set(tasks).size, 5, tasks.join(' '));
  assert.ok(tasks[4].endsWith('100ms') || tasks[4].endsWith('00ms'), tasks[4]);
  // 差别只在中间时也要露出来
  const middle = plan(['Shift_Update_TargetGear_Fast', 'Shift_Filter_TargetGear_Fast', 'Shift_Limit_TargetGear_Fast'], 4.6);
  assert.equal(new Set(middle).size, 3, middle.join(' '));
});

test('随机函数名：写法不超宽，名称不同则写法不同，名称相同则写法相同', () => {
  const VERB = ['Update', 'Calc', 'Get', 'Set', 'Check', 'Init', 'Filter', 'Limit'], NOUN = ['TargetGear', 'LinePress', 'ClutchTq', 'SlipSpeed', 'OilTemp'];
  let shortened = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const r = random(seed), n = namer(), lines = 1 + r.int(2), width = 4.6 + r.next() * 8;
    const names = Array.from({ length: 10 + r.int(150) }, () => `${r.pick(['Shift', 'Clutch', 'Lib_Fixmath', 'Nvm'])}_${r.pick(VERB)}${r.pick(NOUN)}${r.pick(['', '_1ms', '_10ms', String(r.int(40))])}`);
    const out = n.plan(names.map((name) => ({ name, suffix: '()', width, lines })));
    const labels = new Map();
    out.forEach((l, i) => {
      for (const line of l) assert.ok(n.textWidth(line) <= width + 1e-9, `${names[i]} → ${line}`);
      const label = l.join('\n');
      if (label.includes('…')) shortened++;
      if (!labels.has(label)) labels.set(label, new Set());
      labels.get(label).add(names[i]);
    });
    for (const [label, set] of labels) assert.equal(set.size, 1, `种子 ${seed} 宽 ${width.toFixed(1)}：${[...set]} 都写成 ${label}`);
    assert.equal(new Set(names).size, labels.size);
  }
  assert.ok(shortened > 500, '用例应当真的触发缩写');
});
