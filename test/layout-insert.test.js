import test from 'node:test';
import assert from 'node:assert/strict';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { launchServer } from '../scripts/lib/server.mjs';
import { layoutElk, validLayout } from '../src/core/layout-elk.js';
import { FRESH_RATIO, insertIntoLayout, priceOf } from '../src/core/layout-insert.js';
import { placeCanvas } from '../src/core/placement.js';
import { exportSvg } from '../src/core/export-svg.js';
import { randomGraph, seeded, tcuGraph } from '../scripts/lib/tcu-graph.mjs';
import { checkBoxes, sized } from './fixtures/canvas-checks.mjs';

const part = ({ nodes, edges }, keep) => { const list = nodes.filter((n, i) => keep(n, i)), ids = new Set(list.map(n => n.id)); return { nodes: list, edges: edges.filter(e => ids.has(e.from) && ids.has(e.to)) }; };
const placed = (nodes, edges) => { const view = placeCanvas(nodes, edges); view.layoutBase = { n: nodes.length, price: priceOf(view) }; return view; };
const fresh = (nodes, edges) => () => placeCanvas(nodes, edges);
const where = view => new Map(view.nodes.map(n => [n.id, n]));

/** 原有函数的左右、上下先后不变：原来完全在左侧 / 上方的，之后不会跑到右侧 / 下方。 */
function sameOrder(before, after, kept) {
  const a = where(before), b = where(after);
  for (const p of kept) for (const q of kept) {
    if (p === q) continue;
    const [p0, q0, p1, q1] = [a.get(p), a.get(q), b.get(p), b.get(q)];
    if (p0.x + p0.w <= q0.x && p0.y < q0.y + q0.h && q0.y < p0.y + p0.h) assert.ok(p1.x < q1.x, `${p} 与 ${q} 左右颠倒`);
    if (p0.y + p0.h <= q0.y && p0.x < q0.x + q0.w && q0.x < p0.x + p0.w) assert.ok(p1.y < q1.y, `${p} 与 ${q} 上下颠倒`);
  }
}

test('逐个新增函数：已有函数少动，先后不变，画面始终合法', () => {
  for (const [functions, seed, variables] of [[90, 1, 0], [70, 2, 12], [110, 3, 0]]) {
    const all = tcuGraph({ functions, seed, variables }), nodes = sized(all.nodes), start = Math.floor(functions / 2);
    let view = placed(...Object.values(part({ nodes, edges: all.edges }, (n, i) => i < start))), moved = 0, steps = 0, replaced = 0;
    for (let size = start + 1; size <= nodes.length; size++) {
      const now = part({ nodes, edges: all.edges }, (n, i) => i < size), grown = insertIntoLayout(view, now.nodes, now.edges, { fresh: fresh(now.nodes, now.edges) });
      if (!grown.view) { replaced++; view = { ...grown.fresh, layoutBase: { n: size, price: priceOf(grown.fresh) } }; continue; }
      checkBoxes(grown.view, { gap: 9 });
      sameOrder(view, grown.view, view.nodes.map(n => n.id));
      moved += grown.moved / grown.kept; steps++;
      view = { ...grown.view, edges: now.edges };
    }
    assert.ok(moved / steps < 0.15, `平均挪动了 ${(moved / steps * 100).toFixed(0)}% 的函数`);
    assert.ok(replaced <= 2, `重新摆放了 ${replaced} 次`);
    const ratio = priceOf(view) / priceOf(placeCanvas(nodes, all.edges));
    assert.ok(ratio < FRESH_RATIO * 1.05, `长到 ${nodes.length} 个后比重新摆放贵 ${ratio.toFixed(2)} 倍`);
  }
});

