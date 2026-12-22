import { edgeCaption, isDataEdge } from './edge-flow.js';
/**
 * 画布交互：命中测试、拖拽移动、连线、折线手柄、滚轮平移与缩放
 * 事件在模块加载时一次性绑定
 */
import { t } from '../i18n.js';
import { nodePeriodBadge } from './period-text.js';
import { els, state, cam, esc, edgeKey, THEME } from './state.js';
import {
  moveNodeNoOverlap,
  moveEdgeSegment,
  rerouteScope,
  fullReroute,
  edgePoints,
} from './geometry.js';
import { draw, panCanvas, finishPan, hintAt, viewport, boxVisible } from './render.js';
import { titlePlan } from './paint.js';
import { sceneOf, segmentDistance } from './scene-index.js';
import { applySelection, pickedBox, escapeLayer, nextTrunkPick, nextEndpointPick } from './selection-state.js';
import { contentBounds, focusBox, stopCamAnim, panCam, zoomCam } from './camera.js';
import { nearestSide, routeEdges, collectSegments, collapse } from '/core/routing.js';
import {
  selectNode,
  showNodeMenu,
  setNodeChange,
  setEdgeChange,
  CHANGE_ITEMS,
  EDGE_ITEMS,
  COMPARISON_ITEMS,
} from './menu.js';
import { showMenu, showMenuSections, hideMenu } from './ctxmenu.js';
import { history, saveLayout, pushHistory, amendHistory, latestHistory, addManualEdge } from './history.js';
import { pendingRefine, refineLater } from './refine-later.js';
import { askAi, fileAiDetail, nodeAiDetail, publishAiSelection, renderDetail, renderVars, revealInTree } from './panels.js';
import { hitLabel, dragLabelTo, labelAnchor, saveLabels, edgeLabels } from './edge-labels.js';
import { edgeAiDetail, renderLabelPanel } from './label-panel.js';
import { statusLabel } from './change-status.js';
import {
  beginHierarchyMove, moveHierarchy, cancelHierarchyMove, updateCrossingEdgePreview,
  beginBoxResize, resizeBox, cancelBoxResize, shrinkBoxToFit,
  beginNodeMove, cancelNodeMove, syncNodeMoveBounds, stretchPath, autoShrinkContainerChain,
} from './hierarchy.js';
import { openManualNodeDialog, removeManualNodePermanently } from './manual-node.js';
import { pickPairFlow, clearPairFlow } from './pair-flow.js';
import { clearAiOverlay } from './ai-overlay.js';
import { hooks } from './hooks.js';

const RESIZE_CURSORS = {
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
};

/** 命中已解锁文件框 / 目录容器的 8 个缩放手柄或 4 条边。 */
function hitResizeHandle(e) {
  const mt = state.moveTarget;
  if (!state.view || state.view.comparison || state.at) return null;
  if (!mt || mt.view !== state.view || (mt.kind !== 'file' && mt.kind !== 'dir')) return null;
  const b = mt.item;
  const p = worldPos(e);
  const r = 8 / cam.k;
  const corners = [
    ['nw', b.x, b.y],
    ['ne', b.x + b.w, b.y],
    ['se', b.x + b.w, b.y + b.h],
    ['sw', b.x, b.y + b.h],
    ['n', b.x + b.w / 2, b.y],
    ['e', b.x + b.w, b.y + b.h / 2],
    ['s', b.x + b.w / 2, b.y + b.h],
    ['w', b.x, b.y + b.h / 2],
  ];
  let best = null;
  let bestDist = Infinity;
  for (const [edge, hx, hy] of corners) {
    if (Math.abs(p.x - hx) <= r && Math.abs(p.y - hy) <= r) {
      const dist = Math.hypot(p.x - hx, p.y - hy);
      if (dist < bestDist) {
        bestDist = dist;
        best = { kind: mt.kind, box: b, edge };
      }
    }
  }
  if (best) return best;
  const edgeTol = 5 / cam.k;
  const withinX = p.x >= b.x - edgeTol && p.x <= b.x + b.w + edgeTol;
  const withinY = p.y >= b.y - edgeTol && p.y <= b.y + b.h + edgeTol;
  if (withinX && Math.abs(p.y - (b.y + b.h)) <= edgeTol) return { kind: mt.kind, box: b, edge: 's' };
  if (withinX && Math.abs(p.y - b.y) <= edgeTol) return { kind: mt.kind, box: b, edge: 'n' };
  if (withinY && Math.abs(p.x - (b.x + b.w)) <= edgeTol) return { kind: mt.kind, box: b, edge: 'e' };
  if (withinY && Math.abs(p.x - b.x) <= edgeTol) return { kind: mt.kind, box: b, edge: 'w' };
  return null;
}

hooks.startManualLink = (n) => {
  if (!n || state.at || state.view?.comparison) return;
  resetDragState();
  state.moveTarget = null;
  state.linkFrom = n;
  state.linkMode = 'click';
  state.linkPos = { x: n.x + n.w / 2, y: n.y + n.h / 2 };
  els.cv.classList.add('linking');
  draw({ geometryUnchanged: true });
};
function worldPos(e) {
  const rect = els.cv.parentElement.getBoundingClientRect();
  return {
    x: (e.clientX - rect.left - cam.x) / cam.k,
    y: (e.clientY - rect.top - cam.y) / cam.k,
  };
}

// 浏览器会对屏幕坐标取整。去掉换算后的尾差，避免同一落点选出不同的绕线路径。
const dragDelta = (pixels) => Math.round(pixels / cam.k * 1000) / 1000;

/** 命中查询都走场景索引，与上一次绘制的内容一致：看到什么就点到什么。 */
function hitTest(e) {
  if (!state.view) return null;
  const { x, y } = worldPos(e);
  return sceneOf(state.view, false).nodeAt(x, y);
}

/**
 * 命中文件框 / 目录容器的标题：单击查看范围，双击选中后才允许整体移动。
 * 位置取自绘制用的同一份标题布局。文件框整条标题栏可点，目录只有胶囊本身。
 */
