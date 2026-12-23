import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutElk, validLayout } from '../src/core/layout-elk.js';
import { Placement, placeCanvas, solve } from '../src/core/placement.js';
import { routeView } from '../src/core/route-board.js';
import { routeOverlapConflicts } from '../src/core/routing.js';
import { randomGraph, seeded, tcuGraph } from '../scripts/lib/tcu-graph.mjs';
import { apart, checkBoxes, sized } from './fixtures/canvas-checks.mjs';

const flow = e => e.kind === 'var' && e.via === '读' ? [e.to, e.from] : [e.from, e.to];

test('任意层级和连线下函数不重叠、归属正确，留得下走线', () => {
  for (let seed = 1; seed <= 160; seed++) {
    const { nodes, edges } = randomGraph(seed, { most: seed % 8 ? 50 : 160 });
    const view = placeCanvas(sized(nodes), edges);
    assert.equal(view.nodes.length, nodes.length);
    assert.deepEqual(view.nodes.map(n => n.id), nodes.map(n => n.id), '输出沿用输入顺序');
    checkBoxes(view);
  }
});

test('同样的输入得到同样的画面，与无关字段和先前的调用无关', () => {
  for (const seed of [3, 14, 15, 92]) {
    const { nodes, edges } = randomGraph(seed), first = placeCanvas(sized(nodes), edges);
    placeCanvas(sized(tcuGraph({ functions: 50, seed }).nodes), []);
    const again = placeCanvas(sized(nodes).map(n => ({ ...n, note: '备注', color: '#123456' })), edges);
    const rects = v => [...v.nodes, ...v.groups, ...v.containers].map(({ id, x, y, w, h }) => ({ id, x, y, w, h }));
    assert.deepEqual(rects(again), rects(first));
  }
});

test('同一文件的函数按行列对齐', () => {
  for (const functions of [40, 120]) {
    const { nodes, edges } = tcuGraph({ functions }), view = placeCanvas(sized(nodes), edges);
    for (const g of view.groups) {
      const own = view.nodes.filter(n => n.group === g.id), xs = [...new Set(own.map(n => n.x))].sort((a, b) => a - b), ys = [...new Set(own.map(n => n.y))].sort((a, b) => a - b);
      for (const list of [xs, ys]) {
        const step = Math.min(...list.slice(1).map((v, i) => v - list[i]));
        for (const v of list) assert.ok(list.length < 2 || Math.abs((v - list[0]) / step - Math.round((v - list[0]) / step)) < 1e-6, `${g.id} 没有对齐`);
      }
    }
  }
});

test('同一文件的函数一样宽、中线对齐，上下相邻的调用画成一条直线', async () => {
  const { nodes, edges } = tcuGraph({ functions: 50, seed: 3 }), noted = nodes.map((n, i) => i % 7 ? n : { ...n, sub: '备注' });
  const view = placeCanvas(sized(noted), edges);
  for (const g of view.groups) {
    const own = view.nodes.filter(n => n.group === g.id);
    assert.equal(new Set(own.map(n => n.w)).size, 1, `${g.id} 宽度不一`);
    for (const a of own) for (const b of own) if (Math.abs(a.y + a.h / 2 - b.y - b.h / 2) < 20) assert.equal(a.y + a.h / 2, b.y + b.h / 2, `${a.id} 与 ${b.id} 中线错开`);
  }
  const routed = placeCanvas(sized(nodes), edges);
  routeView(routed);
  const at = new Map(routed.nodes.map(n => [n.id, n]));
  const stacked = routed.edges.filter((e) => { const a = at.get(e.from), b = at.get(e.to); return a.group === b.group && a.x === b.x && b.y - a.y - a.h > 0 && b.y - a.y - a.h < 45; });
  assert.ok(stacked.length >= 5);
  assert.ok(stacked.filter(e => e.points.length === 2).length >= stacked.length * 0.8);
});

test('只往外调用的目录和文件排在它调用的兄弟前面', () => {
  let late = 0, all = 0;
  for (const functions of [60, 150, 300]) for (let seed = 1; seed <= 6; seed++) {
    // 任务也读写变量，变量关系不影响谁是入口。
    const { nodes, edges } = tcuGraph({ functions, seed, variables: seed % 2 ? 0 : functions / 5 }), view = placeCanvas(sized(nodes), edges);
    const os = view.containers.find(c => c.id === 'common/os');
    for (const box of view.containers) {
      if (!/^common\/[^/]+$/.test(box.id) || box === os || !edges.some(e => e.from.startsWith('common/os/') && e.to.startsWith(box.id + '/'))) continue;
      all++;
      if (box.y + box.h <= os.y || (box.x + box.w <= os.x && box.y < os.y + os.h)) late++;
    }
  }
  assert.ok(all > 40 && late <= all * 0.05, `${late} / ${all} 个目录排在任务文件之前`);
});