test('框里有空位时已有内容一个都不动', () => {
  const nodes = sized([['a', 'app/main.c'], ['b', 'app/main.c'], ['c', 'app/main.c'], ['d', 'app/main.c'], ['lib', 'lib/math.c'], ['x', 'lib/other.c'], ['y', 'lib/other.c'], ['z', 'lib/other.c']].map(([id, file]) => ({ id, name: id, file })));
  const edges = [['a', 'b'], ['a', 'c'], ['b', 'd'], ['d', 'lib']].map(([from, to], i) => ({ from, to, kind: 'direct', line: i + 1 }));
  const view = placed(nodes, edges), hole = view.nodes.find(n => n.id === 'd');
  // 删掉 d 之后原位留空，新函数应当用上这块空地。
  const left = { ...view, nodes: view.nodes.filter(n => n.id !== 'd'), edges: edges.filter(e => e.from !== 'd' && e.to !== 'd').map(e => ({ ...e, points: [[0, 0], [1, 0]] })) };
  const next = [...nodes.filter(n => n.id !== 'd'), { id: 'e', name: 'e', file: 'app/main.c', w: hole.w, h: hole.h }], calls = [...edges.filter(e => e.from !== 'd' && e.to !== 'd'), { from: 'b', to: 'e', kind: 'direct', line: 9 }];
  const grown = insertIntoLayout(left, next, calls, {});
  assert.equal(grown.moved, 0);
  const e = grown.view.nodes.find(n => n.id === 'e');
  assert.deepEqual([e.x, e.y], [hole.x, hole.y]);
  assert.deepEqual([grown.view.width, grown.view.height], [view.width, view.height]);
});

test('新文件和新目录整块放入，已有框保持原大小', () => {
  const all = tcuGraph({ functions: 60 }), nodes = sized(all.nodes), view = placed(nodes, all.edges);
  const extra = sized(['Plant_Run', 'Plant_Step', 'Plant_Read'].map((name, i) => ({ id: name, name, file: `model/plant/${i < 2 ? 'plant' : 'input'}.c` })));
  const edges = [...all.edges, { from: nodes[1].id, to: 'Plant_Run', kind: 'direct', line: 90 }, { from: 'Plant_Run', to: 'Plant_Step', kind: 'direct', line: 3 }, { from: 'Plant_Step', to: 'Plant_Read', kind: 'direct', line: 5 }];
  const grown = insertIntoLayout(view, [...nodes, ...extra], edges, {});
  checkBoxes(grown.view, { gap: 9 });
  assert.deepEqual(grown.view.containers.filter(c => c.id.startsWith('model')).map(c => [c.id, c.depth]), [['model', 1], ['model/plant', 2]]);
  assert.deepEqual(grown.view.groups.filter(g => g.id.startsWith('model')).map(g => g.label).sort(), ['input.c', 'plant.c']);
  const before = new Map(view.groups.map(g => [g.id, g]));
  for (const g of grown.view.groups) if (before.has(g.id)) assert.deepEqual([g.w, g.h], [before.get(g.id).w, before.get(g.id).h]);
});

test('一次加入许多函数也合法；多于原有的一半时按价格决定去留', () => {
  for (const seed of [1, 2, 3, 4]) {
    const all = tcuGraph({ functions: 100, seed }), nodes = sized(all.nodes), start = part({ nodes, edges: all.edges }, (n, i) => i < 60);
    const grown = insertIntoLayout(placed(start.nodes, start.edges), nodes, all.edges, { fresh: fresh(nodes, all.edges) });
    assert.equal(grown.added, 40);
    if (grown.view) checkBoxes(grown.view, { gap: 9 });
    else assert.ok(grown.ratio > FRESH_RATIO);
  }
});

test('新函数按调用顺序插进同伴之间', () => {
  let same = 0, wrong = 0;
  for (let seed = 1; seed <= 24; seed++) {
    const all = tcuGraph({ functions: 70, seed }), nodes = sized(all.nodes), start = part({ nodes, edges: all.edges }, (n, i) => i < 45);
    const { view } = insertIntoLayout(placed(start.nodes, start.edges), nodes, all.edges, { fresh: fresh(nodes, all.edges) });
    if (!view) continue;
    const at = where(view), known = new Set(start.nodes.map(n => n.id));
    for (const list of Map.groupBy(all.edges, e => e.from).values()) for (let i = 1; i < list.length; i++) {
      const a = at.get(list[i - 1].to), b = at.get(list[i].to);
      if (a.group !== b.group || known.has(a.id) && known.has(b.id)) continue;
      same++;
      if (b.x <= a.x && b.y <= a.y) wrong++;
    }
  }
  assert.ok(same > 100 && wrong <= same * 0.12, `${wrong} / ${same} 对与调用顺序相反`);
});

