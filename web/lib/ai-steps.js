/**
 * 助手的一步工具调用怎样写给人看：做什么、对谁做、结果怎样、为什么没成。只算文字，不碰页面。
 *
 * 全部由服务端给出的字段拼出（见 docs/AI助手.md「步骤的结局」），从不解析摘要。旧对话只有工具名、
 * 对象和一句摘要：能确定的才写，摘要原样留在详情里，不从里面猜数量。
 */
import { t } from '../i18n.js';
import { shortName } from './ai-names.js';

const OPS = new Set(['read_function', 'read_source', 'search_source', 'find_symbols', 'inspect_canvas', 'trace_upstream', 'trace_downstream', 'inspect_dataflow',
  'inspect_indirect_calls', 'get_git_changes', 'inspect_build_config', 'diagnose_canvas', 'run_subagent', 'add_to_canvas', 'remove_from_canvas', 'apply_labels',
  'add_call_edge', 'remove_call_edge', 'arrange_canvas', 'inspect_layout', 'present_logic', 'canvas_visual', 'clear_visual', 'manage_bookmarks']);
/** 每种结局一个图形、一个词，不看颜色也分得出来。 */
export const OUTCOME_ICONS = { ok: 'check', edit: 'edit', dup: 'dup', none: 'none', part: 'part', some: 'some', fail: 'fail', block: 'block', stop: 'stop', fallback: 'redo' };

const WHOLE_ID = /(?:[\w./+-]+\.(?:cpp|hpp|cxx|hxx|cc|hh|inc|asm|c|h|s)::~?[\w:~$]+|var::[\w./:+-]+)/gi;
const FILE = /^[^\s:]+\.[a-z]\w{0,3}$/i;
/** 旧记录的对象里混着动作，写成检索词会误导。 */
const ACTIONS = new Set(['add', 'remove', 'list', 'save', 'apply', 'checkpoint', 'tidy', 'move', 'inspect', 'highlight', 'play_flow', 'clear', 'up', 'down', 'both', 'read', 'replace']);
/** 旧记录的对象最多存这么长，顶到头的最后一个编号是截断的。 */
const OLD_TARGET = 100;

function oldStep(tool) {
  const target = typeof tool.target === 'string' ? tool.target : '', found = [...target.matchAll(WHOLE_ID)];
  const ids = found.filter(match => target.length < OLD_TARGET || match.index + match[0].length < target.length).map(match => match[0]);
  const rest = found.length ? [] : target.split(' · ').map(part => part.trim()).filter(part => part && !ACTIONS.has(part));
  const file = rest.find(part => FILE.test(part));
  return { ...tool, kind: 'tool', old: true, ids, file, why: String(tool.summary || '').replace(/^(?:失败|失敗|Failed)\s*[：:]\s*/i, ''), query: rest.find(part => part !== file),
    outcome: tool.blocked ? 'block' : tool.ok === false ? 'fail' : tool.access === 'edit' ? 'edit' : 'ok' };
}
/** 保存的或刚收到的一步 → 显示用的一步。kind：tool | note 过程中说的话 | fallback 换了方式。 */
export function stepOf(tool) {
  if (!tool.name && typeof tool.note === 'string') return { kind: 'note', text: tool.note };
  if (!tool.name && typeof tool.fallback === 'string') return { kind: 'fallback', text: tool.fallback, outcome: 'fallback' };
  return tool.outcome ? { ...tool, kind: 'tool' } : oldStep(tool);
}
export const isEdit = step => step.access === 'edit';
/** 只读时拦下的修改：读者点头就能做。旧记录没有写明原因，拦下的都算。 */
export const waitsForYou = step => step.outcome === 'block' && isEdit(step) && (step.old || step.errorCode === 'readOnly');

export function verbOf(step) {
  let op = step.op || step.name;
  if (op === 'add_call_edge' && step.action === 'remove') op = 'remove_call_edge';
  if (op === 'canvas_visual' && step.action === 'clear') op = 'clear_visual';
  return OPS.has(op) ? t('ai.op.' + op) : step.name;
}
export const outcomeWord = outcome => t('ai.out.' + outcome);

