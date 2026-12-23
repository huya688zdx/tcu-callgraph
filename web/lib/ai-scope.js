/**
 * 随问题带上的对象：画布上选中的函数、连线、一对函数、数据流，以及文件和目录。
 * 这里只算：怎样认出同一个、怎样描述、对它能做哪几件常用的事。怎样显示见 ai-composer.js。
 */
import { t } from '../i18n.js';

const tail = id => String(id || '').replace(/^var::/, '').split('::').pop();

export function selectionKey(selection) {
  if (selection?.kind === 'node' && selection.id) return `node:${selection.id}`;
  if (selection?.kind === 'edge' && selection.edgeKey) return `edge:${selection.edgeKey}`;
  if (selection?.kind === 'file' && typeof selection.path === 'string') return `file:${selection.path}`;
  if (selection?.kind === 'pair') {
    const a = selection.fromId || selection.ids?.[0] || '', b = selection.toId || selection.ids?.[1] || '';
    if (a && b) return `pair:${a}|${b}`;
  }
  if (selection?.kind === 'dataflow' && (selection.targetId || selection.id)) {
    const f = selection.focused;
    return 'df:' + JSON.stringify([selection.projectId, selection.comparisonId, selection.sessionRevision,
      selection.targetId || selection.id, selection.dir || 'out', f?.varId, f?.mode, f?.peerId, f?.version]);
  }
  return '';
}

/** 发出去的内容：固定标记、共用一条线的其他分支只在界面上用。 */
export function sentForm(item) {
  if (!item || typeof item !== 'object') return item;
  const { _pinned, trunkBranches, trunkActiveIndex, trunkAll, ...clean } = item;
  return clean;
}

/** 一句话说明选中的是什么，用作提示和读屏文字。 */
export function captionOf(selection) {
  if (selection.kind === 'pair') {
    const [a, b] = selection.nodes || [], idA = selection.fromId || a?.id || selection.ids?.[0], idB = selection.toId || b?.id || selection.ids?.[1];
    const nameA = selection.fromName || a?.name || tail(idA), nameB = selection.toName || b?.name || tail(idB);
    const n = Number(selection.pathCount) || (selection.visiblePaths?.length || 0), rwCount = Array.isArray(selection.rwPaths) ? selection.rwPaths.length : 0;
    return n || rwCount ? t('ai.selection.pair', { nameA, nameB, n, rwCount }) : t('ai.selection.noPath', { nameA, nameB });
  }
  if (selection.kind === 'dataflow') {
    return t('ai.selection.flow', { dirLabel: direction(selection), name: selection.targetName || selection.name || tail(selection.targetId || selection.id) });
  }
  if (selection.kind === 'edge') {
    const { labels = [] } = selection, tag = labels.find(label => label.preset === 'task')?.text || labels[0]?.text;
    return t('ai.selection.edge', { tagText: tag ? ` [${tag}]` : '', endpoints: `${selection.fromName || tail(selection.from)} → ${selection.toName || tail(selection.to)}` });
  }
  if (selection.kind === 'file') {
    return t('ai.selection.caption', { kind: t(selection.containerKind === 'dir' ? 'ai.directory' : 'ai.file'), name: selection.path || selection.label || '.' });
  }
  const { id, name, file, line } = selection;
  return t('ai.selection.caption', { kind: t(selection.nodeKind === 'var' ? 'manual.kindVar' : 'manual.kindFn'), name: (name || id) + (file ? ` (${file}${line ? `:${line}` : ''})` : '') });
}
const direction = ({ dir }) => t(dir === 'in' ? 'ai.selection.in' : dir === 'both' ? 'ai.selection.both' : 'ai.selection.out');

/** 提问里写给人看的短名字。 */
export function shortSubject(selection) {
  if (selection.kind === 'pair') return `${selection.fromName || tail(selection.fromId || selection.ids?.[0])} ↔ ${selection.toName || tail(selection.toId || selection.ids?.[1])}`;
  if (selection.kind === 'edge') return `${selection.fromName || tail(selection.from)} → ${selection.toName || tail(selection.to)}`;
  if (selection.kind === 'file') return selection.path || selection.label || '.';
  return selection.targetName || selection.name || tail(selection.targetId || selection.id);
}

/**
 * 对选中的对象常做的几件事，常用的在前。twins：工程里和它同名的有几个。
 * 每件 { icon, label, desc, prompt, edit }：edit 会改画布，点了先问一次；其余只查。
 */
