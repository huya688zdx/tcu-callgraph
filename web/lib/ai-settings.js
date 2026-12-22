/**
 * AI 助手抽屉：
 * 1. 对话助手：直连本地/远程 OpenAI 兼容接口（含旧版无 tools 接口自动兼容），实时把找到的函数和 Git 改动加入画布；
 * 2. 直连 API：配置 Base URL / Model / Key / 兼容模式，支持拉取模型与连通性测试；
 * 3. 外部 MCP：保留原有三档权限控制、一键复制 CC 命令与精简指令。
 */
import { applyI18n, getLang, t } from '../i18n.js';
import { boundSavedEvidence, sourceEvidence } from './ai-source-evidence.js';
import { boundSavedCodeAttachments, sanitizeCodeAttachments } from './ai-code-attachments.js';
import { createAnswers } from './ai-answers.js';
import { createCards } from './ai-card.js';
import { createCanvasLink } from './ai-canvas-link.js';
import { createFind } from './ai-find.js';
import { clearAiOverlay, isMarked, overlayKey, setAiOverlay } from './ai-overlay.js';
import { createPopovers } from './ai-popover.js';
import { changesOf, changeWords, createPost, splitAnswer } from './ai-post.js';
import { createRunState } from './ai-run-state.js';
import { api, clientId } from './api.js';
import { describeChip } from './ai-chips.js';
import { createComposer } from './ai-composer.js';
import { describeUsage, estimateFiles, estimateHistory, estimateImages, estimateSelection } from './ai-context-usage.js';
import { createFigures } from './ai-figure.js';
import { plainText, questionScope, readableQuestion, titleOf } from './ai-history.js';
import { hydrateIcons } from './ai-icons.js';
import { markCanvas } from './ai-refs.js';
import { h } from './ai-dom.js';
import { listView } from './ai-list-view.js';
import { createLogs, runWord } from './ai-log.js';
import { createRelations } from './ai-relations.js';
import { fromSaved, selectionKey, summarizeContext } from './ai-scope.js';
import { createSourceViews } from './ai-source-view.js';
import { settleSteps } from './ai-steps.js';
import { createThread } from './ai-thread.js';
import { createThreads } from './ai-threads.js';
import { estimateTokens, historyMessageChars, historyMessageLimit } from './ai-tokens.js';
import { createUndo } from './ai-undo.js';
import { formatTokens, usageBody } from './ai-usage.js';
import { createWindow } from './ai-window.js';
import { focusBox, stopCamAnim } from './camera.js';
import { hooks } from './hooks.js';
import { locateBox } from './locate.js';
import { selectNode } from './menu.js';
import { confirmDialog, esc, isModalOpen } from './modal.js';
import { draw } from './render.js';
import { edgeKey, state } from './state.js';

const btn = document.getElementById('aiBtn');
const drawer = document.getElementById('aiDrawer');
hydrateIcons(drawer);
const resizeHandle = document.getElementById('aiResizeHandle');
const closeBtn = document.getElementById('aiDrawerClose');
const tabs = [...document.querySelectorAll('[data-ai-tab]')];
const settingsSheet = document.getElementById('aiSettingsSheet');
const settingsBtn = document.getElementById('aiSettings');
const panes = {
  model: document.getElementById('aiPaneApi'),
  mcp: document.getElementById('aiPaneMcp'),
  guide: document.getElementById('aiPaneGuide'),
};

// 对话区 DOM
const setupBanner = document.getElementById('aiSetupBanner');
const setupIntroEl = document.getElementById('aiSetupIntro');
const goConfigBtn = document.getElementById('aiGoConfig');
const messagesEl = document.getElementById('aiMessages');
const lightboxEl = document.getElementById('aiImageLightbox');
const lightboxImgEl = document.getElementById('aiLightboxImg');
const lightboxCaptionEl = document.getElementById('aiLightboxCaption');
const lightboxCloseEl = document.getElementById('aiLightboxClose');
// API 配置区 DOM
const baseUrlEl = document.getElementById('aiBaseUrl');
const modelEl = document.getElementById('aiModel');
const modelSelectEl = document.getElementById('aiModelSelect');
const fetchModelsBtn = document.getElementById('aiFetchModels');
const apiKeyEl = document.getElementById('aiApiKey');
const clearKeyBtn = document.getElementById('aiClearKey');
const toolModeEl = document.getElementById('aiToolMode');
const reasoningEffortEl = document.getElementById('aiReasoningEffort');
const contextWindowEl = document.getElementById('aiContextWindow');
const maxTokensEl = document.getElementById('aiMaxTokens');
const subagentEnabledEl = document.getElementById('aiSubagentEnabled');
const subagentConcurrencyEl = document.getElementById('aiSubagentConcurrency');
const subagentMaxStepsEl = document.getElementById('aiSubagentMaxSteps');
const testConnBtn = document.getElementById('aiTestConn');
const saveApiBtn = document.getElementById('aiSaveApi');
const apiStatusEl = document.getElementById('aiApiStatus');

// MCP 区 DOM
const levelsEl = document.getElementById('aiLevels');
const lockedEl = document.getElementById('aiLocked');
const saveBtn = document.getElementById('aiSave');

const LEVELS = [
  { key: 'off', label: 'ai.level.off', desc: 'ai.desc.off' },
  { key: 'readonly', label: 'ai.level.readonly', desc: 'ai.desc.readonly' },
  { key: 'readwrite', label: 'ai.level.readwrite', desc: 'ai.desc.readwrite' },
];
const PROMPTS = [
  { title: 'ai.prompt.chain.title', text: 'ai.prompt.chain.text' },
  { title: 'ai.prompt.labels.title', text: 'ai.prompt.labels.text' },
  { title: 'ai.prompt.flow.title', text: 'ai.prompt.flow.text' },
];
const NEW_THREAD_TITLE = '新对话';
// 以前自动起的名字存成了中文，显示时翻译。
const OLD_TITLES = new Map([[NEW_THREAD_TITLE, 'ai.thread.new'], ['Git 改动分析', 'ai.cmd.git'], ['补全 TASK / 顺序标签', 'ai.cmd.labels'], ['构建配置诊断', 'ai.cmd.build']]);

/** 读者改过的名字照用；否则是第一问。更早的内容没有保存时，用当时存下的名字。 */
function displayThreadTitle(thread) {
  if (thread.customTitle) return thread.title;
  const first = thread.omittedMessages ? null : thread.messages.find(message => message.role === 'user'), key = OLD_TITLES.get(thread.title || NEW_THREAD_TITLE);
  return (first && titleOf(first)) || (key ? t(key) : thread.title.replace(/^(画布|标签)(?= · )/, prefix => t(prefix === '画布' ? 'timeline.kindCanvas' : 'ai.thread.labelPrefix')));
}

const BOOKMARK_COMMAND = '/bookmark';
const DEFAULT_CONTEXT_WINDOW = 32768;
const DEFAULT_MAX_TOKENS = 8192;

const LABELS_FOLLOWUP = { label: 'ai.follow.labels', prompt: 'ai.quickPrompt.labels', edit: true };
const FOLLOWUPS = new Map([
  ['add_to_canvas', [
    LABELS_FOLLOWUP,
    { label: 'ai.follow.tidy', prompt: 'ai.action.tidy', edit: true },
    { label: 'ai.follow.bookmark', draft: BOOKMARK_COMMAND + ' ' },
  ]],
  ['get_git_changes', [
    { label: 'ai.follow.split', prompt: 'ai.action.split', edit: true },
    { label: 'ai.follow.variants', prompt: 'ai.action.variants' },
  ]],
  ['apply_labels', [
    { label: 'ai.follow.shared', prompt: 'ai.action.shared', edit: true },
    { label: 'ai.follow.git', prompt: 'ai.action.git' },
  ]],
  ['remove_from_canvas', [
    LABELS_FOLLOWUP,
    { label: 'ai.follow.filtered', draft: BOOKMARK_COMMAND + ' ' },
  ]],
  ['read_function', [
    { label: 'ai.follow.tasks', prompt: 'ai.action.tasks' },
    { label: 'ai.follow.indirect', prompt: 'ai.action.indirect' },
    { label: 'ai.follow.functions', prompt: 'ai.action.functions', edit: true },
  ]],
  ['read_source', [
    { label: 'ai.follow.verifyEdges', prompt: 'ai.action.verifyEdges', edit: true },
    { label: 'ai.follow.callers', prompt: 'ai.action.callers' },
  ]],
  ['inspect_indirect_calls', [
    { label: 'ai.follow.addEdges', prompt: 'ai.action.addEdges', edit: true },
    { label: 'ai.follow.dispatch', prompt: 'ai.action.dispatch' },
  ]],
  ['add_call_edge', [
    { label: 'ai.follow.retrace', prompt: 'ai.action.retrace' },
    { label: 'ai.follow.layout', prompt: 'ai.action.layout', edit: true },
  ]],
  ['trace_upstream', [
    { label: 'ai.follow.addChain', prompt: 'ai.action.addChain', edit: true },
    { label: 'ai.follow.missing', prompt: 'ai.action.missing' },
  ]],
  ['find_symbols', [
    { label: 'ai.follow.matches', prompt: 'ai.action.matches', edit: true },
    { label: 'ai.follow.source', prompt: 'ai.action.source' },
  ]],
  ['arrange_canvas', [
    { label: 'ai.follow.vertical', prompt: 'ai.action.vertical', edit: true },
    { label: 'ai.follow.reset', prompt: 'ai.action.reset', edit: true },
  ]],
]);

let apiConfigLoad = null;
let showApiOnOpen = false;
let mcpLevel = 'readonly';
let envLocked = false;
const EFFORT_KEYS = {
  default: 'ai.effort.default', off: 'ai.effort.off', low: 'ai.effort.low',
  medium: 'ai.effort.medium', high: 'ai.effort.high',
};
let llmConfig = {
  baseUrl: 'http://127.0.0.1:11434/v1', model: '', hasApiKey: false,
  toolMode: 'auto', reasoningEffort: 'default', contextWindow: DEFAULT_CONTEXT_WINDOW,
  maxTokens: DEFAULT_MAX_TOKENS, subagentEnabled: true, subagentMaxConcurrency: 2, subagentMaxSteps: 6,
};
let clearApiKeyPending = false;
let fetchedModels = [];
let fetchedModelsBaseUrl = '';
let backgroundModelFetch = null;
let quickSaving = false;
let chatGeneration = 0;
let chatMutation = 0;
let chatProjectId = null;
let chatProjectName = '';
let chatThreads = []; // [{ id, title, customTitle?, bookmarkId?, bookmarkName?, updatedAt, messages }]
let activeChatId = '';
/**
 * 正在回答的那一问 { thread, user, abort, box, log, state, context, flush, done }。它属于提问时的那个对话：
 * 看着别的对话时照样往下走，回来时接着显示。同一时间只有一个。
 */
let active = null;
let pendingSteer = null;
let compacting = null; // { thread, controller }
/** 正在看的对话是不是正在回答、正在整理。 */
const runsHere = () => active?.thread.id === activeChatId;
const compactsHere = () => compacting?.thread.id === activeChatId;
let promptOverheads = {}; // { 语言: { read, edit } }，系统提示与工具说明的固定占用

function isCanvasDragging() {
  return Boolean(
    state.panning || state.dragBox || state.dragNode || state.dragSeg ||
    state.dragLabel || state.resizeBox || state.marquee
  );
}

function newThreadObject(title = NEW_THREAD_TITLE, bm = state.activeBookmark) {
  return {
    id: (crypto.randomUUID ? crypto.randomUUID() : `chat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`),
    title,
    ...(bm?.id ? { bookmarkId: bm.id, bookmarkName: bm.name || '' } : {}),
    updatedAt: Date.now(),
    messages: [],
  };
}

function setActiveChat(id) {
  if (id !== activeChatId) {
    composer.setMode('read');
    if (restoredTurn && restoredTurn.threadId !== id) {
      composer.input.value = '';
      restoredTurn = null;
    }
  }
  activeChatId = id;
}

function activeThread() {
  let th = chatThreads.find((item) => item.id === activeChatId);
  if (!th) {
    th = newThreadObject();
    chatThreads.unshift(th);
    setActiveChat(th.id);
  }
  return th;
}

// 上次保存失败或尚未保存的对话，下次一并上传。
const unsavedThreads = new Set();
const SAVED_MESSAGES = 200;

function savedThread(thread) {
  const messages = thread.messages || [];
  const dropped = Math.max(0, messages.length - SAVED_MESSAGES);
  return { ...thread, ...(dropped && { omittedMessages: (thread.omittedMessages || 0) + dropped }),
    messages: messages.slice(dropped).map(({ attachedImages, ...rest }) => rest) };
}

/** 只上传改动过的对话。order 列出全部对话，服务端据此保留其余、去掉已删除的。 */
function persistChats(projectId = chatProjectId, changed = [chatThreads.find(thread => thread.id === activeChatId)]) {
  if (projectId == null) return;
  const mutation = ++chatMutation;
  for (const thread of changed) if (thread) unsavedThreads.add(thread.id);
  const kept = chatThreads.slice(0, 30);
  const pending = kept.filter(thread => unsavedThreads.has(thread.id));
  const threads = pending.map(savedThread);
  boundSavedCodeAttachments(threads, activeChatId);
  boundSavedEvidence(threads, activeChatId);
  unsavedThreads.clear();
  const payload = { language: getLang(), projectId, activeId: activeChatId, partial: true, order: kept.map(thread => thread.id), threads };
  void api.saveAiChats(payload).then((result) => {
    if (projectId !== chatProjectId || !result?.missing?.length) return;
    persistChats(projectId, chatThreads.filter(thread => result.missing.includes(thread.id)));
  }).catch((error) => {
    if (projectId !== chatProjectId) return;
    for (const thread of pending) unsavedThreads.add(thread.id);
    if (mutation === chatMutation) setChatStatus(() => t('ai.thread.saveError', { error: error.message }), true);
  });
}

const renderChatBar = () => threads.render();

