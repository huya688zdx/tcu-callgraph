import test from 'node:test';
import assert from 'node:assert/strict';
import { ObstacleIndex, BoxIndex, RouteIndex, SPACING, crossingVertices } from '../src/core/route-index.js';
import { routeEdges, collectSegments, incompatibleOverlap, routeOverlapConflicts, pathBlockedByNodes, pathCrossesBody,
  portAt, shortPortDeficit, edgeStyleKey } from '../src/core/routing.js';
import { routeLengthAndCrossings } from '../src/core/layout-metrics.js';

/** 固定种子的随机数，失败时可按种子重现。 */
function random(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  next.pick = (list) => list[Math.floor(next() * list.length)];
  return next;
}

/** 有相接、重叠和小数坐标的随机节点 */
const randomNodes = (r, count) => Array.from({ length: count }, (_, i) => ({ id: 'n' + i,
  x: r.int(0, 60) * r.pick([10, 12.5, 13.3]), y: r.int(0, 40) * r.pick([10, 11, 7.7]), w: r.pick([40, 120, 135.2]), h: r.pick([20, 44, 58]) }));

/** 坐标多取自节点边缘附近，专挑贴边和差半像素的情形 */
function randomLine(r, nodes) {
  const n = r.pick(nodes), axis = r.int(0, 1), edges = axis ? [n.x, n.x + n.w] : [n.y, n.y + n.h];
  const at = r.pick(edges) + r.pick([-6, -5, -4.9, -0.5, 0, 0.5, 4.9, 5, 6, 30]);
  const from = r.int(-20, 700) + r.pick([0, 0.4, 0.5]), to = from + r.pick([0, 0.3, 20, 200, 700]);
  return axis ? [[at, from], [at, to]] : [[from, at], [to, at]];
}

test('节点障碍索引与逐个节点比较的结论一致', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const r = random(seed), nodes = randomNodes(r, r.int(1, 40)), index = new ObstacleIndex(nodes);
    for (let i = 0; i < 80; i++) {
      const path = randomLine(r, nodes), a = r.pick(nodes).id, b = r.pick(nodes).id;
      assert.equal(index.pathBlocked(path, index.number(a), index.number(b)), pathBlockedByNodes(path, nodes, new Set([a, b])),
        `seed=${seed} ${JSON.stringify(path)}`);
      assert.equal(index.crossesBody(path), nodes.some((n) => pathCrossesBody(path, n)), `seed=${seed} ${JSON.stringify(path)}`);
    }
  }
});

test('文件框障碍按路径归属放行两端的各级父目录，其余框一律拦下', () => {
  const at = (id, x, y, w, h, more) => ({ id, x, y, w, h, ...more });
  const boxes = [at('', 0, 0, 900, 900, { root: true }), at('app', 0, 0, 400, 400), at('app/a.c', 10, 40, 100, 100), at('app/b.c', 10, 200, 100, 100),
    at('lib', 500, 0, 300, 400), at('lib/x.c', 510, 40, 100, 100), at('app2', 0, 500, 400, 100)];
  const index = new BoxIndex(boxes), line = (y) => [[60, y], [700, y]];
  assert.equal(index.crossed(line(60), 'app/a.c', 'lib/x.c'), false, '两端文件及其目录可以通行');
  assert.equal(index.crossed(line(220), 'app/a.c', 'lib/x.c'), true, '同目录的其他文件是障碍');
  assert.equal(index.crossed(line(550), 'app/a.c', 'lib/x.c'), true, 'app 不是 app2 的父目录');
  assert.deepEqual(index.outerBoxes('app/a.c', 'app/b.c').map((b) => b.id), ['lib', 'app2'], '外层目录已覆盖其中的文件');
  assert.equal(index.crossed(line(60), undefined, undefined), true, '没有分组的线不拥有任何框');
});

/** 不经索引，逐段比较的参考实现 */
const nearby = (segments, axis, at, lo, hi) => (axis ? segments.v : segments.h).some((s) =>
  Math.abs((axis ? s.x : s.y) - at) < SPACING * 0.8 && lo < (axis ? s.y2 : s.x2) + 4 && hi > (axis ? s.y1 : s.x1) - 4);

const KINDS = [{ kind: 'direct' }, { kind: 'var' }, { kind: 'direct', change: 'added' }];

