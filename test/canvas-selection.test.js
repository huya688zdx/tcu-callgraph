/** 真实浏览器里的画布：点选规则、各状态的可辨认性、位图缓存失效、重绘工作量与空闲。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';

/** 页面里用的合成视图：文件框里排函数，折线共用干线，带变量、新增、删除和标签。 */
function makeView(count, seed) {
  let s = seed >>> 0;
  const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), s | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const nodes = [], groups = [], edges = [], per = 6;
  for (let i = 0; i < count; i++) {
    const f = Math.floor(i / per), gx = 60 + (f % 4) * 560, gy = 90 + Math.floor(f / 4) * 320, file = `app/m${f}/file_${f}.c`, isVar = i % 11 === 10;
    if (i % per === 0) groups.push({ id: file, label: `file_${f}.c`, x: gx, y: gy, w: 470, h: 250, depth: 2 });
    nodes.push({ id: isVar ? 'var::v' + i : file + '::Mod' + f + '_Step' + i, name: isVar ? 'g_State' + i : 'Mod' + f + '_Step' + i, file, group: file, line: i + 3, kind: isVar ? 'var' : 'fn',
      change: i % 7 === 3 ? 'added' : i % 13 === 5 ? 'modified' : 'existing', x: gx + 24 + (i % 2) * 230, y: gy + 44 + Math.floor((i % per) / 2) * 66, w: 180, h: 44 });
  }
  const add = (a, b, extra = {}) => {
    const A = nodes[a], B = nodes[b];
    if (!A || !B || a === b || A.kind === 'var' || edges.some((e) => e.from === A.id && e.to === B.id)) return;
    const y1 = A.y + 22, y2 = B.y + 22, right = B.x > A.x + A.w, x1 = right ? A.x + A.w : A.x, x2 = right ? B.x : B.x + B.w, tx = right ? x1 + 14 : x1 - 14, lane = B.y - 11, ex = right ? x2 - 12 : x2 + 12;
    edges.push({ from: A.id, to: B.id, line: edges.length + 1, kind: B.kind === 'var' ? 'var' : 'direct', ...(B.kind === 'var' ? { via: ['读', '写', '读写'][edges.length % 3] } : {}),
      change: edges.length % 9 === 4 ? 'added' : edges.length % 14 === 6 ? 'deleted' : 'existing', points: [[x1, y1], [tx, y1], [tx, lane], [ex, lane], [ex, y2], [x2, y2]], ...extra });
  };
  for (let i = 1; i < count; i++) { add(Math.floor((i - 1) / 3), i); if (rnd() < 0.4) add(i, Math.floor(rnd() * count)); }
  const W = 60 + 4 * 560, H = 90 + Math.ceil(groups.length / 4) * 320;
  const containers = [{ id: '', label: 'demo', root: true, depth: 0, x: 0, y: 0, w: W, h: H + 40 }, { id: 'app', label: 'app', depth: 1, x: 24, y: 30, w: W - 48, h: H - 20 }];
  return { nodes, edges, groups, containers, width: W, height: H + 40, root: nodes[0].id, roots: [nodes[0].id] };
}