function messageContext(message) {
  const parts = [];
  if (message.role === 'user' && message.selectionSummary) {
    parts.push(t('ai.history.selection', { name: message.selectionSummary }));
  }
  if (message.text) parts.push(message.text);
  if (message.role === 'assistant') {
    for (const tool of message.tools || []) {
      const digest = tool.digest || tool.summary;
      if (digest) parts.push(t('ai.history.tool', { name: tool.name, result: typeof digest === 'string' ? digest : JSON.stringify(digest) }));
    }
    if (message.questionOptions?.length) {
      const options = message.questionOptions.map((opt) =>
        opt.description ? `${opt.label}（${opt.description}）` : opt.label);
      parts.push(t('ai.history.options', { options: options.join(' / ') }));
    }
  }
  return parts.filter(Boolean).join('\n');
}

function chatHistory(messages) {
  const history = messages.filter(m => !m.error || m.tools?.some(t => t.ok)).slice(-historyMessageLimit(contextWindow())).map((m) => ({
    role: m.role,
    content: messageContext(m),
    ...(m.isSummary ? { isSummary: true } : {}),
    ...(m.attachedFiles?.length ? { attachedFiles: m.attachedFiles } : {}),
  })).filter(m => m.content || m.attachedFiles?.length);
  boundSavedCodeAttachments([{ messages: history }]);
  return history;
}

const contextWindow = () => llmConfig.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
const reservedOutput = () => llmConfig.maxTokens ?? DEFAULT_MAX_TOKENS;

let historyCache = { key: null, tokens: 0, kept: 0 };
/** 随下次提问发送的历史。服务端对单条长度和总量都有上限，估算时同样计入。 */
function historyUsage(thread) {
  const messages = thread?.messages || [], last = messages.at(-1);
  const key = [thread?.id, messages.length, last, last?.text?.length, contextWindow()];
  if (historyCache.key?.every((value, i) => value === key[i])) return historyCache;
  const limit = historyMessageChars(contextWindow());
  const history = chatHistory(messages).map(message => ({ ...message, content: message.isSummary ? message.content : message.content.slice(0, limit) }));
  const tokens = Math.min(estimateHistory(history), Math.floor(contextWindow() * 0.65));
  historyCache = { key, tokens, kept: history.length };
  return historyCache;
}

/** 当前这一刻的占用：生成中取服务端给出的实际构成，其余时间估算下一次提问会带上什么。 */
function currentUsage() {
  const limits = { window: contextWindow(), reserved: reservedOutput() };
  // 本轮请求的实际构成由服务端随指标给出。
  if (runsHere() && active.context) return { ...describeUsage(active.context, limits), live: true, historyKept: active.context.historyMessages };
  const thread = chatThreads.find(item => item.id === activeChatId);
  const history = historyUsage(thread);
  const overhead = promptOverheads[getLang()] || promptOverheads['zh-CN'] || {};
  return { ...describeUsage({
    system: overhead[composer.mode === 'edit' ? 'edit' : 'read'] || 0,
    history: history.tokens,
    code: estimateFiles(composer.attachments.files.map(composer.attachments.contentOf)),
    selection: estimateSelection(composer.pinned),
    images: estimateImages(composer.attachments.images.length),
    question: estimateTokens(composer.input.value),
  }, limits), live: false, historyKept: history.kept };
}

/** 用量随回答过程变化：正在回答时用服务端给出的实际构成。 */
function renderTelemetry(run, metrics) {
  if (run && metrics?.context) run.context = metrics.context;
  composer.foot();
}

// 已显示的状态也随语言刷新，服务端或模型返回的原文直接保留。
function bindStatus(element) {
  let render;
  document.addEventListener('callgraph:langchange', () => {
    if (render) element.textContent = render();
  });
  return (message = '', isError = false) => {
    render = typeof message === 'function' ? message : null;
    element.textContent = render ? render() : message;
    element.classList.toggle('err', isError);
  };
}

/** 给读者的一句话，出现在输入框上方。不带参数时收起。 */
const setChatStatus = (text = '', bad = false) => composer.notice(text || null, { bad });
const setApiStatus = bindStatus(apiStatusEl);

function updateChatControls() {
  composer.refresh();
}

/** 内容变高了：位置稍后重新量，读者选了「跟着看」才滚到底。 */
const grew = () => talk.places.changed(true);

const popovers = createPopovers({ panel: drawer, thread: messagesEl });
/** 回答的正文和里面能点的名字、源码、路径。 */
const answers = createAnswers({
  thread: messagesEl, panel: drawer, popovers, messages: () => activeThread().messages, report: setChatStatus, onGrow: grew, steady: run => talk.hold(run),
  openCard: (el, found) => cards.open(el, found), openWindow: (place, at) => sources.open(place, at), openList: (spec, at) => openList(spec, at),
  markPath: (overlay, el) => link.toggle({ ...overlay, origin: originOf(el) }),
  onPeek: () => talk.places.changed(),
  onCanvasChange: () => { figures.syncCanvas(); cards.refresh(); if (lower.el) markCanvas(lower.el); },
  onWidth: () => logs.fit(),
});

/* ---------- 和画布之间的来回 ---------- */

const singlePane = window.matchMedia('(max-width: 900px)');
/** 从哪个对话、第几问、哪个控件点出来的。 */
const originOf = (el) => {
  const at = lower.el?.contains(el) ? lower.origin() || el : el; // 窗口里点的，算作点开窗口的那一处
  return { threadId: activeChatId, turn: Number(at.closest('[data-turn]')?.dataset.turn) || 0, el: at };
};

const link = createCanvasLink({
  single: singlePane, about: answers.about, known: answers.known, report: setChatStatus,
  showCanvas: revealCanvas, openAssistant: () => void showDrawer(), backToText,
});

/* ---------- 正文下方的窗口：源码、两款车对照、完整清单；点名字打开的卡片 ---------- */

const lower = createWindow({ panel: document.getElementById('aiPaneChat'), dock: document.getElementById('aiDock'), thread: messagesEl, shift: change => talk.places.take(change), onClick: answers.onClick });
const sources = createSourceViews({
  win: lower, read: body => api.aiSource({ ...body, language: getLang() }), twins: answers.namesakes, async tagOf(file) { await answers.known([file]); return answers.about(file).tag; }, excerpts: answers.excerpts, cited: answers.cited, wasRead: answers.wasRead, copy: text => void copyText(text), popovers,
});
const openList = (spec, at) => { popovers.close(); lower.open(listView(lower, spec), at); };
const relations = createRelations({ list: api.aiList, about: answers.about });
const cards = createCards({
  popovers, twins: answers.namesakes, single: () => singlePane.matches, api: { source: body => api.aiSource({ ...body, language: getLang() }), list: api.aiList },
  act: {
    mark: (id, el) => link.markOne(id, originOf(el)), marked: id => isMarked(overlayKey([id])),
    add: (id, el) => link.addAndMark({ action: 'highlight', kind: 'one', key: overlayKey([id]), nodeIds: [id], edgeKeys: [], origin: originOf(el) }),
    attach: ({ id, name, kind, file, line }) => composer.attach({ kind: 'node', id, name, nodeKind: kind, file, line }), attached: id => composer.pinned.some(item => item.id === id), focusInput: () => composer.input.focus({ preventScroll: true }),
    openList: (kind, item, at) => openList(relations.of(kind, item), at), openSource: ({ file, tag, line }, at) => sources.open({ file, tag, line }, at), compare: (name, id, at) => sources.compare(name, id, null, at), copy: text => void copyText(text),
  },
});

const figures = createFigures({
  thread: messagesEl, about: answers.about, onNames: answers.onNames, link, originOf, onResize: () => talk.places.changed(), openList: (spec, at) => openList(spec, at), relations,
  /** 现在的工程里每个任务怎样到达这个函数。 */
  async readPaths(id) {
    const answer = await api.aiList({ kind: 'paths', id });
    if (!answer?.ok) throw new Error(answer?.error || t('common.requestFailed'));
    return answer.items.map(({ path, edgeKeys, cert }) => ({ ids: path, edgeKeys, possible: cert === 'maybe' }));
  },
});

/** 读屏播报：最多每秒一条，只播最新的，从不播正在写的文字。 */
const liveEl = h('span.sr', { id: 'aiLive', role: 'status', 'aria-live': 'polite' });
drawer.append(h('div.ax', null, liveEl));
let sayTimer = 0, saidAt = 0;
function say(text) {
  clearTimeout(sayTimer);
  sayTimer = setTimeout(() => { saidAt = Date.now(); liveEl.textContent = text; }, Math.max(0, 1000 - (Date.now() - saidAt)));
}

/** 执行记录：始终一行，点开后每一步都在。结果一栏能带读者去看下面的图和画布改动。 */
const madeBy = (box, step, to) => (to === 'fig' ? figures.find(box, step) : box.querySelector('.ai-change'));
const logs = createLogs({
  thread: messagesEl, about: answers.about, onNames: answers.onNames, say, onResize: () => talk.places.changed(),
  keyOf: box => `${box.dataset.of || activeChatId} ${box.dataset.turn}`, onLine: () => runState.paint(),
  openCard: (el, id) => { const item = answers.about(id); cards.open(el, { one: item, list: [item], count: 1 }); },
  hasMade: (box, step, to) => Boolean(madeBy(box, step, to)),
  showMade(box, step, to) {
    const el = madeBy(box, step, to);
    if (to === 'fig') figures.open(el);
    reveal(el, el.querySelector('button'));
  },
  retryStep(step, what) { if (idleNow()) void sendPrompt(t('ai.doubt.retryPrompt', { what: [step.name, ...(step.ids?.length ? step.ids : [step.query, step.file])].filter(Boolean).join(' ') }), null, { readOnly: true, show: t('ai.doubt.again', { what }) }); },
  openCandidates: (id, el) => openList(relations.of('callers', answers.about(id), { later: true }), el),
  topicOf: message => [talk.questionBefore(message)?.text, message.text].join('\n'),
});

/* ---------- 对话正文 ---------- */

const undo = createUndo({ onChange: (id) => { post.refresh(messagesEl, id); talk.places.refresh(); } });
/** 助手加进画布的、检查出问题的那几个，整组标出来。 */
const marks = {
  overlay: (ids, el) => (ids.length === 1 ? { action: 'highlight', kind: 'one', key: overlayKey(ids), nodeIds: ids, edgeKeys: [], origin: originOf(el) }
    : { action: 'highlight', key: overlayKey(ids), nodeIds: ids, edgeKeys: [], origin: originOf(el) }),
  isMarked: ids => isMarked(overlayKey(ids)),
  mark: (ids, el) => link.toggle(marks.overlay(ids, el)),
};
const post = createPost({
  about: answers.about, popovers, undo, link: marks, readSource: body => api.aiSource({ ...body, language: getLang() }), onResize: () => talk.places.changed(),
  view: { isLast: message => activeThread().messages.at(-1) === message, messages: () => activeThread().messages, busy: () => runsHere() || compactsHere() },
  figure: (box, message) => figures.render(box, message, { scope: questionScope(talk.questionBefore(message)), turn: Number(box.dataset.turn) || 0 }),
  act: {
    allow: message => allowOnce(message), fix: issue => composer.needEdit(issue.title || t('ai.fix'), () => void sendPrompt(issue.fixPrompt, null, { accessMode: 'edit', show: issue.title })), choose: chooseOption,
    goOn: () => { if (idleNow()) void sendPrompt(t('ai.stop.goOnPrompt'), null, { readOnly: true, original: {}, show: t('ai.stop.goOn') }); },
    canRetry: message => canRetry(message, interruptedInputs.get(message)), retry: retryTurn, inspect: inspectTurn, restore: restoreTurn, again: askAgain,
    readThese: (items) => { if (idleNow()) void sendPrompt(t('ai.end.readPrompt', { names: items.map(item => item.id).join(t('ai.prose.comma')) }), null, { readOnly: true, show: t('ai.end.readShow', { n: items.length }) }); },
    copy: copyText,
  },
});
const talk = createThread({
  root: messagesEl, wrap: messagesEl.parentElement, outline: document.getElementById('aiOutline'), ruler: document.getElementById('aiRuler'),
  messages: () => activeThread().messages, threadId: () => activeChatId, running: message => message === active?.user, live: () => (runsHere() ? active : null),
  answers, logs, post, about: answers.about, popovers, undone: message => undo.of(message.changeset.id).state === 'undone',
  act: { edit: message => prefillPrompt(message.text), copy: copyText, openImage: image => openImageLightbox(image.dataUrl, image.label) },
  marked: () => { const at = state.aiOverlay?.origin; return at?.threadId === activeChatId && at.el?.isConnected && at.el !== messagesEl && messagesEl.contains(at.el) ? at.el : null; },
});
answers.onNames(() => { post.namesChanged(messagesEl); cards.refresh(); if (threads.isOpen) threads.render(); });
/** 从搜索结果进来以后，在正文里标出每一处命中。 */
const find = createFind({
  root: messagesEl, wrap: messagesEl.parentElement, reach: talk.reach, onChange: () => talk.places.pause(find.active),
  turnsWith(word) {
    let n = 0;
    return activeThread().messages.flatMap((message) => { if (message.role === 'user') n++; return plainText(message.role === 'user' ? readableQuestion(message).text : message.text).toLowerCase().includes(word) ? [n] : []; });
  },
});
document.addEventListener('cg:ai-overlay-changed', () => { post.refresh(messagesEl); talk.places.changed(); });
/** 现在能不能发新的一问。 */
const idleNow = () => !runsHere() && !compactsHere() && chatProjectId === (state.view?.projectId ?? chatProjectId);

/* ---------- 正在回答的那一问 ---------- */

