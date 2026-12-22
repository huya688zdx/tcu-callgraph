/**
 * 画布绘制的总调度：图层、重绘时机、动态效果。
 *
 *   under   框底色 + 普通连线          ┐ 离屏位图（layer-cache.js），只随内容、缩放、主题、语言重画；
 *   over    框标题 + 函数框            │ 平移时整体搬动，隔一段才补画前方的一条。
 *   labels  连线标签                   ┘
 *   #cv     每次把三张位图合成上来，再按焦点把相关对象原样重画一遍（退淡只是合成时的透明度）
 *   #cvEffects  流动、扩散、动态虚线，与上面互不影响
 *
 * 因此悬停和切换选中只画受影响的几个对象，与整图大小无关；连续缩放、拖动时位图用不上，改为直接画。
 * 谁处于什么状态见 relation-focus.js，
 * 各状态长什么样见 visual-states.js，怎么画见 paint.js，位图何时失效见 scene-index.js。
 */
import { t } from '../i18n.js';
import { els, state, cam, THEME, hexToRgba, FONT, edgeKey } from './state.js';
import { edgePoints } from './geometry.js';
import { drawEdgeLabels, labelLayout, setShownLabels } from './edge-labels.js';
import { flowPulseColor, mergeFlowStreams } from './flow-geometry.js';
import { edgeDirection } from './edge-flow.js';
import { mixHex, roleColor, focusModel } from './relation-focus.js';
import { sceneOf } from './scene-index.js';
import { Layer } from './layer-cache.js';
import { pickedBox } from './selection-state.js';
import { exitPoint, offscreenHints, placeHints } from './offscreen-hints.js';
import { NODE_STATES, EDGE_STATES, DIM, LOD, pixel, baseLineWidth, baseArrow, focusArrow, AI_COLOR, RECENT_COLOR } from './visual-states.js';
import {
  offscreenCanvas, roundRect, textWidth, fitText, nodeName, namePlan, titlePlan, appearanceStamp,
  drawBoxBody, drawBoxTitle, batchEdges, edgeInk, strokeBatch, drawPlainEdges, EdgeBatch,
  drawNodeBody, drawHalo, drawFrame, frameSize, drawMarks, plateSegments, plateBox, drawPlate,
} from './paint.js';

const EFFECT_FRAME_MS = 32; // 约 30fps，流动平滑且核显占用极低
const RECENT_HIGHLIGHT_MS = 2600;
const RECENT_RIPPLE_MS = 850;

let animationFrame = 0;
let lastEffectPaint = 0;
let recentTimer = 0;
let effects = [];
let effectCamera = null;
let effectDirty = null;
let panOrigin = null;
let hints = [];
const effectCanvas = document.createElement('canvas');
effectCanvas.id = 'cvEffects';
effectCanvas.setAttribute('aria-hidden', 'true');
Object.assign(effectCanvas.style, {
  position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none',
});
effectCanvas.width = effectCanvas.height = 0;
const effectCtx = effectCanvas.getContext('2d');
const reducedMotionMedia = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-reduced-motion: reduce)') : null;
const prefersReducedMotion = () => !!reducedMotionMedia?.matches;
reducedMotionMedia?.addEventListener?.('change', () => {
  if (state.view) draw({ geometryUnchanged: true });
});

// ---------------- 视口 ----------------

function viewport(width, height, pad = 36) {
  return { left: (-cam.x - pad) / cam.k, right: (width - cam.x + pad) / cam.k,
    top: (-cam.y - pad) / cam.k, bottom: (height - cam.y + pad) / cam.k };
}

function boxVisible(box, area) {
  return box.x <= area.right && box.x + box.w >= area.left &&
    box.y <= area.bottom && box.y + box.h >= area.top;
}

function pathVisible(points, area) {
  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i - 1], [x2, y2] = points[i];
    if (Math.min(x1, x2) <= area.right && Math.max(x1, x2) >= area.left &&
        Math.min(y1, y2) <= area.bottom && Math.max(y1, y2) >= area.top) return true;
  }
  return false;
}

// ---------------- 底图图层 ----------------

const layers = { under: new Layer(offscreenCanvas()), over: new Layer(offscreenCanvas()), labels: new Layer(offscreenCanvas()) };
let labelsStamp = 0, lastLabels = null;
const edgeBatches = new WeakMap();

/** 整图连线按颜色合成的路径，内容不变就一直复用，缩放时不必重新收集折线。 */
function sceneBatches(scene, edges) {
  if (edges !== scene.view.edges) return batchEdges(edges);
  const stamp = `${scene.geomRev}/${scene.lookRev}/${THEME.edge.call}${THEME.edge.var}${THEME.edge.added}`;
  let saved = edgeBatches.get(scene);
  if (saved?.stamp !== stamp) edgeBatches.set(scene, saved = { stamp, batches: batchEdges(edges) });
  return saved.batches;
}

function paintUnder(ctx, scene, area, k) {
  const { view } = scene;
  for (const c of view.containers || []) if (boxVisible(c, area)) drawBoxBody(ctx, c, true, k);
  for (const g of view.groups || []) if (boxVisible(g, area)) drawBoxBody(ctx, g, false, k);
  const edges = scene.edgesIn(area);
  // 看得到大半张图时直接用整图路径，画布自己会裁掉外面的部分。
  drawPlainEdges(ctx, sceneBatches(scene, edges.length * 3 > view.edges.length ? view.edges : edges), k, area);
}

