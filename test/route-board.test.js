import test from 'node:test';
import assert from 'node:assert/strict';
import { RouteBoard, followMove, routeView, settleRoutes } from '../src/core/route-board.js';
import { routeLengthAndCrossings } from '../src/core/layout-metrics.js';
import { effort } from '../src/core/route-index.js';
import { pathCrossesBody, portAt, routeOverlapConflicts, shortPortDeficit } from '../src/core/routing.js';
import { validLayout } from '../src/core/layout-elk.js';
import { random, routeScene } from '../scripts/lib/route-scene.mjs';

const SIDES = { left: [0, -1], right: [0, 1], top: [1, -1], bottom: [1, 1] };

/** 与择优同口径的整图总分，逐项由 routeLengthAndCrossings 从头统计；标题和出入面另算 */
const total = (edges) => {
  const m = routeLengthAndCrossings(edges);
  return m.crossings * 40 + m.styleOverlapLength / 20 + m.shortPorts + m.bends * 10 + m.length / 50 + m.rawLength / 200;
};

/** 同一张画面沿对角线摆 times 份，互不相干 */
function copies(scene, times) {
  const all = { ...scene, nodes: [], groups: [], containers: [], edges: [] };
  for (let k = 0; k < times; k++) {
    const dx = k * (scene.width + 400), dy = k * (scene.height + 400), id = (v) => k ? k + '_' + v : v;
    const shift = (b) => ({ ...b, id: id(b.id), x: b.x + dx, y: b.y + dy, ...(b.group && { group: id(b.group), file: id(b.file) }) });
    for (const key of ['nodes', 'groups', 'containers']) all[key].push(...scene[key].map(shift));
    all.edges.push(...scene.edges.map((e) => ({ ...e, from: id(e.from), to: id(e.to), ...(e.points && { points: e.points.map(([x, y]) => [x + dx, y + dy]) }) })));
  }
  return { ...all, width: times * (scene.width + 400), height: times * (scene.height + 400) };
}

/** fn 用掉的工作量 */
function spent(fn) {
  const before = { ...effort };
  fn();
  return Object.fromEntries(Object.keys(effort).map((k) => [k, effort[k] - before[k]]));
}

/** 布好的合成画面 */
function drawn(count, seed) {
  const view = routeScene(count, seed);
  routeView(view);
  return view;
}

test('一条边的代价等于画上它之后整图总分的增量', () => {
  for (let seed = 1; seed <= 4; seed++) {
    const view = drawn(40, seed), board = new RouteBoard(view), r = random(seed);
    for (let i = 0; i < 25; i++) {
      const edge = r.pick(view.edges), { points } = edge, others = view.edges.filter((e) => e !== edge);
      board.routes.replace(board.numbers.get(edge), []);
      const { score } = board.added(edge, points), extra = board.offFace(edge) + board.titles.covered(points) * 100 / 26;
      board.routes.replace(board.numbers.get(edge), points);
      assert.ok(Math.abs(score - extra - (total(view.edges) - total(others))) < 1e-6, `seed=${seed} ${edge.from} → ${edge.to}`);
    }
  }
});

/** 所有不多于 bends 个弯的正交折线：端口、15px 引出线，中间各段取遍 xs、ys 里的坐标 */
function* everyPath(a, b, xs, ys, bends) {
  for (const [sa, [axis, sign]] of Object.entries(SIDES)) for (const [sb, [last, inward]] of Object.entries(SIDES)) {
    const p = portAt(a, sa), q = portAt(b, sb), out = [...p], into = [...q];
    out[axis] += sign * 15;
    into[last] += inward * 15;
    // left 是还能自由选坐标的中间段数；离开 out 的第一段仍沿出线方向
    const extend = function* (points, along, left) {
      const at = points.at(-1);
      if (along !== last) {
        const corner = [...at];
        corner[along] = into[along];
        yield [...points, corner, into, q];
      } else if (along === last && at[1 - along] === into[1 - along]) yield [...points, into, q];
      if (!left) return;
      for (const v of along ? ys : xs) {
        const next = [...at];
        next[along] = v;
        yield* extend([...points, next], 1 - along, left - 1);
      }
    };
    yield* extend([p, out], axis, bends - 1);
  }
}

/** 去掉重合点和直线中间的点；沿原路折返的返回 null */
function tidy(points) {
  const out = [];
  for (const p of points) {
    if (out.length && out.at(-1)[0] === p[0] && out.at(-1)[1] === p[1]) continue;
    const a = out.at(-2), b = out.at(-1), axis = a && (a[1] === b[1] && b[1] === p[1] ? 0 : a[0] === b[0] && b[0] === p[0] ? 1 : -1);
    if (a && axis >= 0) {
      if ((b[axis] - a[axis]) * (p[axis] - b[axis]) < 0) return null;
      out.pop();
    }
    out.push(p);
  }
  return out;
}

