import { captureGeometry, restoreGeometry } from './lib/manual-geometry.js';
import { usesGroups } from './lib/layout-mode.js';
/**
 * 入口：视图加载、删除、工具栏与快捷键、启动
 * 具体职责已拆到 lib/ 下的模块
 */
import { applyI18n, t } from './i18n.js';
import { finishOpening, showOpening, untilOpened } from './lib/startup.js';
import { els, state, cam, edgeKey, currentViewScope, hasContent, scopeFingerprint, isBookmarkDirty } from './lib/state.js';
import { api } from './lib/api.js';
import { hooks } from './lib/hooks.js';
import { shortNames } from './lib/scope-diff.js';
import { fit, holdCommon, stopCamAnim, constrainCam, onScreen, showBoxes } from './lib/camera.js';
import { draw, resize, pulseAdded } from './lib/render.js';
import { history, saveHistory, restoreHistory, undo, redo, collectManual } from './lib/history.js';
import { loadStats, loadTree, loadVars, resetVars, renderVars, renderDetail, renderTree, runSearch, syncTreeSelection } from './lib/panels.js';
import { loadVariants, variantCaption } from './lib/variants.js';
import { chooseDefinition } from './lib/definitions.js';
import { renderLabelPanel, deleteSelectedLabel } from './lib/label-panel.js';
import { buildSVG } from './lib/svg.js';
import { buildPNG, saveExport } from './lib/export.js';
import { buildStandaloneHtml } from './lib/html.js';
import { positionPopover } from './lib/ui-select.js';
// 样式设置面板：恢复已存主题并接好「样式」按钮，纯副作用导入
import './lib/appearance.js';
// 交互模块在加载时注册画布事件，没有导出给入口使用，纯副作用导入
import './lib/interact.js';
import { clearDataflow } from './lib/df.js';
import './lib/expand.js';
// 工程切换与时间轴面板同样自带事件注册
import './lib/projects.js';
import { hideBar, reloadTimeline } from './lib/timeline.js';
import { bookmarkBinding, bookmarkBindingAt, canvasStatus, missingText, catchUp, installBinding, recheckBinding, rememberBinding, reviseBookmark } from './lib/bookmarks.js';
import { claimDraft, dropDraft, installCanvas, leaveCanvas, leavingCanvas, loadBookmarks, orphanCanvas } from './lib/drafts.js';
import './lib/ai-settings.js';
// AI 改动实时同步：SSE 监听 + 页面视图状态上报（cg_page 的数据源）
import { acceptRestoredRevision, restorePage, savePage, toast, rememberAdded } from './lib/live.js';
import { syncComparison } from './lib/compare.js';
import { clearPairFlow } from './lib/pair-flow.js';
import { syncFlowchart, wireFlowchart } from './lib/flowchart.js';
import { openModal, closeModal, confirmDialog } from './lib/modal.js';
import { applySelection, dropObjectSelection, restoreSelection } from './lib/selection-state.js';
import { createUndoList, withPresentNotes } from './lib/undo-list.js';
import { hideNotice, showNotice } from './lib/add-notice.js';
import { syncCanvasBar } from './lib/canvas-bar.js';
import './lib/ask-bar.js';
import './lib/legend.js';
import { closeSource } from './lib/source-pane.js';
import { ASK_ICONS } from './lib/ask-icons.js';

wireFlowchart();

/**
 * 加载视图
 * @param {string|string[]|null} rootId 单个函数 id、多个函数 id（文件树多选）、或 null（默认入口）
 */
let viewSeq = 0;
let viewRequest;
let reloadEpoch = 0;
const pendingVarChoices = new Map();
const varRestores = new Map();

const varRestoreKey = (projectId, id) => `${projectId}:${id}`;

function restoreVariables(ids, projectId) {
  const keys = ids.map((id) => varRestoreKey(projectId, id));
  const missing = ids.filter((id, i) => !varRestores.has(keys[i]));
  if (missing.length) {
    const request = postDelete({ nodes: missing, restore: true, projectId }).finally(() => {
      for (const id of missing) varRestores.delete(varRestoreKey(projectId, id));
    });
    for (const id of missing) varRestores.set(varRestoreKey(projectId, id), request);
  }
  return Promise.all(new Set(keys.map((key) => varRestores.get(key))));
}

/** 撤销和重做的时间线。改动画布的每一步都记在这里，拖动等画面内的改动随所在的画布走。 */
const undoList = createUndoList(() => {
  syncCanvasControls();
  // 撤销换图时，重做记录在首帧绘制后才入栈，不能依赖下次重绘刷新标题。
  syncCanvasBar();
});

function currentViewSnapshot() {
  return {
    positions: currentViewScope().positions,
    ...(state.memberIds && { memberIds: [...state.memberIds] }),
    roots: [...state.roots], expansions: structuredClone(state.expansions),
    up: state.up, down: state.down, group: state.group, groupMode: state.groupMode,
    vars: [...state.vars], hiddenVars: [...state.hiddenVars], omitted: [...state.omitted],
    empty: !state.roots.length && !state.expansions.length,
  };
}

/**
 * 动手之前的画布：范围、画面、视角、点选、画面内的改动和书签绑定，撤销时一起回来。
 * step 是接下来这一步的名字；show、hide 是撤销它时要在服务端恢复或重新隐藏的函数和连线。
 */
function navEntry(step, { show, hide } = {}) {
  return { ...currentViewSnapshot(), manualGeometry: captureGeometry(state.view), cam: { ...cam }, binding: state.activeBookmark, canvas: state.canvas, step, show, hide,
    view: state.view?.comparison ? undefined : state.view, drags: saveHistory(),
    ask: state.ask, picked: { selected: state.selected, selectedEdge: state.selectedEdge ? edgeKey(state.selectedEdge) : null, ctxBox: state.ctxBox } };
}

function recordViewEvent(op = 'view.snapshot') {
  if (!state.view?.projectId || state.at || state.view.comparison) return;
  const ctx = state.activeBookmark
    ? { bookmarkId: state.activeBookmark.id, bookmarkName: state.activeBookmark.name }
    : undefined;
  api.recordViewEvent({ op, at: state.at, projectId: state.view.projectId, view: currentViewSnapshot(), ...(ctx ? { ctx } : {}) })
    .then((result) => {
      if (!result?.ok) throw new Error(result?.error || t('app.viewFailed'));
      return reloadTimeline();
    })
    .catch((error) => console.warn(t('app.viewEventFailed'), error));
}

let ambiguousNames = [], movedFrom = {};
/**
 * opts.binding：这份画布属于哪个书签，null 表示未命名。画布和绑定在同一步安装；
 * 不传表示仍是原来那份画布上的改动，绑定不变。
 * 换成另一份画布时，原画布没保存的改动存成草稿；opts.discard 表示用户不要它们了，
 * opts.leaving 给出要离开的画布（回看期间它不在屏幕上）。opts.draft 是要摆回画布的草稿，
 * opts.canvas 是早先就有的画布（撤销带回的，或服务端存着的），都不给就是另起一份。opts.savedCam 是它存着的视角。
 * opts.step 是这一步的名字，写在撤销按钮上；opts.undo 是撤销它时服务端要跟着恢复或隐藏的（show、hide）。opts.back 是撤销、重做要回到的那条记录：画面、视角、点选和
 * 画面内的改动按它原样放回。
 */
