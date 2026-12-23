import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchServer } from '../scripts/lib/server.mjs';
import { loadModel, subgraph } from '../src/core/index.js';
import { graphOf, layoutElk, validLayout } from '../src/core/layout-elk.js';
import { routeLengthAndCrossings, textWidth } from '../src/core/layout-metrics.js';
import { pathCrossesBody, routeOverlapConflicts } from '../src/core/routing.js';

test('长目录和文件标题预留宽度且不覆盖相邻分组', async () => {
  const dir = 'a_very_long_directory_name_for_transmission_controller';
  const file = 'a_very_long_source_filename_for_transmission_controller.c';
  const nodes = [{ id: 'a', file: `${dir}/${file}` }, { id: 'b', file: 'other/b.c' }];
  const view = await layoutElk(nodes, [{ from: 'a', to: 'b', kind: 'direct', line: 1 }]);
  const boxes = [...view.groups, ...view.containers];
  for (const label of [dir, file]) {
    const box = boxes.find(b => b.label === label);
    assert.ok(box, label);
    assert.ok(box.w >= textWidth(label) + 20, `标题宽度不足: ${label}`);
  }
  const [a, b] = view.groups;
  assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
});

function assertMidpointPorts(view) {
  const byId = new Map(view.nodes.map((n) => [n.id, n]));
  for (const e of view.edges) for (const [id, p] of [[e.from, e.points[0]], [e.to, e.points.at(-1)]]) {
    const n = byId.get(id);
    assert.ok([[n.x + n.w / 2, n.y], [n.x + n.w / 2, n.y + n.h], [n.x, n.y + n.h / 2],
      [n.x + n.w, n.y + n.h / 2]].some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 0.5));
  }
}

test('多个调用方调用同一批目标时共用干线，所有调用记录及端点仍完整', async () => {
  const nodes = ['a', 'b', 'x', 'y'].map((id) => ({ id, name: id, file: 'dispatch.c' }));
  const edges = ['a', 'b'].flatMap((from) => ['x', 'y'].map((to) => ({ from, to, kind: 'direct' })));
  edges.push({ from: 'a', to: 'x', kind: 'fnptr', resolution: 'exact' });
  edges.forEach((e, i) => { e.line = i + 1; });
  for (const group of [true, false]) {
    const view = await layoutElk(nodes, edges, { group });
    assert.deepEqual(view.edges.map(({ points, ...e }) => e), edges);
    const metrics = routeLengthAndCrossings(view.edges);
    assert.ok(metrics.length < metrics.rawLength, '画面实际占线长度小于分别铺线');
    assert.equal(metrics.overlapLength, 0, '同样式走廊不计为冲突');
    assert.deepEqual(view.edges[0].points, view.edges.at(-1).points, '同端点同线型的调用保留同一条路径');
    assert.ok(view.edges.every((e) => view.nodes.every((n) => !pathCrossesBody(e.points, n))));
    assertMidpointPorts(view);
  }
});

