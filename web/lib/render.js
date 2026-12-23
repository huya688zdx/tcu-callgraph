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
import { hooks } from './hooks.js';
import { t } from '../i18n.js';
import { els, state, cam, THEME, hexToRgba, FONT, edgeKey } from './state.js';
import { edgePoints } from './geometry.js';
import { drawEdgeLabels, labelBoxes, labelLayout, setShownLabels } from './edge-labels.js';
import { flowPulseColor, mergeFlowStreams } from './flow-geometry.js';
import { edgeDirection } from './edge-flow.js';
import { mixHex, roleColor, focusModel, sharedRoles } from './relation-focus.js';
import { visibleScene } from './scene-index.js';
const sceneOf = (view, fresh) => visibleScene(view, fresh, state.lines);
import { frameOf, framesOf } from '/core/frames.js';
import { FADED } from '/core/step-paint.js';
import { Layer, MARGIN } from './layer-cache.js';
import { pickedBox } from './selection-state.js';
import { exitPoint, offscreenHints, placeHints } from './offscreen-hints.js';
import { placePlate } from './plate.js';
import { periodBadgeBox, canvasPeriodBadge } from './period-text.js';
import {
  NODE_STATES, EDGE_STATES, DIM, LOD, pixel, BASE_LINE, BASE_ARROW, focusArrow, markRadius, AI_COLOR, RECENT_COLOR, NEUTRAL_COLOR,
} from './visual-states.js';
import {
  offscreenCanvas, roundRect, textWidth, fitText, nodeName, namePlan, titlePlan, appearanceStamp,
  drawBoxBody, drawBoxTitle, fileTags, drawFileTag, batchEdges, edgeInk, strokeBatch, strokeLines, strokeHeads, drawPlainEdges, EdgeBatch,
  drawNodeBody, drawStepsUnder, drawStepMarks, drawStepRim, drawHalo, drawFrame, frameSize, drawMarks, plateContent, drawPlate,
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

// 三个图层依次补画，共用横、竖两块窄画布，避免转向时反复分配。
const bands = [offscreenCanvas(), offscreenCanvas()];
const layers = { under: new Layer(offscreenCanvas(), bands), over: new Layer(offscreenCanvas(), bands), labels: new Layer(offscreenCanvas(), bands) };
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

/** 拖动途中不动的那些线：位置沿用拖动前的，框跟着变大而整张重画时不必每帧重新收集。 */
let still = { key: '', batches: null };
function stillBatches(scene, area, skip) {
  const [dragged] = skip, key = [scene.id, stillRev, scene.lookRev, dragged.id, THEME.edge.call, THEME.edge.var, THEME.edge.added, area.left, area.top, area.right, area.bottom].join('/');
  if (still.key !== key) still = { key, batches: batchEdges(scene.view.edges.filter((e) => !skip.has(e) && pathVisible(edgePoints(e), area))) };
  return still.batches;
}

/** skip：正在拖动的函数和它的连线。它们每帧都在变，只画在最上层，底图才能一直用同一张。 */
function paintUnder(ctx, scene, area, k, skip) {
  const { view } = scene;
  if (view.steps) { drawStepsUnder(ctx, view, k, { boxVisible, pathVisible, area, skip }); return; }
  for (const c of view.containers || []) if (boxVisible(c, area)) drawBoxBody(ctx, c, true, k);
  for (const g of view.groups || []) if (boxVisible(g, area)) drawBoxBody(ctx, g, false, k);
  if (skip) { drawPlainEdges(ctx, stillBatches(scene, area, skip), k, area); return; }
  const edges = scene.edgesIn(area);
  // 看得到大半张图时直接用整图路径，画布自己会裁掉外面的部分。
  drawPlainEdges(ctx, sceneBatches(scene, edges.length * 3 > view.edges.length ? view.edges : edges), k, area);
}

function paintOver(ctx, scene, area, k, skip) {
  const { view } = scene, titles = titlePlan(scene, k), names = k >= LOD.name ? namePlan(scene, k) : null;
  const comparing = Boolean(view.comparison);
  for (const g of view.groups || []) if (boxVisible(g, area)) drawBoxTitle(ctx, g, false, titles.get(g));
  for (const c of view.containers || []) if (titles.has(c) && boxVisible(c, area)) drawBoxTitle(ctx, c, true, titles.get(c));
  for (const n of scene.nodesIn(area)) if (!skip?.has(n)) drawNodeBody(ctx, n, k, { names, comparing });
  if (view.steps) drawStepMarks(ctx, view, k);
}

const paintLabels = (ctx, boxes, area, k) => drawEdgeLabels(ctx, boxes.filter(({ rect }) => boxVisible(rect, area)), k);

/** 按需更新位图：返回 update(name)，只有真正要合成的那几张才会去画。 */
function layerUpdater(scene, labels, content, skip, { x, y, width, height, dpr }) {
  const { k } = cam, scale = k * dpr;
  const need = { l: -x, t: -y, r: width - x, b: height - y };
  if (labels !== lastLabels) { lastLabels = labels; labelsStamp++; }
  const paints = { under: (ctx, area) => paintUnder(ctx, scene, area, k, skip), over: (ctx, area) => paintOver(ctx, scene, area, k, skip),
    labels: (ctx, area) => paintLabels(ctx, labels, area, k) };
  // 角标、箭头和外溢的标题会伸出对象自身，取图范围相应放宽。
  const pad = 24 / k + 24;
  const painter = (name) => (ctx, s) => {
    const { e, f } = ctx.getTransform();
    ctx.setTransform(scale, 0, 0, scale, e, f);
    paints[name](ctx, { left: s.l / scale - pad, right: s.r / scale + pad, top: s.t / scale - pad, bottom: s.b / scale + pad });
  };
  return {
    update: (name, spare) => layers[name].update(name === 'labels' ? `${content}/${labelsStamp}` : content, need, dpr, painter(name), spare),
    /** 平移时替余量最少的那张位图往前补一条，每帧最多一张。dx, dy 为视口这一帧移动的设备像素。 */
    ahead(names, dx, dy) {
      if (!dx && !dy) return;
      const slack = names.map((name) => layers[name].slack(need, dx, dy)), least = Math.min(...slack), speed = Math.max(Math.abs(dx), Math.abs(dy));
      if (least > MARGIN * dpr / 2) return;
      const step = Math.round(Math.max(40 * dpr, Math.min(speed * names.length * 2.5, MARGIN * dpr)));
      const name = names[slack.indexOf(least)];
      layers[name].ahead(need, dx, dy, step, dpr, painter(name));
      settle();
    },
  };
}

const SETTLE_MS = 140;
let lastContent = null, lastOrigin = null;
let stillRev = 0; // 拖动开始前的位置版本：拖动途中其余对象都没有动
let settleTimer = 0;
let painting = null; // 最近一次重绘用的位图和更新方法
/** 停下来之后一张一张地重画位图，连同四周的余量：再次平移时直接搬，不必当场补画。 */
function settle() {
  clearTimeout(settleTimer);
  const rebuild = (names) => {
    if (!state.view || document.hidden || panOrigin || !painting) return;
    const [name, ...rest] = names;
    if (!name) { draw({ cameraOnly: true }); return; }
    // 一次补足四周余量，避免下一次平移刚开始就要画边条。
    if (!layers[name].whole) layers[name].valid = null;
    painting.update(name, MARGIN);
    settleTimer = setTimeout(() => rebuild(rest));
  };
  settleTimer = setTimeout(() => rebuild(painting?.names || []), SETTLE_MS);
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
  if (state.flash && (state.flash.view !== state.view || now >= state.flash.until)) state.flash = null;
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
    for (const band of bands) band.width = band.height = 0;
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

/** 大图的标签在后台摆好了，补画一次。拖动途中不插手，松手后的重绘自然会用上。 */
const labelsReady = () => { if (!state.dragNode && !state.dragBox && !state.resizeBox && !panOrigin) draw({ geometryUnchanged: true }); };

/** 已经不属于当前视图的移动目标和批量选择在这里收掉，别的模块换视图时不必逐项清理。 */
function dropStaleSelection(v) {
  // 同一视图也可能替换节点或分组对象。旧坐标不能继续用于闪烁描边。
  const flashing = state.flash?.box;
  if (flashing && !v?.nodes?.includes(flashing) && !v?.groups?.includes(flashing) &&
      !v?.containers?.includes(flashing)) state.flash = null;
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
  if (state.flash && (state.flash.view !== state.view || now >= state.flash.until)) state.flash = null;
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

  const { k } = cam, dim = v.steps ? FADED : DIM;
  const focus = focusModel(scene, state);
  const titles = titlePlan(scene, k);
  const labels = labelBoxes(scene, labelLayout(scene.view, geometryUnchanged || cameraOnly, labelsOf, labelsReady), k, focus.labelEdges, titles.values());
  setShownLabels(v, labels);

  // 有焦点时底图整体退淡，相关的框在两层之间补回原样，函数框始终压在框的底色上。
  // 镜头对齐到整像素：平移后旧位图可以原样搬，文字也不会忽清忽虚。
  const origin = { x: Math.round(cam.x * dpr), y: Math.round(cam.y * dpr) };
  const world = () => ctx.setTransform(k * dpr, 0, 0, k * dpr, origin.x, origin.y);
  const area = viewport(W, H);
  const inFocus = (b) => (b.root || focus.boxes.has(b.id)) && boxVisible(b, area);
  const lit = focus.dim ? { dirs: (v.containers || []).filter(inFocus), files: (v.groups || []).filter(inFocus) } : { dirs: [], files: [] };
  // 双击解锁后底图就不含这个函数和它的线：真正拖起来时位图已经备好，途中也只有它们在变。
  const movable = state.dragNode?.view === v ? state.dragNode.node : state.moveTarget?.view === v && state.moveTarget.kind === 'node' ? state.moveTarget.item : null;
  const dragged = movable && focus.selected === movable ? movable : null;
  const skip = dragged && new Set([dragged, ...focus.relations.edgeRoles.keys()]);
  if (!dragged || !state.dragNode) stillRev = scene.geomRev;
  const geometry = dragged ? `${dragged.id}/${stillRev}/${scene.boxRev}` : scene.geomRev;
  const content = [scene.id, geometry, scene.lookRev, k, dpr, cv.width, cv.height, appearanceStamp()].join('/');
  const tiles = layerUpdater(scene, labels, content, skip, { ...origin, width: cv.width, height: cv.height, dpr });
  const layer = (name, alpha) => {
    tiles.update(name);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = alpha;
    layers[name].blit(ctx, origin.x, origin.y);
    ctx.globalAlpha = 1;
    if (!layers[name].whole) settle();
    world();
  };
  const labelsOn = labels.length && !focus.labelEdges;
  // 内容刚变的那一帧（缩放、拖动、换图）尽量直接画：连续变化时位图每帧都作废，先画再搬只会多花时间。
  // 停下来之后由 settle() 补建位图，悬停和点选从那时起只做合成。
  const direct = repaint || content !== lastContent;
  lastContent = content;
  painting = { names: ['under', 'over', ...(labelsOn ? ['labels'] : [])], update: tiles.update };
  if (direct) settle();
  const moved = cameraOnly && !direct && lastOrigin ? [lastOrigin.x - origin.x, lastOrigin.y - origin.y] : [0, 0];
  lastOrigin = origin;
  world();
  if (direct && !focus.dim) {
    paintUnder(ctx, scene, area, k, skip);
    paintOver(ctx, scene, area, k, skip);
    if (labelsOn) paintLabels(ctx, labels, area, k);
  } else if (direct) {
    // 退淡是按层整体算的：上层直接画好再统一降透明度，其余依次垫到后面，结果与两张位图合成相同，只多用一张位图。
    paintOver(ctx, scene, area, k, skip);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = `rgba(0, 0, 0, ${focus.linesOnly ? 1 : dim.over})`;
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.globalCompositeOperation = 'destination-over';
    world();
    if (!v.steps) for (const g of lit.files.toReversed()) drawBoxBody(ctx, g, false, k, true);
    for (const c of lit.dirs.toReversed()) drawBoxBody(ctx, c, true, k, true);
    layer('under', dim.under);
    ctx.globalCompositeOperation = 'source-over';
  } else {
    layer('under', focus.dim ? dim.under : 1);
    for (const c of lit.dirs) drawBoxBody(ctx, c, true, k);
    if (!v.steps) for (const g of lit.files) drawBoxBody(ctx, g, false, k);
    layer('over', focus.dim && !focus.linesOnly ? dim.over : 1);
    if (labelsOn) layer('labels', 1);
    tiles.ahead(painting.names, ...moved);
    world();
  }

  effectCamera = { x: origin.x / dpr, y: origin.y / dpr, k, dpr };
  // 总览时高亮主干有几个屏幕像素宽，裁掉所有节点内部，不能盖住非选中节点的文字。
  if (k < 0.35 && focus.edges.size) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top);
    for (const n of scene.nodesIn(area)) ctx.rect(n.x, n.y, n.w, n.h);
    ctx.clip('evenodd');
    drawFocusEdges(ctx, scene, focus, area, k);
    ctx.restore();
  } else drawFocusEdges(ctx, scene, focus, area, k);
  const emphasis = focusNodes(scene, focus, area), near = focus.labelEdges ? labels.filter(({ rect }) => boxVisible(rect, area)) : [];
  const { tags, plate } = captions(scene, focus, lit.files, near, titles, viewport(W, H, -8), k);
  for (const { n, item } of emphasis) drawHalo(ctx, n, item, k, corner(n)); // 晕先画，不罩住标题和旁边的函数框
  if (v.steps) for (const g of lit.files) drawStepRim(ctx, g, k);
  for (const g of lit.files) drawBoxTitle(ctx, g, false, tags.has(g) ? null : titles.get(g));
  for (const c of lit.dirs) if (titles.has(c)) drawBoxTitle(ctx, c, true, titles.get(c));
  drawPreviews(ctx, k);
  drawFocusNodes(ctx, scene, emphasis, k);
  drawEdgeLabels(ctx, near, k, (key) => (state.multiSelection?.labels ? state.multiSelection.labels.has(key) : state.selectedLabel === key));
  for (const tag of tags.values()) drawFileTag(ctx, tag);
  if (plate) drawPlate(ctx, plate, plate.at);
  if (focus.box) drawSelectedBox(ctx, scene, focus.box, titles, k);
  drawHandles(ctx, k, dpr);

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawHints(ctx, scene, focus, { w: W, h: H });
  if (hooks.painted.length) for (const update of hooks.painted) update();
  else drawStatus(ctx, `${v.nodes.length} / ${v.edges.length}  ·  ${Math.round(k * 100)}%`, H);
  drawEffects(now);
  scheduleDraw();
}

