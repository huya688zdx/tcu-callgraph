import test from 'node:test';
import assert from 'node:assert/strict';
import { routeEdges, routeOverlapConflicts, incompatibleOverlap, pathBlockedByNodes, portAt } from '../src/core/routing.js';
import { improveEdgeRoutes } from '../src/core/route-board.js';
import { routeLengthAndCrossings } from '../src/core/layout-metrics.js';
import { exportSvg } from '../src/core/export-svg.js';
import { buildSVGFromLayout } from '../src/core/export.js';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';

test('只按不同折线的内部交点计数，共端点、共干线和重复调用不改变交点身份', () => {
  const h = { from: 'A', to: 'B', kind: 'direct', points: [[0,30],[60,30]] };
  const v = { from: 'A', to: 'C', kind: 'direct', points: [[30,10],[30,50]] };
  const count = (...edges) => routeLengthAndCrossings(edges).crossings;
  for (const [from, to] of [['A','C'], ['C','B'], ['B','C'], ['A','B'], ['D','C']]) {
    assert.equal(count(h, { ...v, from, to }), 1);
  }
  assert.equal(count(h, { ...v, points: [[30,10],[30,30],[60,30]] }), 0, 'T 形汇入');
  assert.equal(count(h, { ...v, points: [[60,30],[60,50]] }), 0, '端点相接');
  assert.equal(count(h, v, { ...v, line: 42 }), 1);
  assert.equal(count(h, { ...v, points: [[29.8,10],[29.8,50]] }, { ...v, points: [[30.2,10],[30.2,50]] }), 2);
  assert.equal(count({ ...h, points: [[0,30],[30,30],[30,30],[60,30]] },
    { ...v, points: [[30,10],[30,30],[30,50]] }), 1, '直线内部的手工控制点');
  assert.equal(count({ ...h, points: [[0,30],[60,30],[20,30]] }, v), 1, '折返画过的线段');

  const loop = { ...h, points: [[0,0],[60,0],[60,40],[30,40],[30,-10]] };
  const reverse = { ...v, from: 'B', to: 'A', points: loop.points.toReversed() };
  const split = { ...h, points: [[0,0],[10,0], ...loop.points.slice(1)] };
  assert.equal(count(loop, reverse, split), 0, '重复或反向绘制同一折线，不计自身交点');
});

test('Task_Shift 两条调用在干线外相交时只调整自动线，保留钉面、手工折线和调用位置', () => {
  const nodes = [{ id: 'Task_Shift', x: 76, y: 192, w: 120, h: 44 },
    { id: 'Can_GetRpm', x: 254, y: 83, w: 120, h: 44 }, { id: 'Can_GetSpeed', x: 254, y: 143, w: 135.2, h: 44 }];
  for (const pin of [{ custom: true }, { fromSide: 'right', toSide: 'left' }]) {
    const rpm = { from: 'Task_Shift', to: 'Can_GetRpm', kind: 'direct', line: 39, col: 41,
      points: [[136,192],[136,177],[228,177],[228,105],[254,105]] };
    const speed = { ...pin, from: rpm.from, to: 'Can_GetSpeed', kind: 'direct', line: 39, col: 55,
      points: [[196,214],[225,214],[225,165],[254,165]] };
    const edges = [rpm, speed], saved = structuredClone(speed);
    assert.equal(routeLengthAndCrossings(edges).crossings, 2);
    improveEdgeRoutes({ nodes, edges, layoutDirection: 'RIGHT', width: 450, height: 440 }, edges);
    assert.equal(routeLengthAndCrossings(edges).crossings, 0);
    assert.deepEqual(speed, saved);
    assert.deepEqual([rpm.from, rpm.to, rpm.line, rpm.col], ['Task_Shift', 'Can_GetRpm', 39, 41]);
  }
});

