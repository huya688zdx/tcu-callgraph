import { captureGeometry } from './manual-geometry.js';
import { usesGroups } from './layout-mode.js';
import { t } from '../i18n.js';
/**
 * AI 改动实时同步
 *
 * 1. 监听 SSE（/api/stream）：AI 通过 MCP 写入（标注 / 删除 / 布局 / 切工程）后
 *    服务端广播 change 事件，页面立即刷新画面——用户不用手动刷新。
 *    工程切换同步到其他页面，其他操作只响应 actor=ai：若用户自己的写操作也刷新，
 *    重复刷新会打断用户正在进行的拖拽。
 * 2. 上报页面视图状态（POST /api/page）：入口、深度、选中项。
 *    AI 用 cg_page 工具读取，对齐「用户正在看什么」再动手改。
 *
 * 回看历史（state.at > 0）时不刷新画面——历史是重放出来的，就地刷新会把
 * 「过去」和「现在」搅在一起；只弹提示，让用户自己决定何时回到最新。
 */
import { state, cam, els, currentViewScope, edgeKey, hasContent, isUnsaved, scopeFingerprint } from './state.js';
import { api, clientId, clearApiReadCache } from './api.js';
import { hooks } from './hooks.js';
import { loadStats, renderVars, renderDetail } from './panels.js';
import { refreshVariants } from './variants.js';
import { draw, pulseAdded } from './render.js';
import { constrainCam, focusBox } from './camera.js';

import { applySelection, dropObjectSelection, restoreSelection } from './selection-state.js';
import { renderLabelPanel } from './label-panel.js';
import { markReviewUpdated, reloadTimeline, reviewTransition, syncReviewBookmark } from './timeline.js';
import { canvasFields, flushDrafts, hasUnsentDrafts, isOnScreen, leaveCanvas, leavingCanvas, unsentDraft } from './drafts.js';
import { mergeScope } from './scope-diff.js';
import { bookmarkMetadata, checkBinding, installBinding, recheckBinding, reloadBookmarks } from './bookmarks.js';
import { closeModal } from './modal.js';
import { syncProjectLabel } from './projects.js';
import { notifyGitChanged } from './git-compare.js';
import { setAiOverlay } from './ai-overlay.js';

// 提示消失后仍能找到最近一次新增的节点。只记录当前画布，点击前不改变镜头。
const locateAdded = document.getElementById('locateAdded');
let additions = null;
function syncAdditions() {
  if (!locateAdded) return;
  locateAdded.hidden = !additions || additions.view !== state.view || !!state.at || !!window.__EXPORT;
  if (!locateAdded.hidden) locateAdded.textContent = t('layout.locateCount', { n: additions.ids.size });
}
export function rememberAdded(view, nodes) {
  additions = nodes?.length ? { view, ids: new Set(nodes.map(n => n.id)) } : null;
  syncAdditions();
}
function locateRecent() {
  if (!additions || additions.view !== state.view || state.at) return syncAdditions();
  const nodes = state.view.nodes.filter(n => additions.ids.has(n.id));
  if (!nodes.length) return rememberAdded(null, []);
  const x = Math.min(...nodes.map(n => n.x)), y = Math.min(...nodes.map(n => n.y));
  const w = Math.max(...nodes.map(n => n.x + n.w)) - x, h = Math.max(...nodes.map(n => n.y + n.h)) - y;
  focusBox({ x, y, w, h }, 90, { keepZoom: false });
  pulseAdded(nodes, [], { highlightMs: 4000, rippleMs: 1400 });
}
locateAdded?.addEventListener('click', locateRecent);
document.addEventListener('callgraph:langchange', syncAdditions);
document.addEventListener('cg:history', syncAdditions);

// ---------------- SSE 监听 ----------------

let es = null;
try {
  es = new EventSource('/api/stream?clientId=' + encodeURIComponent(clientId));
} catch {
  /* 环境不支持 SSE：退回「手动刷新可见」，不影响其他功能 */
}