const runState = createRunState({
  button: document.getElementById('aiRunState'), thread: messagesEl,
  now: () => active?.log && { line: active.log.el.firstElementChild, word: runWord(active.state), startedAt: active.state.startedAt, here: runsHere(), name: displayThreadTitle(active.thread) },
  open() {
    if (!runsHere()) { openThread(active.thread.id); return; }
    talk.places.go(talk.turnOf(active.user), { jump: true });
    active.log.el.firstElementChild.focus({ preventScroll: true });
  },
});
/** 停下正在回答的那一问，等它收尾、存好。 */
async function stopRun() {
  const run = active;
  pendingSteer = null;
  run?.abort.abort();
  await run?.done;
}
/** 一次只答一个。别的对话还在回答时由读者决定停掉它还是等它，again 是停下以后接着做的事。能马上做时返回 true。 */
function freeToAsk(again) {
  if (!active || runsHere()) return true;
  const { thread } = active;
  composer.notice(() => t('ai.run.elsewhere', { name: displayThreadTitle(thread) }), { ic: 'bubble', topic: 'run', acts: [
    { label: () => t('ai.run.stopIt'), run: async () => { if (active?.thread === thread) await stopRun(); again(); } }, { label: () => t('ai.run.wait') }] });
  return false;
}
/** 在后台答完的对话，读者还没有打开过。 */
const unseen = new Set();
function answeredElsewhere(thread, message) {
  unseen.add(thread.id);
  const name = displayThreadTitle(thread), key = message.error ? 'ai.run.failed' : message.questionOptions ? 'ai.run.asks' : 'ai.run.finished';
  composer.notice(() => t(key, { name }), { ic: message.error ? 'fail' : message.questionOptions ? 'bubble' : 'check', topic: 'run', after: true, still: () => unseen.has(thread.id), acts: [
    { label: () => t('ai.run.open'), run: () => openThread(thread.id) }, { label: () => t('ai.run.dismiss') }] });
  say(t(key, { name }));
}
/** 换工程会停下回答：先问一次。 */
hooks.leaveProject = async () => {
  if (!active) return true;
  return confirmDialog({ title: t('ai.run.leaveTitle'), message: t('ai.run.leave', { name: displayThreadTitle(active.thread) }), okText: t('ai.run.leaveOk'), cancelText: t('ai.run.wait') });
};

async function copyText(text) {
  const copied = await navigator.clipboard.writeText(text).then(() => true, () => false);
  setChatStatus(() => t(copied ? 'ai.copied.text' : 'ai.prose.copyFailed'), !copied);
}

/** 滚到看得见的地方，焦点过去，闪一下。 */
function reveal(el, focus = el) {
  const view = messagesEl.getBoundingClientRect(), at = el.getBoundingClientRect();
  // 上沿留出位置条的高度。
  if (at.top < view.top + 36 || at.bottom > view.bottom - 8) messagesEl.scrollTop += at.top - view.top - Math.min(view.height / 3, 60);
  focus?.focus({ preventScroll: true });
  const flash = el.closest('p, li, tr, .ai-chain-card, .ai-change') || el;
  flash.classList.remove('flash');
  void flash.offsetWidth;
  flash.classList.add('flash');
}

/** 回到点出这次高亮的那句话，焦点也回去。对话重画过时按标的是哪一处重新找。 */
function backToText({ origin, key, nodeIds }) {
  if (origin.threadId !== activeChatId) {
    if (!chatThreads.some(thread => thread.id === origin.threadId)) {
      if (singlePane.matches) void showDrawer();
      setChatStatus(() => t('ai.mark.gone'));
      return;
    }
    openThread(origin.threadId);
  }
  if (!drawer.classList.contains('show')) void showDrawer();
  closeSettings();
  const boxes = () => [...messagesEl.querySelectorAll(`.ai-msg[data-turn="${origin.turn}"]`)];
  talk.reach(origin.turn);
  const box = boxes().at(-1), names = nodeIds.length === 1 ? `.sym[data-ai-sym="${CSS.escape(nodeIds[0])}"], ` : '';
  let el = origin.el?.isConnected ? origin.el : box?.querySelector(`${names}[data-overlay-key="${CSS.escape(key || '')}"]`) || box;
  // 收起来的内容里看不见，落到外面第一层看得见的。
  while (el && !el.getClientRects().length) el = el.parentElement;
  if (el && messagesEl.contains(el)) reveal(el);
}

/** 选了一项：当作回答发出去。 */
function chooseOption(message, index) {
  if (!idleNow() || activeThread().messages.at(-1) !== message || !freeToAsk(() => chooseOption(message, index))) return;
  const { label } = message.questionOptions[index];
  // 还没配置模型时只提示去配置，题目留着。
  if (llmConfig.baseUrl && llmConfig.model) message.questionSelected = index;
  void sendPrompt(label);
}

const prefillPrompt = (draft, readOnly = false) => composer.fill(draft, { readOnly });

function sanitizeSuggestions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const label = String(item.label ?? '').trim().slice(0, 40);
    const prompt = typeof item.prompt === 'string' ? item.prompt.trim().slice(0, 400) : '';
    const draft = typeof item.draft === 'string' && item.draft.trim() ? item.draft.trimStart().slice(0, 200) : '';
    if (!label || (!prompt && !draft) || seen.has(label)) continue;
    seen.add(label);
    out.push(draft ? { label, draft } : { label, prompt });
    if (out.length >= 3) break;
  }
  return out;
}

function translateFollowup(option) {
  return option.draft ? { label: t(option.label), draft: option.draft }
    : { ...option, label: t(option.label), prompt: t(option.prompt) };
}

function buildFallbackFollowups(message) {
  const tools = Array.isArray(message?.tools) ? message.tools : [];
  const successfulTools = tools.filter(tool => tool.ok !== false);
  const addedToCanvas = successfulTools.some(tool => tool.name === 'add_to_canvas');
  const action = successfulTools.findLast(tool => FOLLOWUPS.has(tool.name) &&
    (tool.name !== 'get_git_changes' || !addedToCanvas));
  if (action) return FOLLOWUPS.get(action.name).map(translateFollowup);
  if (state.view?.nodes?.length) {
    return [
      translateFollowup(LABELS_FOLLOWUP),
      { label: t('ai.follow.tidy'), prompt: t('ai.action.tidy'), edit: true },
      { label: t('ai.follow.git'), prompt: t('ai.reviewFiles'), readOnly: true },
    ];
  }
  return [
    { label: t('ai.follow.git'), prompt: t('ai.action.git'), readOnly: true },
    { label: t('ai.findFunctions'), draft: t('ai.findDraft') },
  ];
}

/** 本轮因只读而没有执行的修改，读者点头后重新执行这一问。只允许这一次，输入栏的权限不变。 */
function allowOnce(message) {
  const original = talk.questionBefore(message);
  if (!original?.text || !idleNow() || activeThread().messages.at(-1) !== message) return;
  const { files, images, attachments, stagedImages, uiContext, history } = sentInputs.get(original) || {};
  void sendPrompt(original.text, uiContext ?? null, { accessMode: 'edit', show: original.show, original: { files, images, attachments: attachments || original.attachedFiles, stagedImages, history } });
}

/** 上一条回答之后可以接着问的：模型给的，或按它做过的事配好的。有事等着读者决定时没有。 */
function followups() {
  const message = activeThread().messages.at(-1), tools = message?.tools || [];
  if (message?.role !== 'assistant' || message.error || message.stopped || message.isSummary || message.completed === false || !(llmConfig.baseUrl && llmConfig.model)) return [];
  if (Array.isArray(message.questionOptions) || tools.some(tool => tool.name === 'ask_user') || post.waits(message)) return [];
  const own = sanitizeSuggestions(message.suggestions).map(option => ({ ...option, dynamic: true }));
  return own.length ? own : buildFallbackFollowups(message).map(option => ({ ...option, readOnly: !option.draft && !option.edit }));
}

/* ---------- 带入的对象在画布上的位置 ---------- */

/** 悬停芯片时在画布上标出对应的内容。只画高亮，不改变选中状态。 */
function highlightItem(item, on) {
  if (!on) {
    if (state.aiHover?.fromChip) state.aiHover = null;
    if (state.flash?.fromChip) state.flash = null;
    draw({ geometryUnchanged: true });
    return;
  }
  const view = state.view;
  if (!view) return;
  if (item.kind === 'file') {
    const box = (item.containerKind === 'dir' ? view.containers : view.groups)?.find(entry => entry.id === item.path);
    if (box) state.flash = { box, until: Infinity, dur: 1, fromChip: true };
  } else {
    const [from, to] = describeChip(item).ids || [];
    const edgeKeys = item.kind === 'edge' ? [item.edgeKey]
      : item.kind === 'pair' ? (item.edges || []).map(edge => edge.edgeKey) : [];
    state.aiHover = { nodeId: from, edgeKeys, fromChip: true };
    const other = to && view.nodes.find(node => node.id === to);
    if (other) state.flash = { box: other, until: Infinity, dur: 1, fromChip: true };
  }
  draw({ geometryUnchanged: true });
}

async function locateItem(item) {
  const { name, ids = [] } = describeChip(item);
  const missing = () => setChatStatus(() => t('ai.chip.notOnCanvas', { name }));
  if (item.kind === 'file') {
    revealCanvas();
    if (!await locateBox(item.containerKind === 'dir' ? 'dir' : 'file', item.path)) missing();
    return;
  }
  const edge = item.kind === 'edge' && state.view?.edges.find(entry => edgeKey(entry) === item.edgeKey);
  if (edge) { revealCanvas(); hooks.selectEdge(edge); }
  const target = ids.map(id => state.view?.nodes.find(node => node.id === id)).find(Boolean);
  // 不在画布上的按编号标出，画布上的提示条给出「加上」，不按名字去搜，那会找到别的车型。
  if (!target) return void (ids[0] ? link.markOne(ids[0], { threadId: activeChatId, turn: 0, el: composer.input }) : missing());
  revealCanvas();
  focusBox(target, 110, { keepZoom: true });
  if (edge) return;
  selectNode(target.id);
  state.flash = { box: target, until: performance.now() + 900, dur: 900 };
  draw({ geometryUnchanged: true });
  setChatStatus(() => t('ai.located', { kind: t(target.kind === 'var' ? 'manual.kindVar' : 'manual.kindFn'), name: target.name }));
}

function buildCanvasLayoutSnapshot() {
  const v = state.view;
  if (!v || !Array.isArray(v.nodes) || !v.nodes.length) return undefined;
  return {
    root: (Array.isArray(state.roots) && state.roots.length ? state.roots.join('+') : '') || v.root || '',
    mode: state.groupMode || (state.group ? 'file' : 'flat'),
    width: Math.round(v.width || 0),
    height: Math.round(v.height || 0),
    nodes: v.nodes.slice(0, 600).map((n) => ({
      id: n.id,
      name: n.name,
      kind: n.kind === 'var' ? 'var' : 'fn',
      file: n.file || '',
      group: n.group || '',
      x: Math.round(n.x),
      y: Math.round(n.y),
      w: Math.round(n.w),
      h: Math.round(n.h),
    })),
    groups: (v.groups || []).slice(0, 600).map((g) => ({
      id: g.id,
      x: Math.round(g.x),
      y: Math.round(g.y),
      w: Math.round(g.w),
      h: Math.round(g.h),
    })),
    containers: (v.containers || []).slice(0, 600).map((c) => ({
      id: c.id,
      x: Math.round(c.x),
      y: Math.round(c.y),
      w: Math.round(c.w),
      h: Math.round(c.h),
    })),
  };
}

function openImageLightbox(dataUrl, caption = '') {
  if (!lightboxEl || !lightboxImgEl) return;
  lightboxImgEl.src = dataUrl;
  if (lightboxCaptionEl) lightboxCaptionEl.textContent = caption || t('ai.lightboxCaption');
  lightboxEl.hidden = false;
}

function closeImageLightbox() {
  if (!lightboxEl) return;
  lightboxEl.hidden = true;
  if (lightboxImgEl) lightboxImgEl.removeAttribute('src');
}

const emptyChatEl = messagesEl.querySelector('.empty');
function showEmptyChat() {
  applyI18n(emptyChatEl);
  messagesEl.replaceChildren(emptyChatEl);
}

// Keep the submitted attachments and selection available for an exact retry in this tab.
const interruptedInputs = new WeakMap();
const sentInputs = new WeakMap();
let restoredTurn = null;

function restoreInputs(original, source, recovery, thread, canRetry) {
  const items = source?.uiContext?.items || [];
  const keys = new Set(items.map(selectionKey));
  const { input, attachments } = composer;
  if ((input.value.trim() && input.value.trim() !== original.text) || attachments.size || composer.pinned.some(item => !keys.has(selectionKey(item)))) {
    setChatStatus(() => t('ai.recovery.draftBusy'), true);
    return;
  }
  const files = source?.files || (original.attachedFiles || []).map(file => ({
    id: crypto.randomUUID?.() || file.name, name: file.name, lines: file.content.split('\n'),
    startLine: file.startLine, endLine: file.endLine, saved: file,
  }));
  attachments.restore({ files, images: source?.stagedImages });
  composer.bring(source?.uiContext);
  input.value = original.text;
  composer.setMode('read');
  restoredTurn = { threadId: thread.id, projectId: chatProjectId, draft: original.text, accessMode: canRetry ? recovery.mode : 'read',
    ...(canRetry ? { retryOf: recovery.turnId } : {}) };
  updateChatControls();
  if (!source && recovery.hasContext) setChatStatus(() => t('ai.recovery.partial'));
  input.focus();
}

async function readTurnStatus(id, threadId) {
  for (let i = 0; i < 4; i++) {
    try {
      const result = await api.aiTurnStatus(id, threadId);
      if (result.state !== 'running' || i === 3) return result;
    } catch { break; }
    await new Promise(resolve => setTimeout(resolve, 100 * (i + 1)));
  }
  return { state: 'unknown', canRetry: false };
}

/* ---------- 停下或出错以后 ---------- */