test('所有异样式冲突都重布，第 13 对及之后的边也与手工实线分道', () => {
  const nodes = [], calls = [], refs = [];
  for (let i = 0; i < 17; i++) {
    const y = i * 100 + 40;
    const a = { id: 's' + i, x: 40, y, w: 80, h: 40 };
    const b = { id: 't' + i, x: 380, y, w: 80, h: 40 };
    nodes.push(a, b);
    const call = { from: a.id, to: b.id, kind: 'direct', custom: true, points: [[120, y+20], [380, y+20]] };
    calls.push(call);
    refs.push({ ...structuredClone(call), kind: ['var', 'dataflow', 'df-signal'][i % 3], custom: false });
  }
  const view = { nodes, edges: [...calls, ...refs] };
  const saved = structuredClone(calls);
  improveEdgeRoutes(view, refs, () => false);
  assert.deepEqual(calls, saved);
  assert.equal(routeOverlapConflicts(view.edges).length, 0);
  for (const [i, e] of refs.entries()) {
    assert.equal(incompatibleOverlap(e, calls[i]), 0);
    assert.ok(!pathBlockedByNodes(e.points, nodes, new Set([e.from, e.to])));
  }
});

test('SVG 虚线按世界坐标递增描画，负坐标、反向线段和读写双箭头一致', () => {
  const e = { from: 'reader', to: 'state', kind: 'var', via: '读写',
    points: [[39, 22], [-3.5, 22], [-3.5, 22], [-3.5, -8]] };
  for (const build of [exportSvg, buildSVGFromLayout]) {
    const svg = build({ width: 100, height: 100, nodes: [], edges: [e] });
    const paths = svg.match(/<path[^>]*data-from="reader"[^>]*>/g);
    assert.equal(paths.length, 2);
    assert.match(paths[0], /d="M -3.5 22 L 39 22"/);
    assert.match(paths[0], /stroke-dasharray="7 4" stroke-dashoffset="7.5"/);
    assert.match(paths[0], /marker-end=/);
    assert.doesNotMatch(paths[0], /marker-start=/);
    assert.match(paths[1], /d="M -3.5 -8 L -3.5 22"/);
    assert.match(paths[1], /stroke-dashoffset="3"/);
    assert.match(paths[1], /marker-start=/);
    assert.doesNotMatch(paths[1], /marker-end=/);
  }
});

test('浏览器画布缩小淡化、选中和高亮时，反向叠画的横竖虚线仍留有透明间隔', async t => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const server = await launchServer();
  t.after(() => server.close());
  const chrome = await launchCdp({ url: server.baseUrl });
  t.after(() => chrome.close());
  await chrome.waitFor("document.querySelector('#cv')");
  const sample = await chrome.evaluate(`(async () => {
    const { drawEdge } = await import('/lib/render.js');
    const { buildSVG } = await import('/lib/svg.js');
    const { cam, state, edgeKey } = await import('/lib/state.js');
    const edges = [{ from: 'a', to: 'v', kind: 'var', points: [[5,21],[94,21],[94,94]] },
      { from: 'v', to: 'b', kind: 'df-signal', points: [[94,83],[94,21],[12,21]] }];
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 120;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    cam.k = 0.25;
    ctx.scale(4 * cam.k, 4 * cam.k);
    const results = [];
    for (const mode of ['dim', 'selected', 'related', 'recent']) {
      ctx.clearRect(0, 0, 120, 120);
      state.recent = mode === 'recent' ? { edges: new Set(edges.map(edgeKey)) } : null;
      for (const e of edges) drawEdge(ctx, e, mode === 'related', mode === 'selected', null, false, mode === 'dim',
        mode === 'related' ? { role: 'in', emphasized: true } : null);
      const pixels = ctx.getImageData(0, 0, 120, 120).data;
      for (let pos = 44; pos < 77; pos++) {
        const alpha = (x, y) => pixels[(120*y+x)*4+3];
        // 宽线抗锯齿在间隔边缘可留下 1/255 的覆盖；实心像素明显高于它。
        if ((alpha(pos, 21) > 2) !== (pos % 11 < 7) || (alpha(94, pos) > 2) !== (pos % 11 < 7)) {
          results.push([mode, pos, alpha(pos, 21), alpha(94, pos)]);
        }
      }
    }
    state.view = { width: 120, height: 120, nodes: [], groups: [], containers: [], edges };
    const doc = new DOMParser().parseFromString(buildSVG(), 'image/svg+xml');
    return { results, offsets: [...doc.querySelectorAll('path[data-ei]')].map(p => p.getAttribute('stroke-dashoffset')) };
  })()`);
  assert.deepEqual(sample.results, [], '每个周期应有 7 个着色像素和 4 个透明像素');
  assert.deepEqual(sample.offsets, ['5', '10', '10', '1']);
});

