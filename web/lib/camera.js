/**
 * 视角：自适应缩放、平移/缩放动画、聚焦某个框
 */
import { els, state, cam } from './state.js';
import { draw } from './render.js';
import { sceneOf } from './scene-index.js';
import { hooks } from './hooks.js';

/** 取当前内容的实际边界，包含拖出原布局范围的节点、折线和标签。fresh=false 沿用上次绘制时的结果。 */
function contentBounds(fresh = true) {
  const v = state.view;
  const bounds = v && sceneOf(v, fresh).bounds;
  if (!bounds) return { x: 0, y: 0, w: 1, h: 1 };
  let { x: x0, y: y0 } = bounds, x1 = x0 + bounds.w, y1 = y0 + bounds.h;
  for (const e of v.edges) for (const { rect: r } of e._lbs || []) {
    x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function getSafeViewport(pad = 0) {
  const cw = els.cv?.clientWidth || 0;
  const ch = els.cv?.clientHeight || 0;
  // 顶部图例可以点击，不能让适配整图时的首行节点藏到按钮下。按实际高度兼容窄窗换行。
  const legend = els.cv?.ownerDocument?.getElementById('legend')?.getBoundingClientRect();
  const inset = legend?.height ? Math.max(0, legend.bottom - els.cv.getBoundingClientRect().top) : 0;
  const top = pad + Math.min(inset, Math.max(0, ch - 120 - pad * 2));
  return {
    left: pad,
    top,
    right: Math.max(pad + 120, cw - pad),
    bottom: Math.max(top + 120, ch - pad),
    width: Math.max(120, cw - pad * 2),
    height: Math.max(120, ch - pad - top),
  };
}

/** 底部那排按钮占的高度，「看全部」把整张图放在它上面；导出的页面没有这排按钮。 */
let cachedCanvasBar = null;
const footRoom = () => {
  if (window.__EXPORT) return 0;
  if (!cachedCanvasBar?.isConnected) cachedCanvasBar = document.getElementById('canvasBar');
  return cachedCanvasBar ? 44 : 0;
};
const fittedZoom = (b, vp = getSafeViewport(14)) => {

  return Math.min(2, vp.width / b.w, Math.max(120, vp.height - footRoom()) / b.h);
};
/** 通常 50%–200%；大图允许缩至整图适配比例，再往下就停止。 */
function zoomLimits(fresh = true) { return { min: Math.min(0.5, fittedZoom(contentBounds(fresh))), max: 2 }; }
function clampZoom(k, fresh = true) { const { min, max } = zoomLimits(fresh); return Math.min(max, Math.max(min, k)); }

/** 恢复旧视角或改变画布尺寸后，保持画布中心并纠正越界比例。 */
function constrainCam() {
  const k = clampZoom(cam.k);
  if (k === cam.k) return;
  stopCamAnim();
  const x = els.cv.clientWidth / 2, y = els.cv.clientHeight / 2;
  cam.x = x - (x - cam.x) * k / cam.k;
  cam.y = y - (y - cam.y) * k / cam.k;
  cam.k = k;
}

/** 露出一半以上才算看得见；压在底部按钮下面的不算。优先读取画布位图尺寸，避免触发强制同步回流。 */
function onScreen({ x, y, w, h }) {
  const cv = els.cv;
  if (!cv) return false;
  const dpr = window.devicePixelRatio || 1;
  const vw = cv.width > 0 ? cv.width / dpr : (cv.clientWidth || 0);
  const vh = cv.height > 0 ? cv.height / dpr : (cv.clientHeight || 0);
  const cx = (x + w / 2) * cam.k + cam.x, cy = (y + h / 2) * cam.k + cam.y;
  return cx >= 0 && cy >= 0 && cx <= vw && cy <= vh - footRoom();
}

/** 给按钮用的缩放：以选中的函数为准，没有就以离画面中间最近的函数为准，不会缩放到一片空白。 */
function zoomBy(factor) {
  const k = clampZoom(cam.k * factor), W = els.cv.clientWidth, H = els.cv.clientHeight;
  if (k === cam.k) return;
  const spots = (state.view?.nodes || []).filter(onScreen).map((n) => ({ id: n.id, x: (n.x + n.w / 2) * cam.k + cam.x, y: (n.y + n.h / 2) * cam.k + cam.y }));
  const near = (a, b) => Math.hypot(a.x - W / 2, a.y - H / 2) - Math.hypot(b.x - W / 2, b.y - H / 2);
  const { x, y } = spots.find((p) => p.id === state.selected) ?? spots.sort(near)[0] ?? { x: W / 2, y: H / 2 };
  animateCam({ x: x - (x - cam.x) * k / cam.k, y: y - (y - cam.y) * k / cam.k, k }, 160);
}

/** 把这些框一起放进画面：放得下就不缩放，放不下才缩小，最小到 50%。 */
function showBoxes(boxes) {
  if (!boxes.length) return;
  const x0 = Math.min(...boxes.map((b) => b.x)), y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.w)), y1 = Math.max(...boxes.map((b) => b.y + b.h));
  const W = els.cv.clientWidth, pad = 28, head = 48, H = els.cv.clientHeight - head - footRoom();
  const k = Math.max(Math.min(cam.k, 0.5), Math.min(cam.k, (W - pad * 2) / (x1 - x0), (H - pad) / (y1 - y0)));
  animateCam({ x: W / 2 - (x0 + x1) / 2 * k, y: head + H / 2 - (y0 + y1) / 2 * k, k }, 300);
}