/** 随机正交折线，常与别的线共线、折返或首尾重合；偶尔带亚像素偏差 */
function randomPath(r) {
  const points = [[r.int(0, 40) * 10, r.int(0, 40) * 10]];
  for (let i = r.int(1, 5), axis = r.int(0, 1); i > 0; i--, axis = 1 - axis) {
    const next = points.at(-1).slice();
    next[axis] += r.int(-20, 20) * 10 + r.pick([0, 0, 0.3, 0.6]);
    points.push(next);
  }
  return points;
}

test('折线索引的平行通道、异样式共线与换线后的结果同逐条比较一致', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const r = random(seed), index = new RouteIndex({ minX: 0, maxX: 300, minY: 0, maxY: 300 });
    const edges = Array.from({ length: r.int(2, 25) }, (_, i) => ({ ...r.pick(KINDS), from: 'n' + r.int(0, 5), to: 'n' + r.int(0, 5), line: i, points: randomPath(r) }));
    edges.forEach((e) => index.add(e));
    for (let step = 0; step < 12; step++) {
      const i = r.int(0, edges.length - 1);
      edges[i].points = randomPath(r);
      index.replace(i, edges[i].points);
      const others = edges.filter((_, k) => k !== i), segments = collectSegments(others);
      const axis = r.int(0, 1), at = r.int(0, 40) * 10 + r.pick([0, 10.3, 10.4]), lo = r.int(0, 300), hi = lo + r.int(0, 200);
      assert.equal(index.near(axis, at, lo, hi, i), nearby(segments, axis, at, lo, hi), `seed=${seed}`);
      const probe = { ...edges[i], points: randomPath(r) }, found = index.foreign(probe.points, index.styleOf(probe), i);
      edges.forEach((e, k) => { if (k !== i && incompatibleOverlap(probe, e, 0) > 0) assert.ok(found.includes(k), `seed=${seed}`); });
    }
    let total = 0;
    for (let i = 0; i < edges.length; i++) for (let k = i + 1; k < edges.length; k++) total += incompatibleOverlap(edges[i], edges[k]);
    assert.ok(Math.abs(routeOverlapConflicts(edges).length - total) < 1e-6, `seed=${seed}`);
  }
});

test('换一条线的增量计分等于整组重新统计之差', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const r = random(seed), index = new RouteIndex({ minX: 0, maxX: 400, minY: 0, maxY: 400 }, { scored: true });
    const edges = Array.from({ length: r.int(2, 25) }, (_, i) => ({ ...r.pick(KINDS), from: 'n' + r.int(0, 9), to: 'n' + r.int(0, 9), line: i, points: randomPath(r) }));
    // 重复调用和反向调用会整条重叠
    if (r() < 0.5) edges.push({ ...edges[0], line: 99 }, { ...edges[0], from: edges[0].to, to: edges[0].from, points: edges[0].points.toReversed() });
    edges.forEach((e) => index.add(e));
    for (let step = 0; step < 10; step++) {
      const i = r.int(0, edges.length - 1), others = edges.filter((_, k) => k !== i), base = routeLengthAndCrossings(others);
      const points = r() < 0.3 ? r.pick(edges).points.map((p) => [...p]) : randomPath(r), track = crossingVertices(points);
      const full = routeLengthAndCrossings([...others, { ...edges[i], points }]), style = index.styleOf(edges[i]);
      assert.equal(index.newJunctions(track, i), full.crossings - base.crossings, `交点 seed=${seed}`);
      const spread = index.spread(track, style, i, RouteIndex.JUNCTION);
      assert.ok(Math.abs(spread - (full.length - base.length)) < 1e-6, `占线 seed=${seed} ${spread} / ${full.length - base.length}`);
      const twin = others.some((e) => edgeStyleKey(e) === edgeStyleKey(edges[i]) && e.points.map((p) => p.map(Math.round)).join() === points.map((p) => p.map(Math.round)).join());
      assert.equal(index.repeats(points, style, i), twin, `重复 seed=${seed}`);
      assert.equal(full.bends - base.bends, twin ? 0 : points.length - 2);
      index.replace(i, points);
      edges[i].points = points;
    }
  }
});

