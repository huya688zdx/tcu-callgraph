/**
 * 撤回 / 重做 + 手工关系存档
 */
import { state, nodeById, edgeKey } from './state.js';
import { api } from './api.js';
import { hooks } from './hooks.js';
import { draw, pulseAdded } from './render.js';
import { rerouteScope } from './geometry.js';
import { dropObjectSelection } from './selection-state.js';
const history = { stack: [], idx: -1, limit: 60, frozen: false };
let labelWrites = Promise.resolve();

/** 手工关系按入口集合和分组方式存档。 */
const layoutRootKey = () => state.roots.join('+') || state.root || '';

function snapshotView() {
  const v = state.view;
  if (!v) return null;
  return JSON.stringify({
    nodes: v.nodes.map((n) => ({
      id: n.id,
      x: n.x,
      y: n.y,
      w: n.w,
      h: n.h,
      group: n.group,
      name: n.name,
      displayName: n.displayName,
      variant: n.variant,
      place: n.place, callLevel: n.callLevel, levelCallers: n.levelCallers,
      nameMode: n.nameMode,
      nameModeOverride: n.nameModeOverride,
      headerSymbol: n.headerSymbol,
      targetNames: n.targetNames,
      targetIds: n.targetIds,
      raw: n.raw,
      macroParams: n.macroParams,
      file: n.file,
      line: n.line,
      color: n.color,
      note: n.note,
      external: n.external,
      manual: n.manual,
      // 语义字段必须一起快照：否则 undo 后变量节点会变回函数（kind 丢失）、
      // 变更分类颜色全部回落成「既存」
      kind: n.kind,
      change: n.change,
      typeText: n.typeText,
      tag: n.tag,
    })),
    edges: v.edges.map((e) => ({
      from: e.from,
      to: e.to,
      callee: e.callee,
      kind: e.kind,
      line: e.line,
      via: e.via,
      variants: e.variants,
      variantBasis: e.variantBasis,
      missingVariants: e.missingVariants,
      resolution: e.resolution,
      siteId: e.siteId, levelBack: e.levelBack, levelEvidence: e.levelEvidence,
      callNumbers: e.callNumbers,
      calls: e.calls,
      cond: e.cond,
      manual: e.manual,
      fromSide: e.fromSide,
      toSide: e.toSide,
      custom: e.custom,
      points: e.points,
      change: e.change,
      // 连线标签挂在边上：撤销时连标签一起回退，画布才不会和存档打架
      //（一线多条，整组快照）
      labels: e.labels || null,
    })),
    groups: v.groups || null,
    containers: v.containers || null,
    keepPositions: v.keepPositions, savedPositions: v.savedPositions,
    width: v.width,
    height: v.height,
  });
}

function pushHistory() {
  if (history.frozen || !state.view || state.view.comparison) return;
  const snap = snapshotView();
  if (!snap) return;
  if (history.idx >= 0 && history.stack[history.idx] === snap) return;
  history.stack = history.stack.slice(0, history.idx + 1);
  history.stack.push(snap);
  if (history.stack.length > history.limit) history.stack.shift();
  history.idx = history.stack.length - 1;
  document.dispatchEvent(new Event('cg:history'));
}

/** 后台精修换上更好的折线后，更新这次操作的记录，不另算一步。current 为操作完成时的 history 位置和内容。 */
function amendHistory(current) {
  if (history.stack[history.idx] !== current) return;
  history.stack[history.idx] = snapshotView();
}
const latestHistory = () => history.stack[history.idx];

