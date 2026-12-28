import { usesGroups } from '../../web/lib/layout-mode.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { positionFields, omittedFields, memberFields } from './positions.js';
import { resolveGroupMode } from './store.js';
import { normalizeExpansions } from './expansion.js';

const sortStrings = (arr) => [...new Set((Array.isArray(arr) ? arr : []).filter((v) => typeof v === 'string' && v))].sort();

/**
 * 归一化画布视图作用域（供书签保存、脏状态比较、时间轴 diff 使用）。
 */
export function normalizeViewScope(scope = {}) {
  const s = scope && typeof scope === 'object' ? scope : {};
  const groupMode = resolveGroupMode(s.groupMode, s.group);
  const roots = sortStrings(s.roots);
  const expansions = normalizeExpansions(s.expansions || []);
  const members = memberFields(s.memberIds);
  // 显式入口、局部加入和移出项已单独比较。更新书签时将新增函数写入成员表，不应制造第二份草稿。
  if (members.memberIds) {
    const explicit = new Set([...roots, ...expansions.map(e => e.root)]);
    const omitted = new Set(omittedFields(s.omitted).omitted);
    members.memberIds = members.memberIds.filter(id => !explicit.has(id) && !omitted.has('n:' + id));
  }
  const clampDepth = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(20, Math.trunc(n))) : fallback;
  };
  return {
    ...positionFields(s.positions),
    ...omittedFields(s.omitted),
    ...members,
    roots,
    up: clampDepth(s.up, 1),
    down: clampDepth(s.down, 1),
    group: usesGroups(groupMode),
    groupMode,
    vars: sortStrings(s.vars),
    hiddenVars: sortStrings(s.hiddenVars),
    expansions,
  };
}

/** 旧库里可能有归一化不了的坏书签，当作不同，不能让它挡住别的画布。 */
export function sameViewScope(a, b) {
  try { return isDeepStrictEqual(normalizeViewScope(a), normalizeViewScope(b)); } catch { return false; }
}

/** 计算视图作用域的稳定 SHA-1 指纹，用于判断书签是否有未保存改动。 */
export function viewScopeFingerprint(scope = {}) {
  const norm = normalizeViewScope(scope);
  return createHash('sha1').update(JSON.stringify(norm)).digest('hex');
}

const shortName = (id) => {
  if (typeof id !== 'string') return '';
  if (id.startsWith('var::')) return id.slice(5).split('::').pop();
  return id.split('::').pop();
};

/** 对比前后两个视图作用域，生成可读的结构化变更摘要。 */
export function diffViewScopes(before = {}, after = {}) {
  const prev = normalizeViewScope(before);
  const next = normalizeViewScope(after);
  const prevNodeIds = new Set([...prev.roots, ...prev.expansions.map((e) => e.root)]);
  const nextNodeIds = new Set([...next.roots, ...next.expansions.map((e) => e.root)]);
  const addedNodes = [...nextNodeIds].filter((id) => !prevNodeIds.has(id));
  const removedNodes = [...prevNodeIds].filter((id) => !nextNodeIds.has(id));
  const prevVarSet = new Set(prev.vars);
  const nextVarSet = new Set(next.vars);
  const addedVars = next.vars.filter((v) => !prevVarSet.has(v));
  const removedVars = prev.vars.filter((v) => !nextVarSet.has(v));
  const prevExpMap = new Map(prev.expansions.map((e) => [e.root, `${e.up}:${e.down}`]));
  const nextExpMap = new Map(next.expansions.map((e) => [e.root, `${e.up}:${e.down}`]));
  const expansionDepthChanged =
    [...prevExpMap.entries()].some(([root, depth]) => nextExpMap.has(root) && nextExpMap.get(root) !== depth) ||
    (!addedNodes.length && !removedNodes.length &&
      (prevExpMap.size !== nextExpMap.size || [...nextExpMap.entries()].some(([root, depth]) => prevExpMap.get(root) !== depth)));
  const depthChanged = prev.up !== next.up || prev.down !== next.down;
  const layoutChanged = prev.groupMode !== next.groupMode;
  const hiddenChanged = JSON.stringify(prev.hiddenVars) !== JSON.stringify(next.hiddenVars);

  const parts = [];
  if (!isDeepStrictEqual(prev.omitted, next.omitted)) parts.push('调整画布移出项');
  if (!isDeepStrictEqual(prev.memberIds, next.memberIds)) parts.push('调整书签成员');
  if (!isDeepStrictEqual(prev.positions, next.positions)) parts.push('调整节点位置');
  if (addedNodes.length) {
    const names = addedNodes.slice(0, 3).map(shortName).join('、');
    parts.push(`+${addedNodes.length} 个函数${names ? `（${names}${addedNodes.length > 3 ? '…' : ''}）` : ''}`);
  }
  if (removedNodes.length) {
    parts.push(`-${removedNodes.length} 个函数`);
  }
  if (addedVars.length) parts.push(`+${addedVars.length} 个变量`);
  if (removedVars.length) parts.push(`-${removedVars.length} 个变量`);
  if (depthChanged) parts.push(`深度 ↑${next.up}↓${next.down}`);
  if (expansionDepthChanged) parts.push('调整局部展开层数');
  if (layoutChanged) parts.push(`布局→${next.groupMode === 'period' ? '按轮次' : next.groupMode === 'levels' ? '按调用层级' : !usesGroups(next.groupMode) ? '扁平' : '按文件'}`);
  if (!parts.length && hiddenChanged) parts.push('更新变量显隐');

  return {
    addedNodes,
    removedNodes,
    addedVars,
    removedVars,
    depthChanged,
    expansionDepthChanged,
    layoutChanged,
    hiddenChanged,
    changed: parts.length > 0,
    summary: parts.join('，') || '视图范围未变化',
  };
}
