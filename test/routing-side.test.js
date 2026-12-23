import test from 'node:test';
import assert from 'node:assert/strict';
import { routeEdges, routeOverlapConflicts, pathCrossesBody, portAt, shortPortDeficit } from '../src/core/routing.js';
import { improveEdgeRoutes } from '../src/core/route-board.js';

test('截图中的高低错位矩形从相向侧面连接，局部优化也会消除 3px 顶部折钩', () => {
  const nodes = [{ id: 'left', x: 52, y: 120, w: 260, h: 122 }, { id: 'right', x: 452, y: 56, w: 360, h: 122 }];
  for (const reverse of [false, true]) {
    const hook = [[182, 120], [182, 117], [452, 117]];
    const e = { from: reverse ? 'right' : 'left', to: reverse ? 'left' : 'right', kind: 'direct',
      points: reverse ? hook.reverse() : hook };
    const ends = reverse ? [[452, 117], [312, 181]] : [[312, 181], [452, 117]];
    const view = { nodes, edges: [e], layoutDirection: 'DOWN' };
    const assertFacing = () => {
      assert.deepEqual([e.points[0], e.points.at(-1)], ends);
      assert.equal(e.points.length, 4);
      assert.equal(shortPortDeficit(e.points), 0);
      assert.ok(nodes.every(n => !pathCrossesBody(e.points, n)));
    };
    improveEdgeRoutes(view, [e]);
    assertFacing();
    routeEdges(nodes, [e], { layoutDirection: 'DOWN' });
    improveEdgeRoutes(view, view.edges);
    assertFacing();
  }
});

test('钉住混合出入面时两端都有完整引线，相反方向亦然', () => {
  const nodes = [{ id: 'a', x: 52, y: 120, w: 260, h: 122 }, { id: 'b', x: 452, y: 56, w: 360, h: 122 }];
  for (const e of [{ from: 'a', to: 'b', fromSide: 'top', toSide: 'left' },
    { from: 'b', to: 'a', fromSide: 'left', toSide: 'top' }]) {
    routeEdges(nodes, [e]);
    const points = e.from === 'a' ? e.points : e.points.toReversed();
    assert.deepEqual([points[0], points.at(-1)], [[182, 120], [452, 117]]);
    assert.ok(points[1][1] <= 105 && points.at(-2)[0] <= 437);
    assert.ok(nodes.every(n => !pathCrossesBody(points, n)));
  }
});

test('仅低 2px 的远侧目标使用左右面；上侧多数扇出保留同高分支的侧出口', () => {
  const a = { id: 'a', x: 0, y: 120, w: 100, h: 44 };
  const b = { id: 'b', x: 480, y: 166, w: 100, h: 44 };
  const lateral = { from: 'a', to: 'b', kind: 'direct' };
  routeEdges([a, b], [lateral], { layoutDirection: 'DOWN' });
  assert.deepEqual([lateral.points[0], lateral.points.at(-1)], [[100, 142], [480, 188]]);

  b.y = 95;
  const upper = [-140, 0, 140].map((x, i) => ({ id: 'up' + i, x, y: -210, w: 100, h: 44 }));
  routeEdges([a, b, ...upper], [...upper.map(n => ({ from: 'a', to: n.id, kind: 'direct' })), lateral]);
  assert.deepEqual([lateral.points[0], lateral.points.at(-1)], [[100, 142], [480, 117]]);
});

// 出线面统一：源 4 条出边，3 条几何朝右、1 条几何朝下（目标在其右下方），
// 统一后应全部并到右面同一个出口；折线不得穿过任何节点。
test('少数出线面并入多数面，共用同一出口', () => {
  const nodes = [
    { id: 'src', x: 100, y: 200, w: 120, h: 44 },
    { id: 't1', x: 420, y: 80, w: 140, h: 44 },
    { id: 't2', x: 420, y: 200, w: 140, h: 44 },
    { id: 't3', x: 420, y: 320, w: 140, h: 44 },
    { id: 't4', x: 230, y: 430, w: 140, h: 44 },
  ];
  const edges = ['t1', 't2', 't3', 't4'].map((to) => ({ from: 'src', to, kind: 'direct' }));

  routeEdges(nodes, edges);

  const starts = edges.map((e) => e.points[0]);
  for (let i = 1; i < starts.length; i++) {
    assert.deepEqual(starts[i], starts[0], `第 ${i} 条边应与第 0 条共用出口`);
  }
  assert.equal(starts[0][0], nodes[0].x + nodes[0].w, '出口应在源右面边界上');

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  for (const e of edges) {
    for (const n of nodes) {
      if (n.id === e.from || n.id === e.to) continue;
      for (const [x, y] of e.points) {
        assert.ok(
          x <= n.x + 0.5 || x >= n.x + n.w - 0.5 || y <= n.y + 0.5 || y >= n.y + n.h - 0.5,
          `边 ${e.from}->${e.to} 的点 (${x},${y}) 穿过节点 ${n.id}`
        );
      }
    }
  }
});