test('密集跨文件调用共用收发通道，并保留不同线型、方向及递归', async () => {
  const nodes = Array.from({ length: 24 }, (_, i) => ({ id: 'f' + i, file: 'layer' + Math.floor(i / 8) + '.c' }));
  nodes.push({ id: 'state', kind: 'var', file: 'layer1.c' });
  const edges = [];
  for (let i = 0; i < 16; i++) for (const d of [0, 1, 3]) {
    const to = 8 * (1 + Math.floor(i / 8)) + (i + d) % 8;
    edges.push({ from: 'f' + i, to: 'f' + to, kind: d === 3 ? 'fnptr' : 'direct', ...(d === 3 && { resolution: 'exact' }), line: 10 + d });
  }
  edges.push({ from: 'f0', to: 'f8', kind: 'direct', change: 'added', line: 20 },
    { from: 'f8', to: 'state', kind: 'var', line: 21 }, { from: 'f9', to: 'state', kind: 'var', line: 22 },
    { from: 'f16', to: 'f8', kind: 'fnptr', line: 23 }, { from: 'f10', to: 'f10', kind: 'direct', line: 24 });
  const faces = edges.map(() => ['EAST', 'WEST']);
  faces[edges.findIndex((e) => e.line === 23)][0] = 'WEST';
  const ports = new Map(graphOf(nodes, edges, 'RIGHT', faces, true).edges.map((e) => [e.id, e]));
  const port = (from, line) => ports.get('e' + edges.findIndex((e) => e.from === from && e.line === line));
  assert.equal(port('f0', 10).sources[0], port('f0', 13).sources[0], '普通调用与函数指针同型');
  assert.equal(port('f0', 10).targets[0], port('f7', 11).targets[0], '两个调用方可在同一目标汇合');
  assert.notEqual(port('f0', 10).sources[0], port('f0', 20).sources[0], '变更颜色有独立端口');
  assert.notEqual(port('f8', 10).sources[0], port('f8', 21).sources[0], '同面的变量虚线有独立端口');
  assert.notEqual(port('f8', 10).targets[0], port('f16', 23).sources[0], '同一面接收与发出仍有方向');
  const view = await layoutElk(nodes, edges);
  assert.deepEqual(view.edges.map(({ points, ...e }) => e), edges.map(e => e.line === 23
    ? { ...e, levelEvidence: 'possible', levelBack: true }
    : e.from === e.to ? { ...e, levelBack: true } : e));
  const m = routeLengthAndCrossings(view.edges);
  assert.ok(m.length < m.rawLength * 0.8, '同一个函数发出的线应当合并');
  assert.equal(routeOverlapConflicts(view.edges).length, 0, '不同调用方的线不走同一段');
  assert.ok(m.crossings < edges.length, '多对多调用不能因分道而成倍增加可见交叉');
  assert.ok(view.edges.every((e) => view.nodes.every((n) => !pathCrossesBody(e.points, n))));
});

test('默认只使用 ELK：旧模式和坐标不覆盖布局，手工关系参与排版', async (t) => {
  const srv = await launchServer();
  t.after(() => srv.close());
  const url = srv.baseUrl + '/api/view?root=main.c::main&down=3&up=0';
  const before = await (await fetch(url)).json();
  assert.equal(before.layoutEngine, 'elk');
  assert.ok(before.groups.length, '默认打开带文件层级的 ELK 布局');
  const node = before.nodes.find((n) => n.id === 'main.c::main');
  const manual = { from: node.id, to: 'can.c::Can_GetRpm' };
  const res = await fetch(srv.baseUrl + '/api/layout', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ root: before.root, mode: 'group',
      nodes: { [node.id]: { x: 90000, y: 90000 } },
      edges: { [`${manual.from}->${manual.to}:0`]: { custom: true, points: [[1, 2], [3, 4]] } },
      manual: [manual] }),
  });
  assert.equal(res.status, 200);
  const after = await (await fetch(url)).json();
  assert.equal(after.edges.filter((e) => e.manual).length, 1, '保留手工关系');
  assert.notEqual(after.nodes.find((n) => n.id === node.id).x, 90000, '忽略旧固定坐标');
  const flagged = await (await fetch(url + '&fixed=1&optimal=0')).json();
  assert.deepEqual(flagged, after, '旧参数不能切回旧模式');
  // 画面里的函数带着上次的宽度，重新算要从没有尺寸的节点开始。
  const expected = await layoutElk(after.nodes.map(({ x, y, w, h, ...n }) => n), after.edges.map(({ points, ...e }) => e), { group: true, rootLabel: before.containers.find((c) => c.root).label });
  assert.deepEqual(after.nodes.map(({ id, x, y }) => ({ id, x, y })),
    expected.nodes.map(({ id, x, y }) => ({ id, x, y })), '全部节点由 ELK 排版');
  assert.deepEqual(after.edges.map((e) => e.points), expected.edges.map((e) => e.points), '手工关系也使用 ELK 路径');
  const byId = new Map(after.nodes.map((n) => [n.id, n]));
  for (const e of after.edges) {
    for (const [id, point] of [[e.from, e.points[0]], [e.to, e.points.at(-1)]]) {
      const n = byId.get(id);
      assert.ok([[n.x + n.w / 2, n.y], [n.x + n.w / 2, n.y + n.h],
        [n.x, n.y + n.h / 2], [n.x + n.w, n.y + n.h / 2]]
        .some((q) => Math.hypot(q[0] - point[0], q[1] - point[1]) < 0.5), '端点仍在四个中点上');
    }
  }
});