/** 防抖状态：AI 连续多个写操作合并成一次刷新 */
let flushTimer = null;
let dirtyCount = 0;
let failures = 0; // 连续刷新失败次数：服务重启期间有限重试，超过就放弃并提示
let pendingCompose = null;
let applyingCompose = false;
let pageRevision = 0;
let lastAiOp = '';

/** 用户是否正在拖节点 / 拖连线 / 平移——此刻刷新会打断操作，稍后再试 */
function isInteracting() {
  return !!(state.dragBox || state.dragNode || state.dragSeg || state.dragLabel || state.dragStart || state.panning || state.marquee);
}

function scheduleReload() {
  dirtyCount++;
  if (flushTimer) return;
  flushTimer = setTimeout(flushReload, 400);
}

async function flushReload() {
  flushTimer = null;
  if (!dirtyCount || applyingCompose) return;
  if (reviewTransition()) return;
  if (state.view?.comparison && !pendingCompose) { dirtyCount = 0; return; }
  if (state.at > 0) {
    // 回看历史：画面是过去的重放，不能就地刷新，改完的量记在提示里
    dirtyCount = 0;
    markReviewUpdated();
    void reloadTimeline();
    return;
  }
  // 用户刚触发的改动还在取图：这时换画面会让那次请求作废，改动就没了
  const busy = !!hooks.canvasBusy?.();
  if (busy || isInteracting() || (pendingCompose && restoring)) {
    flushTimer = setTimeout(flushReload, busy ? 100 : 500); // 忙等拖拽结束，dirtyCount 保留
    return;
  }
  const n = dirtyCount;
  dirtyCount = 0;
  const compose = pendingCompose;
  let placedRevision;
  pendingCompose = null;
  try {
    if (compose && compose.page.projectId === state.view?.projectId &&
        (compose.page.comparisonId ?? null) === (state.view?.comparison?.id ?? null)) {
      const { reason } = compose;
      applyingCompose = true;
      // 在途的存档有了结果，才知道 AI 是在哪一版画布上改的
      await pendingSave?.catch(() => {});
      const page = mergedPage(compose.page, currentViewScope());
      const prevNodes = state.view?.nodes || [];
      const prevIds = new Set(prevNodes.map((node) => node.id));
      const prevEdges = new Set((state.view?.edges || []).map(edgeKey));
      // loadView 成功后才安装新范围，并用旧范围生成画布的返回记录。
      clearApiReadCache();
      const view = await hooks.loadView(page.roots, {
        nav: true, step: { key: 'step.assistant' }, incremental: true, expansions: page.expansions || [],
        up: page.up ?? 0, down: page.down ?? 0, group: page.group, groupMode: page.groupMode, empty: !!page.empty,
        vars: page.vars || [], hiddenVars: page.hiddenVars || [], omitted: page.omitted || [], memberIds: page.memberIds, ...pageOwner(page, compose.bookmark), created: compose.created,
      });
      if (page.revision <= pageRevision) return; // 等待加载期间，撤销可能已安装更新的页面。
      if (!view) throw new Error(t('live.composeFailed'));
      pageRevision = page.revision;
      placedRevision = page.revision;
      lastPage = compose.page; // 服务端现在是 AI 改完的样子；不记下来，马上撤销时会把 AI 加的当成用户加的留着
      const picked = view.nodes.find((node) => node.id === (state.selected || page.selected));
      if (picked) applySelection(state, { node: picked.id, group: picked.group });
      else dropObjectSelection(state);
      const nextIds = new Set(view.nodes.map((node) => node.id));
      const addedNodes = view.nodes.filter((node) => !prevIds.has(node.id));
      const addedEdges = view.edges.filter((edge) => !prevEdges.has(edgeKey(edge)));
      const removedNodes = prevNodes.filter((node) => !nextIds.has(node.id));
      renderVars();
      renderLabelPanel();
      rememberAdded(view, addedNodes);
      if (addedNodes.length || addedEdges.length) {
        pulseAdded(addedNodes, addedEdges, { highlightMs: 6500, rippleMs: 1600 });
      } else {
        draw();
      }
      renderDetail(state.selected).catch(() => {});
      const formatNames = (list) => {
        const names = list.map((n) => n.name || String(n.id).split('::').pop()).filter(Boolean);
        if (!names.length) return '';
        const shown = names.slice(0, 4).join('、');
        return names.length > 4 ? `${shown} 等 ${names.length} 个` : shown;
      };
      const diffParts = [];
      if (addedNodes.length) diffParts.push(`+${addedNodes.length}（${formatNames(addedNodes)}）`);
      if (removedNodes.length) diffParts.push(`-${removedNodes.length}（${formatNames(removedNodes)}）`);
      const summaryText = diffParts.length
        ? `${t('live.composed')}：${diffParts.join('，')}${reason ? ` · ${reason}` : ''}`
        : [t('live.composed'), reason].filter(Boolean).join(' · ');
      toast(summaryText, {
        duration: diffParts.length ? 5500 : 2800,
        ...(addedNodes.length ? {
          actionLabel: t('layout.locateAdded'),
          onAction: () => { if (state.view === view) locateRecent(); },
        } : {}),
      });
    } else {
      clearApiReadCache();
      await hooks.reloadKeepCam({ aiLayout: lastAiOp === 'layout.save', aiReset: lastAiOp === 'layout.clear' });
      toast(n > 1 ? t('live.edits', { n }) : lastAiOp === 'layout.save' ? t('layout.aiArranged') : lastAiOp === 'layout.clear' ? t('layout.aiReset') : t('live.updated'));
    }
    failures = 0;
    void loadStats().catch(() => {});
    void reloadTimeline(); // 时间轴面板开着时同步新事件
  } catch {
    if (compose && compose.page.revision <= pageRevision) return;
    // 刷新失败（服务重启中等）：稍后重试，连续失败则放弃并提示手动刷新
    failures++;
    if (failures <= 3) {
      dirtyCount += n;
      pendingCompose ??= compose;
      if (!flushTimer) flushTimer = setTimeout(flushReload, 2000);
    } else {
      toast(t('live.refreshFailed'));
    }
  } finally {
    applyingCompose = false;
    if (placedRevision && !failures && placedRevision === pageRevision) {
      // 只在刚装上本次组图时标记自动补位；定时存档、拖动和普通操作一律不带此标记。
      savePage(true, placedRevision).catch(() => {});
    }
    if (dirtyCount && !flushTimer) flushTimer = setTimeout(flushReload, 400);
  }
}