function paintOver(ctx, scene, area, k) {
  const { view } = scene, titles = titlePlan(scene, k), names = k >= LOD.name ? namePlan(scene, k) : null;
  const comparing = Boolean(view.comparison);
  for (const g of view.groups || []) if (boxVisible(g, area)) drawBoxTitle(ctx, g, false, titles.get(g));
  for (const c of view.containers || []) if (titles.has(c) && boxVisible(c, area)) drawBoxTitle(ctx, c, true, titles.get(c));
  for (const n of scene.nodesIn(area)) drawNodeBody(ctx, n, k, { names, comparing });
}

const paintLabels = (ctx, labels, area, k) => drawEdgeLabels(ctx, labels.filter((item) => boxVisible(item.rect, area)), k);

/** 按需更新位图：返回 update(name)，只有真正要合成的那几张才会去画。 */
function layerUpdater(scene, labels, content, { x, y, width, height, dpr }) {
  const { k } = cam, scale = k * dpr;
  const need = { l: -x, t: -y, r: width - x, b: height - y };
  if (labels !== lastLabels) { lastLabels = labels; labelsStamp++; }
  const paints = { under: (ctx, area) => paintUnder(ctx, scene, area, k), over: (ctx, area) => paintOver(ctx, scene, area, k),
    labels: (ctx, area) => paintLabels(ctx, labels, area, k) };
  // 角标、箭头和外溢的标题会伸出对象自身，取图范围相应放宽。
  const pad = 24 / k + 24;
  return (name) => layers[name].update(name === 'labels' ? `${content}/${labelsStamp}` : content, need, dpr, (ctx, s) => {
    const { e, f } = ctx.getTransform();
    ctx.setTransform(scale, 0, 0, scale, e, f);
    paints[name](ctx, { left: s.l / scale - pad, right: s.r / scale + pad, top: s.t / scale - pad, bottom: s.b / scale + pad });
  });
}

const SETTLE_MS = 140;
let lastContent = null;
let settleTimer = 0;
function settle() {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    if (!state.view || document.hidden || panOrigin) return;
    // 补画的边条在接缝处可能让文字少一行抗锯齿像素（浏览器按字体框裁掉了它），停下后整张重画一次。
    for (const layer of Object.values(layers)) if (layer.patched) layer.valid = null;
    draw({ cameraOnly: true });
  }, SETTLE_MS);
}

// ---------------- 平移 ----------------

function panCanvas(dx, dy, contentBounds) {
  const { cv } = els;
  const view = state.view;
  // 全部对象都已在画布内时连合成都省掉，直接移动画布元素。底部状态文字在松手时恢复。
  if (!panOrigin && contentBounds && view?.nodes.length && !hints.length) {
    const b = contentBounds();
    if (b.x * cam.k + cam.x >= 8 && b.y * cam.k + cam.y >= 8 &&
        (b.x + b.w) * cam.k + cam.x <= cv.clientWidth - 8 &&
        (b.y + b.h) * cam.k + cam.y <= cv.clientHeight - 24) {
      panOrigin = { x: cam.x, y: cam.y };
      cv.style.clipPath = 'inset(0 0 22px)';
    }
  }
  cam.x += dx;
  cam.y += dy;
  if (panOrigin) {
    const shift = `${cam.x - panOrigin.x}px ${cam.y - panOrigin.y}px`;
    cv.style.translate = effectCanvas.style.translate = shift;
  } else draw({ cameraOnly: true });
}

/** 平移结束后一定重绘：平移中不画屏外小签，停顿期间的补画也可能已经做完，松手时得把它们画回来。 */
function finishPan() {
  draw(panOrigin ? { geometryUnchanged: true } : { cameraOnly: true });
}

// ---------------- 动态效果层 ----------------

function markDirtyPixels(x0, y0, x1, y1) {
  const ix0 = Math.max(0, Math.floor(x0)), iy0 = Math.max(0, Math.floor(y0));
  const ix1 = Math.min(effectCanvas.width, Math.ceil(x1)), iy1 = Math.min(effectCanvas.height, Math.ceil(y1));
  if (ix1 <= ix0 || iy1 <= iy0) return;
  if (!effectDirty) effectDirty = { x0: ix0, y0: iy0, x1: ix1, y1: iy1 };
  else {
    effectDirty.x0 = Math.min(effectDirty.x0, ix0);
    effectDirty.y0 = Math.min(effectDirty.y0, iy0);
    effectDirty.x1 = Math.max(effectDirty.x1, ix1);
    effectDirty.y1 = Math.max(effectDirty.y1, iy1);
  }
}

function markEffectBox({ x, y, w, h }, padding) {
  const { x: cx, y: cy, k, dpr } = effectCamera;
  markDirtyPixels((x * k + cx - padding) * dpr, (y * k + cy - padding) * dpr, ((x + w) * k + cx + padding) * dpr, ((y + h) * k + cy + padding) * dpr);
}

export function pulseAdded(nodes, edges, { highlightMs = RECENT_HIGHLIGHT_MS, rippleMs = RECENT_RIPPLE_MS } = {}) {
  clearTimeout(recentTimer);
  const now = performance.now();
  const recent = nodes.length + edges.length ? {
    nodes: new Set(nodes.map((n) => n.id)), edges: new Set(edges.map(edgeKey)),
    started: now, until: now + highlightMs, rippleUntil: now + rippleMs, rippleDur: rippleMs,
  } : null;
  state.recent = recent;
  if (recent) recentTimer = setTimeout(() => {
    if (state.recent !== recent) return;
    state.recent = null;
    if (!document.hidden) draw({ geometryUnchanged: true });
  }, highlightMs);
  draw();
}

/** 减少动态效果时虚线圈静止显示，没有东西在动就不再排下一帧。 */
const moving = () => Boolean(state.flash) || (!prefersReducedMotion() && effects.length > 0);