function hitTitle(e) {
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

function hitEdges(e) {
  if (!state.view) return [];
  const { x, y } = worldPos(e);
  return sceneOf(state.view, false).edgesAt(x, y, EDGE_RADIUS / cam.k, 0.5 / cam.k);
}

function selectedEdgeHit(e) {
  const edge = state.selectedEdge;
  if (!edge || !state.view?.edges.includes(edge)) return false;
  const { x, y } = worldPos(e), pts = edgePoints(edge), radius = EDGE_RADIUS / cam.k;
  return pts.some((p, i) => i > 0 && segmentDistance(x, y, pts[i - 1], p) <= radius);
}

function hitEdge(e) {
  if (state.selectedEdge && !state.multiSelection?.trunk && selectedEdgeHit(e)) return state.selectedEdge;
  const hits = hitEdges(e);
  return hits.includes(state.selectedEdge) ? state.selectedEdge : hits[0] || null;
}

/** 当前已聚焦单条连线、指针也落在这条线上时，不让别的线的标签抢走点击。 */
function hitOwnLabel(e) {
  const hit = hitLabel(worldPos(e));
  return hit && state.selectedEdge && !state.multiSelection?.trunk && hit.edge !== state.selectedEdge && selectedEdgeHit(e) ? null : hit;
}

function hitHint(e) {
  const rect = els.cv.getBoundingClientRect();
  return hintAt(e.clientX - rect.left, e.clientY - rect.top);
}

/** 已解锁的文件框 / 目录：框内空白也能拖动，不必瞄准标题。 */
function hitUnlockedBody(e) {
  const { moveTarget } = state;
  if (moveTarget?.view !== state.view || (moveTarget?.kind !== 'file' && moveTarget?.kind !== 'dir')) return null;
  const { x, y } = worldPos(e), b = moveTarget.item;
  return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h ? { kind: moveTarget.kind, box: b } : null;
}

const canEdit = () => !state.view?.comparison && !state.at;

/**
 * 指针下最上面的可操作对象，次序与绘制的上下层一致。悬停高亮、光标、提示和按下鼠标都只看这一个结果，
 * 因此光标显示什么，点下去就操作什么。
 */
function pick(e) {
  if (!state.view) return { kind: 'none' };
  const hint = hitHint(e);
  if (hint) return { kind: 'hint', hint };
  const label = hitOwnLabel(e);
  if (label) return { kind: 'label', label };
  if (canEdit()) {
    const end = hitEnd(e);
    if (end) return { kind: 'end', end };
    const segment = hitSegment(e);
    if (segment) return { kind: 'segment', segment };
    const handle = hitResizeHandle(e);
    if (handle) return { kind: 'handle', handle };
  }
  const node = hitTest(e);
  if (node) return { kind: 'node', node };
  const title = hitTitle(e);
  if (title) return { kind: 'title', title };
  const edges = state.selectedEdge && !state.multiSelection?.trunk && selectedEdgeHit(e) ? [state.selectedEdge] : hitEdges(e);
  if (edges.length) return { kind: 'edge', edges };
  const body = canEdit() && hitUnlockedBody(e);
  return body ? { kind: 'body', body } : { kind: 'none' };
}

let preTrunkCycle = null;

function pickEdgeAt(e, onPick, useSelection = false) {
  // 已明确锁定两点直连关系时，点中这条高亮边不应跳到背景中被淡化的其他共线分支。
  if (state.selectedEdge && state.directPairEdge && selectedEdgeHit(e)) {
    const pairHits = state.trunkHits?.length > 1 && state.trunkHits.includes(state.selectedEdge)
      ? state.trunkHits : null;
    if (useSelection || !pairHits) {
      onPick(state.selectedEdge, { trunkHits: pairHits, directPair: true });
      return true;
    }
    const group = state.multiSelection?.trunk ? state.multiSelection.hits : null;
    const prevSelected = !group ? state.selectedEdge : null;
    const next = group ? pairHits[0] : pairHits[pairHits.indexOf(state.selectedEdge) + 1];
    if (prevSelected) {
      preTrunkCycle = {
        view: state.view, edge: prevSelected, trunkHits: pairHits, directPair: true,
        clientX: e.clientX, clientY: e.clientY, at: performance.now(),
      };
    }
    onPick(next || pairHits[0], { trunkHits: pairHits, trunkGroup: next ? null : pairHits, directPair: true, scrollToTrunkBranch: Boolean(next) });
    return true;
  }
  if (useSelection && state.selectedEdge && !state.multiSelection?.trunk && selectedEdgeHit(e)) {
    const hits = hitEdges(e);
    const trunkHits = state.trunkHits?.length > 1 && state.trunkHits.includes(state.selectedEdge)
      ? state.trunkHits
      : hits.length > 1 && hits.includes(state.selectedEdge) ? hits : null;
    onPick(state.selectedEdge, { trunkHits, directPair: state.directPairEdge });
    return true;
  }
  const hits = hitEdges(e);
  if (!hits.length) return false;
  if (hits.length === 1) {
    preTrunkCycle = null;
    onPick(hits[0]);
    return true;
  }
  if (useSelection) {
    const target = hits.includes(state.selectedEdge) ? state.selectedEdge : hits[0];
    onPick(target, { trunkHits: hits });
    return true;
  }
  // 点击共线干线绝不弹窗：首次点击直接在画布高亮经过该干线的全部连线与两端节点；
  // 连续点击同一干线时，在「全部共线分支 → 第 1 条 → 第 2 条 …」之间顺滑循环切换。
  const hitSet = new Set(hits);
  const sameTrunk = (list) => list?.length === hits.length && list.every((edge) => hitSet.has(edge));
  const continuing = hits.includes(state.selectedEdge) && sameTrunk(state.prevTrunkHits);
  const trunkHits = continuing ? state.prevTrunkHits : hits;
  const group = state.multiSelection?.trunk ? state.multiSelection.hits : null;
  if (state.selectedEdge && !group && hits.includes(state.selectedEdge)) {
    // 记下本次单击前的已选连线：若紧接着触发双击，则还原到原连线进入编辑而不是切到下一条。
    preTrunkCycle = {
      view: state.view,
      edge: state.selectedEdge,
      trunkHits: continuing ? trunkHits : state.trunkHits,
      directPair: state.directPairEdge,
      clientX: e.clientX,
      clientY: e.clientY,
      at: performance.now(),
    };
  } else {
    preTrunkCycle = null;
  }
  const next = nextTrunkPick(trunkHits, { selectedEdge: state.selectedEdge, group, continuing });
  onPick(next.edge, { trunkHits, trunkGroup: next.group, scrollToTrunkBranch: !next.group });
  return true;
}

/** 双击解锁后，整段连线都可拖动，不局限于控制点附近。 */
function hitSegment(e) {
  if (!state.selectedEdge || !moveReady('edge', state.selectedEdge) || state.view?.comparison) return null;
  const p = worldPos(e);
  const pts = edgePoints(state.selectedEdge);
  let distance = 8 / cam.k, best = null;
  for (let i = 0; i < pts.length - 1; i++) {
    if (Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) < 0.01) continue;
    const d = segmentDistance(p.x, p.y, pts[i], pts[i + 1]);
    if (d <= distance) {
      const orient = Math.abs(pts[i + 1][0] - pts[i][0]) < 0.5 ? 'v' : 'h';
      best = { edge: state.selectedEdge, index: i, orient };
      distance = d;
    }
  }
  return best;
}

function hitEnd(e) {
  if (!state.selectedEdge || !moveReady('edge', state.selectedEdge) || state.view?.comparison) return null;
  const p = worldPos(e);
  const pts = edgePoints(state.selectedEdge);
  const length = pts.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);
  const r = Math.min(5 / cam.k, length / 4);
  if (Math.hypot(p.x - pts[0][0], p.y - pts[0][1]) <= r) return 'from';
  const last = pts[pts.length - 1];
  if (Math.hypot(p.x - last[0], p.y - last[1]) <= r) return 'to';
  return null;
}

const snapTolerance = (event) => event.shiftKey ? 0 : Math.max(6, 8 / cam.k);

function moveSeg(seg, x, y, tolerance = 0) {
  return moveEdgeSegment(state.view, seg, x, y, tolerance);
}

/**
 * 拖拽节点时的重路由缓存。
 * liveReroute 每帧都要 filter 一遍全表边、再 collectSegments 一遍其余边，
 * 但这两个集合在一帧内是不变的，所以在 pointerdown 时算一次：
 *   related  = 与该节点相连的边（每帧只重布这些）
 *   segments = 其余边的线段（作为避让约束）
 * 等价于 geometry.js 的 liveReroute(nodeId)，只是把 O(E) 的准备工作挪到了拖拽开始。
 */
let dragCache = null;
let moveFrame = 0;
let pendingMove = null;
const moveReady = (kind, item) => state.moveTarget?.view === state.view &&
  state.moveTarget.kind === kind && state.moveTarget.item === item;