if (es) {
  es.addEventListener('open', async () => {
    // SSE 无事件重放，重连时检查断线期间是否有新版画布。
    if (restoring || !state.view?.projectId) return;
    try {
      const { page, bookmark, project, comparisonId } = await api.savedPage();
      const sameProject = project?.id === state.view?.projectId;
      if (project && (!sameProject || comparisonId !== (state.view?.comparison?.id ?? null))) {
        if (state.at || reviewTransition()) markReviewUpdated(true);
        else {
          closeModal();
          await hooks.reloadAll({ preserveAiChat: sameProject });
        }
      } else {
        if (page?.projectId === state.view?.projectId && page.revision > pageRevision &&
            page.revision > (pendingCompose?.page.revision ?? 0)) {
          pendingCompose = { page, bookmark };
          scheduleReload();
        }
        await recheckBinding();
      }
    } catch { /* 页面上报仍可重试 */ }
  });
  es.addEventListener('change', (ev) => {
    let m = null;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!m) return;
    if (m.op === 'git.changed') {
      notifyGitChanged(m);
      return;
    }
    if (m.op === 'project.switch') {
      if (m.clientId === clientId) return;
      if ((state.at || reviewTransition()) && m.actor === 'ai') {
        markReviewUpdated(true);
        return;
      }
      dirtyCount = 0;
      pendingCompose = null;
      const preserveAiChat = m.chatClientId === clientId && m.projectId === state.view?.projectId;
      closeModal();
      hooks.reloadAll({ preserveAiChat }).then(() => syncProjectLabel()).catch(() => toast(t('live.projectRefreshFailed')));
      toast(t('live.projectSwitched', { project: m.project || '' }));
      return;
    }
    const projectId = m.projectId ?? m.page?.projectId;
    if (projectId != null && projectId !== state.view?.projectId) return;
    if (m.op === 'variants.active') {
      if (m.clientId !== clientId) void refreshVariants().catch(error => console.warn(error));
      return;
    }
    if (m.op.startsWith('bookmark.')) {
      // AI 工具的请求来自同一个窗口，但没有执行书签面板的本地更新。
      if (m.actor !== 'ai' && m.clientId === clientId) return;
      syncReviewBookmark(m.bookmark ?? { id: m.bookmarkId });
      if (m.bookmark && state.activeBookmark?.id === m.bookmark.id) {
        installBinding(bookmarkMetadata(state.activeBookmark, m.bookmark, m.op === 'bookmark.rename'), { remote: true });
      } else if (m.op === 'bookmark.delete' && state.activeBookmark?.id === m.bookmarkId) {
        installBinding(null, { remote: true, deleted: true });
      }
      reloadBookmarks();
      void reloadTimeline();
      if (m.actor === 'ai' && (state.at || reviewTransition())) markReviewUpdated();
      return;
    }
    // 在别处恢复了历史：本窗口的画布已经不是最近画布，不等下一次存档被拒绝就说明
    if (m.op === 'restore_point' && m.revision > pageRevision && m.clientId !== clientId) {
      if (state.at || reviewTransition()) markReviewUpdated(false, 'live.reviewRestored');
      else pageRefused(m.revision);
    }
    if (m.actor !== 'ai') return;
    if (m.op === 'view.compose' && m.page) {
      if (m.page.revision <= Math.max(pageRevision, pendingCompose?.page.revision ?? 0)) return;
      pendingCompose = m;
    }
    lastAiOp = m.op || '';
    if (state.at || reviewTransition()) markReviewUpdated();
    scheduleReload();
  });
  es.addEventListener('canvas_overlay', (ev) => {
    let m = null;
    try { m = JSON.parse(ev.data || '{}'); } catch { return; }
    if (!m || m.projectId == null || m.projectId !== state.view?.projectId ||
        (m.sessionRevision != null && m.sessionRevision !== state.view.sessionRevision)) return;
    if (m.action === 'clear') {
      setAiOverlay(null);
      return;
    }
    setAiOverlay({
      action: m.action || 'spotlight',
      nodeIds: Array.isArray(m.nodeIds) ? m.nodeIds.filter(Boolean) : [],
      edgeKeys: Array.isArray(m.edgeKeys) ? m.edgeKeys.filter(Boolean) : [],
      title: typeof m.title === 'string' ? m.title : '',
      updatedAt: Date.now(),
    }, state.presentation, { paint: false });
    if (m.focus && state.view && state.aiOverlay.nodeIds.length) {
      const hit = new Set(state.aiOverlay.nodeIds);
      const matched = (state.view.nodes || []).filter((n) => hit.has(n.id));
      if (matched.length) {
        const minX = Math.min(...matched.map((n) => n.x));
        const minY = Math.min(...matched.map((n) => n.y));
        const maxX = Math.max(...matched.map((n) => n.x + n.w));
        const maxY = Math.max(...matched.map((n) => n.y + n.h));
        focusBox({ x: minX, y: minY, w: maxX - minX, h: maxY - minY });
        return;
      }
    }
    draw({ geometryUnchanged: true });
  });
  // 断线由浏览器按服务端给的 retry 间隔自动重连，无需处理 onerror
}