test('不同样式只豁免同端口的短引线，远处的短重叠也要计入', () => {
  const call = { from: 's', to: 'a', points: [[0, 0], [0, 40], [40, 40], [40, 80]] };
  const ref = { from: 's', to: 'b', kind: 'var', points: [[0, 0], [10, 0], [10, 40], [20, 40], [20, 70]] };
  assert.equal(routeOverlapConflicts([call, ref]).length, 10);
  ref.points = [[0, 0], [0, 15], [-10, 15]];
  assert.equal(routeOverlapConflicts([call, ref]).length, 0);
});

test('局部重布拆开同文件重合的直线，保留另一条手工路径及两端的函数位置', () => {
  const nodes = ['a', 'b'].map((id, i) => ({ id, file: 'f.c', x: 40 + i * 300, y: 100, w: 120, h: 44 }));
  const saved = { from: 'a', to: 'b', custom: true, points: [[160, 122], [340, 122]] };
  const edge = { from: 'a', to: 'b', change: 'added', points: structuredClone(saved.points) };
  const view = { nodes, edges: [saved, edge], width: 520, height: 250 };
  const before = structuredClone(view);
  assert.ok(routeOverlapConflicts(view.edges).length > 100);
  improveEdgeRoutes(view, [edge], () => false);
  assert.deepEqual(saved, before.edges[0]);
  assert.deepEqual(nodes, before.nodes);
  assert.equal(routeOverlapConflicts(view.edges).length, 0);
  assert.ok(!pathBlockedByNodes(edge.points, nodes, new Set(['a', 'b'])));
});

test('同端点同线型的重复调用按各自指定的连接面布线', () => {
  const nodes = [{ id: 'a', x: 20, y: 40, w: 120, h: 44 }, { id: 'b', x: 400, y: 220, w: 120, h: 44 }];
  const edges = [{ from: 'a', to: 'b', kind: 'direct', fromSide: 'right', toSide: 'left' },
    { from: 'a', to: 'b', kind: 'fnptr', fromSide: 'bottom', toSide: 'top' }];
  routeEdges(nodes, edges);
  assert.deepEqual(edges.map((e) => [e.points[0], e.points.at(-1)]),
    [[[140, 62], [400, 242]], [[80, 84], [460, 220]]]);
});

test('ELK 已有的同源调用通道合并，目标明确的函数指针调用使用相同的可见线型', () => {
  const nodes = [{ id: 's', x: 100, y: 0, w: 100, h: 40 },
    { id: 'a', x: 300, y: 300, w: 100, h: 40 }, { id: 'b', x: 500, y: 300, w: 100, h: 40 }];
  const edges = [
    { from: 's', to: 'a', kind: 'direct', points: [[150, 40], [150, 100], [350, 100], [350, 300]] },
    { from: 's', to: 'b', kind: 'fnptr', resolution: 'exact', points: [[150, 40], [150, 120], [550, 120], [550, 300]] },
  ];
  const positions = structuredClone(nodes);
  improveEdgeRoutes({ nodes, edges, layoutDirection: 'DOWN' }, edges);
  assert.equal(edges[0].points[1][1], edges[1].points[1][1], '平行横线应共用同一根干线');
  assert.deepEqual(edges.map((e) => e.points.at(-1)), [[350, 300], [550, 300]], '各目标箭头保留');
  assert.deepEqual(nodes, positions);
  const paths = exportSvg({ nodes, edges }).match(/<path[^>]*data-from="s"[^>]*>/g);
  assert.ok(paths.every((p) => p.includes('mk-direct') && !p.includes('stroke-dasharray')), '导出也统一为函数调用实线');
  const cliPaths = buildSVGFromLayout({ nodes, edges, width: 700, height: 700 }).match(/<path[^>]*data-from="s"[^>]*>/g);
  assert.ok(cliPaths.every((p) => p.includes('mk-direct') && !p.includes('stroke-dasharray')), '命令行导出与画布相同');
  edges[1].resolution = 'possible';
  for (const render of [exportSvg, buildSVGFromLayout]) {
    const svg = render({ nodes, edges, width: 700, height: 700 });
    // SVG 属性顺序不影响语义，证据标记只能出现在指向 b 的调用线上。
    const marked = svg.match(/<path[^>]*data-evidence="possible"[^>]*>/g) || [];
    assert.equal(marked.length, 1);
    assert.match(marked[0], /data-to="b"/);
    assert.doesNotMatch(marked[0], /stroke-dasharray/);
  }
});