/** 横竖各段都平移同样的距离，拐角仍然对得上；两个端点只横移不前后移，箭头仍抵着函数框。 */
function shiftPath(pts, by) {
  const out = pts.map(([x, y]) => [x + by, y + by]);
  for (const [end, next] of [[0, 1], [pts.length - 1, pts.length - 2]]) {
    const along = pts[end][0] === pts[next][0] ? 1 : 0;
    out[end][along] = pts[end][along];
  }
  return out;
}

/** 需要强调的线：同一样式合成一批，共用干线只出现一条。 */
function drawFocusEdges(ctx, scene, focus, area, k) {
  if (!focus.edges.size) return;
  const p = pixel(k), groups = new Map(), streams = [];
  const animate = k >= 0.35 && !prefersReducedMotion();
  const back = (id) => (focus.nodes.has(id) ? frameSize(scene.node(id), focus.nodes.get(id), k).reach : 0);
  const lanes = focus.relations ? sharedRoles(focus.relations.edgeRoles) : [];
  for (const [e, item] of focus.edges) {
    const pts = edgePoints(e);
    if (pts.length < 2 || !pathVisible(pts, area)) continue;
    const style = EDGE_STATES[item.state];
    const accent = item.color || (item.state === 'relation' ? roleColor(item.role)
      : ['ai', 'recent', 'hover', 'kept'].includes(item.state) ? null : THEME.node.selected);
    let ink = edgeInk(e, accent);
    if (item.quiet) ink = mixHex(THEME.bg, ink, item.state === 'trace' ? 0.55 : 0.4);
    const width = Math.max(BASE_LINE, (style.width ? style.width + (item.strong ? 1 : 0) : 1.8) * p);
    // 指向选中函数的箭头排在最后画，和出去的线挤在一起时仍然看得见。
    const key = [style.rank + (item.strong ? 0.5 : item.quiet ? -0.5 : 0) + (item.role === 'in' ? 0.1 : 0), ink, width, item.band || ''].join('|');
    let group = groups.get(key);
    if (!group) groups.set(key, group = { rank: Number(key.split('|')[0]), ink, width, band: item.band, casing: (style.casing || 0) * p, batch: new EdgeBatch() });
    const lane = lanes.indexOf(item.role), shift = lane < 0 ? 0 : (lane - (lanes.length - 1) / 2) * focusArrow(k, 2.2) * 0.8;
    const path = shift ? shiftPath(pts, shift) : pts;
    group.batch.add(e, { from: back(e.from), to: back(e.to) }, path);
    if (animate && item.flow && !item.quiet && e.change !== 'deleted' && (item.played || THEME.edge.selPulse)) {
      const color = item.band === AI_COLOR ? AI_COLOR : ink;
      // 双向的线两头都有箭头，来回同时流动只会添乱；用户主动播放时才分两侧流动。
      const direction = edgeDirection(e), both = direction === 'both', offset = both ? 2.5 : 0;
      if (direction === 'forward' || (both && item.played)) streams.push({ pts: path, color, offset });
      if (direction === 'reverse' || (both && item.played)) streams.push({ pts: path.toReversed(), color, offset });
    }
  }
  const ordered = [...groups.values()].sort((a, b) => a.rank - b.rank);
  for (const { ink, width, band, casing, batch } of ordered) strokeLines(ctx, ink, batch, { width, casing, band, k, area });
  // 箭头统一放在所有线之上：同一个接口有进有出时，进来的箭头不会被出去的线盖掉。
  for (const { ink, width, batch } of ordered) strokeHeads(ctx, ink, batch, { arrow: Math.max(BASE_ARROW, focusArrow(k, width / p)), k });
  for (const stream of mergeFlowStreams(streams)) effects.push({ kind: 'stream', ...stream });
}

