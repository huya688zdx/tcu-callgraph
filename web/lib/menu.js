/**
 * 右键菜单：变更分类标记、连线状态、选中
 */
import { state, edgeKey, nodeById, THEME } from './state.js';
import { edgeInk } from './paint.js';
import { hideMenu, showMenu, showMenuSections } from './ctxmenu.js';
import { draw } from './render.js';
import { renderDetail, renderVars, loadVars, revealInTree } from './panels.js';
import { renderLabelPanel } from './label-panel.js';
import { analyseDataflow } from './df.js';
import { findCallOrder } from './call-order.js';
import { showExpansion } from './expand.js';
import { setNodeName } from './node-name.js';
import { hooks } from './hooks.js';
import { setStatus, EDGE_STATUS_KEYS } from './change-status.js';
import { canOpenFlowchart, openFlowchart } from './flowchart.js';
import { removeManualNodePermanently } from './manual-node.js';
import { applySelection } from './selection-state.js';
// ---------------- 右键菜单：标记变更分类 / 连线状态 ----------------

// 色块用 getter 在菜单打开时现读 THEME：样式面板改色后菜单立即跟上
const CHANGE_ITEMS = [
  { value: 'existing', label: 'status.existing', get color() { return THEME.fill.existing; } },
  { value: 'modified', label: 'status.modified', get color() { return THEME.fill.modified; } },
  { value: 'added', label: 'status.added', get color() { return THEME.fill.added; } },
  { value: 'deleted', label: 'status.deleted', get color() { return THEME.fill.deleted; } },
];
export const COMPARISON_ITEMS = [{ value: 'auto', label: 'status.auto' }, ...CHANGE_ITEMS];

function edgeItems(edge) {
  return Object.entries(EDGE_STATUS_KEYS).map(([value, label]) => ({
    value, label, color: edgeInk(edge, value),
  }));
}

/** 函数节点的右键菜单：数据流分析 + 手动连线 + 变更分类 */
export function showNodeMenu(x, y, n, anchor = null) {
  const comparing = Boolean(state.view?.comparison);
  const editable = !comparing && !state.at;
  const sections = [
    ...(n.headerSymbol ? [{ id: 'name', label: 'name.title', items: [
      { value: 'name:default', label: 'name.default', active: !n.nameModeOverride },
      { value: 'name:alias', label: 'name.alias', active: n.nameModeOverride === 'alias' },
      { value: 'name:target', label: 'name.target', active: n.nameModeOverride === 'target' },
    ] }] : []),
    {
      id: 'locate',
      label: 'menu.locate',
      items: [{ value: 'tree:fn', label: 'locate.treeFn' }],
    },
    ...(editable ? [{
      id: 'manualConnect',
      items: [
        { value: 'connect', label: 'manual.connectNode' },
        ...(n.manual ? [{ value: 'deleteManual', label: 'manual.deleteFn' }] : []),
      ],
    }] : []),
    ...(!n.manual ? [{
      id: 'df',
      items: [
        { value: 'expand', label: 'expand.menu' },
        { value: 'df', label: 'menu.dataflow' },
        ...(canOpenFlowchart(n) ? [{ value: 'flowchart', label: 'flowchart.menu' }] : []),
        ...(!comparing ? [{ value: 'callOrder', label: 'callOrder.find' }] : []),
      ],
    }] : []),
    { id: 'change', label: 'status.title', items: (comparing ? COMPARISON_ITEMS : CHANGE_ITEMS).map((it) => ({ ...it,
      active: it.value === (comparing && n.statusSource !== 'manual' ? 'auto' : n.change || 'existing') })) },
  ];
  showMenuSections(x, y, n.displayName || n.name, sections, (v) => {
    if (v.startsWith('name:')) return setNodeName(n, v.slice(5));
    if (v === 'connect') return hooks.startManualLink?.(n);
    if (v === 'deleteManual') return removeManualNodePermanently(n);
    if (v === 'expand') return showExpansion(n);
    if (v === 'tree:fn') return revealInTree('fn', n.id);
    if (v === 'df') return analyseDataflow(n.id);
    if (v === 'flowchart') return openFlowchart(n.id);
    if (v === 'callOrder') return findCallOrder(n.id);
    return setNodeChange(n, v);
  }, anchor);
}

async function setNodeChange(n, change) {
  return setStatus(n, change);
}

async function setEdgeChange(edge, change) {
  const result = await setStatus(edge, change, true);
  if (result?.ok) renderLabelPanel();
  return result;
}

/** 选中函数 / 变量；id 为空时清空点选。面板跟着切换，画布规则见 selection-state.js。 */
function selectNode(id, { moveTarget = null } = {}) {
  const n = id && state.view ? nodeById(id) : null;
  if (moveTarget && id && id === state.selected && !state.selectedEdge && !state.multiSelection && !state.selectedLabel) {
    state.moveTarget = moveTarget;
    draw({ selectionOnly: true });
    return;
  }
  applySelection(state, id ? { node: id, group: n?.group } : null);
  if (moveTarget) state.moveTarget = moveTarget;
  draw({ selectionOnly: true });
  renderDetail(id);
  renderVars();
  if (n?.file && !n.external && !window.__EXPORT) void loadVars();
  renderLabelPanel();
}

export {
  CHANGE_ITEMS,
  edgeItems,
  hideMenu,
  showMenu,
  showMenuSections,
  selectNode,
  setNodeChange,
  setEdgeChange,
};