function selectEdge(edge, { scrollToTrunkBranch = false, ...options } = {}) {
  if (state.pairFlow) clearPairFlow({ paint: false });
  applySelection(state, { edge, ...options });
  draw();
  renderDetail(null);
  renderLabelPanel({ scrollToTrunkBranch });
}

hooks.selectEdge = selectEdge;

function activeTrunk() {
  const hits = state.trunkHits;
  return hits?.length > 1 && (hits.includes(state.selectedEdge) || state.multiSelection?.trunk) ? hits : null;
}

/** 共线分支的端点：依次展示整组、单条分支，轮完一圈后返回 false，由普通点击选中这个函数。 */
function pickTrunkEndpoint(id) {
  if (state.directPairEdge) return false;
  const trunkHits = activeTrunk();
  const next = trunkHits && nextEndpointPick(trunkHits, id, {
    selectedEdge: state.selectedEdge, group: state.multiSelection?.trunk ? state.multiSelection.hits : null, focusNode: state.trunkFocusNode,
  });
  if (!next) return false;
  selectEdge(next.edge, { trunkHits, trunkGroup: next.group, focusNode: id, scrollToTrunkBranch: true });
  return true;
}

/**
 * 移动完成后的收尾：重新布线、收紧容器、记一步历史。大图上最费时的精修放到后台，换上结果时更新同一步历史。
 * 上一次的精修还没换上就又拖了一次时，两次动过的函数一起精修；中间撤销过的不再管。
 */
function settleMove(ids, view, boxId) {
  const pending = pendingRefine(view);
  const moved = pending && history.stack.lastIndexOf(pending.snapshot, history.idx) >= 0 ? new Set([...pending.movedIds, ...ids]) : ids;
  const affected = fullReroute(moved, { later: true });
  if (boxId) autoShrinkContainerChain(view, boxId);
  pushHistory();
  if (!affected) return;
  const snapshot = latestHistory();
  refineLater(view, moved, affected, () => {
    if (boxId) autoShrinkContainerChain(view, boxId);
    amendHistory(snapshot);
    draw();
  });
  pendingRefine(view).snapshot = snapshot;
}

/** 清掉所有拖拽态（不动连线预览）；pointerup 先取快照再调用 */
function resetDragState() {
  cancelAnimationFrame(moveFrame);
  moveFrame = 0;
  pendingMove = null;
  state.dragNode = null;
  state.dragNodeGuides = [];
  state.dragBox = null;
  state.resizeBox = null;
  state.dragEnd = null;
  state.dragSeg = null;
  state.dragLabel = null;
  state.dragStart = null;
  state.marquee = null;
  state.linkFrom = null;
  state.linkPos = null;
  state.linkMode = null;
  state.panning = false;
  state.dragMoved = false;
  dragCache = null;
  els.cv.classList.remove('panning', 'linking');
  els.cv.style.cursor = '';
}

/** pointercancel / lostpointercapture：直接丢弃这次手势，不提交任何变更 */
function cancelDrag() {
  const active =
    state.dragBox || state.resizeBox || state.dragNode || state.dragEnd || state.dragSeg || state.dragLabel || state.panning || state.linkFrom || state.marquee;
  if (state.dragBox) cancelHierarchyMove(state.dragBox);
  if (state.resizeBox) cancelBoxResize(state.resizeBox);
  if (state.dragSeg) {
    state.dragSeg.edge.points = state.dragSeg.original;
    state.dragSeg.edge.custom = state.dragSeg.custom;
  }
  if (state.dragNode) {
    cancelNodeMove(state.dragNode);
    dragCache?.related.forEach((ed, i) => { ed.points = dragCache.paths[i].map((p) => [...p]); });
  }
  resetDragState();
  state.panMoved = false;
  if (active) draw();
}

/**
 * 命中文件框 / 目录容器本体（不含函数节点）
 * 右键它们时要能「定位到当前文件 / 当前目录」——越靠里越优先
 */
function hitBox(e) {
  const v = state.view;
  if (!v) return null;
  const p = worldPos(e);
  for (const g of v.groups || []) {
    if (p.x >= g.x && p.x <= g.x + g.w && p.y >= g.y && p.y <= g.y + g.h) return { kind: 'file', box: g };
  }
  for (const c of sceneOf(v, false).grids().containers) {
    if (p.x >= c.x && p.x <= c.x + c.w && p.y >= c.y && p.y <= c.y + c.h) return { kind: 'dir', box: c };
  }
  return null;
}

function boxAiDetail({ kind, box }) {
  // 按周期生成的分组没有对应的源码路径。
  if (state.groupMode === 'period' && !box.root) return null;
  return fileAiDetail(box.id, kind, box.label || box.id);
}

function selectBox(hit, { unlock = false } = {}) {
  if (state.pairFlow) clearPairFlow({ paint: false });
  applySelection(state, { box: { kind: hit.kind, id: hit.box.id } });
  if (unlock) state.moveTarget = { kind: hit.kind, item: hit.box, view: state.view };
  renderDetail(null, boxAiDetail(hit));
  renderVars();
  renderLabelPanel();
  draw();
}

const askNodeItem = { value: 'askAi', label: 'ai.askNode' };

function addNodeAiAction(node) {
  const menu = els.ctxMenu;
  if (!menu || window.__EXPORT) return;
  // 函数菜单由 showNodeMenu 渲染，追加按钮后重新校正可视区域。
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.askAi = '';
  button.textContent = t(askNodeItem.label);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    hideMenu();
    askAi(nodeAiDetail(node));
  });
  menu.appendChild(button);
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth - 8) menu.style.left = `${Math.max(8, window.innerWidth - rect.width - 8)}px`;
  if (rect.bottom > window.innerHeight - 8) menu.style.top = `${Math.max(8, window.innerHeight - rect.height - 8)}px`;
}

function openEdgeMenu(e, edge, selection) {
  selectEdge(edge, selection);
  const comparing = Boolean(state.view?.comparison);
  const items = [...EDGE_ITEMS];
  if (comparing) items.unshift({ value: 'auto', label: 'status.auto' });
  if (!window.__EXPORT) items.push({ value: 'askAi', label: 'ai.askEdge' });
  const current = comparing && edge.statusSource !== 'manual' ? 'auto' : edge.change || 'existing';
  showMenu(e.clientX, e.clientY, t('menu.edge'), items, current, (v) =>
    v === 'askAi' ? askAi(edgeAiDetail(edge)) : setEdgeChange(edge, v));
}