// ---------------- 页面状态上报（cg_page 的数据源）----------------

/** 视图状态的指纹：变化才上报，避免空转打接口 */
let lastSig = '';
/** 服务端手里本窗口的最近画布，AI 是在它上面改的 */
let lastPage = null;
let restoring = true;
/** 正在换上撤销后的画布：版本号已经是新的，屏幕上还是旧的，这时存档会把撤销盖掉。 */
let settling = 0;
let restoreId = 0;
let pendingSave;
let queuedPage;
let reportingSig;

export function acceptRestoredRevision(revision) {
  pageRevision = revision ?? pageRevision;
  if (pendingCompose && pendingCompose.page.projectId === state.view?.projectId && pendingCompose.page.revision <= pageRevision) {
    pendingCompose = null;
  }
}

/** 本窗口的画布不再是最近画布：说明原因，把没保存的改动存成草稿，由用户决定何时换过去。 */
let refusedAt = 0;
function pageRefused(revision) {
  const keep = () => { const canvas = leavingCanvas(); if (canvas.unsaved) { leaveCanvas(canvas); void sendDrafts().catch(() => {}); } };
  if (refusedAt === revision) { keep(); return; }
  refusedAt = revision;
  const projectId = state.view.projectId;
  // AI 组图时存档总比推送早到一步，等它装上画布就没有分歧了；换了工程就与它无关。
  setTimeout(() => {
    const settled = pageRevision >= revision || pendingCompose || applyingCompose;
    if (settled || state.view?.projectId !== projectId || state.at || state.view?.comparison) { refusedAt = 0; return; }
    keep();
    toast(t('live.pageRefused'), { duration: 12000, actionLabel: t('live.loadLatest'),
      onAction: () => { hideToast(); hooks.reloadAll({ preserveAiChat: true }).catch(() => toast(t('live.refreshFailed'))); } });
  }, 1500);
}