async function loadView(rootId, opts = {}) {
  const { nav = true, incremental = false, fitOnLoad = !incremental } = opts;
  const startedSelected = state.selected;
  // 撤销时重新分析过代码、旧图不能直接用的，也按当时的位置摆放。
  const before = opts.back?.view, restored = before?.projectId === state.view?.projectId && before?.comparison?.id === state.view?.comparison?.id ? before : null;
  const previous = !state.at && (restored || (incremental && state.view)) || null;
  if (state.pairFlow) clearPairFlow();
  stopCamAnim();
  // 请求成功后才记录跳转；聚焦查找失败时保留原画布和范围。
  const prior = opts.prior ?? (nav && state.view && !state.at ? navEntry(opts.step ?? { key: 'step.open' }, opts.undo) : null);
  const seq = ++viewSeq;
  viewRequest?.abort();
  const request = new AbortController();
  viewRequest = request;
  clearDataflow(); // 换视图时关闭旧的查询结果
  const roots = (Array.isArray(rootId) ? rootId : rootId ? [rootId] : []).filter(Boolean);
  const expansions = opts.expansions ?? (incremental || !nav ? state.expansions : []);
  const up = opts.exact ? 0 : opts.up ?? state.up;
  const down = opts.exact ? 0 : opts.down ?? state.down;
  // 从旧书签另起一张图时也使用文件分组。
  const defaultMode = opts.binding === null && !opts.restore ? 'file' : state.groupMode;
  const groupMode = opts.groupMode ?? (opts.group == null ? defaultMode : opts.group ? 'file' : 'flat');
  const group = usesGroups(groupMode);
  const vars = new Set(opts.vars ?? state.vars);
  const hiddenVars = new Set(opts.hiddenVars ?? state.hiddenVars);
  const omitted = opts.omitted ?? (opts.binding !== undefined ? [] : state.omitted);
  // 增量操作沿用本图成员。切换画布或从单个入口另起时，不能借用上张图的限制。
  const sameRoots = roots.length === state.roots.length && roots.every((root, i) => root === state.roots[i]);
  const memberIds = Object.hasOwn(opts, 'memberIds') ? opts.memberIds
    : opts.binding === undefined && !opts.exact && (incremental || !nav || sameRoots) ? state.memberIds : undefined;
  const choices = opts.vars === undefined && opts.hiddenVars === undefined ? [...pendingVarChoices] : [];
  const addVars = opts.addVars || [];
  const restoreIds = new Set();
  for (const [id, on] of [...addVars.map((id) => [id, true]), ...choices]) {
    if (on) { vars.add(id); hiddenVars.delete(id); restoreIds.add(id); }
    else { vars.delete(id); hiddenVars.add(id); restoreIds.delete(id); }
  }
  const empty = opts.empty ?? (!roots.length && !expansions.length && !!state.view?.empty && !state.view.comparison);
  let data;
  try {
    if (restoreIds.size && !state.at && state.view && !state.view.comparison) {
      await restoreVariables([...restoreIds], state.view.projectId);
      if (seq !== viewSeq) return;
    }
    const edits = hooks.flushLabelEdits?.();
    if (edits) {
      await edits;
      if (seq !== viewSeq) return;
    }
    // 撤销直接放回当时的画面，不重新排版。重新分析过代码的就不能用旧图了。
    const kept = !state.at && opts.back?.view && opts.back.view.sessionRevision === state.view?.sessionRevision ? opts.back.view : null;
    data = kept ? withPresentNotes(kept, state.view, edgeKey)
      : await api.view({ roots, expansions, up, down, groupMode, vars: [...vars], hiddenVars: [...hiddenVars],
      aiLayout: opts.aiLayout, omitted, memberIds, positions: opts.positions ?? opts.manualGeometry?.nodes.map(([id,x,y]) => [id,x,y]) ?? (previous && !opts.aiReset && previous.groupMode === groupMode && !previous.comparison &&
        (previous.keepPositions || opts.step?.key === 'step.assistant' || groupMode === 'levels')
        ? previous.nodes.map(n => [n.id, n.x, n.y]) : undefined),
        canvas: opts.restore ? 'restore' : 'show', at: state.at, previous, empty, useSnapshot: opts.useSnapshot ?? state.at > 0, signal: request.signal });
  } catch (error) {
    if (seq !== viewSeq) return;
    pendingVarChoices.clear();
    renderVars();
    throw error;
  } finally {
    if (viewRequest === request) viewRequest = null;
  }
  if (seq !== viewSeq) return; // 多选连点时丢弃过期响应
  pendingVarChoices.clear();
  if (data?.error || !Array.isArray(data?.nodes) || !Array.isArray(data?.edges)) {
    renderVars();
    if (opts.restore) return { error: data?.error || t('app.noView') };
    // 打开书签、草稿等换画布的操作没做成，要说明原因，不能像没点过一样
    if (choices.length || addVars.length || opts.binding !== undefined) throw new Error(data?.error || t('app.viewFailed'));
    console.warn(data?.error || t('app.viewFailed'));
    return;
  }
  if (prior) undoList.push(prior);
  // 比较和回看只是临时借用画布，原来的绑定留着等画布回来。
  const rebind = opts.binding !== undefined && !data.comparison && !state.at;
  const left = rebind && !opts.restore ? opts.leaving ?? leavingCanvas() : null;
  const snapshot = data.reviewSnapshot;
  state.up = snapshot?.up ?? up; state.down = snapshot?.down ?? down;
  state.group = snapshot?.group ?? group;
  state.groupMode = snapshot?.groupMode ?? (snapshot ? (state.group ? 'file' : 'flat') : groupMode);
  const visibleVars = new Set(data.nodes.filter((node) => node.kind === 'var').map((node) => node.id));
  // 当前代码里没有的不是用户移走的：留在范围里，书签不会因此变成「未保存」，更新时也不会抹掉它们
  state.missing = state.at ? [] : data.missing || [];
  const gone = new Set(state.missing);
  state.vars = new Set([...(snapshot?.vars ?? vars)].filter((id) => visibleVars.has(id) || gone.has(id)));
  state.hiddenVars = new Set(snapshot?.hiddenVars ?? hiddenVars);
  state.omitted = snapshot ? snapshot.omitted || [] : omitted;
  state.memberIds = snapshot ? snapshot.memberIds : memberIds;
  // 请求期间旧画布仍可交互；安装新视图时清除可能重新创建的旧双点查询。
  if (state.pairFlow) clearPairFlow({ paint: false });
  const priorView = state.view;
  const anchors = incremental && !opts.aiReset && priorView?.groupMode === groupMode && priorView?.projectId === data.projectId;
  // 仅手拖、已保存的坐标或明确的 AI 排版需要持久锚点。普通加图交给增量布局。
  data.keepPositions = !!(data.layoutSlots?.aiArranged || snapshot?.positions?.length || opts.positions?.length || (anchors && (priorView.keepPositions || groupMode === 'levels' || opts.step?.key === 'step.assistant')));
  // 仅打开书签时保留原始坐标集，工程改版导致的节点增减不算用户修改。
  const saved = snapshot?.positions ?? opts.positions;
  if (saved?.length) data.savedPositions = saved;
  if (gone.size) {
    const prior = saved || (anchors && (priorView.savedPositions || priorView.missingPositions)) || [];
    data.missingPositions = prior.filter(([id]) => gone.has(id));
  }
  const selected = incremental && priorView?.projectId === data.projectId &&
    priorView?.comparison?.id === data.comparison?.id ? state.selected : null;
  stopCamAnim();
  if (!state.at && opts.back?.view !== data) restoreGeometry(data, opts.manualGeometry ?? opts.back?.manualGeometry ?? (anchors && captureGeometry(priorView)));
  state.flash = null;
  state.view = data;
  syncFlowchart();
  state.expansions = [...data.expansions || [], ...expansions.filter(({ root }) => gone.has(root))];
  syncComparison(data.comparison);
  state.roots = data.roots ?? (data.root ? [data.root] : roots);
  state.root = data.root || state.roots[0] || null;
  const boundBefore = state.activeBookmark;
  if (rebind) {
    state.activeBookmark = opts.binding;
    installCanvas(opts.canvas, { created: opts.created ?? (opts.binding === null && !opts.canvas && !opts.draft), browsed: opts.browsed });
    if (left) leaveCanvas(left, { discard: opts.discard });
    // 画布上已经是这份内容，草稿里的那份就是多余的
    if (opts.draft) {
      const { bookmarkId: id, baseRevision: revision } = opts.draft;
      if (id && !opts.binding) orphanCanvas({ ...opts.draft, id, revision }, true);
      claimDraft(opts.draft);
    } else if (opts.canvas) dropDraft(leavingCanvas());
  }
  const keptNode = selected && data.nodes.find((node) => node.id === selected);
  if (keptNode) applySelection(state, { node: selected, group: keptNode.group });
  else dropObjectSelection(state);
  state.marquee = null;
  state.hover = state.hoverEdges = null;
  if (!incremental && (empty || data.empty)) state.ctxBox = null;
  const rootNode = data.nodes.find((n) => n.id === state.root);
  els.rootName.textContent = rootNode
    ? `· ${[rootNode.name, variantCaption(rootNode)].filter(Boolean).join(' · ')}${state.roots.length > 1 ? ` +${state.roots.length - 1}` : ''}`
    : '';
  if (data.truncated && !data.comparison) els.rootName.textContent += ` · ${t('compare.truncated')}`;
  els.rootName.title = els.rootName.textContent;
  // 还没指明的入口留在展开范围里，每次都由服务端重新给出，存档和重新打开以后仍在。
  ambiguousNames = data.ambiguousNames || [];
  movedFrom = data.movedFrom || {};
  syncAmbiguousName();
  syncTreeSelection(state.roots);
  renderVars();
  const keepCam = !fitOnLoad && Boolean(priorView?.nodes.length);
  const oldNodes = new Map((keepCam ? priorView.nodes : []).map((n) => [n.id, n]));
  const oldEdges = new Set((keepCam ? priorView.edges : []).map(edgeKey));
  const addedNodes = keepCam || opts.selectAdded ? data.nodes.filter((n) => !oldNodes.has(n.id)) : [];
  const addedEdges = keepCam ? data.edges.filter((e) => !oldEdges.has(edgeKey(e))) : [];
  if (opts.back) {
    // 视角在第一次重画之前就放回去，中间不闪别的画面
    Object.assign(cam, opts.back.cam);
    constrainCam();
    restoreSelection(state, opts.back.picked);
    state.ask = opts.back.ask;
    renderVars();
  } else if (!keepCam && !opts.keepViewport) {
    const at = opts.draft?.cam ?? opts.savedCam;
    if (at) {
      // 视角和画面一起换上，中间不闪一次「看全部」；打开工程期间已经显示着上次的画布时，共有的函数停在原处。
      Object.assign(cam, at);
      if (opts.restore && priorView) holdCommon(priorView.nodes, data.nodes);
      constrainCam();
    } else fit({ paint: false });
  } else if (keepCam && !opts.keepViewport) {
    // 加入以后画面不动：选中的函数停在原处，没有选中的就按大家的共同位移。新增的在画面外时，由提示行带过去。
    const anchor = data.nodes.find((n) => n.id === startedSelected && oldNodes.has(n.id));
    holdCommon(priorView.nodes, anchor ? [anchor] : data.nodes);
  }
  if (opts.selectAdded && !startedSelected && !selected && addedNodes.length === 1 && addedNodes[0].kind !== 'var') {
    applySelection(state, { node: addedNodes[0].id, group: addedNodes[0].group });
    renderVars();
  }
  hooks.refreshHover?.();
  rememberAdded(data, (opts.selectAdded || anchors) && !rebind ? addedNodes : []);
  pulseAdded(addedNodes, addedEdges);
  renderDetail(state.selected).catch((error) => console.warn(t('common.detailError'), error));
  renderLabelPanel();
  restoreHistory(opts.back?.view === data ? opts.back.drags : null);
  hooks.syncBookmarkBadge?.();
  if (!opts.back && !opts.restore) hideNotice(); // 上一步的说明不再成立
  if (rebind && !opts.restore) window.dispatchEvent(new CustomEvent('cg:bookmark-changed', { detail: { bookmark: opts.binding, prev: boundBefore } }));
  if (rebind && gone.size) toast(missingText(), { duration: 9000, canvasOnly: true });
  if (opts.recordOp) recordViewEvent(opts.recordOp);
  // 查找完成时立即保存范围，避免紧接着刷新还读到定时上报前的旧入口。
  await savePage(true).catch((error) => console.warn(t('app.scopeSaveFailed'), error));
  if (seq !== viewSeq) return;
  return data;
}