function applySnapshot(str) {
  if (state.view?.comparison) return;
  const s = JSON.parse(str);
  const v = state.view;
  if (!v) return;
  // 标签是「改了就落库」的，
  // 所以撤销时必须把标签差异也写回服务端，否则画布回退了、库里还是新值，
  // 刷新一下又变回来——看起来像撤销没生效。
  const before = new Map(v.edges.map((e) => [edgeKey(e), JSON.stringify(e.labels || null)]));
  const previousManual = collectManual();
  const beforeNames = new Map(v.nodes.filter((n) => n.headerSymbol).map((n) => [n.id, n.nameModeOverride || null]));
  v.keepPositions = s.keepPositions;
  v.savedPositions = s.savedPositions;
  v.nodes = s.nodes;
  for (const n of v.nodes) if (n.headerSymbol) {
    n.nameMode = n.nameModeOverride || v.macroNameMode || 'alias';
    n.displayName = n.nameMode === 'target' ? n.targetNames.join(' / ') : n.name;
  }
  v.edges = s.edges.map((e) => ({ ...e }));
  if (s.groups) v.groups = s.groups;
  if (s.containers) v.containers = s.containers;
  if (Number.isFinite(s.width)) v.width = s.width;
  if (Number.isFinite(s.height)) v.height = s.height;
  state.flash = null;
  dropObjectSelection(state);
  state.hover = state.hoverEdges = null;
  draw();
  hooks.renderDetail?.(null);
  persistLabelDiff(before);
  for (const n of v.nodes) if (n.headerSymbol && beforeNames.has(n.id) && beforeNames.get(n.id) !== (n.nameModeOverride || null)) {
    const patch = { nodeId: n.id, projectId: v.projectId, data: { nameMode: n.nameModeOverride || null } };
    labelWrites = labelWrites.then(() => api.overlay(patch)).catch((err) => console.warn('[撤销] 名称写回失败：', err));
  }
  const currentManual = new Set(collectManual().map((e) => edgeKey({ ...e, line: 0 })));
  const visible = new Set(s.nodes.map((n) => n.id));
  const removeManual = previousManual.filter((e) => visible.has(e.from) && visible.has(e.to) &&
    !currentManual.has(edgeKey({ ...e, line: 0 })));
  saveLayout({ removeManual });
  hooks.syncBookmarkBadge?.();
  hooks.savePage?.();
}

/** 把快照恢复后与恢复前的标签差异逐边写回；失败只打日志，不打断撤销流程 */
function persistLabelDiff(before) {
  const v = state.view;
  if (!v) return;
  const changed = v.edges.filter((e) => {
    const key = edgeKey(e);
    return before.has(key) && before.get(key) !== JSON.stringify(e.labels || null);
  });
  if (!changed.length) return;
  const projectId = v.projectId;
  const changes = changed.map((e) => ({ edgeKey: edgeKey(e), data: { labels: structuredClone(e.labels || null) }, projectId }));
  labelWrites = labelWrites.then(async () => {
    for (const patch of changes) {
      try {
        const r = await api.overlay(patch);
        // 回看模式（state.at > 0）会拦写操作，这不是错误，安静跳过
        if (r && r.ok === false && r.error !== 'review-mode') console.warn('[撤销] 标签写回被拒：', r.error);
      } catch (err) {
        console.warn('[撤销] 标签写回失败：', err);
      }
    }
  });
}

function undo() {
  if (state.view?.comparison) return false;
  if (history.idx <= 0) return false;
  history.idx--;
  history.frozen = true;
  applySnapshot(history.stack[history.idx]);
  history.frozen = false;
  return true;
}

function redo() {
  if (state.view?.comparison) return false;
  if (history.idx >= history.stack.length - 1) return false;
  history.idx++;
  history.frozen = true;
  applySnapshot(history.stack[history.idx]);
  history.frozen = false;
  return true;
}

async function saveLayout(patch = {}) {
  if (state.view?.comparison) return;
  await api.layout({
    root: layoutRootKey(),
    addManual: collectManual(),
    mode: state.group ? 'group' : 'flat',
    ...patch,
  });
}

function collectManual() {
  return state.view.edges.filter((e) => e.manual).map((e) => ({ from: e.from, to: e.to }));
}

async function addManualEdge(from, to) {
  if (state.view?.comparison) return;
  const a = nodeById(from);
  const b = nodeById(to);
  if (!a || !b || from === to) return;
  // 若两端之间已有行号 0 的手工边或变量读写边，直接选中已有边，避免键冲突。
  const existing = state.view.edges.find((ed) => ed.from === from && ed.to === to && (ed.manual || ed.line === 0));
  if (existing) {
    hooks.selectEdge?.(existing);
    return;
  }
  const e = {
    from,
    to,
    callee: b.name,
    kind: 'manual',
    line: 0,
    via: '手动',
    manual: true,
  };
  state.view.edges.push(e);
  rerouteScope([e]); // 由共享路由器布线
  pulseAdded([], [e]);
  pushHistory();
  await api.layout({
    root: layoutRootKey(),
    addManual: [{ from, to }],
    mode: state.group ? 'group' : 'flat',
  });
}
export {
  history,
  snapshotView,
  pushHistory,
  amendHistory,
  latestHistory,
  applySnapshot,
  undo,
  redo,
  saveLayout,
  collectManual,
  addManualEdge,
};