/** 服务端的画布比本窗口见过的新：AI 改过图，或在别处恢复过历史。 */
export const isNewerPage = (page) => (page?.revision ?? 0) > pageRevision;

/**
 * 装上服务端那份画布时给 loadView 的归属。就是屏幕上这一份时返回空，即只是范围变了，绑定沿用本窗口
 * 已确认的版本；是另一份就连同它的绑定和编号一起换上，屏幕上没保存的改动会存成草稿。
 * 脚本写的画布没有编号，只能看是不是同一个书签。
 */
export function pageOwner(page, bookmark) {
  const binding = checkBinding(page.activeBookmark, bookmark, scopeFingerprint(page));
  const same = page.canvas ? isOnScreen(page.canvas) : binding?.id === state.activeBookmark?.id;
  return same ? {} : { binding, canvas: page.canvas };
}

/** 服务端把屏幕上这份画布改了：用户在它没看到的这段时间里又改过的，和它的增减合在一起。mine 是用户现在的范围。 */
export const mergedPage = (page, mine) => (lastPage && isOnScreen(page.canvas)
  ? { ...page, ...mergeScope(lastPage, mine, page) } : page);

// AI 撤销已在服务端提交。以最新保存范围刷新，保留本窗口的镜头、书签和回看位置。
export async function refreshAfterAiUndo({ canvasChanged, scopeChanged, eventId }, projectId) {
  void reloadTimeline();
  if (!canvasChanged || state.view?.projectId !== projectId || state.view?.comparison) return;
  if (state.at || reviewTransition()) { markReviewUpdated(); return; }
  let view;
  if (scopeChanged) {
    const latest = await api.savedPage();
    if (latest.ok === false) throw new Error(latest.error);
    if (state.view?.projectId !== projectId || latest.project?.id !== projectId || latest.comparisonId) return;
    if (state.at || reviewTransition()) { markReviewUpdated(); return; }
    if (!latest.page) throw new Error(t('app.viewFailed'));
    const page = mergedPage(latest.page, currentViewScope());
    const seen = pageRevision, undone = Math.max(eventId, page.revision);
    acceptRestoredRevision(undone);
    settling++;
    try {
      view = await hooks.loadView(page.roots, { ...page, omitted: page.omitted || [], memberIds: page.memberIds, nav: false, incremental: true, keepViewport: true,
        ...pageOwner(page, latest.bookmark), discard: true, aiReset: !page.positions?.length });
    } finally {
      settling--;
      // 没换上就还算旧版本：之后的存档不会盖掉撤销，重新连上时会再取一次
      if (!view && pageRevision === undone) pageRevision = seen;
    }
    if (view) lastPage = latest.page;
  } else {
    view = await hooks.reloadKeepCam({ keepViewport: true });
  }
  if (!view && state.view?.projectId === projectId && !state.at) throw new Error(t('app.viewFailed'));
  void loadStats().catch(() => {});
}