test('ELK 自递归线保留可见回环和两个不同的居中端口', async () => {
  const view = await layoutElk([{ id: 'f', name: 'f', file: 'loop.c' }], [{ from: 'f', to: 'f', kind: 'direct' }]);
  const n = view.nodes[0], points = view.edges[0].points;
  const ports = [[n.x + n.w / 2, n.y], [n.x + n.w / 2, n.y + n.h],
    [n.x, n.y + n.h / 2], [n.x + n.w, n.y + n.h / 2]];
  assert.notDeepEqual(points[0], points.at(-1));
  for (const p of [points[0], points.at(-1)]) assert.ok(ports.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 0.5));
  assert.ok(new Set(points.map((p) => p[0])).size > 1 && new Set(points.map((p) => p[1])).size > 1,
    '不能退化为同一直线往返');
});

test('细长调用链沿主流向单调排布，仍使用四中点端口', async () => {
  const nodes = Array.from({ length: 16 }, (_, i) => ({ id: 'n' + i, name: 'Task_' + i, file: 'chain.c' }));
  const edges = nodes.slice(1).map((n, i) => ({ from: nodes[i].id, to: n.id, kind: 'direct', line: i }));
  const view = await layoutElk(nodes, edges);
  const axis = view.layoutDirection === 'RIGHT' ? 'x' : 'y';
  const position = new Map(view.nodes.map((n) => [n.id, n[axis]]));
  assert.ok(edges.every((e) => position.get(e.from) < position.get(e.to)));
  assertMidpointPorts(view);
});

test('同一调用方的目标按调用先后沿横切轴排布，输出仍保留输入边顺序', async () => {
  const ids = ['caller', 'step3', 'step1', 'step2'];
  const calls = [3, 1, 2].map((rank) => ({
    from: 'caller', to: 'step' + rank, kind: 'direct', line: rank * 10, orderGroup: rank,
  }));
  for (const mode of ['同文件', '分文件', '有跨文件入边']) {
    const nodes = ids.map((id) => ({ id, file: mode === '分文件' ? id + '.c' : 'task.c', taskEntry: id === 'caller' }));
    const edges = [...calls];
    if (mode === '有跨文件入边') {
      nodes.push({ id: 'bootstrap', file: 'bootstrap.c' });
      edges.push({ from: 'bootstrap', to: 'caller', kind: 'direct', line: 1 });
    }
    const view = await layoutElk(nodes, edges);
    const axis = view.layoutDirection === 'RIGHT' ? 'y' : 'x';
    const position = new Map(view.nodes.map((n) => [n.id, n[axis]]));
    assert.ok(position.get('step1') < position.get('step2') && position.get('step2') < position.get('step3'), mode);
    assert.deepEqual(view.edges.map(({ points, ...e }) => e), edges);
    assertMidpointPorts(view);
  }
});

test('没有显式编号的源码调用顺序也约束画布中的跨文件目标排列', async () => {
  const nodes = ['caller', 'third', 'first', 'second'].map(id => ({
    id, file: id === 'caller' ? 'entry.c' : 'steps.c',
  }));
  const edges = ['third', 'first', 'second'].map((to, i) => ({
    from: 'caller', to, kind: i === 0 ? 'fnptr' : 'direct', line: [30, 10, 20][i],
  }));
  for (const group of [true, false]) {
    const view = await layoutElk(nodes, edges, { group });
    const axis = view.layoutDirection === 'RIGHT' ? 'y' : 'x';
    const positions = new Map(view.nodes.map(n => [n.id, n[axis]]));
    assert.ok(positions.get('first') < positions.get('second') && positions.get('second') < positions.get('third'));
    assert.deepEqual(view.edges.map(({ points, ...e }) => e), edges.map(e =>
      e.kind === 'fnptr' ? { ...e, levelEvidence: 'possible' } : e));
    assertMidpointPorts(view);
  }
});