const corner = (n) => (n.kind === 'var' ? 3 : 8);

/** 画面内需要强调的函数框，弱的在前。 */
const focusNodes = (scene, focus, area) => [...focus.nodes].map(([id, item]) => ({ n: scene.node(id), item }))
  .filter(({ n }) => boxVisible(n, area))
  .sort((a, b) => NODE_STATES[a.item.state].rank - NODE_STATES[b.item.state].rank);

/** 外框 → 本体 → 标记。选中框缩得很小时比函数框大得多，所以它的外框最先画，不盖住紧挨着的相关函数。 */
function drawFocusNodes(ctx, scene, list, k) {
  if (!list.length) return;
  const names = k >= LOD.name ? namePlan(scene, k) : null, comparing = Boolean(scene.view.comparison);
  const p = pixel(k), now = performance.now(), reduced = prefersReducedMotion();
  for (const { n, item } of list) if (item.state === 'selected') drawFrame(ctx, n, item, k, corner(n));
  for (const { n, item } of list) {
    const radius = corner(n), { reach } = frameSize(n, item, k);
    if (item.state !== 'selected') drawFrame(ctx, n, item, k, radius);
    drawNodeBody(ctx, n, k, { names, comparing, recent: item.recent, framed: true });
    if (item.armed) {
      const gap = reach + 3 * p;
      effects.push({ kind: 'box', box: { x: n.x - gap, y: n.y - gap, w: n.w + gap * 2, h: n.h + gap * 2 }, radius: radius + gap, color: THEME.node.selected });
    }
    if (item.recent && k >= 0.35 && !reduced && now < state.recent.rippleUntil) {
      effects.push({ kind: 'ripple', box: n, started: state.recent.started, dur: state.recent.rippleDur || RECENT_RIPPLE_MS });
    }
  }
  for (const { n, item } of list) drawMarks(ctx, n, item, k);
}