/** 草稿存不下时说一次：是哪一份、为什么、怎么回去；存下了也说一声。重试由定时存档带着做。 */
let draftStuck = false;
async function sendDrafts() {
  const draft = unsentDraft();
  try {
    await flushDrafts();
    if (draftStuck) toast(t('bookmark.draftStored'));
    draftStuck = false;
  } catch (error) {
    if (!draft || error.status === 409) throw error; // 只是多余的还没删掉，或正在切工程，不用惊动用户
    const reason = error instanceof TypeError ? t('live.offline') : /locked|busy/i.test(error.message) ? t('live.storeBusy') : error.message;
    if (!draftStuck) toast(t('bookmark.draftWaiting', { name: draft.name || t('bookmark.unnamed'), error: reason }), { duration: 12000,
      actionLabel: t('bookmark.draftReturn'), onAction: () => { hideToast(); hooks.reopenDraft(draft.canvas)?.catch((failure) => toast(failure.message)); } });
    draftStuck = true;
    throw error;
  }
}

// 廉价状态签名：定时轮询未发生变化时跳过 captureGeometry / currentViewScope / JSON.stringify
let lastCheapSig = '';
let lastCheapView = null;
function cheapPageSig(placedRevision) {
  const v = state.view;
  const bm = state.activeBookmark;
  const s = state.selected || '';
  const se = state.selectedEdge;
  const cb = state.ctxBox;
  return [
    v.projectId, v.comparison?.id ?? '', v.sessionRevision ?? '', pageRevision, placedRevision ?? '',
    v.empty ? 1 : 0, v.keepPositions ? 1 : 0, v.nodes?.length || 0, v.edges?.length || 0,
    state.roots.length, state.roots[0] || '', state.expansions?.length || 0,
    state.up, state.down, state.group ? 1 : 0, state.groupMode,
    state.vars.size, state.hiddenVars.size, state.omitted.length, state.memberIds?.length ?? -1,
    bm?.id ?? '', bm?.revision ?? '', bm?.baseFingerprint ?? '',
    s, se ? `${se.from}->${se.to}:${se.line}` : '',
    cb ? `${cb.kind}:${cb.id}:${cb.path || ''}:${cb.of || ''}` : '',
    cam.x, cam.y, cam.k, state.at, state.canvas?.id ?? '',
  ].join('|');
}

/** 串行写入，退出时等待最后一次选择落盘，避免旧请求覆盖新状态。没送出的草稿排在前面，存下之前旧画布不能被盖掉。 */
export function savePage(force = false, placedRevision) {
  if (hasUnsentDrafts() && !pendingSave) queueSave();
  if (restoring || settling || reviewTransition() || applyingCompose || (pendingCompose && !state.at) || !state.view?.projectId ||
      (!state.at && state.view.reviewSnapshot !== undefined) ||
      (!state.view.empty && !hasContent()) ||
      (!force && isInteracting())) return pendingSave ?? Promise.resolve();
  const cheapSig = cheapPageSig(placedRevision);
  if (!force && !hasUnsentDrafts() && state.view === lastCheapView && cheapSig === lastCheapSig) {
    return pendingSave ?? Promise.resolve();
  }
  const scope = currentViewScope();
  const page = {
    projectId: state.view.projectId,
    comparisonId: state.view.comparison?.id ?? null,
    revision: pageRevision,
    roots: state.roots,
    expansions: state.expansions,
    positions: scope.positions,
    manualGeometry: captureGeometry(state.view),
    placedRevision,
    empty: !state.roots.length && !state.expansions.length,
    up: state.up,
    down: state.down,
    group: state.group,
    groupMode: state.groupMode,
    vars: [...state.vars],
    hiddenVars: [...state.hiddenVars],
    omitted: [...state.omitted],
    ...(state.memberIds && { memberIds: [...state.memberIds] }),
    activeBookmark: state.activeBookmark && { ...state.activeBookmark, remote: undefined },
    selected: state.selected,
    selectedEdge: state.selectedEdge ? edgeKey(state.selectedEdge) : null,
    // 有选中的函数时范围就是它的文件，不必另记来源。
    ctxBox: state.selected && state.ctxBox ? { kind: state.ctxBox.kind, id: state.ctxBox.id, path: state.ctxBox.path } : state.ctxBox,
    cam: { ...cam },
    at: state.at,
    ...canvasFields(),
    unsaved: !state.at && isUnsaved(scope),
  };
  lastCheapView = state.view;
  lastCheapSig = cheapSig;
  const sig = JSON.stringify(page);
  if (sig !== queuedPage?.sig && (queuedPage || sig !== (reportingSig ?? lastSig))) queuedPage = { page, sig };
  if (!pendingSave && queuedPage) queueSave();
  return pendingSave ?? Promise.resolve();
}