/** 服务端确认没有写过、当时带的内容也还在，才能原样重试。 */
const canRetry = ({ recovery }, source = null) => recovery?.state === 'safe' && (!recovery.hasContext || Boolean(source));
/** 点了以后到请求真正发出之前，对话可能已经换了。 */
function stillHere(message) {
  const project = chatProjectId, id = activeChatId;
  return () => idleNow() && project === chatProjectId && id === activeChatId && activeThread().messages.at(-1) === message;
}
async function retryTurn(message, button) {
  const { recovery } = message, original = talk.questionBefore(message), source = interruptedInputs.get(message), current = stillHere(message);
  if (!original || !current()) return;
  button.disabled = true;
  const status = await readTurnStatus(recovery.turnId, activeChatId);
  button.disabled = false;
  if (!current()) return;
  if (!status.canRetry) {
    recovery.state = status.changeset ? 'changed' : 'unknown';
    talk.refreshLast();
    return;
  }
  await sendPrompt(original.text, source?.uiContext ?? null, { accessMode: recovery.mode, retryOf: recovery.turnId, show: original.show, original: source || {} });
}
async function inspectTurn(message, button) {
  if (!stillHere(message)()) return;
  button.disabled = true;
  await sendPrompt(t('ai.recovery.prompt'), null, { accessMode: 'read', original: {}, show: t('ai.recovery.show') });
}
async function restoreTurn(message) {
  const original = talk.questionBefore(message), current = stillHere(message);
  if (!original || !current()) return;
  const status = await readTurnStatus(message.recovery.turnId, activeChatId);
  if (current()) restoreInputs(original, interruptedInputs.get(message), message.recovery, activeThread(), status.canRetry);
}
/** 同一问再答一次。当时带的选区和附件不在手边时放回输入框，由读者补上再发。 */
function askAgain(message) {
  const original = talk.questionBefore(message), source = sentInputs.get(original);
  if (!original || !idleNow()) return;
  if (!source && (original.sentContext?.length || original.selectionSummary || original.attachedFiles?.length || original.imageCount)) {
    prefillPrompt(original.text);
    setChatStatus(() => t('ai.end.againPartial'));
    return;
  }
  const { history, ...rest } = source || {};
  void sendPrompt(original.text, source?.uiContext ?? null, { accessMode: message.mode === 'edit' && composer.mode === 'edit' ? 'edit' : 'read', show: original.show, original: rest });
}

/** 重画正在看的对话。keep：留在原来读的地方。 */
function renderThreadMessages({ preserveStatus = false, keep = false } = {}) {
  answers.reset();
  answers.unring(); // 替换消息 DOM 不会触发 mouseout。
  popovers.close();
  if (!keep) lower.close();
  const th = activeThread();
  unseen.delete(th.id);
  updateChatControls();
  if (!preserveStatus) setChatStatus();
  undo.check(th.messages.flatMap(message => (message.changeset?.id ? [message.changeset.id] : [])));
  if (!talk.show({ keep, omitted: th.omittedMessages })) showEmptyChat();
  runState.paint();
}

// 页面或流关闭时，撤销记录可能在原响应结束以后才就绪。
async function readTurnChangeset(id, projectId) {
  try {
    const result = await api.aiTurnChangeset(id, projectId);
    if (result?.ok) return result;
  } catch { /* 保留请求编号，重开同一工程时可再次恢复。 */ }
}

async function recoverInterruptedChat(thread, projectId, gen) {
  for (const user of thread.messages.filter(m => m.pendingTurn)) {
    const pending = user.pendingTurn;
    const legacy = typeof pending === 'string';
    const result = legacy ? await readTurnChangeset(pending, projectId) : await readTurnStatus(pending.turnId, thread.id);
    if (gen !== chatGeneration || projectId !== chatProjectId || !chatThreads.includes(thread)) return;
    const index = thread.messages.indexOf(user), next = thread.messages[index + 1];
    if (!result || index < 0 || user.pendingTurn !== pending ||
        (next?.role === 'assistant' && !next.error && !next.recovery)) continue;
    // 未结束或状态未知时保留原请求编号，下次重开仍可补查；已完成的回复不被恢复记录覆盖。
    if (legacy || result.state === 'settled') delete user.pendingTurn;
    if (legacy && !result.changeset) continue;
    const entry = next?.role === 'assistant' ? next : {
      role: 'assistant', text: t(result.changeset ? 'ai.availableUndo' : 'ai.interrupted'),
      error: legacy ? Boolean(result.interrupted) : true,
    };
    if (result.changeset) entry.changeset = result.changeset;
    if (!legacy) entry.recovery = { ...pending,
      state: result.changeset ? 'changed' : result.canRetry ? 'safe' : 'unknown',
    };
    if (entry !== next) thread.messages.splice(index + 1, 0, entry);
    // 恢复结果进入原提问后的消息，后续发送会一并保存。单独读取历史不回写其他窗口的对话。
    if (thread.id === activeChatId) renderThreadMessages({ preserveStatus: true, keep: true });
  }
}

/** 工程换了：停下，不等它收尾，结果也不再写回。 */
function dropRun() {
  pendingSteer = null;
  active?.abort.abort();
  active = null;
  runState.paint();
}
async function loadProjectChats({ force = false } = {}) {
  const currentId = state.view?.projectId ?? null;
  if ((!force || active) && chatProjectId !== null && currentId === chatProjectId && chatThreads.length) {
    renderChatBar();
    return;
  }
  const gen = ++chatGeneration;
  const mutation = chatMutation;
  dropRun();
  try {
    const res = await api.aiChats();
    if (gen !== chatGeneration || mutation !== chatMutation || !res?.ok) return;
    // 先问清要打开的对话里提到的名字，其余对话的随后问，切换时就不用等。
    const answered = threads => threads.flatMap(thread => thread.messages.filter(m => m.role === 'assistant'));
    const prepare = (threads, options) => answers.prepare(answered(threads).map(m => m.text || ''), { ids: answered(threads).flatMap(m => [...figures.idsIn(m), ...logs.idsIn(m)]), ...options });
    const saved = Array.isArray(res.threads) ? res.threads : [];
    await prepare(saved.filter(thread => thread.id === res.activeId));
    if (gen !== chatGeneration || mutation !== chatMutation) return;
    void prepare(saved, { ahead: true });
    const projectId = res.projectId ?? currentId;
    if (projectId !== chatProjectId) composer.setMode('read');
    const previousThreads = projectId === chatProjectId ? chatThreads : [];
    chatProjectId = projectId;
    chatProjectName = res.projectName || '';
    chatThreads = Array.isArray(res.threads) && res.threads.length ? res.threads : [newThreadObject()];
    // 重开抽屉时保留本次会话中已收到 done 的建议与动态提示。
    for (const thread of chatThreads) {
      const previous = previousThreads.find(item => item.id === thread.id && item.updatedAt === thread.updatedAt)?.messages.at(-1);
      const latest = thread.messages.at(-1);
      if (latest?.role === 'assistant') {
        const cleanSaved = sanitizeSuggestions(latest.suggestions);
        if (cleanSaved.length) latest.suggestions = cleanSaved;
        else delete latest.suggestions;
        if (previous && latest.text === previous.text) {
          if (previous.completed) latest.completed = true;
          if (!latest.suggestions?.length && previous.suggestions?.length) {
            latest.suggestions = sanitizeSuggestions(previous.suggestions);
          }
        }
      }
    }
    setActiveChat(res.activeId && chatThreads.some((x) => x.id === res.activeId) ? res.activeId : chatThreads[0].id);
    for (const thread of chatThreads) void recoverInterruptedChat(thread, projectId, gen);
    renderChatBar();
    renderThreadMessages();
  } catch {
    if (gen !== chatGeneration || mutation !== chatMutation) return;
    if (!chatThreads.length) {
      const th = newThreadObject();
      chatThreads = [th];
      setActiveChat(th.id);
    }
    renderChatBar();
    renderThreadMessages();
  }
}

function ensurePanelStyle() {
  if (document.getElementById('aiPanelStyle')) return;
  const style = document.createElement('style');
  style.id = 'aiPanelStyle';
  style.textContent = `
    #aiLevels .ai-section { border-top: 1px solid #ECEAE2; padding: 12px 0; }
    #aiLevels .ai-section:first-child { border-top: 0; padding-top: 2px; }
    #aiLevels .ai-section h3 { font-size: 12px; font-weight: 600; color: #5F5E5A; margin: 0 0 8px; letter-spacing: .01em; }
    #aiLevels .ai-endpoint { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px 10px; border-radius: 9px; background: #FAF9F6; border: 1px solid #ECEAE2; }
    #aiLevels code { user-select: all; overflow-wrap: anywhere; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 11.5px; color: #1B3A5C; flex: 1 1 180px; }
    #aiLevels .ai-endpoint button { height: 26px; padding: 0 9px; font-size: 11.5px; border-radius: 7px; }
    #aiLevels .ai-prompts { display: grid; gap: 6px; }
    #aiLevels [data-ai-copy] { text-align: left; white-space: normal; height: auto; min-height: 30px; padding: 5px 10px; border-radius: 8px; font-size: 12px; }
    #aiLevels [role=status] { display: block; font-size: 11.5px; margin-top: 6px; color: #235326; }
  `;
  document.head.append(style);
}

/** 设置盖在对话上面，对话留在原处。tab：model 模型 | mcp 外部程序 | guide 标记和快捷键。 */
function openSettings(tab = 'model') {
  showApiOnOpen = false;
  popovers.close();
  threads.close();
  settingsSheet.hidden = false;
  settingsBtn.setAttribute('aria-expanded', 'true');
  for (const el of tabs) { const on = el.dataset.aiTab === tab; el.setAttribute('aria-selected', String(on)); el.tabIndex = on ? 0 : -1; }
  for (const [key, pane] of Object.entries(panes)) pane.hidden = key !== tab;
}
/** 没有打开时返回 false，Esc 留给别的层。back：焦点回到打开它的按钮。 */
function closeSettings(back = false) {
  showApiOnOpen = false;
  if (settingsSheet.hidden) return false;
  settingsSheet.hidden = true;
  settingsBtn.setAttribute('aria-expanded', 'false');
  if (back) settingsBtn.focus({ preventScroll: true });
  talk.places.changed();
  return true;
}

function syncModelPicker() {
  modelSelectEl.value = modelEl.value.trim();
  if (modelSelectEl.selectedIndex < 0) modelSelectEl.value = '';
}

function applyFetchedModels(models, baseUrl = llmConfig.baseUrl || '') {
  fetchedModels = [...new Set((Array.isArray(models) ? models : []).map(id => String(id || '').trim()).filter(Boolean))];
  fetchedModelsBaseUrl = baseUrl;
  const placeholder = new Option(t('ai.selectFetched'), '');
  placeholder.dataset.i18n = 'ai.selectFetched';
  placeholder.disabled = true;
  modelSelectEl.replaceChildren(placeholder, ...fetchedModels.map(id => new Option(id, id)));
  modelSelectEl.hidden = !fetchedModels.length;
  syncModelPicker();
  syncQuickControls();
}

const syncQuickControls = () => composer.foot();

async function saveQuickConfig(patch, okMessage) {
  if (quickSaving) return;
  quickSaving = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch('/api/ai/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Callgraph-Client': clientId },
      body: JSON.stringify(patch),
      signal: controller.signal,
    });
    const r = await response.json().catch(() => null);
    if (!response.ok || !r?.ok || !r.config) {
      throw new Error(r?.error || (response.ok ? t('bookmark.failed') : `HTTP ${response.status}`));
    }
    llmConfig = r.config;
    syncApiForm();
    if (okMessage) setChatStatus(okMessage);
  } catch (err) {
    syncQuickControls();
    setChatStatus(() => controller.signal.aborted ? t('ai.switchTimedOut') : t('ai.switchFailed', { error: err.message || err }), true);
  } finally {
    clearTimeout(timeout);
    quickSaving = false;
  }
}

function prefetchModelsForQuickPicker() {
  const baseUrl = String(llmConfig.baseUrl || '').trim();
  if (backgroundModelFetch?.baseUrl === baseUrl) return;
  backgroundModelFetch?.controller.abort();
  if (!baseUrl || (fetchedModelsBaseUrl === baseUrl && fetchedModels.length)) return;
  const controller = new AbortController();
  const pending = { baseUrl, controller };
  backgroundModelFetch = pending;
  void api.aiModels({ baseUrl, language: getLang() }, controller.signal)
    .then((r) => {
      if (r?.ok && Array.isArray(r.models) && r.models.length && llmConfig.baseUrl === baseUrl) {
        applyFetchedModels(r.models, baseUrl);
      }
    })
    .catch(() => {})
    .finally(() => { if (backgroundModelFetch === pending) backgroundModelFetch = null; });
}

function syncApiKeyHint() {
  apiKeyEl.placeholder = clearApiKeyPending ? t('ai.api.keyPending')
    : llmConfig.hasApiKey ? t('ai.api.keySaved') : t('ai.api.keyOptional');
}

function syncApiForm() {
  if (!baseUrlEl) return;
  baseUrlEl.value = llmConfig.baseUrl || '';
  modelEl.value = llmConfig.model || '';
  if (fetchedModelsBaseUrl && fetchedModelsBaseUrl !== (llmConfig.baseUrl || '')) {
    fetchedModels = [];
    fetchedModelsBaseUrl = '';
    modelSelectEl.replaceChildren();
    modelSelectEl.hidden = true;
  }
  syncModelPicker();
  apiKeyEl.value = '';
  clearApiKeyPending = false;
  syncApiKeyHint();
  if (clearKeyBtn) clearKeyBtn.hidden = !llmConfig.hasApiKey;
  if (toolModeEl) toolModeEl.value = llmConfig.toolMode || 'auto';
  const effort = Object.hasOwn(EFFORT_KEYS, llmConfig.reasoningEffort) ? llmConfig.reasoningEffort : 'default';
  if (reasoningEffortEl) reasoningEffortEl.value = effort;
  contextWindowEl.value = llmConfig.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  maxTokensEl.value = llmConfig.maxTokens ?? DEFAULT_MAX_TOKENS;
  if (subagentEnabledEl) subagentEnabledEl.checked = llmConfig.subagentEnabled !== false;
  if (subagentConcurrencyEl) subagentConcurrencyEl.value = String(llmConfig.subagentMaxConcurrency ?? 2);
  if (subagentMaxStepsEl) subagentMaxStepsEl.value = String(llmConfig.subagentMaxSteps ?? 6);
  const configured = Boolean(llmConfig.baseUrl && llmConfig.model);
  if (setupBanner) setupBanner.hidden = configured;
  setupIntroEl.hidden = configured;
  syncQuickControls();
}

