import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutElk, validLayout } from '../src/core/layout-elk.js';
import { routeLengthAndCrossings, textWidth } from '../src/core/layout-metrics.js';
import { canvasModel, serialRows } from '../src/core/placement.js';
import { openWorkspace } from './fixtures/workspace.js';

test('同父目录或文件按实际尺寸选横排、纵排或折行，长标题和大图不拉成长条', async () => {
  for (const dir of [true, false]) for (const n of [2, 3, 5, 65]) {
    const count = Math.min(n, 5);
    const paths = Array.from({ length: count }, (_, i) =>
      'app/modules/' + (n === 5 ? '长标题_控制流程_采集和计算阶段_' : '') + (count - i) + (dir ? '' : '.c'));
    const nodes = [{ id: 'start', file: 'outside/start.c' }], edges = [];
    for (let i = 0; i < n; i++) {
      const id = 'f' + i;
      edges.push({ from: nodes.at(-1).id, to: id, kind: 'direct', line: i + 1 });
      nodes.push({ id, file: paths[Math.floor(i * count / n)] + (dir ? '/step.c' : '') });
    }
    const view = await layoutElk(nodes.reverse(), edges, { groupMode: 'file' });
    assert.ok(validLayout(view));
    assert.deepEqual(view.edges.map(({ points, ...edge }) => edge), edges);
    assert.deepEqual(view.nodes.map(v => v.id).sort(), nodes.map(v => v.id).sort());
    const boxes = paths.map(path => (dir ? view.containers : view.groups).find(b => b.id === path));
    assert.ok(boxes.every(b => b.w >= textWidth(b.label)));
    assert.ok(Math.max(view.width, view.height) / Math.min(view.width, view.height) < 1.6, JSON.stringify(boxes));
    for (let i = 1; i < count; i++) {
      const a = boxes[i - 1], b = boxes[i];
      const sameRow = a.y < b.y + b.h && b.y < a.y + a.h;
      const nextRow = b.y >= a.y + a.h && a.x < b.x + b.w && b.x < a.x + a.w;
      assert.ok(sameRow || nextRow, JSON.stringify(boxes));
    }
    if (n === 65) assert.ok(boxes.every((b, i) => !i || b.x >= boxes[i - 1].x + boxes[i - 1].w));
  }
});

test('不同宽度的串行框折行时，跨行线让出相邻水平直线的端口', async () => {
  for (const [dir, count] of [[true, 12], [false, 8], [false, 12]]) {
    const nodes = [{ id: 'Start', file: 'outside/start.c' }], edges = [];
    for (let i = 0; i < count; i++) {
      const label = 'module_' + String(i).padStart(2, '0') + (i % 3 ? '' : '_长目录名称_油压控制与换挡阶段说明');
      const id = 'S' + i;
      edges.push({ from: nodes.at(-1).id, to: id, kind: 'direct', line: i + 1 });
      nodes.push({ id, name: id + (i % 4 ? '' : '_MuchLongerFunctionNameForSizing'),
        file: 'root/mod/' + label + (dir ? '/step.c' : '.c') });
    }
    const view = await layoutElk(nodes, edges, { groupMode: 'file' });
    assert.ok(validLayout(view));
    assert.ok(Math.max(view.width, view.height) / Math.min(view.width, view.height) < 1.4);
    assert.deepEqual(view.edges.map(({ points, ...edge }) => edge), edges);
    const metrics = routeLengthAndCrossings(view.edges);
    assert.equal(metrics.crossings, 0);
    assert.equal(metrics.overlapLength, 0);
    for (let i = 1; i < view.edges.length; i++) {
      assert.notDeepEqual(view.edges[i - 1].points.at(-1), view.edges[i].points[0]);
    }
  }
});

