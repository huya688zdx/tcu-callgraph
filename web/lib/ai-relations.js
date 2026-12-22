/**
 * 向工程要一份完整清单时怎样命名、分组和排序：谁调用了它、它调用了谁、谁读写它、它读写什么、改动的函数。
 * 都是现在的工程，不经过模型；不知道是谁的调用写在清单上方，不算进总数，也不说成没有。
 */
import { t } from '../i18n.js';
import { h } from './ai-dom.js';
import { nameEl } from './ai-names.js';
import { sourceEl, symbolEl } from './ai-refs.js';

const SHAPES = {
  callers: { title: 'ai.fig.callersOf', groups: ['tag', 'file', 'period', 'none'], sorts: ['name', 'place', 'period'] },
  callees: { title: 'ai.fig.calleesOf', groups: ['none', 'file', 'tag'], sorts: ['place', 'name'] },
  access: { title: 'ai.fig.accessOf', groups: ['role', 'tag', 'period', 'file', 'none'], sorts: ['period', 'name', 'place'] },
  uses: { title: 'ai.list.usesOf', groups: ['role', 'none'], sorts: ['place', 'name'] },
};
/** 「谁调用了 {name}」：名字用等宽字，其余照译文的语序。 */
export const titled = (key, name, options) => t(key, { name: '\n' }).split('\n').flatMap((part, i) => (i ? [h('span.mono', null, nameEl(name, options)), part] : [part]));

export function createRelations({ list, about }) {
  /** 清单以外还有哪些调用不知道是谁。 */
  function unknownNotes(kind, unknown) {
    const place = ({ file, line }) => sourceEl({ one: { file, tag: '' } }, { line }), notes = [];
    const calls = unknown.filter(item => item.from), tables = unknown.filter(item => item.table);
    if (calls.length) {
      notes.push({ kind: 'doubt', nodes: () => [h('b', null, t('ai.list.unknownCalls', { n: calls.length })), ' ', calls.slice(0, 5).flatMap((call, i) => [i ? t('ai.prose.comma') : null, kind === 'callers' ? [symbolEl({ one: about(call.from), list: [about(call.from)] }, { plain: true, max: 26 }), ' '] : null, place(call), call.expr ? h('span.mono.mut', null, ' ' + call.expr.slice(0, 60)) : null]), calls.length > 5 ? ` +${calls.length - 5}` : null] });
    }
    for (const table of tables) notes.push({ kind: 'doubt', nodes: () => [h('b', null, t('ai.list.idleTable', { table: table.table })), ' ', place(table)] });
    return notes;
  }
  async function load(body) {
    const answer = await list(body);
    if (!answer?.ok) throw new Error(answer?.error || t('common.requestFailed'));
    return answer;
  }
  return {
    /** kind：callers callees access uses。item：名册里的一项。group：开始时按什么分组。later：从回答里点开的，写明清单是现在的工程，不是回答那时的。 */
    of(kind, item, { group, later = false } = {}) {
      const { title, groups, sorts } = SHAPES[kind];
      const spec = { title: titled(title, item.name, { call: item.kind !== 'var', px: 13, used: 210 }), unit: ['callers', 'callees'].includes(kind) ? 'fn' : 'place', groups, sorts, group,
        async load() { const { items, unknown = [] } = await load({ kind, id: item.id }); return { items, notes: [...unknownNotes(kind, unknown), ...(later ? [{ kind: '', nodes: () => t('ai.fig.current') }] : [])] }; } };
      return spec;
    },
    /** 现在还没提交的改动。 */
    changes: () => ({ title: t('ai.list.changes'), unit: 'fn', groups: ['change', 'tag', 'file', 'period', 'none'], sorts: ['period', 'name', 'place'],
      async load() { const { items, unavailable } = await load({ kind: 'changes' }); if (unavailable) throw new Error(t('ai.list.noGit')); return { items, notes: [{ kind: '', nodes: () => t('ai.list.changesNow') }] }; } }),
  };
}
