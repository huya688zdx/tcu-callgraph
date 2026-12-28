/** 选中函数时写在画布上的东西互不遮挡：名牌、箭头、连线标签、文件标题、AI 标记，以及两种颜色的线。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { demo, open } from './fixtures/canvas-page.js';

test('逐个选中每个函数：名牌不出画布，不盖住标签、进来的箭头、自己文件的标题和相关函数', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  await run(`const tree = await (await fetch('/api/tree')).json(), ids = []; (function walk(n) { for (const f of n.functions || []) ids.push(f.id); for (const c of n.children || []) walk(c); })(tree);
    window.shown = 0; T.hooks.loadView(ids.slice(0, 25), { up: 1, down: 2 }).then(() => { T.stopCamAnim(); window.shown = 1; });`);
  await page.waitFor('window.shown', { timeoutMs: 60000 });
  const check = `const P = await import('/lib/paint.js'); const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const bad = []; let seen = 0; const { state, cam, els } = T, W = els.cv.clientWidth, H = els.cv.clientHeight;
    for (const n of state.view.nodes.slice(...range)) {
      T.fit(); if (mode !== 'fit') Object.assign(cam, { k: mode, x: W / 2 - (n.x + n.w / 2) * mode, y: H / 2 - (n.y + n.h / 2) * mode });
      state.selected = n.id;
      const { plate, tags, labels, focus, titles } = T.captionPlan(), { k } = cam, p = Math.max(1, 1 / k);
      if (!plate) continue;
      const b = plate.at, why = []; seen++;
      if (b.x * k + cam.x < 0 || b.y * k + cam.y < 0 || (b.x + b.w) * k + cam.x > W || (b.y + b.h) * k + cam.y > H) why.push('出界');
      if (b.w * k > 420) why.push('过宽');
      if (labels.some(l => hit(l.rect, b))) why.push('标签');
      for (const [e, role] of focus.relations.edgeRoles) if (role !== 'out') {
        const [a, q] = e.to === n.id ? [e.points.at(-1), e.points.at(-2)] : [e.points[0], e.points[1]], dx = Math.sign(q[0] - a[0]) * 13 * p, dy = Math.sign(q[1] - a[1]) * 13 * p;
        if (hit(b, { x: Math.min(a[0], a[0] + dx) - 1, y: Math.min(a[1], a[1] + dy) - 1, w: Math.abs(dx) + 2, h: Math.abs(dy) + 2 })) { why.push('箭头'); break; }
      }
      if ([...focus.nodes.keys()].some(id => id !== n.id && hit(b, state.view.nodes.find(m => m.id === id)))) why.push('相关函数');
      const g = state.view.groups.find(g => g.id === n.group), title = titles.get(g), tag = tags.get(g);
      if (g && !tag && !(title?.size * k >= 6.5)) why.push('没有文件名');
      if (g && hit(b, tag || { x: title.x + 12, y: title.y + 5, w: P.textWidth(title.text, title.size), h: 16 })) why.push('文件标题');
      if (why.length) bad.push([mode, n.name, ...why]);
    }
    state.selected = null; return { bad, seen };`;
  let seen = 0;
  for (const mode of ['fit', 0.2, 0.36, 0.75, 1]) {
    for (let at = 0; at < 60; at += 6) { // 分段求值，单次不超过上限
      const result = await run(`const mode = ${JSON.stringify(mode)}, range = [${at}, ${at + 6}]; ${check}`);
      assert.deepEqual(result.bad, []);
      seen += result.seen;
    }
  }
  assert.ok(seen > 80);
});

test('调用方和被调用的线共用干线时外沿并排可见，线芯和箭头保留原色', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  const colours = await run(`${demo} const v = T.state.view;
    v.edges = [{ from: 'b', to: 'a', line: 1, kind: 'direct', change: 'existing', points: [[400,62],[260,62],[260,300],[110,300],[110,104]] }, { from: 'a', to: 'c', line: 2, kind: 'direct', change: 'existing', points: [[110,104],[110,300],[260,300],[260,162],[400,162]] }];
    T.state.selected = 'a'; T.draw(); T.draw();
    const d = devicePixelRatio, { cam, els } = T;
    const seen = (x0, y0, x1, y1) => { const { data } = els.ctx.getImageData(Math.round((x0 * cam.k + cam.x) * d), Math.round((y0 * cam.k + cam.y) * d), Math.max(1, Math.round((x1 - x0) * cam.k * d)), Math.max(1, Math.round((y1 - y0) * cam.k * d)));
      let caller = 0, callee = 0, core = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 65) continue;
        const [r, g, b] = data.subarray(i, i + 3);
        if (r > g + 20 && b > g + 10) caller++;
        if (b > r + 30 && b > g + 15) callee++;
        if (Math.max(r, g, b) < 65 && data[i + 3] > 200) core++;
      }
      return [caller, callee, core]; };
    return { vertical: seen(250, 200, 270, 201), horizontal: seen(180, 290, 181, 310), port: seen(98, 110, 122, 122) };`);
  for (const [where, [caller, callee, core]] of Object.entries(colours)) assert.ok(caller >= 2 && callee >= 2 && core >= 2, `${where}: 调用方 ${caller} 被调用方 ${callee} 线芯 ${core}`);
  // 没有共用时线仍在原来的位置
  const still = await run(`${demo} T.state.selected = 'a'; T.draw(); const d = devicePixelRatio, { cam, els } = T; const at = (x, y) => [...els.ctx.getImageData(Math.round((x + cam.x) * d), Math.round((y + cam.y) * d), 1, 1).data].slice(0, 3); return at(330, 162);`);
  assert.deepEqual(still, [44, 44, 42]);
});

test('AI 强调的函数同时是选中函数的调用关系时，紫色外圈和 AI 标记与关系标记并存', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  const purple = (setup) => run(`${demo} T.state.selected = 'a'; ${setup} T.draw(); T.draw(); const d = devicePixelRatio, { cam, els } = T; const n = T.state.view.nodes.find(n => n.id === 'c');
    const { data } = els.ctx.getImageData(Math.round((n.x - 14 + cam.x) * d), Math.round((n.y - 14 + cam.y) * d), Math.round((n.w + 28) * d), Math.round((n.h + 28) * d)); let count = 0, blue = 0;
    for (let i = 0; i < data.length; i += 4) { if (Math.abs(data[i] - 124) < 14 && Math.abs(data[i + 1] - 58) < 14 && Math.abs(data[i + 2] - 237) < 14) count++; if (Math.abs(data[i] - 24) < 14 && Math.abs(data[i + 1] - 95) < 14 && Math.abs(data[i + 2] - 165) < 14) blue++; } return [count, blue];`);
  const [none] = await purple('');
  const [both, blue] = await purple(`T.state.aiOverlay = { action: 'highlight', nodeIds: ['c'], edgeKeys: [] };`);
  assert.equal(none, 0);
  assert.ok(both > 300 && blue > 300, `紫 ${both} 蓝 ${blue}`);
});

test('整图预览：目录名一个不少，互不重叠；普通连线不比放大时粗', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  const result = await run(`${demo} const v = T.state.view;
    const box = (id, x, y, w, h) => ({ id, label: id.split('/').pop(), depth: id.split('/').length, x, y, w, h });
    v.containers = [v.containers[0], box('common', 0, -20, 1500, 900), box('common/app', 20, 12, 700, 800), box('common/app/shift', 40, 44, 640, 740), box('vehicle', 1600, -20, 420, 700), box('vehicle/A88T', 1620, 12, 380, 640), box('tiny', 1600, 760, 320, 100), box('tiny/Z144', 1604, 764, 312, 92)];
    v.groups = [{ id: 'common/app/shift/f.c', label: 'f.c', x: 60, y: 90, w: 560, h: 420, depth: 4 }]; v.nodes.forEach(n => { n.group = v.groups[0].id; n.x += 60; n.y += 90; }); Object.assign(v.nodes[4], { x: 1606, y: 806, w: 308 }); // 占住下边框，Z144 没有别处可写
    const P = await import('/lib/paint.js'), { sceneOf } = await import('/lib/scene-index.js'); T.cam.k = 0.2; T.draw();
    const plan = P.titlePlan(sceneOf(v), 0.2), rects = v.containers.filter(c => plan.has(c)).map(c => plan.get(c));
    const overlap = rects.some((a, i) => rects.some((b, j) => i < j && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h));
    const widths = new Set(), S = CanvasRenderingContext2D.prototype, stroke = S.stroke; S.stroke = function (p) { if (p) widths.add(Math.round(this.lineWidth * 100) / 100); return p ? stroke.call(this, p) : stroke.call(this); };
    for (const k of [0.15, 0.3, 1]) { T.cam.k = k; T.draw({ repaint: true }); } S.stroke = stroke;
    return { text: rects.map(r => r.text), overlap, widths: [...widths] };`);
  assert.deepEqual(result, { text: ['common', 'app', 'shift', 'vehicle', 'A88T', 'tiny/Z144'], overlap: false, widths: [1.4] });
});

test('两种 SVG 导出里的函数名不超出自己的框，完整名称留在提示里', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  const long = 'App_Shift_TorqueCoordination_RequestedGearRatioTransitionMonitoring_Update_10ms';
  const svg = await run(`${demo} T.state.view.nodes[0].name = '${long}'; T.draw(); return (await import('/lib/svg.js')).buildSVG();`);
  const { exportSvg } = await import('../src/core/export-svg.js');
  const server = exportSvg({ nodes: [{ id: 'a', name: long, file: 'f.c', group: 'f.c', line: 1, x: 40, y: 60, w: 140, h: 44 }, { id: 'b', name: 'Fn_b', file: 'f.c', group: 'f.c', line: 1, x: 400, y: 60, w: 140, h: 44 }], edges: [], width: 600, height: 300 });
  for (const text of [svg, server]) {
    const [, shown] = new RegExp(`<title>${long}</title>([^<]+)</text>`).exec(text) || [];
    assert.ok(shown && shown.length < 24 && long.includes(shown.replaceAll('…', '')), shown);
    assert.match(text, />Fn_b(\(\))?<\/text>/);
  }
});

test('大图上拖动函数：松手不等精修，后台换上的折线与当场精修完全相同，撤销后作废', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  const setup = `const H = await import('/lib/history.js'); T.show(T.makeView(300, 5), { x: 0, y: 0, k: 0.8 }); H.history.stack = []; H.history.idx = -1; H.pushHistory();
    const degree = new Map(); for (const e of T.state.view.edges) for (const id of [e.from, e.to]) degree.set(id, (degree.get(id) || 0) + 1);
    const hub = T.state.view.nodes.filter(n => n.kind !== 'var').sort((a, b) => degree.get(b.id) - degree.get(a.id))[0];
    Object.assign(T.cam, { x: T.els.cv.clientWidth / 2 - (hub.x + hub.w / 2) * 0.8, y: T.els.cv.clientHeight / 2 - (hub.y + hub.h / 2) * 0.8 });
    T.selectNode(hub.id); T.state.moveTarget = { kind: 'node', item: hub, view: T.state.view }; T.draw();`;
  await run(setup);
  const [x, y] = await run('return T.at(T.state.selected)');
  const drag = () => page.drag(x, y, x + 30, y + 14, { steps: 5 });
  await drag();
  assert.equal(await run(`const L = await import('/lib/refine-later.js'); window.L = L; window.step = (await import('/lib/history.js')).history.idx; return Boolean(L.pendingRefine(T.state.view))`), true, '精修在后台');
  // 用同一时刻的数据当场算一遍
  await run(`const v = structuredClone(T.state.view), { affected, movedIds } = L.pendingRefine(T.state.view), { refineRoutes } = await import('/lib/refine-routes.js');
    window.compute = () => { refineRoutes(v, movedIds, affected.map(i => v.edges[i])); return JSON.stringify(v.edges.map(e => e.points)); };`);
  await page.waitFor('!L.pendingRefine(T.state.view)', { timeoutMs: 60000 });
  assert.equal(await run('return JSON.stringify(T.state.view.edges.map(e => e.points)) === compute()'), true);
  assert.equal(await run(`const H = await import('/lib/history.js'); return H.history.idx === step && H.history.stack[step] === H.snapshotView()`), true, '记录的是精修后的画面');
  // 精修期间撤销：结果不能套到旧位置上
  await run(setup);
  await drag();
  const before = await run(`const H = await import('/lib/history.js'); const pending = Boolean(L.pendingRefine(T.state.view)); H.undo(); return [pending, JSON.stringify(T.state.view.edges.map(e => e.points))]`);
  await page.waitFor('!L.pendingRefine(T.state.view)', { timeoutMs: 60000 });
  assert.deepEqual(before, [true, await run('return JSON.stringify(T.state.view.edges.map(e => e.points))')]);
});

test('双击解锁后底图就备好，拖动中每帧只画被拖的函数和它的线；其余画面与整张重画相同', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  const seen = await run(`T.show(T.makeView(120, 3), { x: -200, y: -300, k: 0.6 }); const v = T.state.view, n = v.nodes[20]; Object.assign(T.cam, { x: 500 - n.x * 0.6, y: 400 - n.y * 0.6 }); T.draw(); T.state.selected = n.id; T.state.moveTarget = { kind: 'node', item: n, view: v }; T.draw(); await new Promise(r => setTimeout(r, 1200)); T.state.dragNode = { node: n, view: v }; T.state.dragNodeGuides = [];
    let texts = 0; const P = CanvasRenderingContext2D.prototype, f = P.fillText; P.fillText = function (...a) { texts++; return f.apply(this, a); };
    const counts = []; for (let i = 0; i < 6; i++) { n.x += 5; n.y += 2; texts = 0; T.draw({ geometryUnchanged: true }); counts.push(texts); } P.fillText = f;
    const captions = () => { const { plate, tags } = T.captionPlan(true); return [plate.at, ...[...tags].flatMap(([g, tag]) => [tag, { x: g.x, y: g.y, w: g.w, h: 26 }])]; }, texts2 = captions();
    const moving = T.pixels(); T.state.dragNode = T.state.moveTarget = null; T.draw({ geometryUnchanged: true }); T.draw({ geometryUnchanged: true }); const full = T.pixels(); texts2.push(...captions());
    // 名牌和文件标签在拖动时少避让几个对象，位置可能不同；被拖的函数和它的线底下少垫一层退淡的旧画面；屏外小签在拖动时不画。只比较其余部分。
    const own = v.edges.filter(e => e.from === n.id || e.to === n.id).flatMap(e => e.points.slice(1).map(([x, y], i) => ({ x: Math.min(x, e.points[i][0]), y: Math.min(y, e.points[i][1]), w: Math.abs(x - e.points[i][0]), h: Math.abs(y - e.points[i][1]) })));
    const d = devicePixelRatio, W = T.els.cv.width, { x, y, k } = T.cam;
    const masks = [...texts2, n, ...own].map(b => [(b.x * k + x - 14) * d, ((b.x + b.w) * k + x + 14) * d, (b.y * k + y - 14) * d, ((b.y + b.h) * k + y + 14) * d]);
    let different = 0; for (let i = 0; i < full.length; i++) if (Math.abs(full[i] - moving[i]) > 12) { const px = (i >> 2) % W, py = Math.floor((i >> 2) / W); if (!T.hintAt(px / d, py / d) && !masks.some(([l, r, t, b]) => px > l && px < r && py > t && py < b)) different++; } return { counts, different, total: v.nodes.length };`);
  assert.ok(seen.counts.every((c) => c < 25), JSON.stringify(seen.counts)); // 整张画要六十次左右
  assert.ok(seen.different < 300, `${seen.different} 个通道不同`);
});

test('停下来后四周的余量已经画好；平移中一帧最多补一条，不会几张位图一起补', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  const strips = await run(`T.show(T.makeView(240, 3), { x: -300, y: -300, k: 0.8 }); await new Promise(r => setTimeout(r, 2500)); // 标签在后台摆好、位图补全
    let clips = 0; const P = CanvasRenderingContext2D.prototype, clip = P.clip; P.clip = function (...a) { clips++; return clip.apply(this, a); };
    const out = []; for (let i = 0; i < 60; i++) { T.cam.x -= 14; T.cam.y -= 5; clips = 0; T.draw({ cameraOnly: true }); out.push(clips); } P.clip = clip; return out;`);
  assert.deepEqual([...new Set(strips)].sort(), [0, 1]);
  assert.ok(strips.slice(0, 6).every((n) => n === 0), '起步时直接搬位图');
});
