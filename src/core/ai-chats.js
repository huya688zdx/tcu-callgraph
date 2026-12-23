/**
 * 助手对话的保存格式：逐字段校验、限制总量，超出部分写明数量而不是悄悄丢掉。
 */
import { boundSavedEvidence, sourceEvidence } from '../../web/lib/ai-source-evidence.js';
import { boundSavedCodeAttachments } from '../../web/lib/ai-code-attachments.js';
import { recentMessages } from '../../web/lib/ai-tokens.js';
import { sanitizeSuggestions } from './ai-agent.js';

// 总量由 MAX_TOTAL_TEXT 限制，条数只防止无限增长。
const MAX_THREADS = 200;
const MAX_MESSAGES = 200;
const MAX_TEXT = 60_000;
const MAX_TOTAL_TEXT = 4_000_000;
const validTurnId = id => typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);

const sanitizeChainList = (rawChains) => (Array.isArray(rawChains) ? rawChains : []).slice(0, 12).map((ch) => ({
  id: String(ch?.id || '').slice(0, 120),
  title: String(ch?.title || '').slice(0, 120),
  kind: ['call', 'dataflow', 'mixed'].includes(ch?.kind) ? ch.kind : 'call',
  ...(Array.isArray(ch?.edgeKeys) && { edgeKeys: ch.edgeKeys.slice(0, 19).map(k => String(k).slice(0, 512)) }),
  steps: (Array.isArray(ch?.steps) ? ch.steps : []).slice(0, 20).map((s) => ({
    id: String(s?.id || '').slice(0, 200),
    name: String(s?.name || '').slice(0, 120),
    file: String(s?.file || '').slice(0, 200),
    line: Number(s?.line) || 0,
    ...(s?.edgeKind ? { edgeKind: String(s.edgeKind).slice(0, 24) } : {}),
  })).filter((s) => s.id),
})).filter((ch) => ch.steps.length);
const sanitizePresentation = (raw) => {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.steps) || !raw.steps.length) return null;
  return {
    id: String(raw.id || '').slice(0, 120),
    title: String(raw.title || '逻辑导览').slice(0, 120),
    steps: raw.steps.slice(0, 12).map((s, idx) => ({
      index: Number(s?.index) || idx,
      title: String(s?.title || `步骤 ${idx + 1}`).slice(0, 120),
      summary: String(s?.summary || '').slice(0, 400),
      nodeIds: (Array.isArray(s?.nodeIds) ? s.nodeIds : []).slice(0, 40).map((id) => String(id).slice(0, 200)),
      edgeKeys: (Array.isArray(s?.edgeKeys) ? s.edgeKeys : []).slice(0, 60).map((k) => String(k).slice(0, 320)),
      ...(s?.focusNodeId ? { focusNodeId: String(s.focusNodeId).slice(0, 200) } : {}),
    })),
  };
};
const sanitizeHealthReport = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  return {
    score: Math.max(0, Math.min(100, Number(raw.score) || 0)),
    summary: String(raw.summary || '').slice(0, 300),
    issues: (Array.isArray(raw.issues) ? raw.issues : []).slice(0, 20).map((it) => ({
      id: String(it?.id || '').slice(0, 80),
      category: String(it?.category || '').slice(0, 32),
      severity: ['high', 'medium', 'low'].includes(it?.severity) ? it.severity : 'medium',
      title: String(it?.title || '').slice(0, 120),
      detail: String(it?.detail || '').slice(0, 300),
      nodeIds: (Array.isArray(it?.nodeIds) ? it.nodeIds : []).slice(0, 20).map((id) => String(id).slice(0, 200)),
      ...(it?.fixPrompt ? { fixPrompt: String(it.fixPrompt).slice(0, 300) } : {}),
    })),
  };
};

const omitted = count => (count > 0 ? { omittedMessages: count } : {});

/** 单条回复很长时保留开头，并记下省略了多少字符，界面据此提示。 */
function savedText(message) {
  const text = String(message.text || '');
  const cut = Math.max(0, Number(message.textOmitted) || 0) + Math.max(0, text.length - MAX_TEXT);
  return { text: text.slice(0, MAX_TEXT), ...(cut && { textOmitted: cut }) };
}

