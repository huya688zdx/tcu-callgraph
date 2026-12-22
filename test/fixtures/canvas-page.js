/** 在真实浏览器里检查画布的测试共用：打开页面、换上合成视图、按函数名取屏幕位置、读像素。 */
import { launchServer } from '../../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../../scripts/lib/cdp.mjs';

/** 页面里用的合成视图：文件框里排函数，折线共用干线，带变量、新增、删除和标签。 */
export function makeView(count, seed) {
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

export async function open(t, options = {}) {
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

/** 五个函数、三条共用干线的线，位置固定，供逐点核对。 */
export const demo = `T.show({ nodes: [['a',40,60],['b',400,40],['c',400,140],['d',400,240],['far',40,360]].map(([id,x,y]) => ({ id, name: 'Fn_' + id, file: 'f.c', group: 'f.c', line: 1, kind: 'fn', change: 'existing', x, y, w: 140, h: 44 })),
  edges: [['b',62],['c',162],['d',262]].map(([to, y], i) => ({ from: 'a', to, line: i + 1, kind: 'direct', change: 'existing', points: [[180,82],[260,82],[260,y],[400,y]] })),
  groups: [{ id: 'f.c', label: 'f.c', x: 20, y: 10, w: 560, h: 420, depth: 1 }], containers: [{ id: '', label: 'demo', root: true, depth: 0, x: 0, y: -30, w: 900, h: 600 }], width: 900, height: 600 });`;