const shortId = id => id.replace(/^var::/, '').split('::').pop();

/** 结果一栏：文字，以及点了去哪里。to：src 读到的源码，fig 下面的图，change 画布改动。 */
export function resultOf(step, subs = []) {
  const { outcome, count: n, shown, total, range } = step, op = step.op || step.name;
  if (outcome === 'run') return { text: subs.length ? t('ai.res.tracks', { n: subs.filter(sub => !sub.running).length, total: subs.length }) : t('ai.res.running') };
  if (outcome === 'dup' && step.branches?.length) return { text: t('ai.res.vehicle') };
  if (step.errorCode === 'offCanvas') return { text: t('ai.res.offCanvas') };
  if (outcome === 'part' && total && !range) return { text: t('ai.res.first', { n: shown, total }) };
  if (outcome === 'part' && step.pending) return { text: t('ai.res.pending') };
  if (op === 'run_subagent' && subs.length) return { text: t('ai.res.tracksDone', { n: subs.filter(sub => sub.ok !== false).length, total: subs.length }) };
  if (step.old) return { text: ['ok'].includes(outcome) ? '' : outcomeWord(outcome) };
  if (['dup', 'none', 'fail', 'block', 'stop'].includes(outcome)) return { text: outcomeWord(outcome) };
  if (range && step.file) {
    const lines = t('ai.res.lines', { a: range[0], b: range[1] });
    return { text: outcome === 'part' && total ? `${lines} / ${total}` : lines, to: 'src' };
  }
  switch (op) {
    case 'trace_upstream':
      if (step.reach?.length === 1 && n) return { text: t('ai.res.reach', { task: shortId(step.reach[0]), n }), to: 'fig' };
      return step.reach?.length ? { text: t('ai.res.tasks', { n: total || step.reach.length }), to: 'fig' } : { text: n ? t('ai.res.callers', { n }) : '', to: 'fig' };
    case 'trace_downstream': return { text: t('ai.fig.paths', { n }), to: 'fig' };
    case 'inspect_dataflow': return { text: step.writes === undefined ? t('ai.res.flow', { n }) : t('ai.fig.rw', { w: step.writes, r: step.reads }), to: 'fig' };
    case 'get_git_changes': return { text: n ? t('ai.res.git', { n, files: step.files || 0 }) : t('ai.res.noChange'), to: 'fig' };
    case 'inspect_indirect_calls': return { text: t('ai.res.indirect', { n: n || 0, tables: step.tables || 0 }) };
    case 'diagnose_canvas': return { text: n ? t('ai.res.issues', { n }) : t('ai.res.noIssues') };
    case 'present_logic': return { text: t('ai.fig.steps', { n }), to: 'fig' };
    case 'search_source': return { text: t('ai.res.places', { n }) };
    case 'find_symbols': return { text: t('ai.res.found', { n }) };
    case 'read_function': return { text: t('ai.res.functions', { n }) };
    case 'inspect_canvas': case 'inspect_layout': return { text: t('ai.res.nodes', { n: n || 0 }) };
  }
  if (isEdit(step)) {
    const { effect } = step;
    if (!effect) return { text: t(op === 'add_to_canvas' ? 'ai.res.already' : 'ai.res.same') };
    const text = [['added', 'ai.res.added'], ['removed', 'ai.res.removed'], ['labels', 'ai.res.labels'], ['edges', 'ai.res.edges'], ['edgesRemoved', 'ai.res.edgesRemoved'], ['moved', 'ai.res.moved'], ['marks', 'ai.res.marks'], ['bookmarks', 'ai.res.bookmarks']]
      .filter(([key]) => effect[key]).slice(0, 2).map(([key, message]) => t(message, { n: effect[key] })).join(t('ai.prose.comma'));
    return { text, to: 'change' };
  }
  return { text: n === undefined ? '' : t('ai.res.items', { n }) };
}