test('数据流从写入函数经变量到读取函数，输出路径仍按存储端点顺序', async () => {
  const nodes = [{ id: 'reader', file: 'reader.c' }, { id: 'writer', file: 'writer.c' },
    { id: 'var::g', kind: 'var', file: 'state.c' }];
  for (const kind of ['var', 'df-read']) {
    const edges = [{ from: 'reader', to: 'var::g', kind, via: '读' },
      { from: 'writer', to: 'var::g', kind: 'var', via: '写' }];
    const view = await layoutElk(nodes, edges);
    const axis = view.layoutDirection === 'RIGHT' ? 'x' : 'y';
    const position = new Map(view.nodes.map((n) => [n.id, n[axis]]));
    assert.ok(position.get('writer') < position.get('var::g') && position.get('var::g') < position.get('reader'));
    assert.deepEqual(view.edges.map(({ points, ...e }) => e), edges);
    assertMidpointPorts(view);
  }
});

test('已保存的コール順以及变量指向读者的 df-read 使用实际语义顺序', async () => {
  const nodes = ['boot', 'last', 'first', 'middle'].map(id => ({ id, file: 'task.c' }));
  const calls = ['last', 'first', 'middle'].map((to, i) => ({
    from: 'boot', to, kind: 'direct', orderGroup: i + 1, label: { text: 'コール順' + [3, 1, 2][i] },
  }));
  const view = await layoutElk(nodes, calls);
  const cross = view.layoutDirection === 'RIGHT' ? 'y' : 'x';
  const positions = new Map(view.nodes.map(n => [n.id, n[cross]]));
  assert.ok(positions.get('first') < positions.get('middle') && positions.get('middle') < positions.get('last'));

  const accesses = [{ from: 'store', to: 'signal', kind: 'df-write', via: 'rpm' },
    { from: 'signal', to: 'load', kind: 'df-read', via: 'rpm' }];
  const flow = await layoutElk(['load','signal','store'].map(id => ({
    id, file: 'src/' + id + '.c', kind: id === 'signal' ? 'var' : 'function',
  })), accesses);
  const main = flow.layoutDirection === 'RIGHT' ? 'x' : 'y';
  const coords = new Map(flow.nodes.map(n => [n.id, n[main]]));
  assert.ok(coords.get('store') < coords.get('signal') && coords.get('signal') < coords.get('load'));
  assert.deepEqual(flow.edges.map(({ points, ...e }) => e), accesses);
});

test('跨文件变量布局减少向右绕行的台阶', async () => {
  const nodes = [['f', 'bsw/can.c'], ['buf', 'bsw/can.c'], ['len', 'bsw/can.c'],
    ['state', 'bsw/can.c'], ['fail', 'bsw/can.c'], ['gear', 'app/control.c'],
    ['tick', 'main.c'], ['rpm', 'main.c'], ['speed', 'main.c']]
    .map(([id, file]) => ({ id, file, name: id, w: id === 'f' ? 180.8 : 120, h: 44 }));
  const edges = nodes.slice(1).filter((n) => n.id !== 'len').map((n, line) => ({ from: 'f', to: n.id, kind: 'var', line }));
  const view = await layoutElk(nodes, edges);
  assert.ok(view.edges.find((e) => e.to === 'gear').points.length < 6, '比原先向右绕行的六点路径更简洁');
});