async function open(t, options = {}) {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return null; }
  const server = await launchServer();
  t.after(() => server.close());
  const page = await launchCdp({ url: server.baseUrl, width: 1400, height: 900, ...options });
  t.after(() => page.close());
  await page.waitFor('Boolean(window.__cg?.view)');
  await page.evaluate(`(async () => {
    const { api } = await import('/lib/api.js'), { hooks } = await import('/lib/hooks.js');
    // 合成视图里的函数不在工程中，详情与落库一律在页面内应答。
    api.node = async (id) => ({ id, name: id, file: 'x.c', line: 1, callers: [], callees: [], inE: [], outE: [] });
    api.reportPage = async () => ({ ok: true }); api.overlay = api.layout = async () => ({ ok: true }); api.pairDataflow = async () => ({ ok: true, paths: [], nodes: [] });
    window.T = { ...await import('/lib/state.js'), ...await import('/lib/render.js'), ...await import('/lib/camera.js'), ...await import('/lib/menu.js'), hooks };
    T.labels = await import('/lib/edge-labels.js');
    T.makeView = ${makeView};
    T.show = (view, camera) => {
      T.stopCamAnim();
      Object.assign(T.state, { view: { projectId: T.pid ??= T.state.view.projectId, ...view }, selected: null, selectedEdge: null, selectedLabel: null, multiSelection: null, moveTarget: null, pairFlow: null,
        hover: null, hoverEdges: null, hoverRelation: null, recent: null, flash: null, ctxBox: null, aiOverlay: null, presentation: null, aiHover: null, trunkHits: null, prevTrunkHits: null, linkFrom: null, at: 0 });
      Object.assign(T.cam, camera || { x: 20, y: 60, k: 1 });
      T.draw();
    };
    T.at = (id) => { const n = T.state.view.nodes.find((n) => n.id === id), r = T.els.cv.getBoundingClientRect(), { x, y, k } = T.cam; return [r.x + x + (n.x + n.w / 2) * k, r.y + y + (n.y + n.h / 2) * k]; };
    T.point = (wx, wy) => { const r = T.els.cv.getBoundingClientRect(), { x, y, k } = T.cam; return [r.x + x + wx * k, r.y + y + wy * k]; };
    // 叠到画布底色上再比较：半透明像素还原出的颜色本身带舍入误差，看到的颜色才是要核对的。
    T.pixels = () => {
      const { data } = T.els.ctx.getImageData(0, 0, T.els.cv.width, T.els.cv.height);
      for (let i = 0; i < data.length; i += 4) { const a = data[i + 3] / 255; for (let c = 0; c < 3; c++) data[i + c] = Math.round(data[i + c] * a + 246 * (1 - a)); data[i + 3] = 255; }
      return data;
    };
  })()`);
  const run = (code) => page.evaluate(`(async () => { ${code} })()`);
  return { page, run, server };
}

const demo = `T.show({ nodes: [['a',40,60],['b',400,40],['c',400,140],['d',400,240],['far',40,360]].map(([id,x,y]) => ({ id, name: 'Fn_' + id, file: 'f.c', group: 'f.c', line: 1, kind: 'fn', change: 'existing', x, y, w: 140, h: 44 })),
  edges: [['b',62],['c',162],['d',262]].map(([to, y], i) => ({ from: 'a', to, line: i + 1, kind: 'direct', change: 'existing', points: [[180,82],[260,82],[260,y],[400,y]] })),
  groups: [{ id: 'f.c', label: 'f.c', x: 20, y: 10, w: 560, h: 420, depth: 1 }], containers: [{ id: '', label: 'demo', root: true, depth: 0, x: 0, y: -30, w: 900, h: 600 }], width: 900, height: 600 });`;