/** 总量超限时先移除最久未用对话的较早消息，当前对话最后处理。 */
function boundTotalText(threads, activeId) {
  const size = message => (message.text?.length || 0) + (message.thinking?.length || 0);
  let total = threads.reduce((sum, thread) => sum + thread.messages.reduce((n, message) => n + size(message), 0), 0);
  const order = [...threads].sort((a, b) => Number(a.id === activeId) - Number(b.id === activeId) || a.updatedAt - b.updatedAt);
  for (const thread of order) {
    const first = thread.messages[0]?.isSummary ? 1 : 0;
    let drop = 0;
    while (total > MAX_TOTAL_TEXT && thread.messages.length - drop > 4) total -= size(thread.messages[first + drop++]);
    if (!drop) continue;
    thread.messages.splice(first, drop);
    thread.omittedMessages = (thread.omittedMessages || 0) + drop;
  }
}

const messageKey = message => message.role + '\n' + message.text;
/** 一次提问和它后面的回答是一组，合并时不拆开。 */
function exchanges(messages) {
  const groups = [];
  for (const message of messages) {
    if (message.role === 'user' || !groups.length) groups.push([]);
    groups.at(-1).push(message);
  }
  return groups;
}
const isPrefix = (short, long) => short.length <= long.length && short.every((message, i) => messageKey(message) === messageKey(long[i]));

/** 两个窗口各自续写了同一个对话：共同的开头只留一份，之后先放已保存的，再放这次带来的新问答。 */
function mergeMessages(saved, incoming) {
  const merged = exchanges(saved);
  let last = -1;
  for (const group of exchanges(incoming)) {
    const at = merged.findIndex((item, i) => i > last && (isPrefix(group, item) || isPrefix(item, group)));
    if (at < 0) merged.push(group);
    else {
      if (group.length >= merged[at].length) merged[at] = group;
      last = at;
    }
  }
  return merged.flat();
}

/**
 * 界面只上传改过的对话，其余沿用已保存的内容。
 * - deleted 明确列出要删除的编号。order 里没有的对话可能是另一个窗口新建的，照样保留。
 * - 每个对话带版本号 rev。上传时的 rev 不是最新，说明另一个窗口也改过，合并两边而不是覆盖，
 *   合并后的完整内容放进 merged，由界面换上。
 * - 列出但两边都没有的编号放进 missing，由界面补传；超出数量上限移除的写进 dropped。
 */
export function mergeChats(saved, update) {
  if (update?.partial !== true) {
    const known = new Map((saved?.threads || []).map(thread => [thread.id, thread.rev || 0]));
    const chats = sanitizeChats(update);
    for (const thread of chats.threads) thread.rev = (known.get(thread.id) || 0) + 1;
    return { chats, missing: [], merged: [], dropped: [], revs: {} };
  }
  const ids = list => (Array.isArray(list) ? list : []).filter(id => typeof id === 'string');
  const deleted = new Set(ids(update.deleted));
  const known = new Map((saved?.threads || []).filter(thread => !deleted.has(thread.id)).map(thread => [thread.id, thread]));
  const conflicts = new Set(), uploaded = [];
  // 先整理成保存格式，两边才能逐条比较。
  for (const thread of (Array.isArray(update.threads) ? update.threads : []).flatMap(item => sanitizeChats({ threads: [item] }).threads)) {
    if (deleted.has(thread.id)) continue;
    const prior = known.get(thread.id);
    if (prior && (thread.rev || 0) !== (prior.rev || 0)) {
      const messages = mergeMessages(prior.messages || [], thread.messages);
      if (messages.length !== thread.messages.length) {
        conflicts.add(thread.id);
        Object.assign(thread, { messages, updatedAt: Math.max(thread.updatedAt, prior.updatedAt || 0) });
        thread.omittedMessages = Math.max(thread.omittedMessages || 0, prior.omittedMessages || 0) || undefined;
      }
    }
    thread.rev = (prior?.rev || 0) + 1;
    known.set(thread.id, thread);
    uploaded.push(thread.id);
  }
  const order = ids(update.order).filter(id => !deleted.has(id));
  const listed = new Set(order), others = [...known.keys()].filter(id => !listed.has(id));
  let threads = [...order, ...others].map(id => known.get(id)).filter(Boolean);
  const dropped = threads.length <= MAX_THREADS ? [] : threads.filter(thread => thread.id !== update.activeId)
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0)).slice(0, threads.length - MAX_THREADS);
  if (dropped.length) threads = threads.filter(thread => !dropped.includes(thread));
  const chats = sanitizeChats({ activeId: update.activeId, threads });
  return {
    chats,
    missing: order.filter(id => !known.has(id)),
    merged: chats.threads.filter(thread => conflicts.has(thread.id)),
    others,
    dropped: dropped.map(({ id, title }) => ({ id, title })),
    revs: Object.fromEntries(chats.threads.filter(thread => uploaded.includes(thread.id)).map(thread => [thread.id, thread.rev])),
  };
}