test('新增节点时已有函数留在原位或整体让开，删除与恢复后坐标和路径不漂移', async () => {
  const srv = await launchServer();
  try {
    const before = await (await fetch(srv.baseUrl + '/api/view?root=main.c::main')).json();
    const nodes = [...before.nodes, { id: 'v', name: 'global_var', kind: 'var', file: 'main.c', w: 120, h: 44 }];
    const edges = [...before.edges, { from: before.root, to: 'v', kind: 'var', line: 0 }];
    const added = await layoutElk(nodes, edges, { previous: before });
    assert.ok(validLayout(added));
    // 原先左右、上下分明的两个函数，加入变量后先后不变，且多数函数一动不动。
    const old = new Map(before.nodes.map((n) => [n.id, n])), now = new Map(added.nodes.map((n) => [n.id, n]));
    const still = before.nodes.filter((n) => now.get(n.id).x === n.x && now.get(n.id).y === n.y);
    assert.ok(still.length * 2 >= before.nodes.length, `${still.length} / ${before.nodes.length} 个函数留在原位`);
    for (const a of old.values()) for (const b of old.values()) {
      if (a.x + a.w <= b.x && a.y === b.y) assert.ok(now.get(a.id).x < now.get(b.id).x);
      if (a.y + a.h <= b.y && a.x === b.x) assert.ok(now.get(a.id).y < now.get(b.id).y);
    }
    const byId = new Map(added.nodes.map((n) => [n.id, n]));
    const removed = await layoutElk(before.nodes, before.edges, { previous: added });
    for (const n of removed.nodes) {
      assert.deepEqual([n.x, n.y], [byId.get(n.id).x, byId.get(n.id).y], '删除不挪动剩余节点');
    }
    // 变量挡住的线在它移走后可以拉直，其余一律不变。
    removed.edges.forEach((e, i) => {
      if (e.points.length > 2 || added.edges[i].points.length === 2) assert.deepEqual(e.points, added.edges[i].points);
    });
    let cycled = removed;
    for (let round = 0; round < 4; round++) {
      // 页面通过 JSON 传回 previous，空位快照也必须能往返。
      cycled = await layoutElk(nodes, edges, { previous: JSON.parse(JSON.stringify(cycled)) });
      assert.deepEqual(cycled.nodes.map((n) => [n.id, n.x, n.y]), added.nodes.map((n) => [n.id, n.x, n.y]),
        '反复取消、加入同一变量，函数不能逐轮下移');
      assert.deepEqual(cycled.groups, added.groups, '文件框不能逐轮增高');
      assert.equal(cycled.height, added.height, '画布不能逐轮增高');
      cycled = await layoutElk(before.nodes, before.edges, { previous: cycled });
    }
  } finally { await srv.close(); }
});

test('增量布局拒绝其他工程的画面坐标', async (t) => {
  const srv = await launchServer();
  t.after(() => srv.close());
  const url = srv.baseUrl + '/api/view?root=main.c::main';
  const previous = await (await fetch(url)).json();
  previous.projectId++;
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ previous }) });
  assert.equal(response.status, 409);
});

test('增量布局拒绝损坏的空位快照', async (t) => {
  const srv = await launchServer();
  t.after(srv.close);
  const url = srv.baseUrl + '/api/view?root=main.c::main';
  const previous = await (await fetch(url)).json();
  previous.layoutSlots = { nodes: [null], edges: [], groups: [], containers: [], width: 800, height: 600 };
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ previous }) });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /增量布局数据无效/);
});