els.cv.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!state.view) return;
  hideTooltip();
  if (state.linkFrom) {
    resetDragState();
    draw({ geometryUnchanged: true });
    return;
  }
  if (state.moveTarget || state.multiSelection) { state.moveTarget = state.multiSelection = null; draw(); }
  const comparing = Boolean(state.view?.comparison);
  const editable = !comparing && !state.at;

  const label = hitOwnLabel(e);
  if (label) {
    openEdgeMenu(e, label.edge, { labelId: label.label.id });
    return;
  }

  const n = hitTest(e);
  if (n) {
    if (state.pairFlow) clearPairFlow({ paint: false });
    selectNode(n.id);
    if (n.kind === 'var') {
      const items = (comparing ? COMPARISON_ITEMS : CHANGE_ITEMS).map((it) => ({
        ...it,
        active: it.value === (comparing && n.statusSource !== 'manual' ? 'auto' : n.change || 'existing'),
      }));
      const sections = [
        ...(editable ? [{
          id: 'manualConnect',
          items: [
            { value: 'connect', label: 'manual.connectNode' },
            ...(n.manual ? [{ value: 'deleteManual', label: 'manual.deleteVar' }] : []),
          ],
        }] : []),
        { id: 'change', label: 'status.title', items },
      ];
      if (!window.__EXPORT) sections.push({ items: [askNodeItem] });
      showMenuSections(e.clientX, e.clientY, n.name || n.id, sections, (v) => {
        if (v === 'askAi') return askAi(nodeAiDetail(n));
        if (v === 'connect') return hooks.startManualLink?.(n);
        if (v === 'deleteManual') return removeManualNodePermanently(n);
        return setNodeChange(n, v);
      });
      return;
    }
    showNodeMenu(e.clientX, e.clientY, n);
    addNodeAiAction(n);
    return;
  }

  if (pickEdgeAt(e, (edge, selection) => openEdgeMenu(e, edge, selection), true)) return;

  // 文件框 / 目录容器：添加手工函数或变量、调整大小、收缩空白、定位到文件树
  const box = hitBox(e);
  if (box) {
    selectBox(box);
    const detail = boxAiDetail(box);
    const title = String(box.box.label || box.box.id || '');
    const sections = [];
    const isRealFileBox = box.kind === 'file' && state.groupMode !== 'period' &&
      !String(box.box.id || '').startsWith('period-');
    if (isRealFileBox && editable) {
      sections.push({
        id: 'manualAdd',
        label: 'manual.menuSection',
        items: [
          { value: 'addFn', label: 'manual.addFn' },
          { value: 'addVar', label: 'manual.addVar' },
        ],
      });
    }
    if (editable) {
      sections.push({
        id: 'boxSize',
        label: 'box.sizeMenu',
        items: [
          { value: 'unlockBox', label: 'box.resize' },
          { value: 'fitBox', label: 'box.fitContent' },
        ],
      });
    }
    sections.push({
      id: 'locate',
      label: 'menu.locate',
      items: [
        {
          value: 'locate',
          label: box.kind === 'file' ? 'locate.treeFile' : 'locate.treeDir',
        },
      ],
    });
    if (detail && !window.__EXPORT) sections.push({ items: [{ value: 'askAi', label: 'ai.askFile' }] });
    showMenuSections(e.clientX, e.clientY, title, sections, (v) => {
      if (v === 'askAi') return askAi(detail);
      if (v === 'addFn') return openManualNodeDialog({ file: box.box.id, kind: 'fn' });
      if (v === 'addVar') return openManualNodeDialog({ file: box.box.id, kind: 'var' });
      if (v === 'unlockBox') return selectBox(box, { unlock: true });
      if (v === 'fitBox') {
        pushHistory();
        if (shrinkBoxToFit(state.view, box)) pushHistory();
        draw();
        return;
      }
      revealInTree(box.kind, box.box.id);
    });
    return;
  }
  hideMenu();
});

els.cv.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  hideTooltip();
  if (state.linkFrom && state.linkMode === 'click') {
    const from = state.linkFrom;
    const target = hitTest(e);
    resetDragState();
    if (target && target.id !== from.id && canEdit() && state.view?.nodes.includes(from)) {
      addManualEdge(from.id, target.id);
    }
    draw();
    return;
  }
  hideMenu();
  stopCamAnim();
  resetDragState(); // 兜底：上一次手势若没收到 pointerup/pointercancel，这里先清干净
  if (!state.view) return;
  const editable = canEdit();
  const n = hitTest(e);
  if (n && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    document.activeElement?.blur();
    applySelection(state, null);
    void pickPairFlow(n.id);
    renderDetail(null);
    renderVars();
    renderLabelPanel();
    return;
  }
  if (n && e.shiftKey && editable) {
    state.moveTarget = null;
    state.linkFrom = n;
    state.linkPos = worldPos(e);
    state.dragStart = { x: e.clientX, y: e.clientY };
    els.cv.classList.add('linking');
    els.cv.setPointerCapture(e.pointerId);
    return;
  }

  // 只允许拖动已双击选中的层级；单击只切换右侧范围。
  const startBoxDrag = (target) => {
    pushHistory();
    state.dragBox = beginHierarchyMove(state.view, target);
    if (state.dragBox.crossing.length && state.dragBox.crossing.length <= 6) {
      state.dragBox.stationarySegments = collectSegments(state.dragBox.stationary);
    }
    state.dragStart = { x: e.clientX, y: e.clientY };
    els.cv.style.cursor = 'grabbing';
    els.cv.setPointerCapture(e.pointerId);
  };

  let hit = pick(e);
  // 双击连线的第二下落在别的线的标签上时，仍按连线处理。
  if (hit.kind === 'label' && e.detail >= 2 && state.selectedEdge && hit.label.edge !== state.selectedEdge) hit = { kind: 'edge' };
  if (hit.kind !== 'edge') preTrunkCycle = null;

  if (hit.kind === 'hint') {
    revealHint(hit.hint);
    return;
  }

  if (hit.kind === 'label') {
    const lb = hit.label;
    selectEdge(lb.edge, { labelId: lb.label.id });
    if (!editable) return;
    const anchor = labelAnchor(lb.edge);
    state.dragLabel = {
      edge: lb.edge,
      label: lb.label,
      start: worldPos(e),
      dx: lb.rect.x + lb.rect.w / 2 - anchor.x,
      dy: lb.rect.y + lb.rect.h / 2 - anchor.y,
      moved: false,
    };
    els.cv.setPointerCapture(e.pointerId);
    return;
  }

  if (hit.kind === 'end') {
    state.dragEnd = { edge: state.selectedEdge, which: hit.end, pos: worldPos(e), hover: null };
    els.cv.setPointerCapture(e.pointerId);
    return;
  }

  if (hit.kind === 'segment') {
    const seg = hit.segment;
    pushHistory();
    state.dragSeg = { ...seg, view: state.view, original: seg.edge.points.map((p) => [...p]), custom: seg.edge.custom,
      start: worldPos(e), origin: [...seg.edge.points[seg.index]], guides: [] };
    state.dragStart = { x: e.clientX, y: e.clientY };
    els.cv.style.cursor = seg.orient === 'h' ? 'row-resize' : 'col-resize';
    els.cv.setPointerCapture(e.pointerId);
    return;
  }

  if (hit.kind === 'handle') {
    const rh = hit.handle;
    pushHistory();
    state.resizeBox = beginBoxResize(state.view, { kind: rh.kind, box: rh.box }, rh.edge);
    state.dragStart = { x: e.clientX, y: e.clientY };
    els.cv.style.cursor = RESIZE_CURSORS[rh.edge] || 'nwse-resize';
    els.cv.setPointerCapture(e.pointerId);
    draw();
    return;
  }

  if (hit.kind === 'node') {
    if (!e.shiftKey && pickTrunkEndpoint(n.id)) return;
    if (!editable || !moveReady('node', n)) {
      if (state.pairFlow) clearPairFlow({ paint: false });
      selectNode(n.id);
      return;
    }
    pushHistory();
    state.dragNode = beginNodeMove(state.view, n);
    state.dragStart = { x: e.clientX, y: e.clientY, nx: n.x, ny: n.y };
    state.dragMoved = false;
    // 拖拽期间每帧都要重布这些边：相关边与其他边线段只在这里算一次
    const related = state.view.edges.filter((ed) => ed.from === n.id || ed.to === n.id);
    const others = state.view.edges.filter((ed) => ed.from !== n.id && ed.to !== n.id);
    const connected = new Set(related.map((ed) => ed.from === n.id ? ed.to : ed.from));
    dragCache = { related, connected, segments: collectSegments(others),
      slow: related.length * state.view.edges.length > PREVIEW_WORK ? 2 : 0, paths: related.map((ed) => ed.points.map((p) => p.slice())) };
    els.cv.setPointerCapture(e.pointerId);
    return;
  }

  if (hit.kind === 'title') {
    state.flash = null;
    if (editable && moveReady(hit.title.kind, hit.title.box)) startBoxDrag(hit.title);
    else selectBox(hit.title);
    return;
  }

  if (hit.kind === 'edge') {
    if (e.detail >= 2 && preTrunkCycle && preTrunkCycle.view === state.view &&
        performance.now() - preTrunkCycle.at <= 700 &&
        Math.hypot(e.clientX - preTrunkCycle.clientX, e.clientY - preTrunkCycle.clientY) <= 12 &&
        state.view?.edges?.includes(preTrunkCycle.edge)) {
      selectEdge(preTrunkCycle.edge, {
        trunkHits: preTrunkCycle.trunkHits,
        directPair: preTrunkCycle.directPair,
      });
      return;
    }
    if (pickEdgeAt(e, selectEdge, e.detail >= 2)) return;
  }

  if (hit.kind === 'body') {
    state.flash = null;
    startBoxDrag(hit.body);
    return;
  }

  if (e.shiftKey && editable && state.view?.nodes.length) {
    const { x, y } = worldPos(e);
    state.marquee = { x0: x, y0: y, x1: x, y1: y, view: state.view };
    els.cv.setPointerCapture(e.pointerId);
    return;
  }
  const editing = state.moveTarget;
  state.moveTarget = null;
  state.panning = true;
  if (editing) draw({ geometryUnchanged: true });
  state.panMoved = false;
  state.last = { x: e.clientX, y: e.clientY };
  state.dragStart = state.last;
  els.cv.classList.add('panning');
  els.cv.setPointerCapture(e.pointerId);
});

