import test from 'node:test';
import assert from 'node:assert/strict';
import { collectSegments, incompatibleOverlap, portAt, routeEdges, routeOverlapConflicts, SPACING } from '../src/core/routing.js';

// 不同调用方的线并在一起再分开，会被读成一次不存在的调用，所以只有同一个函数发出的线才共用干线。
test('多个调用方各走各的线进入同一目标，避开已布虚线并保留手工折线', () => {
  const nodes = [0, 100, 200, 300, 400].map((y, i) => ({ id: 's' + i, x: 40, y, w: 80, h: 40 }));
  const target = { id: 't', x: 640, y: 200, w: 80, h: 40 };
  const edges = nodes.map(n => ({ from: n.id, to: 't', kind: 'direct' }));
  const saved = edges[0];
  saved.custom = true;
  const points = [[120, 20], [180, 20], [180, 220], [640, 220]];
  saved.points = structuredClone(points);
  const data = [1, 2].map(k => ({ from: 'external' + k, to: 'var' + k, kind: 'df-write',
    points: [[640 - k * SPACING, 45], [640 - k * SPACING, 395]] }));
  const route = () => routeEdges([...nodes, target], edges, { existing: collectSegments(data) });
  route();
  assert.deepEqual(saved.points, points);
  for (const e of edges) for (const d of data) assert.equal(incompatibleOverlap(e, d), 0);
  assertApart(edges);
  assertNoNodePenetration(edges, [...nodes, target]);
  const once = edges.map(e => structuredClone(e.points));
  route();
  assert.deepEqual(edges.map(e => e.points), once);
});

const EPS = 0.5;

/** 断言 B（正交）：每条边每一段 |dx|<0.5 或 |dy|<0.5 */
function assertOrthogonal(points, label) {
  for (let i = 0; i < points.length - 1; i++) {
    const dx = Math.abs(points[i + 1][0] - points[i][0]);
    const dy = Math.abs(points[i + 1][1] - points[i][1]);
    assert.ok(
      dx < EPS || dy < EPS,
      `${label} 第 ${i} 段不是正交段: [${points[i]}] -> [${points[i + 1]}]`
    );
  }
}

/** 断言 A：不同调用方的线除了端口外的短引线，没有一段重合 */
function assertApart(edges) {
  const { pairs } = routeOverlapConflicts(edges);
  assert.deepEqual(pairs.map(([i, j]) => [edges[i].from, edges[j].from]), [], '不同调用方的线不能走同一段');
}

/** 断言 C（不穿节点）：任何段的任何点不落在任何节点矩形内部（0.5 容差，贴边允许） */
function assertNoNodePenetration(edges, nodes) {
  for (const e of edges) {
    const label = `${e.from}->${e.to}`;
    for (let i = 0; i < e.points.length - 1; i++) {
      const [x1, y1] = e.points[i];
      const [x2, y2] = e.points[i + 1];
      const loX = Math.min(x1, x2);
      const hiX = Math.max(x1, x2);
      const loY = Math.min(y1, y2);
      const hiY = Math.max(y1, y2);
      for (const n of nodes) {
        const inXLo = n.x + EPS;
        const inXHi = n.x + n.w - EPS;
        const inYLo = n.y + EPS;
        const inYHi = n.y + n.h - EPS;
        let hit = false;
        if (Math.abs(y1 - y2) < EPS) {
          hit = y1 > inYLo && y1 < inYHi && hiX > inXLo && loX < inXHi;
        } else if (Math.abs(x1 - x2) < EPS) {
          hit = x1 > inXLo && x1 < inXHi && hiY > inYLo && loY < inYHi;
        }
        assert.ok(!hit, `${label} 第 ${i} 段穿入节点 ${n.id} 内部: ${JSON.stringify(e.points)}`);
      }
    }
  }
}