test('点选规则：点函数只选函数，再点不变，点空白、Esc 逐层清空，共线与端点按次序切换', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  await run(demo);
  const clickAt = async (code) => { const [x, y] = await run(`return ${code}`); await page.click(x, y); };
  const click = (id) => clickAt(`T.at('${id}')`);
  const press = (key, vk) => page.pressKey({ key, code: key, vk });
  const now = () => run(`const s = T.state; return [s.selected, s.selectedEdge?.to ?? null, s.multiSelection?.hits?.length ?? s.multiSelection?.nodes?.size ?? 0, s.ctxBox?.id ?? null, s.pairFlow?.ids.length ?? 0, s.moveTarget?.kind ?? null]`);

  await click('a');
  assert.deepEqual(await now(), ['a', null, 0, 'f.c', 0, null]);
  await click('a');
  assert.deepEqual(await now(), ['a', null, 0, 'f.c', 0, null], '再点已选中的函数保持选中');
  await click('b');
  assert.deepEqual(await now(), ['b', null, 0, 'f.c', 0, null], '点相连的函数也是选中函数');
  await press('Escape', 27);
  assert.deepEqual(await now(), [null, null, 0, null, 0, null]);

  // 干线 [180..260, 82] 由三条线共用
  const trunk = `T.point(215, 82)`, seen = [];
  for (let i = 0; i < 5; i++) { await clickAt(trunk); const [, to, group] = await now(); seen.push(group || to); }
  assert.deepEqual(seen, [3, 'b', 'c', 'd', 3]);
  await click('a');
  assert.deepEqual((await now()).slice(0, 3), [null, 'b', 3], '共线时点端点先看经过它的分支');
  for (const to of ['b', 'c', 'd']) { await click('a'); assert.deepEqual((await now()).slice(0, 2), [null, to]); }
  await click('a');
  assert.equal((await now())[0], 'a', '轮完后选中函数本身');

  await clickAt('T.point(330, 162)');
  assert.deepEqual((await now()).slice(0, 3), [null, 'c', 0]);
  await clickAt('T.point(330, 162)');
  assert.deepEqual((await now()).slice(0, 3), [null, 'c', 0], '再点单独的一条线保持选中');
  await clickAt('T.point(60, 200)');
  assert.deepEqual(await now(), [null, null, 0, 'f.c', 0, null], '框内空白选中这个框');
  await clickAt('T.point(700, 300)');
  assert.deepEqual(await now(), [null, null, 0, null, 0, null], '工程根框的留白清空点选');

  // 平移不算点击：多选和选中都保留
  await click('b');
  const [px, py] = await run('return T.point(700, 300)');
  await page.drag(px, py, px + 60, py + 20, { steps: 4 });
  assert.equal((await now())[0], 'b');
  const shift = async (id) => { const [x, y] = await run(`return T.at('${id}')`); for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, modifiers: 8 }); };
  await shift('c');
  assert.deepEqual((await now()).slice(0, 3), [null, null, 2], '已选中的函数并入多选');
  await page.drag(px, py, px - 60, py - 20, { steps: 4 });
  assert.equal((await now())[2], 2);
  await shift('b'); await shift('c');
  assert.deepEqual(await now(), [null, null, 0, null, 0, null]);

  const ctrl = async (id) => { const [x, y] = await run(`return T.at('${id}')`); for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, modifiers: 2 }); };
  await ctrl('a'); await ctrl('b');
  assert.equal((await now())[4], 2);
  await clickAt('T.point(700, 300)');
  assert.deepEqual(await now(), [null, null, 0, null, 0, null], '点空白同时结束两点追踪');

  // 双击解锁移动：第一次 Esc 只退出移动，第二次才清空
  const [ax, ay] = await run(`return T.at('a')`);
  await page.click(ax, ay);
  for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: ax, y: ay, button: 'left', clickCount: 2 });
  assert.deepEqual((await now()).filter((_, i) => i === 0 || i === 5), ['a', 'node']);
  await press('Escape', 27);
  assert.deepEqual((await now()).filter((_, i) => i === 0 || i === 5), ['a', null]);
  await press('Escape', 27);
  assert.equal((await now())[0], null);

  // 右键菜单打开时 Esc 只收菜单
  await page.rightClick(ax, ay);
  await page.waitFor(`document.getElementById('ctxMenu').classList.contains('show')`);
  await press('Escape', 27);
  assert.equal((await now())[0], 'a');
  await press('Escape', 27);
  assert.equal((await now())[0], null);
});