function handlePointerMove(e) {
  if (state.marquee) {
    const { x, y } = worldPos(e);
    state.marquee.x1 = x;
    state.marquee.y1 = y;
    draw({ geometryUnchanged: true });
    return;
  }
  if (state.resizeBox) {
    const drag = state.resizeBox;
    if (drag.view !== state.view) { cancelDrag(); return; }
    const dx = e.clientX - state.dragStart.x, dy = e.clientY - state.dragStart.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) state.dragMoved = true;
    if (state.dragMoved) {
      const changed = resizeBox(drag, dragDelta(dx), dragDelta(dy));
      draw({ geometryUnchanged: !changed });
    }
    return;
  }
  if (state.dragBox) {
    const drag = state.dragBox;
    if (drag.view !== state.view) { cancelDrag(); return; }
    const dx = e.clientX - state.dragStart.x, dy = e.clientY - state.dragStart.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) state.dragMoved = true;
    if (state.dragMoved) {
      const changed = moveHierarchy(drag, dragDelta(dx), dragDelta(dy), e.shiftKey ? 0 : 8 / cam.k);
      if (changed && drag.crossing.length) {
        if (drag.crossing.length <= 6 && drag.stationarySegments) {
          const moving = collectSegments(drag.internal);
          const fixed = drag.stationarySegments;
          routeEdges(state.view.nodes, drag.crossing, {
            existing: { h: [...fixed.h, ...moving.h], v: [...fixed.v, ...moving.v], edges: [...fixed.edges, ...moving.edges] },
            preservePaths: true,
          });
        } else {
          updateCrossingEdgePreview(drag);
        }
      }
      // 拖拽过程复用标签缓存，避免每帧重算全图标签碰撞造成卡顿；松手后完整重绘。
      draw({ geometryUnchanged: true });
    }
    return;
  }
  if (state.dragLabel) {
    const { edge, label, start, dx, dy } = state.dragLabel;
    const anchor = labelAnchor(edge);
    if (anchor) {
      const p = worldPos(e);
      // 偏移是相对「线中央锚点」存的：节点挪动后标签会跟着线走
      const center = { x: anchor.x + dx + (p.x - start.x), y: anchor.y + dy + (p.y - start.y) };
      if (dragLabelTo(edge, label, center)) {
        state.dragLabel.moved = true;
        draw({ labelsOf: edge });
      }
    }
    return;
  }

  if (state.dragEnd) {
    state.dragEnd.pos = worldPos(e);
    const n = hitTest(e);
    const other = state.dragEnd.which === 'from' ? state.dragEnd.edge.to : state.dragEnd.edge.from;
    state.dragEnd.hover = n && n.id !== other ? n : null;
    draw({ geometryUnchanged: true });
    return;
  }

  if (state.dragSeg) {
    const seg = state.dragSeg;
    if (seg.view !== state.view) { cancelDrag(); return; }
    if (Math.abs(e.clientX - state.dragStart.x) + Math.abs(e.clientY - state.dragStart.y) <= 3 &&
        !state.dragMoved && !seg.guides.length) return;
    const p = worldPos(e);
    if (moveSeg(seg, seg.origin[0] + p.x - seg.start.x, seg.origin[1] + p.y - seg.start.y, snapTolerance(e))) {
      state.dragMoved = true;
      state.dragSeg.edge.custom = true;
    }
    draw({ geometryUnchanged: true });
    return;
  }

  if (state.dragNode) {
    const drag = state.dragNode;
    if (drag.view !== state.view) { cancelDrag(); return; }
    const dx = dragDelta(e.clientX - state.dragStart.x);
    const dy = dragDelta(e.clientY - state.dragStart.y);
    if (Math.abs(e.clientX - state.dragStart.x) + Math.abs(e.clientY - state.dragStart.y) > 3) state.dragMoved = true;
    if (!state.dragMoved) return;
    const area = viewport(els.cv.clientWidth, els.cv.clientHeight);
    const changed = moveNodeNoOverlap(drag, state.dragStart.nx + dx, state.dragStart.ny + dy, {
      tolerance: snapTolerance(e), connected: dragCache.connected, visible: (n) => boxVisible(n, area),
    });
    state.dragNodeGuides = drag.guides;
    if (changed) {
      // 从按下时的折线调整端部，避免逐帧重新选面和改走廊。
      previewRoutes(drag.node);
      syncNodeMoveBounds(drag);
    }
    draw({ geometryUnchanged: true });
    return;
  }

  if (state.linkFrom) {
    state.linkPos = worldPos(e);
    const over = hitTest(e);
    state.hover = over && over.id !== state.linkFrom.id ? over.id : null;
    showTooltip(e, state.hover
      ? `<b>${esc(state.linkFrom.name)} → ${esc(over.name)}</b><br>${t(state.linkMode === 'click' ? 'manual.linkClickComplete' : 'manual.linkReleaseComplete')}`
      : `<b>${esc(state.linkFrom.name)} → …</b><br>${t('manual.linkHint')}`, 0);
    draw({ cameraOnly: true });
    return;
  }

  if (state.panning) {
    const dx = e.clientX - state.last.x;
    const dy = e.clientY - state.last.y;
    const start = state.dragStart || state.last;
    const previewBounds = state.panMoved ? null : contentBounds;
    if (Math.abs(e.clientX - start.x) + Math.abs(e.clientY - start.y) > 3) state.panMoved = true;
    state.last = { x: e.clientX, y: e.clientY };
    panCanvas(dx, dy, previewBounds);
    return;
  }

  hoverAt(e);
}