test('虚实线、不同颜色挤在同一出口时各走各的走廊，手工折线不动', () => {
  const nodes = [{ id: 's', x: 100, y: 0, w: 100, h: 40 },
    { id: 'a', x: 300, y: 300, w: 100, h: 40 }, { id: 'b', x: 500, y: 300, w: 100, h: 40 }];
  const edges = ['direct', 'var', 'direct', 'direct'].map((kind, i) => ({ from: 's', to: i ? 'b' : 'a', kind,
    ...(kind === 'var' ? { via: '写' } : {}),
    change: i === 2 ? 'added' : 'existing', custom: i === 3,
    points: [[150, 40], [150, 100 + i * 20], [i ? 550 : 350, 100 + i * 20], [i ? 550 : 350, 300]] }));
  const before = structuredClone(edges);
  assert.ok(routeOverlapConflicts(edges).length > 100);
  improveEdgeRoutes({ nodes, edges, layoutDirection: 'DOWN' }, edges);
  assert.equal(routeOverlapConflicts(edges).length, 0, '不同样式不得合并');
  assert.deepEqual(edges[3], before[3]);
  assert.ok(edges.every((e) => !pathBlockedByNodes(e.points, nodes, new Set([e.from, e.to]))));
  assert.match(exportSvg({ nodes, edges }), /stroke-dasharray="7 4"[^>]*mk-var/);
});

test('导出保留定义的四色、既有调用的黑线和删除关系的中央标记', () => {
  const nodes = [undefined, 'modified', 'added', 'deleted'].map((change, i) => ({
    id: String(i), x: 120 * i, y: 0, w: 90, h: 40, change,
  }));
  const points = [[0, 40], [0, 50], [100, 50], [100, 80]];
  const edges = [
    { from: '0', to: '1', change: 'existing', kind: 'direct', points },
    { from: '0', to: '2', change: 'added', kind: 'direct', points },
    { from: '0', to: '3', change: 'deleted', kind: 'var', via: '写', points },
  ];
  for (const build of [exportSvg, buildSVGFromLayout]) {
    const svg = build({ nodes, edges, width: 480, height: 160 });
    for (const [i, color] of ['#CCFFCC', '#FFFF99', '#FFCCFF', '#BFBFBF'].entries()) {
      assert.match(svg, new RegExp(`<g data-id="${i}"[^>]*>\\s*<rect [^>]*fill="${color}"`));
    }
    const paths = svg.match(/<path[^>]*data-from="0"[^>]*>/g);
    assert.match(paths[0], /stroke="#2C2C2A"/);
    assert.doesNotMatch(paths[0], /stroke-dasharray/);
    assert.match(paths[1], /stroke="#D9303E"/);
    assert.match(paths[2], /stroke="#2C2C2A"[^>]*stroke-dasharray/);
    assert.equal(svg.match(/class="deleted-edge-mark"/g)?.length, 1);
    // 全长 140，弧长中点是 (60, 50)，与中间线段的中点 (50, 50) 不同。
    assert.match(svg, /class="deleted-edge-mark" d="M55 45L65 55M65 45L55 55"[^>]*stroke="#2C2C2A"/);
  }
});

test('平行干线末端错开时借用邻线的末段，少拐两个弯，并避开阻挡节点', () => {
  const nodes = [{ id: 's', x: 100, y: 0, w: 100, h: 40 },
    { id: 'a', x: 300, y: 500, w: 100, h: 40 }, { id: 'b', x: 500, y: 600, w: 100, h: 40 }];
  const edges = [
    { from: 's', to: 'a', kind: 'direct', points: [[150, 40], [150, 100], [650, 100], [650, 400], [350, 400], [350, 500]] },
    { from: 's', to: 'b', kind: 'direct', points: [[150, 40], [150, 100], [670, 100], [670, 450], [550, 450], [550, 600]] },
  ];
  const before = structuredClone({ nodes, edges });
  improveEdgeRoutes({ nodes, edges, layoutDirection: 'DOWN' }, [edges[1]]);
  assert.deepEqual(edges[1].points, [[150, 40], [150, 400], [550, 400], [550, 600]]);
  assert.deepEqual(nodes, before.nodes);
  assert.deepEqual(edges.map(e => e.points.at(-1)), before.edges.map(e => e.points.at(-1)));
  before.nodes.push({ id: 'block', x: 640, y: 410, w: 20, h: 20 });
  before.nodes.at(-1).x = 340;
  improveEdgeRoutes({ ...before, layoutDirection: 'DOWN' }, [before.edges[1]]);
  assert.equal(pathBlockedByNodes(before.edges[1].points, before.nodes, new Set(['s', 'b'])), false);
  assert.deepEqual(before.edges[1].points.at(-1), [550, 600]);
});