/** 画布被恢复的历史或别处的画布换掉了：说明原来没保存的改动存在哪里，点一下就能回去。确实存下了才说。 */
async function announceKept(left) {
  if (!left.unsaved) return;
  const { drafts } = await loadBookmarks().catch(() => ({ drafts: [] }));
  if (!drafts.some((d) => d.canvas === left.canvas)) return;
  toast(t('bookmark.keptAsDraft', { name: left.name || t('bookmark.unnamed') }), { duration: 10000, canvasOnly: true,
    actionLabel: t('bookmark.draftOpen'), onAction: () => hooks.reopenDraft(left.canvas).catch(reportCanvasError) });
}
hooks.announceKept = announceKept;

/** 旧画布里只存了名字、工程里却有几份定义的入口：不替用户取第一份，留一个按钮请他指明。 */
const ambiguousName = document.getElementById('ambiguousName'), ambiguousDismiss = document.getElementById('ambiguousDismiss');
function syncAmbiguousName() {
  const [name] = ambiguousNames;
  ambiguousName.hidden = !name;
  ambiguousDismiss.hidden = !name;
  if (!name) return;
  ambiguousName.textContent = t(movedFrom[name] ? 'definition.moved' : 'definition.pending', { name });
  ambiguousName.title = movedFrom[name] ? t('definition.movedHint', { file: movedFrom[name] }) : '';
}
const unresolvedRoot = (id, name) => (id === `ext::${name}` || (movedFrom[name] && id === `${movedFrom[name]}::${name}`));
/** 从画布范围里去掉一个还没指明的入口。 */
function settleName(name) {
  state.expansions = state.expansions.filter(({ root }) => !unresolvedRoot(root, name));
  state.roots = state.roots.filter((root) => !unresolvedRoot(root, name));
  ambiguousNames = ambiguousNames.filter(other => other !== name);
  syncAmbiguousName();
}
ambiguousDismiss?.addEventListener('click', () => {
  settleName(ambiguousNames[0]);
  void savePage(true).catch((error) => console.warn(t('app.scopeSaveFailed'), error));
});
ambiguousName?.addEventListener('click', () => {
  const [name] = ambiguousNames;
  void chooseDefinition(name, { pick: async (id) => {
    settleName(name);
    try { await (state.view?.nodes.length ? hooks.addFunction(id) : loadView(id, { recordOp: 'view.snapshot' })); }
    catch (error) { reportCanvasError(error); }
  } });
});
document.addEventListener('callgraph:langchange', syncAmbiguousName);

// 面板与交互模块通过钩子回调入口，避免循环依赖
hooks.loadView = loadView;
hooks.renderVars = renderVars;
hooks.loadVars = loadVars;
hooks.openFunctionAlone = (id) => {
  if (state.at || canvasAction) return;
  return loadView(id, { recordOp: 'view.snapshot', binding: null, browsed: true, step: { key: 'step.alone', params: { name: shortName(id) } } });
};
/** 标识里最后的名字，给步骤起名用。 */
const shortName = (id) => state.view?.nodes.find((node) => node.id === id)?.name || String(id).split('::').at(-1);
hooks.addFunction = async (root, { includeShown = false, restoreHidden = true, varIds = [], step, said } = {}) => {
  if (state.at || canvasAction) return;
  const shown = new Set(state.view?.nodes.map((n) => n.id));
  const ids = [...new Set(Array.isArray(root) ? root : [root])].filter((id) => includeShown || !shown.has(id));
  if (!ids.length && !varIds.length) return state.view;
  const projectId = state.view?.projectId, canvas = state.canvas;
  // 等待期间画布换成了别的一份：加到那上面会混进另一个书签
  const moved = () => state.view?.projectId !== projectId || state.canvas !== canvas || state.at || canvasAction;
  let hidden = [];
  if (restoreHidden && !state.at && !state.view?.comparison) {
    hidden = (await Promise.all(ids.filter((id) => !shown.has(id))
      .map(async (id) => (await api.node(id)).hidden ? id : null))).filter(Boolean);
    if (moved()) return;
    if (hidden.length) {
      const result = await api.del({ nodes: hidden, restore: true, projectId });
      if (!result?.ok) throw new Error(result?.error || t('app.readdFailed'));
    }
  }
  if (moved()) return;
  const n = ids.length + varIds.length;
  const name = step ?? (n > 1 ? { key: 'step.addMany', params: { n } } : { key: 'step.add', params: { name: shortName(ids[0] ?? varIds[0]) } });
  const expanded = new Set(state.expansions.map((scope) => scope.root));
  const expansions = [...state.expansions, ...ids.filter((id) => !expanded.has(id))
    .map((id) => ({ root: id, up: 0, down: 0 }))];
  const view = await loadView(state.roots, { incremental: true, selectAdded: true, expansions,
    omitted: state.omitted.filter(key => !ids.some(id => key === 'n:' + id)), addVars: varIds, recordOp: 'view.snapshot', step: name, undo: { hide: { nodes: hidden } } });
  if (view && view === state.view) announceAdded(shown, said);
  return view;
};
/** 只加了一个而且看得见，就不用再说一遍；加了几个或落在画面外才提示。 */
function announceAdded(before, said = null) {
  const added = state.view.nodes.filter((n) => !before.has(n.id)), outside = added.filter((n) => !onScreen(n)).length;
  if (!added.length || added.length === 1 && !outside) return hideNotice();
  const start = state.view.nodes.find((n) => n.id === state.selected);
  showNotice((said ? said(added) : added.length === 1 ? t('add.doneOne', { name: added[0].displayName || added[0].name }) : t('add.done', { n: added.length })) +
    (outside ? t('add.offscreen', { n: outside }) : ''), [
    ...(outside ? [{ label: t('add.locate'), primary: true, run: () => showBoxes([...(start ? [start] : []), ...added]) }] : []),
    { label: t('common.undo'), run: () => undoStep() },
  ]);
}
/** 用户确认不要那些找不到的函数了：从画布范围里去掉，和移出别的函数一样是一次可撤销的改动。 */
hooks.removeMissing = () => {
  if (state.at || canvasAction || !state.missing.length) return;
  const gone = new Set(state.missing), rest = (ids) => ids.filter((id) => !gone.has(id));
  const roots = rest(state.roots), expansions = state.expansions.filter(({ root }) => !gone.has(root)), vars = rest([...state.vars]);
  return loadView(roots, { incremental: true, expansions, vars, hiddenVars: [...state.hiddenVars], recordOp: 'view.snapshot',
    step: { key: 'step.remove', params: { n: gone.size } },
    empty: !roots.length && !expansions.length });
};
// 上一个还在排版时又加一个：排队逐个加入，不互相顶掉。
let lastAdd = Promise.resolve();
const addNow = hooks.addFunction;
hooks.addFunction = (...args) => {
  const adding = lastAdd.then(() => addNow(...args));
  lastAdd = adding.catch(() => {});
  return adding;
};
hooks.removeFunction = (id) => removeFunctions([id]);
hooks.removeFunctions = removeFunctions;
hooks.clearCanvas = clearCanvas;
hooks.canReview = () => !canvasAction;
hooks.canvasBusy = () => canvasAction || !!viewRequest;
hooks.restoreTimelineView = async (snapshot, revision, binding, leaving) => {
  acceptRestoredRevision(revision);
  undoList.load();
  const view = await loadView(snapshot.roots, { ...snapshot, nav: false, empty: !!snapshot.empty, binding, leaving });
  if (!view) throw new Error(t('app.viewFailed'));
  void loadStats().catch(error => console.warn(error));
  announceKept(leaving);
};
hooks.renderDetail = renderDetail;
hooks.syncComparison = syncComparison;
// live.js 收到 AI 改动推送后用它刷新画面（保留视角）；函数声明有提升，这里可以先引用
hooks.reloadKeepCam = reloadKeepCam;
hooks.variantChanged = async () => {
  if (state.view) await reloadKeepCam();
  if (els.search.value.trim()) await runSearch();
};
let comparisonPage = null;
hooks.applyComparison = async (roots) => {
  pendingVarChoices.clear();
  if (!comparisonPage) comparisonPage = {
    view: structuredClone(state.view), roots: [...state.roots], expansions: structuredClone(state.expansions), memberIds: state.memberIds,
    vars: [...state.vars], hiddenVars: [...state.hiddenVars], omitted: [...state.omitted], up: state.up, down: state.down,
    cam: { ...cam }, undo: undoList.save(),
  };
  state.at = 0;
  hideBar();
  undoList.load();
  // 范围随比较画布一起换上：提前清空的话，等待期间显示和上报的是缺了内容的原画布。
  await loadView(roots, { nav: false, incremental: true, exact: true, expansions: [],
    vars: roots.filter((id) => id.startsWith('var::')), hiddenVars: [] });
  if (!state.view?.comparison) throw new Error(t('app.compareViewFailed'));
  // 比较视图固定零层展开（原层数已存进 comparisonPage）：只把 exact 用在首次请求的话，
  // 之后每次 reloadKeepCam 都会按原层数展开全部保留+选中的根，把未选中的调用者/被调用者拉回图里
  state.up = 0; state.down = 0;
  resetVars();
  await Promise.all([loadStats(), loadTree(), loadVariants()]);
};
hooks.restoreComparison = async () => {
  pendingVarChoices.clear();
  if (!comparisonPage) return hooks.reloadAll();
  const saved = comparisonPage;
  comparisonPage = null;
  state.view = saved.view;
  syncFlowchart();
  state.roots = saved.roots;
  state.expansions = saved.expansions;
  state.vars = new Set(saved.vars);
  state.hiddenVars = new Set(saved.hiddenVars);
  state.omitted = saved.omitted || [];
  state.memberIds = saved.memberIds;
  state.up = saved.up; state.down = saved.down;
  Object.assign(cam, saved.cam);
  undoList.load(saved.undo);
  resetVars();
  await loadView(saved.roots, { nav: false, incremental: true, expansions: saved.expansions,
    empty: !!saved.view?.empty && !saved.roots.length && !saved.expansions.length });
  await Promise.all([loadStats(), loadTree(), loadVariants()]);
};

const bookmarkSplit = document.getElementById('bookmarkSplit');
const bookmarkBtn = document.getElementById('bookmarkBtn');
const bookmarkQuickSave = document.getElementById('bookmarkQuickSave');
const bookmarkDiscard = document.getElementById('bookmarkDiscard');