test('新增项与某一行或某一列的同伴对齐', () => {
  let all = 0, askew = 0;
  for (let seed = 1; seed <= 16; seed++) {
    const { nodes: raw, edges } = tcuGraph({ functions: 60, seed }), nodes = sized(raw), start = part({ nodes, edges }, (n, i) => i < 40);
    const { view } = insertIntoLayout(placed(start.nodes, start.edges), nodes, edges, { fresh: fresh(nodes, edges) });
    if (!view) continue;
    const old = new Set(start.nodes.map(n => n.id));
    for (const n of view.nodes) if (!old.has(n.id)) {
      const mates = view.nodes.filter(k => k !== n && k.group === n.group);
      if (!mates.length) continue;
      all++;
      if (!mates.some(k => Math.abs(k.x - n.x) < 0.5 || Math.abs(k.y - n.y) < 0.5)) askew++;
    }
  }
  assert.ok(all > 100 && askew <= all * 0.03, `${askew} / ${all} 个新增函数没有对齐`);
});

test('一次加入许多函数时整个文件统一加宽；只加一个时不动别的函数', () => {
  const name = { a: 'Get', b: 'Set', c: 'Run' }, nodes = sized([...'abc'].map(id => ({ id, name: name[id], file: 'app/main.c' })).concat({ id: 'z', name: 'Mul', file: 'lib/math.c' }));
  const edges = [['a', 'b'], ['a', 'c'], ['c', 'z']].map(([from, to], i) => ({ from, to, kind: 'direct', line: i + 1 })), view = placed(nodes, edges);
  const long = { id: 'd', name: 'ClutchTorqueLimit', file: 'app/main.c' }, call = { from: 'a', to: 'd', kind: 'direct', line: 9 };
  const grown = insertIntoLayout(view, [...nodes, ...sized([long])], [...edges, call], {}).view, own = grown.nodes.filter(n => n.file === 'app/main.c');
  checkBoxes(grown, { gap: 9 });
  assert.equal(new Set(own.map(n => n.w)).size, 1);
  assert.ok(own[0].w > view.nodes[0].w);
  // 四十个函数里加一个：不到二十分之一，原有函数的宽度不变。
  const all = tcuGraph({ functions: 40 }), base = sized(all.nodes), before = placed(base, all.edges), file = before.groups.find(g => before.nodes.filter(n => n.group === g.id).length > 2).id;
  const one = insertIntoLayout(before, [...base, { ...long, file, w: 190, h: 44 }], [...all.edges, { ...call, from: base.find(n => n.file === file).id }], {}).view;
  for (const n of before.nodes) assert.equal(where(one).get(n.id).w, n.w);
});

test('名字只比同伴长一点的新函数压到同样宽，右侧的函数不为几个像素让位', () => {
  const nodes = [...'abcd'].map(id => ({ id, name: id, file: id === 'd' ? 'lib/math.c' : 'app/main.c', w: id === 'd' ? 120 : 160, h: 44 }));
  const edges = [['a', 'b'], ['a', 'c'], ['c', 'd']].map(([from, to], i) => ({ from, to, kind: 'direct', line: i + 1 })), view = placed(nodes, edges);
  for (const [w, same] of [[168, true], [190, false]]) {
    const next = [...nodes.map(({ w, ...n }) => ({ ...n, w: n.id === 'd' ? 120 : 150 })), { id: 'e', name: 'e', file: 'app/main.c', w, h: 44 }];
    const grown = insertIntoLayout(view, next, [...edges, { from: 'b', to: 'e', kind: 'direct', line: 9 }], {}).view, at = where(grown), old = where(view);
    assert.equal(at.get('e').w, same ? 160 : 190);
    if (!same) continue;
    assert.equal(at.get('d').x - at.get('a').x, old.get('d').x - old.get('a').x);
    // 压窄过的函数下次新增时仍是这个宽度，不会弹回去。
    const more = insertIntoLayout({ ...grown, edges: [] }, [...next, { id: 'f', name: 'f', file: 'lib/math.c', w: 120, h: 44 }], [...edges, { from: 'd', to: 'f', kind: 'direct', line: 3 }], {}).view;
    for (const n of grown.nodes) assert.equal(where(more).get(n.id).w, n.w);
  }
});