test('只有同一个函数发出的同样式边可共线，其余共线计入冲突', () => {
  const a = { from: 's1', to: 't1', kind: 'direct', points: [[20, 40], [20, 100], [320, 100], [320, 300]] };
  const b = { from: 's2', to: 't2', kind: 'direct', points: [[80, 40], [80, 100], [380, 100], [380, 300]] };
  assert.equal(routeOverlapConflicts([a, { ...b, from: a.from }]).length, 0);
  assert.equal(routeOverlapConflicts([a, b]).length, 240, '不同调用方的线并在一起会多读出一次调用');
  for (const style of [{ kind: 'var' }, { change: 'added' }]) {
    assert.equal(routeOverlapConflicts([a, { ...b, from: a.from, ...style }]).length, 240);
  }
});

test('平行走廊吸附到同一个函数的干线，别的函数的干线不借用', () => {
  const nodes = [{ id: 's1', x: 0, y: 0, w: 40, h: 40 }, { id: 's2', x: 60, y: 0, w: 40, h: 40 },
    { id: 't1', x: 300, y: 300, w: 40, h: 40 }, { id: 't2', x: 360, y: 300, w: 40, h: 40 }];
  const foreign = [
    { from: 's1', to: 't1', kind: 'direct', points: [[20, 40], [20, 100], [320, 100], [320, 300]] },
    { from: 's2', to: 't2', kind: 'direct', points: [[80, 40], [80, 130], [380, 130], [380, 300]] },
  ];
  improveEdgeRoutes({ nodes, edges: foreign, layoutDirection: 'DOWN' }, [foreign[0]]);
  assert.equal(routeOverlapConflicts(foreign).length, 0);
  const edges = [
    { from: 's1', to: 't1', kind: 'direct', points: [[20, 40], [20, 100], [320, 100], [320, 300]] },
    { from: 's1', to: 't2', kind: 'direct', points: [[20, 40], [20, 130], [380, 130], [380, 300]] },
  ];
  const original = structuredClone(edges);
  const endpoints = (edges) => edges.map((e) => [e.points[0], e.points.at(-1)]);
  const before = routeLengthAndCrossings(edges).length;
  improveEdgeRoutes({ nodes, edges, layoutDirection: 'DOWN' }, [edges[0]]);
  assert.deepEqual(edges[0].points, [[20, 40], [20, 130], [320, 130], [320, 300]]);
  assert.deepEqual(edges[1], original[1]);
  assert.deepEqual(endpoints(edges), endpoints(original));
  assert.equal(routeLengthAndCrossings(edges).length, before - 330, '并进自己的干线后，横段只画一遍');

  for (const style of [{ kind: 'var' }, { kind: 'direct', change: 'added' }]) {
    const parallel = structuredClone(original);
    const protectedEdge = { from: 'other', to: 'elsewhere', custom: true, points: [[30, 130], [70, 130]], ...style };
    improveEdgeRoutes({ nodes, edges: [...parallel, protectedEdge], layoutDirection: 'DOWN' }, [parallel[0]]);
    assert.deepEqual(parallel[1], original[1]);
    assert.equal(routeLengthAndCrossings([...parallel, protectedEdge]).crossings, 0, '吸附不得遮盖或穿过其他样式的走线');
    assert.equal(routeOverlapConflicts([parallel[0], protectedEdge]).length, 0);
  }
});