/** 模型和网络的报错说成人话，原文留在详情里。 */
export function plainError(error = '', status = 0) {
  const code = status || Number(/\b(4\d\d|5\d\d)\b/.exec(error)?.[1]) || 0, said = (key) => t(key) + (code ? t('ai.err.code', { code }) : '');
  if (/out of memory|oom\b|显存|メモリ/i.test(error)) return said('ai.err.memory');
  if (code === 503 || /overloaded|loading model/i.test(error)) return said('ai.err.busy');
  if (code === 429) return said('ai.err.rate');
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|socket hang up|ECONNRESET/i.test(error)) return t('ai.err.reach');
  return String(error).replace(/\s+/g, ' ').trim();
}

/** 没找到、重名、失败时的说明。每条 { text, candidates, tail }；candidates 是可以点的完整编号。 */
export function reasonsOf(step, subs = []) {
  const out = [], fixed = step.fixedBy !== undefined ? t('ai.why.fixed') : '';
  const about = ({ query, errorCode, candidates = [], count }) => {
    if (errorCode === 'ambiguous') return { text: t('ai.why.dup', { name: query || '', n: count || candidates.length }), candidates, tail: fixed };
    if (errorCode === 'notFound') return candidates.length ? { text: t('ai.why.near', { name: query || '' }), candidates, tail: fixed } : { text: t('ai.why.none', { name: query || '' }), tail: fixed };
    return { text: t('ai.why.other', { name: query || '' }), candidates, tail: fixed };
  };
  if (step.kind === 'tool' && !step.old) {
    if (step.branches?.length) out.push({ text: t('ai.why.vehicle', { names: step.branches.map(branch => branch.split('/').pop()).join(t('ai.prose.comma')) }) });
    else if (step.parts?.length) out.push(...step.parts.map(about));
    else if (step.outcome === 'dup' || (step.outcome === 'none' && step.errorCode === 'notFound') || (step.outcome === 'none' && step.candidates?.length)) {
      out.push(about({ query: step.query, errorCode: step.outcome === 'dup' ? 'ambiguous' : 'notFound', candidates: step.candidates, count: step.count }));
    } else if (['fail', 'block', 'none'].includes(step.outcome) && step.error) out.push({ text: plainError(step.error), tail: fixed });
    if (step.remark) out.push({ text: step.remark });
    if (step.reviewing) out.push({ text: t('ai.why.reviewing') });
  } else if (step.old && ['fail', 'block'].includes(step.outcome) && step.why) out.push({ text: step.why });
  for (const sub of subs) {
    if (sub.ok === false && !sub.running) out.push({ text: t('ai.why.track', { title: sub.title, error: plainError(sub.error || sub.summary, sub.status) }), tail: sub.fixedBy !== undefined ? t('ai.why.trackFixed') : '' });
  }
  return out;
}

const meets = (a = [], b = []) => a.some(id => b.includes(id));
/**
 * 一轮结束时给没成的步骤找后面补上它的那一步，写进 fixedBy。重名和没找到：后面读到了其中一个候选。
 * 失败和不完整：后面用同一种做法对同一个对象成功了。子调查失败：后面直接查了它的对象。
 */
export function settleSteps(tools, subagents = []) {
  const keyOf = (tool, i) => tool.callId || i, good = tool => ['ok', 'edit', 'part', 'some'].includes(tool.outcome);
  const later = (from, test) => { for (let j = from + 1; j < tools.length; j++) if (tools[j].name && good(tools[j]) && test(tools[j])) return keyOf(tools[j], j); };
  tools.forEach((tool, i) => {
    if (!tool.name || tool.fixedBy !== undefined || !['dup', 'none', 'some', 'fail', 'part'].includes(tool.outcome) || tool.name === 'run_subagent') return;
    const wanted = [...tool.candidates || [], ...(tool.parts || []).flatMap(part => part.candidates || [])];
    const again = other => other.outcome !== 'part' && (other.op || other.name) === (tool.op || tool.name) &&
      (meets(other.ids, tool.ids) || (tool.file && other.file === tool.file) || (tool.query && other.query === tool.query));
    const rest = other => tool.outcome === 'part' && tool.file && other.file === tool.file && other.range?.[1] > (tool.range?.[1] ?? Infinity);
    const by = later(i, other => (wanted.length && meets(other.ids, wanted)) || again(other) || rest(other));
    if (by !== undefined) tool.fixedBy = by;
  });
  tools.forEach((tool, i) => {
    if (tool.name !== 'run_subagent') return;
    const tracks = subagents.filter(sub => !sub.callId || sub.callId === tool.callId), failed = tracks.filter(sub => sub.ok === false);
    for (const sub of failed) {
      const by = sub.ids?.length ? later(i, other => meets(other.ids, sub.ids)) : undefined;
      if (by !== undefined) sub.fixedBy = by;
    }
    if (failed.length && failed.every(sub => sub.fixedBy !== undefined)) tool.fixedBy = failed.at(-1).fixedBy;
  });
}