function readApiDraft() {
  const conc = Number(subagentConcurrencyEl?.value);
  const subSteps = Number(subagentMaxStepsEl?.value);
  const draft = {
    language: getLang(),
    baseUrl: baseUrlEl.value.trim(),
    model: modelEl.value.trim(),
    toolMode: toolModeEl.value,
    reasoningEffort: reasoningEffortEl?.value || 'default',
    contextWindow: contextWindowEl.value ? contextWindowEl.valueAsNumber : DEFAULT_CONTEXT_WINDOW,
    maxTokens: maxTokensEl.value ? maxTokensEl.valueAsNumber : DEFAULT_MAX_TOKENS,
    subagentEnabled: subagentEnabledEl ? subagentEnabledEl.checked : true,
    subagentMaxConcurrency: Number.isFinite(conc) ? Math.max(1, Math.min(3, Math.trunc(conc))) : 2,
    subagentMaxSteps: Number.isFinite(subSteps) ? Math.max(2, Math.min(12, Math.trunc(subSteps))) : 6,
  };
  if (clearApiKeyPending) draft.apiKey = '';
  else if (apiKeyEl.value.trim()) draft.apiKey = apiKeyEl.value.trim();
  return draft;
}

function invalidTokenCount(input, value) {
  return input.validity.badInput || !Number.isInteger(value) || value < Number(input.min) || value > Number(input.max);
}

function renderMcp() {
  if (!levelsEl) return;
  ensurePanelStyle();
  const endpoint = `${location.origin}/mcp`;
  const config = JSON.stringify({ mcpServers: { 'tcu-callgraph': { type: 'http', url: endpoint } } }, null, 2);
  const ccCmd = `claude mcp add --transport http tcu-callgraph ${endpoint}`;
  const levels = LEVELS.map(
    (l) => `
    <label class="ai-level">
      <input type="radio" name="aiLevel" value="${l.key}" ${l.key === mcpLevel ? 'checked' : ''} ${envLocked ? 'disabled' : ''}>
      <span class="ai-level-text">
        <strong>${t(l.label)}${l.key === 'readwrite' ? t('ai.readwriteHint') : ''}</strong>
        <small>${t(l.desc)}</small>
      </span>
    </label>`
  ).join('');
  levelsEl.innerHTML = `
    <section class="ai-section">
      <h3>${t('ai.localConnection')}</h3>
      <div class="ai-endpoint">
        <code>${esc(endpoint)}</code>
        <button type="button" data-ai-copy="cc">${t('ai.copyCc')}</button>
        <button type="button" data-ai-copy="config">${t('ai.copyConfig')}</button>
      </div>
      <span role="status"></span>
    </section>
    <section class="ai-section"><h3>${t('ai.access')}</h3>${levels}</section>
    <section class="ai-section">
      <h3>${t('ai.prompts')}</h3>
      <div class="ai-prompts">${PROMPTS.map((prompt, index) => `<button type="button" data-ai-copy="${index}">${t(prompt.title)}</button>`).join('')}</div>
      <span role="status"></span>
    </section>`;
  for (const button of levelsEl.querySelectorAll('[data-ai-copy]')) {
    button.addEventListener('click', async () => {
      const key = button.dataset.aiCopy;
      const status = button.closest('.ai-section').querySelector('[role="status"]');
      try {
        const content = key === 'config' ? config : key === 'cc' ? ccCmd : t(PROMPTS[Number(key)].text);
        await navigator.clipboard.writeText(content);
        status.textContent = t('ai.copied');
      } catch {
        status.textContent = t('ai.clipboardError');
      }
    });
  }
  if (lockedEl) lockedEl.hidden = !envLocked;
  if (saveBtn) saveBtn.disabled = envLocked;
}

async function ensureChatProject() {
  const currentId = state.view?.projectId ?? chatProjectId;
  if (chatProjectId === null || currentId !== chatProjectId) {
    await loadProjectChats({ force: true });
  }
  return chatProjectId !== null && chatProjectId === (state.view?.projectId ?? chatProjectId);
}

async function compactChat() {
  if (!(await ensureChatProject()) || runsHere() || compacting || !freeToAsk(() => void compactChat())) return;
  const thread = activeThread();
  const projectId = chatProjectId;
  const messages = thread.messages;
  if (!messages.length) return;
  const compactMessages = messages.map(message => ({ ...message }));
  boundSavedCodeAttachments([{ messages: compactMessages }]);
  const isCurrent = () => chatProjectId === projectId && chatThreads.includes(thread) && thread.messages === messages;
  const before = historyUsage(thread).tokens;
  const controller = new AbortController();
  compacting = { thread, controller };
  updateChatControls();
  setChatStatus(() => t('ai.compacting'));
  try {
    const result = await api.compactChat({ language: getLang(), projectId, threadId: thread.id, messages: compactMessages }, controller.signal);
    if (result?.ok === false) throw new Error(result.error);
    if (!Array.isArray(result?.messages)) throw new Error(t('ai.compactInvalid'));
    if (!isCurrent()) return;
    if (result.compacted === false) {
      if (activeChatId === thread.id) setChatStatus(() => t('ai.compactShort'));
      return;
    }
    thread.messages = result.messages;
    delete thread.omittedMessages;
    const after = result.afterTokens ?? historyUsage(thread).tokens;
    // 旧的实测用量说的是压缩前的内容，不能再用来描述当前占用。
    for (const msg of thread.messages) delete msg.metrics;
    delete thread.metrics;
    thread.updatedAt = Date.now();
    renderChatBar();
    persistChats();
    if (activeChatId === thread.id) {
      renderThreadMessages();
      setChatStatus(() => t(result.byModel === false && llmConfig.model ? 'ai.compactedLocal' : 'ai.compacted', { before: formatTokens(result.beforeTokens ?? before), after: formatTokens(after) }));
    }
  } catch (err) {
    if (isCurrent() && activeChatId === thread.id) setChatStatus(() => t('ai.compactFailed', { error: err.message }), true);
  } finally {
    if (compacting?.controller === controller) {
      compacting = null;
      if (chatThreads.length) updateChatControls();
    }
  }
}

async function saveViewBookmark(name) {
  if (!name) {
    setChatStatus(() => t('ai.nameBookmark'), true);
    composer.input.focus();
    return;
  }
  const projectId = state.view?.projectId;
  if (projectId == null || !state.roots.length) {
    setChatStatus(() => t('ai.bookmarkRoot'), true);
    return;
  }
  const threadId = activeChatId;
  const isCurrent = () => activeChatId === threadId && state.view?.projectId === projectId && !runsHere() && !compactsHere();
  const draft = composer.input.value;
  composer.input.value = '';
  setChatStatus(() => t('ai.savingBookmark'));
  try {
    const result = await api.saveBookmark({
      projectId, name, roots: state.roots, expansions: state.expansions,
      up: state.up, down: state.down, group: state.group, groupMode: state.groupMode, vars: [...state.vars],
    });
    if (!result?.ok) throw new Error(result?.error || t('common.requestFailed'));
    if (isCurrent()) setChatStatus(() => t(result.overwritten ? 'ai.bookmarkUpdated' : 'ai.bookmarkSaved', { name }));
  } catch (err) {
    if (isCurrent()) {
      if (!composer.input.value) composer.input.value = draft;
      setChatStatus(() => t('ai.bookmarkFailed', { error: err.message || err }), true);
    }
  }
}