test('点重新排版将竖长串行目录折成相邻的行，窄窗口看全部能容纳整图', async t => {
  const names = [...'ABCDE'];
  const extra = { 'outside/start.c': 'void Start(void) { Stage_A(); }' };
  const positions = [['outside/start.c::Start', 70, 160]];
  names.forEach((name, i) => {
    const file = 'app/modules/' + name + '/step.c';
    extra[file] = 'void Stage_' + name + '(void) { ' + (names[i + 1] ? 'Stage_' + names[i + 1] + '();' : '') + ' }';
    positions.push([file + '::Stage_' + name, 284, 160 + i * 164]);
  });
  const ws = await openWorkspace(t, { bookmarks: false, extra });
  if (!ws) return;
  await ws.post('/api/page', { roots: ['outside/start.c::Start'], up: 0, down: 6, groupMode: 'file', positions });
  const u = await ws.window();
  await u.br.waitFor('window.__cg?.view?.nodes.length === 6');
  const read = () => u.evaluate(`(() => {
    const { view, cam } = window.__cg, rect = document.getElementById('cv').getBoundingClientRect();
    const boxes = view.containers.filter(c => c.id.startsWith('app/modules/'));
    return { cols: new Set(boxes.map(b => b.x)).size, rows: new Set(boxes.map(b => b.y)).size,
      edges: view.edges.map(e => [e.from, e.to]).sort(), ratio: view.width / view.height,
      fits: cam.x >= 0 && cam.y >= 0 && cam.x + view.width * cam.k <= rect.width + 1 && cam.y + view.height * cam.k <= rect.height + 1 };
  })()`);
  const before = await read();
  assert.equal(before.cols, 1);
  await u.click('#resetLayout');
  await u.settle();
  const after = await read();
  assert.ok(after.cols > 1 && after.rows > 1 && after.ratio > 0.75 && after.ratio < 1.35);
  assert.equal(after.edges.length, 5);
  assert.deepEqual(after.edges, before.edges);
  await u.br.send('Emulation.setDeviceMetricsOverride', { width: 480, height: 820, deviceScaleFactor: 1, mobile: false });
  await u.settle();
  await u.click('#fitView');
  await u.settle();
  assert.ok((await read()).fits);
});

test('串行判定合并重复边，按变量读写方向连接，拒绝分支、汇合、环路及借道框外的链', () => {
  const nodes = [...'abcde'].map(id => ({ id, file: 'mod/' + id + '.c' }));
  nodes.push({ id: 'x', file: 'outside/start.c' });
  const order = (...pairs) => serialRows(canvasModel(nodes,
    pairs.map(([from, to]) => ({ from, to })))).get('mod');
  const chain = ['ab', 'bc', 'cd', 'de'];
  assert.deepEqual(order('xa', ...chain, 'bc'), nodes.slice(0, 5).map(n => n.file));
  for (const pair of ['ac', 'ae', 'ea', 'xb', 'bx']) assert.equal(order(...chain, pair), undefined);
  assert.equal(order('ab', 'bc', 'de', 'ed'), undefined);
  assert.equal(order('ab', 'bx', 'xc', 'cd', 'de'), undefined);
  const flow = [{ from: 'a', to: 'b', kind: 'var', via: '写' }, { from: 'c', to: 'b', kind: 'var', via: '读' }];
  const trio = nodes.slice(0, 3);
  assert.deepEqual(serialRows(canvasModel(trio, flow)).get('mod'), trio.map(n => n.file));
  assert.equal(serialRows(canvasModel(trio, flow, { group: false })).size, 0);
  nodes.push({ id: 'y', file: 'mod/a.c' });
  assert.equal(order(...chain, 'yb'), undefined, '同一文件的不同函数汇入下一个文件');
});

function network(access) {
  const functions = ['task', 'sample', 'update', 'calc', 'check', 'exec', 'report', 'send'];
  const variables = ['speed', 'delay', 'valid', 'value'];
  const nodes = [...functions, ...variables].map(id => ({
    id, name: id, file: 'app/control/main.c', kind: variables.includes(id) ? 'var' : 'fn',
  }));
  const edges = ['01', '02', '05', '23', '24', '56', '57'].map(([a, b], i) =>
    ({ from: functions[a], to: functions[b], kind: 'direct', line: i + 1 }));
  access.forEach((peers, i) => [...peers].forEach((p, j) => edges.push({
    from: functions[p], to: variables[i], kind: 'var', via: j ? '读' : '写', line: edges.length + 1,
  })));
  return { nodes, edges };
}