const FRAME_BUDGET = 12, PREVIEW_WORK = 12000;
/**
 * 拖动函数时的连线预览。大图里连着几十条线的函数布一次线要几百毫秒，跟不上手：一眼就知道太多的（要布的线数 × 全图线数）
 * 从一开始就只拉伸接头，其余的先试着布线，超时了再改。松手时都会重新布好。
 */
function previewRoutes(node) {
  const { related, paths, segments } = dragCache, dx = node.x - state.dragStart.nx, dy = node.y - state.dragStart.ny;
  if (dragCache.slow >= 2) {
    related.forEach((ed, i) => {
      ed.points = ed.from === ed.to ? paths[i].map(([x, y]) => [x + dx, y + dy]) : stretchPath(paths[i], ed.from === node.id, dx, dy);
    });
    return;
  }
  const start = performance.now();
  related.forEach((ed, i) => { ed.points = paths[i].map((p) => p.slice()); });
  routeEdges(state.view.nodes, related, { existing: segments, preservePaths: true });
  const took = performance.now() - start;
  if (took > FRAME_BUDGET) dragCache.slow += (took > FRAME_BUDGET * 3 ? 2 : 1); // 偶尔一次超时不算
}

const sameList = (a, b) => a === b || (a?.length === b?.length && !!a && a.every((item, i) => item === b[i]));

/** 按指针下的对象更新悬停状态和光标，返回高亮是否变了。 */
function setHover(hit) {
  const node = hit.kind === 'node' ? hit.node.id : null;
  const edges = hit.kind === 'edge' ? hit.edges : hit.kind === 'label' ? [hit.label.edge] : null;
  els.cv.style.cursor = cursorOf(hit);
  if (node === state.hover && sameList(edges, state.hoverEdges)) return false;
  state.hover = node;
  state.hoverEdges = edges;
  return true;
}

let pointer = null; // 指针在画布上的最近位置，离开后为 null

/** 滚轮、动画或换视图让画面在静止的指针下移动后，重新判断指着什么。只改状态，由调用方重绘。 */
hooks.refreshHover = () => {
  if (pointer && state.view && !busy()) setHover(pick(pointer));
};

/** 悬停只改高亮、光标和提示。高亮没变就不重绘。 */
function hoverAt(e) {
  const hit = pick(e);
  if (setHover(hit)) draw({ cameraOnly: true });
  const text = tooltipOf(hit);
  if (text) showTooltip(e, text);
  else hideTooltip();
}

function cursorOf(hit) {
  if (hit.kind === 'handle') return RESIZE_CURSORS[hit.handle.edge] || 'nwse-resize';
  if (hit.kind === 'end') return 'crosshair';
  if (hit.kind === 'segment') return hit.segment.orient === 'h' ? 'row-resize' : 'col-resize';
  if (hit.kind === 'label') return canEdit() ? 'move' : 'pointer';
  if (hit.kind === 'node') return moveReady('node', hit.node) ? 'move' : 'pointer';
  if (hit.kind === 'title') return moveReady(hit.title.kind, hit.title.box) ? 'grab' : 'pointer';
  if (hit.kind === 'body') return 'grab';
  return hit.kind === 'none' ? '' : 'pointer';
}

/** 提示先说「这是什么」，操作说明只在对象已选中、下一步确实可做时给一行。 */
function tooltipOf(hit) {
  const lines = [];
  const status = (target) => {
    const manual = target.statusSource === 'manual';
    if (manual || (target.change && target.change !== 'existing')) {
      lines.push(t('canvas.status', { status: statusLabel(target.change) }) + (manual ? t('canvas.manualStatus') : ''));
    }
  };
  const minor = (text) => `<span style="opacity:.7">${text}</span>`;
  if (hit.kind === 'node') {
    const n = hit.node;
    lines.push(`<b>${esc(n.displayName || n.name)}</b>`);
    lines.push(minor(esc(n.file) + (n.manual ? ` · ${t(n.kind === 'var' ? 'node.manualVar' : 'node.manualFn')}` : `:${n.line}`)));
    const badge = nodePeriodBadge(n);
    if (badge) lines.push(`<b>${esc(badge.text)}</b>${badge.multi ? ' · ' + t('period.multiRate') : ''}`);
    status(n);
    if (activeTrunk()?.some((edge) => edge.from === n.id || edge.to === n.id)) lines.push(minor(t('trunk.switch')));
    else if (moveReady('node', n)) lines.push(minor(t('canvas.dragActive')));
    else if (state.selected === n.id && canEdit()) lines.push(minor(t('canvas.dragInactive')));
  } else if (hit.kind === 'edge' && hit.edges.length > 1) {
    lines.push(`<b>${t('trunk.title', { n: hit.edges.length })}</b>`, minor(t('trunk.hitHint')));
  } else if (hit.kind === 'edge' || hit.kind === 'segment' || hit.kind === 'end') {
    const edge = hit.edges?.[0] || state.selectedEdge;
    lines.push(`<b>${esc(edgeCaption(edge, id => id.split('::').pop()))}</b>`);
    status(edge);
    if (state.view?.comparison) lines.push(minor(t('canvas.edgeComparison')));
    else if (moveReady('edge', edge)) lines.push(minor(t('canvas.edgeActive')));
    else if (edge === state.selectedEdge && canEdit()) lines.push(minor(t('canvas.edgeInactive')));
  } else if (hit.kind === 'title') {
    const { kind, box } = hit.title;
    lines.push(`<b>${esc(box.label || box.id)}</b>`);
    if (moveReady(kind, box)) lines.push(minor(t('canvas.groupDragActive')));
    else if (pickedBox(state)?.kind === kind && state.ctxBox.id === box.id && canEdit()) lines.push(minor(t('canvas.groupDragInactive')));
  } else if (hit.kind === 'handle') {
    lines.push(`<b>${esc(hit.handle.box.label || hit.handle.box.id)}</b>`, minor(t('box.resizeHint')));
  } else if (hit.kind === 'hint') {
    const { names } = hit.hint;
    lines.push(`<b>${names.slice(0, 8).map(esc).join('<br>')}${names.length > 8 ? '<br>…' : ''}</b>`, minor(t('canvas.offscreenHint')));
  }
  return lines.join('<br>');
}

const TOOLTIP_DELAY = 260; // 快速划过时不弹提示
let tooltipTimer = 0;

function showTooltip(e, html, delay = TOOLTIP_DELAY) {
  const tip = els.tooltip, { clientX, clientY } = e;
  clearTimeout(tooltipTimer);
  const place = () => {
    if (tip.innerHTML !== html) tip.innerHTML = html;
    const rect = els.cv.getBoundingClientRect();
    const x = clientX - rect.left, y = clientY - rect.top, w = tip.offsetWidth, h = tip.offsetHeight;
    // 靠近右边、下边时翻到指针另一侧，不被画布裁掉。
    tip.style.left = `${x + 14 + w > rect.width - 6 ? Math.max(6, x - w - 10) : x + 14}px`;
    tip.style.top = `${y + 16 + h > rect.height - 6 ? Math.max(6, y - h - 10) : y + 16}px`;
    tip.style.opacity = '1';
  };
  if (!delay || tip.style.opacity === '1') place();
  else tooltipTimer = setTimeout(place, delay);
}

function hideTooltip() {
  clearTimeout(tooltipTimer);
  if (els.tooltip.style.opacity !== '0') els.tooltip.style.opacity = '0';
}