function syncBookmarkBadge() {
  const { kind, name, text, change } = canvasStatus();
  const readOnly = state.at > 0 || !!state.view?.comparison;
  const unsaved = kind === 'unsaved' || kind === 'changed';
  if (bookmarkSplit) {
    bookmarkSplit.classList.toggle('active', !!name);
    bookmarkSplit.classList.toggle('dirty', unsaved);
  }
  if (bookmarkBtn) {
    const part = (className, textContent) => Object.assign(document.createElement('span'), { className, textContent });
    bookmarkBtn.replaceChildren('🔖 ', ...(name ? [part('bm-name', name), part('bm-status', ' · ' + text)]
      : [part('bm-status', kind === 'empty' ? t('btn.bookmark') : text)]));
    bookmarkBtn.title = [name && `${name} · ${text}`, change || t('btn.bookmark')].filter(Boolean).join('\n');
  }
  // 没有改动时按钮变灰但不收起，免得一改动、一保存工具栏就多出或少掉一行，画布跟着上下跳
  if (bookmarkQuickSave) {
    const [label, hint] = {
      unnamed: [t('bookmark.saveAs'), t('bookmark.quickSave')],
      saved: [t('bookmark.updateNamed', { name }), t('bookmark.alreadySaved', { name })],
      unsaved: [t('bookmark.updateNamed', { name }), t('bookmark.updateHint', { name, change })],
      changed: [t('bookmark.resolve'), t('bookmark.conflict', { name })],
    }[kind] ?? ['', ''];
    bookmarkQuickSave.hidden = readOnly || !label || !hasContent();
    bookmarkQuickSave.disabled = kind === 'saved';
    bookmarkQuickSave.classList.toggle('dirty', unsaved);
    bookmarkQuickSave.textContent = label;
    bookmarkQuickSave.title = hint;
  }
  if (bookmarkDiscard) {
    bookmarkDiscard.hidden = readOnly || !['saved', 'unsaved'].includes(kind);
    bookmarkDiscard.disabled = kind !== 'unsaved';
    bookmarkDiscard.title = t('bookmark.discardHint', { name });
  }
  if (bookmarkQuickSave && ['saved', 'unsaved'].includes(kind)) {
    // 名字截断只剩半个看不出是更新，写全名又让工具栏多占一行也不值得：这两种情况只写动作
    const row = bookmarkSplit.closest('header');
    const label = (text, short) => { bookmarkQuickSave.textContent = text; bookmarkQuickSave.classList.toggle('short', short); };
    label(t('bookmark.updateNamed', { name }), false);
    const cut = bookmarkQuickSave.scrollWidth > bookmarkQuickSave.clientWidth, height = row.offsetHeight;
    label(t('bookmark.update'), true);
    if (!cut && row.offsetHeight >= height) label(t('bookmark.updateNamed', { name }), false);
  }
}
hooks.syncBookmarkBadge = syncBookmarkBadge;

// 保存只属于提交时的画布。即使重新打开同一 ID，也不能把旧响应应用到新的绑定。
async function requestBookmarkSave(request, details) {
  const seq = viewSeq, view = state.view, at = state.at, bookmark = state.activeBookmark;
  const scope = currentViewScope(), fingerprint = scopeFingerprint(scope);
  const isCurrent = (expected = bookmark) => seq === viewSeq && state.view === view && state.at === at &&
    state.activeBookmark === expected && scopeFingerprint(currentViewScope()) === fingerprint;
  try {
    const result = await request({ ...details, positions: [], ...scope, projectId: view?.projectId, canvas: state.canvas.id });
    return { result, fingerprint: scopeFingerprint({ ...scope, memberIds: result?.bookmark?.memberIds }), isCurrent };
  } catch (error) {
    if (isCurrent()) throw error;
  }
}
hooks.requestBookmarkSave = requestBookmarkSave;

let bookmarkUpdates, bookmarkEpoch = 0;
function updateActiveBookmark() {
  const bookmark = state.activeBookmark, binding = bookmarkBinding(bookmark), projectId = state.view?.projectId, { canvas } = state;
  const epoch = bookmarkEpoch, scope = structuredClone(currentViewScope()), fingerprint = scopeFingerprint(scope);
  const isCurrent = () => epoch === bookmarkEpoch && state.view?.projectId === projectId &&
    !state.at && !state.view?.comparison && bookmarkBinding(state.activeBookmark) === binding;
  if (!bookmarkUpdates || bookmarkUpdates.binding !== binding || bookmarkUpdates.epoch !== epoch || bookmarkUpdates.failed) {
    bookmarkUpdates = { binding, epoch, tail: Promise.resolve() };
  }
  const queue = bookmarkUpdates;
  // 每次按键保留当时的范围；同一绑定的下次写入使用上次成功确认的版本。
  const save = async () => {
    if (queue.failed || !isCurrent()) return;
    let result;
    try {
      result = await api.updateBookmark({ id: bookmark.id, expectedRevision: state.activeBookmark.revision, positions: [], ...scope, projectId, canvas: canvas.id });
    } catch (error) {
      queue.failed = true;
      if (isCurrent()) throw error;
      return;
    }
    if (!isCurrent()) return;
    if (!result?.ok || !result.bookmark) {
      queue.failed = true;
      if (result?.conflict) installBinding(reviseBookmark(state.activeBookmark, { name: result.bookmark.name, remote: result.bookmark }));
      else if (result?.status === 404) installBinding(null, { deleted: true });
    } else if (result.bookmark.revision >= state.activeBookmark.revision) {
      if (scopeFingerprint(currentViewScope()) === fingerprint) state.memberIds = result.bookmark.memberIds;
      const baseFingerprint = scopeFingerprint({ ...scope, memberIds: result.bookmark.memberIds });
      state.activeBookmark = reviseBookmark(state.activeBookmark, { revision: result.bookmark.revision, baseFingerprint });
      rememberBinding(state.activeBookmark);
      syncBookmarkBadge();
      await savePage(true).catch(() => {});
      if (isCurrent()) void reloadTimeline();
    }
    return { result, isCurrent };
  };
  const response = queue.tail.then(save);
  queue.tail = response.catch(() => {});
  return response;
}
hooks.updateActiveBookmark = updateActiveBookmark;

async function saveActiveBookmark({ saveAs = false } = {}) {
  // 不能存的时候也要给出原因，否则像是按键坏了。
  if (state.at) { document.dispatchEvent(new CustomEvent('cg:review-blocked')); return; }
  if (state.view?.comparison) { toast(t('bookmark.compareLocked')); return; }
  if (!hasContent()) { toast(t('bookmark.noRoot')); return; }
  if (!saveAs && canvasStatus().kind === 'saved') { toast(t('bookmark.alreadySaved', { name: state.activeBookmark.name })); return; }
  if (saveAs || !state.activeBookmark?.id) {
    bookmarkBtn?.click();
    return;
  }
  const { name, remote } = state.activeBookmark;
  if (remote) { bookmarkBtn?.click(); return; } // 已经知道在别处改过，直接去面板里选怎么处理
  const reply = await updateActiveBookmark();
  if (reply?.result?.status === 404) throw new Error(t('bookmark.deletedElsewhere', { name }));
  if (!reply?.isCurrent()) return;
  const { result } = reply;
  if (result?.conflict) {
    alert(t('bookmark.conflict', { name }));
    bookmarkBtn?.click();
    return;
  }
  if (!result?.ok || !result.bookmark) throw new Error(result?.error || t('bookmark.failed'));
}

bookmarkQuickSave?.addEventListener('click', () => {
  saveActiveBookmark().catch(reportCanvasError);
});
async function confirmDiscard(bookmark) {
  const canvas = state.canvas;
  if (!bookmark || !await confirmDialog({ title: t('bookmark.discard'),
    message: t('bookmark.discardConfirm', { name: bookmark.name }), okText: t('bookmark.discard'), danger: true })) return;
  if (state.canvas !== canvas || state.activeBookmark?.id !== bookmark.id || state.at || canvasAction) return false;
  return Boolean(await hooks.applyBookmark(bookmark, { discard: true }));
}
hooks.confirmDiscard = confirmDiscard;
bookmarkDiscard?.addEventListener('click', () => confirmDiscard(state.activeBookmark).catch(reportCanvasError));
document.addEventListener('callgraph:langchange', syncBookmarkBadge);
window.addEventListener('resize', syncBookmarkBadge); // 更新按钮放不放得下名字要重新量

/** 打开一份存着的画布（书签或草稿），范围和绑定一起交给 loadView */
function openCanvas(scope, opts) {
  const roots = (scope.roots || []).filter(Boolean);
  const up = Number.isInteger(scope.up) ? scope.up : 1;
  const down = Number.isInteger(scope.down) ? scope.down : 1;
  const groupMode = scope.groupMode ?? (scope.group === false ? 'flat' : 'file');
  const vars = scope.vars || [];
  const hiddenVars = scope.hiddenVars || [];
  const expansions = scope.expansions || [];
  return loadView(roots.length ? roots : null, {
    ...opts,
    positions: scope.positions, omitted: scope.omitted || [], memberIds: scope.memberIds,
    empty: !roots.length && !expansions.length,
    expansions,
    up,
    down,
    group: usesGroups(groupMode),
    groupMode,
    vars,
    hiddenVars,
  });
}