function queueSave() {
  pendingSave = Promise.resolve().then(async () => {
    do {
      const next = queuedPage;
      queuedPage = null;
      reportingSig = next?.sig;
      try {
        if (hasUnsentDrafts()) await sendDrafts();
        if (!next || next.sig === lastSig) continue;
        const result = await api.reportPage(next.page);
        if (result?.code === 'stale') pageRefused(result.revision);
        if (!result?.ok) throw new Error(result?.error || t('live.saveFailed'));
        lastSig = next.sig;
        if (!next.page.at) lastPage = next.page;
      } catch (error) {
        if (!queuedPage) throw error;
      }
    } while (queuedPage);
  }).finally(() => { pendingSave = null; reportingSig = null; });
}
hooks.savePage = () => savePage(true).catch(() => {});
setInterval(() => {
  if ((pendingCompose || dirtyCount) && !state.at && !reviewTransition() && !flushTimer && !applyingCompose) {
    dirtyCount ||= 1;
    flushTimer = setTimeout(flushReload, 400);
  }
  savePage().catch(() => {});
}, 800);

/** 显式链接优先；没有入口参数时恢复当前工程上次关闭前的选择。 */
export async function restorePage({ root = null, isCurrent = () => true } = {}) {
  const id = ++restoreId;
  restoring = true;
  let started = false;
  let view;
  const superseded = () => id !== restoreId || !isCurrent(started);
  try {
    if (superseded()) return { status: 'superseded' };
    let stored = null, bookmark = null;
    try { ({ page: stored, bookmark } = await api.savedPage()); } catch { /* 首次打开或服务暂不可用，走默认入口。 */ }
    if (superseded()) return { status: 'superseded' };
    pageRevision = stored?.revision ?? 0;
    lastPage = stored;
    const saved = root ? null : stored;
    if (saved) {
      const groupMode = saved.groupMode ?? (saved.group === false ? 'flat' : 'file');
      Object.assign(state, { up: saved.up, down: saved.down, groupMode, group: usesGroups(groupMode) });
      state.vars = new Set(saved.vars || []);
      state.hiddenVars = new Set(saved.hiddenVars || []);
    }
    let empty = !!saved && (saved.empty || (!saved.roots?.length && !saved.expansions?.length));
    if (!root && !saved) {
      const project = await api.project().catch(() => null);
      if (superseded()) return { status: 'superseded' };
      empty = !project?.focusFile && !project?.comparison;
    }
    started = true;
    view = await hooks.loadView(empty ? [] : root || saved?.roots || null,
      { nav: false, empty, positions: saved?.positions, manualGeometry: saved?.manualGeometry, omitted: saved?.omitted || [], memberIds: saved?.memberIds, expansions: empty ? [] : saved?.expansions || [], restore: true, canvas: saved?.canvas, savedCam: saved?.cam,
        browsed: saved?.unsaved === false && !saved.activeBookmark,
        binding: saved ? checkBinding(saved.activeBookmark, bookmark, scopeFingerprint(saved)) : null });
    if (superseded()) return { status: 'superseded' };
    if (!view || view.error || !Array.isArray(view.nodes)) {
      return { status: 'error', error: view?.error || t('app.noView') };
    }
    // 比较进行中刷新页面：saved page 为空、通常也没有 root 参数，服务端按 COMPARISON.roots 零层出图，
    // 但启动时从 uiPrefs 恢复的非零层数还留在 state 里，之后的重载（勾变量/换分组）会把未选节点拉回图。
    // 这里把生效层数归零并同步控件；只动本次会话，不回写 uiPrefs 里的普通偏好。
    if (state.view?.comparison && !saved?.comparisonId) {
      state.up = 0; state.down = 0;
    }
    if (saved && state.view === view) {
      restoreSelection(state, saved);
      renderVars();
      void renderDetail(state.selected).catch((error) => console.warn(t('common.detailError'), error));
      renderLabelPanel();
      draw();
      if (saved.activeBookmark && !bookmark) notifyDeleted(saved.activeBookmark);
    }
  } catch (error) {
    if (superseded()) return { status: 'superseded' };
    return { status: 'error', error: error?.message || t('app.noView') };
  } finally {
    if (id === restoreId) restoring = false;
  }
  await savePage(true).catch(() => {});
  if (superseded()) return { status: 'superseded' };
  return { status: view.nodes.length ? 'ok' : 'empty' };
}