function fit({ paint = true } = {}) {
  stopCamAnim();
  const v = state.view;
  if (!v) return;
  const vp = getSafeViewport(14);
  const cx = vp.left + vp.width / 2;
  const cy = vp.top + Math.max(120, vp.height - footRoom()) / 2;
  const b = contentBounds();
  // 小图不放大到 200%：画布上只有一个函数时，接着加入的上下游会全落在画面外
  cam.k = Math.min(1, fittedZoom(b, vp));
  cam.x = cx - (b.x + b.w / 2) * cam.k;
  cam.y = cy - (b.y + b.h / 2) * cam.k;
  if (!paint) return;
  hooks.refreshHover?.();
  draw({ repaint: true });
}

// ---------------- 视角动画 ----------------

const camAnim = { on: false, mode: 'focus', anchor: null, raf: 0, last: 0, t0: 0, dur: 420, from: null, to: null };

function stopCamAnim() {
  camAnim.on = false;
  cancelAnimationFrame(camAnim.raf);
  camAnim.raf = 0;
}

function stepCam(now) {
  camAnim.raf = 0;
  if (!camAnim.on) return;
  const to = camAnim.to;
  if (camAnim.mode !== 'focus') {
    // 按经过时间衰减，保持不同刷新率下的阻尼手感一致。
    const alpha = 1 - Math.exp(-Math.max(0, now - camAnim.last) / (camAnim.mode === 'zoom' ? 120 : 150));
    camAnim.last = Math.max(now, camAnim.last);
    const a = camAnim.anchor;
    if (a) {
      cam.k += (to.k - cam.k) * alpha;
      // 每一帧都锁定鼠标下的世界坐标，避免缩放时画面游移。
      cam.x = a.x - a.wx * cam.k;
      cam.y = a.y - a.wy * cam.k;
    } else {
      cam.x += (to.x - cam.x) * alpha;
      cam.y += (to.y - cam.y) * alpha;
    }
    if (a ? Math.abs(Math.log(to.k / cam.k)) < 0.0005 : Math.hypot(to.x - cam.x, to.y - cam.y) < 0.1) {
      cam.x = to.x;
      cam.y = to.y;
      cam.k = to.k;
      camAnim.on = false;
    }
  } else {
    const t = Math.min(1, (now - camAnim.t0) / camAnim.dur);
    const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // 平滑聚焦
    const f = camAnim.from;
    cam.x = f.x + (to.x - f.x) * e;
    cam.y = f.y + (to.y - f.y) * e;
    cam.k = f.k + (to.k - f.k) * e;
    camAnim.on = t < 1;
  }
  hooks.refreshHover?.(); // 画面在静止的指针下移动，指着的对象也跟着变
  draw({ cameraOnly: true });
  if (camAnim.on) camAnim.raf = requestAnimationFrame(stepCam);
}

