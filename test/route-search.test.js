import test from 'node:test';
import assert from 'node:assert/strict';
import { cheapestRoute } from '../src/core/route-search.js';
import { ObstacleIndex, STUB, CLEAR } from '../src/core/route-index.js';
import { pathBlockedByNodes, pathCrossesBody, portAt } from '../src/core/routing.js';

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

const SIZE = { x: 340, y: 220 }, SIDES = { left: [0, -1], right: [0, 1], top: [1, -1], bottom: [1, 1] };

/** 互不相叠的节点，坐标取整数，彼此常常只隔一条窄缝 */
function scatter(r, count) {
  const nodes = [];
  for (let i = 0; i < 200 && nodes.length < count; i++) {
    const n = { id: 'n' + nodes.length, x: r.int(20, SIZE.x - 90), y: r.int(20, SIZE.y - 60), w: r.pick([30, 44, 60]), h: r.pick([20, 28, 36]) };
    if (nodes.every((m) => n.x > m.x + m.w + 3 || m.x > n.x + n.w + 3 || n.y > m.y + m.h + 3 || m.y > n.y + n.h + 3)) nodes.push(n);
  }
  return nodes;
}

const overlaps = (m, n) => m.x < n.x + n.w && n.x < m.x + m.w && m.y < n.y + n.h && n.y < m.y + m.h;

/** 围在 n 外面的四堵墙，上墙缩短 gap 留出缺口 */
function fence(n, gap) {
  const L = n.x - 30, R = n.x + n.w + 30, T = n.y - 30, B = n.y + n.h + 30, wall = (id, x, y, w, h) => ({ id, x, y, w, h });
  return [wall('top', L, T, R - L - gap, 4), wall('bottom', L, B - 4, R - L, 4), wall('left', L, T, 4, B - T), wall('right', R - 4, T, 4, B - T)];
}

/** 从节点一侧伸出 lead 的引出线 */
function terminal(n, side, lead) {
  const [axis, sign] = SIDES[side], port = portAt(n, side), tip = [...port];
  tip[axis] += sign * lead;
  return { port, x: tip[0], y: tip[1], axis, cost: lead };
}

/**
 * 参照：不建坐标线，在每个整数像素上走，逐像素查障碍；代价为整数，按桶出队。
 * room 是线离节点至少多远。返回最低价，走不到为 Infinity。
 */
function pixelByPixel(nodes, starts, goals, turn, room) {
  const W = SIZE.x + 41, H = SIZE.y + 41, free = new Uint8Array(W * H).fill(1), at = (x, y) => (y + 20) * W + x + 20;
  for (const n of nodes) for (let y = n.y - room + 1; y < n.y + n.h + room; y++) for (let x = n.x - room + 1; x < n.x + n.w + room; x++) free[at(x, y)] = 0;
  const costs = new Float64Array(2 * W * H).fill(Infinity), buckets = [];
  const relax = (state, cost) => {
    if (cost >= costs[state]) return;
    costs[state] = cost;
    (buckets[cost] ||= []).push(state);
  };
  // 引出线只能一路走到头：不能从末端折回来冒充短引线
  const leads = new Set();
  for (const { port, x, y, axis } of [...starts, ...goals]) for (let v = Math.min(port[axis], axis ? y : x); v < Math.max(port[axis], axis ? y : x); v++) {
    if (Number.isInteger(v)) leads.add(2 * (axis ? at(x, v) : at(v, y)) + axis);
  }
  for (const s of starts) relax(2 * at(s.x, s.y) + s.axis, s.cost);
  for (let cost = 0; cost < buckets.length; cost++) for (const state of buckets[cost] || []) {
    if (costs[state] < cost) continue;
    const cell = state >> 1, axis = state & 1, x = cell % W, y = (cell - x) / W;
    relax(state ^ 1, cost + turn);
    for (const step of [-1, 1]) {
      const u = axis ? x : x + step, v = axis ? y + step : y;
      if (leads.has(2 * (step < 0 ? v * W + u : cell) + axis)) continue;
      if (u >= 0 && v >= 0 && u < W && v < H && free[v * W + u]) relax(2 * (v * W + u) + axis, cost + 1);
    }
  }
  return Math.min(...goals.map((g) => costs[2 * at(g.x, g.y) + g.axis] + g.cost));
}