test('调用者排在被调者的左侧或上方，任务入口领先，被调者按调用顺序阅读', () => {
  for (const [functions, seed] of [[30, 1], [40, 2], [60, 3], [80, 4], [120, 5]]) {
    const { nodes, edges } = tcuGraph({ functions, seed }), view = placeCanvas(sized(nodes), edges), at = new Map(view.nodes.map(n => [n.id, n]));
    let ahead = 0, back = 0;
    for (const e of edges) {
      const [s, t] = flow(e).map(id => at.get(id));
      if (t.x >= s.x + s.w || t.y >= s.y + s.h) ahead++;
      else back++;
    }
    assert.ok(back <= edges.length * 0.03, `${functions} 个函数里有 ${back} / ${edges.length} 条调用指向左上方`);
    const tasks = view.nodes.filter(n => n.taskEntry), called = edges.filter(e => at.get(e.from).taskEntry).map(e => at.get(e.to));
    const mean = (list, k) => list.reduce((sum, n) => sum + n[k], 0) / list.length;
    assert.ok(mean(tasks, 'x') + mean(tasks, 'y') < mean(called, 'x') + mean(called, 'y'), '任务入口在它调用的模块之前');
    // 同一调用者在同一文件里先后调用的函数：先从上到下，再从左到右。
    let same = 0, wrong = 0;
    const byCaller = Map.groupBy(edges, e => e.from);
    for (const list of byCaller.values()) for (let i = 1; i < list.length; i++) {
      const a = at.get(list[i - 1].to), b = at.get(list[i].to);
      if (a.group !== b.group) continue;
      same++;
      if (b.x < a.x || (b.x === a.x && b.y < a.y)) wrong++;
    }
    assert.ok(wrong <= same * 0.1, `${wrong} / ${same} 对被调者与调用顺序相反`);
  }
});

test('画布比例接近常用屏幕，函数占到画面一成以上，走线不超过边长的一半', () => {
  for (const [functions, seed, variables] of [[40, 1, 0], [80, 2, 0], [120, 1, 12], [200, 3, 0], [400, 4, 20]]) {
    const { nodes, edges } = tcuGraph({ functions, seed, variables }), view = placeCanvas(sized(nodes), edges), at = new Map(view.nodes.map(n => [n.id, n]));
    const aspect = view.width / view.height, fill = view.nodes.reduce((sum, n) => sum + n.w * n.h, 0) / view.width / view.height;
    const wire = edges.reduce((sum, e) => sum + Math.abs(at.get(e.from).x - at.get(e.to).x) + Math.abs(at.get(e.from).y - at.get(e.to).y), 0) / edges.length;
    assert.ok(aspect > 0.8 && aspect < 2.2, `${functions} 个函数的宽高比 ${aspect.toFixed(2)}`);
    assert.ok(fill > 0.12, `${functions} 个函数只占画面的 ${(fill * 100).toFixed(1)}%`);
    assert.ok(wire < (view.width + view.height) / 2 * 0.5, `${functions} 个函数的平均连线 ${Math.round(wire)}`);
  }
});

test('试算次数随图的大小近似线性增长', () => {
  for (const [functions, limit] of [[40, 0.12e6], [120, 0.6e6], [600, 5e6]]) {
    const { nodes, edges } = tcuGraph({ functions }), p = new Placement(sized(nodes), edges);
    solve(p);
    assert.ok(p.search.work < limit, `${functions} 个函数试算 ${p.search.work}`);
  }
  // 一个文件里几百个函数时也不能失控。
  const rnd = seeded(5), nodes = Array.from({ length: 400 }, (_, i) => ({ id: 'f' + i, name: 'Fn_' + i, file: 'big.c' }));
  const edges = nodes.slice(1).map((n, i) => ({ from: nodes[Math.floor(rnd() * (i + 1))].id, to: n.id, kind: 'direct', line: i + 1 })), p = new Placement(sized(nodes), edges);
  solve(p);
  assert.ok(p.search.work < 12e6, `单文件 400 个函数试算 ${p.search.work}`);
});

test('不分组时没有框，函数仍不重叠', () => {
  const { nodes, edges } = tcuGraph({ functions: 90 }), view = placeCanvas(sized(nodes), edges, { group: false });
  assert.deepEqual([view.groups, view.containers], [[], []]);
  assert.ok(view.nodes.every(n => n.group === undefined));
  for (let i = 0; i < view.nodes.length; i++) for (const b of view.nodes.slice(i + 1)) assert.ok(apart(view.nodes[i], b, 11));
});

test('大图布线后仍通过完整校验，横竖线不穿过函数和别的框', async () => {
  const cases = [tcuGraph({ functions: 45 }), tcuGraph({ functions: 60, variables: 10, seed: 6 }), randomGraph(8, { most: 60 }), randomGraph(23, { most: 60 }), randomGraph(31, { most: 60 })];
  for (const { nodes, edges } of cases) for (const group of [true, false]) {
    const view = await layoutElk(nodes, edges, { group, rootLabel: 'demo' });
    assert.ok(validLayout(view), `${nodes.length} 个函数，分组 ${group}`);
    assert.deepEqual(view.edges.map(({ from, to, kind, line }) => ({ from, to, kind, line })), edges.map(({ from, to, kind, line }) => ({ from, to, kind, line })));
  }
});

test('大图里九成以上的调用朝着阅读方向走，不同调用方的线不走同一段', async () => {
  let ahead = 0, all = 0;
  for (const seed of [1, 2]) {
    const { nodes, edges } = tcuGraph({ functions: 80, seed }), view = await layoutElk(nodes, edges), at = new Map(view.nodes.map(n => [n.id, n]));
    assert.ok(validLayout(view));
    for (const e of view.edges) if (e.from !== e.to) {
      const a = at.get(e.from), b = at.get(e.to);
      all++;
      if (view.layoutDirection === 'DOWN' ? b.y >= a.y + a.h : b.x >= a.x + a.w) ahead++;
    }
    for (const [i, j] of routeOverlapConflicts(view.edges).pairs) assert.equal(view.edges[i].to, view.edges[j].to, '只有去往同一个函数的线在放不下时才汇在一起');
  }
  assert.ok(ahead > all * 0.9, `${ahead} / ${all}`);
});