async function sendPrompt(rawText, uiContext = composer.context(), options = {}) {
  const inputEl = composer.input;
  let readOnly = options.readOnly === true;
  if (uiContext && ('uiContext' in uiContext || 'readOnly' in uiContext)) {
    readOnly ||= uiContext.readOnly === true;
    uiContext = uiContext.uiContext ?? composer.context();
  }
  const rawInput = String(rawText ?? inputEl.value).trim();
  if (rawText == null && rawInput === composer.readDraft) readOnly = true;
  if (!rawInput) return;
  const submittedProjectId = state.view?.projectId ?? chatProjectId;
  if (chatProjectId != null && chatProjectId !== submittedProjectId) return;
  // 插话排队时读者可能已经在看别的对话，仍然在它自己的对话里接着问。
  const submittedThreadId = options.thread?.id ?? activeChatId;
  const restored = !options.original && !options.queued && restoredTurn?.projectId === chatProjectId &&
    restoredTurn?.threadId === submittedThreadId ? restoredTurn : null;
  const restoring = rawText == null ? restored : null;
  let accessMode = readOnly || restored?.accessMode === 'read' ? 'read' : options.accessMode ?? composer.mode;
  if (restoring?.retryOf && restoring.accessMode === accessMode && rawInput === restoring.draft) {
    options = { ...options, retryOf: restoring.retryOf };
  }
  composer.closeMenus();
  popovers.close();
  if (rawInput === '/new' || rawInput === '/clear') {
    pendingSteer = null;
    inputEl.value = '';
    if (await ensureChatProject()) {
      startNewThread();
      setChatStatus(() => t('ai.createdChat'));
    }
    return;
  }
  if (rawInput === '/compact') {
    if (runsHere() || compacting) {
      setChatStatus(() => t('ai.waitCompact'));
      return;
    }
    inputEl.value = '';
    await compactChat();
    return;
  }
  if (compacting) { setChatStatus(() => t('ai.run.compacting')); return; }
  if (rawInput === BOOKMARK_COMMAND || rawInput.startsWith(BOOKMARK_COMMAND + ' ')) {
    if (active) {
      setChatStatus(() => t('ai.waitBookmark'));
      return;
    }
    // A named command submitted in the composer saves exactly that bookmark without an AI turn.
    if (accessMode === 'read' && (rawText != null || restoring)) {
      setChatStatus(() => t(restored ? 'ai.recovery.readDraft' : 'ai.bookmarkEnter'), true);
      return;
    }
    await saveViewBookmark(rawInput.slice(BOOKMARK_COMMAND.length).trim());
    return;
  }
  let text = rawInput;
  const slashMatch = /^\/(present|check|flow|impact|subagent|git|labels|build)(?:\s+([\s\S]*))?$/i.exec(rawInput);
  if (slashMatch) {
    const cmd = slashMatch[1].toLowerCase();
    const rest = (slashMatch[2] || '').trim();
    // 带自定义参数的指令可以同时要求操作，保留用户写下的意图。
    if (!rest && ['check', 'flow', 'impact', 'subagent', 'build'].includes(cmd)) { readOnly = true; accessMode = 'read'; }
    if (cmd === 'check') {
      text = rest ? t('ai.slash.check', { rest }) : t('ai.slash.checkAll');
    } else if (cmd === 'present') {
      text = t('ai.slash.present', { subject: rest || t('ai.slash.presentDefault') });
    } else if (cmd === 'flow') {
      text = t('ai.slash.flow', { subject: rest || t('ai.slash.flowDefault') });
    } else if (cmd === 'impact') {
      text = t('ai.slash.impact', { subject: rest || t('ai.slash.impactDefault') });
    } else if (cmd === 'subagent') {
      text = t('ai.slash.subagent', { subject: rest || t('ai.slash.subDefault') });
    } else if (cmd === 'git') {
      text = rest || t('ai.quickPrompt.git');
    } else if (cmd === 'labels') {
      text = rest || t('ai.quickPrompt.labels');
    } else if (cmd === 'build') {
      text = [t('ai.quickPrompt.build'), rest].filter(Boolean).join('\n');
    }
  }
  if (runsHere()) {
    pendingSteer = {
      text: rawInput,
      options: { ...options, accessMode, queued: true },
      uiContext,
      readOnly,
      threadId: activeChatId,
      projectId: chatProjectId,
      gen: chatGeneration,
    };
    inputEl.value = '';
    setChatStatus(() => t('ai.steering'));
    active.abort.abort();
    return;
  }
  if (!llmConfig.baseUrl || !llmConfig.model) {
    // 问题留在输入框里，配置好就能发。
    if (rawText != null && !inputEl.value) inputEl.value = options.show || rawInput;
    openSettings('model');
    setApiStatus(() => t('ai.api.required'), true);
    return;
  }
  if (!options.thread && !freeToAsk(() => void sendPrompt(rawText, uiContext, options))) return;
  if (!(await ensureChatProject()) || active || compacting ||
      (submittedProjectId !== null && submittedProjectId !== chatProjectId) ||
      (options.thread ? !chatThreads.includes(options.thread) : submittedThreadId && submittedThreadId !== activeChatId)) return;
  // 当前会话保留用户选择的权限；本轮（含排队指令）使用提交时确定的 accessMode。
  const thread = options.thread ?? activeThread();
  const threadId = thread.id;
  const myProjectId = chatProjectId;
  const myGen = chatGeneration;
  const turnMessages = thread.messages;
  const turnId = crypto.randomUUID?.() ?? `turn_${Date.now()}_${Math.random().toString(36).slice(2)}`;

  if (!thread.customTitle && thread.title === NEW_THREAD_TITLE) {
    thread.title = titleOf({ text: rawInput, show: options.show }) || NEW_THREAD_TITLE;
  }
  const historySnapshot = options.original?.history ?? chatHistory(turnMessages);

  const taken = options.original ? null : composer.attachments.take();
  const stagedImages = taken?.images ?? options.original.stagedImages ?? [];
  const files = taken?.files ?? options.original.files ?? [];
  const images = options.original ? options.original.images || [] : stagedImages.map(({ dataUrl, label }) => ({ dataUrl, label }));
  const attachments = options.original ? options.original.attachments || [] : sanitizeCodeAttachments(files.map(composer.attachments.contentOf));
  if (restoring || (options.retryOf && restoredTurn?.retryOf === options.retryOf)) restoredTurn = null;
  const selectionSummary = summarizeContext(uiContext);
  const sentItems = uiContext?.items || [];
  const sentContext = composer.labelsOf(sentItems)
    .map(({ icon: iconName, name, tag }, i) => ({ icon: iconName, name, ...(tag && { tag }), kind: sentItems[i].kind, ...(sentItems[i].path && { path: sentItems[i].path }), id: sentItems[i].edgeKey || sentItems[i].path || describeChip(sentItems[i]).ids?.join(' ↔ ') || '' }));
  const userEntry = {
    role: 'user', text: rawInput,
    ...(options.show && options.show !== rawInput ? { show: options.show } : {}),
    pendingTurn: { turnId, mode: accessMode, hasContext: Boolean(images.length || attachments.length || uiContext) },
    ...(selectionSummary ? { selectionSummary } : {}),
    ...(sentContext.length ? { sentContext } : {}),
    ...(images.length ? { attachedImages: images, imageCount: images.length } : {}),
    ...(attachments.length ? { attachedFiles: attachments } : {}),
  };
  thread.messages.push(userEntry);
  sentInputs.set(userEntry, { images, attachments, uiContext, history: historySnapshot, files, stagedImages });
  thread.updatedAt = Date.now();
  const controller = new AbortController(), finished = Promise.withResolvers();
  const mine = active = { thread, user: userEntry, abort: controller, done: finished.promise };
  renderChatBar();
  persistChats(myProjectId, [thread]);

  if (!options.original || inputEl.value.trim() === rawInput) inputEl.value = '';
  popovers.close();
  const ui = runsHere() ? talk.begin(userEntry) : talk.offstage(thread.messages.filter(message => message.role === 'user').length);
  ui.box.dataset.of = threadId;
  updateChatControls();
  if (runsHere()) setChatStatus();

  let terminalReceived = false;
  let thinking = '';
  let thinkingDelta = '';
  let thinkingSince = null;
  let thinkingSeconds = 0;
  let doubted = ''; // 结论下面那一格现在写的是什么
  let stepText = ''; // 当前步骤的正文，之前步骤的长说明在 narration 中
  let narration = [];
  const streamedText = () => (narration.length ? [...narration, stepText].filter(Boolean).join('\n\n') : stepText);
  let prose = null; // 正文；收到第一段文字前这里显示的是连接状态
  let metrics;
  const collectedTools = []; // 步骤、过程中说的话和换了方式，按先后；执行中的步骤 outcome 为 run
  let evidence = [];
  const collectedSubagents = [];
  const run = { tools: collectedTools, subagents: collectedSubagents, thinking: '', thinkingLive: false, running: true, writing: false, status: '', startedAt: Date.now(), mode: accessMode };
  const log = logs.create(ui.box, run);
  ui.box.prepend(log.el);
  Object.assign(mine, { box: ui.box, log, state: run });
  answers.layout();
  const collectedChains = [];
  let collectedPresentation = null;
  let collectedHealthReport = null;
  let collectedChangeset = null;
  let dirtyText = false;
  let dirtyLog = false;
  let dirtyMetrics = false;
  let dirtyScroll = false;
  let paintTimer = 0, paintFrame = 0;
  const isCurrent = () => myGen === chatGeneration && chatProjectId === myProjectId &&
    thread.messages === turnMessages && chatThreads.includes(thread);
  const isVisible = () => isCurrent() && activeChatId === threadId;
  const joinThinking = (part) => [thinking, part].filter(Boolean).join('\n\n');
  const showText = (text, streaming = false) => {
    if (!prose) {
      prose = answers.write(ui.text, userEntry);
      talk.adopt(ui.box, null, prose);
    }
    prose.set(text, { streaming });
  };
  /** 结论下面写明没有查成的、画布改了什么。工具都结束以后才开始写回答，这时已经知道，和第二段一起出现。 */
  const showAside = (message, live = false) => {
    const seen = JSON.stringify([message.tools, message.subagents, message.changeset, live]);
    if (seen === doubted) return;
    doubted = seen;
    talk.aside(ui.box, message, { text: splitAnswer(message).text, log, running: live });
  };
  const settled = () => {
    const message = { text: streamedText(), tools: collectedTools.map(tool => ({ ...tool })), subagents: collectedSubagents.map(sub => ({ ...sub })), changeset: collectedChangeset };
    settleSteps(message.tools, message.subagents);
    return message;
  };
  const touchLog = () => { dirtyLog = true; scheduleStreamPaint(); };
  const cancelPaint = () => {
    clearTimeout(paintTimer);
    cancelAnimationFrame(paintFrame);
    paintTimer = paintFrame = 0;
  };
  const flushStreamPaint = (force = false) => {
    cancelPaint();
    if (!force && isCanvasDragging()) {
      // 画布正在平移或拖拽节点/容器时暂缓流式 DOM 重排，避免抢占主线程造成画布掉帧；松手后立刻补刷。
      paintTimer = setTimeout(() => flushStreamPaint(false), 120);
      return;
    }
    if (dirtyLog) {
      dirtyLog = false;
      run.thinking = joinThinking(thinkingDelta);
      run.thinkingLive = thinkingSince !== null;
      log.update();
    }
    if (dirtyText) {
      dirtyText = false;
      showText(streamedText(), true);
      if (stepText) showAside(settled(), true);
    }
    if (dirtyMetrics) {
      dirtyMetrics = false;
      renderTelemetry(mine, metrics);
    }
    if (dirtyScroll) {
      dirtyScroll = false;
      if (isVisible()) grew();
    }
  };
  let lastPaintAt = 0;
  /** 跟着动画帧绘制，最多每秒约 30 次，再快读者也分辨不出。页面在后台时没有动画帧，由定时器兜底。 */
  const scheduleStreamPaint = () => {
    if (paintTimer) return;
    paintTimer = setTimeout(() => flushStreamPaint(false), isCanvasDragging() ? 120 : 250);
    const nextFrame = (now) => {
      if (now - lastPaintAt < 30) { paintFrame = requestAnimationFrame(nextFrame); return; }
      lastPaintAt = now;
      flushStreamPaint(false);
    };
    if (!isCanvasDragging()) paintFrame = requestAnimationFrame(nextFrame);
  };
  mine.flush = () => flushStreamPaint(true);
  const stopThinking = () => {
    if (thinkingSince !== null) thinkingSeconds += (performance.now() - thinkingSince) / 1000;
    thinkingSince = null;
    dirtyLog = true;
  };
  /** 执行结束：找出后面补上了的步骤，记录停在最后的样子。 */
  const finishLog = () => {
    settleSteps(collectedTools, collectedSubagents);
    dirtyLog = false;
    Object.assign(run, { thinking: joinThinking(thinkingDelta), metrics });
    log.finish();
  };
  const commitAssistantMsg = ({ tools = collectedTools, ...entry }) => {
    if (!isCurrent()) return;
    delete userEntry.pendingTurn;
    const saved = {
      role: 'assistant',
      thinking: joinThinking(thinkingDelta),
      thinkingSeconds,
      tools,
      metrics,
      mode: accessMode,
      ...(collectedSubagents.length ? { subagents: collectedSubagents.map(({ running, now, ...sub }) => sub) } : {}),
      ...(accessMode === 'read' ? { readTurn: true } : {}),
      ...(evidence.length ? { evidence } : {}),
      ...entry,
    };
    turnMessages.push(saved);
    answers.own(ui.text, saved);
    if (metrics) thread.metrics = metrics;
    thread.updatedAt = Date.now();
    // 最近活跃对话排到最前
    chatThreads.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    renderChatBar();
    persistChats(myProjectId, [thread]);
    // 读者正在看别的对话：说一声。自己停下的不用说。
    if (!isVisible() && !saved.stopped) answeredElsewhere(thread, saved);
    return saved;
  };
  const isSteerQueuedForThisTurn = () => Boolean(
    pendingSteer && pendingSteer.threadId === threadId &&
    pendingSteer.projectId === myProjectId && pendingSteer.gen === myGen
  );
  const recoverDisconnected = async () => {
    if (!isCurrent()) return;
    if (collectedChangeset) { delete userEntry.pendingTurn; return; }
    const recovered = await readTurnChangeset(turnId, myProjectId);
    if (recovered !== undefined && isCurrent()) {
      delete userEntry.pendingTurn;
      collectedChangeset = recovered.changeset;
    }
  };
  let recoveryLookup;
  let failure = null; // 出错的种类和状态码，供界面说明原因
  const finishInterrupted = (message, stopped = false) => {
    if (!isCurrent()) return;
    stopThinking();
    for (const step of collectedTools) if (step.outcome === 'run') Object.assign(step, { outcome: 'stop', ok: false, summary: t('ai.interrupted') });
    for (const sub of collectedSubagents) if (sub.running) Object.assign(sub, { running: false, ok: false, summary: t('ai.interrupted') });
    const received = streamedText();
    const partial = Boolean(collectedTools.some(tool => tool.name) || received);
    finishLog();
    const recovering = readTurnStatus(turnId, threadId);
    const interruptedText = [received, message].filter(Boolean).join('\n\n');
    cancelPaint();
    dirtyText = false;
    showText(received);
    ui.box.classList.toggle('error', !stopped);
    ui.box.classList.toggle('partial', !stopped && Boolean(received));
    recoveryLookup = recovering.then(status => {
      if (!isCurrent()) return;
      const changeset = status.changeset || collectedChangeset;
      const steering = stopped && isSteerQueuedForThisTurn();
      if (steering && !partial && !changeset && status.canRetry) { ui.box.remove(); return; }
      const entry = commitAssistantMsg({
        text: interruptedText,
        error: !stopped,
        ...(stopped ? { stopped: true } : failure || {}),
        ...(!stopped && received ? { partial: true } : {}),
        ...(changeset ? { changeset } : {}),
        // 停下或中断以前已经查到的路径照样留着。
        ...(collectedChains.length ? { chains: collectedChains } : {}),
        ...(collectedPresentation ? { presentation: collectedPresentation } : {}),
        recovery: {
          turnId, mode: accessMode,
          state: changeset ? 'changed' : status.canRetry ? 'safe' : 'unknown',
          hasContext: Boolean(images.length || attachments.length || uiContext),
        },
      });
      interruptedInputs.set(entry, { images, attachments, uiContext, history: historySnapshot, files, stagedImages });
      if (!isVisible()) return;
      if (changeset) undo.fresh(changeset.id);
      log.update();
      if (messagesEl.contains(ui.box)) { talk.adopt(ui.box, entry, prose); showAside(entry); talk.settle(ui.box, entry); }
      else renderThreadMessages({ keep: true });
      if (!steering && status.canRetry && (composer.mode === 'read' || composer.mode === accessMode) && !inputEl.value && !entry.recovery.hasContext &&
          !composer.attachments.size && !composer.pinned.length) {
        inputEl.value = rawInput;
        restoredTurn = { threadId, projectId: myProjectId, accessMode, retryOf: turnId, draft: rawInput };
      }
    });
  };
  const handleLine = (line) => {
    if (!isCurrent() || terminalReceived || !line.trim()) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === 'status') {
      run.status = ev.text || '';
      touchLog();
    } else if (ev.type === 'thinking_delta') {
      thinkingSince ??= performance.now();
      thinkingDelta += ev.delta || '';
      dirtyScroll = true;
      touchLog();
    } else if (ev.type === 'thinking') {
      thinking = joinThinking(ev.text || thinkingDelta);
      thinkingDelta = '';
      stopThinking();
      dirtyScroll = true;
      scheduleStreamPaint();
    } else if (ev.type === 'text_delta') {
      if (thinkingSince !== null) stopThinking();
      stepText += ev.delta || '';
      if (!run.writing && stepText.trim()) { run.writing = true; dirtyLog = true; }
      dirtyText = true;
      dirtyScroll = true;
      scheduleStreamPaint();
    } else if (ev.type === 'narration') {
      // 本步的长说明会随最终回复保留，下一步的正文接在它后面。
      narration.push(ev.text || stepText);
      stepText = '';
      dirtyText = true;
      scheduleStreamPaint();
    } else if (ev.type === 'fallback') {
      collectedTools.push({ fallback: ev.text });
      touchLog();
    } else if (ev.type === 'tool_start') {
      if (thinkingSince !== null) stopThinking();
      if (stepText.trim()) {
        // 「我再查一下」这类过渡短句移到步骤里，正文只留下回答。
        collectedTools.push({ note: stepText.trim() });
        stepText = '';
        dirtyText = true;
      }
      const { type, arguments: _args, ...step } = ev;
      collectedTools.push({ ...step, target: typeof ev.target === 'string' ? ev.target : '', outcome: 'run' });
      Object.assign(run, { writing: false, status: '' });
      touchLog();
    } else if (ev.type === 'tool_end') {
      const { type, arguments: _args, evidence: read, ...step } = ev;
      const tool = { ...step, ok: ev.ok !== false, summary: ev.summary || '' };
      const index = collectedTools.findIndex(item => item.outcome === 'run' && (ev.callId ? item.callId === ev.callId : item.name === tool.name));
      if (index >= 0) collectedTools[index] = tool; else collectedTools.push(tool);
      touchLog();
      if (read?.length) evidence = sourceEvidence([...evidence, ...read]);
    } else if (ev.type?.startsWith('subagent_')) {
      const { type, index, seedSymbols, chains, stepId, tool, ...facts } = ev;
      let sub = collectedSubagents.find(item => item.id === ev.id);
      if (type === 'subagent_start') collectedSubagents.push(sub = { ...facts, running: true, steps: 0, summary: '' });
      if (!sub) return;
      if (type === 'subagent_tool') sub.now = { name: ev.name, op: ev.op, action: ev.action };
      else if (type === 'subagent_progress') Object.assign(sub, { steps: ev.steps ?? sub.steps + 1, now: null });
      else if (type === 'subagent_end') Object.assign(sub, facts, { running: false, now: null, ok: ev.ok !== false, summary: ev.summary || '', steps: ev.steps ?? sub.steps });
      touchLog();
    } else if (ev.type === 'chains' && Array.isArray(ev.chains)) {
      for (const ch of ev.chains) {
        if (ch && !collectedChains.some((x) => x.id === ch.id)) collectedChains.push(ch);
      }
    } else if (ev.type === 'presentation' && ev.presentation) {
      collectedPresentation = ev.presentation;
    } else if (ev.type === 'health_report' && ev.report) {
      collectedHealthReport = ev.report;
    } else if (ev.type === 'canvas_overlay') {
      setAiOverlay(ev.action === 'clear' ? null : {
        action: ev.action || 'highlight',
        nodeIds: ev.nodeIds || [],
        edgeKeys: ev.edgeKeys || [],
        label: ev.label, origin: { threadId, turn: Number(ui.box.dataset.turn), el: ui.box },
      });
    } else if (ev.type === 'changeset' && ev.changesetId) {
      collectedChangeset = { id: ev.changesetId, ops: ev.ops || [] };
      undo.fresh(ev.changesetId);
    } else if (ev.type === 'metrics') {
      metrics = ev;
      dirtyMetrics = true;
      scheduleStreamPaint();
    } else if (ev.type === 'done' || ev.type === 'question') {
      delete userEntry.pendingTurn;
      terminalReceived = true;
      flushStreamPaint(true);
      if (ev.thinking) {
        thinking = ev.thinking;
        thinkingDelta = '';
      }
      metrics = ev.metrics || metrics;
      stopThinking();
      const entry = {};
      // 步骤以随执行收到的为准，过程中说的话也在里面；只收到最后一条时用它带的清单。
      if (!collectedTools.some(tool => tool.name) && Array.isArray(ev.toolLog)) collectedTools.push(...ev.toolLog.map(({ arguments: _args, ...tool }) => tool));
      if (!collectedSubagents.length && Array.isArray(ev.subagents)) collectedSubagents.push(...ev.subagents.map(({ index, ...sub }) => ({ ...sub, ok: sub.ok !== false })));
      if (ev.readComplete) entry.readComplete = true;
      if (ev.endReason) entry.endReason = ev.endReason;
      const finalChains = Array.isArray(ev.chains) && ev.chains.length ? ev.chains : collectedChains;
      if (finalChains.length) entry.chains = finalChains;
      const finalPres = ev.presentation || collectedPresentation;
      if (finalPres) entry.presentation = finalPres;
      const finalHealth = ev.healthReport || collectedHealthReport;
      if (finalHealth) entry.healthReport = finalHealth;
      const finalChangeset = ev.changeset || collectedChangeset;
      if (finalChangeset?.id) entry.changeset = finalChangeset;

      if (ev.type === 'question' || ev.awaitingUser) {
        entry.text = ev.question || t('ai.confirmOptions');
        entry.questionOptions = Array.isArray(ev.options) ? ev.options : [];
        entry.allowCustom = ev.allowCustom !== false;
      } else {
        const explained = Array.isArray(ev.narration) ? ev.narration : narration;
        entry.text = [...explained, ev.answer || stepText].filter(Boolean).join('\n\n') || t('ai.done');
        entry.completed = true;
        const suggestions = sanitizeSuggestions(ev.suggestions);
        if (suggestions.length) entry.suggestions = suggestions;
      }
      // 与已显示内容一致时不动 DOM，读者选中的文字和滚动位置都保持原样。
      cancelPaint();
      showText(entry.text);
      if (finalChangeset?.id) undo.fresh(finalChangeset.id);
      settleSteps(collectedTools, collectedSubagents);
      const saved = commitAssistantMsg(entry);
      if (saved) talk.adopt(ui.box, saved, prose);
      finishLog();
      // 只是反问一句，没有查过什么：不写「直接回答」。
      if (entry.questionOptions?.length && !collectedTools.length) log.el.remove();
      if (isVisible()) say(t('ai.log.finished'));
      if (saved && isVisible()) {
        if (messagesEl.contains(ui.box)) { showAside(saved); talk.settle(ui.box, saved); log.update(); } else renderThreadMessages({ keep: true });
      }
    } else if (ev.type === 'error') {
      delete userEntry.pendingTurn;
      collectedChangeset = ev.changeset || collectedChangeset;
      terminalReceived = true;
      flushStreamPaint(true);
      if (ev.errorCode || ev.status) failure = { ...(ev.errorCode && { errorCode: ev.errorCode }), ...(ev.status && { errorStatus: ev.status }) };
      finishInterrupted(ev.error || t('ai.failed'));
    }
  };
  const canvasLayout = buildCanvasLayoutSnapshot();
  let streamTimer = setTimeout(() => controller.abort(new Error(t('ai.connectTimeout'))), 15_000);
  let reader;
  try {
    const res = await api.aiChat({
      language: getLang(), prompt: text, turnId, accessMode,
      ...(readOnly ? { readOnly: true } : {}),
      ...(options.retryOf ? { retryOf: options.retryOf } : {}),
      history: historySnapshot,
      at: state.at || 0,
      threadId,
      uiContext,
      ...(images.length ? { images } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(canvasLayout ? { canvasLayout } : {}),
    }, controller.signal);
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    if (isCurrent() && !options.original) composer.sent(uiContext);
    reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      clearTimeout(streamTimer);
      streamTimer = setTimeout(() => controller.abort(new Error(t('ai.responseTimeout'))), 420_000);
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) handleLine(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);
    if (!terminalReceived) {
      await recoverDisconnected();
      finishInterrupted(t('ai.disconnected'));
    }
  } catch (err) {
    if (!terminalReceived) {
      await recoverDisconnected();
      const stopped = err.name === 'AbortError';
      finishInterrupted(stopped ? t('ai.stopped') : (err.message || String(err)), stopped);
    }
  } finally {
    cancelPaint();
    mine.flush = null;
    clearTimeout(streamTimer);
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (recoveryLookup) await recoveryLookup;
    let steer = null;
    if (active === mine) {
      active = null;
      if (isSteerQueuedForThisTurn() && isCurrent()) steer = pendingSteer;
      pendingSteer = null;
      renderChatBar();
      updateChatControls();
      runState.paint();
    }
    // 正在回答时点不了的按钮现在可以点了。
    if (isVisible() && !steer) { talk.refreshLast(); talk.places.refresh(); composer.refresh(); }
    finished.resolve();
    if (steer) void sendPrompt(steer.text, steer.uiContext, { ...steer.options, readOnly: steer.readOnly, ...(!isVisible() && { thread }) });
  }
}