/** 打开书签。有没保存的草稿就直接打开草稿；discard 表示放弃改动，回到书签保存的样子。 */
hooks.applyBookmark = async ({ id }, { discard = false } = {}) => {
  if (state.at || canvasAction) return;
  // 它就在画布上，而且有没保存的改动：重新载入只会丢掉改动。
  if (!discard && state.activeBookmark?.id === id && isBookmarkDirty()) return;
  const epoch = ++bookmarkEpoch;
  pendingVarChoices.clear();
  // 面板里的列表可能是早先拉的；范围、版本和草稿要取自同一时刻。
  const { list, drafts, error } = await loadBookmarks();
  if (epoch !== bookmarkEpoch || state.at || canvasAction) return;
  const bookmark = list?.find((b) => b.id === id);
  if (!bookmark) throw new Error(error || t('bookmark.missing'));
  const draft = discard ? null : drafts.find((d) => d.bookmarkId === id);
  // 放弃的只能是这个书签的改动。等列表期间画布可能已经换成别的，那一份仍要留下。
  const view = await openCanvas(draft?.scope ?? bookmark, { draft, discard: discard && state.activeBookmark?.id === id,
    binding: bookmarkBindingAt(bookmark, draft) });
  if (view && draft && state.activeBookmark?.id === id && isBookmarkDirty()) {
    toast(t('bookmark.draftOpened', { name: bookmark.name }), { duration: 6000, canvasOnly: true,
      actionLabel: t('bookmark.discard'), onAction: () => confirmDiscard(bookmark).catch(reportCanvasError) });
  }
  return view;
};

/** 打开指定的一份草稿。bookmark 是它所属的书签，未命名或书签已被删除时没有。 */
hooks.openDraft = (draft, bookmark) => {
  if (state.at || canvasAction) return;
  bookmarkEpoch++;
  pendingVarChoices.clear();
  return openCanvas(draft.scope, { draft, binding: bookmark ? bookmarkBindingAt(bookmark, draft) : null });
};

/** 从提示里回到刚离开的那份画布；它可能已经被打开、保存或放弃了，那就没有可回的。 */
hooks.reopenDraft = async (canvas) => {
  const { list, drafts } = await loadBookmarks();
  const draft = drafts.find((d) => d.canvas === canvas);
  if (draft) return hooks.openDraft(draft, list.find((b) => b.id === draft.bookmarkId));
};

/** 换工程后整体重载：解析结果、文件树、变量清单、视图全变了 */
hooks.reloadAll = async ({ preserveAiChat = false } = {}) => {
  bookmarkEpoch++;
  const epoch = ++reloadEpoch;
  pendingVarChoices.clear();
  comparisonPage = null;
  state.activeBookmark = null;
  syncBookmarkBadge();
  const seq = ++viewSeq;
  viewRequest?.abort();
  if (state.pairFlow) clearPairFlow({ paint: false });
  state.view = null;
  syncFlowchart();
  applySelection(state, null);
  state.hover = state.hoverEdges = null;
  state.roots = [];
  state.expansions = [];
  state.memberIds = undefined;
  state.missing = [];
  state.root = null;
  state.at = 0;
  hideBar();
  state.vars.clear();
  state.hiddenVars.clear();
  resetVars();
  undoList.load();
  // 并行恢复统计、文件树与画布，解析器探测异步执行不阻塞首帧；并通知 AI 助手按新工程隔离切换对话。
  if (!preserveAiChat) document.dispatchEvent(new CustomEvent('cg:project-changed'));
  void loadParsers();
  void loadBuildConfigs();
  void loadVariants();
  const [result] = await Promise.all([
    restorePage({ isCurrent: (started) => epoch === reloadEpoch && seq + Number(started) === viewSeq }),
    loadTree(),
    loadStats(),
  ]);
  if (epoch === reloadEpoch && result.status === 'error') throw new Error(result.error);
};

// 右侧变量清单：勾选后重新拉视图（变量节点由服务端排版，保证落在文件框里）
hooks.toggleVar = (id, on) => {
  if (state.at || canvasAction) { renderVars(); return; }
  pendingVarChoices.set(id, on);
  // 连着勾的几个若赶在同一次取图里，就是同一步
  const n = pendingVarChoices.size;
  return loadView(state.roots.length ? state.roots : state.root, { incremental: true,
    step: n > 1 ? { key: 'step.vars', params: { n } } : { key: on ? 'step.var' : 'step.varOff', params: { name: shortName(id) } } });
};

async function postDelete(body) {
  const result = await api.del(body);
  if (!result?.ok) throw new Error(result?.error || t('common.removeFailed'));
}
/** 走到一条记录时，服务端该恢复的恢复、该隐藏的重新隐藏。 */
async function applyHidden({ show, hide }, projectId) {
  const some = (list) => list?.nodes?.length || list?.edges?.length;
  if (some(show)) await postDelete({ nodes: show.nodes || [], edges: show.edges || [], restore: true, projectId });
  if (some(hide)) await postDelete({ nodes: hide.nodes || [], edges: hide.edges || [], projectId });
  return Boolean(some(show) || some(hide));
}

const clearButton = document.getElementById('clearCanvas');
const visibility = document.getElementById('visibilityActions');
visibility.addEventListener('click', event => {
  const action = event.target.closest('button')?.id;
  if (!action || state.at || state.view?.comparison || canvasAction) return;
  visibility.open = false;
  const view = state.view;
  if (action === 'hideInProject') deleteSelection(true).catch(reportCanvasError);
  if (action === 'showOmitted') loadView(state.roots, { incremental: true, omitted: [], recordOp: 'view.snapshot' }).catch(reportCanvasError);
  if (action === 'unhideProject') confirmDialog({ title: t('project.restore'), message: t('project.restoreHint'),
    okText: t('project.restore') }).then(async yes => {
    if (!yes || view !== state.view || state.at || canvasAction) return;
    await postDelete({ clear: true, projectId: view.projectId });
    if (view !== state.view) return;
    undoList.load();
    await reloadKeepCam();
    await loadStats();
  }).catch(reportCanvasError);
});
const emptyGuide = document.getElementById('canvasEmptyGuide');
const emptyGuideTitle = document.getElementById('canvasEmptyTitle');
const emptyGuideHint = document.getElementById('canvasEmptyHint');
const emptyGuideCompare = document.getElementById('emptyGuideCompare');
const emptyGuideWords = document.getElementById('canvasGuideWords');
const emptyGuideExample = document.getElementById('emptyGuideExample');
// 空画布上先见到的词和图，与选中函数后旁边的一样
for (const li of emptyGuideWords.children) li.insertAdjacentHTML('afterbegin', ASK_ICONS[li.dataset.guide]);
/** 刚装好时开着的是自带示例，要让人看见怎么换成自己的工程。每个工程只问一次。 */
let exampleAsked = null;
async function syncExampleHint() {
  const id = state.view?.projectId;
  if (!id || exampleAsked === id) return;
  exampleAsked = id;
  emptyGuideExample.hidden = true;
  const project = await api.project().catch(() => null);
  if (exampleAsked === id) emptyGuideExample.hidden = !project?.example;
}
const selectBar = document.getElementById('multiSelectBar');
const selectCount = document.getElementById('multiSelectCount');
let canvasAction = false;
/** 上一步还在存档时按下的撤销、重做和删除，等它做完按次序逐个执行。 */
const queued = [];

function canEditCanvas() {
  return !state.at && state.view?.reviewSnapshot === undefined && !state.view?.comparison && !!state.view?.nodes.length;
}

function syncCanvasControls() {
  clearButton.disabled = canvasAction || !canEditCanvas();
  visibility.hidden = !!window.__EXPORT || !!state.at || !!state.view?.comparison;
  document.getElementById('showOmitted').disabled = !state.omitted.length;
  els.parserSelect.disabled = parserBusy || !!state.at || !!state.view?.comparison || els.parserSelect.options.length < 2;
  if (buildConfigBtn) buildConfigBtn.disabled = parserBusy || !!state.at || !!state.view?.comparison;
  els.resetLayout.disabled = !!state.at;
  emptyGuide.hidden = !!state.view?.nodes.length || !!state.view?.comparison;
  // 范围里的函数都找不到时画布也是空的，但不能说成还没加过函数
  const gone = state.missing.length > 0;
  emptyGuideTitle.textContent = t(gone ? 'canvas.missingTitle' : 'canvas.emptyTitle');
  emptyGuideHint.textContent = gone ? t('canvas.missingHint', { names: shortNames(state.missing) }) : t('canvas.emptyHint');
  emptyGuideWords.hidden = gone;
  if (!emptyGuide.hidden) void syncExampleHint();
  emptyGuideCompare.disabled = !!state.at;
  const count = state.multiSelection?.kind === 'nodes' ? state.multiSelection.nodes.size : 0;
  selectBar.hidden = !count || !canEditCanvas();
  if (!selectBar.hidden) selectCount.textContent = t('canvas.selectedCount', { n: count });
  if (queued.length && !canvasAction) setTimeout(() => {
    while (!canvasAction && queued.length) queued.shift()();
  });
}

document.addEventListener('cg:canvas-selection', syncCanvasControls);
document.addEventListener('callgraph:langchange', syncCanvasControls);
document.addEventListener('cg:review-mode', () => {
  syncBookmarkBadge();
  syncCanvasControls();
  syncTreeSelection();
});

function reportCanvasError(error) {
  queued.length = 0; // 那一步没做成，再撤销就会退掉更早的一步
  alert(error.message || t('common.removeFailed'));
}

async function clearCanvas() {
  if (canvasAction || !canEditCanvas()) return;
  const prior = navEntry({ key: 'step.clear' });
  canvasAction = true;
  syncCanvasControls();
  try {
    const seq = viewSeq + 1;
    await loadView([], { nav: false, prior, empty: true, expansions: [], vars: [], hiddenVars: [],
      recordOp: 'view.clear', binding: null });
    if (seq === viewSeq && !undoList.has(prior)) throw new Error(t('app.viewFailed'));
  } finally {
    canvasAction = false;
    syncCanvasControls();
  }
}