test('同文件多个函数互调并读写四个变量，给读写线和调用标注留出通道', async () => {
  for (const [access, maxCrossings, maxBends] of [
    [['134', '125', '246', '357'], 3, 32],
    [['12347', '23467', '1456', '3567'], 6, 50],
  ]) {
    const { nodes, edges } = network(access);
    const view = await layoutElk(nodes, edges);
    assert.ok(validLayout(view));
    assert.equal(view.groups.length, 1);
    assert.deepEqual(view.edges.map(({ points, ...edge }) => edge), edges);
    const metrics = routeLengthAndCrossings(view.edges);
    assert.equal(metrics.overlapLength, 0);
    assert.ok(metrics.crossings <= maxCrossings && metrics.bends <= maxBends, JSON.stringify(metrics));
    for (const a of view.nodes) for (const b of view.nodes) if (a !== b) {
      const dx = Math.max(a.x - b.x - b.w, b.x - a.x - a.w);
      const dy = Math.max(a.y - b.y - b.h, b.y - a.y - a.h);
      assert.ok(dx >= 70 || dy >= 40, a.id + ' 与 ' + b.id + ' 间距过窄');
    }
    const again = await layoutElk(nodes, edges);
    assert.deepEqual(again.nodes, view.nodes);
    assert.deepEqual(again.edges, view.edges);
  }
});

function branches(a, b, shared) {
  const nodes = [], edges = [];
  const add = (id, file, kind = 'fn') => nodes.push({ id, name: id, file, kind });
  const link = (from, to, via) => edges.push({ from, to, line: edges.length + 1,
    ...(via ? { kind: 'var', via } : { kind: 'direct' }) });
  for (const [prefix, count] of [['source', a], ['control', b]]) {
    for (let i = 0; i < count; i++) {
      const id = prefix + i;
      add(id, 'app/' + prefix + '/' + id + '.c');
      if (i) link(prefix + (i - 1), id);
    }
  }
  if (shared) {
    add('signal', 'app/source/source' + (a - 1) + '.c', 'var');
    link('source' + (a - 1), 'signal', '写');
    link('control' + (b - 1), 'signal', '读');
  } else link('source' + (a - 1), 'control' + (b - 1));
  if (a === 10) for (let i = 0; i < b; i++) for (const j of [0, 1]) {
    const id = 'extra' + i + '_' + j;
    add(id, 'app/control/control' + i + '.c');
    link('control' + i, id);
  }
  return { nodes, edges };
}

test('深度不同的并列目录按末端调用或共享变量对齐，文件分栏紧凑摆放', async () => {
  for (const [a, b, shared] of [[10, 8, false], [10, 8, true], [34, 28, false]]) {
    const { nodes, edges } = branches(a, b, shared);
    const view = await layoutElk(nodes, edges);
    assert.ok(validLayout(view));
    const at = new Map(view.nodes.map(n => [n.id, n]));
    assert.notEqual(at.get('source0').y, at.get('control0').y);
    assert.ok(new Set(view.nodes.filter(n => n.id.startsWith('source')).map(n => n.x)).size > 1);
    const bridge = view.edges.find(e => shared ? e.via === '读' : e.to === 'control' + (b - 1) && e.from.startsWith('source'));
    assert.equal(bridge.points.length, 2, '相连端点直接对齐');
    const [left, right] = view.containers.filter(d => d.depth === 2).sort((a, b) => a.x - b.x);
    assert.ok(right.x - left.x - left.w <= 32);
    const used = left.w * left.h + right.w * right.h;
    const area = (right.x + right.w - left.x) * (Math.max(left.y + left.h, right.y + right.h) - Math.min(left.y, right.y));
    assert.ok(used / area > 0.8, '目录间留白过多');
    assert.ok(view.width / view.height > 0.75 && view.width / view.height < 2);
  }
});

test('超过分层试排上限时也只放宽网状文件内部的间距', async () => {
  const { nodes, edges } = network(['134', '125', '246', '357']);
  for (let i = 0; i < 110; i++) {
    nodes.push({ id: 'step' + i, file: 'app/modules/group' + Math.floor(i / 5) + '.c' });
    if (i) edges.push({ from: 'step' + (i - 1), to: 'step' + i, kind: 'direct' });
  }
  const view = await layoutElk(nodes, edges);
  assert.ok(validLayout(view));
  const local = view.nodes.filter(n => n.file === 'app/control/main.c');
  for (const a of local) for (const b of local) if (a !== b) {
    const dx = Math.max(a.x - b.x - b.w, b.x - a.x - a.w);
    const dy = Math.max(a.y - b.y - b.h, b.y - a.y - a.h);
    assert.ok(dx >= 80 || dy >= 46);
  }
  const steps = view.nodes.filter(n => n.file === 'app/modules/group0.c');
  assert.ok(steps.some(a => steps.some(b => b.x - a.x === a.w + 40 && b.y === a.y)), '纯调用链保持紧凑');
});