// 正左和正下方能直连的线保持直线，其余两条各走各的，都接在边中点上。
test('可直接接通的直线不为并面而绕弯', () => {
  const nodes = [
    { id: 'hub', x: 500, y: 200, w: 140, h: 44 },
    { id: 's1', x: 100, y: 80, w: 140, h: 44 },
    { id: 's2', x: 100, y: 200, w: 140, h: 44 },
    { id: 's3', x: 100, y: 320, w: 140, h: 44 },
    { id: 's4', x: 500, y: 420, w: 140, h: 44 },
  ];
  const edges = ['s1', 's2', 's3', 's4'].map((from) => ({ from, to: 'hub', kind: 'direct' }));

  routeEdges(nodes, edges);

  const ends = edges.map((e) => e.points[e.points.length - 1]);
  const middles = ['left', 'right', 'top', 'bottom'].map((side) => portAt(nodes[0], side).join());
  for (const end of ends) assert.ok(middles.includes(end.join()), `入口 ${end} 不在边中点`);
  assert.deepEqual(edges[1].points, [[240, 222], [500, 222]], '正左方源直接接入左边中点');
  assert.equal(routeOverlapConflicts(edges).length, 0, '不同调用方的线不走同一段');
  assert.deepEqual(edges[3].points, [[570, 420], [570, 244]], '下方源直接接入底边中点');
});

// 代价评估的拒绝面：右下方的目标并入右面会把 direct 拗成 mixed（折弯 2→3），
// 且估计折线与右侧扇出的干线竖支、入线横段各添一处真交叉（2→1 降不回来），
// 并入后「代理交叉 + 折弯段数」高于不并——应保留它自己的下面出口。
test('并入代价更高时拒绝：右下目标保留自己的出线面', () => {
  const nodes = [
    { id: 'src', x: 100, y: 200, w: 120, h: 44 },
    { id: 't1', x: 300, y: 140, w: 140, h: 44 },
    { id: 't2', x: 300, y: 260, w: 140, h: 44 },
    { id: 'b1', x: 230, y: 500, w: 140, h: 44 },
  ];
  const edges = ['t1', 't2', 'b1'].map((to) => ({ from: 'src', to, kind: 'direct' }));

  routeEdges(nodes, edges);

  const byTo = new Map(edges.map((e) => [e.to, e]));
  const rightStart = byTo.get('t1').points[0];
  assert.deepEqual(byTo.get('t2').points[0], rightStart, 't1/t2 应共用右面出口');
  assert.equal(rightStart[0], nodes[0].x + nodes[0].w, '共用出口在源右面边界上');
  const downStart = byTo.get('b1').points[0];
  assert.notDeepEqual(downStart, rightStart, 'b1 不应并入右面出口');
  assert.equal(downStart[0], nodes[0].x + nodes[0].w / 2, 'b1 保留下面出口（面中心 x）');
  assert.equal(downStart[1], nodes[0].y + nodes[0].h, 'b1 保留下面出口（底边 y）');

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  for (const e of edges) {
    for (const n of nodes) {
      if (n.id === e.from || n.id === e.to) continue;
      for (const [x, y] of e.points) {
        assert.ok(
          x <= n.x + 0.5 || x >= n.x + n.w - 0.5 || y <= n.y + 0.5 || y >= n.y + n.h - 0.5,
          `边 ${e.from}->${e.to} 的点 (${x},${y}) 穿过节点 ${n.id}`
        );
      }
    }
  }
});

// 用户显式钉过出面的边不参与并面：钉的是面，多数面吸收不得覆盖用户选择
test('钉面边不参与并面', () => {
  const nodes = [
    { id: 'src', x: 100, y: 200, w: 120, h: 44 },
    { id: 't1', x: 420, y: 200, w: 140, h: 44 },
    { id: 't2', x: 420, y: 320, w: 140, h: 44 },
    { id: 'pin', x: 160, y: 430, w: 140, h: 44 },
  ];
  const edges = [
    { from: 'src', to: 't1', kind: 'direct' },
    { from: 'src', to: 't2', kind: 'direct' },
    { from: 'src', to: 'pin', kind: 'direct', fromSide: 'bottom' },
  ];

  routeEdges(nodes, edges);

  const byTo = new Map(edges.map((e) => [e.to, e]));
  assert.equal(byTo.get('pin').points[0][1], nodes[0].y + nodes[0].h, '钉面边仍从下面出线');
});