function closeDrawer() {
  drawer.classList.remove('show');
  btn.setAttribute('aria-expanded', 'false');
  btn.focus({ preventScroll: true });
}

function revealCanvas() {
  if (!singlePane.matches || !drawer.classList.contains('show')) return;
  closeDrawer();
  link.left(true);
  const canvas = document.getElementById('cv');
  canvas.scrollIntoView({ block: 'nearest' });
  canvas.focus({ preventScroll: true });
}

function showDrawer(showSetup = false) {
  if (drawer.classList.contains('show')) return apiConfigLoad;
  drawer.classList.add('show');
  link.left(false);
  btn.setAttribute('aria-expanded', 'true');
  if (singlePane.matches) closeBtn.focus({ preventScroll: true });
  showApiOnOpen = showSetup;
  // 关闭期间积累的内容在可见后才量得出宽度。
  composer.refresh();
  talk.places.changed();
  void loadProjectChats();
  if (!apiConfigLoad) {
    const previousConfig = llmConfig;
    apiConfigLoad = api.aiConfig().catch(() => null).then((result) => {
      if (llmConfig === previousConfig) {
        if (result?.config) llmConfig = result.config;
        if (result?.overhead) promptOverheads = result.overhead;
        syncApiForm();
      }
      prefetchModelsForQuickPicker();
      if (showApiOnOpen && (!llmConfig.baseUrl || !llmConfig.model)) openSettings('model');
    }).finally(() => { apiConfigLoad = null; });
    void api.mcpConfig().catch(() => null).then((config) => {
      if (config) {
        mcpLevel = config.level;
        envLocked = config.source === 'env';
      }
      renderMcp();
    });
  }
  return apiConfigLoad;
}

document.addEventListener('cg:selection-changed', (event) => composer.select(event.detail));
document.addEventListener('cg:pair-flow-cleared', ({ detail: ids }) => {
  const selection = ids.length === 1 ? { kind: 'node', id: ids[0] } : { kind: 'pair', ids };
  if (selectionKey(composer.candidate) === selectionKey(selection)) composer.select(null);
});
document.addEventListener('cg:ask-ai', async (event) => {
  const { prompt, ...selection } = event.detail || {};
  composer.select(selection, true);
  if (selection?.kind) composer.attach(selection, { quiet: true });
  const uiContext = composer.context();
  const projectId = state.view?.projectId;
  const threadId = activeChatId;
  const configLoad = showDrawer();
  closeSettings();
  composer.input.focus({ preventScroll: true });
  if (typeof prompt !== 'string' || !prompt.trim()) return;
  await configLoad;
  if (!drawer.classList.contains('show') || state.view?.projectId !== projectId || (threadId && activeChatId !== threadId)) return;
  if (runsHere() || compacting || !llmConfig.baseUrl || !llmConfig.model) {
    prefillPrompt(prompt);
  } else {
    await sendPrompt(prompt, { uiContext });
  }
});

const seenBookmarkEvents = new WeakSet();
function handleBookmarkChanged(e) {
  if (!e || seenBookmarkEvents.has(e)) return;
  seenBookmarkEvents.add(e);
  const bm = e.detail?.bookmark || null;
  if (!bm?.id || !chatThreads.length) return;
  const th = activeThread();
  if (!th.messages.length) {
    th.bookmarkId = bm.id;
    th.bookmarkName = bm.name || '';
    persistChats();
    return;
  }
  if (th.bookmarkId === bm.id) return;
  const bind = (thread) => { Object.assign(thread, { bookmarkId: bm.id, bookmarkName: bm.name || '' }); renderChatBar(); persistChats(); };
  composer.notice(() => t('ai.bookmarkSwitch', { name: bm.name }), { ic: 'bookmark', acts: [
    { label: () => t('ai.bookmarkNewChat'), run: () => { startNewThread(); bind(activeThread()); } },
    { label: () => t('ai.bookmarkBind'), run: () => { if (chatThreads.includes(th)) bind(th); } },
    { label: () => t('ai.dismiss') },
  ] });
}
document.addEventListener('cg:bookmark-changed', handleBookmarkChanged);
window.addEventListener('cg:bookmark-changed', handleBookmarkChanged);

/* ---------- 输入区 ---------- */

/** run：选了就执行；fill：放进输入框等着补上对象。edit：会改画布，只读时先问一次。 */
const COMMANDS = [
  { icon: 'data', cmd: '/flow' }, { icon: 'branch', cmd: '/impact' }, { icon: 'pair', cmd: '/subagent' }, { icon: 'search', cmd: '/find', draft: 'ai.findDraft' },
  { icon: 'check', cmd: '/check', run: true }, { icon: 'git', cmd: '/git', run: true }, { icon: 'build', cmd: '/build', run: true }, { icon: 'play', cmd: '/present', edit: true },
  { icon: 'tag', cmd: '/labels', run: true, edit: true }, { icon: 'bookmark', cmd: '/bookmark', edit: true }, { icon: 'compact', cmd: '/compact', run: true }, { icon: 'add', cmd: '/new', run: true },
];
const commandList = () => COMMANDS.map(command => ({ ...command, label: t('ai.cmd.' + command.cmd.slice(1)) }));
function runCommand({ cmd, run, draft, edit, label }) {
  if (!run) { composer.fill(draft ? t(draft) : `${cmd} `); return; }
  composer.input.value = '';
  const go = () => void sendPrompt(cmd, undefined, edit ? { accessMode: 'edit' } : {});
  if (edit) composer.needEdit(label, go); else go();
}
/** 快满时的出路：新对话带上问过的函数和读过的文件，不带长文。 */
function carryOver() {
  popovers.close();
  const { messages } = activeThread(), draft = composer.input.value;
  const items = [...messages.flatMap(message => message.sentContext || []).map(fromSaved), ...messages.flatMap(message => message.evidence || []).map(({ file }) => ({ kind: 'file', path: file, label: file.split('/').pop() }))].filter(Boolean);
  const unique = [...new Map(items.map(item => [selectionKey(item), item])).values()];
  startNewThread();
  for (const item of unique) if (!composer.attach(item, { quiet: true })) break;
  if (draft) composer.fill(draft);
  setChatStatus(() => t('ai.usage.carried', { n: composer.pinned.length }));
}
const openModelSettings = () => { openSettings('model'); (llmConfig.baseUrl ? modelEl : baseUrlEl).focus(); };

const composer = createComposer({
  panel: drawer, popovers, answers, commands: commandList,
  host: {
    running: runsHere, compacting: compactsHere, configured: () => Boolean(llmConfig.baseUrl && llmConfig.model),
    ready: () => Boolean(activeChatId) && chatProjectId != null && chatProjectId === state.view?.projectId,
    config: () => llmConfig, models: () => fetchedModels, efforts: () => Object.entries(EFFORT_KEYS).map(([level, key]) => [level, t(key)]), effort: () => t(EFFORT_KEYS[llmConfig.reasoningEffort] || EFFORT_KEYS.default),
    pickModel: (id) => { if (id !== llmConfig.model) void saveQuickConfig({ model: id }, () => t('ai.modelSwitched', { name: id })); },
    pickEffort: (level) => { if (level !== (llmConfig.reasoningEffort || 'default')) void saveQuickConfig({ reasoningEffort: level }, () => t('ai.effortSwitched', { effort: t(EFFORT_KEYS[level]) })); },
    settings: openModelSettings,
    usage: currentUsage, compact: () => { popovers.close(); void compactChat(); }, carry: carryOver,
    usageBody: () => { const { metrics, messages } = activeThread(), measured = metrics || messages.findLast(message => message.metrics)?.metrics; return usageBody(currentUsage(), { total: messages.length, measured: measured?.estimated ? null : measured, busy: runsHere() || Boolean(compacting), act: { compact: () => { popovers.close(); void compactChat(); }, carry: carryOver, settings: () => { popovers.close(); openSettings('model'); contextWindowEl.focus(); } } }); },
    restored: () => (restoredTurn?.threadId === activeChatId && restoredTurn?.projectId === chatProjectId ? restoredTurn : null),
    edited() { const { value } = composer.input; if (restoredTurn && (!value || (restoredTurn.retryOf && value.trim() !== restoredTurn.draft))) restoredTurn = null; },
    lastQuestion: () => activeThread().messages.findLast(message => message.role === 'user')?.text || '',
    followups, send: (text, { context, ...options } = {}) => sendPrompt(text, context ?? composer.context(), options), stop: stopAnswer, command: runCommand,
    search: (text, limit) => api.aiSearch(text, limit), locate: locateItem, highlight: highlightItem,
    openImage: image => openImageLightbox(image.dataUrl, `${image.label} (${image.width}×${image.height})`),
    still: paint => talk.places.still(paint), say,
  },
});