test('命中与画面一致：退淡后隐藏的标签点不到，函数框压在标题之上，离开画布后不留提示和高亮', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  await run(demo);
  const result = await run(`const { state } = T, v = state.view;
    const other = { from: 'far', to: 'd', line: 9, kind: 'direct', change: 'existing', points: [[180,382],[470,382],[470,284]], labels: [{ id: 'a0', preset: 'task', text: 'TASK:5ms', border: '#2C2C2A', color: '#2C2C2A', dx: 0, dy: 0 }] };
    v.edges.push(other); T.draw();
    const r = other._lbs[0].rect, p = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    const visible = T.labels.hitLabel(p)?.edge === other;
    T.selectNode('a');
    const hidden = T.labels.hitLabel(p);
    T.selectNode('d');
    const related = T.labels.hitLabel(p)?.edge === other;
    T.selectNode(null);
    // 函数框移到标题栏上：画在上面的先命中
    const n = v.nodes.find(n => n.id === 'b'); n.y = 14; T.draw();
    return { visible, hidden, related };`);
  assert.deepEqual(result, { visible: true, hidden: null, related: true });
  const [x, y] = await run('return T.point(420, 20)');
  await page.click(x, y);
  assert.equal(await run('return T.state.selected'), 'b');
  await run('T.selectNode(null)');
  const [hx, hy] = await run(`return T.at('c')`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hx, y: hy });
  assert.equal(await run('return T.state.hover'), 'c');
  assert.equal(await run('return T.els.cv.style.cursor'), 'pointer');
  await page.waitFor(`document.getElementById('tooltip').style.opacity === '1' && document.getElementById('tooltip').textContent.includes('Fn_c')`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 60, y: 20 });
  assert.deepEqual(await run(`return [T.state.hover, T.els.tooltip.style.opacity]`), [null, '0']);
  // 靠近右下角时提示翻到指针内侧，不出画布
  await run(`Object.assign(T.cam, { x: T.els.cv.clientWidth - 550, y: T.els.cv.clientHeight - 290, k: 1 }); T.draw();`);
  const [ex, ey] = await run(`return T.at('d')`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ex, y: ey });
  await page.waitFor(`document.getElementById('tooltip').style.opacity === '1'`);
  assert.ok(await run(`const a = T.els.tooltip.getBoundingClientRect(), b = T.els.cv.getBoundingClientRect(); return a.right <= b.right && a.bottom <= b.bottom && a.left >= b.left && a.top >= b.top`));
});

test('各状态在灰度下仍能分开：选中框明显重于其它外框，关系线只有一条颜色均匀的线', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  await run(demo);
  const shot = `const at = (wx, wy) => { const { cam, els } = T, d = devicePixelRatio, [r, g, b, a] = els.ctx.getImageData(Math.floor((wx * cam.k + cam.x) * d), Math.floor((wy * cam.k + cam.y) * d), 1, 1).data; const m = a / 255; const mix = c => c * m + 246 * (1 - m); return { r: mix(r), g: mix(g), b: mix(b), gray: 0.3 * mix(r) + 0.59 * mix(g) + 0.11 * mix(b) }; };
    // 从框的左边中部向外量，统计深色像素的厚度
    const weight = (id) => { const n = T.state.view.nodes.find(n => n.id === id); let sum = 0; for (let i = 0; i < 8; i++) sum += Math.max(0, 225 - at(n.x + 30, n.y + n.h + (i + 0.5) / T.cam.k).gray); return Math.round(sum); };`;
  for (const k of [1, 0.4, 0.2]) {
    const r = await run(`T.cam.k = ${k}; T.selectNode('a'); T.draw(); ${shot}
      const weights = Object.fromEntries(['a', 'b', 'c', 'd', 'far'].map(id => [id, weight(id)]));
      const line = [];
      for (let i = -6; i <= 6; i++) line.push(at(330, 162 + i / T.cam.k));
      return { weights, line: line.map(p => Math.round(p.gray)), mid: line[6] };`);
    assert.ok(r.weights.a > 1.5 * Math.max(r.weights.b, r.weights.c, r.weights.d), `${k}: ${JSON.stringify(r.weights)}`);
    assert.ok(r.weights.far < r.weights.b, '无关函数最轻');
    // 横切一条关系线只经过一次「浅 → 深 → 浅」，没有线芯加光晕的多层结构
    const dark = r.line.map((g) => g < 150);
    assert.equal(dark.filter((d, i) => d && !dark[i - 1]).length, 1, JSON.stringify(r.line));
    assert.ok(r.mid.b > r.mid.r + 60, '被调用的线用蓝色');
  }
  // 同一条干线上叠多少条，颜色都一样
  const uniform = await run(`T.cam.k = 1; T.selectNode('a'); T.draw(); ${shot} return [at(230, 82), at(330, 162)].map(p => [p.r, p.g, p.b].map(Math.round))`);
  assert.deepEqual(uniform[0], uniform[1]);
});