export function sanitizeChats(raw) {
  const list = Array.isArray(raw?.threads) ? raw.threads : [];
  const threads = [];
  const seen = new Set();
  for (const item of list.slice(0, MAX_THREADS)) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = String(item.title || '新对话').trim().slice(0, 80) || '新对话';
    const customTitle = Boolean(item.customTitle);
    const updatedAt = Number(item.updatedAt) || Date.now();
    const bookmarkId = Number.isInteger(item.bookmarkId) && item.bookmarkId > 0 ? item.bookmarkId : null;
    const bookmarkName = typeof item.bookmarkName === 'string' && item.bookmarkName.trim()
      ? item.bookmarkName.trim().slice(0, 80) : '';
    const allMessages = Array.isArray(item.messages) ? item.messages : [];
    const messages = recentMessages(allMessages, MAX_MESSAGES)
      .filter((m) => m && ['user', 'assistant'].includes(m.role))
      .map((m) => {
        const chains = m.role === 'assistant' ? sanitizeChainList(m.chains) : [];
        const presentation = m.role === 'assistant' ? sanitizePresentation(m.presentation) : null;
        const healthReport = m.role === 'assistant' ? sanitizeHealthReport(m.healthReport) : null;
        const subagents = m.role === 'assistant' && Array.isArray(m.subagents) ? m.subagents.slice(0, 4).map((sa) => ({
          id: String(sa?.id || '').slice(0, 80),
          title: String(sa?.title || '').slice(0, 80),
          ok: sa?.ok !== false,
          summary: String(sa?.summary || '').slice(0, 1200),
          steps: Number(sa?.steps) || 0,
        })) : [];
        const changeset = m.role === 'assistant' && m.changeset?.id ? {
          id: String(m.changeset.id).slice(0, 80),
          ops: (Array.isArray(m.changeset.ops) ? m.changeset.ops : []).slice(0, 10).map((op) => String(op).slice(0, 40)),
        } : null;
        return {
          role: m.role,
          ...(m.role === 'user' && validTurnId(m.pendingTurn) ? { pendingTurn: m.pendingTurn } : {}),
          ...savedText(m),
          ...(m.role === 'user' && /^[\w-]{12,80}$/.test(m.pendingTurn?.turnId || '') ? { pendingTurn: {
            turnId: m.pendingTurn.turnId, mode: m.pendingTurn.mode === 'read' ? 'read' : 'edit',
            hasContext: Boolean(m.pendingTurn.hasContext),
          } } : {}),
          ...(m.role === 'user' && typeof m.selectionSummary === 'string' && m.selectionSummary.trim()
            ? { selectionSummary: m.selectionSummary.trim().slice(0, 300) } : {}),
          ...(m.role === 'user' && Array.isArray(m.attachedFiles) ? { attachedFiles: m.attachedFiles } : {}),
          ...(m.role === 'user' && Array.isArray(m.sentContext) && m.sentContext.length ? { sentContext: m.sentContext.slice(0, 16).map(chip => ({
            icon: /^[a-z]{2,8}$/.test(chip?.icon) ? chip.icon : 'fn', name: String(chip?.name || '').slice(0, 200),
            ...(chip?.tag ? { tag: String(chip.tag).slice(0, 80) } : {}), ...(chip?.id ? { id: String(chip.id).slice(0, 320) } : {}),
          })) } : {}),
          ...(m.role === 'assistant' && Array.isArray(m.suggestions) ? { suggestions: sanitizeSuggestions(m.suggestions) } : {}),
          ...(chains.length ? { chains } : {}),
          ...(presentation ? { presentation } : {}),
          ...(healthReport ? { healthReport } : {}),
          ...(subagents.length ? { subagents } : {}),
          ...(changeset ? { changeset } : {}),
          ...(m.role === 'assistant' && Array.isArray(m.evidence) ? { evidence: sourceEvidence(m.evidence) } : {}),
          ...(m.role === 'assistant' && typeof m.recovery?.turnId === 'string' ? { recovery: {
            turnId: m.recovery.turnId.slice(0, 80),
            mode: m.recovery.mode === 'read' ? 'read' : 'edit',
            state: ['safe', 'changed', 'unknown'].includes(m.recovery.state) ? m.recovery.state : 'unknown',
            hasContext: Boolean(m.recovery.hasContext),
          } } : {}),
          ...(m.role === 'assistant' && m.completed ? { completed: true } : {}),
          ...(typeof m.thinking === 'string' && m.thinking ? { thinking: m.thinking.slice(0, 4000) } : {}),
          ...(Array.isArray(m.tools) && m.tools.length ? {
            tools: m.tools.slice(0, 60).map((tl) => ({
              name: String(tl?.name || '').slice(0, 64),
              ok: tl?.ok !== false,
              ...(Number.isSafeInteger(tl?.durationMs) && tl.durationMs >= 0 ? { durationMs: tl.durationMs } : {}),
              ...(tl?.blocked ? { blocked: true } : {}),
              ...(typeof tl?.target === 'string' ? { target: tl.target.slice(0, 100) } : {}),
              ...(['read', 'edit'].includes(tl?.access) ? { access: tl.access } : {}),
              summary: String(tl?.summary || '').slice(0, 240),
              ...(typeof tl?.digest === 'string' && tl.digest ? { digest: tl.digest.slice(0, 600) } : {}),
            })),
          } : {}),
          ...(Array.isArray(m.questionOptions) && m.questionOptions.length ? {
            questionOptions: m.questionOptions.slice(0, 8).map((opt) => ({
              label: String(opt?.label || '').slice(0, 120),
              ...(opt?.description ? { description: String(opt.description).slice(0, 240) } : {}),
            })).filter((opt) => opt.label),
            ...(Number.isInteger(m.questionSelected) && m.questionSelected >= 0 ? { questionSelected: m.questionSelected } : {}),
            ...(m.allowCustom === false ? { allowCustom: false } : {}),
          } : {}),
          ...(m.metrics && typeof m.metrics === 'object' ? {
            metrics: {
              promptTokens: Number(m.metrics.promptTokens) || 0,
              completionTokens: Number(m.metrics.completionTokens) || 0,
              totalTokens: Number(m.metrics.totalTokens) || 0,
              contextEstTokens: Number(m.metrics.contextEstTokens) || 0,
              contextWindow: Number(m.metrics.contextWindow) || 32768,
              tokPerSec: Number(m.metrics.tokPerSec) || 0,
              elapsedMs: Number(m.metrics.elapsedMs) || 0,
              estimated: Boolean(m.metrics.estimated),
            },
          } : {}),
          ...(m.isSummary ? { isSummary: true } : {}),
          ...(m.error ? { error: true } : {}),
          ...(m.error && m.partial ? { partial: true } : {}),
          ...(m.role === 'assistant' && m.readTurn ? { readTurn: true } : {}),
        };
      });
    threads.push({
      id,
      title,
      ...(customTitle ? { customTitle: true } : {}),
      ...(bookmarkId ? { bookmarkId } : {}),
      ...(bookmarkName ? { bookmarkName } : {}),
      updatedAt,
      ...(Number.isInteger(item.rev) && item.rev > 0 ? { rev: item.rev } : {}),
      ...omitted(Math.max(0, Number(item.omittedMessages) || 0) + allMessages.length - messages.length),
      messages,
    });
  }
  const activeId = typeof raw?.activeId === 'string' && seen.has(raw.activeId)
    ? raw.activeId : (threads[0]?.id || '');
  boundTotalText(threads, activeId);
  boundSavedCodeAttachments(threads, activeId);
  boundSavedEvidence(threads, activeId);
  return { activeId, threads };
}