/** 过程以外的地方写到对象时名字最多这么长，全名在执行记录里。 */
const SUBJECT = 34;
export const subjectOf = step => shortName(step.query || (step.ids?.length === 1 ? shortId(step.ids[0]) : '') || step.file || '', SUBJECT);
/** 一句译文里夹着名字和源码位置：[文字 | 值]，值由画的一方换成能点的东西。 */
function phrase(key, values) {
  const text = t(key, Object.fromEntries(Object.keys(values).map(name => [name, `\u0001${name}\u0001`])));
  return text.split('\u0001').map((part, i) => (i % 2 ? values[part] : part)).filter(part => part !== '');
}
/** 没有确认的调用。同一处被几步查到只写一次。 */
function openCalls(steps) {
  const found = new Map();
  for (const step of steps) for (const item of step.uncertain || []) if (item.cert === 'unknown' && item.file) found.set([item.from, item.file, item.line].join('\n'), item);
  const list = [...found.values()], n = Math.max(list.length, ...list.map(item => item.count || 0));
  if (!list.length) return [];
  const [{ from, file, line, via }] = list;
  return [{ kind: 'doubt', order: 3, title: t('ai.doubt.unknown', { n }), parts: phrase(n > 1 ? 'ai.doubt.unknownMany' : 'ai.doubt.unknownOne', { from: { id: from }, place: { file, line }, via: { code: via?.[0] || '' } }) }];
}
/** 说到风险时才提醒：跨周期的读写会不会撞上只是推断。 */
const RISK = /风险|竞争|冲突|撕裂|不一致|抢占|リスク|競合|不整合|\brisks?\b|\braces?\b|\btear|inconsisten|preempt/i;

/**
 * 影响结论的问题：没有成功、没有读全、没有确认，后面也没有补上的。写在结论下面，不用读者去过程里找。
 * 每条 { kind: fail | old | doubt | block, title, text 或 parts, action }，失败的在前。旧对话不知道后面补上没有，用中性的样子。
 * action：{ retry: 步骤 } 再查一次，{ list: 编号, n } 看这几个候选。
 * 等读者点头的修改有自己的框；receipt：有画布改动的回执时，没改成的写在回执里，这里都不重复。
 * tagOf(编号)：车型，失败的几个对象都属于一款车时直接说是哪一款。about：这一问和回答的文字。
 */