test('位图缓存：任意修改之后的画面与从零画出的画面相同', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  // 分几段跑，每段都在 15 秒的单次求值上限之内；随机数与画面状态在段之间延续。
  const names = await run(`
    let s = 20261222; const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; }, int = n => Math.floor(rnd() * n), pick = l => l[int(l.length)];
    const { setThemeColor, setThemeFlag, THEME, state, cam } = T, { setLang } = await import('/i18n.js');
    T.show(T.makeView(54, 9), { x: -120, y: -40, k: 0.8 });
    const v = () => state.view;
    // 先把要改的对象移到画面中央并建好位图再改，否则改在画面外，缓存没失效也看不出来。
    const look = (x, y, k = 0.8) => { Object.assign(cam, { k, x: T.els.cv.clientWidth / 2 - x * k + int(80) - 40, y: T.els.cv.clientHeight / 2 - y * k + int(80) - 40 }); T.draw(); T.draw(); };
    const node = (kind) => { const n = pick(kind ? v().nodes.filter(n => n.kind === kind) : v().nodes); look(n.x + 90, n.y + 22); return n; };
    const edge = (test = () => true) => { const e = pick(v().edges.filter(test)); if (e) look(...e.points[3]); return e; };
    const steps = {
      平移: () => { node(); cam.x += int(500) - 250; cam.y += int(300) - 150; },
      小步平移: () => { node(); for (let i = 0; i < 9; i++) { cam.x -= 31.3; cam.y += 17.7; T.draw({ cameraOnly: true }); } },
      缩放: () => { const n = node(); look(n.x, n.y, pick([0.15, 0.24, 0.42, 0.55, 1, 1.4])); },
      移动函数: () => { const n = node(); n.x += 11 + int(30); n.y += 7 + int(20); },
      改折线: () => { const e = edge(); e.points[2][1] += 9; e.points[3][1] += 9; },
      改颜色: () => { const n = node(); n.change = n.change === 'deleted' ? 'added' : 'deleted'; },
      改线状态: () => { const e = edge(); e.change = e.change === 'added' ? 'deleted' : 'added'; },
      改名: () => { node().name = 'Renamed_' + int(999); },
      车型标签: () => { const n = node(); n.variant = n.variant ? '' : pick(['A88T', 'Z144']); },
      改标签: () => { T.labels.applyLabels(edge(), [{ id: 'a0', preset: 'free', text: 'L' + int(99), border: '#4A5568', color: '#2C2C2A', dx: 0, dy: 0 }]); },
      就地改标签文字: () => { edge(e => e.labels?.length).labels[0].text = 'edited ' + int(99); },
      删连线: () => { v().edges.splice(v().edges.indexOf(edge()), 1); },
      换对象: () => { v().nodes = v().nodes.map(n => ({ ...n })); v().edges = v().edges.map(e => ({ ...e, points: e.points.map(p => [...p]) })); state.selectedEdge = null; },
      主题色: () => { node('fn'); setThemeColor(pick(['fill.existing', 'edge.call', 'node.border', 'container.stroke']), '#' + (0x100000 + int(0xdfffff)).toString(16)); },
      线型: () => { node('fn'); setThemeFlag('node.fnDash', !THEME.node.fnDash); },
      语言: () => { node('var'); setLang({ zh: 'ja', ja: 'en', en: 'zh' }[document.documentElement.lang] || 'en'); },
      框改大小: () => { const n = node(), g = v().groups.find(g => g.id === n.group); look(g.x + 60, g.y + 40); g.w += 12; g.label = 'renamed_group_' + int(9) + '.c'; },
      选函数: () => { state.selectedEdge = state.multiSelection = null; state.selected = node().id; },
      选连线: () => { state.selected = state.multiSelection = null; state.selectedEdge = edge(); },
      多选: () => { state.selected = state.selectedEdge = null; state.multiSelection = { kind: 'nodes', nodes: new Set([node().id, pick(v().nodes).id]), view: v() }; },
      清空: () => { state.selected = state.selectedEdge = state.multiSelection = null; },
      悬停: () => { state.hover = node().id; T.draw({ cameraOnly: true }); },
    };
    T.steps = steps;
    T.compare = (from, to) => {
    const names = Object.keys(steps), bad = [];
    for (let i = from; i < to; i++) {
      const name = i < names.length ? names[i] : pick(names);
      steps[name]();
      state.recent = null;
      T.draw(); T.draw(); // 第一遍直接画，第二遍走位图
      const cached = T.pixels();
      // 换一个全新的视图对象，所有缓存都从头建立
      const old = v(), at = old.edges.indexOf(state.selectedEdge), multi = state.multiSelection;
      const clone = structuredClone(old); for (const e of clone.edges) delete e._lbs;
      state.view = clone; if (at >= 0) state.selectedEdge = clone.edges[at]; if (multi) state.multiSelection = { ...multi, view: clone };
      T.draw(); T.draw();
      const fresh = T.pixels();
      // 圆角描边在有无裁剪区时抗锯齿会差几级（实测最多 6），超过 8 级才是真的画错。
      let different = 0, most = 0, worst = 0; for (let p = 0; p < fresh.length; p++) { const d = Math.abs(fresh[p] - cached[p]); if (d > 8) different++; if (d > most) { most = d; worst = p >> 2; } }
      // 平移补画的接缝上，文字可能少一行抗锯齿像素，停下后会整张重画（见 render.js 的 settle）。
      if (different > 40) bad.push([i, name, different, most, worst % T.els.cv.width, Math.floor(worst / T.els.cv.width)]);
      T.most = Math.max(T.most || 0, most);
      state.view = old; if (at >= 0) state.selectedEdge = old.edges[at]; if (multi) state.multiSelection = { ...multi, view: old };
      T.draw();
    }
    return bad; };
    return Object.keys(steps);`);
  assert.ok(names.length > 20);
  const bad = [];
  for (let i = 0; i < 110; i += 10) {
    // 后半程换成 1.5 倍屏幕：位图按设备像素对齐，非整数倍率最容易露出接缝。
    if (i === 60) {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1.5, mobile: false });
      await run('T.resize()');
    }
    bad.push(...await run(`return T.compare(${i}, ${i + 10})`));
  }
  t.diagnostic('最大通道差 ' + await run('return T.most'));
  assert.deepEqual(bad, [], '每项为 [步骤, 修改, 不同的通道数, 最大差, 所在像素 x, y]');
});