// ---------------- 轻量提示条 ----------------
// 这个界面没有 toast 系统（见 bookmarks.js 的先例），临时提示就地造一个

let toastEl = null;
let toastTimer = null;
let toastCanvasOnly = false;

function hideToast() {
  if (toastEl) Object.assign(toastEl.style, { opacity: '0', pointerEvents: 'none' });
}
const notifyDeleted = ({ name }) => toast(t('bookmark.deletedElsewhere', { name }), { duration: 6000 });
window.addEventListener('cg:bookmark-changed', ({ detail }) => {
  if (toastCanvasOnly) hideToast();
  if (detail.remote && detail.prev && !detail.bookmark) notifyDeleted(detail.prev);
});
document.addEventListener('cg:project-changed', () => { if (toastCanvasOnly) hideToast(); });
// 提示里的操作针对的是最新画布，进入回看后就点不得了。
document.addEventListener('cg:review-mode', () => { if (state.at) hideToast(); });

/** canvasOnly：操作只对当时的画布有效，画布一换（或改了归属）就收起来，免得按到别的画布上。 */
export function toast(text, { duration = 2600, actionLabel = '', onAction = null, canvasOnly = false } = {}) {
  toastCanvasOnly = canvasOnly;
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.setAttribute('role', 'status');
    toastEl.style.cssText =
      'position:fixed;left:50%;bottom:56px;transform:translateX(-50%);' +
      // left:50% 会让可用宽度只剩半个窗口，窄窗口里文字挤成一列，所以宽度按内容定
      'display:inline-flex;align-items:center;gap:10px;box-sizing:border-box;width:max-content;max-width:min(680px,calc(100vw - 32px));' +
      'padding:8px 14px;border-radius:9px;background:rgba(28,33,44,.94);color:#fff;' +
      'font:13px/1.4 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;' +
      'box-shadow:0 6px 20px rgba(0,0,0,.28);opacity:0;pointer-events:none;' +
      'transition:opacity .25s;z-index:1200;';
    document.body.appendChild(toastEl);
  }
  toastEl.replaceChildren();
  const msg = document.createElement('span');
  msg.textContent = text;
  toastEl.appendChild(msg);
  if (actionLabel && typeof onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = actionLabel;
    btn.style.cssText =
      'padding:2px 9px;border-radius:6px;border:1px solid rgba(255,255,255,.32);' +
      'background:rgba(2,132,199,.9);color:#fff;font-size:12px;cursor:pointer;flex-shrink:0;';
    btn.addEventListener('click', () => onAction());
    toastEl.appendChild(btn);
    toastEl.style.pointerEvents = 'auto';
  } else {
    toastEl.style.pointerEvents = 'none';
  }
  toastEl.style.opacity = '1';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, duration);
}