function scheduleDraw() {
  if (animationFrame || document.hidden || !moving()) return;
  animationFrame = requestAnimationFrame((now) => {
    animationFrame = 0;
    if (now - lastEffectPaint >= EFFECT_FRAME_MS) drawEffects(now);
    scheduleDraw();
  });
}

function releaseEffectCanvas() {
  if (!effectCanvas.width) return;
  effectCanvas.remove();
  effectCanvas.width = effectCanvas.height = 0;
  effectDirty = null;
}

function compositeEffects(ctx) {
  if (effectCanvas.width) ctx.drawImage(effectCanvas, 0, 0);
}

function drawEffects(now) {
  lastEffectPaint = now;
  const still = prefersReducedMotion();
  if (state.flash && now >= state.flash.until) state.flash = null;
  effects = effects.filter((effect) => effect.kind === 'box' || (!still && (effect.kind !== 'ripple' || now < effect.started + effect.dur)));
  if (!effects.length && !state.flash) { releaseEffectCanvas(); return; }
  const { cv } = els;
  if (effectCanvas.width !== cv.width || effectCanvas.height !== cv.height) {
    effectCanvas.width = cv.width;
    effectCanvas.height = cv.height;
    effectDirty = null;
  }
  if (!effectCanvas.isConnected) cv.after(effectCanvas);
  const ctx = effectCtx, c = effectCamera;
  // 每帧只清一次上一帧的合并脏矩形，避免数百次 GPU clear 调用。
  if (effectDirty) {
    ctx.clearRect(effectDirty.x0, effectDirty.y0, effectDirty.x1 - effectDirty.x0, effectDirty.y1 - effectDirty.y0);
    effectDirty = null;
  }
  ctx.save();
  ctx.setTransform(c.k * c.dpr, 0, 0, c.k * c.dpr, c.x * c.dpr, c.y * c.dpr);
  const { flash } = state;
  if (flash) {
    const { x, y, w, h } = flash.box, gap = 5 / c.k;
    const box = { x: x - gap, y: y - gap, w: w + gap * 2, h: h + gap * 2 };
    markEffectBox(box, 4);
    roundRect(ctx, box.x, box.y, box.w, box.h, 8 + gap);
    ctx.strokeStyle = hexToRgba(THEME.node.selected, 0.9 * Math.min(1, (flash.until - now) / flash.dur));
    ctx.lineWidth = 3 / c.k;
    ctx.stroke();
  }
  for (const effect of effects) {
    if (effect.kind === 'ripple') {
      const p = Math.min(1, Math.max(0, (now - effect.started) / effect.dur));
      const { x, y, w, h } = effect.box, gap = (2 + p * 11) / c.k;
      const box = { x: x - gap, y: y - gap, w: w + gap * 2, h: h + gap * 2 };
      markEffectBox(box, 3);
      roundRect(ctx, box.x, box.y, box.w, box.h, 8 + gap);
      ctx.strokeStyle = hexToRgba(RECENT_COLOR, (1 - p) * 0.75);
      ctx.lineWidth = 2 / c.k;
      ctx.stroke();
    } else if (effect.kind === 'box') {
      const b = effect.box;
      markEffectBox(b, 3);
      roundRect(ctx, b.x, b.y, b.w, b.h, effect.radius);
      ctx.strokeStyle = effect.color;
      ctx.lineWidth = 1.6 / c.k;
      ctx.setLineDash([5 / c.k, 4 / c.k]);
      ctx.lineDashOffset = still ? 0 : -now * 0.024 / c.k;
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
  drawFlow(ctx, now, c);
  ctx.restore();
}

/**
 * 线上的流动：沿线匀速移动的小亮点，只表示方向。
 * 间距按屏幕像素固定，缩小后线段变短、点数自动减少；同色一次描边，没有逐点的状态切换。
 */
function drawFlow(ctx, now, c) {
  const streams = effects.filter((effect) => effect.kind === 'stream');
  if (!streams.length) return;
  const { cv } = els;
  const W = cv.width / c.dpr, H = cv.height / c.dpr;
  const spacing = 110, travel = now * 0.06 % spacing, half = 3.5;
  let left = 96;
  ctx.setTransform(c.dpr, 0, 0, c.dpr, 0, 0);
  ctx.lineCap = 'round';
  for (const stream of streams) {
    const beads = new Path2D();
    let count = 0;
    for (const seg of stream.segments) {
      const length = seg.size * c.k;
      if (length < 14 || !left) continue;
      const shift = seg.offset || 0;
      const x0 = seg.x * c.k + c.x - seg.dy * shift, y0 = seg.y * c.k + c.y + seg.dx * shift;
      if (Math.max(x0, x0 + seg.dx * length) < -16 || Math.min(x0, x0 + seg.dx * length) > W + 16 ||
          Math.max(y0, y0 + seg.dy * length) < -16 || Math.min(y0, y0 + seg.dy * length) > H + 16) continue;
      const pad = Math.min(8, length * 0.25);
      let d = ((travel - seg.phase * c.k) % spacing + spacing) % spacing;
      if (d < pad) d += spacing;
      for (; d <= length - pad && left; d += spacing) {
        const x = x0 + seg.dx * d, y = y0 + seg.dy * d;
        if (x < -12 || x > W + 12 || y < -12 || y > H + 12) continue;
        beads.moveTo(x - seg.dx * half, y - seg.dy * half);
        beads.lineTo(x + seg.dx * half, y + seg.dy * half);
        markDirtyPixels((x - 9) * c.dpr, (y - 9) * c.dpr, (x + 9) * c.dpr, (y + 9) * c.dpr);
        count++;
        left--;
      }
    }
    if (!count) continue;
    ctx.strokeStyle = stream.color;
    ctx.lineWidth = 6;
    ctx.stroke(beads);
    ctx.strokeStyle = flowPulseColor(stream.color);
    ctx.lineWidth = 2.4;
    ctx.stroke(beads);
  }
}

// ---------------- 画布尺寸 ----------------

let canvasDpr = 0;
function syncCanvasSize() {
  const { cv } = els;
  const dpr = window.devicePixelRatio || 1;
  canvasDpr = dpr;
  const w = Math.round(cv.clientWidth * dpr), h = Math.round(cv.clientHeight * dpr);
  if (cv.width === w && cv.height === h) return false;
  cv.width = w;
  cv.height = h;
  return true;
}

function resize() {
  syncCanvasSize();
  draw();
}

// 工具栏内容换行会改变画布高度，窗口移到另一块屏幕会改变像素比，窗口尺寸都可能保持不变。按设备像素观察两种都能收到。
const sizeObserver = new ResizeObserver(() => { if (syncCanvasSize()) draw(); });
try { sizeObserver.observe(els.cv, { box: 'device-pixel-content-box' }); } catch { sizeObserver.observe(els.cv); }
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    cancelAnimationFrame(animationFrame);
    animationFrame = 0;
    releaseEffectCanvas();
    for (const layer of Object.values(layers)) layer.release();
  } else if (state.view) draw(); // 隐藏期间只更新状态不绘制，内容可能已经换过
});

