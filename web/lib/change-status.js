import { t } from '../i18n.js';
import { state, edgeKey, esc } from './state.js';
import { api } from './api.js';
import { hooks } from './hooks.js';
import { draw } from './render.js';
import { improveEdgeRoutes } from '/core/route-board.js';
import { pushHistory } from './history.js';

const STATUS_KEYS = { existing: 'status.existing', modified: 'status.modified', added: 'status.added', deleted: 'status.deleted' };
export const EDGE_STATUS_KEYS = { existing: 'edgeState.existing', added: 'edgeState.added', deleted: 'edgeState.deleted' };
export const statusLabel = value => t(STATUS_KEYS[value] || STATUS_KEYS.existing);
export const statusKey = (edge) => edge.comparisonKey || edgeKey(edge);
let writes = Promise.resolve();

export function statusOptions(change, detected = null, isEdge = false) {
  const keys = isEdge ? EDGE_STATUS_KEYS : STATUS_KEYS;
  // 兼容已标为“修改”的比较关系，保留其显示值，新的标注和右键菜单统一为三态。
  const legacy = isEdge && change === 'modified' ? `<option value="modified" disabled selected>${statusLabel(change)}</option>` : '';
  return (detected ? `<option value="auto" ${change === 'auto' ? 'selected' : ''}>${t('compare.autoStatus', { status: t(keys[detected] || STATUS_KEYS[detected]) })}</option>` : '') +
    legacy + Object.entries(keys)
      .map(([value, label]) => `<option value="${value}" ${change === value ? 'selected' : ''}>${t(label)}</option>`).join('');
}

export function statusControl(target, isEdge = false) {
  const comparing = !!state.view?.comparison;
  const value = comparing && target.statusSource !== 'manual' ? 'auto' : target.change || 'existing';
  return `<label class="detail-meta">${t('status.title')} <select data-change-status ${state.at > 0 || window.__EXPORT ? 'disabled' : ''}>
    ${statusOptions(value, comparing ? target.detectedChange || target.change || 'existing' : null, isEdge)}</select></label>
    ${comparing && target.statusSource === 'manual' ? `<span class="compare-badge context">${t('compare.statusManual')}</span>` : ''}`;
}

export async function setStatus(target, value, isEdge = false) {
  if (!state.view || state.at > 0) return { ok: false, error: t('compare.statusReviewBlocked') };
  const view = state.view;
  const comparing = !!view.comparison;
  const change = value === 'auto' ? null : value;
  const key = isEdge ? statusKey(target) : target.id;
  const patch = comparing ? { comparisonId: view.comparison.id, change,
    ...(isEdge ? { edgeId: key } : { nodeId: key }), projectId: view.projectId } : {
    ...(isEdge ? { edgeKey: edgeKey(target) } : { nodeId: key }),
    data: { change, ...(!isEdge ? { color: null } : {}) }, projectId: view.projectId,
  };
  const pending = writes.then(() => comparing ? api.comparisonStatus(patch) : api.overlay(patch));
  writes = pending.catch(() => {});
  const result = await pending;
  if (!result?.ok || state.view !== view) return result;
  const current = isEdge ? (view.edges.includes(target) ? target : view.edges.find((e) => statusKey(e) === key))
    : view.nodes.find((n) => n.id === key);
  if (!current) return result;
  const priorChange = current.change;
  if (comparing) {
    Object.assign(current, { change: result.target.change, detectedChange: result.target.detectedChange, statusSource: result.target.statusSource });
    view.comparison = { ...view.comparison, ...result.comparison };
    hooks.syncComparison(view.comparison);
  } else { current.change = change || 'existing'; if (!isEdge) delete current.color; }
  if (isEdge && current.change !== priorChange) {
    // 换色后不能再借用原来的干线，只给这一条重新择优，其他调用沿用原路径。
    improveEdgeRoutes(view, [current]);
  }
  draw();
  pushHistory({ key: 'step.status' });
  if (!isEdge && state.selected === current.id) hooks.renderDetail(current.id);
  return result;
}

export function bindStatusControl(element, target, isEdge = false, refresh = null) {
  const select = element.querySelector('[data-change-status]');
  select?.addEventListener('change', async () => {
    select.disabled = true;
    try {
      const result = await setStatus(target, select.value, isEdge);
      if (!result?.ok) throw new Error(result?.error || t('compare.statusFailed'));
      refresh?.();
    } catch (error) { alert(error.message || String(error)); }
    finally { select.disabled = state.at > 0 || !!window.__EXPORT; }
  });
}