test('比重新摆放贵三成以上才放弃原画面', () => {
  const all = tcuGraph({ functions: 80 }), nodes = sized(all.nodes), start = part({ nodes, edges: all.edges }, (n, i) => i < 79), view = placed(start.nodes, start.edges);
  const add = previous => insertIntoLayout(previous, nodes, all.edges, { fresh: fresh(nodes, all.edges) });
  const near = add(view);
  assert.ok(near.view, '紧凑的画面就地放入');
  // 同一画面拉长一倍半：位置都合法，但连线和占地远超重新摆放。
  const stretch = by => ({ ...view, width: view.width * by, layoutBase: undefined, groups: view.groups.map(g => ({ ...g })), containers: view.containers.map(c => ({ ...c })),
    nodes: view.nodes.map(n => ({ ...n })) });
  const far = stretch(1), roots = far.containers.filter(c => !c.id.includes('/'));
  const last = roots.reduce((a, b) => a.x > b.x ? a : b), shift = view.width * 1.5;
  for (const list of [far.nodes, far.groups, far.containers]) for (const b of list) if ((b.group || b.id) === last.id || (b.group || b.id).startsWith(last.id + '/')) b.x += shift;
  far.width += shift;
  const result = add(far);
  assert.equal(result.view, undefined);
  assert.ok(result.ratio > FRESH_RATIO, `比值 ${result.ratio}`);
  assert.equal(result.fresh.nodes.length, 80);
  // 差一点没到三成：仍然保留。
  const some = stretch(1), mild = view.width * 0.12;
  for (const list of [some.nodes, some.groups, some.containers]) for (const b of list) if ((b.group || b.id) === last.id || (b.group || b.id).startsWith(last.id + '/')) b.x += mild;
  some.width += mild;
  assert.ok(add(some).view, '稍微松散的画面仍就地放入');
});

test('随机画面上反复增删，重叠和归属始终正确', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const rnd = seeded(seed * 31), all = randomGraph(seed, { most: 50 }), nodes = sized(all.nodes);
    if (nodes.length < 6) continue;
    let shown = new Set(nodes.filter(() => rnd() < 0.5).map(n => n.id));
    if (!shown.size) shown.add(nodes[0].id);
    let now = part({ nodes, edges: all.edges }, n => shown.has(n.id)), view = placed(now.nodes, now.edges);
    for (let step = 0; step < 6; step++) {
      for (const n of nodes) if (rnd() < 0.12) { if (shown.has(n.id) && shown.size > 2) shown.delete(n.id); else shown.add(n.id); }
      now = part({ nodes, edges: all.edges }, n => shown.has(n.id));
      const known = where(view);
      if (now.nodes.every(n => known.has(n.id)) || !now.nodes.some(n => known.has(n.id))) continue;
      const grown = insertIntoLayout(view, now.nodes, now.edges, { fresh: fresh(now.nodes, now.edges) });
      view = grown.view ? { ...grown.view, edges: now.edges } : placed(now.nodes, now.edges);
      checkBoxes(view, { gap: 9 });
      assert.deepEqual(new Set(view.nodes.map(n => n.id)), shown);
    }
  }
});

test('经过布线的新增：没动过的连线原样保留，只补新增和受影响的', async () => {
  const all = tcuGraph({ functions: 74 }), base = part(all, (n, i) => i < 70), key = e => `${e.from}>${e.to}:${e.line}`;
  const before = await layoutElk(base.nodes, base.edges, { rootLabel: 'demo' }), old = where(before), routes = new Map(before.edges.map(e => [key(e), JSON.stringify(e.points)]));
  const stayed = [];
  for (let k = 70; k < 74; k++) {
    const next = part(all, (n, i) => i < 70 || i === k), after = await layoutElk(next.nodes, next.edges, { rootLabel: 'demo', previous: JSON.parse(JSON.stringify(before)) });
    assert.ok(validLayout(after));
    const still = new Set(after.nodes.filter(n => old.has(n.id) && n.x === old.get(n.id).x && n.y === old.get(n.id).y).map(n => n.id));
    stayed.push(still.size);
    const both = after.edges.filter(e => still.has(e.from) && still.has(e.to)), same = both.filter(e => JSON.stringify(e.points) === routes.get(key(e)));
    assert.ok(same.length >= both.length * 0.7, `${same.length} / ${both.length} 条连线没有变`);
    // 同样的输入再来一次，结果相同。
    if (k === 70) assert.deepEqual(await layoutElk(next.nodes, next.edges, { rootLabel: 'demo', previous: JSON.parse(JSON.stringify(before)) }), after);
  }
  assert.ok(stayed.sort((a, b) => a - b)[2] >= 56, `留在原位的函数数 ${stayed}`);
});