test('变量关系可单独移出并恢复，不影响同一函数的其他变量引用', async (t) => {
  const srv = await launchServer({ target: 'samples/shared-state' });
  t.after(() => srv.close());
  const query = new URLSearchParams({
    roots: 'producer.c::Sensor_Update,consumer.c::Control_Read', down: '0', up: '0',
    vars: 'var::g_rpm,var::g_index',
  });
  const view = () => fetch(`${srv.baseUrl}/api/view?${query}`).then((r) => r.json());
  const edge = 'consumer.c::Control_Read->var::g_rpm:0';
  const toggle = async (restore) => {
    const response = await fetch(`${srv.baseUrl}/api/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ edges: [edge], restore }),
    });
    assert.equal(response.status, 200);
  };
  assert.equal((await view()).edges.length, 4);
  await toggle(false);
  const removed = await view();
  assert.equal(removed.edges.length, 3);
  assert.ok(!removed.edges.some((e) => `${e.from}->${e.to}:${e.line}` === edge));
  assert.ok(removed.edges.some((e) => e.from === 'consumer.c::Control_Read' && e.to === 'var::g_index'));
  await toggle(true);
  const restored = await view();
  assert.equal(restored.edges.length, 4);
  assert.equal(restored.layoutEngine, 'elk');
});


test('删除最后节点后恢复空图快照中的坐标', async (t) => {
  const srv = await launchServer();
  t.after(() => srv.close());
  const url = srv.baseUrl + '/api/view?root=main.c::main&up=0&down=0';
  const before = await (await fetch(url)).json();
  before.nodes[0].x += 90;
  const post = (endpoint, body) => fetch(srv.baseUrl + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('/api/delete', { nodes: [before.root] })).status, 200);
  const empty = await (await post('/api/view?root=main.c::main&up=0&down=0', { previous: before })).json();
  assert.equal(empty.nodes.length, 0);
  assert.equal(empty.layoutSlots.nodes[0].x, before.nodes[0].x);
  assert.equal((await post('/api/delete', { nodes: [before.root], restore: true })).status, 200);
  const restored = await (await post('/api/view?root=main.c::main&up=0&down=0', { previous: empty })).json();
  assert.deepEqual(restored.nodes.map((n) => [n.id, n.x, n.y]), before.nodes.map((n) => [n.id, n.x, n.y]));
});

test('多文件分层视图紧凑且接近 1:1，缩短相连函数距离并保持端口与无重叠', async () => {
  const tcuModel = loadModel('samples/tcu');
  const tick = tcuModel.functions.find((f) => f.name === 'SysTick_Handler');
  const tcuGraph = subgraph(tcuModel, tick.id, { up: 0, down: 5, maxNodes: 600 });
  const tcuView = await layoutElk(tcuGraph.nodes.map(({ bodyTokens, ...r }) => r), tcuGraph.edges, { group: true });
  const tcuAspect = tcuView.width / tcuView.height;
  assert.ok(tcuAspect >= 0.55 && tcuAspect <= 1.8, `tcu/SysTick_Handler aspect=${tcuAspect.toFixed(2)}`);
  assert.deepEqual(tcuView.edges.map(({ points, ...e }) => e), tcuGraph.edges);
  assertMidpointPorts(tcuView);

  const demoModel = loadModel('samples/demo');
  const mainFn = demoModel.functions.find((f) => f.name === 'main');
  const demoGraph = subgraph(demoModel, mainFn.id, { up: 1, down: 5, maxNodes: 600 });
  const demoView = await layoutElk(demoGraph.nodes.map(({ bodyTokens, ...r }) => r), demoGraph.edges, { group: true });
  const demoAspect = demoView.width / demoView.height;
  const byId = new Map(demoView.nodes.map((n) => [n.id, n]));
  let distSum = 0, distCnt = 0;
  for (const e of demoView.edges) {
    if (e.from === e.to) continue;
    const a = byId.get(e.from), b = byId.get(e.to);
    distSum += Math.hypot(a.x + a.w / 2 - (b.x + b.w / 2), a.y + a.h / 2 - (b.y + b.h / 2));
    distCnt++;
  }
  assert.ok(demoAspect >= 0.6 && demoAspect <= 1.6, `demo/main aspect=${demoAspect.toFixed(2)}`);
  assert.ok(demoView.width * demoView.height < 3.4e6, `demo/main area=${Math.round(demoView.width * demoView.height)}`);
  assert.ok(distSum / distCnt < 400, `demo/main avgDist=${Math.round(distSum / distCnt)}`);
  assert.deepEqual(demoView.edges.map(({ points, ...e }) => e), demoGraph.edges.map(e =>
    e.resolution === 'possible' ? { ...e, levelEvidence: 'possible' } : e));
  assertMidpointPorts(demoView);
});

test('固件的十个单测文件汇入 park_init 时使用多行多列布局并减少目录间留白', async () => {
  const tests = Array.from({ length: 10 }, (_, i) => `test_${i + 1}`);
  const appFiles = ['ti_shadow', 'main', 'pa7_hook', 'pa7_shadow', 'park', 'park_law'];
  const nodes = [
    ...tests.map((id) => ({ id, file: `firmware/tests/unit/${id}.c` })),
    ...appFiles.map((name) => ({ id: name === 'park' ? 'park_init' : name, file: `firmware/app/${name}.c` })),
    { id: 'park_mon', file: 'firmware/safety/park_mon.c' },
  ];
  const edges = [
    ...[...tests, ...appFiles.slice(0, 4)].map((from) => ({ from, to: 'park_init', kind: 'direct' })),
    ...['park_law', 'park_mon'].map((to) => ({ from: 'park_init', to, kind: 'direct' })),
  ];
  const view = await layoutElk(nodes, edges);
  const unitFiles = view.groups.filter((box) => box.id.startsWith('firmware/tests/unit/'));
  const unit = view.containers.find((box) => box.id === 'firmware/tests/unit');
  assert.equal(unitFiles.length, 10);
  assert.ok(new Set(unitFiles.map((box) => box.x)).size > 1);
  assert.ok(new Set(unitFiles.map((box) => box.y)).size > 1);
  assert.ok(unit.h < 650, `tests/unit 高度为 ${unit.h}`);
  const aspect = view.width / view.height;
  // 上限放到常用屏幕的比例：快速摆放给出 1.36，比原来的方形画布更省地方。
  assert.ok(aspect >= 0.75 && aspect <= 1.6, `画布宽高比为 ${aspect.toFixed(2)}`);
  const siblings = view.containers.filter((box) => box.depth === 2);
  const siblingBoundsArea = (Math.max(...siblings.map((b) => b.x + b.w)) - Math.min(...siblings.map((b) => b.x))) *
    (Math.max(...siblings.map((b) => b.y + b.h)) - Math.min(...siblings.map((b) => b.y)));
  const occupied = siblings.reduce((area, box) => area + box.w * box.h, 0);
  assert.ok(occupied / siblingBoundsArea > 0.6, '增加并排文件后，同层目录也应减少空白');
  assert.deepEqual(view.edges.map(({ points, ...edge }) => edge), edges);
  assert.ok(view.edges.every((e) => view.nodes.every((n) => !pathCrossesBody(e.points, n))));
  assertMidpointPorts(view);
});

test('存在目录层时，跨文件显式 callNumbers 调用同文件多个目标仍保持调用序单调', async () => {
  const nodes = [
    { id: 'a/main.c::main', name: 'main', file: 'a/main.c', kind: 'fn' },
    { id: 'a.c::n0', name: 'n0', file: 'a.c', kind: 'fn' },
    { id: 'a.c::n1', name: 'n1', file: 'a.c', kind: 'fn' },
    { id: 'a.c::n2', name: 'n2', file: 'a.c', kind: 'fn' },
    { id: 'group/a.c::n3', name: 'n3', file: 'group/a.c', kind: 'fn' },
    { id: 'd.c::n6', name: 'n6', file: 'd.c', kind: 'fn' },
  ];
  const edges = [
    { from: 'a/main.c::main', to: 'a.c::n0', line: 1, kind: 'direct', callNumbers: ['1'] },
    { from: 'a/main.c::main', to: 'a.c::n1', line: 2, kind: 'direct', callNumbers: ['2'] },
    { from: 'a/main.c::main', to: 'a.c::n2', line: 3, kind: 'direct', callNumbers: ['3'] },
    { from: 'd.c::n6', to: 'a.c::n1', line: 4, kind: 'direct' },
  ];
  const view = await layoutElk(nodes, edges, { rootLabel: 'p' });
  const axis = view.layoutDirection === 'RIGHT' ? 'y' : 'x';
  const pos = new Map(view.nodes.map((n) => [n.id, n[axis]]));
  assert.ok(pos.get('a.c::n0') < pos.get('a.c::n1') && pos.get('a.c::n1') < pos.get('a.c::n2'));
});