test('跨层级连线下方无遮挡时，从下方出线一次转弯进入目标', () => {
  const nodes = [
    { id: 'source', x: 260, y: 366, w: 126, h: 44 },
    { id: 'target', x: 1384, y: 692, w: 190, h: 44 },
    { id: 'middle', x: 968, y: 458, w: 126, h: 44 },
  ];
  const edge = { from: 'source', to: 'target', kind: 'direct',
    points: [[386, 388], [608, 388], [608, 169], [1218, 169], [1218, 714], [1384, 714]] };
  const positions = structuredClone(nodes);
  improveEdgeRoutes({ nodes, edges: [edge] }, [edge]);
  assert.deepEqual(edge.points, [[323, 410], [323, 714], [1384, 714]]);
  assert.deepEqual(nodes, positions, '简化连线不能移动节点');
});

test('小幅移动保留已有走廊，直线仅在端部补折弯且不变成手工线', () => {
  const nodes = [
    { id: 'a', x: 40, y: 100, w: 140, h: 60 },
    { id: 'b', x: 420, y: 300, w: 140, h: 60 },
    { id: 'c', x: 420, y: 100, w: 140, h: 60 },
  ];
  const edges = [
    { from: 'a', to: 'b', points: [[180, 130], [260, 130], [260, 330], [420, 330]] },
    { from: 'a', to: 'c', points: [[180, 130], [420, 130]] },
  ];
  nodes[0].y += 5;
  routeEdges(nodes, edges, { preservePaths: true });
  assert.deepEqual(edges[0].points, [[180, 135], [260, 135], [260, 330], [420, 330]]);
  assert.deepEqual(edges[1].points, [[180, 135], [300, 135], [300, 130], [420, 130]]);
  assert.ok(edges.every((e) => !e.custom), '自动路径不能被固化成手工线');
  nodes.push({ id: 'blocker', x: 220, y: 90, w: 30, h: 40 });
  nodes[0].y = 95;
  edges[0].points = [[180, 130], [260, 130], [260, 330], [420, 330]];
  routeEdges(nodes, [edges[0]], { preservePaths: true });
  assert.deepEqual(edges[0].points,
    [[180, 125], [195, 125], [195, 130], [260, 130], [260, 330], [420, 330]],
    '邻近函数挡住端部时，只加短连接，远处走廊不变');
});

test('同源同类型的右侧扇出共用出口，同时保留各自的目标箭头端点', () => {
  const nodes = [
    { id: 'source', x: 40, y: 120, w: 150, h: 60 },
    { id: 'target-a', x: 330, y: 30, w: 140, h: 52 },
    { id: 'target-b', x: 330, y: 124, w: 140, h: 52 },
    { id: 'target-c', x: 330, y: 218, w: 140, h: 52 },
  ];
  const edges = ['target-a', 'target-b', 'target-c'].map((to) => ({
    from: 'source',
    to,
    kind: 'direct',
  }));

  routeEdges(nodes, edges);

  const starts = edges.map((edge) => edge.points[0]);
  assert.deepEqual(starts[1], starts[0]);
  assert.deepEqual(starts[2], starts[0]);

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  for (const edge of edges) {
    const target = nodeById.get(edge.to);
    const end = edge.points.at(-1);
    const beforeEnd = edge.points.at(-2);
    assert.ok(
      end[0] === target.x || end[0] === target.x + target.w ||
      end[1] === target.y || end[1] === target.y + target.h,
      `箭头端点应落在 ${edge.to} 的边界上，实际为 ${end}`
    );
    if (end[0] === target.x) assert.ok(beforeEnd[0] < end[0], '左侧箭头必须朝右进入目标');
    else if (end[0] === target.x + target.w) assert.ok(beforeEnd[0] > end[0], '右侧箭头必须朝左进入目标');
    else if (end[1] === target.y) assert.ok(beforeEnd[1] > end[1], '上侧箭头必须朝下进入目标');
    else assert.ok(beforeEnd[1] < end[1], '下侧箭头必须朝上进入目标');
    assert.notDeepEqual(edge.points[0], end, '箭头方向不能退化成零长度');
  }
  assert.equal(new Set(edges.map((edge) => edge.points.at(-1).join(','))).size, edges.length);
});