/** 指针离开画布后不留悬停高亮和提示。 */
els.cv.addEventListener('pointerleave', () => {
  pointer = null;
  hideTooltip();
  if (state.linkFrom || (state.hover == null && !state.hoverEdges)) return;
  state.hover = null;
  state.hoverEdges = null;
  if (state.view) draw({ cameraOnly: true });
});

/** 点屏外小签：把对面的函数移到画面里，不改变点选。 */
function revealHint({ ids }) {
  const list = state.view.nodes.filter((n) => ids.includes(n.id));
  if (!list.length) return;
  const x = Math.min(...list.map((n) => n.x)), y = Math.min(...list.map((n) => n.y));
  focusBox({ x, y, w: Math.max(...list.map((n) => n.x + n.w)) - x, h: Math.max(...list.map((n) => n.y + n.h)) - y }, 60, { keepZoom: false });
}

function flushPointerMove() {
  cancelAnimationFrame(moveFrame);
  moveFrame = 0;
  const move = pendingMove;
  pendingMove = null;
  if (move && move.view === state.view) handlePointerMove(move.event);
}

/** 正在进行某种手势，指针移动属于手势而不是悬停。 */
const busy = () => state.panning || state.marquee || state.dragBox || state.resizeBox || state.dragNode || state.dragSeg || state.dragEnd || state.dragLabel || state.linkFrom;

els.cv.addEventListener('pointermove', (e) => {
  pointer = { clientX: e.clientX, clientY: e.clientY };
  if (!busy()) {
    handlePointerMove(e);
    return;
  }
  pendingMove = { event: e, view: state.view };
  if (!moveFrame) moveFrame = requestAnimationFrame(flushPointerMove);
});

function selectNodes(nodes) {
  if (state.pairFlow) clearPairFlow({ paint: false });
  applySelection(state, { nodes });
  draw();
  renderDetail(null);
  renderVars();
  renderLabelPanel();
}

/** 清空全部点选（点画布空白、Esc）。 */
function clearSelection() {
  if (state.pairFlow) clearPairFlow({ paint: false });
  selectNode(null);
}

els.cv.addEventListener('pointerup', (e) => {
  // 同一帧内松手也要应用最后的指针位置，再执行保存和收尾布线。
  if (pendingMove?.event.pointerId === e.pointerId) flushPointerMove();
  // 先把本次手势的拖拽态取成快照，再统一清理：后面的分支只依赖快照，
  // 这样「清理」和「收尾」只有一处，pointercancel 也能复用同一套复位逻辑
  const dragEnd = state.dragEnd;
  const dragSeg = state.dragSeg;
  const dragNode = state.dragNode;
  const dragBox = state.dragBox;
  const resize = state.resizeBox;
  const dragLabel = state.dragLabel;
  const dragStart = state.dragStart;
  const originalNodeRoutes = dragCache;
  const moved = state.dragMoved;
  const linkFrom = state.linkFrom;
  const linkMode = state.linkMode;
  const marquee = state.marquee;
  const panning = state.panning;
  const panMoved = state.panMoved;
  if (linkFrom && linkMode === 'click') return;
  resetDragState();

  if (resize) {
    if (resize.changed) pushHistory();
    else if (moved) cancelBoxResize(resize);
    draw();
    return;
  }

  if (marquee) {
    if (marquee.view !== state.view || state.at) return;
    const { x, y } = worldPos(e);
    const left = Math.min(marquee.x0, x), right = Math.max(marquee.x0, x);
    const top = Math.min(marquee.y0, y), bottom = Math.max(marquee.y0, y);
    const nodes = state.view.nodes.filter((n) => n.x <= right && n.x + n.w >= left &&
      n.y <= bottom && n.y + n.h >= top);
    selectNodes(new Set(nodes.map((n) => n.id)));
    return;
  }

  if (dragBox) {
    if (dragBox.view === state.view && (dragBox.dx || dragBox.dy)) {
      // 松手时依据起始折线和最终位置布线，预览经过多少帧都得到同一结果。
      for (const { edge, points } of dragBox.paths) {
        if (dragBox.ids.has(edge.from) !== dragBox.ids.has(edge.to)) edge.points = points;
      }
      settleMove(dragBox.ids, dragBox.view, dragBox.box.id);
    } else if (moved) cancelHierarchyMove(dragBox);
    draw();
    return;
  }

  if (dragLabel) {
    // 位置已经在拖动过程中写进 label.dx/dy，松手才落库，避免每帧一次请求
    if (dragLabel.moved && edgeLabels(dragLabel.edge).some((l) => l.id === dragLabel.label.id)) {
      saveLabels(dragLabel.edge).then(() => pushHistory());
    }
    draw();
    return;
  }

  if (dragEnd) {
    const { edge, which, hover, pos } = dragEnd;
    if (hover && !state.at && !state.view?.comparison &&
        state.view?.edges.includes(edge) && state.view.nodes.includes(hover)) {
      const oldFrom = edge.from;
      const oldTo = edge.to;
      const from = which === 'from' ? hover.id : oldFrom;
      const to = which === 'to' ? hover.id : oldTo;
      const changedPair = oldFrom !== from || oldTo !== to;
      if (edge.manual && changedPair && state.view.edges.some((other) =>
        other.from === from && other.to === to && (other.manual || other.line === 0))) {
        draw();
        return;
      }
      if (which === 'from') {
        edge.from = from;
        edge.fromSide = nearestSide(hover, pos);
      } else {
        edge.to = to;
        edge.toSide = nearestSide(hover, pos);
      }
      edge.custom = false; // 重连后恢复自动布线
      rerouteScope([edge]);
      saveLayout(edge.manual && changedPair ? {
        removeManual: [{ from: oldFrom, to: oldTo }],
        addManual: [{ from: edge.from, to: edge.to }],
      } : {});
      pushHistory();
      renderLabelPanel();
    }
    draw();
    return;
  }

  if (dragSeg) {
    const { edge, original, custom, view } = dragSeg;
    const points = moved && view === state.view ? collapse(edge.points) : original;
    const changed = points.length !== original.length ||
      points.some(([x, y], i) => x !== original[i][0] || y !== original[i][1]);
    edge.points = changed ? points : original;
    edge.custom = changed ? true : custom;
    if (changed) pushHistory();
    draw();
    return;
  }

  if (dragNode) {
    const { node, view, chain } = dragNode;
    if (moved && originalNodeRoutes) {
      originalNodeRoutes.related.forEach((edge, i) => { edge.points = originalNodeRoutes.paths[i]; });
    }
    if (view === state.view && moved && (node.x !== dragStart.nx || node.y !== dragStart.ny)) {
      settleMove(new Set([node.id]), view, chain.length ? node.group : null); // 只处理相连或被新位置挡住的线
    } else if (moved) cancelNodeMove(dragNode);
    draw();
    return;
  }

  if (linkFrom) {
    if (state.at || !state.view?.nodes.includes(linkFrom)) return;
    if (Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) < 5) {
      const nodes = new Set(state.multiSelection?.kind === 'nodes' ? state.multiSelection.nodes : []);
      if (state.selected && state.selected !== linkFrom.id) nodes.add(state.selected);
      if (nodes.has(linkFrom.id)) nodes.delete(linkFrom.id);
      else nodes.add(linkFrom.id);
      selectNodes(nodes);
      return;
    }
    const target = hitTest(e);
    if (target && target.id !== linkFrom.id) addManualEdge(linkFrom.id, target.id);
    draw();
    return;
  }

  if (panning) {
    if (panMoved) {
      hooks.refreshHover();
      finishPan();
      return;
    }
    const box = hitBox(e);
    // 工程根框铺底，其内部留白仍可用于清空选择。
    if (box && !box.box.root && state.groupMode !== 'period') selectBox(box);
    else clearSelection();
    return;
  }
});