const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inflate = (b, by) => ({ x: b.x - by, y: b.y - by, w: b.w + by * 2, h: b.h + by * 2 });

/** 选中函数的名牌：内容和位置。visible 为看得见的范围；函数自己不在画面里时没有名牌。 */
function platePlan(scene, focus, labels, titles, ownTag, visible, k) {
  const { selected: n } = focus, item = n && focus.nodes.get(n.id);
  if (!n || !boxVisible(n, visible)) return null;
  const p = pixel(k), content = plateContent(n, focus.counts, k, k >= LOD.name ? namePlan(scene, k).get(n) : null, visible.right - visible.left);
  if (!content.segments.length) return null;
  // 可拖动时外面还有一圈动态虚线，名牌让到虚线之外。
  const frame = inflate(n, frameSize(n, item, k).reach + (item.armed ? 5 * p : 0)), reach = 90 * p + content.w;
  const nearby = { left: n.x - reach, right: n.x + n.w + reach, top: n.y - 90 * p, bottom: n.y + n.h + 90 * p };
  const obstacles = labels.map(({ rect }) => ({ ...rect, cost: 5 }));
  if (ownTag) obstacles.push({ ...ownTag, cost: 5 });
  // 拖动时每帧都要重算，只避开相关的函数，不为其余的重建索引。
  for (const o of state.dragNode ? [...focus.nodes.keys()].map((id) => scene.node(id)) : scene.nodesIn(nearby)) {
    const other = o !== n && focus.nodes.get(o.id);
    if (other) obstacles.push({ ...inflate(o, Math.max(frameSize(o, other, k).reach, NODE_STATES[other.state].mark ? markRadius(o, k) * 0.9 : 0)), cost: 3 });
    else if (o !== n) obstacles.push({ x: o.x, y: o.y, w: o.w, h: o.h, cost: 0.8 });
  }
  // 进出这个函数的箭头和引线。许多线共用一个接口，每个接口只算一次。
  const ports = new Map(), arrow = focusArrow(k, 2.2) + 3 * p;
  for (const [e, role] of focus.relations.edgeRoles) for (const [at, next] of [[e.points?.[0], e.points?.[1]], [e.points?.at(-1), e.points?.at(-2)]]) {
    if (!next || (at === e.points[0] ? e.from : e.to) !== n.id) continue;
    const reachOut = frameSize(n, item, k).reach + arrow, dx = Math.sign(next[0] - at[0]), dy = Math.sign(next[1] - at[1]), half = arrow * 0.6;
    const box = { x: Math.min(at[0], at[0] + dx * reachOut) - (dx ? 0 : half), y: Math.min(at[1], at[1] + dy * reachOut) - (dy ? 0 : half),
      w: dx ? reachOut : half * 2, h: dy ? reachOut : half * 2 };
    const key = [at[0], at[1], dx, dy].join(), cost = role === 'out' ? 2 : 6;
    if (cost > (ports.get(key)?.cost || 0)) ports.set(key, { ...box, cost });
  }
  obstacles.push(...ports.values());
  for (const e of focus.relations.edgeRoles.keys()) for (let i = 1; i < (e.points?.length || 0); i++) {
    const [ax, ay] = e.points[i - 1], [bx, by] = e.points[i];
    if (obstacles.length < 400) obstacles.push({ x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(ax - bx) + 0.1, h: Math.abs(ay - by) + 0.1, cost: 0.15 });
  }
  for (const [box, title] of titles) if (boxVisible(box, nearby)) {
    const pill = title.h !== 26 || !scene.view.groups?.includes(box);
    const rect = pill ? title : { x: title.x + 12, y: title.y + 4, w: textWidth(title.text, title.size), h: 18 };
    obstacles.push({ ...rect, cost: box.id === n.group ? (ownTag ? 0 : 5) : pill ? 1.5 : 1 });
  }
  if (canvasPeriodBadge(n)) {
    const badge = periodBadgeBox(n, n.w * 0.6, 10.5);
    if (badge) obstacles.push({ ...badge, cost: 1 });
  }
  return { ...content, at: placePlate(frame, content, visible, obstacles, { gap: p, straddle: !content.named && !item.armed }) };
}