async function removeFunctions(ids) {
  if (canvasAction || !canEditCanvas()) return;
  const selected = new Set(ids);
  const shown = state.view.nodes.filter((node) => selected.has(node.id)).map((node) => node.id);
  if (!shown.length) return;
  const varIds = new Set(shown.filter((id) => id.startsWith('var::')));
  const fnIds = shown.filter((id) => !varIds.has(id));
  const removed = new Set(shown);
  const prior = navEntry(removeStep(shown));
  const roots = prior.roots.filter((id) => !removed.has(id));
  const expansions = prior.expansions.filter((scope) => !removed.has(scope.root));
  const vars = prior.vars.filter((id) => !varIds.has(id));
  const hiddenVars = [...new Set([...prior.hiddenVars, ...varIds])];
  // 移出唯一入口时保留已经展开的其他函数。清空整图另有明确的按钮。
  if (!roots.length && !expansions.length && fnIds.length) {
    for (const node of state.view.nodes) {
      if (node.kind !== 'var' && !removed.has(node.id) && !node.external) expansions.push({ root: node.id, up: 0, down: 0 });
    }
  }
  const empty = !roots.length && !expansions.length;
  const projectId = state.view.projectId;
  const seq = viewSeq;
  const omitted = new Set(empty ? [] : prior.omitted);
  canvasAction = true;
  syncCanvasControls();
  try {
    if (!empty && fnIds.length) {
      // 仅在这张画布排除缩小范围后仍会被自动展开带回的函数。
      const preview = await api.view({ roots, expansions, vars, hiddenVars, memberIds: prior.memberIds, up: prior.up, down: prior.down,
        groupMode: prior.groupMode, preview: true });
      if (seq !== viewSeq || state.at || projectId !== state.view?.projectId) return;
      if (!Array.isArray(preview?.nodes)) throw new Error(preview?.error || t('app.viewFailed'));
      const remaining = new Set(preview.nodes.map((node) => node.id));
      const childIds = fnIds.filter((id) => remaining.has(id));
      for (const id of childIds) omitted.add('n:' + id);
    }
    if (seq !== viewSeq || state.at || projectId !== state.view?.projectId) return;
    const entry = prior;
    await loadView(roots, { nav: false, incremental: true, empty, expansions, vars, hiddenVars,
      omitted: [...omitted], prior: entry, recordOp: 'view.snapshot' });
    if (!undoList.has(entry)) {
      if (seq + 1 === viewSeq) throw new Error(t('app.viewFailed'));
      return;
    }
  } finally {
    canvasAction = false;
    syncCanvasControls();
  }
}

/** 撤销或重做整张画布的一步：入口、画面、视角、点选和书签绑定一起换回去。 */
async function travel(redoing) {
  const target = undoList.next(redoing);
  if (!target || canvasAction) return false;
  const projectId = state.view?.projectId;
  // 走反方向时，刚恢复的要重新隐藏，刚隐藏的要恢复
  const here = navEntry(target.step, { show: target.hide, hide: target.show });
  canvasAction = true;
  syncCanvasControls();
  let changed = false, view;
  try {
    changed = await applyHidden(target, projectId);
    // 还是同一份画布时，撤销的是改动，不是归属：另存、脱离书签或保存之后的绑定都留着。
    const binding = target.canvas === state.canvas ? undefined : catchUp(target.binding);
    // 未命名画布是这一步才建的，退回去就是不要它了；书签上的改动、从草稿里打开的画布仍要留下。
    const discard = !redoing && !state.activeBookmark && state.canvas.created === scopeFingerprint(currentViewScope());
    const { roots, expansions, up, down, group, groupMode, vars, hiddenVars, empty, canvas } = target;
    view = await loadView(roots, { expansions, up, down, group, groupMode, vars, hiddenVars, empty, canvas, binding, discard, omitted: target.omitted || [], memberIds: target.memberIds, positions: target.positions, manualGeometry: target.manualGeometry,
      back: target, nav: false, recordOp: 'view.snapshot' });
    if (!view) { queued.length = 0; return false; }
    undoList.moved(redoing, here);
    if (changed) loadStats().catch(() => {});
    if (binding) void recheckBinding().catch((error) => console.warn(error));
    return true;
  } finally {
    canvasAction = false;
    syncCanvasControls();
    if (changed && !view && projectId === state.view?.projectId) await applyHidden({ show: target.hide, hide: target.show }, projectId);
  }
}

/** 重新拉取视图但保留当前视角，避免删除后画面突然跳走 */
async function reloadKeepCam({ keepViewport = false, aiLayout = false, aiReset = false } = {}) {
  return loadView(state.roots.length ? state.roots : state.root, { nav: false, incremental: true, keepViewport, aiLayout, aiReset });
}

/** 此刻选中的是什么，用来判断等候期间有没有换过。 */
const pickedNow = () => JSON.stringify([state.selected, state.selectedEdge && edgeKey(state.selectedEdge), state.selectedLabel,
  state.moveTarget?.item.id, [...state.multiSelection?.nodes ?? []]]);

async function deleteSelection(projectWide = false) {
  const v = state.view;
  if (!v || v.comparison || state.at) return;
  if (canvasAction) {
    // 上一步还在存盘：等它做完再删；那时选中的已经不是这个，就不删
    const picked = pickedNow();
    queued.push(() => { if (pickedNow() === picked) deleteSelection(projectWide).catch(reportCanvasError); });
    return;
  }
  if (!projectWide && state.multiSelection?.kind === 'nodes' && state.multiSelection.nodes.size) {
    return removeFunctions(state.multiSelection.nodes);
  }
  // 选中标签时 Delete 只删标签，不删整条连线
  if (!projectWide && !state.selected && state.selectedEdge && state.selectedLabel && (await deleteSelectedLabel())) return;
  let body = null;

  if (state.multiSelection?.kind === 'nodes' && state.multiSelection.nodes.size) {
    body = { nodes: [...state.multiSelection.nodes] };
  } else if (state.selected) {
    body = { nodes: [state.selected] };
  } else if (state.selectedEdge) {
    body = { edges: [edgeKey(state.selectedEdge)] };
  } else if (state.moveTarget?.kind === 'file' && state.moveTarget.view === v) {
    // 文件框只隐藏当前框内节点，沿用单节点删除的存档与撤销。
    body = { nodes: v.nodes.filter(n => n.group === state.moveTarget.item.id).map(n => n.id) };
    if (!body.nodes.length) return;
  } else {
    if (projectWide) toast(t('project.pick'));
    return;
  }

  if (!projectWide) {
    if (body.nodes) return removeFunctions(body.nodes);
    const prior = navEntry({ key: 'step.removeLine' });
    return loadView(state.roots, { incremental: true, prior, omitted: [...state.omitted, 'e:' + body.edges[0]],
      recordOp: 'view.snapshot' });
  }
  if (!await confirmDialog({ title: t('project.hide'), message: t('project.hideHint', { name: (body.nodes || body.edges).join(', ') }),
    okText: t('project.hide'), danger: true }) || state.view !== v || state.at) return;
  const ids = new Set(body.nodes);
  const variables = v.nodes.filter((node) => node.kind === 'var' && ids.has(node.id)).map((node) => node.id);
  const prior = navEntry(body.edges ? { key: 'step.removeLine' } : removeStep(body.nodes), { show: body });
  canvasAction = true;
  syncCanvasControls();
  let hidden = false;
  try {
    await Promise.allSettled(variables.map((id) => varRestores.get(varRestoreKey(v.projectId, id))));
    // 保留原入口作为范围锚点，以便撤销时恢复原图。
    await postDelete({ ...body, projectId: v.projectId });
    hidden = true;
    if (state.view?.projectId !== v.projectId || state.at || state.view?.comparison) return;
    for (const id of variables) pendingVarChoices.delete(id);
    await loadView(state.roots.length ? state.roots : state.root, { nav: false, incremental: true, prior,
      ...(variables.length && { vars: [...state.vars].filter((id) => !ids.has(id)), hiddenVars: [...new Set([...state.hiddenVars, ...variables])] }) });
    if (!undoList.has(prior)) return;
    hidden = false;
    if (body.nodes) recordViewEvent();
    loadStats();
  } finally {
    canvasAction = false;
    syncCanvasControls();
    // 画布没换成：服务端也不能少掉
    if (hidden && !state.at && v.projectId === state.view?.projectId) await postDelete({ ...body, projectId: v.projectId, restore: true });
  }
}

const removeStep = (ids) => ids.length === 1 ? { key: 'step.removeOne', params: { name: shortName(ids[0]) } } : { key: 'step.remove', params: { n: ids.length } };
/** 撤销或重做的下一步叫什么；没有就是空。先是画面内的改动，再是整张画布。 */
function nextStep(redoing) {
  return (state.view?.comparison ? null : history.next(redoing)) ?? undoList.next(redoing)?.step ?? null;
}
const stepText = (step) => step ? t(step.key, step.params) : '';

function undoStep(redoing = false) {
  if (state.at) return;
  if (canvasAction) { queued.push(() => undoStep(redoing)); return; }
  closeSource();
  const step = nextStep(redoing);
  if (!step) { showNotice(t(redoing ? 'redo.none' : 'undo.none')); return; }
  const done = () => showNotice(t(redoing ? 'redo.done' : 'undo.done', { step: stepText(step) }));
  if (!state.view?.comparison && history.next(redoing)) {
    if (redoing ? redo() : undo()) { renderLabelPanel(); syncCanvasControls(); done(); }
    return;
  }
  travel(redoing).then((moved) => { if (moved) done(); }).catch(reportCanvasError);
}
hooks.undo = undoStep;
hooks.undoLabel = (redoing) => stepText(nextStep(redoing));
document.addEventListener('cg:canvas-step', () => undoList.branch());

/** 正在打字的框把 Ctrl+Z 留给浏览器；刚勾完变量时焦点还在复选框上，撤销照样要管用。 */
function typing() {
  const { tagName, type } = document.activeElement || {};
  return tagName === 'TEXTAREA' || tagName === 'INPUT' && !['checkbox', 'radio'].includes(type);
}

window.addEventListener('keydown', (e) => {
  if (document.querySelector('.modal.show')) return;
  if (typing()) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveActiveBookmark({ saveAs: e.shiftKey }).catch(reportCanvasError);
    return;
  }
  const redoKey = e.key.toLowerCase() === 'y' && !e.shiftKey;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key.toLowerCase() === 'z' || redoKey)) {
    e.preventDefault();
    // 按住不放是连续重复，松手就该停，不能攒着；一下一下按的每次都算
    if (!(e.repeat && canvasAction)) undoStep(redoKey || e.shiftKey);
    return;
  }
  if (document.activeElement?.tagName === 'INPUT') return;
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (state.selected || state.selectedEdge || state.selectedLabel || state.moveTarget?.kind === 'file' ||
        state.multiSelection?.kind === 'nodes') {
      e.preventDefault();
      if (!e.repeat) deleteSelection(e.shiftKey).catch(reportCanvasError);
    }
  }
});