test('每面一口制：目标入边方向不同也共用同一个源出口', () => {
  const nodes = [
    { id: 'source', x: 40, y: 120, w: 150, h: 60 },
    { id: 'target-left', x: 330, y: 124, w: 140, h: 52 },
    { id: 'target-top', x: 330, y: 218, w: 140, h: 52 },
  ];
  const edges = [
    { from: 'source', to: 'target-left', kind: 'direct' },
    { from: 'source', to: 'target-top', kind: 'direct', toSide: 'top' },
  ];

  routeEdges(nodes, edges);

  assert.deepEqual(
    edges[0].points[0],
    edges[1].points[0],
    '同源同类型即使目标入面不同也应共用一个源出口'
  );
  assert.equal(edges[0].points.at(-1)[0], nodes[1].x, '左向箭头应从目标左侧进入');
  assert.equal(edges[1].points.at(-1)[1], nodes[2].y, '上向箭头应从目标顶部进入');
});

test('每面一口制：同一目标的多个入口与同侧出口都在边中点，不同调用方不共线', () => {
  const nodes = [
    { id: 't1', x: 40, y: 40, w: 150, h: 60 },
    { id: 't2', x: 40, y: 200, w: 150, h: 60 },
    { id: 'hub', x: 400, y: 120, w: 160, h: 60 },
  ];
  const edges = [
    { from: 't1', to: 'hub', kind: 'direct' },
    { from: 't2', to: 'hub', kind: 'direct' },
    { from: 'hub', to: 't1', kind: 'direct', fromSide: 'left' },
  ];

  routeEdges(nodes, edges);

  const ends = edges.slice(0, 2).map((edge) => edge.points.at(-1));
  const middles = ['left', 'right', 'top', 'bottom'].map((side) => portAt(nodes[2], side).join());
  for (const end of ends) assert.ok(middles.includes(end.join()), `入端口须在边中点：${end}`);
  assert.deepEqual(edges[2].points[0], [nodes[2].x, nodes[2].y + nodes[2].h / 2], '钉住的出口不能再偏移出第二个连接点');
  assert.equal(routeOverlapConflicts(edges).length, 0);
});

test('四个边中点：直连不绕弯，手工折线和节点移动后也不能增加连接点', () => {
  const nodes = [
    { id: 'a', x: 40, y: 40, w: 120, h: 44 },
    { id: 'b', x: 40, y: 220, w: 120, h: 44 },
    { id: 'c', x: 320, y: 220, w: 120, h: 44 },
  ];
  const edges = [
    { from: 'a', to: 'b', kind: 'direct' },
    { from: 'b', to: 'a', kind: 'direct' },
    { from: 'c', to: 'b', kind: 'direct', custom: true, points: [[320, 250], [160, 250]] },
    { from: 'b', to: 'b', kind: 'direct' },
  ];
  routeEdges(nodes, edges);
  assert.deepEqual(edges[0].points, [[100, 84], [100, 220]], '对齐且无遮挡时只保留两个端点');
  nodes[1].x += 27;
  routeEdges(nodes, edges);
  for (const e of edges) {
    for (const [id, point] of [[e.from, e.points[0]], [e.to, e.points.at(-1)]]) {
      const n = nodes.find((n) => n.id === id);
      const ports = [[n.x + n.w / 2, n.y], [n.x + n.w / 2, n.y + n.h],
        [n.x, n.y + n.h / 2], [n.x + n.w, n.y + n.h / 2]];
      assert.ok(ports.some((p) => p[0] === point[0] && p[1] === point[1]), `${id} 的端点必须是四个边中点之一`);
    }
  }
});

test('不同颜色、虚实线分开走，同样式的重复调用仍合并', () => {
  const nodes = [
    { id: 'a', x: 40, y: 100, w: 140, h: 60 },
    { id: 'b', x: 420, y: 100, w: 140, h: 60 },
    { id: 'v', x: 420, y: 300, w: 140, h: 60 },
  ];
  const edges = [
    { from: 'a', to: 'b', kind: 'direct', change: 'existing', line: 1 },
    { from: 'a', to: 'b', kind: 'direct', change: 'added', line: 2 },
    { from: 'a', to: 'v', kind: 'var', line: 3 },
    { from: 'a', to: 'v', kind: 'var', line: 4 },
  ];
  routeEdges(nodes, edges);
  assert.notDeepEqual(edges[0].points, edges[1].points, '红线不能盖在黑线上');
  assert.deepEqual(edges[2].points, edges[3].points, '同样式重复调用仍应合并');
  assert.equal(routeOverlapConflicts(edges).length, 0, '不同样式只能共用连接点附近的短引线');
});