/**
 * 选中函数的名牌，和相关文件的名称标签。文件标题小得读不出来，或者被选中框盖住时才用标签写出名称。
 * 选中函数自己的文件最先占位，然后是名牌，其它文件有空位才写。
 */
function captions(scene, focus, files, labels, titles, visible, k) {
  const frames = files.length ? [...focus.nodes].map(([id, item]) => { const n = scene.node(id); return inflate(n, frameSize(n, item, k).reach); }) : [];
  const small = files.filter((g) => {
    if (g.piece) return k < 0.4; // 标题随框一起画，缩得很小时才另挂标签
    const title = titles.get(g);
    if (!title || title.size * k < 6.5) return true;
    const text = { x: title.x + 12, y: title.y + title.h / 2 - title.size * 0.4, w: textWidth(title.text, title.size), h: title.size * 0.8 };
    return frames.some((b) => overlaps(b, text));
  });
  const own = small.find((g) => g.id === focus.selected?.group);
  if (!small.length) return { tags: new Map(), plate: platePlan(scene, focus, labels, titles, null, visible, k) };
  const inFiles = new Set();
  for (const id of focus.nodes.keys()) inFiles.add(scene.node(id).group);
  const taken = [...labels.map(({ rect }) => rect), ...(scene.view.containers || []).filter((c) => titles.has(c)).map((c) => titles.get(c))];
  for (const [id, item] of focus.nodes) { const n = scene.node(id); taken.push(inflate(n, Math.max(frameSize(n, item, k).reach, markRadius(n, k)))); }
  const covers = (b) => scene.nodesIn({ left: b.x, top: b.y, right: b.x + b.w, bottom: b.y + b.h }).length > 0;
  // 拖动时每帧都要重算，不为查无关的函数重建索引。
  const first = fileTags(own ? [own] : [], taken, k, visible, state.dragNode ? null : covers), plate = platePlan(scene, focus, labels, titles, first.get(own), visible, k);
  taken.push(...first.values());
  if (plate) taken.push(plate.at);
  return { plate, tags: new Map([...first, ...fileTags(small.filter((g) => g !== own && inFiles.has(g.id)), taken, k, visible)]) };
}

