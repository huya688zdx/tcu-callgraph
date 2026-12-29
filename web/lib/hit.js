/**
 * 指针下是什么：函数框、标题、连线、标签和屏外小签，以及跟着指针的提示。
 * 应用和离线查看器共用，点哪里得到什么完全一样。只读视图和点选状态，不改任何东西。
 */
import { els, state, cam } from './state.js';
import { edgePoints } from './geometry.js';
import { visibleScene, segmentDistance } from './scene-index.js';
const sceneOf = (view, fresh) => visibleScene(view, fresh, state.lines);
import { titlePlan } from './paint.js';
import { hitLabel } from './edge-labels.js';
import { hintAt } from './render.js';
import { focusBox } from './camera.js';

// 缓存画布与父容器边界矩形，避免单次 pointer 事件内多次读取 getBoundingClientRect 触发强制回流
let cachedParentRect = null;
let cachedCvRect = null;
let rectObserver = null;
let rectListenersReady = false;
const invalidateRects = () => { cachedParentRect = cachedCvRect = null; };
function ensureRectTracking() {
  if (rectListenersReady) return;
  rectListenersReady = true;
  if (typeof window !== 'undefined') {
    window.addEventListener?.('resize', invalidateRects, { passive: true });
    window.addEventListener?.('scroll', invalidateRects, { capture: true, passive: true });
  }
  if (typeof ResizeObserver !== 'undefined' && els.cv) {
    rectObserver = new ResizeObserver(invalidateRects);
    rectObserver.observe(els.cv);
    if (els.cv.parentElement) rectObserver.observe(els.cv.parentElement);
  }
}
function parentRect() {
  ensureRectTracking();
  if (!cachedParentRect) cachedParentRect = els.cv.parentElement.getBoundingClientRect();
  return cachedParentRect;
}
function cvRect() {
  ensureRectTracking();
  if (!cachedCvRect) cachedCvRect = els.cv.getBoundingClientRect();
  return cachedCvRect;
}

export function worldPos(e) {
  const rect = parentRect();
  return {
    x: (e.clientX - rect.left - cam.x) / cam.k,
    y: (e.clientY - rect.top - cam.y) / cam.k,
  };
}

/** 命中查询都走场景索引，与上一次绘制的内容一致：看到什么就点到什么。 */
export function hitTest(e) {
  if (!state.view) return null;
  const { x, y } = worldPos(e);
  return sceneOf(state.view, false).nodeAt(x, y);
}

/**
 * 命中文件框 / 目录容器的标题：单击查看范围，双击选中后才允许整体移动。
 * 位置取自绘制用的同一份标题布局。文件框整条标题栏可点，目录只有胶囊本身。
 */
export function hitTitle(e) {
  const v = state.view;
  if (!v) return null;
  const { x, y } = worldPos(e), scene = sceneOf(v, false), titles = titlePlan(scene, cam.k);
  for (const g of v.groups || []) {
    if (x >= g.x && x <= g.x + g.w && y >= g.y && y <= g.y + 26) return { box: g, kind: 'file' };
  }
  // 深层的先判，避免被外层容器的标题吞掉
  for (const c of scene.grids().containers) {
    const r = titles.get(c), pad = 2 / cam.k;
    if (r && x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad) return { box: c, kind: 'dir' };
  }
  return null;
}

const EDGE_RADIUS = 9;

export function hitEdges(e) {
  if (!state.view) return [];
  const { x, y } = worldPos(e);
  return sceneOf(state.view, false).edgesAt(x, y, EDGE_RADIUS / cam.k, 0.5 / cam.k);
}

export function selectedEdgeHit(e) {
  const edge = state.selectedEdge;
  if (!edge || !state.view?.edges.includes(edge)) return false;
  const { x, y } = worldPos(e), pts = edgePoints(edge), radius = EDGE_RADIUS / cam.k;
  return pts.some((p, i) => i > 0 && segmentDistance(x, y, pts[i - 1], p) <= radius);
}

export function hitEdge(e) {
  if (state.selectedEdge && !state.multiSelection?.trunk && selectedEdgeHit(e)) return state.selectedEdge;
  const hits = hitEdges(e);
  return hits.includes(state.selectedEdge) ? state.selectedEdge : hits[0] || null;
}

/** 当前已聚焦单条连线、指针也落在这条线上时，不让别的线的标签抢走点击。 */
export function hitOwnLabel(e) {
  const hit = hitLabel(worldPos(e));
  return hit && state.selectedEdge && !state.multiSelection?.trunk && hit.edge !== state.selectedEdge && selectedEdgeHit(e) ? null : hit;
}

export function hitHint(e) {
  const rect = cvRect();
  return hintAt(e.clientX - rect.left, e.clientY - rect.top);
}

/** 点屏外小签：把对面的函数移到画面里，不改变点选。 */
export function revealHint({ ids }) {
  const list = state.view.nodes.filter((n) => ids.includes(n.id));
  if (!list.length) return;
  const x = Math.min(...list.map((n) => n.x)), y = Math.min(...list.map((n) => n.y));
  focusBox({ x, y, w: Math.max(...list.map((n) => n.x + n.w)) - x, h: Math.max(...list.map((n) => n.y + n.h)) - y }, 60, { keepZoom: false });
}

const TOOLTIP_DELAY = 260; // 快速划过时不弹提示
let tooltipTimer = 0;

export function showTooltip(e, html, delay = TOOLTIP_DELAY) {
  const tip = els.tooltip, { clientX, clientY } = e;
  clearTimeout(tooltipTimer);
  const place = () => {
    if (tip.innerHTML !== html) tip.innerHTML = html;
    const rect = cvRect();
    const x = clientX - rect.left, y = clientY - rect.top, w = tip.offsetWidth, h = tip.offsetHeight;
    // 靠近右边、下边时翻到指针另一侧，不被画布裁掉。
    tip.style.left = `${x + 14 + w > rect.width - 6 ? Math.max(6, x - w - 10) : x + 14}px`;
    tip.style.top = `${y + 16 + h > rect.height - 6 ? Math.max(6, y - h - 10) : y + 16}px`;
    tip.style.opacity = '1';
  };
  if (!delay || tip.style.opacity === '1') place();
  else tooltipTimer = setTimeout(place, delay);
}

export function hideTooltip() {
  clearTimeout(tooltipTimer);
  if (els.tooltip.style.opacity !== '0') els.tooltip.style.opacity = '0';
}