window.addEventListener('keydown', (e) => {
  if (document.querySelector('.modal.show')) return;
  if (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA') return;
  if (e.key === 'f' || e.key === 'F') fit();
});

let parserBusy = false;
let activeParser = '';
let parserList = [];
let buildConfigState = null;
const buildConfigBtn = document.getElementById('buildConfigBtn');
const buildProfileSelect = document.getElementById('buildProfileSelect');
const buildProfileInfo = document.getElementById('buildProfileInfo');
const buildMultiCoreHint = document.getElementById('buildMultiCoreHint');
const buildParserSelect = document.getElementById('buildParserSelect');
const buildStrictCheck = document.getElementById('buildStrictCheck');
const buildDispatchExpandCheck = document.getElementById('buildDispatchExpandCheck');
const buildClangBin = document.getElementById('buildClangBin');
const buildClangStatus = document.getElementById('buildClangStatus');
const buildConfigMessage = document.getElementById('buildConfigMessage');
const buildConfigCancel = document.getElementById('buildConfigCancel');
const buildExportDb = document.getElementById('buildExportDb');
const buildConfigApply = document.getElementById('buildConfigApply');
let buildModalSeq = 0;
let buildStrictTouched = false;

function setBuildMessage(text, isError = false) {
  if (!buildConfigMessage) return;
  buildConfigMessage.textContent = text || '';
  buildConfigMessage.className = isError ? 'err' : 'ok';
  buildConfigMessage.hidden = !text;
}

function updateBuildConfigBtn() {
  if (!buildConfigBtn) return;
  if (!buildConfigState || buildConfigState.unsupported) {
    buildConfigBtn.hidden = true;
    return;
  }
  buildConfigBtn.hidden = false;
  const active = (buildConfigState.profiles || []).find((p) => p.id === buildConfigState.activeProfileId);
  if (active) {
    buildConfigBtn.textContent = `⚙ ${active.label}`;
    buildConfigBtn.classList.add('active');
    buildConfigBtn.title = t('build.active', { name: active.label, compiler: active.compiler, n: active.activeFileCount });
  } else {
    const count = (buildConfigState.profiles || []).length;
    buildConfigBtn.textContent = count ? t('build.count', { count }) : t('build.button');
    buildConfigBtn.classList.remove('active');
    buildConfigBtn.title = t('build.hint');
  }
}

function renderBuildProfileSummary() {
  if (!buildProfileInfo || !buildConfigState) return;
  const id = buildProfileSelect?.value || '';
  const p = (buildConfigState.profiles || []).find((item) => item.id === id);
  buildProfileInfo.replaceChildren();
  if (!p) {
    const line = document.createElement('div');
    line.textContent = t('build.allSummary', { n: buildConfigState.totalSourceFiles || 0 }) + ' ' +
      ((buildConfigState.profiles || []).length
        ? t('build.detected', { n: buildConfigState.profiles.length })
        : t('build.none'));
    buildProfileInfo.append(line);
    return;
  }
  const head = document.createElement('div');
  head.textContent = t('build.profileSummary', { file: p.configFile, compiler: p.compiler, arch: p.arch, n: p.activeFileCount, total: buildConfigState.totalSourceFiles || 0 });
  buildProfileInfo.append(head);
  const tags = document.createElement('div');
  tags.className = 'build-tags';
  const items = [
    t('build.includes', { n: p.includeCount }),
    t('build.defines', { n: p.defineCount }),
    ...(p.exclusionCount ? [t('build.exclusions', { n: p.exclusionCount })] : []),
    ...(p.sampleDefines || []).slice(0, 6).map((d) => `-D${d}`),
  ];
  for (const label of items) {
    const span = document.createElement('span');
    span.className = 'build-tag';
    span.textContent = label;
    tags.append(span);
  }
  buildProfileInfo.append(tags);
}

function renderBuildConfigModal() {
  if (!buildConfigState || !buildProfileSelect) return;
  const profiles = buildConfigState.profiles || [];
  buildProfileSelect.replaceChildren(
    new Option('', ''),
    ...profiles.map((p) => new Option(`${p.label} [${p.source} · ${p.activeFileCount} .c]`, p.id)),
  );
  buildProfileSelect.value = buildConfigState.activeProfileId || '';
  renderBuildConfigDescriptions();
  if (buildParserSelect) {
    buildParserSelect.value = buildConfigState.activeParser || activeParser || 'builtin';
  }
  if (buildStrictCheck) {
    buildStrictCheck.checked = buildConfigState.strictCompileCommands !== false;
  }
  if (buildDispatchExpandCheck) {
    buildDispatchExpandCheck.checked = buildConfigState.dispatchPolicy !== 'strict';
  }
  if (buildClangBin) {
    buildClangBin.value = buildConfigState.clangBin || '';
  }
}

function renderBuildConfigDescriptions() {
  if (!buildConfigState) return;
  if (buildProfileSelect?.options.length) {
    buildProfileSelect.options[0].textContent = t('build.allSources', { n: buildConfigState.totalSourceFiles || 0 });
  }
  if (buildMultiCoreHint) {
    buildMultiCoreHint.hidden = !buildConfigState.multiCoreHint;
    buildMultiCoreHint.textContent = buildConfigState.multiCoreHint
      ? t('build.multicore', { n: buildConfigState.cprojectCount })
      : '';
  }
  if (buildClangStatus) {
    const st = buildConfigState.clangStatus;
    if (st?.ok) {
      buildClangStatus.className = 'build-status ok';
      buildClangStatus.textContent = t('build.clangReady', { version: st.version, bin: st.bin });
    } else {
      buildClangStatus.className = 'build-status warn';
      buildClangStatus.textContent = t('build.clangMissing', { reason: st?.reason || t('build.notInstalled') });
    }
  }
  renderBuildProfileSummary();
}

async function loadBuildConfigs() {
  const epoch = reloadEpoch;
  const data = await api.buildConfigs();
  if (epoch !== reloadEpoch) return;
  buildConfigState = data;
  updateBuildConfigBtn();
  if (document.getElementById('buildConfigModal')?.classList.contains('show')) {
    renderBuildConfigModal();
  }
}

buildStrictCheck?.addEventListener('change', () => {
  buildStrictTouched = true;
});

buildProfileSelect?.addEventListener('change', () => {
  if (buildProfileSelect.value && buildStrictCheck && !buildStrictTouched) {
    buildStrictCheck.checked = true;
  }
  renderBuildProfileSummary();
  setBuildMessage('');
});

buildConfigCancel?.addEventListener('click', () => closeModal());

buildConfigBtn?.addEventListener('click', async () => {
  if (parserBusy || state.at || state.view?.comparison) return;
  const seq = ++buildModalSeq;
  const epoch = reloadEpoch;
  buildStrictTouched = false;
  setBuildMessage(t('build.refreshing'));
  if (buildConfigApply) buildConfigApply.disabled = true;
  if (buildExportDb) buildExportDb.disabled = true;
  openModal('buildConfigModal');
  const data = await api.buildConfigs();
  if (seq !== buildModalSeq || epoch !== reloadEpoch) return;
  if (!data) {
    setBuildMessage(t('build.loadFailed'), true);
    return;
  }
  buildConfigState = data;
  updateBuildConfigBtn();
  renderBuildConfigModal();
  setBuildMessage('');
  if (buildConfigApply) buildConfigApply.disabled = false;
  if (buildExportDb) buildExportDb.disabled = false;
});

buildExportDb?.addEventListener('click', async () => {
  if (parserBusy) return;
  buildExportDb.disabled = true;
  setBuildMessage(t('build.exporting'));
  try {
    const result = await api.saveBuildConfig({
      profileId: buildProfileSelect?.value || null,
      exportCompileCommands: true,
    });
    if (!result?.ok) throw new Error(result?.error || t('build.exportFailed'));
    setBuildMessage(t('build.exported', { path: result.exportedPath, units: result.unitCount, includes: result.includeCount, defines: result.defineCount, shim: result.shimPath ? t('build.shim') : '' }));
  } catch (error) {
    setBuildMessage(error.message || t('build.exportFailed'), true);
  } finally {
    buildExportDb.disabled = false;
  }
});

buildConfigApply?.addEventListener('click', async () => {
  if (parserBusy) return;
  parserBusy = true;
  buildConfigApply.disabled = true;
  buildExportDb.disabled = true;
  syncCanvasControls();
  setBuildMessage(t('build.applying'));
  try {
    const result = await api.saveBuildConfig({
      profileId: buildProfileSelect?.value || null,
      parserId: buildParserSelect?.value || 'builtin',
      clangBin: buildClangBin?.value ?? '',
      strictCompileCommands: Boolean(buildStrictCheck?.checked),
      dispatchPolicy: buildDispatchExpandCheck && !buildDispatchExpandCheck.checked ? 'strict' : 'expand',
    });
    if (!result?.ok) {
      if (result?.clangStatus && buildClangStatus) {
        buildClangStatus.className = 'build-status warn';
        buildClangStatus.textContent = `⚠ ${result.clangStatus.reason || t('build.clangUnavailable')}`;
      }
      throw new Error(result?.error || t('build.applyFailed'));
    }
    closeModal();
    await hooks.reloadAll();
  } catch (error) {
    setBuildMessage(error.message || t('build.applyFailed'), true);
  } finally {
    parserBusy = false;
    buildConfigApply.disabled = false;
    buildExportDb.disabled = false;
    syncCanvasControls();
  }
});
function renderParserSelect() {
  const select = els.parserSelect;
  select.replaceChildren(...parserList.map(({ id, name, available }) => {
    const option = new Option(id === 'builtin' ? t('toolbar.parserBuiltin') : name || id, id);
    option.disabled = available === false;
    return option;
  }));
  select.hidden = !parserList.length;
  select.value = activeParser;
  syncCanvasControls();
}
async function loadParsers() {
  const epoch = reloadEpoch;
  const data = await api.parsers();
  if (epoch !== reloadEpoch) return;
  activeParser = data?.active || '';
  parserList = Array.isArray(data?.parsers) ? data.parsers.filter(parser => typeof parser?.id === 'string' &&
    (parser.id === 'dot') === (activeParser === 'dot')) : [];
  renderParserSelect();
}
els.parserSelect.addEventListener('change', async () => {
  const id = els.parserSelect.value;
  if (parserBusy || !id || id === activeParser) return;
  parserBusy = true;
  syncCanvasControls();
  try {
    const result = await api.setParser(id);
    if (!result?.ok) throw new Error(t('toolbar.parserFailed') + (result?.error ? ` · ${result.error}` : ''));
    await hooks.reloadAll();
  } catch (error) {
    reportCanvasError(error);
  } finally {
    parserBusy = false;
    els.parserSelect.value = activeParser;
    syncCanvasControls();
  }
});
els.resetLayout.addEventListener('click', async () => {
  const { view, roots, root, expansions } = state;
  try {
    if (view && !view.comparison) {
      // 老画布打开时保留原貌。重排时清理原布局的覆盖坐标，把平铺视图里的手工线一并带到文件分组。
      const { groupMode, group } = state;
      const manual = group ? [] : collectManual();
      const reset = async (mode, resetPositions, addManual) => {
        const result = await api.layout({ root: roots.join('+') || root || '', mode, resetPositions, addManual });
        if (!result?.ok) throw new Error(result?.error || t('app.viewFailed'));
      };
      if (groupMode !== 'file') await reset(group ? 'group' : 'flat', groupMode);
      if (state.view === view && !state.at) await reset('group', 'file', manual.length ? manual : undefined);
    }
    if (state.view === view && !state.at) await loadView(roots.length ? roots : root, { expansions, groupMode: 'file', aiReset: true, step: { key: 'step.layout' } });
  } catch (error) { reportCanvasError(error); }
});
clearButton.addEventListener('click', () => clearCanvas().catch(reportCanvasError));
document.getElementById('multiSelectRemove').addEventListener('click', () => deleteSelection().catch(reportCanvasError));
document.getElementById('multiSelectCancel').addEventListener('click', () => {
  state.multiSelection = null;
  draw();
});
document.getElementById('emptyGuideSearch').addEventListener('click', () => els.search.focus());
document.getElementById('emptyGuideAsk').addEventListener('click', () => {
  const button = document.getElementById('aiBtn');
  if (button.getAttribute('aria-expanded') !== 'true') button.click();
});
document.getElementById('emptyGuideOwn').addEventListener('click', () => hooks.openOwnProject());
emptyGuideCompare.addEventListener('click', () => {
  document.getElementById('projectBtn').click();
  document.getElementById('projectModeCompare').click();
});

// interact.js 先完成命中检测和点选，普通单击选中节点后退出双点路径。
els.cv.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey || !state.selected) return;
  state.selectedEdge = null;
  state.selectedLabel = null;
  if (state.pairFlow) clearPairFlow();
});