test('给一条边找到的走法不比穷举三个弯以内的全部走法差', () => {
  let compared = 0, bent = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const view = drawn(14, seed), board = new RouteBoard(view), r = random(seed);
    for (let i = 0; i < 3; i++) {
      const edge = r.pick(view.edges.filter((e) => e.points.length > 2)), number = board.numbers.get(edge), link = board.link(edge), { a, b, world } = link;
      board.routes.replace(number, []);
      // 坐标取自障碍外缘、两端引出线，以及同源、同目标的线
      const xs = new Set(), ys = new Set();
      for (const n of world.nodes) for (const [set, lo, size] of [[xs, n.x, n.w], [ys, n.y, n.h]]) set.add(lo - 6).add(lo + size + 6);
      for (const n of [a, b]) for (const [set, lo, size] of [[xs, n.x, n.w], [ys, n.y, n.h]]) set.add(lo - 15).add(lo + size / 2).add(lo + size + 15);
      for (const e of view.edges) if (e !== edge && (e.from === edge.from || e.to === edge.to)) for (const [x, y] of e.points) { xs.add(x); ys.add(y); }
      let least = Infinity;
      for (const path of everyPath(a, b, [...xs], [...ys], 3)) {
        const points = tidy(path);
        if (!points || world.pathBlocked(points, link.ka, link.kb) || pathCrossesBody(points, a) || pathCrossesBody(points, b)) continue;
        const { overlap, score } = board.added(edge, points);
        if (!overlap) least = Math.min(least, score);
      }
      board.move(edge, edge.points);
      const bundle = { edges: [edge], area: null };
      board.reroute(bundle, true);
      board.routes.replace(number, []);
      const { score } = board.added(edge, edge.points);
      board.routes.replace(number, edge.points);
      if (edge.points.length > 4) bent++;
      if (least < Infinity) compared++;
      // 引出线那 30px 找路时按没画过计价，允许差这么多
      assert.ok(score <= least + 30 * 0.8 / 40 + 1e-6, `seed=${seed} ${edge.from} → ${edge.to} ${score} / ${least}`);
    }
  }
  assert.ok(compared >= 25 && bent >= 1, `可比的情形太少 ${compared} ${bent}`);
});

test('整图布线合法、可重现，反复整理总分只降不升直到不变', () => {
  for (const [count, seed] of [[30, 1], [60, 2], [90, 3]]) {
    const view = drawn(count, seed), again = drawn(count, seed);
    assert.ok(validLayout(view), `seed=${seed}`);
    assert.deepEqual(again.edges, view.edges);
    const board = new RouteBoard(view), all = () => total(view.edges) + view.edges.reduce((sum, e) => sum + board.offFace(e) + board.titles.covered(e.points) * 20 / 26, 0);
    let before = all(), rounds = 0;
    for (; rounds < 40; rounds++) {
      const saved = structuredClone(view.edges.map((e) => e.points));
      settleRoutes(board, view.edges, { rounds: 1, thorough: true });
      const after = all();
      assert.ok(after <= before + 1e-6, `seed=${seed} 第 ${rounds} 轮 ${before} → ${after}`);
      before = after;
      if (JSON.stringify(saved) === JSON.stringify(view.edges.map((e) => e.points))) break;
    }
    assert.ok(rounds < 40, '应当停下来');
    assert.ok(validLayout(view), `整理后 seed=${seed}`);
  }
});

test('弯数相同时，不从标题文字上穿过', () => {
  // 目标在右下方：先横后竖要穿过文件标题，先竖后横不用
  const nodes = [{ id: 'a', group: 'a.c', x: 60, y: 40, w: 120, h: 44 }, { id: 'b', group: 'b.c', x: 420, y: 300, w: 120, h: 44 }];
  const groups = nodes.map((n) => ({ id: n.group, label: 'shift_control.c', x: n.x - 10, y: n.y - 32, w: 260, h: 86 }));
  const view = { nodes, groups, containers: [], edges: [{ from: 'a', to: 'b', kind: 'direct' }] };
  routeView(view);
  assert.deepEqual(view.edges[0].points, [[120, 84], [120, 322], [420, 322]]);
});