export function jobsFor(selection, { twins = 0 } = {}) {
  const job = (icon, key, params, edit = false) => ({ icon, label: t(`ai.job.${key}`, params), desc: t(`ai.job.${key}.desc`, params), prompt: t(`ai.job.${key}.prompt`, params), edit });
  const old = (icon, key, promptKey, params, edit = false) => ({ icon, label: t(`ai.question.${key}`), desc: '', prompt: t(`ai.prompt.${promptKey}`, params), edit });
  if (selection.kind === 'node') {
    const { id } = selection;
    if (selection.nodeKind === 'var') return [job('data', 'access', { id }), job('warn', 'risk', { id }), job('bubble', 'explainVar', { id })];
    return [job('up', 'callers', { id }), job('chevron', 'callees', { id }), job('data', 'data', { id }), job('bubble', 'explain', { id }), job('branch', 'impact', { id }),
      ...(twins > 1 ? [job('diff', 'compare', { id, n: twins })] : []), job('add', 'add', { id }, true)];
  }
  if (selection.kind === 'pair') {
    const idA = selection.fromId || selection.nodes?.[0]?.id || selection.ids?.[0] || '', idB = selection.toId || selection.nodes?.[1]?.id || selection.ids?.[1] || '', ids = { idA, idB };
    return Number(selection.pathCount) || selection.visiblePaths?.length || selection.rwPaths?.length
      ? [old('pair', 'pair', 'pair', ids), old('path', 'paths', 'paths', ids)] : [old('help', 'noPath', 'noPath', ids), old('add', 'findRelation', 'findRelation', ids, true)];
  }
  if (selection.kind === 'dataflow') {
    const id = selection.targetId || selection.id || '';
    return [old('data', 'flow', 'flowSelection', { id, dirLabel: direction(selection) }), old('play', 'present', 'presentFlow', { id }, true)];
  }
  if (selection.kind === 'edge') {
    const edgeRef = `「${selection.from} → ${selection.to}」${selection.line ? t('ai.selection.line', { line: selection.line }) : ''}`;
    return [old('edge', 'edge', 'edge', { edgeRef }), old('tag', 'period', 'period', { edgeRef })];
  }
  const directory = selection.containerKind === 'dir', params = { kind: t(directory ? 'ai.directory' : 'ai.file'), path: selection.path || '.' };
  return [old('list', directory ? 'dir' : 'file', 'fileFunctions', params), old('git', 'impact', 'fileImpact', params)];
}

/** 随问题保存的说明文字：完整编号，重开对话后还认得出带的是哪几个。 */
export function summarizeContext(uiContext) {
  if (!uiContext || typeof uiContext !== 'object') return '';
  const list = Array.isArray(uiContext.items) && uiContext.items.length ? uiContext.items : [uiContext];
  return list.map((item) => {
    if (!item || typeof item !== 'object') return '';
    if (item.kind === 'node') return t('ai.history.node', { id: item.id || item.name || '' }).trim();
    if (item.kind === 'edge') {
      const endpoints = item.from && item.to ? `${item.from} → ${item.to}` : (item.edgeKey || '');
      return endpoints ? t('ai.history.edge', { endpoints }) : '';
    }
    if (item.kind === 'pair') {
      const a = item.fromName || item.fromId || '', b = item.toName || item.toId || '';
      return a && b ? t('ai.history.pair', { a, b }) : '';
    }
    if (item.kind === 'dataflow') {
      const name = item.targetName || item.targetId || '';
      return name ? t('ai.history.flow', { name }) : '';
    }
    return item.kind === 'file' && item.path ? t('ai.history.file', { path: item.path }) : '';
  }).filter(Boolean).join(t('ai.history.sep')).slice(0, 260);
}

/** 保存下来的一项还原成能再带入的样子。连线、一对函数和数据流要重新在画布上选。 */
export function fromSaved({ kind, icon, id, name, path }) {
  if ((kind === 'node' || (!kind && ['fn', 'var'].includes(icon))) && id) {
    const isVar = id.startsWith('var::');
    return { kind: 'node', id, name: name || tail(id), nodeKind: isVar ? 'var' : 'fn', file: isVar ? '' : id.split('::')[0] };
  }
  if ((kind === 'file' || (!kind && ['file', 'dir'].includes(icon))) && (path || id)) return { kind: 'file', path: path || id, label: name, containerKind: icon === 'dir' ? 'dir' : 'file' };
  return null;
}