export function doubtsOf(steps, subagents = [], { receipt = false, tagOf = () => '', about = '' } = {}) {
  const out = openCalls(steps);
  for (const step of steps) for (const item of step.uncertain || []) {
    if (item.cert === 'maybe' && step.ids?.length === 1) out.push({ kind: 'doubt', order: 4, title: t('ai.doubt.maybe', { n: item.count }), text: item.via?.length ? t('ai.doubt.maybeVia', { via: item.via.join(t('ai.prose.comma')) }) : t('ai.doubt.maybeOnly'), action: { list: step.ids[0], n: item.count } });
    if (item.cert === 'inferred' && RISK.test(about) && !out.some(other => other.order === 6)) out.push({ kind: 'doubt', order: 6, title: t('ai.doubt.inferred'), text: t('ai.doubt.inferredWhy') });
  }
  // 旧记录没有写明补上没有：后面同一个工具读到了这个名字，就是补上了。
  const madeUp = (step, i) => step.old && step.query && steps.slice(i + 1).some(next => next.name === step.name && next.outcome === 'ok' && next.ids?.some(id => id.endsWith(`::${step.query}`)));
  for (const [i, step] of steps.entries()) {
    if (step.kind !== 'tool' || step.fixedBy !== undefined || madeUp(step, i) || (isEdit(step) && (receipt || waitsForYou(step)))) continue;
    const verb = verbOf(step), subject = subjectOf(step) || (step.ids?.length > 1 ? t('ai.log.many', { n: step.ids.length }) : '');
    const why = () => reasonsOf(step).map(reason => reason.text).filter(Boolean).join(' ');
    const tags = new Set((step.ids || []).map(tagOf)), [tag] = tags;
    if (step.outcome === 'fail' && verb === t('ai.op.trace_upstream') && tags.size === 1 && tag && !step.old) {
      // 先说还不知道什么，再说为什么。
      out.push({ kind: 'fail', title: t('ai.doubt.miss', { tag }), text: `${t('ai.doubt.missWhat', { n: step.ids.length })}${verb}${t('ai.prose.colon')}${why()}`, action: { retry: step, tag } });
    } else if (step.outcome === 'fail' && step.name !== 'run_subagent') out.push({ kind: step.old ? 'old' : 'fail', title: t('ai.doubt.failed', { verb, subject }).trim(), text: why(), ...(!step.old && !isEdit(step) && { action: { retry: step } }) });
    else if (step.outcome === 'block') out.push({ kind: 'block', title: t('ai.doubt.blocked', { verb, subject }).trim(), text: why() });
    else if (step.outcome === 'dup' && isEdit(step)) out.push({ kind: 'block', title: t('ai.doubt.blocked', { verb, subject }).trim(), text: why() });
    else if (step.outcome === 'part') out.push({ kind: 'doubt', title: t('ai.doubt.part'), text: [verb, subject, resultOf(step).text].filter(Boolean).join(' ') });
    else if (step.outcome === 'some' && step.name !== 'run_subagent') out.push({ kind: 'doubt', title: t('ai.doubt.some', { verb }), text: why() });
  }
  for (const sub of subagents) {
    if (sub.ok === false && sub.fixedBy === undefined) out.push({ kind: 'fail', title: t('ai.doubt.track', { title: sub.title }), text: plainError(sub.error || sub.summary, sub.status) });
  }
  const order = { fail: 0, old: 1, block: 2, doubt: 5 }, rank = item => item.order ?? order[item.kind];
  return out.sort((a, b) => rank(a) - rank(b)).map(({ order: _, ...item }) => item);
}

/**
 * 执行中写在那一行下面的两句：刚查到什么；有没成的，哪一步、为什么。→ { found, failed: { n, what, why } }，没有的为空。
 */
export function progressOf(steps) {
  const done = steps.filter(step => step.kind === 'tool' && step.outcome !== 'run' && step.name !== 'ask_user'), last = done.findLast(step => ['ok', 'edit', 'part', 'some'].includes(step.outcome));
  const failed = done.filter(step => step.outcome === 'fail'), bad = failed.at(-1);
  return { found: last ? [[verbOf(last), subjectOf(last)].filter(Boolean).join(' '), resultOf(last).text].filter(Boolean).join(t('ai.prose.pause')) : '',
    failed: bad ? { n: failed.length, what: [verbOf(bad), subjectOf(bad)].filter(Boolean).join(' '), why: reasonsOf(bad).map(reason => reason.text).filter(Boolean).join(' ') } : null };
}
/** 做完以后跟在那一行后面的半句：没成但后面补上了的几步；搜索没有结果的几次。影响结论的不在这里，写在结论下面。 */
export function settledWords(steps) {
  const fixed = steps.filter(step => step.outcome === 'fail' && step.fixedBy !== undefined).length, empty = steps.filter(step => step.outcome === 'none' && step.fixedBy === undefined && ['search_source', 'find_symbols'].includes(step.op || step.name)).length;
  return [fixed && t('ai.log.fixed', { n: fixed }), empty && t('ai.log.empty', { n: empty })].filter(Boolean);
}