// 顶栏菜单一次只展开一个；选完、点击外部或按 Escape 即收起。
const toolMenus = [...document.querySelectorAll('header .tool-menu')];
function positionToolMenus() {
  for (const menu of toolMenus) {
    if (menu.open) positionPopover(menu.querySelector('.tool-popover'),
      menu.querySelector('summary').getBoundingClientRect(), window.innerHeight * 0.7, true);
  }
}
document.getElementById('app').addEventListener('scroll', positionToolMenus);
document.addEventListener('click', (event) => {
  for (const menu of toolMenus) {
    if (!menu.contains(event.target) || event.target.closest('button')) menu.open = false;
  }
});
for (const menu of toolMenus) {
  menu.addEventListener('toggle', positionToolMenus);
  menu.querySelector('summary').addEventListener('click', (event) => {
    event.preventDefault();
    for (const other of toolMenus) if (other !== menu) other.open = false;
    menu.open = !menu.open;
    positionToolMenus();
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || document.querySelector('.modal.show')) return;
  for (const menu of toolMenus) {
    if (!menu.open) continue;
    menu.open = false;
    menu.querySelector('summary').focus();
  }
});

// 图片和网页导出共用命名和保存入口，原生 GUI 按工程记忆目录。
for (const [id, extension, build] of [
  ['exportSvg', 'svg', () => new Blob([buildSVG()], { type: 'image/svg+xml' })],
  ['exportPng', 'png', buildPNG],
  ['exportHtml', 'html', async () => new Blob([await buildStandaloneHtml()], { type: 'text/html; charset=utf-8' })],
  ['exportHtmlFull', 'html', async () => new Blob([await buildStandaloneHtml({ complete: true })], { type: 'text/html; charset=utf-8' })],
]) {
  document.getElementById(id).addEventListener('click', async (event) => {
    if (!state.view) return;
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await saveExport(extension, await build());
    } catch (error) {
      alert(t('app.exportFailed', { error: error.message }));
    } finally {
      button.disabled = false;
    }
  });
}

document.getElementById('exportXlsx').addEventListener('click', () => {
  window.location.href = '/api/export/xlsx';
});

// ---------------- 启动 ----------------

applyI18n();
document.addEventListener('callgraph:langchange', () => {
  renderParserSelect();
  updateBuildConfigBtn();
  if (document.getElementById('buildConfigModal')?.classList.contains('show')) renderBuildConfigDescriptions();
  renderTree(true);
  syncTreeSelection();
  runSearch().catch(() => {});
  loadStats().catch(() => {});
  renderVars();
  if (document.getElementById('secDataflow').hidden) renderDetail(state.selected, null, { notifySelection: false }).catch(() => {});
  renderLabelPanel({ notifySelection: false });
  syncCanvasControls();
  positionToolMenus();
  draw();
});
window.addEventListener('resize', () => { constrainCam(); resize(); positionToolMenus(); });
// 工具栏会因译文或书签换行，浮层随它的实际高度定位。
new ResizeObserver(([entry]) => {
  document.documentElement.style.setProperty('--toolbar-height', entry.target.offsetHeight + 'px');
  positionToolMenus();
}).observe(document.querySelector('header'));
resize();
// 添加偏好与现有画布范围分开；没有已保存视图时，首屏使用默认查找层数。
function showLastCanvas({ canvas, page }) {
  if (!canvas?.nodes?.length || new URLSearchParams(location.search).get('root')) return false;
  state.view = canvas;
  state.group = usesGroups(canvas.groupMode);
  state.groupMode = canvas.groupMode;
  if (page?.cam) Object.assign(cam, page.cam);
  else fit({ paint: false });
  constrainCam();
  draw();
  return true;
}

(async () => {
  const myEpoch = reloadEpoch;
  const seq = viewSeq;
  const opened = await untilOpened(showLastCanvas);
  if (opened.error) return;
  if (opened.preview) showOpening({ phase: 'layout' }, true);
  void loadParsers();
  void loadBuildConfigs();
  try {
    const p = await api.uiPrefs();
    if (myEpoch !== reloadEpoch) return;
    if (seq === viewSeq && Number.isInteger(p?.down)) {
      state.down = p.down;
      state.addDepths.down = p.down;
    }
    if (seq === viewSeq && Number.isInteger(p?.up)) {
      state.up = p.up;
      state.addDepths.up = p.up;
    }
  } catch {
    /* 服务端没有该接口或暂时不可达：用默认值 */
  }
  if (myEpoch !== reloadEpoch) return;
  void loadVariants();
  const pendingRestore = restorePage({
    root: new URLSearchParams(location.search).get('root'),
    isCurrent: (started) => myEpoch === reloadEpoch && seq + Number(started) === viewSeq,
  });
  void loadTree();
  void loadStats().catch((error) => console.warn(error));
  const res = await pendingRestore;
  finishOpening();
  if (myEpoch !== reloadEpoch || res.status === 'superseded') return;
  if (res.status === 'error' || !state.view) {
    if (confirm(t('app.retryStart', { error: res.error || t('app.noView') }))) location.reload();
  }
})();

// 只读调试接口：供自动化测试读取当前视图状态（不提供任何写操作）
window.__cg = {
  get view() {
    return state.view;
  },
  get cam() {
    return { x: cam.x, y: cam.y, k: cam.k };
  },
  get root() {
    return state.root;
  },
  /** 时间轴回看位置：0 = 看当前状态，>0 = 正在看该事件之后的历史 */
  get at() {
    return state.at;
  },
  /** 当前高亮的框 id（点击标题后短暂存在） */
  get flash() {
    return state.flash ? state.flash.box.id : null;
  },
  /** 当前选中项 */
  get selected() {
    return {
      node: state.selected,
      edge: state.selectedEdge ? edgeKey(state.selectedEdge) : null,
      label: state.selectedLabel,
    };
  },
  get aiOverlay() {
    return state.aiOverlay;
  },
  get presentation() {
    return state.presentation;
  },
  get aiHover() {
    return state.aiHover;
  },
  /** 连线标签：位置由画布算出，测试用它检查避让与「贴线」约束（一线可多条） */
  labels() {
    const v = state.view;
    if (!v) return [];
    const out = [];
    for (const e of v.edges) {
      const labels = e.labels || [];
      const rects = new Map((e._lbs || []).map((x) => [x.id, x.rect]));
      labels.forEach((l) =>
        out.push({
          edge: edgeKey(e),
          id: l.id,
          text: l.text,
          preset: l.preset,
          num: l.num ?? null,
          note: l.note || null,
          border: l.border,
          color: l.color,
          rect: rects.get(l.id) ? { ...rects.get(l.id) } : null,
        })
      );
    }
    return out;
  },
  /** 当前视图内是否存在节点互相重叠 */
  overlaps(pad = 0) {
    const v = state.view;
    if (!v) return [];
    const hits = [];
    for (let i = 0; i < v.nodes.length; i++) {
      for (let j = i + 1; j < v.nodes.length; j++) {
        const a = v.nodes[i];
        const b = v.nodes[j];
        if (
          a.x < b.x + b.w + pad &&
          a.x + a.w + pad > b.x &&
          a.y < b.y + b.h + pad &&
          a.y + a.h + pad > b.y
        ) {
          hits.push([a.id, b.id]);
        }
      }
    }
    return hits;
  },
};