test('简单通道全部不通时，网格寻路给出避开全部节点的最短路线', () => {
  for (let seed = 1; seed <= 12; seed++) {
    const r = random(seed), a = { id: 'a', x: 300, y: 300, w: 60, h: 40 }, b = { id: 'b', x: 900, y: r.int(0, 60) * 10, w: 60, h: 40 };
    // 源节点被围在只有左侧开口的框里，却要从右侧出线：至少五个弯，单通道和外绕都走不通
    const nodes = [a, b, { id: 'top', x: 250, y: 230, w: 160, h: 20 }, { id: 'right', x: 400, y: 250, w: 20, h: 140 }, { id: 'bottom', x: 250, y: 390, w: 160, h: 20 }];
    for (let i = 0; i < 25; i++) {
      const n = { id: 'x' + i, x: r.int(0, 110) * 10.3, y: r.int(-10, 70) * 9.7, w: r.pick([40, 90.4]), h: r.pick([20, 44]) };
      if (nodes.slice(0, 5).every((m) => n.x > m.x + m.w + 40 || n.x + n.w < m.x - 40 || n.y > m.y + m.h + 40 || n.y + n.h < m.y - 40)) nodes.push(n);
    }
    const e = { from: 'a', to: 'b', kind: 'direct', fromSide: 'right', toSide: 'left' };
    routeEdges(nodes, [e]);
    assert.equal(e.blocked, false, `seed=${seed}`);
    assert.ok(!pathBlockedByNodes(e.points, nodes, new Set(['a', 'b'])), `seed=${seed}`);
    assert.deepEqual([e.points[0], e.points.at(-1)], [portAt(a, 'right'), portAt(b, 'left')]);
    const cost = pathCost(e.points);
    assert.ok(e.points.length >= 6 && Math.abs(cost - shortest(nodes, a, b)) < 1e-6, `seed=${seed} ${cost} / ${shortest(nodes, a, b)}`);
  }
});

// 寻路目标：线长 + 每弯 15 + 引出线每短 1px 罚 2
const pathCost = (points) => points.slice(1).reduce((sum, p, i) => sum + Math.abs(p[0] - points[i][0]) + Math.abs(p[1] - points[i][1]),
  15 * (points.length - 2) + 2 * shortPortDeficit(points));

/** 朴素 Dijkstra：同一网格、同一代价，作为最短性的参照 */
function shortest(nodes, a, b) {
  const tips = (x, y, dir) => [15, 6].map((lead) => ({ x: x + dir * lead, y, cost: lead + 2 * (15 - lead) }));
  const starts = tips(a.x + a.w, a.y + a.h / 2, 1), goals = tips(b.x, b.y + b.h / 2, -1);
  const ticks = (k, at, size) => [...new Set([...starts, ...goals].map((t) => t[k]).concat(nodes.flatMap((n) => [n[at] - 6, n[at] + n[size] + 6])))].sort((p, q) => p - q);
  const xs = ticks('x', 'x', 'w'), ys = ticks('y', 'y', 'h'), done = new Set();
  const queue = []; // 按代价降序，末尾最小
  const enqueue = (item) => {
    let lo = 0, hi = queue.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (queue[m][0] > item[0]) lo = m + 1; else hi = m; }
    queue.splice(lo, 0, item);
  };
  for (const t of starts) enqueue([t.cost, xs.indexOf(t.x), ys.indexOf(t.y), 0]);
  while (queue.length) {
    const [d, i, j, axis] = queue.pop(), key = [i, j, axis].join();
    if (axis === 'end') return d;
    if (done.has(key)) continue;
    done.add(key);
    for (const g of goals) if (xs[i] === g.x && ys[j] === g.y && axis === 0) enqueue([d + g.cost, 0, 0, 'end']);
    enqueue([d + 15, i, j, 1 - axis]);
    for (const step of [-1, 1]) {
      const ni = axis ? i : i + step, nj = axis ? j + step : j;
      if (ni < 0 || nj < 0 || ni >= xs.length || nj >= ys.length || pathBlockedByNodes([[xs[i], ys[j]], [xs[ni], ys[nj]]], nodes)) continue;
      enqueue([d + Math.abs(xs[ni] - xs[i]) + Math.abs(ys[nj] - ys[j]), ni, nj, axis]);
    }
  }
  return Infinity;
}
