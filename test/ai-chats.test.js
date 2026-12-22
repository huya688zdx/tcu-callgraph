import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeChats, sanitizeChats } from '../src/core/ai-chats.js';

const id = name => 'vehicle/x223/app/shift.c::' + name;
const chat = (messages, rest = {}) => ({ activeId: 'a', threads: [{ id: 'a', title: '对话', updatedAt: 5, ...rest, messages }] });
const saved = messages => sanitizeChats(chat(messages)).threads[0].messages;
/** 数据库里存的是 JSON，往返也按 JSON 比较。 */
const stored = value => JSON.parse(JSON.stringify(value));

const question = {
  role: 'user', text: '为什么？', selectionSummary: '节点 ' + id('A'), mode: 'edit', imageCount: 2,
  pendingTurn: { turnId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f', mode: 'read', hasContext: true },
  attachedFiles: [{ name: 'a.c', content: 'int a;\nint b;', startLine: 3, endLine: 4 }],
  sentContext: [{ icon: 'fn', name: 'A', tag: 'x223', id: id('A'), kind: 'node', label: 'A()' }, { icon: 'dir', name: 'app', kind: 'file', path: 'vehicle/x223/app' }],
};
const steps = [
  { note: '先按名字读一次。' },
  { name: 'read_function', ok: false, access: 'read', target: 'A', summary: '失败：重名', digest: 'read_function A', callId: 'c0', group: 1, op: 'read_function', ids: [], query: 'A',
    outcome: 'dup', count: 3, candidates: [id('A')], errorCode: 'ambiguous', error: '重名', ms: 12, fixedBy: 'c0#2' },
  { fallback: '已改用普通对话方式' },
  { name: 'read_source', ok: true, access: 'read', target: 'a.c', summary: '已读', callId: 'c0#2', group: 2, op: 'read_source', ids: [], file: 'vehicle/x223/app/shift.c', range: [4, 8],
    outcome: 'part', shown: 5, total: 90, ms: 0, repeated: true },
  { name: 'trace_upstream', ok: true, access: 'read', summary: '', op: 'trace_upstream', action: 'both', ids: [id('A')], query: 'B', names: ['B', 'C'], outcome: 'some', count: 2, total: 1, reach: [id('T')], callers: 57,
    uncertain: [{ cert: 'unknown', from: id('T'), file: 'a.c', line: 9, via: ['s_Hook'], count: 2 }, { cert: 'maybe', via: ['s_Tab[i]'], count: 12 }, { cert: 'inferred', kind: 'race' }],
    parts: [{ query: 'B', errorCode: 'ambiguous', candidates: [id('B')], count: 3 }, { query: 'C', errorCode: 'notFound' }] },
  { name: 'inspect_dataflow', ok: true, access: 'read', summary: '', ids: ['var::g'], outcome: 'none', writes: 0, reads: 0, pending: true },
  { name: 'get_git_changes', ok: true, access: 'read', summary: '', ids: [], outcome: 'ok', count: 0, files: 0 },
  { name: 'inspect_indirect_calls', ok: true, access: 'read', summary: '', ids: [], outcome: 'ok', count: 1, tables: 2 },
  { name: 'add_to_canvas', ok: false, access: 'edit', summary: '', ids: [], outcome: 'dup', errorCode: 'ambiguous', branches: ['vehicle/x222', 'vehicle/x223'] },
  { name: 'apply_labels', ok: true, access: 'edit', summary: '', ids: [], outcome: 'edit', count: 2, kinds: ['task', 'call'], effect: { labels: 2, added: 1 }, remark: '说明', reviewing: true, fixedBy: 0 },
  { name: 'arrange_canvas', ok: false, blocked: true, access: 'edit', summary: '', ids: [], outcome: 'block', errorCode: 'readOnly' },
];
const answer = {
  role: 'assistant', text: '因为 A。', thinking: '想', thinkingSeconds: 2.5, completed: true, mode: 'edit', stopped: true, endReason: 'length', readComplete: true, readTurn: true,
  tools: steps,
  evidence: [{ file: 'a.c', startLine: 1, endLine: 2, source: 'int a;\nint b;' }],
  chains: [{ id: 'up:1', title: 'T → A', kind: 'call', edgeKeys: [`${id('T')}->${id('A')}:4`], possible: true, traceVersion: 'before',
    steps: [{ id: id('T'), name: 'T', file: 'vehicle/x223/app/shift.c', line: 1 }, { id: id('A'), name: 'A', file: 'vehicle/x223/app/shift.c', line: 4, edgeKind: 'possible', at: 5 }] }],
  subagents: [{ id: 'sub_1', title: 'x222', ok: true, summary: '查完', steps: 2, callId: 'c1', goal: '核实', ids: [id('A')] },
    { id: 'sub_2', title: 'x251', ok: false, summary: '失败', steps: 1, callId: 'c1', goal: '核实', errorCode: 'transport', status: 500, error: 'CUDA out of memory', fixedBy: 'c2' }],
  changeset: { id: 'turn-1', ops: ['add_to_canvas'] },
  metrics: { promptTokens: 1, completionTokens: 2, totalTokens: 3, contextEstTokens: 4, contextWindow: 32768, tokPerSec: 5.5, elapsedMs: 21048, estimated: false },
};

test('新字段逐个往返：保存、读入、再保存内容不变', () => {
  const failed = { role: 'assistant', text: '断开', error: true, partial: true, errorCode: 'transport', errorStatus: 503, recovery: { turnId: 'turn-2', mode: 'read', state: 'safe', hasContext: false } };
  const raw = chat([question, answer, { role: 'user', text: '继续' }, failed], { customTitle: true, bookmarkId: 3, bookmarkName: '降档' });
  const once = stored(sanitizeChats(raw));
  assert.deepEqual(once, stored(raw));
  assert.deepEqual(stored(sanitizeChats(once)), once);
  const { chats } = mergeChats(once, { partial: true, activeId: 'b', order: ['b', 'a'], threads: [{ id: 'b', title: '另一个', updatedAt: 9, messages: [{ role: 'user', text: '问' }] }] });
  assert.deepEqual(stored(chats.threads[1]), once.threads[0], '只上传别的对话时，这一个原样留下');
});

test('无效值和超长 ID 去掉，不会变成指向别处的内容', () => {
  const long = 'd/'.repeat(200) + 'a.c::f';
  const [step] = saved([{ role: 'assistant', text: '', tools: [{ name: 'x', ids: [long, id('A'), 5, null], candidates: [long], outcome: 'exploded', errorCode: 'weird', count: -1, shown: 1.5, total: '9',
    range: [1], reach: 'x', parts: [null, 7, { query: 'q', errorCode: 'bad' }], effect: { added: 0, stolen: 5 }, ms: NaN, fixedBy: {}, pending: 'yes', kinds: {}, uncertain: [null, { cert: 'sure', count: 1 }] }] }])[0].tools;
  assert.deepEqual(stored(step), { name: 'x', ok: true, summary: '', ids: [id('A')], parts: [{ query: 'q' }] });
  const [m] = saved([{ role: 'user', text: '', mode: 'root', imageCount: 1e9, sentContext: [{ icon: '<b>', name: 'n', kind: 'evil', path: 5 }], stopped: true, readComplete: true }]);
  assert.deepEqual(stored(m), { role: 'user', text: '', imageCount: 8, sentContext: [{ icon: 'fn', name: 'n' }] });
  assert.equal(saved([{ role: 'assistant', text: '', tools: [{ name: 'x', outcome: 'run' }] }])[0].tools[0].outcome, 'stop', '保存时还没结束的步骤不会再有结果');
  const many = saved([{ role: 'assistant', text: '', tools: Array.from({ length: 144 }, (_, i) => ({ name: 't' + i })) }])[0].tools;
  assert.equal(many.length, 144, '一轮的全部步骤都留下');
});

test('摘录因上限被删减后不再声称读过的源码完整', () => {
  const evidence = (n, lines = 2) => Array.from({ length: n }, (_, i) => ({ file: i + '.c', startLine: 1, endLine: lines, source: Array(lines).fill('int a;').join('\n') }));
  const complete = items => saved([{ role: 'assistant', text: '', readComplete: true, evidence: items }])[0].readComplete;
  assert.equal(complete(evidence(6)), true);
  assert.equal(complete(evidence(7)), undefined);
  assert.equal(complete(evidence(1, 130)), undefined);
  assert.equal(complete([]), true);
  // 全部对话合计的摘录上限会删掉较早消息的摘录。
  const heavy = saved(Array.from({ length: 40 }, () => ({ role: 'assistant', text: '', readComplete: true,
    evidence: [{ file: 'a.c', startLine: 1, endLine: 100, source: Array(100).fill('x'.repeat(70)).join('\n') }] })));
  assert.ok(heavy.some(m => !m.evidence) && heavy.some(m => m.evidence));
  for (const m of heavy) assert.equal(Boolean(m.readComplete), Boolean(m.evidence?.[0].endLine === 100));
});

/** 旧版本数据库里出现过的全部写法，都按旧版本保存后的样子列出。 */
const OLD = [
  { role: 'user', pendingTurn: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f', text: '旧的待恢复问题' },
  { role: 'user', text: '选区没有 ID', selectionSummary: '节点 某函数（文件 a.c）' },
  { role: 'assistant', text: '[上下文摘要] 之前讨论过 A。', isSummary: true },
  { role: 'assistant', text: '半句\n\n已停止本次执行。', recovery: { turnId: 'turn-old-1234', mode: 'edit', state: 'unknown', hasContext: false }, tools: [{ name: 'read_source', ok: false, target: 'a.c', summary: '已中断' }] },
  { role: 'assistant', text: 'Stopped this turn.' },
  { role: 'assistant', text: '答', suggestions: [], completed: true, thinking: '想',
    chains: [{ id: 'up:1', title: '[before] T → A', kind: 'call', steps: [{ id: 'a.c::T', name: 'T', file: 'a.c', line: 0 }] },
      { id: 'pres_edge:call:a.c::T->a.c::A:4', title: '[after] T → A', kind: 'call', edgeKeys: ['a.c::T->a.c::A:4'], steps: [{ id: 'a.c::T', name: 'T', file: 'a.c', line: 1, edgeKind: 'call' }] }],
    presentation: { id: 'pres_1', title: '导览', steps: [{ index: 0, title: '一', summary: '', nodeIds: ['a.c::T'], edgeKeys: [], focusNodeId: 'a.c::T' }] },
    healthReport: { score: 85, summary: '有问题', issues: [{ id: 'missing_labels', category: 'labels', severity: 'medium', title: '缺标签', detail: '', nodeIds: ['a.c::T'], fixPrompt: '补上' }] },
    subagents: [{ id: 'sub_1', title: '一路', ok: true, summary: '完', steps: 2 }], changeset: { id: 'turn-3', ops: ['apply_labels'] },
    tools: [{ name: 'find_symbols', ok: true, summary: '找到 1 项匹配' }, { name: 'add_to_canvas', ok: false, blocked: true, target: 'A', access: 'edit', summary: '失败：只读', digest: 'add_to_canvas 失败' },
      { name: 'read_function', ok: true, target: 'vehicle/x223/app/shift_ctrl.c::Shift_CalcDownshiftInterruptTorqueCompensationRatio · vehicle/x22', access: 'read', summary: '已读' }] },
  { role: 'assistant', text: '选一个', questionOptions: [{ label: '甲', description: '说明' }, { label: '乙' }], questionSelected: 1, allowCustom: false, error: true },
];

test('旧对话读入后一个字段也不少，不补造当时没有记录的内容', () => {
  const raw = chat(OLD);
  assert.deepEqual(stored(sanitizeChats(raw)), raw);
  assert.deepEqual(stored(sanitizeChats(stored(sanitizeChats(raw)))), raw);
  const [m] = saved([{ role: 'assistant', text: '', tools: [{ name: 'x', summary: 's', digest: { id: 1 } }] }]);
  assert.deepEqual(m.tools, [{ name: 'x', ok: true, summary: 's' }], '对象形式的 digest 从未能用，继续忽略');
});

test('旧版本一次保存的 4 MB 上限以内，读入时不因总量丢消息', () => {
  const threads = Array.from({ length: 27 }, (_, i) => ({ id: 't' + i, title: 't', updatedAt: i + 1, messages: Array.from({ length: 19 }, () => ({ role: 'assistant', text: 'z'.repeat(8000) })) }));
  const size = JSON.stringify({ threads }).length;
  assert.ok(size > 4_100_000 && size < 4 * 1024 * 1024, String(size));
  assert.ok(sanitizeChats({ threads }).threads.every(thread => thread.messages.length === 19 && !thread.omittedMessages));
});