test('直接画与位图合成的画面一致，停下来补建位图时画面不跳变', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  for (const k of [0.3, 0.7, 1.2]) for (const selected of ['null', 'T.state.view.nodes[1].id']) {
    const worst = await run(`T.show(T.makeView(40, 4), { x: -60.4, y: 12.7, k: ${k} }); T.state.selected = ${selected}; T.draw({ repaint: true }); const a = T.pixels(); T.draw(); T.draw(); const b = T.pixels();
      let count = 0, max = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (d > 10) count++; if (d > max) max = d; } return [count, max];`);
    assert.ok(worst[0] < 60, `缩放 ${k} 选中 ${selected}：${worst}`);
  }
});

test('悬停和切换选中的绘制量与整图大小无关，标签摆放与逐个检查全图相同', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { run } = ctx;
  const calls = await run(`
    let n = 0; const P = CanvasRenderingContext2D.prototype, saved = {};
    for (const key of ['fill', 'stroke', 'fillText', 'strokeText', 'fillRect', 'drawImage', 'measureText', 'clearRect']) { saved[key] = P[key]; P[key] = function (...a) { n++; return saved[key].apply(this, a); }; }
    const out = {};
    for (const size of [60, 600]) {
      T.show(T.makeView(size, 2), { x: 10, y: 10, k: 0.3 }); T.draw(); T.draw();
      const degree = new Map(); for (const e of T.state.view.edges) for (const id of [e.from, e.to]) degree.set(id, (degree.get(id) || 0) + 1);
      // 两张图里挑关系数相同的函数，比较的才是整图大小的影响
      const id = [...degree].find(([id, d]) => d === 4 && !id.startsWith('var::'))[0];
      n = 0; T.state.hover = id; T.draw({ cameraOnly: true }); const hover = n;
      T.state.hover = null; T.draw({ cameraOnly: true });
      n = 0; T.state.selected = id; T.draw(); out[size] = [hover, n];
    }
    Object.assign(P, saved);
    return out;`);
  assert.ok(calls[600][0] <= calls[60][0] + 4, JSON.stringify(calls));
  assert.ok(calls[600][1] <= calls[60][1] + 40 && calls[600][1] < 200, JSON.stringify(calls));

  const labels = await run(`const L = await import('/core/labels.js'), R = await import('/core/routing.js');
    const out = [];
    const compare = () => {
      const v = T.state.view, fast = new Map(T.labels.labelLayout(v).map(item => [T.edgeKey(item.edge) + '#' + item.label.id, item.rect]));
      const placed = [], headers = L.viewHeaderObstacles(v), paths = v.edges.map(edge => ({ edge, bounds: R.routeBounds(edge.points) }));
      const labeled = v.edges.map(e => ({ e, labels: L.displayEdgeLabels(e, e.labels || [], v) })).filter(x => x.labels.length);
      let same = 0, total = 0;
      for (const { e, labels } of L.orderLabeledEdges(labeled)) {
        const bounds = R.routeBounds(e.points);
        const rects = L.placeEdgeLabels({ items: labels.map(label => ({ label, size: T.labels.labelSizeOf(label) })), pts: e.points, nodes: v.nodes, headers, others: placed,
          otherPaths: paths.filter(o => o.edge !== e && R.boundsMeet(bounds, o.bounds, 120)).map(o => o.edge.points) });
        labels.forEach((label, i) => { if (!rects[i]) return; placed.push(rects[i]); total++; same += JSON.stringify(rects[i]) === JSON.stringify(fast.get(T.edgeKey(e) + '#' + label.id)); });
      }
      out.push([same, total, fast.size]);
    };
    for (const seed of [1, 2, 3]) {
      const view = T.makeView(48, seed);
      view.edges.forEach((e, i) => { if (i % 4 === 0) e.labels = L.normalizeLabels([{ preset: ['task', 'free', 'conn'][i % 3], text: 'TASK:' + i + 'ms', num: i + 1, dx: i % 8 ? 0 : 20, dy: i % 8 ? 0 : -14 }]); });
      T.show(view);
      compare();
      // 之后每次只改一处：附近没变的标签沿用旧位置，结果仍须与从头摆放相同
      const v = T.state.view;
      for (const change of [() => { v.nodes[seed * 7].x += 40; }, () => { v.edges[seed * 5].points[2][1] += 12; v.edges[seed * 5].points[3][1] += 12; }, () => { v.edges[4].labels[0].text = 'longer text ' + seed; }, () => { v.groups[2].y -= 18; }, () => { v.edges.splice(seed * 3, 1); }]) {
        change();
        T.draw();
        compare();
      }
    }
    return out;`);
  for (const [same, total, size] of labels) { assert.ok(total > 20); assert.deepEqual([same, size], [total, total]); }
});