/** 点选的文件框 / 目录：描深边框、标题反白。不退淡其它内容，它只是右侧变量的范围。 */
function drawSelectedBox(ctx, scene, { kind, id }, titles, k) {
  const boxes = kind === 'file' ? scene.view.groups : scene.view.containers, picked = frameOf(boxes, id);
  if (!picked || state.dragBox || state.resizeBox) return;
  const p = pixel(k);
  // 选中的是文件，它的几个框一起描深
  for (const box of framesOf(boxes, picked)) {
    if (box.piece) { drawStepRim(ctx, box, k, true); continue; }
    roundRect(ctx, box.x, box.y, box.w, box.h, kind === 'dir' ? 14 : 12);
    ctx.strokeStyle = THEME.node.selected;
    ctx.lineWidth = 2.4 * p;
    ctx.stroke();
    if (kind === 'file' || titles.has(box)) drawBoxTitle(ctx, box, kind === 'dir', titles.get(box), true);
  }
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
  const sign = { in: '↑', out: '↓', both: '↕', neutral: '•', selected: '◎' };
  const caption = (hint) => hint.names.length === 1 ? `${sign[hint.role]} ${fitText(hint.names[0], 11, 150, 600)}`
    : hint.role === 'mixed' ? Object.keys(sign).filter((role) => hint.counts[role]).map((role) => sign[role] + hint.counts[role]).join(' ')
    : `${sign[hint.role]} ${hint.names.length}`;
  hints = placeHints(list, (hint) => textWidth(caption(hint), 11, 600) + 28, size);
  ctx.textBaseline = 'middle';
  for (const hint of hints) {
    const ink = hint.role === 'selected' ? THEME.node.selected : hint.role === 'mixed' ? NEUTRAL_COLOR : roleColor(hint.role), cy = hint.y + hint.h / 2;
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
    paintLabels(ctx, labelBoxes(scene, labelLayout(v), scale, null, titlePlan(scene, scale).values()), area, scale);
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
  const width = style ? Math.max(BASE_LINE, (style.width + (relationMeta?.emphasized ? 1 : 0)) * p) : BASE_LINE;
  ctx.save();
  if (dimmed) ctx.globalAlpha = DIM.under;
  strokeBatch(ctx, edgeInk(e, accent), batch, { width, arrow: style ? focusArrow(k, width / p) : BASE_ARROW, casing: (style?.casing || 0) * p,
    band: state.recent?.edges.has(edgeKey(e)) ? RECENT_COLOR : null, k,
    area: { left: -Infinity, right: Infinity, top: -Infinity, bottom: Infinity } });
  ctx.restore();
}

/** 当前点选下名牌、文件标签、连线标签各在哪里。只读，供核对它们有没有互相遮挡。reuse 同 labelLayout。 */
function captionPlan(reuse = false) {
  const v = state.view, scene = sceneOf(v), focus = focusModel(scene, state), { k } = cam, dpr = window.devicePixelRatio || 1;
  const W = els.cv.width / dpr, H = els.cv.height / dpr, area = viewport(W, H), titles = titlePlan(scene, k);
  const labels = labelBoxes(scene, labelLayout(v, reuse), k, focus.labelEdges, titles.values()).filter(({ rect }) => boxVisible(rect, area));
  const files = (v.groups || []).filter((g) => focus.boxes?.has(g.id) && boxVisible(g, area));
  return { focus, titles, labels, ...captions(scene, focus, files, labels, titles, viewport(W, H, -8), k) };
}

export {
  captionPlan,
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