test('多源汇入同一目标：各走各的通道，到目标边上才共用入口', () => {
  // 5 个源节点排成一列（x 各异），1 个目标在右侧；手工摆好节点再 routeEdges
  const nodes = [
    { id: 'src-1', x: 40, y: 40, w: 150, h: 60 },
    { id: 'src-2', x: 55, y: 150, w: 150, h: 60 },
    { id: 'src-3', x: 70, y: 260, w: 150, h: 60 },
    { id: 'src-4', x: 85, y: 370, w: 150, h: 60 },
    { id: 'src-5', x: 100, y: 480, w: 150, h: 60 },
    { id: 'target', x: 760, y: 560, w: 150, h: 60 },
  ];
  const edges = ['src-1', 'src-2', 'src-3', 'src-4', 'src-5'].map((from) => ({
    from,
    to: 'target',
    kind: 'direct',
  }));

  routeEdges(nodes, edges);
  assertApart(edges);

  // 断言 B：严格正交
  for (const e of edges) assertOrthogonal(e.points, `${e.from}->${e.to}`);

  // 断言 C：不穿节点
  assertNoNodePenetration(edges, nodes);

  // 每面一口制：不摊开多个口，箭头都落在某一面的中点
  const middles = ['left', 'right', 'top', 'bottom'].map((side) => portAt(nodes[5], side).join());
  for (const e of edges) assert.ok(middles.includes(e.points.at(-1).join()), `${e.from} 的箭头不在边中点`);
});

test('fan-out 与 fan-in 共存：别的调用方汇入同一目标，不影响源出口合并', () => {
  // s1 横向扇出 t1/t2/t3（走既有 fan-out 干线）；s2、s3 与 s1 共同指向 t1（t1 侧 fan-in 汇流）
  const nodes = [
    { id: 's1', x: 40, y: 200, w: 150, h: 60 },
    { id: 's2', x: 40, y: 400, w: 150, h: 60 },
    { id: 's3', x: 40, y: 510, w: 150, h: 60 },
    { id: 't1', x: 460, y: 200, w: 140, h: 60 },
    { id: 't2', x: 620, y: 200, w: 140, h: 60 },
    { id: 't3', x: 780, y: 200, w: 140, h: 60 },
  ];
  const edges = [
    { from: 's1', to: 't1', kind: 'direct' },
    { from: 's1', to: 't2', kind: 'direct' },
    { from: 's1', to: 't3', kind: 'direct' },
    { from: 's2', to: 't1', kind: 'direct' },
    { from: 's3', to: 't1', kind: 'direct' },
  ];

  routeEdges(nodes, edges);

  // fan-out 侧正常：s1 的三条边共用同一源出口
  const starts = edges.slice(0, 3).map((e) => e.points[0]);
  assert.deepEqual(starts[1], starts[0], 's1 的扇出边应共用源出口');
  assert.deepEqual(starts[2], starts[0], 's1 的扇出边应共用源出口');

  // fan-in 侧：s2、s3 与 s1 各走各的
  assertApart(edges);

  for (const e of edges) assertOrthogonal(e.points, `${e.from}->${e.to}`);
  assertNoNodePenetration(edges, nodes);
});

test('跨层长边从上方汇入：共用居中入口，横段分开', () => {
  const nodes = [
    { id: 'a', x: 40, y: 40, w: 120, h: 44 },
    { id: 'b', x: 200, y: 140, w: 120, h: 44 },
    { id: 'target', x: 400, y: 500, w: 120, h: 44 },
  ];
  const edges = ['a', 'b'].map((from) => ({
    from, to: 'target', kind: 'direct', fromSide: 'bottom', toSide: 'top',
  }));
  routeEdges(nodes, edges);
  for (const e of edges) assert.deepEqual(e.points.at(-1), [460, 500]);
  assertApart(edges);
  for (const e of edges) assertOrthogonal(e.points, `${e.from}->${e.to}`);
  assertNoNodePenetration(edges, nodes);
});