// ---------------- 主绘制 ----------------

function drawNotice(text) {
  releaseEffectCanvas();
  const { ctx, cv } = els;
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#8A887F';
  ctx.font = `13px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.fillText(text, cv.width / dpr / 2, cv.height / dpr / 2);
}

/** 已经不属于当前视图的移动目标和批量选择在这里收掉，别的模块换视图时不必逐项清理。 */
function dropStaleSelection(v) {
  const moving = state.moveTarget;
  if (moving) {
    const list = moving.kind === 'edge' ? v?.edges : moving.kind === 'node' ? v?.nodes : moving.kind === 'file' ? v?.groups : v?.containers;
    const kept = moving.kind === 'edge' ? state.selectedEdge === moving.item && !state.selectedLabel
      : moving.kind === 'node' ? state.selected === moving.item.id
      : !state.selected && !state.selectedEdge && pickedBox(state)?.kind === moving.kind && state.ctxBox.id === moving.item.id;
    if (moving.view !== v || !kept || !list?.includes(moving.item)) state.moveTarget = null;
  }
  // 撤销和重新载入会换成内容相同的新对象：手动连线的起点按 id 换过去，不在了就结束连线。
  const { linkFrom } = state;
  if (linkFrom && !v?.nodes.includes(linkFrom)) {
    state.linkFrom = v?.nodes.find((n) => n.id === linkFrom.id) || null;
    if (!state.linkFrom) {
      state.linkPos = state.linkMode = null;
      els.cv.classList.remove('linking');
    }
  }
  const multi = state.multiSelection;
  if (multi && (multi.view !== v || (multi.kind !== 'nodes' && multi.anchor !== (state.selectedLabel || state.selectedEdge || state.selected)))) {
    state.multiSelection = null;
  }
}

/**
 * 重绘。底图是否需要重画由内容比较决定，参数只用来省掉确定不需要的检查：
 *   geometryUnchanged  标签沿用现有位置（拖动过程中即使节点动了也不重排标签，松手后的普通 draw() 会补上）
 *   cameraOnly         只有镜头或悬停变了，连内容比较也省掉
 *   labelsOf           只重新摆放这一条线的标签
 *   repaint            不用位图，整张重画一次（适应画布时顺带刷新）
 */
function draw({ geometryUnchanged = false, cameraOnly = false, labelsOf = null, repaint = false } = {}) {
  cancelAnimationFrame(animationFrame);
  animationFrame = 0;
  effects = [];
  hints = [];
  const { ctx, cv } = els;
  if (panOrigin) {
    panOrigin = null;
    cv.style.clipPath = '';
    cv.style.translate = effectCanvas.style.translate = '';
  }
  const dpr = window.devicePixelRatio || 1;
  if (dpr !== canvasDpr) syncCanvasSize();
  if (!cv.width || !cv.height) { releaseEffectCanvas(); return; }
  const W = cv.width / dpr;
  const H = cv.height / dpr;
  const now = performance.now();
  if (state.recent && now >= state.recent.until) state.recent = null;
  if (state.flash && now >= state.flash.until) state.flash = null;
  const v = state.view;
  const scene = v ? sceneOf(v, !cameraOnly) : null;
  if (!cameraOnly) {
    if (!geometryUnchanged) state.pairFlow?.refresh?.(v);
    dropStaleSelection(v);
    document.dispatchEvent(new Event('cg:canvas-selection'));
  }
  const summary = v ? `n${v.nodes.length},e${v.edges.length},k${Math.round(cam.k * 100)}` : 'null';
  if (document.body.dataset.draw !== summary) document.body.dataset.draw = summary;
  if (document.hidden) return; // 看不见时不画，也不重新占用刚交还的位图内存
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  // 画笔状态会从上一次重绘带过来，先恢复默认，画面才只取决于当前内容。
  ctx.globalAlpha = 1;
  ctx.lineJoin = 'miter';
  ctx.lineCap = 'butt';
  ctx.setLineDash([]);
  ctx.clearRect(0, 0, cv.width, cv.height);
  if (!v?.nodes.length) { drawNotice(v ? t('canvas.noFunctions') : '…'); return; }

  const { k } = cam;
  const labels = labelLayout(v, geometryUnchanged || cameraOnly, labelsOf);
  const focus = focusModel(scene, state);
  setShownLabels(focus.labelEdges, !focus.labelEdges && k < LOD.label);

  // 有焦点时底图整体退淡，相关的框在两层之间补回原样，函数框始终压在框的底色上。
  // 镜头对齐到整像素：平移后旧位图可以原样搬，文字也不会忽清忽虚。
  const origin = { x: Math.round(cam.x * dpr), y: Math.round(cam.y * dpr) };
  const world = () => ctx.setTransform(k * dpr, 0, 0, k * dpr, origin.x, origin.y);
  const area = viewport(W, H);
  const inFocus = (b) => (b.root || focus.boxes.has(b.id)) && boxVisible(b, area);
  const lit = focus.dim ? { dirs: (v.containers || []).filter(inFocus), files: (v.groups || []).filter(inFocus) } : { dirs: [], files: [] };
  const content = [scene.id, scene.geomRev, scene.lookRev, k, dpr, cv.width, cv.height, appearanceStamp()].join('/');
  const update = layerUpdater(scene, labels, content, { ...origin, width: cv.width, height: cv.height, dpr });
  const layer = (name, alpha) => {
    update(name);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = alpha;
    layers[name].blit(ctx, origin.x, origin.y);
    ctx.globalAlpha = 1;
    if (layers[name].patched) settle();
    world();
  };
  const labelsOn = labels.length && !focus.labelEdges && k >= LOD.label;
  // 内容刚变的那一帧（缩放、拖动、换图）尽量直接画：连续变化时位图每帧都作废，先画再搬只会多花时间。
  // 停下来之后由 settle() 补建位图，悬停和点选从那时起只做合成。
  const direct = repaint || content !== lastContent;
  lastContent = content;
  if (direct) settle();
  world();
  if (direct && !focus.dim) {
    paintUnder(ctx, scene, area, k);
    paintOver(ctx, scene, area, k);
    if (labelsOn) paintLabels(ctx, labels, area, k);
  } else if (direct) {
    // 退淡是按层整体算的：上层直接画好再统一降透明度，其余依次垫到后面，结果与两张位图合成相同，只多用一张位图。
    paintOver(ctx, scene, area, k);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = `rgba(0, 0, 0, ${DIM.over})`;
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.globalCompositeOperation = 'destination-over';
    world();
    for (const g of lit.files.toReversed()) drawBoxBody(ctx, g, false, k, true);
    for (const c of lit.dirs.toReversed()) drawBoxBody(ctx, c, true, k, true);
    layer('under', DIM.under);
    ctx.globalCompositeOperation = 'source-over';
  } else {
    layer('under', focus.dim ? DIM.under : 1);
    for (const c of lit.dirs) drawBoxBody(ctx, c, true, k);
    for (const g of lit.files) drawBoxBody(ctx, g, false, k);
    layer('over', focus.dim ? DIM.over : 1);
    if (labelsOn) layer('labels', 1);
  }

  effectCamera = { x: origin.x / dpr, y: origin.y / dpr, k, dpr };
  drawFocusEdges(ctx, scene, focus, area, k);
  const titles = titlePlan(scene, k);
  for (const g of lit.files) drawBoxTitle(ctx, g, false, titles.get(g));
  for (const c of lit.dirs) if (titles.has(c)) drawBoxTitle(ctx, c, true, titles.get(c));
  drawPreviews(ctx, k);
  drawFocusNodes(ctx, scene, focus, area, k);
  if (focus.labelEdges?.size) {
    const items = labels.filter((item) => focus.labelEdges.has(item.edge) && boxVisible(item.rect, area));
    drawEdgeLabels(ctx, items, k, (key) => (state.multiSelection?.labels ? state.multiSelection.labels.has(key) : state.selectedLabel === key));
  }
  if (focus.box) drawSelectedBox(ctx, scene, focus.box, titles, k);
  drawHandles(ctx, k, dpr);

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawHints(ctx, scene, focus, { w: W, h: H });
  drawStatus(ctx, `${v.nodes.length} / ${v.edges.length}  ·  ${Math.round(k * 100)}%`, H);
  drawEffects(now);
  scheduleDraw();
}

/** 需要强调的线：同一样式合成一批，共用干线只出现一条。 */
function drawFocusEdges(ctx, scene, focus, area, k) {
  if (!focus.edges.size) return;
  const p = pixel(k), groups = new Map(), streams = [];
  const animate = !prefersReducedMotion();
  const back = (id) => (focus.nodes.has(id) ? frameSize(scene.node(id), focus.nodes.get(id), k).reach : 0);
  for (const [e, item] of focus.edges) {
    const pts = edgePoints(e);
    if (pts.length < 2 || !pathVisible(pts, area)) continue;
    const style = EDGE_STATES[item.state];
    const accent = item.color || (item.state === 'relation' ? roleColor(item.role)
      : item.state === 'ai' || item.state === 'recent' || item.state === 'hover' ? null : THEME.node.selected);
    let ink = edgeInk(e, accent);
    if (item.quiet) ink = mixHex(THEME.bg, ink, item.state === 'trace' ? 0.55 : 0.4);
    const width = Math.max(baseLineWidth(k), (style.width ? style.width + (item.strong ? 1 : 0) : 1.8) * p);
    const key = [style.rank + (item.strong ? 0.5 : item.quiet ? -0.5 : 0), ink, width, item.band || ''].join('|');
    let group = groups.get(key);
    if (!group) groups.set(key, group = { rank: Number(key.split('|')[0]), ink, width, band: item.band, casing: (style.casing || 0) * p, batch: new EdgeBatch() });
    group.batch.add(e, { from: back(e.from), to: back(e.to) });
    if (animate && item.flow && !item.quiet && e.change !== 'deleted' && (item.played || THEME.edge.selPulse)) {
      const color = item.band === AI_COLOR ? AI_COLOR : ink;
      // 双向的线两头都有箭头，来回同时流动只会添乱；用户主动播放时才分两侧流动。
      const direction = edgeDirection(e), both = direction === 'both', offset = both ? 2.5 : 0;
      if (direction === 'forward' || (both && item.played)) streams.push({ pts, color, offset });
      if (direction === 'reverse' || (both && item.played)) streams.push({ pts: pts.toReversed(), color, offset });
    }
  }
  for (const { ink, width, band, casing, batch } of [...groups.values()].sort((a, b) => a.rank - b.rank)) {
    strokeBatch(ctx, ink, batch, { width, arrow: Math.max(baseArrow(k), focusArrow(k, width / p)), casing, band, k, area });
  }
  for (const stream of mergeFlowStreams(streams)) effects.push({ kind: 'stream', ...stream });
}

/** 需要强调的函数框：先外框、再本体、最后标记，弱的先画，选中的压在最上面。 */
function drawFocusNodes(ctx, scene, focus, area, k) {
  if (!focus.nodes.size) return;
  const names = k >= LOD.name ? namePlan(scene, k) : null, comparing = Boolean(scene.view.comparison);
  const p = pixel(k), now = performance.now(), reduced = prefersReducedMotion();
  const list = [...focus.nodes].map(([id, item]) => ({ n: scene.node(id), item }))
    .filter(({ n }) => boxVisible(n, area))
    .sort((a, b) => NODE_STATES[a.item.state].rank - NODE_STATES[b.item.state].rank);
  const corner = (n) => (n.kind === 'var' ? 3 : 8);
  for (const { n, item } of list) drawHalo(ctx, n, item, k, corner(n));
  for (const { n, item } of list) {
    const radius = corner(n);
    const reach = drawFrame(ctx, n, item, k, radius);
    drawNodeBody(ctx, n, k, { names, comparing, recent: item.recent, framed: true });
    drawMarks(ctx, n, item, k);
    if (item.armed) {
      const gap = reach + 3 * p;
      effects.push({ kind: 'box', box: { x: n.x - gap, y: n.y - gap, w: n.w + gap * 2, h: n.h + gap * 2 }, radius: radius + gap, color: THEME.node.selected });
    }
    if (item.recent && !reduced && now < state.recent.rippleUntil) {
      effects.push({ kind: 'ripple', box: n, started: state.recent.started, dur: state.recent.rippleDur || RECENT_RIPPLE_MS });
    }
    if (item.state === 'selected') {
      const segments = plateSegments(n, focus.counts, k, names?.get(n));
      if (segments.length) {
        const others = list.filter((o) => o.n !== n && Math.abs(o.n.y - n.y) < 90 * p).map((o) => o.n);
        // 可拖动时外面还有一圈动态虚线，名牌让到虚线之外。
        drawPlate(ctx, segments, plateBox(n, segments, k, reach + (item.armed ? 5 * p : 0), area, others, item.armed));
      }
    }
  }
}

/** 点选的文件框 / 目录：描深边框、标题反白。不退淡其它内容，它只是右侧变量的范围。 */
function drawSelectedBox(ctx, scene, { kind, id }, titles, k) {
  const box = (kind === 'file' ? scene.view.groups : scene.view.containers)?.find((b) => b.id === id);
  if (!box || state.dragBox || state.resizeBox) return;
  const p = pixel(k);
  roundRect(ctx, box.x, box.y, box.w, box.h, kind === 'dir' ? 14 : 12);
  ctx.strokeStyle = THEME.node.selected;
  ctx.lineWidth = 2.4 * p;
  ctx.stroke();
  if (kind === 'file' || titles.has(box)) drawBoxTitle(ctx, box, kind === 'dir', titles.get(box), true);
}

/** 正在拉的手动连线、正在改接的端点。 */
function drawPreviews(ctx, k) {
  const { linkFrom, linkPos, dragEnd } = state;
  let line = null;
  if (linkFrom && linkPos) line = [linkFrom.x + linkFrom.w / 2, linkFrom.y + linkFrom.h / 2, linkPos.x, linkPos.y];
  if (dragEnd) {
    const pts = edgePoints(dragEnd.edge), from = dragEnd.which === 'from' ? pts.at(-1) : pts[0];
    line = [from[0], from[1], dragEnd.pos.x, dragEnd.pos.y];
  }
  if (!line) return;
  ctx.beginPath();
  ctx.moveTo(line[0], line[1]);
  ctx.lineTo(line[2], line[3]);
  ctx.strokeStyle = THEME.edge.manual;
  ctx.lineWidth = 2.2 * pixel(k);
  ctx.setLineDash([6 / k, 4 / k]);
  ctx.stroke();
  ctx.setLineDash([]);
}

/** 框选区域、调形手柄、缩放手柄与对齐参考线。 */
function drawHandles(ctx, k, dpr) {
  const accent = THEME.node.selected;
  const editable = !state.view.comparison && !state.at;
  if (state.marquee?.view === state.view) {
    const { x0, y0, x1, y1 } = state.marquee;
    const rect = [Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0)];
    ctx.fillStyle = hexToRgba(accent, 0.12);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.2 / k;
    ctx.setLineDash([5 / k, 3 / k]);
    ctx.fillRect(...rect);
    ctx.strokeRect(...rect);
    ctx.setLineDash([]);
  }
  const target = state.moveTarget;
  const square = (x, y, half) => { ctx.fillRect(x - half, y - half, half * 2, half * 2); ctx.strokeRect(x - half, y - half, half * 2, half * 2); };
  ctx.fillStyle = '#FFFFFF';
  ctx.strokeStyle = accent;
  if (target?.kind === 'edge' && editable && !state.multiSelection) {
    // 所有非零线段都有控制点，直线和单拐角线也可直接调形；两端圆点可拖到其他节点上重连。
    const pts = edgePoints(target.item);
    let total = 0;
    ctx.lineWidth = 1.5 / k;
    for (let i = 1; i < pts.length; i++) {
      const length = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      total += length;
      if (length >= 0.01) square((pts[i][0] + pts[i - 1][0]) / 2, (pts[i][1] + pts[i - 1][1]) / 2, Math.min(4.5 / k, length / 6));
    }
    ctx.lineWidth = 2 / k;
    for (const [x, y] of [pts[0], pts.at(-1)]) {
      ctx.beginPath();
      ctx.arc(x, y, Math.min(5 / k, total / 4), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  const box = state.resizeBox?.box || (target && !state.dragBox && !['edge', 'node'].includes(target.kind) ? target.item : null);
  const active = state.resizeBox?.box || (state.dragMoved ? state.dragBox?.box : null);
  if (active) {
    roundRect(ctx, active.x - 1, active.y - 1, active.w + 2, active.h + 2, 13);
    ctx.lineWidth = 2.4 / k;
    ctx.stroke();
  }
  if (box && !state.resizeBox) {
    const gap = 5 / k;
    effects.push({ kind: 'box', box: { x: box.x - gap, y: box.y - gap, w: box.w + gap * 2, h: box.h + gap * 2 }, radius: 12 + gap, color: accent });
  }
  if (box && editable) {
    ctx.lineWidth = 1.5 / k;
    const { x, y, w, h } = box, mx = x + w / 2, my = y + h / 2;
    for (const [hx, hy] of [[x, y], [mx, y], [x + w, y], [x + w, my], [x + w, y + h], [mx, y + h], [x, y + h], [x, my]]) square(hx, hy, 3.5 / k);
  }
  if (state.dragBox && state.dragMoved) {
    const { box: moved, guides } = state.dragBox;
    drawAlignmentGuides(ctx, guides.map(({ axis, at, peer }) => {
      const coord = axis === 'x' ? 'y' : 'x', size = axis === 'x' ? 'h' : 'w';
      return { axis, at, from: Math.min(moved[coord], peer[coord]), to: Math.max(moved[coord] + moved[size], peer[coord] + peer[size]) };
    }), k, dpr);
  }
  if (state.dragNode) drawAlignmentGuides(ctx, state.dragNodeGuides, k, dpr);
  if (state.dragSeg) drawAlignmentGuides(ctx, state.dragSeg.guides, k, dpr);
}

function drawAlignmentGuides(ctx, guides, k, dpr) {
  if (!guides?.length) return;
  const pixels = Math.max(1, Math.round(dpr)), extension = 12 / k;
  ctx.strokeStyle = '#D81B8C'; // 参考线用别处没有的颜色，不会被当成连线
  ctx.lineWidth = pixels / (k * dpr);
  ctx.setLineDash([4 / k, 4 / k]);
  for (const { axis, at, from, to } of guides) {
    const origin = Math.round(cam[axis] * dpr);
    const aligned = (Math.round(at * k * dpr + origin - pixels / 2) + pixels / 2 - origin) / (k * dpr);
    ctx.beginPath();
    if (axis === 'x') { ctx.moveTo(aligned, from - extension); ctx.lineTo(aligned, to + extension); }
    else { ctx.moveTo(from - extension, aligned); ctx.lineTo(to + extension, aligned); }
    ctx.stroke();
  }
  ctx.setLineDash([]);
}

// ---------------- 屏幕固定的提示 ----------------

function drawHints(ctx, scene, focus, size) {
  if (state.panning || state.dragNode || state.dragBox || state.resizeBox) return;
  const camera = effectCamera, { selected } = focus;
  const onScreen = (n) => n.x * camera.k + camera.x < size.w - 6 && (n.x + n.w) * camera.k + camera.x > 6 &&
    n.y * camera.k + camera.y < size.h - 6 && (n.y + n.h) * camera.k + camera.y > 6;
  const links = [];
  let list = [];
  if (selected && !onScreen(selected)) {
    // 选中的函数自己不在画面里：只指出它在哪边，其它关系等它回到画面再说。
    const at = exitPoint([[(size.w / 2 - camera.x) / camera.k, (size.h / 2 - camera.y) / camera.k],
      [selected.x + selected.w / 2, selected.y + selected.h / 2]], camera, size);
    if (at) list = [{ side: at.side, along: at.side === 'left' || at.side === 'right' ? at.y : at.x, ids: [selected.id], names: [nodeName(selected)], role: 'selected' }];
  } else if (selected) {
    for (const [e, role] of focus.relations.edgeRoles) {
      if (e.from === e.to || !edgePoints(e).length) continue;
      const id = e.from === selected.id ? e.to : e.from;
      links.push({ id, role, name: nodeName(scene.node(id)), points: e.from === selected.id ? e.points : e.points.toReversed() });
    }
  } else if (focus.kind === 'edge' || focus.kind === 'label') {
    for (const [e, item] of focus.edges) if (item.state === 'selected') for (const id of new Set([e.from, e.to])) {
      const n = scene.node(id);
      links.push({ id, role: 'selected', name: nodeName(n), points: id === e.to ? e.points : e.points.toReversed() });
    }
  }
  if (links.length) list = offscreenHints(links, camera, size, (id) => onScreen(scene.node(id)));
  if (!list.length) return;
  const text = (hint) => hint.names.length > 1 ? `${hint.names.length}` : fitText(hint.names[0], 11, 150, 600);
  const sign = { in: '↑', out: '↓', both: '↕', neutral: '•', selected: '◎' };
  const caption = (hint) => `${sign[hint.role]} ${text(hint)}`;
  hints = placeHints(list, (hint) => textWidth(caption(hint), 11, 600) + 28, size);
  ctx.textBaseline = 'middle';
  for (const hint of hints) {
    const ink = hint.role === 'selected' ? THEME.node.selected : roleColor(hint.role), cy = hint.y + hint.h / 2;
    roundRect(ctx, hint.x, hint.y, hint.w, hint.h, hint.h / 2);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.fillStyle = ink;
    ctx.font = `600 11px ${FONT}`;
    // 箭头朝着出屏的方向，左侧的签把箭头放在左边。
    const before = hint.side === 'left';
    const ax = before ? hint.x + 10 : hint.x + hint.w - 10;
    const [dx, dy] = { left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1] }[hint.side];
    ctx.beginPath();
    ctx.moveTo(ax + dx * 4, cy + dy * 4);
    ctx.lineTo(ax - dx * 3 - dy * 4, cy - dy * 3 + dx * 4);
    ctx.lineTo(ax - dx * 3 + dy * 4, cy - dy * 3 - dx * 4);
    ctx.fill();
    ctx.textAlign = 'left';
    ctx.fillText(caption(hint), hint.x + (before ? 18 : 8), cy + 0.5);
  }
}

/** 指针下的屏外小签。 */
const hintAt = (x, y) => hints.find((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) || null;

function drawStatus(ctx, text, H) {
  ctx.font = `11px ${FONT}`;
  roundRect(ctx, 6, H - 23, textWidth(text, 11, 400) + 14, 17, 8);
  ctx.fillStyle = hexToRgba(THEME.bg, 0.86);
  ctx.fill();
  ctx.fillStyle = '#8A887F';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 13, H - 14);
}

// ---------------- 截图与单线绘制 ----------------

/** 将画布中指定世界坐标区域（文件框、目录层级或整图）离屏高清渲染为 JPEG DataURL，不干扰当前镜头。 */
function captureBoxImage(box, { padding = 28, maxDim = 1280, quality = 0.85 } = {}) {
  const v = state.view;
  if (!v || !box || !Number.isFinite(box.w) || !Number.isFinite(box.h) || box.w <= 0 || box.h <= 0) return null;
  const worldW = box.w + padding * 2;
  const worldH = box.h + padding * 2;
  const scale = Math.min(2, maxDim / Math.max(worldW, worldH));
  const outW = Math.max(64, Math.min(maxDim, Math.round(worldW * scale)));
  const outH = Math.max(64, Math.min(maxDim, Math.round(worldH * scale)));
  const off = offscreenCanvas();
  off.width = outW;
  off.height = outH;
  const ctx = off.getContext('2d');
  if (!ctx) return null;
  try {
    const scene = sceneOf(v);
    const area = { left: box.x - padding, right: box.x + box.w + padding, top: box.y - padding, bottom: box.y + box.h + padding };
    ctx.fillStyle = THEME.bg || '#F7F6F2';
    ctx.fillRect(0, 0, outW, outH);
    ctx.setTransform(scale, 0, 0, scale, -area.left * scale, -area.top * scale);
    paintUnder(ctx, scene, area, scale);
    paintOver(ctx, scene, area, scale);
    if (scale >= LOD.label) paintLabels(ctx, labelLayout(v), area, scale);
    const dataUrl = off.toDataURL('image/jpeg', quality);
    return dataUrl.startsWith('data:image/') ? { dataUrl, width: outW, height: outH } : null;
  } catch {
    return null;
  } finally {
    off.remove();
  }
}

/** 单独画一条线，样式与整图一致。relationMeta 为 { role, emphasized }。 */
function drawEdge(ctx, e, related, selected, traceColor = null, animated = true, dimmed = false, relationMeta = null) {
  const { k } = cam, p = pixel(k), batch = new EdgeBatch();
  batch.add(e);
  const style = selected ? EDGE_STATES[traceColor ? 'trace' : 'selected'] : related ? EDGE_STATES.relation : null;
  const accent = traceColor || (selected ? THEME.node.selected : related && relationMeta?.role ? roleColor(relationMeta.role) : null);
  const width = style ? Math.max(baseLineWidth(k), (style.width + (relationMeta?.emphasized ? 1 : 0)) * p) : baseLineWidth(k);
  ctx.save();
  if (dimmed) ctx.globalAlpha = DIM.under;
  strokeBatch(ctx, edgeInk(e, accent), batch, { width, arrow: style ? focusArrow(k, width / p) : baseArrow(k), casing: (style?.casing || 0) * p,
    band: state.recent?.edges.has(edgeKey(e)) ? RECENT_COLOR : null, k,
    area: { left: -Infinity, right: Infinity, top: -Infinity, bottom: Infinity } });
  ctx.restore();
}

export {
  resize,
  draw,
  viewport,
  boxVisible,
  compositeEffects,
  captureBoxImage,
  panCanvas,
  finishPan,
  hintAt,
  drawEdge,
};