test('挪动一个节点只改与它相连的边，工作量与画面其余部分无关', () => {
  const scene = drawn(60, 5), work = [], paths = [];
  for (const times of [1, 6]) {
    const view = copies(scene, times), degree = (n) => view.edges.filter((e) => e.from === n.id || e.to === n.id).length;
    const hub = view.nodes.slice(0, scene.nodes.length).reduce((a, b) => degree(b) > degree(a) ? b : a);
    const related = new Set(view.edges.filter((e) => e.from === hub.id || e.to === hub.id)), start = view.edges.map((e) => e.points), saved = structuredClone(start);
    const board = new RouteBoard(view);
    let lost = 0;
    work.push(spent(() => {
      for (let i = 0; i < 20; i++) {
        hub.x += 4;
        hub.y += i % 3;
        for (const e of related) e.points = structuredClone(start[view.edges.indexOf(e)]);
        lost += followMove(board, [...related]).length;
        for (const e of related) {
          const end = e.from === hub.id ? e.points[0] : e.points.at(-1);
          assert.ok(Object.keys(SIDES).some((side) => portAt(hub, side).every((v, k) => Math.abs(v - end[k]) < 1e-6)), '端点要跟着节点');
          assert.ok(e.points.slice(1).every((p, k) => p[0] === e.points[k][0] || p[1] === e.points[k][1]) && !board.trespasses(e));
        }
      }
    }));
    assert.ok(lost > 20, `要有走廊留不住的情形 ${lost}`);
    view.edges.forEach((e, i) => { if (!related.has(e)) assert.deepEqual(e.points, saved[i]); });
    paths.push([...related].map((e) => e.points));
  }
  assert.deepEqual(paths[1], paths[0]);
  assert.deepEqual(work[1], work[0]);
});

test('画面里多出互不相干的内容时，布线和整理的工作量只按比例增长', () => {
  const scene = routeScene(60, 3), run = (times) => {
    const view = copies(scene, times);
    return spent(() => {
      routeView(view);
      settleRoutes(new RouteBoard(view), view.edges);
    });
  };
  const one = run(1), six = run(6);
  for (const key of Object.keys(one)) assert.ok(one[key] > 0 && six[key] <= 6.6 * one[key], `${key} ${one[key]} → ${six[key]}`);
});

test('不同调用方的线不走同一段，整张图读不出不存在的调用', () => {
  for (const seed of [1, 2, 3]) {
    const { edges } = drawn(60, seed), real = new Set(edges.map((e) => `${e.from}>${e.to}`));
    const { pairs } = routeOverlapConflicts(edges);
    for (const [i, j] of pairs) assert.ok(real.has(`${edges[i].from}>${edges[j].to}`) && real.has(`${edges[j].from}>${edges[i].to}`), `seed=${seed} ${edges[i].from} 与 ${edges[j].from}`);
  }
});

test('端口和进出面指定后，择优只换中间的走法；有别的路就不压标题', () => {
  const nodes = [{ id: 'a', x: 0, y: 200, w: 120, h: 44 }, { id: 'b', x: 0, y: 300, w: 120, h: 44 }, { id: 't', x: 500, y: 100, w: 120, h: 44 }];
  const pin = { to: 't', kind: 'direct', fromSide: 'right', toSide: 'left' };
  const edges = [{ from: 'a', ...pin, fromPort: 7, toPort: -7 }, { from: 'b', ...pin, toPort: 13 }, { from: 'b', to: 't', kind: 'direct', line: 2, fromPort: 9 }];
  // 标题横在 a、b 与 t 之间唯一的直路上，左右留了空
  const groups = [{ id: 'g', label: '很长的文件名.c', x: 250, y: 0, w: 140, h: 60 }], view = { nodes, edges, groups, containers: [], layoutDirection: 'RIGHT' };
  const ends = () => edges.map((e) => [e.points[0], e.points.at(-1)]);
  routeView(view);
  const at = [[[120, 229], [500, 115]], [[120, 322], [500, 135]]];
  assert.deepEqual(ends().slice(0, 2), at);
  settleRoutes(new RouteBoard(view), edges, { rounds: 3, thorough: true });
  assert.deepEqual(ends().slice(0, 2), at);
  assert.ok([[120, 322], [60, 300], [60, 344], [0, 322]].some((p) => p.join() === edges[2].points[0].join()), '没有钉面的线不理会端口偏移');
  assert.equal(routeOverlapConflicts(edges.slice(0, 2)).length, 0);
  nodes[2].y = 160;
  followMove(new RouteBoard(view), edges);
  assert.deepEqual(ends().slice(0, 2).map((p) => p[1]), [[500, 175], [500, 195]], '节点移动后仍接在自己的端口上');

  const high = { nodes: [{ id: 'p', x: 0, y: 0, w: 100, h: 40 }, { id: 'q', x: 0, y: 200, w: 100, h: 40, group: 'f' }],
    groups: [{ id: 'f', label: 'control_main.c', x: -10, y: 150, w: 300, h: 110 }], containers: [], layoutDirection: 'DOWN', edges: [{ from: 'p', to: 'q', kind: 'direct' }] };
  routeView(high);
  const [x1, x2, y1, y2] = [-10, 100, 150, 176];
  for (let i = 1; i < high.edges[0].points.length; i++) {
    const [p, q] = [high.edges[0].points[i - 1], high.edges[0].points[i]];
    assert.ok(Math.max(p[0], q[0]) <= x1 || Math.min(p[0], q[0]) >= x2 || Math.max(p[1], q[1]) <= y1 || Math.min(p[1], q[1]) >= y2, `压住了标题：${JSON.stringify(high.edges[0].points)}`);
  }
});