if (lightboxCloseEl) lightboxCloseEl.addEventListener('click', closeImageLightbox);
if (lightboxEl) lightboxEl.addEventListener('click', (e) => {
  if (e.target === lightboxEl) closeImageLightbox();
});
// 画布拖拽松手后立刻补刷被暂缓的 AI 流式 DOM 更新，保证拖动零卡顿且松手即时同步。
for (const event of ['pointerup', 'pointercancel']) window.addEventListener(event, () => active?.flush?.(), { passive: true });
// 切换工程时自动隔离并切换到目标工程的独立对话列表
document.addEventListener('cg:project-changed', () => {
  state.aiHover = null;
  stopCamAnim();
  setAiOverlay(null);
  showEmptyChat();
  threads.stopRename(false);
  threads.close();
  closeSettings();
  find.end();
  answers.forget();
  lower.close();
  undo.clear();
  talk.forget();
  popovers.close();
  unsavedThreads.clear();
  unseen.clear();
  closeImageLightbox();
  chatGeneration++;
  if (restoredTurn) composer.input.value = '';
  restoredTurn = null;
  composer.forget();
  composer.setMode('read');
  chatProjectId = null;
  chatThreads = [];
  setActiveChat('');
  composer.foot();
  renderChatBar();
  compacting?.controller.abort();
  compacting = null;
  dropRun();
  if (drawer?.classList.contains('show')) void loadProjectChats({ force: true });
});

function openThread(id, { n = 0, query = '' } = {}) {
  if (id !== activeChatId) {
    setActiveChat(id);
    renderChatBar();
    renderThreadMessages();
    persistChats();
  }
  if (n) { talk.places.go(n, { jump: true }); find.start(query, n); }
}
function startNewThread() {
  // 已经有一个空对话就用它，不再多建一个。
  let th = chatThreads.find(thread => !thread.messages.length);
  if (!th) chatThreads.unshift(th = newThreadObject()); else if (th.id !== activeChatId) th.updatedAt = Date.now();
  setActiveChat(th.id);
  renderChatBar();
  renderThreadMessages();
  persistChats(chatProjectId, [th]);
  composer.input.focus();
}
/** 从列表里拿掉一个对话；正在看的就换到最近的一个。 */
function removeThread(thread) {
  if (chatProjectId == null || !chatThreads.includes(thread)) return false;
  if (active?.thread === thread) stopAnswer();
  chatThreads = chatThreads.filter(item => item !== thread);
  if (!chatThreads.length) chatThreads.push(newThreadObject());
  if (thread.id === activeChatId) {
    setActiveChat(chatThreads.toSorted((a, b) => b.updatedAt - a.updatedAt)[0].id);
    renderThreadMessages();
  }
  renderChatBar();
  persistChats();
  return true;
}
/** 名字和标记之外，列表里用到的都从保存的消息里算。 */
const threads = createThreads({
  panel: drawer, popovers,
  host: {
    threads: () => chatThreads, active: () => chatThreads.find(thread => thread.id === activeChatId), title: displayThreadTitle, running: thread => active?.thread === thread, unseen: thread => unseen.has(thread.id),
    project: () => chatProjectName, ready: () => chatProjectId != null && chatProjectId === (state.view?.projectId ?? chatProjectId), open: openThread, create: startNewThread, remove: removeThread, stop: stopAnswer,
    rename(thread, title) { Object.assign(thread, { title, customTitle: true }); renderChatBar(); persistChats(chatProjectId, [thread]); },
    restore(thread, at) {
      chatThreads.splice(at, 0, thread);
      renderChatBar();
      persistChats(chatProjectId, [thread]);
      void recoverInterruptedChat(thread, chatProjectId, chatGeneration); // 删除时停下的那一问补上结果
    },
    changes: () => {
      let n = 0;
      return (chatThreads.find(thread => thread.id === activeChatId)?.messages || []).flatMap((message) => {
        if (message.role === 'user') n++;
        if (!message.changeset?.id) return [];
        const { id } = message.changeset;
        return [{ n, words: changeWords(changesOf(message).total) || t('ai.change.plain'), state: undo.of(id).state, undo: () => void undo.run(id) }];
      });
    },
    go: (n) => { talk.places.go(n, { jump: true }); const el = messagesEl.querySelector(`.ai-msg.assistant[data-turn="${n}"] .ai-change`); if (el) reveal(el, el.querySelector('button')); },
    tagOf: id => answers.about(id).tag,
  },
});
document.getElementById('aiNewChat').addEventListener('click', startNewThread);

const toggleDrawer = () => { if (drawer.classList.contains('show')) closeDrawer(); else void showDrawer(true); };
btn.addEventListener('click', toggleDrawer);
document.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.isComposing || e.key.toLowerCase() !== 'i' || isModalOpen()) return;
  e.preventDefault();
  e.stopPropagation();
  toggleDrawer();
  if (drawer.classList.contains('show')) composer.input.focus({ preventScroll: true });
}, true); // 助手里的按键不往外传，所以在传下去之前接住
if (closeBtn) closeBtn.addEventListener('click', closeDrawer);
// 隔离抽屉内按键事件，防止 F / Delete / Esc 误触画布快捷键
if (drawer) drawer.addEventListener('keydown', (e) => {
  // 上层弹窗打开时 Esc 归弹窗；输入法选字时 Esc 只取消候选词。
  if (e.key === 'Escape' && isModalOpen()) return;
  e.stopPropagation();
  if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
  if (lightboxEl && !lightboxEl.hidden) { closeImageLightbox(); return; }
  if (popovers.close(true) || threads.close(true) || closeSettings(true)) return;
  // 一次收一层，最后才是画布上的标记。Esc 从不收起助手：多按一下就把正在读的回答关掉了。
  if (answers.closeSource() || lower.step() || find.end()) return;
  clearAiOverlay();
});
drawer.addEventListener('keydown', (e) => {
  if (e.isComposing || !settingsSheet.hidden) return;
  if (e.ctrlKey && !e.altKey && e.key === '.') { if (runsHere()) { e.preventDefault(); stopAnswer(); composer.input.focus({ preventScroll: true }); } return; }
  if (!e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key.toLowerCase() === 'k') { e.preventDefault(); threads.toggle(); } else if (e.key.toLowerCase() === 'n') { e.preventDefault(); threads.close(); startNewThread(); } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); talk.places.step(e.key === 'ArrowUp' ? -1 : 1); } else if (e.key.toLowerCase() === 'a' && composer.candidate) { e.preventDefault(); composer.attachCandidate(); composer.input.focus({ preventScroll: true }); }
});
for (const tab of tabs) tab.addEventListener('click', () => openSettings(tab.dataset.aiTab));
tabs[0].parentElement.addEventListener('keydown', (e) => {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (!step) return;
  const next = tabs[(tabs.indexOf(document.activeElement) + step + tabs.length) % tabs.length];
  openSettings(next.dataset.aiTab);
  next.focus();
});
settingsBtn.addEventListener('click', () => { if (closeSettings()) return; openSettings('model'); tabs[0].focus({ preventScroll: true }); });
document.getElementById('aiSettingsBack').addEventListener('click', () => closeSettings(true));
if (goConfigBtn) goConfigBtn.addEventListener('click', openModelSettings);

// 空白页的快捷任务
for (const quick of document.querySelectorAll('[data-ai-quick]')) {
  quick.addEventListener('click', () => runCommand(commandList().find(({ cmd }) => cmd === `/${quick.dataset.aiQuick}`)));
}

/** 停下正在写的回答；排着队的补充也不发了。 */
function stopAnswer() { void stopRun(); }

// API 配置事件
modelEl.addEventListener('input', syncModelPicker);
modelSelectEl.addEventListener('change', () => {
  if (modelSelectEl.value) modelEl.value = modelSelectEl.value;
});
if (apiKeyEl) apiKeyEl.addEventListener('input', () => {
  if (apiKeyEl.value) clearApiKeyPending = false;
});
if (clearKeyBtn) clearKeyBtn.addEventListener('click', () => {
  clearApiKeyPending = true;
  apiKeyEl.value = '';
  syncApiKeyHint();
  clearKeyBtn.hidden = true;
});
if (fetchModelsBtn) fetchModelsBtn.addEventListener('click', async () => {
  setApiStatus(() => t('ai.api.fetching'));
  fetchModelsBtn.disabled = true;
  try {
    const draft = readApiDraft();
    const r = await api.aiModels(draft);
    if (!r?.ok) throw new Error(r?.error || t('ai.api.fetchFailed'));
    const models = r.models || [];
    if (!modelEl.value.trim() && models.length) modelEl.value = models[0];
    applyFetchedModels(models, draft.baseUrl);
    setApiStatus(() => models.length ? t('ai.api.fetchedCount', { n: models.length }) : t('ai.api.noModels'));
  } catch (err) {
    setApiStatus(err.message || String(err), true);
  } finally {
    fetchModelsBtn.disabled = false;
  }
});
if (testConnBtn) testConnBtn.addEventListener('click', async () => {
  setApiStatus(() => t('ai.api.testing'));
  testConnBtn.disabled = true;
  try {
    const r = await api.aiTest(readApiDraft());
    if (!r?.ok) throw new Error(r?.error || t('ai.api.testFailed'));
    setApiStatus(() => t('ai.api.connected', { ms: r.latencyMs, model: r.model }));
  } catch (err) {
    setApiStatus(err.message || String(err), true);
  } finally {
    testConnBtn.disabled = false;
  }
});
if (saveApiBtn) saveApiBtn.addEventListener('click', async () => {
  const draft = readApiDraft();
  if (invalidTokenCount(contextWindowEl, draft.contextWindow)) {
    setApiStatus(() => t('ai.api.windowInvalid'), true);
    contextWindowEl.focus();
    return;
  }
  if (invalidTokenCount(maxTokensEl, draft.maxTokens)) {
    setApiStatus(() => t('ai.api.outputInvalid'), true);
    maxTokensEl.focus();
    return;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  saveApiBtn.disabled = true;
  setApiStatus(() => t('common.saving'));
  try {
    const response = await fetch('/api/ai/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Callgraph-Client': clientId },
      body: JSON.stringify(draft),
      signal: controller.signal,
    });
    const r = await response.json().catch(() => null);
    if (!response.ok || !r?.ok || !r.config) {
      throw new Error(r?.error || (response.ok ? t('bookmark.failed') : `HTTP ${response.status}`));
    }
    const firstSetup = !(llmConfig.baseUrl && llmConfig.model);
    llmConfig = r.config;
    syncApiForm();
    prefetchModelsForQuickPicker();
    setApiStatus(() => t('ai.api.saved'));
    if (firstSetup && llmConfig.baseUrl && llmConfig.model) {
      // 首次配置完成就回到对话，之前写好的问题还在输入框里。
      closeSettings();
      setChatStatus(() => t('ai.api.readyChat'));
      composer.input.focus({ preventScroll: true });
    }
  } catch (err) {
    setApiStatus(() => controller.signal.aborted ? t('ai.api.saveTimeout') : err.message || String(err), true);
  } finally {
    clearTimeout(timeout);
    saveApiBtn.disabled = false;
  }
});

document.addEventListener('callgraph:langchange', () => {
  syncApiKeyHint();
  syncQuickControls();
  if (chatThreads.length) {
    renderChatBar();
    renderThreadMessages({ preserveStatus: true, keep: true });
  }
  if (levelsEl?.childElementCount) {
    const selected = levelsEl.querySelector('input:checked')?.value;
    renderMcp();
    const previous = [...levelsEl.querySelectorAll('input')].find(input => input.value === selected);
    if (previous) previous.checked = true;
  }
});

if (saveBtn)
  saveBtn.addEventListener('click', async () => {
    const checked = levelsEl?.querySelector('input[name="aiLevel"]:checked');
    if (!checked) return;
    const r = await api.setMcpConfig(checked.value).catch((err) => ({ ok: false, error: String(err.message || err) }));
    if (r && r.ok) {
      mcpLevel = checked.value;
      renderMcp();
      saveBtn.textContent = t('ai.save') + ' ✓';
      setTimeout(() => (saveBtn.textContent = t('ai.save')), 1500);
    } else if (lockedEl) {
      lockedEl.hidden = false;
      lockedEl.textContent = r?.error || t('ai.locked');
    }
  });

// Size the dock's grid track. The canvas ResizeObserver redraws at its new size.
const AI_DRAWER_WIDTH_KEY = 'cg.aiDrawerWidth';
const AI_DRAWER_DEFAULT_WIDTH = 420;
const appGrid = document.getElementById('app');

function applyAiDrawerWidth(px, persist = false) {
  if (!Number.isFinite(px)) return;
  const width = Math.round(Math.min(960, Math.max(340, px)));
  appGrid.style.setProperty('--ai-dock-width', width + 'px');
  if (persist) {
    try { localStorage.setItem(AI_DRAWER_WIDTH_KEY, String(width)); } catch { /* storage unavailable */ }
  }
}

try {
  const saved = Number(localStorage.getItem(AI_DRAWER_WIDTH_KEY));
  if (saved >= 340) applyAiDrawerWidth(saved);
} catch { /* storage unavailable */ }

if (resizeHandle && drawer) {
  let pointerId = null;
  let requestedWidth = 0;
  let frame = 0;
  resizeHandle.addEventListener('pointerdown', e => {
    if (e.button !== 0 || pointerId !== null) return;
    pointerId = e.pointerId;
    requestedWidth = drawer.getBoundingClientRect().width;
    drawer.classList.add('resizing');
    resizeHandle.setPointerCapture(pointerId);
    e.preventDefault();
  });
  resizeHandle.addEventListener('pointermove', e => {
    if (e.pointerId !== pointerId) return;
    requestedWidth = appGrid.getBoundingClientRect().right - e.clientX;
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; applyAiDrawerWidth(requestedWidth); });
  });
  const end = e => {
    if (e.pointerId !== pointerId) return;
    cancelAnimationFrame(frame);
    frame = 0;
    pointerId = null;
    drawer.classList.remove('resizing');
    applyAiDrawerWidth(requestedWidth);
    applyAiDrawerWidth(drawer.getBoundingClientRect().width, true);
  };
  resizeHandle.addEventListener('pointerup', end);
  resizeHandle.addEventListener('lostpointercapture', end);
  resizeHandle.addEventListener('dblclick', () => applyAiDrawerWidth(AI_DRAWER_DEFAULT_WIDTH, true));
  resizeHandle.addEventListener('keydown', e => {
    const delta = e.key === 'ArrowLeft' ? 16 : e.key === 'ArrowRight' ? -16 : 0;
    if (!delta) return;
    e.preventDefault();
    applyAiDrawerWidth(drawer.getBoundingClientRect().width + delta, true);
  });
}