test('没有操作时不排帧；减少动态效果时选中、追踪和可拖动状态全部静止', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  const frames = (setup) => run(`${demo} ${setup} T.draw(); await new Promise(r => setTimeout(r, 400));
    const raf = window.requestAnimationFrame; let n = 0; window.requestAnimationFrame = cb => { n++; return raf.call(window, cb); };
    await new Promise(r => setTimeout(r, 400)); window.requestAnimationFrame = raf; return n;`);
  const edge = `T.state.selectedEdge = T.state.view.edges[1];`, armed = `T.state.selected = 'a'; T.state.moveTarget = { kind: 'node', item: T.state.view.nodes[0], view: T.state.view };`;
  assert.equal(await frames(''), 0, '空闲');
  assert.equal(await frames(`T.state.view.edges.push({ ...T.state.view.edges[0], to: 'far', line: 7 }); T.state.selected = 'a';`), 0, '关系较多的函数不流动');
  assert.ok(await frames(edge) > 0, '单条选中线有流动');
  assert.ok(await frames(armed) > 0, '可拖动时虚线流动');
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  for (const setup of [edge, armed, `T.state.aiOverlay = { action: 'play_flow', nodeIds: ['a', 'b'], edgeKeys: [] };`]) assert.equal(await frames(setup), 0, setup);
});