function animateCam(to, dur = 420) {
  stopCamAnim();
  camAnim.on = true;
  camAnim.mode = 'focus';
  camAnim.t0 = performance.now();
  camAnim.dur = dur;
  camAnim.from = { x: cam.x, y: cam.y, k: cam.k };
  camAnim.to = to;
  camAnim.raf = requestAnimationFrame(stepCam);
}

/** 画面正在移去的位置；没有在移动就是空。 */
const camGoal = () => (camAnim.on ? camAnim.to : null);

function beginWheel(mode) {
  if (!camAnim.on || camAnim.mode !== mode) {
    stopCamAnim();
    camAnim.on = true;
    camAnim.mode = mode;
    camAnim.anchor = null;
    camAnim.last = performance.now();
    camAnim.to = { ...cam };
  }
  if (!camAnim.raf) camAnim.raf = requestAnimationFrame(stepCam);
}

/** 累积滚轮位移，温和地随缩放变速，避免缩小时过慢、放大时过快。 */
function panCam(dx, dy) {
  beginWheel('pan');
  camAnim.to.x += dx * Math.sqrt(cam.k);
  camAnim.to.y += dy * Math.sqrt(cam.k);
}

/** 每格约 10% 的平滑缩放，连续滚动累积倍率，以当前鼠标位置为锚点。 */
function zoomCam(x, y, delta) {
  let base = camAnim.on && camAnim.mode === 'zoom' ? camAnim.to.k : cam.k;
  // 反向滚动直接从当前比例起步，不必先抵消尚未完成的缩放。
  if ((base - cam.k) * delta > 0) base = cam.k;
  const k = clampZoom(base * Math.exp(-Math.max(-160, Math.min(160, delta)) * 0.0008), false);
  if (camAnim.on && camAnim.mode === 'zoom' && k === camAnim.to.k || !camAnim.on && k === cam.k) return;
  beginWheel('zoom');
  const a = { x, y, wx: (x - cam.x) / cam.k, wy: (y - cam.y) / cam.k };
  camAnim.anchor = a;
  camAnim.to = { x: x - a.wx * k, y: y - a.wy * k, k };
}

function boxInViewport({ x, y, w, h }, margin = 0) {
  const vp = getSafeViewport(margin);
  return x * cam.k + cam.x >= vp.left && (x + w) * cam.k + cam.x <= vp.right &&
    y * cam.k + cam.y >= vp.top && (y + h) * cam.k + cam.y <= vp.bottom;
}

/** 聚焦时沿用当前比例。容器超出视口时可缩小以容纳整体。 */
function focusBox(box, pad = 90, { keepZoom = true } = {}) {
  const vp = getSafeViewport(0);
  const W = vp.width;
  const H = vp.height;
  if (!W || !H || !box.w || !box.h) return;
  const cx = vp.left + W / 2;
  const cy = vp.top + H / 2;
  const { k: currentZoom } = cam;
  const oversized = box.w * currentZoom > W || box.h * currentZoom > H;
  const k = !keepZoom && oversized
    ? Math.min(currentZoom, clampZoom(Math.min(W / (box.w + pad * 2), H / (box.h + pad * 2))))
    : currentZoom;
  animateCam({
    x: cx - (box.x + box.w / 2) * k,
    y: cy - (box.y + box.h / 2) * k,
    k,
  });
}

/** 重新排版后让共同节点留在屏幕上原来的位置，取各自位移的中位数。 */
function holdCommon(before, after) {
  const old = new Map(before.map(node => [node.id, node]));
  const common = after.filter(node => old.has(node.id));
  if (!common.length) return;
  for (const axis of ['x', 'y']) {
    const shifts = common.map(node => old.get(node.id)[axis] - node[axis]).sort((a, b) => a - b);
    cam[axis] += shifts[Math.floor(shifts.length / 2)] * cam.k;
  }
}

export { getSafeViewport, contentBounds, fit, zoomLimits, constrainCam, stopCamAnim, stepCam, animateCam, camGoal, panCam, zoomCam, zoomBy, boxInViewport, onScreen, showBoxes, focusBox, holdCommon };
