import { usesGroups } from './layout-mode.js';
/** 两份画布范围差在哪，按界面语言写成一句话：保存会写进什么、放弃会丢掉什么，都用它说明。 */
import { t } from '../i18n.js';

const MODE_LABEL = { file: 'btn.group', period: 'toolbar.layoutPeriod', flat: 'toolbar.layoutFlat', levels: 'toolbar.layoutLevels' };
const NAMES_MAX = 3;

const functionsOf = (scope) => new Set([...(scope.roots || []), ...(scope.expansions || []).map((e) => e.root)]);
const modeOf = (scope) => scope.groupMode ?? (scope.group === false ? 'flat' : 'file');
export const modeLabel = (scope) => t(MODE_LABEL[modeOf(scope)]);
const missingFrom = (from, to) => [...from].filter((id) => !to.has(id));

export const shortNames = (ids) => ids.slice(0, NAMES_MAX).map((id) => id.split('::').pop()).join(', ') + (ids.length > NAMES_MAX ? '…' : '');
const listed = (key, ids) => (ids.length ? t(key, { n: ids.length, names: shortNames(ids) }) : '');

/** before 可以直接传绑定里的 baseFingerprint（它就是范围的 JSON）。没有差别时返回空串。 */
export function describeChange(before, after) {
  if (typeof before === 'string') before = JSON.parse(before);
  const was = functionsOf(before), now = functionsOf(after);
  const wasVars = new Set(before.vars), nowVars = new Set(after.vars);
  const depths = (scope) => JSON.stringify((scope.expansions || []).filter((e) => was.has(e.root) && now.has(e.root))
    .map((e) => [e.root, e.up || 0, e.down || 0, e.taskTargets]).sort());
  const same = (a = [], b = []) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  const parts = [
    listed('scope.added', missingFrom(now, was)),
    listed('scope.removed', missingFrom(was, now)),
    listed('scope.varsAdded', missingFrom(nowVars, wasVars)),
    listed('scope.varsRemoved', missingFrom(wasVars, nowVars)),
    before.up !== after.up || before.down !== after.down ? t('scope.depth', { up: after.up, down: after.down }) : '',
    JSON.stringify(before.positions || []) !== JSON.stringify(after.positions || []) ? t('layout.positionsChanged') : '',
    modeOf(before) !== modeOf(after) ? t('scope.mode', { mode: modeLabel(after) }) : '',
  ].filter(Boolean);
  // 入口和局部展开互换、只改局部层数或变量显隐，看不出增减，归成一句。
  if (!parts.length && !(same(before.roots, after.roots) && same(before.hiddenVars, after.hiddenVars) && same(before.omitted, after.omitted) && same(before.memberIds, after.memberIds) && depths(before) === depths(after))) {
    parts.push(t('scope.detail'));
  }
  return parts.join(t('scope.join'));
}

/**
 * AI 从 base 改出 theirs 的同时，用户把画布改成了 mine：把 AI 的增减套到用户现在的画布上，
 * 两边都改了的（分组、层数）以用户为准。
 */
export function mergeScope(base, mine, theirs) {
  const pick = (key) => (JSON.stringify(mine[key]) === JSON.stringify(base[key]) ? theirs[key] : mine[key]);
  const merge = (key, id = (item) => item) => {
    const [was, ai] = [base, theirs].map((scope) => new Map((scope[key] || []).map((item) => [id(item), item])));
    const kept = (mine[key] || []).filter((item) => ai.has(id(item)) || !was.has(id(item)))
      .map(item => {
        const prior = was.get(id(item)), next = ai.get(id(item));
        if (JSON.stringify(item) === JSON.stringify(prior)) return next;
        // 两边同时追到了同一中转函数，保留本地选择，只补 AI 这次新追到的下游。
        if (key === 'expansions' && item.taskTargets && next?.taskTargets) {
          const added = next.taskTargets.filter(target => !prior?.taskTargets?.includes(target));
          return { ...item, taskTargets: [...new Set([...item.taskTargets, ...added])].sort() };
        }
        return item;
      });
    const shown = new Set(kept.map(id));
    return [...kept, ...[...ai.values()].filter((item) => !was.has(id(item)) && !shown.has(id(item)))];
  };
  const groupMode = modeOf(base) === modeOf(mine) ? modeOf(theirs) : modeOf(mine);
  const scope = { roots: merge('roots'), expansions: merge('expansions', (e) => e.root), up: pick('up'), down: pick('down'),
    groupMode, group: usesGroups(groupMode), vars: merge('vars'), hiddenVars: merge('hiddenVars') };
  const memberIds = pick('memberIds');
  if (memberIds) scope.memberIds = memberIds;
  if (mine.omitted?.length || base.omitted?.length || theirs.omitted?.length) scope.omitted = merge('omitted');
  return { ...scope, ...(mine.positions?.length && { positions: mine.positions }), empty: !scope.roots.length && !scope.expansions.length && !scope.vars.length };
}