test('无头浏览器：连续新增两个函数再逐个撤销，每一步都回到当时的画面', async (t) => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const srv = await launchServer({ target: 'samples/demo' });
  t.after(() => srv.close());
  const page = await launchCdp({ url: `${srv.baseUrl}/` });
  t.after(() => page.close());
  // 机器忙时首次载入 ELK 要好几秒。
  const { evaluate, waitFor, pressKey } = page, count = '__cg.view.nodes.length', slow = { timeoutMs: 60000 };
  const shape = async () => JSON.parse(await evaluate(`JSON.stringify([__cg.view.nodes.map(n => [n.id, n.x, n.y]).sort(), __cg.view.edges.map(e => [e.from, e.to, e.points]), __cg.view.groups.map(g => [g.id, g.x, g.y, g.w, g.h]).sort(), __cg.view.width, __cg.view.height])`));
  // 上一次画面还没换完时页面会忽略新的操作，因此每一步都等它自己结束。
  const step = async (action) => {
    await evaluate(`import('/lib/hooks.js').then(({ hooks }) => { window.stepDone = false; ${action}.finally(() => { window.stepDone = true; }); })`);
    await waitFor('window.stepDone', slow);
  };
  await waitFor('__cg.view?.projectId', slow);
  await step("hooks.loadView(['main.c::main'], { up: 0, down: 2 })");
  await waitFor(`${count} > 8`, slow);
  const hidden = await evaluate(`(async () => {
    const shown = new Set(__cg.view.nodes.map(n => n.id)), ids = [], walk = n => { for (const f of n.functions || []) if (!shown.has(f.id)) ids.push(f.id); for (const c of n.children || []) walk(c); };
    walk(await (await fetch('/api/tree')).json());
    return ids.slice(0, 2);
  })()`);
  assert.equal(hidden.length, 2);
  const steps = [await shape()];
  for (const id of hidden) {
    const before = steps.at(-1)[0].length;
    await step(`hooks.addFunction(${JSON.stringify(id)})`);
    await waitFor(`${count} === ${before + 1}`, slow);
    steps.push(await shape());
  }
  // 已有函数至多整体让开，新增之后仍能认出原来的画面。
  const first = new Map(steps[0][0].map(([id, x, y]) => [id, [x, y]])), still = steps[2][0].filter(([id, x, y]) => first.get(id)?.[0] === x && first.get(id)?.[1] === y);
  assert.ok(still.length * 2 >= first.size, `${still.length} / ${first.size} 个函数留在原位`);
  for (const step of [steps[1], steps[0]]) {
    await pressKey({ key: 'z', code: 'KeyZ', vk: 90, modifiers: 2 });
    // 按钮恢复可用才算这一步撤销完，之前再按 Ctrl+Z 会被忽略。
    await waitFor(`${count} === ${step[0].length} && !document.getElementById('clearCanvas').disabled`, slow);
    assert.deepEqual(await shape(), step);
  }
});

test('画面有一部分在负坐标上时，新增不挪动它，边框和导出把它装进去', async () => {
  const all = tcuGraph({ functions: 74 }), base = part(all, (n, i) => i < 70), before = await layoutElk(base.nodes, base.edges, { rootLabel: 'demo' });
  const [dx, dy] = [-900, -700], moved = JSON.parse(JSON.stringify(before));
  for (const b of [...moved.nodes, ...moved.groups, ...moved.containers]) { b.x += dx; b.y += dy; }
  for (const e of moved.edges) e.points = e.points.map(([x, y]) => [x + dx, y + dy]);
  moved.width += dx; moved.height += dy;
  for (const k of [70, 71]) {
    const next = part(all, (n, i) => i < 70 || i === k), run = previous => layoutElk(next.nodes, next.edges, { rootLabel: 'demo', previous: JSON.parse(JSON.stringify(previous)) });
    const here = await run(before), there = await run(moved), at = where(here);
    assert.ok(validLayout(there));
    for (const n of there.nodes) assert.ok(Math.abs(n.x - at.get(n.id).x - dx) < 1e-6 && Math.abs(n.y - at.get(n.id).y - dy) < 1e-6, n.id);
    const root = there.containers.find(c => c.root), inner = [...there.nodes, ...there.groups];
    assert.ok(inner.every(b => b.x > root.x && b.y > root.y && b.x + b.w < root.x + root.w && b.y + b.h < root.y + root.h));
    const [x, y, w, h] = exportSvg(there).match(/viewBox="([^"]+)"/)[1].split(' ').map(Number);
    assert.ok(inner.every(b => b.x >= x && b.y >= y && b.x + b.w <= x + w && b.y + b.h <= y + h));
  }
});