// 系统手势 / 切窗口 / 指针捕获被抢走：浏览器发 pointercancel 或 lostpointercapture 而不会发 pointerup。
// 不处理的话 state.dragNode 等会永久留着，回页面后鼠标一动节点就跟着跑。
els.cv.addEventListener('pointercancel', cancelDrag);
els.cv.addEventListener('lostpointercapture', cancelDrag);

// 按原始样式分组，不把选中时临时覆盖的蓝色算作组件颜色。
const nodeSelectionType = (n) => JSON.stringify([
  n.kind === 'var' ? 'var' : 'function', !!n.external,
  (n.color || (n.external ? THEME.node.external : THEME.fill[n.change] || THEME.fill.existing)).toLowerCase(),
  n.kind === 'var' ? THEME.node.varDash : THEME.node.fnDash,
]);
const edgeSelectionType = (e) => JSON.stringify([
  e.kind, isDataEdge(e) ? 'dashed' : 'solid',
  e.change === 'added' ? THEME.edge.added : isDataEdge(e) ? THEME.edge.var : THEME.edge.call,
  e.change === 'deleted',
]);
const labelSelectionType = (l) => JSON.stringify([
  l.preset, (l.border || '').toLowerCase(), (l.color || '#2C2C2A').toLowerCase(),
]);

/** Esc 每按一次退一层，次序见 selection-state.js。返回是否处理了这次按键。 */
function escape() {
  const layer = escapeLayer(state);
  if (!layer) return false;
  hideTooltip();
  if (layer === 'gesture') cancelDrag();
  else if (layer === 'move') { state.moveTarget = null; draw({ geometryUnchanged: true }); }
  else if (layer === 'guide') clearAiOverlay();
  else if (layer === 'pair') clearPairFlow();
  else clearSelection();
  return true;
}

/** 本次 Esc 是否可以用来清空点选：弹窗、右键菜单和顶栏菜单要先收自己，同一次按键不再动画布。 */
let escapeFree = false;
document.addEventListener('keydown', (e) => {
  if (e.target?.closest?.('#aiDrawer')) return;
  if (e.key === 'Escape') {
    const layer = escapeLayer(state);
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
    escapeFree = !e.defaultPrevented && !document.querySelector('.modal.show, .tool-menu[open]') && (!typing || layer === 'gesture');
    // 清空点选留到冒泡阶段：焦点所在的面板（数据流、流程图等）可以先用 Esc 返回上一级。
    if (!escapeFree || !layer || layer === 'selection') return;
    escape();
    e.preventDefault();
    e.stopImmediatePropagation();
    return;
  }
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    window.getSelection()?.removeAllRanges();
    if (!state.view || document.querySelector('.modal.show') || state.dragBox || state.dragNode || state.dragLabel || state.dragSeg || state.dragEnd) return;
    if (state.pairFlow) clearPairFlow();
    const anchor = state.selectedLabel || state.selectedEdge || state.selected;
    if (!anchor) return;
    const node = state.view.nodes.find((n) => n.id === state.selected);
    const kind = state.selectedLabel ? 'label' : state.selectedEdge ? 'edge' : node ? (node.kind === 'var' ? 'var' : 'function') : null;
    if (kind) {
      state.moveTarget = null;
      const selection = { kind, anchor, view: state.view };
      if (kind === 'function' || kind === 'var') {
        const type = nodeSelectionType(node);
        selection.nodes = new Set(state.view.nodes.filter((n) => nodeSelectionType(n) === type).map((n) => n.id));
      } else if (kind === 'edge') {
        const type = edgeSelectionType(state.selectedEdge);
        selection.edges = new Set(state.view.edges.filter((ed) => edgeSelectionType(ed) === type).map(edgeKey));
      } else {
        const id = state.selectedLabel.slice(state.selectedLabel.lastIndexOf('#') + 1);
        const label = edgeLabels(state.selectedEdge).find((l) => l.id === id);
        if (!label) return;
        const type = labelSelectionType(label);
        selection.labels = new Set();
        selection.edges = new Set();
        for (const ed of state.view.edges) for (const l of edgeLabels(ed)) {
          if (labelSelectionType(l) !== type) continue;
          selection.labels.add(`${edgeKey(ed)}#${l.id}`);
          selection.edges.add(edgeKey(ed));
        }
      }
      state.multiSelection = selection;
      draw();
    }
    return;
  }
  if (state.multiSelection && state.multiSelection.kind !== 'nodes' && (e.key === 'Delete' || e.key === 'Backspace') &&
      !document.querySelector('.modal.show')) {
    // 全选只用于查看；避免旧的单选删除逻辑误删其中一个组件。
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}, true);

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !escapeFree || e.defaultPrevented || !escape()) return;
  e.preventDefault();
});

els.cv.addEventListener('dblclick', (e) => {
  if (e.ctrlKey || e.metaKey || e.shiftKey || state.at) { e.preventDefault(); return; }
  const n = hitTest(e);
  if (n) {
    if (activeTrunk()?.some((edge) => edge.from === n.id || edge.to === n.id)) return;
    if (state.pairFlow) clearPairFlow({ paint: false });
    selectNode(n.id);
    state.moveTarget = { kind: 'node', item: n, view: state.view };
    els.cv.style.cursor = 'move';
    draw();
    return;
  }
  const title = hitTitle(e);
  if (title) {
    selectBox(title, { unlock: !state.view?.comparison });
    if (state.moveTarget) els.cv.style.cursor = 'grab';
    return;
  }
  hideMenu();
  if (preTrunkCycle && preTrunkCycle.view === state.view &&
      performance.now() - preTrunkCycle.at <= 700 &&
      Math.hypot(e.clientX - preTrunkCycle.clientX, e.clientY - preTrunkCycle.clientY) <= 12 &&
      state.view?.edges?.includes(preTrunkCycle.edge)) {
    const saved = preTrunkCycle;
    preTrunkCycle = null;
    selectEdge(saved.edge, { trunkHits: saved.trunkHits, directPair: saved.directPair });
    if (!state.view?.comparison) state.moveTarget = { kind: 'edge', item: saved.edge, view: state.view };
    draw();
    return;
  }
  preTrunkCycle = null;
  if (pickEdgeAt(e, (edge, selection) => {
    selectEdge(edge, selection);
    if (!state.view?.comparison) state.moveTarget = { kind: 'edge', item: edge, view: state.view };
    draw();
  }, true)) return;
  const box = !state.view?.comparison ? hitBox(e) : null;
  if (box) selectBox(box, { unlock: true });
});

els.cv.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    if (state.dragBox) return;
    hideTooltip(); // 画面在指针下移动，提示指着的已经不是原来的对象
    const rect = els.cv.parentElement.getBoundingClientRect();
    if (!e.ctrlKey) {
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? (e.shiftKey ? rect.width : rect.height) : 1;
      if (e.shiftKey) panCam(-(e.deltaY || e.deltaX) * unit, 0);
      else panCam(-e.deltaX * unit, -e.deltaY * unit);
      return;
    }
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
    zoomCam(e.clientX - rect.left, e.clientY - rect.top, e.deltaY * unit);
  },
  { passive: false }
);
export { worldPos, hitTest, hitTitle, hitEdge, hitSegment, hitEnd, moveSeg };