test('放大后关系伸出画面时给出去向，点击移到对面，不改变点选；导出的标题同样不超出自己的框', async (t) => {
  const ctx = await open(t);
  if (!ctx) return;
  const { page, run } = ctx;
  await run(`${demo} T.selectNode('a'); const { cam, els } = T; cam.k = 2; cam.x = 40; cam.y = 60; const n = T.state.view.nodes.find(n => n.id === 'd'); n.x = 3000; T.state.view.edges[2].points = [[180,82],[260,82],[260,262],[3000,262]]; T.draw();`);
  const spot = await run(`const cv = T.els.cv; for (let y = 40; y < cv.clientHeight - 20; y += 4) { const h = T.hintAt(cv.clientWidth - 14, y); if (h) return { names: h.names, x: cv.getBoundingClientRect().x + h.x + h.w / 2, y: cv.getBoundingClientRect().y + h.y + h.h / 2 }; } return null;`);
  assert.deepEqual(spot?.names, ['Fn_d']);
  await page.click(spot.x, spot.y);
  await page.waitFor(`(() => { const { cam, els, state } = T, n = state.view.nodes.find(n => n.id === 'd'), x = n.x * cam.k + cam.x; return x > 0 && x + n.w * cam.k < els.cv.clientWidth; })()`);
  assert.equal(await run('return T.state.selected'), 'a');
  const svg = await run(`${demo} const g = T.state.view.groups[0]; g.label = 'very_long_module_file_name_for_shift_control_strategy.c'; g.w = 200; T.draw(); return (await import('/lib/svg.js')).buildSVG();`);
  const title = /<text[^>]*><title>very_long_module_file_name_for_shift_control_strategy\.c<\/title>([^<]+)<\/text>/.exec(svg);
  assert.ok(title?.[1].includes('…') && title[1].length < 34, title?.[1]);
  assert.ok(svg.lastIndexOf('data-ei=') < svg.indexOf(title[0]), '标题压在连线之上');
});

test('离线 HTML 使用同一套画布：打开后能绘制、点选，并与在线页面显示同样的状态', async (t) => {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return; }
  const server = await launchServer();
  t.after(() => server.close());
  const main = 'main.c::main';
  await fetch(server.baseUrl + '/api/page', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roots: [main], up: 0, down: 1, groupMode: 'file' }) });
  const page = await launchCdp({ url: server.baseUrl });
  t.after(() => page.close());
  await page.waitFor('window.__cg?.view?.nodes.length > 2');
  const html = await page.evaluate(`(async () => (await import('/lib/html.js')).buildStandaloneHtml())()`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-offline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'graph.html');
  fs.writeFileSync(file, html);
  const offline = await launchCdp({ url: pathToFileURL(file).href });
  t.after(() => offline.close());
  await offline.waitFor('window.__cg?.view?.nodes.length > 2');
  const [x, y] = await offline.evaluate(`(() => { const n = __cg.view.nodes.find(n => n.id === '${main}'), { x, y, k } = __cg.cam, r = document.getElementById('cv').getBoundingClientRect(); return [r.x + x + (n.x + n.w / 2) * k, r.y + y + (n.y + n.h / 2) * k]; })()`);
  await offline.click(x, y);
  const seen = await offline.evaluate(`(async () => { const { state } = await import('https://callgraph.invalid/lib/state.js'); const { data } = document.getElementById('cv').getContext('2d').getImageData(0, 0, 400, 400); return [state.selected, data.some(v => v > 0)]; })()`);
  assert.deepEqual(seen, [main, true]);
});