const costOf = (points, turn) => points.slice(1).reduce((sum, p, i) => sum + Math.abs(p[0] - points[i][0]) + Math.abs(p[1] - points[i][1]), turn * (points.length - 2));

/** 去掉直线中间的点 */
const corners = (points) => points.filter((p, i) => !i || i === points.length - 1 ||
  !((points[i - 1][0] === p[0] && p[0] === points[i + 1][0]) || (points[i - 1][1] === p[1] && p[1] === points[i + 1][1])));

test('没有标价时，找到的路不比逐像素搜索贵，也不碰任何节点', () => {
  let blocked = 0, bent = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const r = random(seed), nodes = scatter(r, r.int(2, 18)), [a, b] = nodes, turn = r.pick([15, 40, 120]);
    // 偶尔把目标四面围住，只留一道窄缝或完全不留
    if (seed % 6 === 0) nodes.push(...fence(b, r.pick([0, 0, 14])).filter((w) => !nodes.some((n) => overlaps(n, w))));
    const world = new ObstacleIndex(nodes), lead = r.pick([STUB, CLEAR + 1]);
    // 引出线自己就撞上别的节点的面不能用
    const usable = (n) => (t) => !pathBlockedByNodes([t.port, [t.x, t.y]], nodes, new Set([n.id]));
    const ends = (n) => [terminal(n, r.pick(Object.keys(SIDES)), lead)].filter(usable(n));
    const starts = ends(a), goals = ends(b);
    if (!starts.length || !goals.length) continue;
    const route = cheapestRoute(world, starts, goals, [0, 1], { turn });
    // 坐标线离节点 6px，别的线可以近到 5px：真正的最优价在两种间距的参照之间
    const wide = pixelByPixel(nodes, starts, goals, turn, CLEAR + 1), tight = pixelByPixel(nodes, starts, goals, turn, CLEAR);
    if (!route) {
      assert.equal(wide, Infinity, `seed=${seed} 有路却没找到`);
      blocked++;
      continue;
    }
    const points = corners([route.start.port, ...route.points, route.goal.port]), cost = costOf(points, turn);
    assert.ok(Math.abs(cost - route.cost) < 1e-6, `seed=${seed} 报价 ${route.cost} 与折线不符 ${cost}`);
    assert.ok(cost <= wide + 1e-6 && cost >= tight - 1e-6, `seed=${seed} ${cost} 不在 ${tight} ~ ${wide} 之间`);
    assert.ok(!pathBlockedByNodes(points, nodes, new Set([a.id, b.id])), `seed=${seed} 撞到节点`);
    assert.ok(!nodes.some((n) => pathCrossesBody(points, n)), `seed=${seed} 穿过本体`);
    if (points.length > 4) bent++;
  }
  assert.ok(blocked >= 1 && bent >= 15, `要覆盖到不通和多弯的情形 ${blocked} ${bent}`);
});

test('限价以内没有更便宜的路就返回 null，限价之上照样找到同一条', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const r = random(seed), nodes = scatter(r, r.int(3, 12)), world = new ObstacleIndex(nodes);
    const ends = (n) => Object.keys(SIDES).map((side) => terminal(n, side, CLEAR + 1)).filter((t) => !pathBlockedByNodes([t.port, [t.x, t.y]], nodes, new Set([n.id])));
    const starts = ends(nodes[0]), goals = ends(nodes[1]), find = (limit) => cheapestRoute(world, starts, goals, [0, 1], { turn: 40, limit });
    const route = starts.length && goals.length ? find(Infinity) : null;
    if (!route) continue;
    assert.equal(find(route.cost), null, `seed=${seed}`);
    // 障碍是逐个补进来的，补齐之前的坐标线离节点 6px，报价可能比最后的路多出一两个像素
    assert.deepEqual(find(route.cost + 4)?.points, route.points, `seed=${seed}`);
  }
});
