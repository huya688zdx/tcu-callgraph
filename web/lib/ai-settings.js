/**
 * AI 助手抽屉：
 * 1. 对话助手：直连本地/远程 OpenAI 兼容接口（含旧版无 tools 接口自动兼容），实时把找到的函数和 Git 改动加入画布；
 * 2. 直连 API：配置 Base URL / Model / Key / 兼容模式，支持拉取模型与连通性测试；
 * 3. 外部 MCP：保留原有三档权限控制、一键复制 CC 命令与精简指令。
 */
import { organizeResults, installChatSearch } from './ai-reading.js';
import { applyI18n, getLang, t } from '../i18n.js';
import { boundSavedEvidence, sourceEvidence } from './ai-source-evidence.js';
import { boundSavedCodeAttachments, MAX_CODE_ATTACHMENTS, sanitizeCodeAttachments } from './ai-code-attachments.js';
import { clearAiOverlay, setAiOverlay, toggleAiOverlay } from './ai-overlay.js';
import { api, clientId } from './api.js';
import { chipLabels, createChip, describeChip, fitChips, setChipName } from './ai-chips.js';
import { describeUsage, estimateFiles, estimateHistory, estimateImages, estimateSelection } from './ai-context-usage.js';
import { hydrateIcons, icon, setIconText } from './ai-icons.js';
import { createMarkdownView, renderMarkdown } from './ai-markdown.js';
import { estimateTokens, historyMessageChars, historyMessageLimit, recentMessages } from './ai-tokens.js';
import { saveCanvasAs } from './bookmarks.js';
import { focusBox, stopCamAnim } from './camera.js';
import { hooks } from './hooks.js';
import { outsideActive } from './variants.js';
import { refreshAfterAiUndo } from './live.js';
import { locateBox, locateNode } from './locate.js';
import { selectNode } from './menu.js';
import { confirmDialog, esc, isModalOpen } from './modal.js';
import { runSearch } from './panels.js';
import { captureBoxImage, compositeEffects, draw } from './render.js';
import { edgeKey, els, hasContent, state } from './state.js';

const btn = document.getElementById('aiBtn');
const drawer = document.getElementById('aiDrawer');
hydrateIcons(drawer);
const resizeHandle = document.getElementById('aiResizeHandle');
const closeBtn = document.getElementById('aiDrawerClose');
const tabs = [...document.querySelectorAll('[data-ai-tab]')];
const panes = {
  chat: document.getElementById('aiPaneChat'),
  api: document.getElementById('aiPaneApi'),
  mcp: document.getElementById('aiPaneMcp'),
  guide: document.getElementById('aiPaneGuide'),
};

// 对话区 DOM
const projectTagEl = document.getElementById('aiProjectTag');
const chatSelectEl = document.getElementById('aiChatSelect');
const newChatBtn = document.getElementById('aiNewChat');
const renameChatBtn = document.getElementById('aiRenameChat');
const renameInputEl = document.getElementById('aiRenameInput');
const deleteChatBtn = document.getElementById('aiDeleteChat');
const setupBanner = document.getElementById('aiSetupBanner');
const setupIntroEl = document.getElementById('aiSetupIntro');
const goConfigBtn = document.getElementById('aiGoConfig');
const bookmarkBannerEl = document.getElementById('aiBookmarkBanner');
const bookmarkBannerTextEl = document.getElementById('aiBookmarkBannerText');
const bookmarkNewChatBtn = document.getElementById('aiBookmarkNewChat');
const bookmarkBindChatBtn = document.getElementById('aiBookmarkBindChat');
const bookmarkDismissBtn = document.getElementById('aiBookmarkDismiss');
const messagesEl = document.getElementById('aiMessages');
const selectionBar = document.getElementById('aiSelectionBar');
const pinnedListEl = document.getElementById('aiPinnedList');
const relationBarEl = document.getElementById('aiRelationBar');
const relationSelectEl = document.getElementById('aiRelationSelect');
const chipRowEl = document.getElementById('aiChipRow');
const candidatePill = document.getElementById('aiCandidatePill');
const candidateMain = document.getElementById('aiCandidateMain');
const contextToggle = document.getElementById('aiContextToggle');
const contextCountEl = document.getElementById('aiContextCount');
const contextDetails = document.getElementById('aiContextDetails');
const clearContextBtn = document.getElementById('aiClearContext');
const selectionRowEl = document.getElementById('aiSelectionRow');
const trunkSwitchEl = document.getElementById('aiTrunkSwitch');
const trunkBadgeEl = document.getElementById('aiTrunkBadge');
const trunkSelectEl = document.getElementById('aiTrunkSelect');
const trunkPrevBtn = document.getElementById('aiTrunkPrev');
const trunkNextBtn = document.getElementById('aiTrunkNext');
const selectionText = document.getElementById('aiSelectionText');
const pinSelectionBtn = document.getElementById('aiPinSelection');
const selectionQuestions = document.getElementById('aiSelectionQuestions');
const clearSelectionBtn = document.getElementById('aiClearSelection');
const inputShellEl = document.getElementById('aiInputShell');
const slashMenuEl = document.getElementById('aiSlashMenu');
const attachmentsEl = document.getElementById('aiAttachments');
const inputEl = document.getElementById('aiPromptInput');
const ghostTabHintEl = document.getElementById('aiGhostTabHint');
const attachMenuEl = document.getElementById('aiAttachMenu');
const imageFileInputEl = document.getElementById('aiImageFileInput');
const textFileInputEl = document.getElementById('aiTextFileInput');
const lightboxEl = document.getElementById('aiImageLightbox');
const lightboxImgEl = document.getElementById('aiLightboxImg');
const lightboxCaptionEl = document.getElementById('aiLightboxCaption');
const lightboxCloseEl = document.getElementById('aiLightboxClose');
const sendBtn = document.getElementById('aiSendChat');
const stopBtn = document.getElementById('aiStopChat');
const quickModelEl = document.getElementById('aiQuickModel');
const quickReasoningEl = document.getElementById('aiQuickReasoning');
const attachShotBtn = document.getElementById('aiAttachShot');
const attachTextEl = document.getElementById('aiAttachText');
const contextBadge = document.getElementById('aiContextBadge');
const contextFillEl = document.getElementById('aiContextFill');
const contextTextEl = document.getElementById('aiContextText');
const contextPopover = document.getElementById('aiContextPopover');
const speedBadge = document.getElementById('aiSpeedBadge');
const compactBtn = document.getElementById('aiCompactChat');
const chatStatusEl = document.getElementById('aiChatStatus');

// 导览 HUD DOM
const presHudEl = document.getElementById('aiPresentationHud');
const presHudTitleEl = document.getElementById('aiPresHudTitle');
const presHudSubEl = document.getElementById('aiPresHudSub');
const presHudCounterEl = document.getElementById('aiPresHudCounter');
const presPrevBtn = document.getElementById('aiPresPrev');
const presNextBtn = document.getElementById('aiPresNext');
const presCloseBtn = document.getElementById('aiPresClose');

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
const GIT_THREAD_TITLE = 'Git 改动分析';
const LABELS_THREAD_TITLE = '补全 TASK / 顺序标签';
const BUILD_DIAG_THREAD_TITLE = '构建配置诊断';
// 自动标题沿用已有存储值，仅在显示时翻译。
const GENERIC_THREAD_TITLES = new Map([
  [NEW_THREAD_TITLE, 'ai.thread.new'], [GIT_THREAD_TITLE, 'ai.thread.git'],
  [LABELS_THREAD_TITLE, 'ai.thread.labels'], [BUILD_DIAG_THREAD_TITLE, 'ai.thread.build'],
]);

function displayThreadTitle(thread) {
  if (thread.customTitle) return thread.title;
  const key = GENERIC_THREAD_TITLES.get(thread.title || NEW_THREAD_TITLE);
  if (key) return t(key);
  return thread.title.replace(/^(画布|标签)(?= · )/, prefix =>
    prefix === '画布' ? t('timeline.kindCanvas') : t('ai.thread.labelPrefix'));
}

const BOOKMARK_COMMAND = '/bookmark';
const DEFAULT_CONTEXT_WINDOW = 32768;
const DEFAULT_MAX_TOKENS = 8192;

const LABELS_FOLLOWUP = { label: 'ai.follow.labels', prompt: 'ai.quickPrompt.labels', edit: true };
const FOLLOWUPS = new Map([
  ['inspect_function', [
    { label: 'ai.follow.reviewCalls', prompt: 'ai.follow.reviewCallsPrompt' },
    { label: 'ai.follow.callers', prompt: 'ai.action.callers' },
    LABELS_FOLLOWUP,
  ]],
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

const TITLE_SOURCES = [
  { name: 'get_git_changes', prefix: 'Git', symbols: ['changedFunctions', 'changedVars'], paths: ['changedFiles'] },
  { name: 'add_to_canvas', prefix: '画布', symbols: ['functions', 'roots', 'vars'], paths: ['includePaths'] },
  { name: 'apply_labels', prefix: '标签', symbols: ['edgeKeys'] },
  { name: 'remove_from_canvas', prefix: '画布', symbols: ['removed', 'functions'], paths: ['excludePaths'] },
];

let apiConfigLoad = null;
let showApiOnOpen = false;
let mcpLevel = 'readonly';
let envLocked = false;
const EFFORT_KEYS = {
  default: 'ai.effort.default', off: 'ai.effort.off', low: 'ai.effort.low',
  medium: 'ai.effort.medium', high: 'ai.effort.high',
};
const QUICK_CONFIG_ACTION = '__ai_open_config__';
const MAX_PENDING_IMAGES = 2;
const MAX_PENDING_FILES = MAX_CODE_ATTACHMENTS;
let currentGhostSuggestion = null;
let acceptedSuggestion = null;
let confirmingEdit = false;

function suggestionLabel(option) {
  if (!option) return '';
  const label = option.label || option.draft || option.prompt;
  return option.edit ? label + ' · ' + t('ai.access.edit') : label;
}
let readOnlyDraft = null;
const pendingImages = []; // [{ id, dataUrl, label, width, height }]
const pendingFiles = [];  // [{ id, name, lines, startLine, endLine }]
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
let composerAccess = 'read';
let renamingThread = null;
let activeAbort = null;
let pendingSteer = null;
let compacting = null;
let stickToBottom = true;
let promptOverheads = {}; // { 语言: { read, edit } }，系统提示与工具说明的固定占用
let liveContext = null; // 本轮请求的实际构成，由服务端随指标给出
let shownFrom = { threadId: '', index: 0 }; // 长对话只渲染最近一段，更早的按需补上
let canvasSelection = null; // 被动画布候选（不主动随普通发送进入模型）
const pinnedSelections = []; // 显式附着/暂存的上下文芯片（支持单轮自动消费或 _pinned 跨轮锁定）
const MAX_PINNED_SELECTIONS = 16;
let selectedRelationIntent = 'auto';
const dismissedSelectionKeys = new Set();
let activeStreamFlush = null;
let slashMenuState = { open: false, mode: '', items: [], activeIndex: 0, triggerStart: 0 };
let pendingBookmarkSwitch = null;

function isCanvasDragging() {
  return Boolean(
    state.panning || state.dragBox || state.dragNode || state.dragSeg ||
    state.dragLabel || state.resizeBox || state.marquee
  );
}

function toolTitleSubject(tool, { prefix, symbols, paths = [] }) {
  const digest = typeof tool.digest === 'string' ? tool.digest : '';
  const fields = tool.digest && typeof tool.digest === 'object' ? tool.digest
    : Object.fromEntries(Array.from(
      digest.matchAll(/(?:^|\s)(\w+)=(.*?)(?=\s+\w+=|$)/gs),
      ([, key, value]) => [key, value],
    ));
  const fieldText = (key) => {
    const value = fields[key];
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) return '';
    return value.map(item => typeof item === 'string' ? item : item?.id || item?.name || item?.file || item?.path).join(', ');
  };
  const plainDigest = Object.keys(fields).length ? ''
    : (digest.startsWith(tool.name) ? digest.slice(tool.name.length) : digest);
  const summary = [tool.summary, plainDigest].filter(Boolean).join(' ');
  const symbolRefs = (text) => Array.from(text.matchAll(/::([A-Za-z_]\w*)\b(?!::|[./\\…])/gu), match => match[1]);
  const symbol = symbols.map(key => {
    const first = fieldText(key).split(', ', 1)[0].trim();
    const refs = symbolRefs(first);
    return (key === 'edgeKeys' ? refs.at(-1) : refs[0]) || first.match(/^[A-Za-z_]\w*$/u)?.[0];
  }).find(Boolean) || symbolRefs(summary)[0]
    || summary.match(/(?:函数|符号|画布)\s*[:：]?\s*["“「`]?([A-Za-z_]\w*)\b/u)?.[1]
    || summary.match(/\b[A-Za-z][A-Za-z\d]*(?:_[A-Za-z\d]+)+\b(?![./\\…])/u)?.[0];
  const vehicle = [...symbols.map(fieldText), ...paths.map(fieldText), summary].join(' ').match(/\bz\d+\b/iu)?.[0];
  const subjects = [...new Set([vehicle, symbol].filter(value => value && value !== tool.name))];
  if (!subjects.length) return '';
  const label = String(fields.fromGit) === 'true' ? 'Git' : prefix;
  const title = label + ' · ' + subjects.join(' / ');
  if (title.length <= 20) return title;
  const compact = label + ' · ' + subjects.join('/');
  return compact.length <= 20 ? compact : compact.slice(0, 19) + '…';
}

function deriveThreadTitle(prompt, tools = []) {
  for (const source of TITLE_SOURCES) {
    const tool = tools.findLast(item => item.name === source.name && item.ok !== false);
    const title = tool && toolTitleSubject(tool, source);
    if (title) return title;
  }
  if (prompt === t('ai.quickPrompt.git') || prompt === '/git') return GIT_THREAD_TITLE;
  if (prompt === t('ai.quickPrompt.labels') || prompt === '/labels') return LABELS_THREAD_TITLE;
  if (prompt === t('ai.quickPrompt.build')) return BUILD_DIAG_THREAD_TITLE;
  const request = String(prompt ?? '').trim()
    .replace(/^(?:(?:请(?:你)?(?:帮我)?|帮我|麻烦(?:帮我|你)?|能否)\s*[，,:：]?\s*)+/u, '');
  if (/^(?:先)?(?:调用|调)\s*`?get_git_changes\b/iu.test(request)) return GIT_THREAD_TITLE;
  if (/^(?:立即)?补全当前画布.*\bTASK\b.*(?:コール順|顺序)/isu.test(request)) return LABELS_THREAD_TITLE;
  if (/^(?:先)?(?:调用|调)\s*`?inspect_build_config\b/iu.test(request)) return BUILD_DIAG_THREAD_TITLE;
  const subject = request
    .replace(/^(?:(?:查看当前|(?:先)?(?:调用|调)\s*`?[A-Za-z_]\w*`?(?:\([^)]*\))?)[\s，、。:：,；;]*)+/u, '')
    .split(/[。！？!?；;\n]/u, 1)[0].trim().replace(/\s+/g, ' ');
  return [...subject].slice(0, 16).join('');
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
    composerAccess = 'read';
    stickToBottom = true;
    if (restoredTurn && restoredTurn.threadId !== id) {
      inputEl.value = '';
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
// 用户在本窗口删除的对话。服务端只按这份名单删除，不在列表里的可能是另一个窗口新建的。
const deletedThreads = new Set();
const SAVED_MESSAGES = 200;

function savedThread(thread) {
  const messages = thread.messages || [];
  const dropped = Math.max(0, messages.length - SAVED_MESSAGES);
  return { ...thread, ...(dropped && { omittedMessages: (thread.omittedMessages || 0) + dropped }),
    messages: recentMessages(messages, SAVED_MESSAGES).map(({ attachedImages, ...rest }) => rest) };
}

/** 两个窗口都改过同一个对话时，换上服务端合并后的内容。发送之后又有新消息的留到下次保存再合并。 */
function adoptMergedThreads(merged, sentCounts) {
  let adopted = false;
  for (const saved of merged || []) {
    const thread = chatThreads.find(item => item.id === saved.id);
    if (!thread || thread.messages.length !== sentCounts.get(saved.id) || (activeAbort && thread.id === activeChatId)) continue;
    Object.assign(thread, { messages: saved.messages, rev: saved.rev, updatedAt: saved.updatedAt });
    adopted = true;
    if (thread.id === activeChatId) renderThreadMessages();
  }
  if (!adopted) return;
  renderChatBar();
  setChatStatus(() => t('ai.thread.merged'));
}

/** 只上传改动过的对话。order 列出全部对话的顺序，deleted 列出本窗口删除的。 */
function persistChats(projectId = chatProjectId, changed = [chatThreads.find(thread => thread.id === activeChatId)]) {
  if (projectId == null) return;
  const mutation = ++chatMutation;
  for (const thread of changed) if (thread) unsavedThreads.add(thread.id);
  const pending = chatThreads.filter(thread => unsavedThreads.has(thread.id));
  const threads = pending.map(savedThread), deleted = [...deletedThreads];
  const sentCounts = new Map(pending.map(thread => [thread.id, thread.messages.length]));
  boundSavedCodeAttachments(threads, activeChatId);
  boundSavedEvidence(threads, activeChatId);
  unsavedThreads.clear();
  deletedThreads.clear();
  const payload = { language: getLang(), projectId, activeId: activeChatId, partial: true, order: chatThreads.map(thread => thread.id), deleted, threads };
  void api.saveAiChats(payload).then((result) => {
    if (projectId !== chatProjectId) return;
    adoptMergedThreads(result?.merged, sentCounts);
    if (result?.dropped?.length) {
      const names = new Set(result.dropped.map(thread => thread.id));
      chatThreads = chatThreads.filter(thread => !names.has(thread.id));
      renderChatBar();
      setChatStatus(() => t('ai.thread.dropped', { names: result.dropped.map(thread => thread.title).join(' / ') }), true);
    }
    if (result?.missing?.length) persistChats(projectId, chatThreads.filter(thread => result.missing.includes(thread.id)));
  }).catch((error) => {
    if (projectId !== chatProjectId) return;
    for (const thread of pending) unsavedThreads.add(thread.id);
    for (const id of deleted) deletedThreads.add(id);
    if (mutation === chatMutation) setChatStatus(() => t('ai.thread.saveError', { error: error.message }), true);
  });
}

function finishThreadRename(save) {
  const thread = renamingThread;
  if (!thread) return;
  const title = renameInputEl.value.trim().slice(0, renameInputEl.maxLength).trimEnd();
  renamingThread = null;
  renameInputEl.hidden = true;
  chatSelectEl.hidden = false;
  renameChatBtn.disabled = chatProjectId == null;
  if (!save || !title || title === renameInputEl.defaultValue || thread.id !== activeChatId || !chatThreads.includes(thread) ||
      chatProjectId !== (state.view?.projectId ?? chatProjectId)) return;
  thread.title = title;
  thread.customTitle = true;
  renderChatBar();
  persistChats();
}

function renderChatBar() {
  if (renamingThread && (renamingThread.id !== activeChatId || !chatThreads.includes(renamingThread))) {
    finishThreadRename(false);
  }
  renameChatBtn.disabled = chatProjectId == null || Boolean(renamingThread);
  if (projectTagEl) {
    projectTagEl.textContent = chatProjectName ? t('ai.projectName', { name: chatProjectName }) : t('timeline.kindProject');
    projectTagEl.title = chatProjectName ? t('ai.currentProject', { name: chatProjectName }) : t('ai.projectHint');
  }
  if (chatSelectEl) {
    chatSelectEl.innerHTML = chatThreads.map((th) =>
      `<option value="${esc(th.id)}"${th.id === activeChatId ? ' selected' : ''}>${esc(displayThreadTitle(th))} (${th.messages.length})</option>`
    ).join('');
  }
  if (deleteChatBtn) deleteChatBtn.disabled = chatThreads.length <= 1 && !(activeThread().messages.length);
}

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
  const usable = messages.filter(m => !m.error || m.tools?.some(t => t.ok)), recent = recentMessages(usable, historyMessageLimit(contextWindow()));
  const omitted = usable.length - recent.length;
  const history = recent.map((m, i) => ({
    role: m.role,
    // 服务端据此告诉模型前面还有多少条没有附上。
    ...(!i && omitted ? { omittedBefore: omitted } : {}),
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

function formatTokens(value) {
  const n = Math.max(0, Math.round(Number(value) || 0));
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  if (n >= 1000) return `${Number((n / 1000).toFixed(1))}k`;
  return String(n);
}

function formatWindowSize(limit) {
  const n = Math.max(1, Math.round(Number(limit) || DEFAULT_CONTEXT_WINDOW));
  if (n >= 4096 && n % 1024 === 0) return `${n / 1024}k`;
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}k`;
  return formatTokens(n);
}

/** 当前这一刻的占用：生成中取服务端给出的实际构成，其余时间估算下一次提问会带上什么。 */
function currentUsage() {
  const limits = { window: contextWindow(), reserved: reservedOutput() };
  if (liveContext) return { ...describeUsage(liveContext, limits), live: true, historyKept: liveContext.historyMessages };
  const thread = chatThreads.find(item => item.id === activeChatId);
  const history = historyUsage(thread);
  const overhead = promptOverheads[getLang()] || promptOverheads['zh-CN'] || {};
  return { ...describeUsage({
    system: overhead[composerAccess === 'edit' ? 'edit' : 'read'] || 0,
    history: history.tokens,
    code: estimateFiles(pendingFiles.map(pendingFileContent)),
    selection: estimateSelection(pinnedSelections),
    images: estimateImages(pendingImages.length),
    question: estimateTokens(inputEl?.value),
  }, limits), live: false, historyKept: history.kept };
}

const USAGE_COLORS = { system: '#257de0', history: '#f47230', code: '#00b894', selection: '#f2a600', images: '#ee7fac', tools: '#008a17', question: '#6a4ce2' };

function renderContextBadge() {
  const usage = currentUsage();
  contextFillEl.style.width = `${Math.min(100, usage.ratio * 100).toFixed(1)}%`;
  contextTextEl.textContent = `${usage.percent}%`;
  contextBadge.setAttribute('aria-label', t('ai.usage.label', { pct: usage.percent, used: formatTokens(usage.used), available: formatTokens(usage.available) }));
  contextBadge.classList.toggle('warn', usage.level === 'warning');
  contextBadge.classList.toggle('danger', usage.level === 'critical');
  // 只有历史确实可以压缩时才突出按钮，其他情况由明细说明该减少什么。
  compactBtn?.classList.toggle('suggest', usage.level !== 'normal' && usage.advice === 'history');
  if (!contextPopover.hidden) renderUsageDetails(usage);
}

function renderUsageDetails(usage = currentUsage()) {
  const thread = chatThreads.find(item => item.id === activeChatId);
  const total = (thread?.messages || []).length;
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const numbers = { used: formatTokens(usage.used), available: formatTokens(usage.available), pct: usage.percent };
  const stack = el('div', 'ai-ctx-stack');
  stack.setAttribute('aria-hidden', 'true');
  const parts = el('dl', 'ai-ctx-parts');
  const addRow = (label, tokens, color, className = '') => {
    const row = el('div', className), value = el('dd');
    const mark = el('i');
    if (color) mark.style.setProperty('--part', color);
    value.append(formatTokens(tokens) + ' ', el('small', '', `${(tokens / usage.window * 100).toFixed(tokens / usage.window < 0.1 ? 1 : 0)}%`));
    row.append(mark, el('dt', '', label), value);
    parts.append(row);
  };
  for (const { key, tokens, share } of usage.segments) {
    const segment = el('span');
    segment.style.cssText = `--part:${USAGE_COLORS[key]};width:${(share * 100).toFixed(2)}%`;
    stack.append(segment);
    addRow(key === 'history' && usage.historyKept < total ? t('ai.usage.historyKept', { kept: usage.historyKept, total }) : t('ai.usage.' + key), tokens, USAGE_COLORS[key]);
  }
  const reserved = el('span', 'reserved');
  reserved.style.width = `${(usage.reserved / usage.scale * 100).toFixed(2)}%`;
  stack.append(el('span', 'free'), reserved);
  if (usage.reserved) addRow(t('ai.usage.reserved'), usage.reserved, '', 'reserved');
  addRow(t('ai.usage.free'), Math.max(0, usage.available - usage.used), '#EFEDE6');

  const measured = thread?.metrics && !thread.metrics.estimated ? thread.metrics : null;
  const note = el('p', 'ai-ctx-note', measured && !usage.live
    ? t('ai.usage.measured', { window: formatWindowSize(usage.window), input: formatTokens(measured.promptTokens), output: formatTokens(measured.completionTokens) })
    : t('ai.usage.estimated', { window: formatWindowSize(usage.window) }));
  const next = el('div', 'ai-ctx-next');
  next.hidden = usage.level === 'normal';
  if (usage.advice) {
    next.append(el('span', '', [usage.level === 'critical' ? t('ai.usage.full') : '', t('ai.usage.next.' + usage.advice)].filter(Boolean).join(' ')));
    const action = usage.advice === 'history' ? ['ai.usage.compactNow', () => { hideUsageDetails(); void compactChat(); }]
      : usage.advice === 'window' ? ['ai.usage.openSettings', () => { hideUsageDetails(); setTab('api'); contextWindowEl.focus(); }] : null;
    if (action) {
      const button = el('button', 'primary', t(action[0]));
      button.type = 'button';
      button.disabled = usage.advice === 'history' && compactBtn.disabled;
      button.addEventListener('click', action[1]);
      next.append(button);
    }
  }
  const focused = contextPopover.contains(document.activeElement);
  contextPopover.replaceChildren(el('h4', '', t(usage.live ? 'ai.usage.titleLive' : 'ai.usage.title', numbers)), stack, parts, note, next);
  if (focused) (contextPopover.querySelector('button') || contextBadge).focus();
}

let usagePinned = false, usageTimer = 0;
function showUsageDetails(pinned = false) {
  clearTimeout(usageTimer);
  usagePinned ||= pinned;
  contextPopover.hidden = false;
  contextBadge.setAttribute('aria-expanded', 'true');
  renderUsageDetails();
}
function hideUsageDetails() {
  clearTimeout(usageTimer);
  usagePinned = false;
  contextPopover.hidden = true;
  contextBadge.setAttribute('aria-expanded', 'false');
}
// 悬停短暂停留才展开；移到明细上可以继续阅读和点击，单击或键盘打开后保持到主动关闭。
for (const area of [contextBadge, contextPopover]) {
  area.addEventListener('mouseenter', () => { clearTimeout(usageTimer); if (contextPopover.hidden) usageTimer = setTimeout(showUsageDetails, 180); });
  area.addEventListener('mouseleave', () => { clearTimeout(usageTimer); if (!usagePinned) usageTimer = setTimeout(hideUsageDetails, 220); });
  area.addEventListener('focusout', (event) => {
    if (![contextBadge, contextPopover].some(node => node.contains(event.relatedTarget))) hideUsageDetails();
  });
}
contextBadge.addEventListener('focus', () => { if (contextBadge.matches(':focus-visible')) showUsageDetails(); });
contextBadge.addEventListener('click', () => { if (usagePinned) hideUsageDetails(); else showUsageDetails(true); });

let usageFrame = 0;
/** 输入、附加和移除都会改变占用，合并到下一帧更新一次。 */
function refreshUsage() {
  if (usageFrame || !drawer.classList.contains('show')) return;
  usageFrame = requestAnimationFrame(() => { usageFrame = 0; renderContextBadge(); });
}

function renderTelemetry(thread, liveMetrics) {
  const metrics = liveMetrics || thread.metrics || thread.messages.findLast((m) => m.metrics)?.metrics;
  liveContext = liveMetrics && activeAbort ? liveMetrics.context || liveContext : null;
  renderContextBadge();

  const speed = Number(metrics?.tokensPerSecond ?? metrics?.tokPerSec);
  const tokens = Number(metrics?.outputTokens ?? metrics?.completionTokens);
  const elapsedMs = Number(metrics?.elapsedMs);
  const parts = [];
  if (Number.isFinite(tokens) && tokens > 0) {
    parts.push(t('ai.context.output', { count: (metrics?.estimated ? '~' : '') + formatTokens(tokens) }));
  }
  if (Number.isFinite(speed) && speed > 0) {
    parts.push(`${speed.toFixed(1)} tok/s`);
  }
  speedBadge.textContent = parts.join(' · ');
  if (parts.length) {
    const detail = [];
    if (Number.isFinite(tokens) && tokens > 0) detail.push(t('ai.context.outputDetail', { n: tokens.toLocaleString(getLang()), source: metrics?.estimated ? t('ai.context.estimated') : t('ai.context.measured') }));
    if (Number.isFinite(speed) && speed > 0) detail.push(t('ai.context.speed', { n: speed.toFixed(1) }));
    if (Number.isFinite(elapsedMs) && elapsedMs >= 100) detail.push(t('ai.context.elapsed', { n: (elapsedMs / 1000).toFixed(1) }));
    speedBadge.title = detail.join(' · ');
  } else {
    speedBadge.title = '';
  }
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

const setChatStatus = bindStatus(chatStatusEl);
const setApiStatus = bindStatus(apiStatusEl);

function computeInputSuggestion() {
  if (activeAbort) return null;
  const thread = chatThreads.find((item) => item.id === activeChatId);
  const latest = thread?.messages?.at(-1);
  if (latest?.role === 'assistant' && !latest.error && !Array.isArray(latest.questionOptions)) {
    const dynamic = sanitizeSuggestions(latest.suggestions);
    const first = dynamic.length ? { ...dynamic[0], dynamic: true } : buildFallbackFollowups(latest)[0];
    if (first?.prompt || first?.draft) return first;
  }
  if (canvasSelection) {
    const { questions } = describeSelection(canvasSelection);
    if (questions.length) return questions[0];
  }
  const nodes = state.view?.nodes || [];
  if (nodes.length) {
    const root = nodes.find((n) => n.id === state.roots?.[0]) || nodes[0];
    if (root?.name) return { label: t('ai.suggest.shortRoot', { name: root.name }), prompt: t('ai.suggest.root', { name: root.name }), readOnly: true };
  }
  return { label: t('ai.follow.git'), prompt: t('ai.suggest.git'), readOnly: true };
}

function syncInputSuggestion() {
  if (!inputEl) return;
  if (activeAbort) {
    currentGhostSuggestion = null;
    inputEl.placeholder = t('ai.steerPlaceholder');
    if (ghostTabHintEl) ghostTabHintEl.hidden = true;
    return;
  }
  currentGhostSuggestion = computeInputSuggestion();
  inputEl.placeholder = suggestionLabel(currentGhostSuggestion);
  if (ghostTabHintEl) {
    ghostTabHintEl.hidden = !currentGhostSuggestion || Boolean(inputEl.value);
  }
}

function acceptGhostSuggestion() {
  if (!inputEl || inputEl.value || !currentGhostSuggestion) return false;
  const option = currentGhostSuggestion;
  prefillPrompt(option.draft || (option.dynamic ? option.prompt : option.label || option.prompt), option.readOnly);
  if (!option.draft) acceptedSuggestion = { option, thread: activeChatId, value: inputEl.value };
  return true;
}

const accessBtn = document.getElementById('aiAccessMode');
function renderAccess() {
  const restored = restoredTurn?.threadId === activeChatId && restoredTurn?.projectId === chatProjectId ? restoredTurn : null;
  const locked = restored?.accessMode === 'read';
  const allowEdits = !locked && composerAccess === 'edit';
  accessBtn.disabled = locked || !activeChatId || chatProjectId == null || chatProjectId !== state.view?.projectId;
  accessBtn.textContent = t(allowEdits ? 'ai.access.edit' : 'ai.access.read');
  accessBtn.setAttribute('aria-pressed', String(allowEdits));
  accessBtn.title = t(locked ? 'ai.recovery.readDraft' : 'ai.access.hint');
}
accessBtn.addEventListener('click', () => {
  composerAccess = composerAccess === 'read' ? 'edit' : 'read';
  renderAccess();
  refreshUsage();
});

function updateChatControls() {
  document.getElementById('aiFindChat').disabled = !!(activeAbort || compacting);
  renderAccess();
  const streaming = Boolean(activeAbort);
  sendBtn.disabled = Boolean(compacting);
  sendBtn.textContent = streaming ? t('ai.steer') : t('ai.send');
  sendBtn.title = streaming ? t('ai.steerHint') : '';
  sendBtn.classList.toggle('steering', streaming);
  syncInputSuggestion();
  compactBtn.disabled = Boolean(streaming || compacting) || !activeThread().messages.length;
  stopBtn.hidden = !streaming;
  for (const chip of selectionQuestions.children) chip.disabled = Boolean(compacting);
}

function isNearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 48;
}

function followChatScroll() {
  if (stickToBottom) messagesEl.scrollTop = messagesEl.querySelector('.empty') ? 0 : messagesEl.scrollHeight;
}

const NON_SYMBOL_CODE_WORDS = new Set([
  'true', 'false', 'null', 'undefined', 'auto', 'replace', 'add', 'tools', 'prompt',
  'fromGit', 'splitByGroup', 'includePaths', 'excludePaths', 'includeAllBranches',
  'bookmarkName', 'snapshotId', 'autoDetect', 'allowCustom', 'utf-8', 'cp932',
  'inspect', 'move', 'align', 'reset', 'groups', 'items', 'functions', 'vars',
]);

/** 画布上符合这个写法的节点。同名函数在几个车型都有时先看当前车型，仍不唯一就全部返回。 */
function canvasNodesBySymbol(rawSym) {
  const nodes = state.view?.nodes;
  if (!Array.isArray(nodes) || !nodes.length) return [];
  const clean = String(rawSym || '').trim().replace(/\(\s*\)$/, '');
  if (!clean) return [];
  const exact = nodes.find((n) => n.id === clean) || nodes.find((n) => n.id === `var::${clean}`);
  if (exact) return [exact];
  const same = nodes.filter((n) => n.name === clean);
  const matches = same.length ? same : nodes.filter((n) => n.name?.toLowerCase() === clean.toLowerCase());
  const own = matches.filter((n) => !outsideActive(n.file));
  return own.length ? own : matches;
}

// 只对完整的源文件符号提供直接入图。实际写入前还要向当前项目核验 ID。
const sourceSymbol = /^[^:\r\n]+\.(?:c|h|cpp|hpp|cc|cxx)::[a-z_]\w*$/i;
async function addChatSymbol(id) {
  const view = state.view, canvas = state.canvas;
  const missing = () => setChatStatus(() => t('ai.addMissing', { name: id }), true);
  if (!sourceSymbol.test(id) || !view || state.at || view.comparison) return missing();
  try {
    const data = await api.node(id);
    if (view !== state.view || canvas !== state.canvas || state.at) return;
    if (data.node?.id !== id || data.hidden) return missing();
    if (!await locateNode(id)) return missing();
    revealCanvas();
  } catch { missing(); }
}

function isClickableSymbolToken(raw) {
  const token = String(raw || '').trim();
  if (token.length <= 512 && sourceSymbol.test(token.replace(/\(\s*\)$/, ''))) return true;
  if (!token || token.length < 2 || token.length > 160 || /\s/.test(token)) return false;
  if (token.startsWith('/') || token.startsWith('-')) return false;
  const clean = token.replace(/\(\s*\)$/, '');
  if (NON_SYMBOL_CODE_WORDS.has(clean)) return false;
  if (canvasNodesBySymbol(clean).length) return true;
  if (/^(?:var::)?(?:[\w./-]+\.(?:c|h)::)??[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) {
    return clean.includes('::') || clean.includes('_') || token.endsWith('()');
  }
  return false;
}

function locateSymbolFromChat(rawSym) {
  const clean = String(rawSym || '').trim().replace(/\(\s*\)$/, '');
  if (!clean) return;
  revealCanvas();
  const matches = canvasNodesBySymbol(clean);
  // 同名静态定义也可能分属不同文件。只有唯一命中才直接选中。
  const node = matches.length === 1 ? matches[0] : null;
  if (node) {
    selectNode(node.id);
    focusBox(node, 110, { keepZoom: true });
    state.flash = { box: node, until: performance.now() + 900, dur: 900 };
    draw({ geometryUnchanged: true });
    setChatStatus(() => t('ai.located', { kind: node.kind === 'var' ? t('manual.kindVar') : t('manual.kindFn'), name: node.name }));
    return;
  }
  if (els.search) {
    const query = clean.replace(/^var::/, '').split('::').pop();
    els.search.value = query;
    els.search.focus();
    void runSearch();
    setChatStatus(() => t('ai.focusSearch', { query }));
  }
}

function citation(text, evidence) {
  const match = /^(.*):L?(\d+)$/.exec(text);
  if (!match) return null;
  const line = Number(match[2]);
  const matches = evidence.filter(item => item.file === match[1] && line >= item.startLine && line <= item.endLine);
  if (!matches.length || matches.some(item => item.traceVersion !== matches[0].traceVersion ||
      item.source.split('\n')[line - item.startLine] !== matches[0].source.split('\n')[line - matches[0].startLine])) return null;
  return `<button type="button" class="ai-sym-link" data-source-index="${evidence.indexOf(matches[0])}" data-source-line="${line}">${esc(text)}</button>`;
}

/** 行内格式：源码引用、可定位的符号、行内代码和粗体。 */
function inlineFormatter(evidence = []) {
  const prose = part => part.split(/([\p{L}\p{N}_.+/-]+:L?\d+)/gu)
    .map((word, i) => i % 2 ? citation(word, evidence) || esc(word) : esc(word)).join('');
  return line => line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, index) => {
    if (index % 2 === 0) return prose(part);
    if (part.startsWith('`')) {
      const inner = part.slice(1, -1);
      const source = citation(inner, evidence);
      if (source) return source;
      if (isClickableSymbolToken(inner)) {
        const clean = inner.trim().replace(/\(\s*\)$/, '');
        const addTitle = esc(t('ai.addExact', { name: clean }));
        const add = sourceSymbol.test(clean) && !canvasNodesBySymbol(clean).length
          ? `<button type="button" class="ai-add-symbol" data-ai-add="${esc(clean)}" title="${addTitle}" aria-label="${addTitle}"></button>` : '';
        return `<button type="button" class="ai-sym-link" data-ai-sym="${esc(clean)}" title="${esc(t('ai.symbolLocate', { name: clean }))}">${esc(inner)}</button>${add}`;
      }
      return `<code>${esc(inner)}</code>`;
    }
    return `<strong>${prose(part.slice(2, -2))}</strong>`;
  }).join('');
}

const formatAssistantText = (text, evidence) => renderMarkdown(text, inlineFormatter(evidence));

function followThinkingScroll(details, pre) {
  if (details.open && details.dataset.streaming === 'true' && pre.dataset.stickToBottom !== 'false') {
    pre.scrollTop = pre.scrollHeight;
  }
}

function showThinking(box, before, thinking, seconds, streaming = false) {
  if (!thinking) return;
  let details = box.querySelector('.ai-think');
  if (!details) {
    details = document.createElement('details');
    details.className = 'ai-think';
    details.open = streaming;
    details.innerHTML = '<summary></summary><pre></pre>';
    box.insertBefore(details, box.querySelector('.ai-investigate') || box.querySelector('.ai-steps') || before);
    const pre = details.querySelector('pre');
    details.querySelector('summary').addEventListener('click', () => {
      details.dataset.userToggled = '1';
    });
    pre.addEventListener('scroll', () => {
      if (pre.clientHeight) pre.dataset.stickToBottom = String(isNearBottom(pre));
    }, { passive: true });
    details.addEventListener('toggle', () => followThinkingScroll(details, pre));
  }
  details.dataset.streaming = String(streaming);
  if (!streaming && !details.dataset.userToggled) details.open = false;
  const timer = Number.isFinite(seconds) ? ` · ${seconds.toFixed(1)}s` : '';
  details.querySelector('summary').textContent = streaming
    ? t('ai.thinking', { timer: timer || '…' })
    : t('ai.thought', { timer });
  const pre = details.querySelector('pre');
  // 思考内容只在末尾增长，接着写即可，不必每帧重排全文。
  const shown = pre.firstChild;
  if (shown?.nodeType === 3 && thinking.startsWith(shown.data)) {
    if (thinking.length > shown.length) shown.appendData(thinking.slice(shown.length));
  } else pre.textContent = thinking;
  followThinkingScroll(details, pre);
}

function renderQuestion(text, message, thread) {
  const card = document.createElement('div');
  card.className = 'ai-question';
  text.before(card);
  card.appendChild(text);

  const options = document.createElement('div');
  options.className = 'ai-question-opts';
  if (message.questionOptions.length) card.appendChild(options);

  const pending = thread.messages.at(-1) === message;
  for (const [index, option] of message.questionOptions.entries()) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ai-q-opt';
    button.textContent = option.label;
    button.disabled = !pending;
    button.classList.toggle('chosen', index === message.questionSelected);
    if (option.description) {
      const description = document.createElement('small');
      description.textContent = option.description;
      button.appendChild(description);
    }
    button.addEventListener('click', () => {
      if (activeAbort || compacting || activeChatId !== thread.id || thread.messages.at(-1) !== message) return;
      if (chatProjectId !== (state.view?.projectId ?? chatProjectId)) return;
      if (!llmConfig.baseUrl || !llmConfig.model) {
        void sendPrompt(option.label);
        return;
      }
      message.questionSelected = index;
      button.classList.add('chosen');
      void sendPrompt(option.label);
    });
    options.appendChild(button);
  }

  if (pending && message.allowCustom !== false) {
    const hint = document.createElement('p');
    hint.className = 'ai-q-hint';
    hint.textContent = t('ai.questionCustom');
    card.appendChild(hint);
  }
}

function prefillPrompt(draft, readOnly = false) {
  acceptedSuggestion = null;
  readOnlyDraft = readOnly ? draft : null;
  inputEl.value = draft;
  inputEl.focus();
  inputEl.setSelectionRange(draft.length, draft.length);
  syncInputSuggestion();
}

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
    : { ...option, readOnly: !option.edit, label: t(option.label), prompt: t(option.prompt) };
}

function buildFallbackFollowups(message) {
  const tools = Array.isArray(message?.tools) ? message.tools : [];
  const successfulTools = tools.filter(tool => tool.ok !== false);
  const addedToCanvas = successfulTools.some(tool => tool.name === 'add_to_canvas');
  const action = successfulTools.findLast(tool => FOLLOWUPS.has(tool.name) &&
    (tool.name !== 'get_git_changes' || !addedToCanvas));
  if (action) return FOLLOWUPS.get(action.name).map(translateFollowup);
  if (canvasSelection) {
    const { questions } = describeSelection(canvasSelection);
    if (questions?.length) {
      return [
        ...questions.slice(0, 2),
        { label: t('ai.follow.indirect'), prompt: t('ai.inspectSelection'), readOnly: true },
      ];
    }
  }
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

/** 本轮因只读而没有执行的修改，可以由用户一键授权后重做。 */
function readOnlyRetry(message, thread) {
  if (!message.readTurn || !message.tools?.some(tool => tool.blocked && tool.access === 'edit')) return null;
  const original = thread.messages[thread.messages.indexOf(message) - 1];
  if (original?.role !== 'user' || !original.text) return null;
  return () => {
    const { files, images, attachments, stagedImages, uiContext, history } = sentInputs.get(original) || {};
    void sendPrompt(original.text, uiContext ?? null, { accessMode: 'edit', original: { files, images, attachments: attachments || original.attachedFiles, stagedImages, history } });
  };
}

function renderFollowups(box, message, thread) {
  if (thread.messages.at(-1) !== message || message.error) return;
  const tools = message.tools || [];
  if (tools.some(tool => tool.name === 'ask_user')) return;
  const dynamicOptions = sanitizeSuggestions(message.suggestions);
  let options = dynamicOptions;
  const isDynamic = dynamicOptions.length > 0;
  if (!isDynamic) {
    if (message.completed === false) return;
    options = buildFallbackFollowups(message);
  }
  if (!options.length) return;

  const chips = document.createElement('div');
  chips.className = 'ai-followups';
  const lead = document.createElement('span');
  lead.textContent = t('ai.nextActions');
  chips.append(lead);
  chips.setAttribute('role', 'group');
  chips.setAttribute('aria-label', isDynamic ? t('ai.followupDynamic') : t('ai.followupGroup'));
  const redo = readOnlyRetry(message, thread);
  if (redo) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ai-followup-chip primary';
    button.dataset.aiRedo = 'edit';
    button.textContent = t('ai.follow.retryEdit');
    button.addEventListener('click', () => {
      if (activeAbort || compacting || activeChatId !== thread.id || thread.messages.at(-1) !== message) return;
      redo();
    });
    chips.append(button);
  }
  for (const option of options) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ai-followup-chip';
    if (isDynamic) button.dataset.aiDynamic = 'true';
    button.textContent = suggestionLabel(option);
    button.title = button.textContent;
    button.addEventListener('click', () => {
      if (compacting || activeChatId !== thread.id || thread.messages.at(-1) !== message) return;
      if (chatProjectId !== (state.view?.projectId ?? chatProjectId)) return;
      if (option.draft) {
        prefillPrompt(option.draft);
        if (option.draft.startsWith(BOOKMARK_COMMAND)) setChatStatus(() => t('ai.bookmarkEnter'));
      } else {
        void sendPrompt(option.prompt, undefined, {
          displayText: isDynamic ? null : option.label,
          ...(!isDynamic && option.edit ? { accessMode: 'edit' } : {}),
          readOnly: option.readOnly === true || (!isDynamic && !option.edit),
        });
      }
    });
    chips.appendChild(button);
  }
  box.appendChild(chips);
  syncInputSuggestion();
}

function selectionKey(selection) {
  if (selection?.kind === 'node' && selection.id) return `node:${selection.id}`;
  if (selection?.kind === 'edge' && selection.edgeKey) return `edge:${selection.edgeKey}`;
  if (selection?.kind === 'file' && typeof selection.path === 'string') return `file:${selection.path}`;
  if (selection?.kind === 'pair') {
    const a = selection.fromId || selection.ids?.[0] || '';
    const b = selection.toId || selection.ids?.[1] || '';
    if (a && b) return `pair:${a}|${b}`;
  }
  if (selection?.kind === 'dataflow' && (selection.targetId || selection.id)) {
    const f = selection.focused;
    return 'df:' + JSON.stringify([selection.projectId, selection.comparisonId, selection.sessionRevision,
      selection.targetId || selection.id, selection.dir || 'out', f?.varId, f?.mode, f?.peerId, f?.version]);
  }
  return '';
}

function stripUiOnlySelectionFields(item) {
  if (!item || typeof item !== 'object') return item;
  const { _pinned, trunkBranches, trunkActiveIndex, trunkAll, ...clean } = item;
  return clean;
}

function expandSelectionItems(selection) {
  if (!selection || typeof selection !== 'object') return [];
  return [stripUiOnlySelectionFields(selection)];
}

function describeSelection(selection) {
  if (selection.kind === 'pair') {
    const [a, b] = selection.nodes || [];
    const idA = selection.fromId || a?.id || selection.ids?.[0] || '';
    const idB = selection.toId || b?.id || selection.ids?.[1] || '';
    const nameA = selection.fromName || a?.name || idA.split('::').pop() || '';
    const nameB = selection.toName || b?.name || idB.split('::').pop() || '';
    const n = Number(selection.pathCount) || (selection.visiblePaths?.length || 0);
    const rwCount = Array.isArray(selection.rwPaths) ? selection.rwPaths.length : 0;
    const caption = n || rwCount
      ? t('ai.selection.pair', { nameA, nameB, n, rwCount })
      : t('ai.selection.noPath', { nameA, nameB });
    return {
      caption,
      questions: (n || rwCount) ? [
        { label: t('ai.question.pair'), prompt: t('ai.prompt.pair', { idA, idB }), readOnly: true },
        { label: t('ai.question.paths'), prompt: t('ai.prompt.paths', { idA, idB }), readOnly: true },
      ] : [
        { label: t('ai.question.noPath'), prompt: t('ai.prompt.noPath', { idA, idB }), readOnly: true },
        { label: t('ai.question.findRelation'), prompt: t('ai.prompt.findRelation', { idA, idB }), edit: true },
      ],
    };
  }
  if (selection.kind === 'dataflow') {
    const id = selection.targetId || selection.id || '';
    const name = selection.targetName || selection.name || id.replace(/^var::/, '').split('::').pop();
    const dirLabel = selection.dir === 'in' ? t('ai.selection.in') : selection.dir === 'both' ? t('ai.selection.both') : t('ai.selection.out');
    return {
      caption: t('ai.selection.flow', { dirLabel, name }),
      questions: [
        { label: t('ai.question.flow'), prompt: t('ai.prompt.flowSelection', { id, dirLabel }), readOnly: true },
        { label: t('ai.question.present'), prompt: t('ai.prompt.presentFlow', { id }), edit: true },
      ],
    };
  }
  if (selection.kind === 'node') {
    const { id, name, file, line } = selection;
    const variable = selection.nodeKind === 'var';
    const location = file ? ` (${file}${line ? `:${line}` : ''})` : '';
    return {
      caption: t('ai.selection.caption', { kind: variable ? t('manual.kindVar') : t('manual.kindFn'), name: (name || id) + location }),
      questions: variable ? [
        { label: t('ai.question.variable'), prompt: t('ai.prompt.variable', { id }), readOnly: true },
        { label: t('ai.question.readWrite'), prompt: t('ai.prompt.readWrite', { id }), readOnly: true },
      ] : [
        { label: t('ai.question.function'), prompt: t('ai.prompt.function', { id }), readOnly: true },
        { label: t('ai.question.upstream'), prompt: t('ai.prompt.upstream', { id }), readOnly: true },
      ],
    };
  }
  if (selection.kind === 'edge') {
    const { from, to, fromName, toName, labels = [], line } = selection;
    const tag = labels.find(label => label.preset === 'task')?.text || labels[0]?.text;
    const endpoints = `${fromName || from?.split('::').pop()} → ${toName || to?.split('::').pop()}`;
    const edgeRef = `「${from} → ${to}」${line ? t('ai.selection.line', { line }) : ''}`;
    return {
      caption: t('ai.selection.edge', { tagText: tag ? ` [${tag}]` : '', endpoints }),
      questions: [
        { label: t('ai.question.edge'), prompt: t('ai.prompt.edge', { edgeRef }), readOnly: true },
        { label: t('ai.question.period'), prompt: t('ai.prompt.period', { edgeRef }), readOnly: true },
      ],
    };
  }
  const directory = selection.containerKind === 'dir';
  const kind = directory ? t('ai.directory') : t('ai.file');
  const path = selection.path || '.';
  return {
    caption: t('ai.selection.caption', { kind, name: selection.path || selection.label || path }),
    questions: [
      { label: directory ? t('ai.question.dir') : t('ai.question.file'), prompt: t('ai.prompt.fileFunctions', { kind, path }), readOnly: true },
      { label: t('ai.question.impact'), prompt: t('ai.prompt.fileImpact', { kind, path }), readOnly: true },
    ],
  };
}

function selectTrunkBranchAt(index) {
  const branches = canvasSelection?.kind === 'edge' ? canvasSelection.trunkBranches : null;
  if (!Array.isArray(branches) || branches.length < 2) return;
  const wrapped = ((index % branches.length) + branches.length) % branches.length;
  const targetDetail = branches[wrapped];
  const trunkHits = Array.isArray(state.trunkHits) && state.trunkHits.length > 1 ? state.trunkHits : null;
  const targetEdge = trunkHits?.find((e) => edgeKey(e) === targetDetail?.edgeKey)
    || state.view?.edges?.find((e) => edgeKey(e) === targetDetail?.edgeKey);
  if (targetEdge && typeof hooks.selectEdge === 'function') {
    hooks.selectEdge(targetEdge, { trunkHits, trunkGroup: null, scrollToTrunkBranch: true });
  }
}

// ---------------- 上下文芯片 ----------------
const chipViews = new Map(); // selectionKey -> createChip 的返回值
const twinLabels = new Map(); // 完整 ID 或文件路径 -> { tag, count }，null 表示名称唯一
let chipsExpanded = false;
const CHIP_ROWS = 2, CHIP_GAP = 4;

const describedIds = item => (item.kind === 'file' ? [item.containerKind === 'dir' ? '' : item.path] : describeChip(item).ids || []).filter(Boolean);

/** 名称是否与工程里的其他定义重复要问服务端。芯片先显示，标记到达后再补。 */
async function loadTwinLabels() {
  // 抽屉关着时每次点选画布都会更新候选，这时不必打扰服务端，打开后再查。
  if (!drawer.classList.contains('show')) return;
  const wanted = [...pinnedSelections, canvasSelection].filter(Boolean).flatMap(describedIds).filter(id => !twinLabels.has(id));
  if (!wanted.length) return;
  const projectId = state.view?.projectId;
  for (const id of wanted) twinLabels.set(id, null);
  const result = await api.aiDescribe([...new Set(wanted)]).catch(() => null);
  if (!result?.ok || result.projectId !== projectId || projectId !== state.view?.projectId) {
    for (const id of wanted) twinLabels.delete(id);
    return;
  }
  for (const [id, label] of Object.entries(result.labels)) twinLabels.set(id, label);
  if (Object.keys(result.labels).length) renderSelectionBar();
}

function chipTitle(item, chip, status) {
  const { caption } = describeSelection(item);
  const id = item.kind === 'node' && item.id !== chip.name ? item.id : '';
  return [caption, id && !caption.includes(id) ? id : '', chip.sameName > 1 ? t('ai.chip.sameName', { tag: chip.tag, n: chip.sameName }) : '', status, t('ai.chip.keys')]
    .filter(Boolean).join('\n');
}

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
  if (!target) return void (ids[0] ? locateSymbolFromChat(ids[0]) : missing());
  if (edge) { focusBox(target, 110, { keepZoom: true }); return; }
  locateSymbolFromChat(target.id);
}

function removePinned(key, { keepFocus = false } = {}) {
  const at = pinnedSelections.findIndex(item => selectionKey(item) === key);
  if (at < 0) return;
  highlightItem(pinnedSelections[at], false);
  pinnedSelections.splice(at, 1);
  if (pinnedSelections.length < 2) selectedRelationIntent = 'auto';
  renderSelectionBar();
  if (keepFocus) (focusableChips()[Math.min(at, pinnedSelections.length - 1)] || inputEl).focus({ preventScroll: true });
}

const focusableChips = () => pinnedSelections.map(item => chipViews.get(selectionKey(item))?.main).filter(main => main && !main.closest('[hidden]'));

/** 整组芯片只占一个 Tab 停靠点，左右键在芯片之间移动。 */
function syncChipFocus() {
  const chips = focusableChips();
  const current = chips.find(main => main === document.activeElement) || chips.find(main => main.tabIndex === 0) || chips[0];
  for (const main of chips) main.tabIndex = main === current ? 0 : -1;
}
pinnedListEl.addEventListener('keydown', (event) => {
  const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
  const chips = focusableChips(), at = chips.indexOf(document.activeElement);
  if (!step || at < 0) return;
  event.preventDefault();
  chips[(at + step + chips.length) % chips.length].focus();
  syncChipFocus();
});

function layoutChips() {
  const views = pinnedSelections.map(item => chipViews.get(selectionKey(item)));
  const elements = views.map(view => view.element);
  for (const element of elements) element.hidden = false;
  contextToggle.hidden = true;
  clearContextBtn.hidden = elements.length < 2;
  if (!elements.length || !chipRowEl.clientWidth) return;
  const width = chipRowEl.clientWidth;
  const lead = candidatePill.hidden ? 0 : candidatePill.offsetWidth;
  const visible = fitChips(elements.map(element => element.offsetWidth), { width, gap: CHIP_GAP, rows: CHIP_ROWS, more: 48, lead });
  if (visible >= elements.length && !chipsExpanded) return;
  const hiddenCount = elements.length - visible;
  if (!hiddenCount) { chipsExpanded = false; return; }
  contextToggle.hidden = false;
  contextToggle.setAttribute('aria-expanded', String(chipsExpanded));
  contextCountEl.textContent = chipsExpanded ? t('ai.contextLess') : t('ai.contextCount', { n: hiddenCount });
  contextToggle.title = chipsExpanded ? t('ai.contextToggle') : t('ai.contextMore', { n: hiddenCount });
  contextToggle.setAttribute('aria-label', contextToggle.title);
  clearContextBtn.hidden = !chipsExpanded;
  chipRowEl.classList.toggle('expanded', chipsExpanded);
  if (!chipsExpanded) for (const element of elements.slice(visible)) element.hidden = true;
}
contextToggle.addEventListener('click', () => {
  chipsExpanded = !chipsExpanded;
  layoutChips();
  syncChipFocus();
});
clearContextBtn.addEventListener('click', () => {
  pinnedSelections.length = 0;
  selectedRelationIntent = 'auto';
  chipsExpanded = false;
  renderSelectionBar();
  inputEl.focus({ preventScroll: true });
});
let chipRowWidth = 0;
new ResizeObserver(() => {
  if (chipRowEl.clientWidth === chipRowWidth) return;
  chipRowWidth = chipRowEl.clientWidth;
  if (pinnedSelections.length) { layoutChips(); syncChipFocus(); }
}).observe(chipRowEl);

candidateMain.addEventListener('click', () => { if (canvasSelection) void locateItem(canvasSelection); });
candidatePill.addEventListener('mouseenter', () => { if (canvasSelection) highlightItem(canvasSelection, true); });
candidatePill.addEventListener('mouseleave', () => { if (canvasSelection) highlightItem(canvasSelection, false); });

function renderSelectionBar() {
  const hasPinned = pinnedSelections.length > 0;
  const hasActive = Boolean(canvasSelection);
  const activeKey = selectionKey(canvasSelection);
  const alreadyPinned = hasActive && pinnedSelections.some(item => selectionKey(item) === activeKey);
  selectionBar.hidden = !hasPinned && !hasActive;
  if (!hasPinned) chipsExpanded = false;
  // 候选加入后直接变成附加项，不再重复显示一份。
  candidatePill.hidden = !hasActive || alreadyPinned;

  const labels = chipLabels([...pinnedSelections, ...(hasActive ? [canvasSelection] : [])], Object.fromEntries(twinLabels));
  const keys = new Set();
  pinnedSelections.forEach((item, index) => {
    const key = selectionKey(item);
    keys.add(key);
    if (!chipViews.has(key)) {
      const current = () => pinnedSelections.find(entry => selectionKey(entry) === key);
      chipViews.set(key, createChip({
        onLocate: () => { if (current()) void locateItem(current()); },
        onHover: on => { if (current()) highlightItem(current(), on); },
        onPin: () => { const entry = current(); if (entry) { entry._pinned = !entry._pinned; renderSelectionBar(); } },
        onRemove: () => removePinned(key, { keepFocus: chipViews.get(key)?.element.contains(document.activeElement) }),
      }));
    }
    const view = chipViews.get(key), pinned = Boolean(item._pinned), { caption } = describeSelection(item);
    view.update({ chip: labels[index], pinned, title: chipTitle(item, labels[index], t(pinned ? 'ai.chip.pinned' : 'ai.chip.once')),
      pinLabel: pinned ? t('ai.pin.lockedHint') : t('ai.pin.hint'), removeLabel: t('ai.pin.remove', { caption }) });
    if (pinnedListEl.children[index] !== view.element) pinnedListEl.insertBefore(view.element, pinnedListEl.children[index] || null);
  });
  for (const [key, view] of chipViews) if (!keys.has(key)) { view.element.remove(); chipViews.delete(key); }
  pinnedListEl.hidden = !hasPinned;
  clearContextBtn.textContent = t('ai.pin.clear', { n: pinnedSelections.length });

  const showRelation = pinnedSelections.length >= 2 || pinnedSelections.some(s => s?.kind === 'pair' || s?.kind === 'dataflow');
  relationBarEl.hidden = !showRelation;
  if (relationSelectEl.value !== selectedRelationIntent) relationSelectEl.value = selectedRelationIntent;

  selectionRowEl.hidden = !hasActive;
  contextDetails.hidden = !hasActive && !showRelation;
  if (trunkSwitchEl) {
    const branches = hasActive && canvasSelection.kind === 'edge' && Array.isArray(canvasSelection.trunkBranches) && canvasSelection.trunkBranches.length > 1
      ? canvasSelection.trunkBranches
      : null;
    trunkSwitchEl.hidden = !branches;
    if (branches && trunkSelectEl) {
      const activeIdx = Number.isInteger(canvasSelection.trunkActiveIndex) && canvasSelection.trunkActiveIndex >= 0
        ? canvasSelection.trunkActiveIndex
        : Math.max(0, branches.findIndex((b) => b.edgeKey === canvasSelection.edgeKey));
      if (trunkBadgeEl) trunkBadgeEl.textContent = t('ai.trunkPosition', { current: activeIdx + 1, total: branches.length });
      trunkSelectEl.replaceChildren(...branches.map((b, idx) => {
        const from = b.fromName || b.from?.split('::').pop() || '';
        const to = b.toName || b.to?.split('::').pop() || '';
        const line = b.line ? ` :${b.line}` : '';
        return new Option(`${idx + 1}. ${from} → ${to}${line}`, String(idx), false, idx === activeIdx);
      }));
      trunkSelectEl.value = String(activeIdx);
    }
  }
  selectionQuestions.replaceChildren();
  if (hasActive) {
    const { questions } = describeSelection(canvasSelection);
    const chip = labels.at(-1);
    candidatePill.dataset.kind = chip.icon;
    setChipName(selectionText, chip.name);
    const tag = document.createElement('span');
    tag.className = 'ai-chip-tag';
    tag.textContent = chip.tag;
    candidateMain.replaceChildren(icon(chip.icon), selectionText, ...(chip.tag ? [tag] : []));
    candidateMain.title = chipTitle(canvasSelection, chip, t('ai.chip.candidate', { name: chip.name })).replace('\n' + t('ai.chip.keys'), '');
    candidateMain.setAttribute('aria-label', t('ai.chip.candidate', { name: [chip.name, chip.tag].filter(Boolean).join(' ') }));
    if (pinSelectionBtn) {
      pinSelectionBtn.disabled = alreadyPinned || pinnedSelections.length >= MAX_PINNED_SELECTIONS;
      pinSelectionBtn.title = alreadyPinned
        ? t('ai.pin.attached')
        : pinnedSelections.length >= MAX_PINNED_SELECTIONS
          ? t('ai.pin.limit', { n: MAX_PINNED_SELECTIONS })
          : t('ai.pin.previewHint');
    }
    for (const { label, prompt, readOnly, edit } of questions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ai-followup-chip';
      button.textContent = suggestionLabel({ label, edit });
      button.title = button.textContent;
      button.disabled = Boolean(compacting);
      button.addEventListener('click', () => {
        const stagedOk = pinSelectionSnapshot(canvasSelection, { quiet: true });
        const frozenCtx = currentUiContext();
        if (!stagedOk && pinnedSelections.length >= MAX_PINNED_SELECTIONS) {
          setChatStatus(() => t('ai.pin.full', { n: MAX_PINNED_SELECTIONS }), false);
        }
        void sendPrompt(prompt, frozenCtx, { displayText: label, readOnly, ...(edit ? { accessMode: 'edit' } : {}) });
      });
      selectionQuestions.appendChild(button);
    }
  }
  layoutChips();
  syncChipFocus();
  refreshUsage();
  void loadTwinLabels();
  followChatScroll();
}

function setCanvasSelection(selection, explicit = false) {
  const key = selectionKey(selection);
  if (explicit) dismissedSelectionKeys.delete(key);
  const next = key && !dismissedSelectionKeys.has(key) ? selection : null;
  if (canvasSelection === next) return;
  canvasSelection = next;
  renderSelectionBar();
  syncInputSuggestion();
}

function pinSelectionSnapshot(selection, { pinned = false, quiet = false } = {}) {
  if (!selection) return false;
  const clean = stripUiOnlySelectionFields(selection);
  const key = selectionKey(clean);
  if (!key) return false;
  if (pinnedSelections.some((x) => selectionKey(x) === key)) return true;
  if (pinnedSelections.length >= MAX_PINNED_SELECTIONS) {
    if (!quiet) setChatStatus(() => t('ai.pin.kept', { n: MAX_PINNED_SELECTIONS }), true);
    return false;
  }
  pinnedSelections.push({ ...clean, ...(pinned ? { _pinned: true } : {}) });
  renderSelectionBar();
  if (!quiet) {
    const n = pinnedSelections.length;
    setChatStatus(() => t('ai.pin.added', { n }));
  }
  return true;
}

function pinCurrentSelection() {
  pinSelectionSnapshot(canvasSelection);
}

function summarizeUiContext(uiContext) {
  if (!uiContext || typeof uiContext !== 'object') return '';
  const list = Array.isArray(uiContext.items) && uiContext.items.length ? uiContext.items : [uiContext];
  const labels = list.map((item) => {
    if (!item || typeof item !== 'object') return '';
    if (item.kind === 'node') return t('ai.history.node', { id: item.id || item.name || '' }).trim();
    if (item.kind === 'edge') {
      const endpoints = item.from && item.to ? `${item.from} → ${item.to}` : (item.edgeKey || '');
      return endpoints ? t('ai.history.edge', { endpoints }) : '';
    }
    if (item.kind === 'pair') {
      const a = item.fromName || item.fromId || '';
      const b = item.toName || item.toId || '';
      return a && b ? t('ai.history.pair', { a, b }) : '';
    }
    if (item.kind === 'dataflow') {
      const tName = item.targetName || item.targetId || '';
      return tName ? t('ai.history.flow', { name: tName }) : '';
    }
    if (item.kind === 'file') return item.path ? t('ai.history.file', { path: item.path }) : '';
    return '';
  }).filter(Boolean);
  if (!labels.length) return '';
  return labels.join(t('ai.history.sep')).slice(0, 260);
}

/** 仅返回用户明确附着/暂存进芯片槽位的上下文（被动候选绝不自动发送）。 */
function currentUiContext() {
  const items = [];
  const seen = new Set();
  for (const source of pinnedSelections) {
    for (const item of expandSelectionItems(source)) {
      const key = selectionKey(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push(item);
      if (items.length >= MAX_PINNED_SELECTIONS) break;
    }
    if (items.length >= MAX_PINNED_SELECTIONS) break;
  }
  if (!items.length) return undefined;
  return {
    ...items[0],
    items,
    ...(selectedRelationIntent && selectedRelationIntent !== 'auto' ? { relationIntent: selectedRelationIntent } : {}),
  };
}

function consumeUnpinnedStagedSelections(sentUiContext) {
  if (!sentUiContext?.items?.length) return;
  const sentKeys = new Set(sentUiContext.items.map(selectionKey).filter(Boolean));
  const kept = pinnedSelections.filter((item) => item._pinned || !sentKeys.has(selectionKey(item)));
  if (kept.length !== pinnedSelections.length) {
    pinnedSelections.splice(0, pinnedSelections.length, ...kept);
    if (!pinnedSelections.length) selectedRelationIntent = 'auto';
    renderSelectionBar();
  }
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

function updateAttachButton() {
  if (!attachShotBtn) return;
  const total = pendingImages.length + pendingFiles.length;
  attachShotBtn.setAttribute('aria-pressed', String(total > 0));
  attachShotBtn.setAttribute('aria-label', t('ai.attachHint'));
  if (total > 0) {
    const parts = [];
    if (pendingImages.length) parts.push(t('ai.imageCount', { n: pendingImages.length }));
    if (pendingFiles.length) parts.push(t('ai.fileCount', { n: pendingFiles.length }));
    attachTextEl.textContent = t('ai.attachedCount', { items: parts.join('+') });
  } else {
    attachTextEl.textContent = t('ai.attach');
  }
}

/** 选取范围的正文。同一范围只拼接一次，占用估算每次输入都会用到。 */
function pendingFileContent(file) {
  if (file.saved) return file.saved;
  const start = Math.max(1, file.startLine || 1);
  const end = Math.max(start, Math.min(file.lines.length, file.endLine || file.lines.length));
  if (file.range?.startLine !== start || file.range.endLine !== end) {
    file.range = { name: file.name, startLine: start, endLine: end, totalLines: file.lines.length, content: file.lines.slice(start - 1, end).join('\n') };
  }
  return file.range;
}

function renderAttachments() {
  updateAttachButton();
  refreshUsage();
  if (!attachmentsEl) return;
  const hasAny = pendingImages.length > 0 || pendingFiles.length > 0;
  attachmentsEl.hidden = !hasAny;
  attachmentsEl.replaceChildren();
  if (!hasAny) return;

  for (const img of pendingImages) {
    const card = document.createElement('div');
    card.className = 'ai-att-img';
    const thumb = document.createElement('img');
    thumb.className = 'ai-att-thumb';
    thumb.src = img.dataUrl;
    thumb.alt = img.label || t('ai.screenshot');
    thumb.title = t('ai.previewHint');
    thumb.addEventListener('click', () => openImageLightbox(img.dataUrl, `${img.label} (${img.width}×${img.height})`));
    const meta = document.createElement('div');
    meta.className = 'ai-att-meta';
    const name = document.createElement('span');
    name.className = 'ai-att-name';
    name.textContent = name.title = img.label || t('ai.canvasShot');
    const sub = document.createElement('span');
    sub.className = 'ai-att-sub';
    sub.textContent = t('ai.thumbHint', { width: img.width, height: img.height });
    meta.append(name, sub);
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'ai-att-rm';
    rm.setAttribute('aria-label', t('ai.removeImage', { label: img.label }));
    rm.append(icon('remove'));
    rm.addEventListener('click', () => {
      const idx = pendingImages.findIndex((x) => x.id === img.id);
      if (idx >= 0) pendingImages.splice(idx, 1);
      renderAttachments();
    });
    card.append(thumb, meta, rm);
    attachmentsEl.appendChild(card);
  }

  for (const file of pendingFiles) {
    const chip = document.createElement('div');
    chip.className = 'ai-att-file';
    const title = document.createElement('span');
    title.textContent = file.name;
    title.title = t('ai.fileLines', { name: file.name, n: file.lines.length });
    const range = document.createElement('span');
    range.className = 'ai-att-range';
    const startInput = document.createElement('input');
    startInput.type = 'number';
    startInput.min = '1';
    startInput.max = String(Math.max(1, file.lines.length));
    startInput.value = String(file.startLine);
    startInput.title = t('ai.startLine');
    const endInput = document.createElement('input');
    endInput.type = 'number';
    endInput.min = '1';
    endInput.max = String(Math.max(1, file.lines.length));
    endInput.value = String(file.endLine);
    endInput.title = t('ai.endLine');
    const syncRange = () => {
      const total = Math.max(1, file.lines.length);
      file.startLine = Math.max(1, Math.min(total, Math.trunc(Number(startInput.value) || 1)));
      file.endLine = Math.max(file.startLine, Math.min(total, Math.trunc(Number(endInput.value) || total)));
      startInput.value = String(file.startLine);
      endInput.value = String(file.endLine);
      refreshUsage();
    };
    startInput.addEventListener('change', syncRange);
    endInput.addEventListener('change', syncRange);
    range.append('L', startInput, '-', endInput, t('ai.linesTotal', { n: file.lines.length }));
    if (file.saved) range.textContent = `L${file.startLine}–${file.endLine}`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'ai-att-rm';
    rm.setAttribute('aria-label', t('ai.removeFile', { name: file.name }));
    rm.append(icon('remove'));
    rm.addEventListener('click', () => {
      const idx = pendingFiles.findIndex((x) => x.id === file.id);
      if (idx >= 0) pendingFiles.splice(idx, 1);
      renderAttachments();
    });
    chip.append(icon('text'), title, range, rm);
    attachmentsEl.appendChild(chip);
  }
}

function addImageAttachment(img) {
  if (!img?.dataUrl) return false;
  if (pendingImages.length >= MAX_PENDING_IMAGES) {
    pendingImages.shift();
  }
  pendingImages.push({
    id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    dataUrl: img.dataUrl,
    label: img.label || t('ai.image'),
    width: img.width || 0,
    height: img.height || 0,
  });
  renderAttachments();
  return true;
}

function captureViewportImage() {
  const cv = els.cv;
  if (!cv || !cv.width || !cv.height) return null;
  try {
    const maxDim = 1280;
    const scale = Math.min(1, maxDim / Math.max(cv.width, cv.height));
    const w = Math.max(1, Math.round(cv.width * scale));
    const h = Math.max(1, Math.round(cv.height * scale));
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const ctx = off.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#F7F6F2';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(cv, 0, 0, w, h);
    ctx.save();
    ctx.scale(scale, scale);
    compositeEffects(ctx);
    ctx.restore();
    const dataUrl = off.toDataURL('image/jpeg', 0.85);
    return dataUrl.startsWith('data:image/') ? { dataUrl, width: w, height: h, label: t('ai.canvasView') } : null;
  } catch {
    return null;
  }
}

function resolveSelectedCanvasBox() {
  const v = state.view;
  if (!v) return null;
  const findBox = (kind, id) => {
    if (!id) return null;
    if (kind === 'file') {
      const g = (v.groups || []).find((x) => x.id === id);
      return g ? { kind: 'file', box: g, label: t('ai.selection.file', { name: g.label || g.id }) } : null;
    }
    const c = (v.containers || []).find((x) => x.id === id && !x.root);
    return c ? { kind: 'dir', box: c, label: t('ai.selection.dir', { name: c.label || c.id }) } : null;
  };
  if (state.ctxBox?.id) {
    const found = findBox(state.ctxBox.kind, state.ctxBox.id);
    if (found) return found;
  }
  if (canvasSelection?.kind === 'file' && canvasSelection.path) {
    const found = findBox(canvasSelection.containerKind === 'dir' ? 'dir' : 'file', canvasSelection.path);
    if (found) return found;
  }
  if (state.selected) {
    const node = (v.nodes || []).find((n) => n.id === state.selected);
    if (node?.group) {
      const found = findBox('file', node.group);
      if (found) return found;
    }
  }
  return null;
}

function captureScopedBoxAttachment(entry) {
  if (!entry?.box) return false;
  const shot = captureBoxImage(entry.box, { padding: 28, maxDim: 1280 });
  if (!shot) {
    setChatStatus(() => t('ai.captureFail'), true);
    return false;
  }
  addImageAttachment({ ...shot, label: entry.label || entry.box.label || entry.box.id });
  setChatStatus(() => t('ai.captured', { name: entry.label }));
  return true;
}

function encodeImageBlob(blob, label = t('ai.externalShot')) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const maxDim = 1280;
        const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
        const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
        const off = document.createElement('canvas');
        off.width = w;
        off.height = h;
        const ctx = off.getContext('2d');
        if (!ctx) { resolve(null); return; }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = off.toDataURL('image/jpeg', 0.85);
        resolve(dataUrl.startsWith('data:image/') ? { dataUrl, width: w, height: h, label } : null);
      } catch {
        resolve(null);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}

async function addImageFromBlob(blob, label = t('ai.clipboardShot')) {
  const encoded = await encodeImageBlob(blob, label);
  if (!encoded) {
    setChatStatus(() => t('ai.imageError'), true);
    return false;
  }
  addImageAttachment(encoded);
  setChatStatus(() => t('ai.imageAdded', { w: encoded.width, h: encoded.height, label }));
  return true;
}

async function addExternalTextFile(file) {
  if (!file) return false;
  if (file.size > 1_500_000) {
    setChatStatus(() => t('ai.fileTooLarge', { name: file.name }), true);
    return false;
  }
  const text = await file.text().catch(() => null);
  if (typeof text !== 'string' || !text.trim()) {
    setChatStatus(() => t('ai.fileEmpty', { name: file.name }), true);
    return false;
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (pendingFiles.length >= MAX_PENDING_FILES) pendingFiles.shift();
  const endLine = Math.min(lines.length, 200);
  pendingFiles.push({
    id: `file_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: file.name,
    lines,
    startLine: 1,
    endLine,
  });
  renderAttachments();
  setChatStatus(() => t('ai.fileAdded', { name: file.name, n: lines.length, endLine }));
  return true;
}

function closeAttachMenu() {
  if (!attachMenuEl) return;
  attachMenuEl.hidden = true;
  attachShotBtn?.setAttribute('aria-expanded', 'false');
}

function openAttachMenu() {
  if (!attachMenuEl) return;
  attachMenuEl.replaceChildren();
  const addItem = (iconName, title, hint, onClick, disabled = false) => {
    const btnEl = document.createElement('button');
    btnEl.type = 'button';
    btnEl.setAttribute('role', 'menuitem');
    btnEl.disabled = disabled;
    const span = document.createElement('span');
    setIconText(span, iconName, title);
    btnEl.appendChild(span);
    if (hint) {
      const small = document.createElement('small');
      small.textContent = hint;
      btnEl.appendChild(small);
    }
    btnEl.addEventListener('click', () => {
      closeAttachMenu();
      onClick();
    });
    attachMenuEl.appendChild(btnEl);
  };
  const addSep = () => {
    const sep = document.createElement('div');
    sep.className = 'ai-attach-sep';
    attachMenuEl.appendChild(sep);
  };
  const addTitle = (text) => {
    const el = document.createElement('div');
    el.className = 'ai-attach-menu-title';
    el.textContent = text;
    attachMenuEl.appendChild(el);
  };

  addTitle(t('ai.captureMenu'));
  const hasNodes = Boolean(state.view?.nodes?.length);
  addItem('image', t('ai.captureCurrent'), t('ai.viewport'), () => {
    const shot = captureViewportImage();
    if (shot) {
      addImageAttachment(shot);
      setChatStatus(() => t('ai.capturedView'));
    } else {
      setChatStatus(() => t('ai.captureEmpty'), true);
    }
  }, !hasNodes);

  const selectedBox = resolveSelectedCanvasBox();
  addItem(
    'image',
    selectedBox ? t('ai.captureSelected') : t('ai.captureBox'),
    selectedBox ? selectedBox.label : t('ai.selectBox'),
    () => captureScopedBoxAttachment(selectedBox),
    !selectedBox,
  );

  const v = state.view;
  const pickableBoxes = [
    ...(v?.containers || []).filter((c) => !c.root).map((c) => ({ kind: 'dir', box: c, label: t('ai.selection.dir', { name: c.label || c.id }) })),
    ...(v?.groups || []).map((g) => ({ kind: 'file', box: g, label: t('ai.selection.file', { name: g.label || g.id }) })),
  ].slice(0, 8);
  if (pickableBoxes.length) {
    addSep();
    addTitle(t('ai.captureBoxes'));
    for (const entry of pickableBoxes) {
      addItem(entry.kind === 'dir' ? 'dir' : 'file', entry.box.label || entry.box.id, entry.box.id, () => {
        captureScopedBoxAttachment(entry);
      });
    }
  }

  addSep();
  addTitle(t('ai.importMenu'));
  addItem('image', t('ai.importImage'), 'PNG / JPG / WebP', () => imageFileInputEl?.click());
  addItem('text', t('ai.importFile'), t('ai.importRange'), () => textFileInputEl?.click());

  attachMenuEl.hidden = false;
  attachShotBtn?.setAttribute('aria-expanded', 'true');
}

const emptyChatEl = messagesEl.querySelector('.empty');
/** 对话开始后收起快捷操作，把空间留给内容。 */
const markChatStarted = started => panes.chat.classList.toggle('has-messages', started);
function showEmptyChat() {
  applyI18n(emptyChatEl);
  messagesEl.replaceChildren(emptyChatEl);
  markChatStarted(false);
}

function syncPresentationHud() {
  if (!presHudEl) return;
  const pres = state.presentation;
  const steps = Array.isArray(pres?.steps) ? pres.steps : [];
  if (!pres || !steps.length) {
    presHudEl.hidden = true;
    return;
  }
  const idx = Math.max(0, Math.min(steps.length - 1, Number(pres.activeIndex) || 0));
  const step = steps[idx];
  presHudEl.hidden = false;
  if (presHudTitleEl) presHudTitleEl.textContent = `${pres.title || t('ai.walkthrough')} · ${step.title || t('ai.step', { n: idx + 1 })}`;
  if (presHudSubEl) presHudSubEl.textContent = step.summary || '';
  if (presHudCounterEl) presHudCounterEl.textContent = `${idx + 1}/${steps.length}`;
  if (presPrevBtn) presPrevBtn.disabled = idx <= 0;
  if (presNextBtn) presNextBtn.disabled = idx >= steps.length - 1;
}

function activatePresentation(pres, stepIndex = 0) {
  const steps = Array.isArray(pres?.steps) ? pres.steps : [];
  if (!pres || !steps.length) {
    setAiOverlay(null);
    return;
  }
  const idx = Math.max(0, Math.min(steps.length - 1, stepIndex));
  const step = steps[idx];
  setAiOverlay({
    action: 'highlight',
    nodeIds: step.nodeIds || [],
    edgeKeys: step.edgeKeys || [],
    focusNodeId: step.focusNodeId || step.nodeIds?.[0] || null,
    stepNumber: idx + 1,
    label: step.title || pres.title || t('ai.walkthrough'),
  }, { ...pres, activeIndex: idx });
  const focusId = step.focusNodeId || step.nodeIds?.[0];
  const node = focusId && state.view?.nodes?.find((n) => n.id === focusId);
  if (node) focusBox(node, 110, { keepZoom: true });
}

function ensureInvestigateContainer(box, before, collapsed = false) {
  let inv = box.querySelector('.ai-investigate');
  if (!inv) {
    inv = document.createElement('details');
    inv.className = 'ai-investigate';
    inv.open = !collapsed;
    inv.innerHTML = '<summary></summary><div class="ai-steps"></div>';
    inv.querySelector('summary').textContent = t('ai.investigation');
    if (before) box.insertBefore(inv, before);
    else box.appendChild(inv);
  }
  return { inv, summary: inv.querySelector('summary'), steps: inv.querySelector('.ai-steps') };
}

function renderEvidence(box, evidence) {
  if (!evidence?.length) return;
  let list = box.querySelector('.ai-source-list');
  if (!list) {
    list = document.createElement('div');
    list.className = 'ai-source-list';
    box.querySelector('.ai-msg-text').after(list);
  }
  // Receipts are appended in tool order. Keep an opened source excerpt and its focus.
  for (const item of evidence.slice(list.children.length)) {
    const block = document.createElement('details');
    const label = document.createElement('summary');
    label.textContent = `${t('ai.sourceEvidence')} · ${item.file}:${item.startLine}–${item.endLine}${item.traceVersion ? ' [' + item.traceVersion + ']' : ''}`;
    label.title = t('ai.sourceRead');
    const pre = document.createElement('pre');
    item.source.split('\n').forEach((line, i) => {
      const row = document.createElement('span');
      row.dataset.line = item.startLine + i;
      row.tabIndex = -1;
      row.textContent = `${item.startLine + i}  ${line}`;
      pre.append(row);
    });
    block.append(label, pre);
    list.append(block);
  }
}

function updateInvestigateSummary(inv, tools = [], running = false) {
  const summary = inv?.querySelector('summary');
  if (!summary) return;
  const counts = { read: 0, edit: 0, blocked: 0, failed: 0, other: 0 };
  for (const tool of tools) {
    if (tool.blocked && tool.access === 'edit') counts.blocked++;
    else counts[tool.ok === false ? 'failed' : tool.access || 'other']++;
  }
  const parts = Object.entries(counts).filter(([, n]) => n).map(([key, n]) => t('ai.tools.' + key, { n }));
  if (running) parts.push(t('ai.tools.active'));
  const latest = running ? inv.querySelector('.ai-step:not(.ok,.err,.blocked) .ai-step-head')?.textContent : '';
  const complete = tools.length ? t('ai.toolSteps', { n: tools.length }) : '';
  summary.textContent = [complete, ...parts, latest].filter(Boolean).join(' · ') || t('ai.investigation');
  summary.title = tools.at(-1)?.summary || '';
  // 阻断和失败即使收起工具列表也要保留原因。
  let warning = inv.parentElement.querySelector('.ai-step-warning');
  const issues = new Set(tools.filter(tool => tool.ok === false || tool.blocked)
    .map(tool => [tool.target || tool.name, tool.summary].filter(Boolean).join(' · ')));
  if (issues.size) {
    if (!warning) {
      warning = document.createElement('div');
      warning.className = 'ai-step-warning';
      inv.after(warning);
    }
    warning.textContent = [...issues].join('\n');
  } else warning?.remove();
}

function renderSubagentCards(box, subagents, before = null) {
  if (!Array.isArray(subagents) || !subagents.length) return;
  let listEl = box.querySelector('.ai-subagent-list');
  if (!listEl) {
    listEl = document.createElement('div');
    listEl.className = 'ai-subagent-list';
    if (before) box.insertBefore(listEl, before);
    else box.appendChild(listEl);
  }
  listEl.replaceChildren();
  for (const sa of subagents) {
    const card = document.createElement('div');
    card.className = 'ai-subagent-card' + (sa.running ? '' : sa.ok !== false ? ' ok' : ' err');
    const head = document.createElement('div');
    head.className = 'ai-subagent-head';
    head.textContent = t('ai.subtask', { title: sa.title || sa.id });
    const meta = document.createElement('div');
    meta.className = 'ai-subagent-meta';
    meta.textContent = sa.running
      ? (sa.lastTool ? [t('ai.runningTool', { name: sa.lastTool }), sa.lastSummary].filter(Boolean).join(' · ') : t('ai.investigating'))
      : t('ai.subtaskDone', { n: sa.steps || 0 });
    card.append(head, meta);
    if (sa.summary) {
      const body = document.createElement('div');
      body.className = 'ai-subagent-body';
      body.textContent = sa.summary;
      card.appendChild(body);
    }
    listEl.appendChild(card);
  }
}

function chainEdgeKeys(chain, nodeIds) {
  if (chain.edgeKeys?.length) return chain.edgeKeys;
  // 旧版单边导览卡把完整调用点键存在 id 中，其他旧链路只保留了端点。
  if (chain.id?.startsWith('pres_edge:')) return [chain.id.slice('pres_edge:'.length)];
  return nodeIds.slice(1).map((to, i) => {
    const from = nodeIds[i];
    return chain.kind === 'dataflow' && from.startsWith('var::') ? `${to}->${from}` : `${from}->${to}`;
  });
}

/** 卡片按钮跟随画布上实际生效的高亮，从别处取消或换掉时也一致。 */
function syncOverlayButtons(root = messagesEl) {
  const active = state.aiOverlay?.key;
  for (const button of root.querySelectorAll('[data-overlay-key]')) {
    const on = button.dataset.overlayKey === active;
    const flow = button.dataset.overlayKey.startsWith('["play_flow"');
    button.setAttribute('aria-pressed', String(on));
    button.title = t(flow ? (on ? 'ai.animateOff' : 'ai.animateHint') : (on ? 'ai.highlightOff' : 'ai.highlightHint'));
  }
}

function clearChainHover(nodeId) {
  if (nodeId && state.aiHover?.nodeId === nodeId) {
    state.aiHover = null;
    draw();
  }
}

function renderChainCards(box, chains) {
  if (!Array.isArray(chains) || !chains.length) return;
  // 流式回复会分批送来链路，接在已有卡片之后才能保持模型给出的先后。
  let previous = [...box.querySelectorAll(':scope > .ai-chain-card')].at(-1) || box.querySelector('.ai-msg-text');
  for (const chain of chains) {
    const steps = Array.isArray(chain?.steps) ? chain.steps : [];
    if (!steps.length) continue;
    const card = document.createElement('div');
    card.className = 'ai-chain-card';
    // 严格分离点击区：卡片主体不绑点击，头部只放链路级操作，节点芯片只聚焦单节点。
    const head = document.createElement('div');
    head.className = 'ai-chain-head';
    const title = document.createElement('span');
    title.className = 'ai-chain-title';
    setIconText(title, chain.kind === 'dataflow' ? 'flow' : 'edge', chain.title || t('ai.chain'));
    const actions = document.createElement('span');
    actions.className = 'ai-chain-actions';

    const nodeIds = steps.map((s) => s.id).filter(Boolean);
    const edgeKeys = chainEdgeKeys(chain, nodeIds);

    const overlayButton = (action, iconName, label) => {
      // 按内容而不是按卡片识别：重新渲染对话后，同一条链路的按钮仍显示为已按下。
      const key = JSON.stringify([action, nodeIds, edgeKeys]);
      const button = document.createElement('button');
      button.type = 'button';
      setIconText(button, iconName, t(label));
      button.dataset.overlayKey = key;
      button.addEventListener('click', (e) => {
        e.stopPropagation();
        revealCanvas();
        toggleAiOverlay({ action, key, nodeIds, edgeKeys, label: chain.title });
      });
      return button;
    };
    const hlBtn = overlayButton('highlight', 'spark', 'ai.highlight');
    const flowBtn = overlayButton('play_flow', 'play', 'ai.animate');

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    setIconText(addBtn, 'add', t('ai.addChain'));
    addBtn.title = t('ai.addChainHint');
    addBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetIds = nodeIds;
      void sendPrompt(t('ai.addChainPrompt', { ids: targetIds.join(', ') }), undefined, { accessMode: 'edit', displayText: t('ai.follow.addChain') });
    });

    actions.append(hlBtn, flowBtn, addBtn);
    head.append(title, actions);

    const body = document.createElement('div');
    body.className = 'ai-chain-steps';
    steps.forEach((step, idx) => {
      if (idx > 0) {
        const arr = document.createElement('span');
        arr.className = 'ai-chain-arrow';
        arr.append(icon(step.edgeKind === 'var' ? 'pair' : 'edge'));
        body.appendChild(arr);
      }
      const nodeBtn = document.createElement('button');
      nodeBtn.type = 'button';
      nodeBtn.className = 'ai-chain-node';
      const isVar = String(step.id || '').startsWith('var::');
      setIconText(nodeBtn, isVar ? 'var' : 'fn', step.name || step.id);
      nodeBtn.title = `${step.id}${step.file ? ` (${step.file}${step.line ? `:${step.line}` : ''})` : ''}`;
      nodeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        locateSymbolFromChat(step.id || step.name);
      });
      nodeBtn.addEventListener('mouseenter', () => {
        if (!step.id) return;
        state.aiHover = { nodeId: step.id };
        draw();
      });
      nodeBtn.addEventListener('mouseleave', () => clearChainHover(step.id));
      body.appendChild(nodeBtn);
    });
    card.append(head, body);
    if (previous) previous.after(card);
    else box.appendChild(card);
    previous = card;
  }
  syncOverlayButtons(box);
}

function renderPresCard(box, pres) {
  if (!pres?.steps?.length) return;
  const card = document.createElement('div');
  card.className = 'ai-pres-card';
  const head = document.createElement('div');
  head.className = 'ai-pres-head';
  const title = document.createElement('span');
  title.textContent = t('ai.walkthroughTitle', { title: pres.title || t('ai.walkthroughDefault'), n: pres.steps.length });
  const startBtn = document.createElement('button');
  startBtn.type = 'button';
  startBtn.textContent = t('ai.startWalkthrough');
  startBtn.addEventListener('click', () => { revealCanvas(); activatePresentation(pres, 0); });
  head.append(title, startBtn);
  const ol = document.createElement('ol');
  ol.className = 'ai-pres-steps';
  for (const s of pres.steps.slice(0, 8)) {
    const li = document.createElement('li');
    li.textContent = [s.title, s.summary].filter(Boolean).join(' · ');
    ol.appendChild(li);
  }
  card.append(head, ol);
  box.appendChild(card);
}

function renderHealthCard(box, report) {
  if (!report) return;
  const card = document.createElement('div');
  card.className = 'ai-health-card';
  const head = document.createElement('div');
  head.className = 'ai-health-head';
  head.textContent = t('ai.health', { score: report.score ?? 100, summary: report.summary || '' });
  card.appendChild(head);
  if (Array.isArray(report.issues) && report.issues.length) {
    const list = document.createElement('div');
    list.className = 'ai-health-issues';
    for (const issue of report.issues) {
      const row = document.createElement('div');
      row.className = `ai-health-issue sev-${issue.severity || 'medium'}`;
      const rowHead = document.createElement('div');
      rowHead.style.display = 'flex';
      rowHead.style.justifyContent = 'space-between';
      rowHead.style.gap = '6px';
      const title = document.createElement('strong');
      title.textContent = issue.title || issue.id;
      rowHead.appendChild(title);
      if (issue.fixPrompt) {
        const fixBtn = document.createElement('button');
        fixBtn.type = 'button';
        fixBtn.textContent = t('ai.fix');
        fixBtn.style.height = '21px';
        fixBtn.style.fontSize = '11px';
        fixBtn.addEventListener('click', () => void sendPrompt(issue.fixPrompt));
        rowHead.appendChild(fixBtn);
      }
      row.appendChild(rowHead);
      if (issue.detail) {
        const det = document.createElement('div');
        det.style.color = '#5F5E5A';
        det.style.marginTop = '2px';
        det.textContent = issue.detail;
        row.appendChild(det);
      }
      list.appendChild(row);
    }
    card.appendChild(list);
  }
  box.appendChild(card);
}

// Keep the submitted attachments and selection available for an exact retry in this tab.
const interruptedInputs = new WeakMap();
const sentInputs = new WeakMap();
let restoredTurn = null;

function restoreInputs(original, source, recovery, thread, canRetry) {
  const items = source?.uiContext?.items || [];
  const keys = new Set(items.map(selectionKey));
  if ((inputEl.value.trim() && inputEl.value.trim() !== original.text) || pendingFiles.length || pendingImages.length ||
      pinnedSelections.some(item => !keys.has(selectionKey(item)))) {
    setChatStatus(() => t('ai.recovery.draftBusy'), true);
    return;
  }
  const files = source?.files || (original.attachedFiles || []).map(file => ({
    id: crypto.randomUUID?.() || file.name, name: file.name, lines: file.content.split('\n'),
    startLine: file.startLine, endLine: file.endLine, saved: file,
  }));
  pendingFiles.push(...files);
  pendingImages.push(...(source?.stagedImages || []));
  for (const item of items) pinSelectionSnapshot(item, { quiet: true });
  selectedRelationIntent = source?.uiContext?.relationIntent || 'auto';
  inputEl.value = original.text;
  composerAccess = 'read';
  restoredTurn = { threadId: thread.id, projectId: chatProjectId, draft: original.text, accessMode: canRetry ? recovery.mode : 'read',
    ...(canRetry ? { retryOf: recovery.turnId } : {}) };
  renderSelectionBar();
  renderAttachments();
  updateChatControls();
  if (!source && recovery.hasContext) setChatStatus(() => t('ai.recovery.partial'));
  else if (!canRetry) setChatStatus(() => t('ai.recovery.readDraft'));
  inputEl.focus();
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

function renderRecovery(box, entry, thread, original = thread.messages[thread.messages.indexOf(entry) - 1]) {
  const recovery = entry.recovery;
  if (!recovery || original?.role !== 'user') return;
  const source = interruptedInputs.get(entry);
  const retry = recovery.state === 'safe' && (!recovery.hasContext || source);
  const row = document.createElement('div');
  row.className = 'ai-recovery';
  const status = document.createElement('span');
  status.textContent = t('ai.recovery.' + recovery.state);
  const action = document.createElement('button');
  action.type = 'button';
  action.dataset.recovery = retry ? 'retry' : 'inspect';
  const retryLabel = recovery.mode === 'edit' ? 'ai.recovery.retryEdit' : 'ai.recovery.retry';
  action.textContent = t(retry ? retryLabel : 'ai.recovery.inspect');
  const project = chatProjectId;
  const current = () => !activeAbort && !compacting && project === chatProjectId && activeThread() === thread;
  action.onclick = async () => {
    if (!current()) return;
    action.disabled = true;
    if (retry) {
      const status = await readTurnStatus(recovery.turnId, thread.id);
      if (!current()) { action.disabled = false; return; }
      if (!status.canRetry) {
        recovery.state = status.changeset ? 'changed' : 'unknown';
        row.remove();
        renderRecovery(box, entry, thread, original);
        return;
      }
      await sendPrompt(original.text, source?.uiContext ?? null, {
        accessMode: recovery.mode, retryOf: recovery.turnId, original: source || {},
      });
    } else {
      await sendPrompt(t('ai.recovery.prompt'), null, { accessMode: 'read', original: {} });
    }
    action.disabled = false;
  };
  const restore = document.createElement('button');
  restore.type = 'button';
  restore.dataset.recovery = 'restore';
  restore.textContent = t('ai.recovery.restore');
  restore.onclick = async () => {
    if (!current()) return;
    const status = await readTurnStatus(recovery.turnId, thread.id);
    if (current()) restoreInputs(original, source, recovery, thread, status.canRetry);
  };
  row.append(status, action, restore);
  box.append(row);
}

function renderChangesetUndo(box, changeset) {
  if (!changeset?.id || box.querySelector('.ai-undo-btn')) return;
  const bar = document.createElement('div');
  bar.className = 'ai-msg-toolbar';
  const btnUndo = document.createElement('button');
  btnUndo.type = 'button';
  btnUndo.className = 'ai-undo-btn';
  setIconText(btnUndo, 'undo', `${t('ai.undo')} (${(changeset.ops || []).join(', ') || t('ai.canvasEdit')})`);
  btnUndo.addEventListener('click', async () => {
    btnUndo.disabled = true;
    btnUndo.textContent = t('ai.undoing');
    const projectId = state.view?.projectId;
    let res;
    try {
      res = await api.aiUndoChangeset(changeset.id, getLang());
      if (!res?.ok) throw new Error(res?.error || t('ai.undoFailed'));
    } catch (err) {
      btnUndo.disabled = false;
      btnUndo.textContent = t('ai.undo');
      setChatStatus(() => t('ai.undoError', { error: err.message || err }), true);
      return;
    }
    try {
      await refreshAfterAiUndo(res, projectId);
      btnUndo.textContent = t('ai.undone');
      setChatStatus(() => t(state.at ? 'ai.undoWhileReviewing' : 'ai.restored'));
    } catch (err) {
      btnUndo.textContent = t('ai.undoneRefreshPending');
      setChatStatus(() => t('ai.undoRefreshError', { error: err.message || err }), true);
    }
  });
  bar.appendChild(btnUndo);
  box.appendChild(bar);
}

const SHOWN_MESSAGES = 30, EARLIER_STEP = 40;

function buildMessage(m, th) {
  if (m.role === 'user') {
    const div = document.createElement('div');
    div.className = 'ai-msg user';
    buildUserBubbleContent(div, m.text || '', m.attachedImages || [], m.attachedFiles || [], m.sentContext || []);
    return div;
  }
  const box = document.createElement('div');
  box.className = m.error ? 'ai-msg assistant error' : 'ai-msg assistant';
  if (m.partial) box.classList.add('partial');
  if (Array.isArray(m.tools) && m.tools.length) {
    const { inv, steps } = ensureInvestigateContainer(box, null, true);
    for (const tl of m.tools) {
      finishStep(addStep(steps, tl.name), tl);
    }
    updateInvestigateSummary(inv, m.tools, false);
  }
  if (Array.isArray(m.subagents) && m.subagents.length) {
    const { inv } = ensureInvestigateContainer(box, null, true);
    renderSubagentCards(inv, m.subagents);
  }
  const txt = document.createElement('div');
  txt.className = 'ai-msg-text';
  txt.innerHTML = formatAssistantText(m.text, m.evidence);
  if (m.textOmitted) {
    const note = document.createElement('p');
    note.className = 'ai-omitted';
    note.textContent = t('ai.textOmitted', { n: m.textOmitted.toLocaleString(getLang()) });
    txt.append(note);
  }
  box.prepend(txt);
  renderEvidence(box, m.evidence);
  showThinking(box, txt, m.thinking, m.thinkingSeconds);
  if (Array.isArray(m.chains) && m.chains.length) renderChainCards(box, m.chains);
  if (m.presentation) renderPresCard(box, m.presentation);
  if (m.healthReport) renderHealthCard(box, m.healthReport);
  if (m.changeset) renderChangesetUndo(box, m.changeset);
  if (m.recovery) renderRecovery(box, m, th);
  if (Array.isArray(m.questionOptions)) renderQuestion(txt, m, th);
  else renderFollowups(box, m, th);
  if (!m.questionOptions) organizeResults(box);
  return box;
}

/** 长对话的开头：还能展开的给按钮，已超出保存上限的如实说明。 */
function buildEarlier(th) {
  const hidden = Math.min(shownFrom.index, th.messages.length);
  if (hidden) {
    const row = document.createElement('div');
    row.className = 'ai-earlier';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t('ai.earlier', { n: hidden });
    button.addEventListener('click', showEarlierMessages);
    row.append(button);
    return row;
  }
  if (!th.omittedMessages) return null;
  const note = document.createElement('p');
  note.className = 'ai-omitted';
  note.textContent = t('ai.omittedMessages', { n: th.omittedMessages });
  return note;
}

/** 在上方补一段更早的消息，正在看的内容保持原位。 */
function showEarlierMessages() {
  const th = activeThread(), from = Math.max(0, shownFrom.index - EARLIER_STEP);
  if (!shownFrom.index || shownFrom.threadId !== th.id) return;
  const messages = th.messages.slice(from, shownFrom.index).map(message => buildMessage(message, th));
  shownFrom.index = from;
  const fromBottom = messagesEl.scrollHeight - messagesEl.scrollTop;
  messagesEl.querySelector(':scope > .ai-earlier')?.remove();
  messagesEl.prepend(...[buildEarlier(th), ...messages].filter(Boolean));
  messagesEl.scrollTop = messagesEl.scrollHeight - fromBottom;
}

function renderThreadMessages({ preserveStatus = false } = {}) {
  if (!messagesEl) return;
  clearChainHover(state.aiHover?.nodeId); // 替换消息 DOM 不会触发旧芯片的 mouseleave。
  const th = activeThread();
  renderTelemetry(th);
  updateChatControls();
  if (!preserveStatus) setChatStatus();
  if (!th.messages.length) {
    showEmptyChat();
    return;
  }
  const latest = Math.max(0, th.messages.length - SHOWN_MESSAGES);
  shownFrom = { threadId: th.id, index: shownFrom.threadId === th.id ? Math.min(shownFrom.index, latest) : latest };
  const scrollTop = messagesEl.scrollTop;
  messagesEl.replaceChildren(...[buildEarlier(th), ...th.messages.slice(shownFrom.index).map(message => buildMessage(message, th))].filter(Boolean));
  markChatStarted(true);
  if (!stickToBottom) messagesEl.scrollTop = scrollTop;
  followChatScroll();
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
    // 新请求正在流式输出时保留其 DOM，避免恢复旧记录打断它的回调。
    if (thread.id === activeChatId && !activeAbort) renderThreadMessages({ preserveStatus: true });
  }
}

async function loadProjectChats({ force = false } = {}) {
  const currentId = state.view?.projectId ?? null;
  if ((!force || activeAbort) && chatProjectId !== null && currentId === chatProjectId && chatThreads.length) {
    renderChatBar();
    return;
  }
  const gen = ++chatGeneration;
  const mutation = chatMutation;
  pendingSteer = null;
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
  try {
    const res = await api.aiChats();
    if (gen !== chatGeneration || mutation !== chatMutation || !res?.ok) return;
    const projectId = res.projectId ?? currentId;
    if (projectId !== chatProjectId) composerAccess = 'read';
    const previousThreads = projectId === chatProjectId ? chatThreads : [];
    hideChatSearch();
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

function setTab(name) {
  showApiOnOpen = false;
  for (const tab of tabs) tab.classList.toggle('on', tab.dataset.aiTab === name);
  for (const [key, pane] of Object.entries(panes)) if (pane) pane.hidden = key !== name;
  if (name === 'chat') followChatScroll();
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

function syncQuickControls() {
  const configured = Boolean(llmConfig.baseUrl && llmConfig.model);
  if (quickModelEl) {
    const current = String(llmConfig.model || '').trim();
    const list = [];
    if (current) list.push(current);
    for (const id of fetchedModels) {
      if (!list.includes(id)) list.push(id);
    }
    const options = [];
    if (!current) {
      const emptyOpt = new Option(llmConfig.baseUrl ? t('ai.chooseModel') : t('ai.noModel'), '');
      options.push(emptyOpt);
    }
    for (const id of list) {
      options.push(new Option(id, id));
    }
    options.push(new Option(t('ai.configureModels'), QUICK_CONFIG_ACTION));
    quickModelEl.replaceChildren(...options);
    quickModelEl.value = current || '';
    quickModelEl.classList.toggle('unconfigured', !configured);
    quickModelEl.title = configured
      ? t('ai.modelCurrent', { name: current, mode: llmConfig.toolMode === 'prompt' ? t('ai.modelLegacy') : '' })
      : t('ai.modelMissingHint');
  }
  if (quickReasoningEl) {
    const effort = Object.hasOwn(EFFORT_KEYS, llmConfig.reasoningEffort) ? llmConfig.reasoningEffort : 'default';
    quickReasoningEl.value = effort;
    quickReasoningEl.title = t('ai.effortHint', { effort: t(EFFORT_KEYS[effort]) });
  }
}

async function saveQuickConfig(patch, okMessage) {
  if (quickSaving) return;
  quickSaving = true;
  if (quickModelEl) quickModelEl.disabled = true;
  if (quickReasoningEl) quickReasoningEl.disabled = true;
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
    if (quickModelEl) quickModelEl.disabled = false;
    if (quickReasoningEl) quickReasoningEl.disabled = false;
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
  renderContextBadge();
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

function buildUserBubbleContent(div, text, attachedImages = [], attachedFiles = [], sentContext = []) {
  div.replaceChildren();
  if (attachedImages.length || attachedFiles.length || sentContext.length) {
    const atts = document.createElement('div');
    atts.className = 'ai-msg-atts';
    for (const img of attachedImages) {
      const el = document.createElement('img');
      el.className = 'ai-msg-att-img';
      el.src = img.dataUrl;
      el.alt = img.label || t('ai.sentImage');
      el.title = t('ai.enlarge', { name: img.label || t('ai.image') });
      el.addEventListener('click', () => openImageLightbox(img.dataUrl, img.label));
      atts.appendChild(el);
    }
    const addBadge = (iconName, label, title) => {
      const badge = document.createElement('span');
      badge.className = 'ai-msg-att-file';
      badge.append(icon(iconName), label);
      badge.title = title;
      atts.appendChild(badge);
    };
    for (const f of attachedFiles) addBadge('text', f.endLine ? `${f.name} (L${f.startLine}-${f.endLine})` : f.name, f.name);
    for (const chip of sentContext) addBadge(chip.icon, [chip.name, chip.tag].filter(Boolean).join(' · '), [t('ai.sent.context'), chip.id].filter(Boolean).join('\n'));
    div.appendChild(atts);
  }
  const body = document.createElement('div');
  body.textContent = text || '';
  div.appendChild(body);
}

function appendUserMessage(text, attachedImages = [], attachedFiles = [], sentContext = []) {
  if (messagesEl.querySelector('.empty')) messagesEl.innerHTML = '';
  markChatStarted(true);
  const div = document.createElement('div');
  div.className = 'ai-msg user';
  buildUserBubbleContent(div, text, attachedImages, attachedFiles, sentContext);
  messagesEl.appendChild(div);
}

function createAssistantBox() {
  if (messagesEl.querySelector('.empty')) messagesEl.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'ai-msg assistant';
  box.innerHTML = '<div class="ai-msg-text"></div><details class="ai-investigate" hidden><summary></summary><div class="ai-steps"></div></details>';
  box.querySelector('summary').textContent = t('ai.investigation');
  box.querySelector('.ai-msg-text').textContent = t('ai.connecting');
  messagesEl.appendChild(box);
  followChatScroll();
  return {
    box,
    investigate: box.querySelector('.ai-investigate'),
    steps: box.querySelector('.ai-steps'),
    text: box.querySelector('.ai-msg-text'),
  };
}

function addStep(stepsEl, label) {
  const row = document.createElement('div');
  row.className = 'ai-step';
  const head = document.createElement('div');
  head.className = 'ai-step-head';
  head.textContent = head.title = label;
  row.appendChild(head);
  stepsEl.appendChild(row);
  return row;
}

function finishStep(row, tool) {
  const cls = tool.ok !== false ? 'ok' : (tool.blocked ? 'blocked' : 'err');
  row.classList.add(cls);
  const head = row.querySelector('.ai-step-head');
  const label = tool.blocked ? t('ai.toolBlocked', { name: tool.name }) : tool.name;
  const timing = Number.isFinite(tool.durationMs) ? t('ai.toolDuration', { n: tool.durationMs }) : '';
  head.textContent = head.title = [label, tool.target, timing].filter(Boolean).join(' · ');
  if (tool.target && isClickableSymbolToken(tool.target)) {
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'ai-sym-link';
    link.dataset.aiSym = tool.target;
    link.textContent = tool.target;
    head.replaceChildren(label + ' · ', link, timing ? ' · ' + timing : '');
  }
  if (tool.digest && typeof tool.digest === 'string' && tool.digest !== tool.summary) {
    const detail = document.createElement('code');
    detail.className = 'ai-tool-digest';
    detail.textContent = tool.digest;
    row.append(detail);
  }
  if (tool.summary) {
    const result = document.createElement('div');
    result.className = 'ai-step-result';
    result.textContent = tool.summary;
    result.title = tool.summary;
    row.appendChild(result);
  }
}

async function ensureChatProject() {
  const currentId = state.view?.projectId ?? chatProjectId;
  if (chatProjectId === null || currentId !== chatProjectId) {
    await loadProjectChats({ force: true });
  }
  return chatProjectId !== null && chatProjectId === (state.view?.projectId ?? chatProjectId);
}

async function compactChat() {
  if (!(await ensureChatProject()) || activeAbort || compacting) return;
  const thread = activeThread();
  const projectId = chatProjectId;
  const messages = thread.messages;
  if (!messages.length) return;
  const compactMessages = messages.map(message => ({ ...message }));
  boundSavedCodeAttachments([{ messages: compactMessages }]);
  const isCurrent = () => chatProjectId === projectId && chatThreads.includes(thread) && thread.messages === messages;
  const before = historyUsage(thread).tokens;
  const controller = new AbortController();
  compacting = controller;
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
    if (compacting === controller) {
      compacting = null;
      if (chatThreads.length) updateChatControls();
    }
  }
}

async function saveViewBookmark(name) {
  if (!name) {
    setChatStatus(() => t('ai.nameBookmark'), true);
    inputEl.focus();
    return;
  }
  if (state.at) {
    setChatStatus(() => t('timeline.blocked'), true);
    return;
  }
  const projectId = state.view?.projectId;
  if (projectId == null || !hasContent()) {
    setChatStatus(() => t('bookmark.noRoot'), true);
    return;
  }
  const threadId = activeChatId;
  const isCurrent = () => activeChatId === threadId && state.view?.projectId === projectId && !activeAbort && !compacting;
  const draft = inputEl.value;
  inputEl.value = '';
  setChatStatus(() => t('ai.savingBookmark'));
  try {
    await saveCanvasAs(name);
    // 书签就是在这个对话里存的，不必再问要不要为它另开对话。
    hideBookmarkBanner();
    if (isCurrent()) setChatStatus(() => t('ai.bookmarkSaved', { name }));
  } catch (err) {
    if (isCurrent()) {
      if (!inputEl.value) inputEl.value = draft;
      setChatStatus(() => t('ai.bookmarkFailed', { error: err.message || err }), true);
    }
  }
}

async function sendPrompt(rawText, uiContext = currentUiContext(), options = {}) {
  let readOnly = options.readOnly === true;
  if (uiContext && ('uiContext' in uiContext || 'readOnly' in uiContext)) {
    readOnly ||= uiContext.readOnly === true;
    uiContext = uiContext.uiContext ?? currentUiContext();
  }
  if (confirmingEdit) return;
  const accepted = rawText == null && acceptedSuggestion?.thread === activeChatId &&
    acceptedSuggestion.value === inputEl.value ? acceptedSuggestion.option : null;
  if (accepted) {
    readOnly ||= accepted.readOnly === true;
    options = { ...options, displayText: accepted.dynamic ? null : accepted.label, ...(accepted.edit ? { accessMode: 'edit' } : {}) };
  }
  const rawInput = String(accepted?.prompt ?? rawText ?? inputEl.value).trim();
  if (rawText == null && rawInput === readOnlyDraft) readOnly = true;
  if (!rawInput) return;
  const submittedProjectId = state.view?.projectId ?? chatProjectId;
  if (chatProjectId != null && chatProjectId !== submittedProjectId) return;
  const submittedThreadId = activeChatId;
  const restored = !options.original && !options.queued && restoredTurn?.projectId === chatProjectId &&
    restoredTurn?.threadId === submittedThreadId ? restoredTurn : null;
  const restoring = rawText == null ? restored : null;
  let accessMode = readOnly || restored?.accessMode === 'read' ? 'read' : options.accessMode ?? composerAccess;
  // 所有临时写入都在发送前确认，排队任务沿用这一次的明确授权。
  if (accessMode === 'edit' && composerAccess === 'read' && !options.consent) {
    const canvas = state.canvas, draft = inputEl.value;
    confirmingEdit = true;
    try {
      const ok = await confirmDialog({
        title: t('ai.editOnce'), okText: t('ai.editOnce'),
        message: t('ai.editOnceBody', { action: options.displayText || rawInput.slice(0, 100) }),
      });
      if (!ok || activeChatId !== submittedThreadId || state.canvas !== canvas ||
          (state.view?.projectId ?? chatProjectId) !== submittedProjectId || inputEl.value !== draft ||
          restoredTurn?.accessMode === 'read') return;
      options = { ...options, consent: true };
    } finally { confirmingEdit = false; }
  }
  if (restoring?.retryOf && restoring.accessMode === accessMode && rawInput === restoring.draft) {
    options = { ...options, retryOf: restoring.retryOf };
  }
  closeSlashMenu();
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
    if (activeAbort || compacting) {
      setChatStatus(() => t('ai.waitCompact'));
      return;
    }
    inputEl.value = '';
    await compactChat();
    return;
  }
  if (compacting) return;
  if (rawInput === BOOKMARK_COMMAND || rawInput.startsWith(BOOKMARK_COMMAND + ' ')) {
    if (activeAbort) {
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
  if (activeAbort) {
    pendingSteer = {
      text: rawInput,
      options: { ...options, accessMode, queued: true, consent: accessMode === 'edit' },
      uiContext,
      readOnly,
      threadId: activeChatId,
      projectId: chatProjectId,
      gen: chatGeneration,
    };
    inputEl.value = '';
    setChatStatus(() => t('ai.steering'));
    activeAbort.abort();
    return;
  }
  if (!llmConfig.baseUrl || !llmConfig.model) {
    setTab('api');
    setApiStatus(() => t('ai.api.required'), true);
    return;
  }
  if (!(await ensureChatProject()) || activeAbort || compacting ||
      (submittedProjectId !== null && submittedProjectId !== chatProjectId) ||
      (submittedThreadId && submittedThreadId !== activeChatId)) return;
  // 当前会话保留用户选择的权限；本轮（含排队指令）使用提交时确定的 accessMode。
  const thread = activeThread();
  const threadId = thread.id;
  const myProjectId = chatProjectId;
  const myGen = chatGeneration;
  const turnMessages = thread.messages;
  const turnId = crypto.randomUUID?.() ?? `turn_${Date.now()}_${Math.random().toString(36).slice(2)}`;

  if (!thread.customTitle && thread.title === NEW_THREAD_TITLE) {
    thread.title = deriveThreadTitle(rawInput) || NEW_THREAD_TITLE;
  }
  const historySnapshot = options.original?.history ?? chatHistory(turnMessages);

  const lastMessageEl = messagesEl.lastElementChild;
  lastMessageEl?.querySelector('.ai-followups')?.remove();
  const questionCard = lastMessageEl?.querySelector('.ai-question');
  if (questionCard) {
    for (const button of questionCard.querySelectorAll('.ai-q-opt')) button.disabled = true;
    questionCard.querySelector('.ai-q-hint')?.remove();
  }
  const stagedImages = options.original ? options.original.stagedImages || [] : pendingImages.splice(0, MAX_PENDING_IMAGES);
  const files = options.original ? options.original.files || [] : pendingFiles.splice(0, MAX_PENDING_FILES);
  const images = options.original ? options.original.images || [] : stagedImages.map(({ dataUrl, label }) => ({ dataUrl, label }));
  const attachments = options.original ? options.original.attachments || [] : sanitizeCodeAttachments(files.map(pendingFileContent));
  renderAttachments();
  if (restoring || (options.retryOf && restoredTurn?.retryOf === options.retryOf)) restoredTurn = null;
  const selectionSummary = summarizeUiContext(uiContext);
  const sentItems = uiContext?.items || [];
  const sentContext = chipLabels(sentItems, Object.fromEntries(twinLabels))
    .map(({ icon: iconName, name, tag }, i) => ({ icon: iconName, name, ...(tag && { tag }), id: sentItems[i].edgeKey || sentItems[i].path || describeChip(sentItems[i]).ids?.join(' ↔ ') || '' }));
  const userEntry = {
    role: 'user', text: options.displayText || rawInput,
    pendingTurn: { turnId, mode: accessMode, hasContext: Boolean(images.length || attachments.length || uiContext) },
    ...(selectionSummary ? { selectionSummary } : {}),
    ...(sentContext.length ? { sentContext } : {}),
    ...(images.length ? { attachedImages: images } : {}),
    ...(attachments.length ? { attachedFiles: attachments } : {}),
  };
  thread.messages.push(userEntry);
  sentInputs.set(userEntry, { images, attachments, uiContext, history: historySnapshot, files, stagedImages });
  thread.updatedAt = Date.now();
  renderChatBar();
  persistChats(myProjectId);

  readOnlyDraft = null;
  if (!options.original || inputEl.value.trim() === rawInput) inputEl.value = '';
  stickToBottom = true;
  acceptedSuggestion = null;
  appendUserMessage(userEntry.text, images, attachments, sentContext);
  const ui = createAssistantBox();
  const controller = new AbortController();
  activeAbort = controller;
  updateChatControls();
  setChatStatus();
  renderTelemetry(thread);

  const pendingSteps = [];
  let terminalReceived = false;
  let thinking = '';
  let thinkingDelta = '';
  let thinkingSince = null;
  let thinkingSeconds = 0;
  let stepText = ''; // 当前步骤的正文，之前步骤的长说明在 narration 中
  let narration = [];
  const streamedText = () => (narration.length ? [...narration, stepText].filter(Boolean).join('\n\n') : stepText);
  let textView = null; // 逐段更新的正文视图；null 表示下次从头渲染
  let shownText = '';
  let metrics;
  const collectedTools = [];
  let evidence = [];
  const collectedSubagents = [];
  const collectedChains = [];
  let collectedPresentation = null;
  let collectedHealthReport = null;
  let collectedChangeset = null;
  let dirtyText = false;
  let dirtyThinking = false;
  let dirtyMetrics = false;
  let dirtyScroll = false;
  let paintTimer = 0, paintFrame = 0;
  const isCurrent = () => myGen === chatGeneration && chatProjectId === myProjectId &&
    thread.messages === turnMessages && chatThreads.includes(thread);
  const isVisible = () => isCurrent() && activeChatId === threadId;
  const joinThinking = (part) => [thinking, part].filter(Boolean).join('\n\n');
  const showText = (text) => {
    if (!textView || !text.startsWith(shownText)) {
      textView = createMarkdownView(ui.text, inlineFormatter(evidence));
      shownText = '';
    }
    if (text.length > shownText.length) textView.append(text.slice(shownText.length));
    shownText = text;
  };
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
    if (dirtyThinking) {
      dirtyThinking = false;
      const seconds = thinkingSince !== null ? thinkingSeconds + (performance.now() - thinkingSince) / 1000 : thinkingSeconds;
      showThinking(ui.box, ui.text, joinThinking(thinkingDelta), seconds, thinkingSince !== null);
    }
    if (dirtyText) {
      dirtyText = false;
      showText(streamedText());
    }
    if (dirtyMetrics) {
      dirtyMetrics = false;
      if (isVisible()) renderTelemetry(thread, metrics);
    }
    if (dirtyScroll) {
      dirtyScroll = false;
      if (isVisible()) followChatScroll();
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
  const flushThisStream = () => flushStreamPaint(true);
  activeStreamFlush = flushThisStream;
  const stopThinking = () => {
    dirtyThinking = false;
    if (thinkingSince !== null) {
      thinkingSeconds += (performance.now() - thinkingSince) / 1000;
      thinkingSince = null;
    }
    showThinking(ui.box, ui.text, joinThinking(thinkingDelta), thinkingSeconds);
  };
  const commitAssistantMsg = ({ tools = collectedTools, ...entry }) => {
    if (!isCurrent()) return;
    if ((entry.completed || entry.questionOptions) && !thread.customTitle && GENERIC_THREAD_TITLES.has(thread.title)) {
      thread.title = deriveThreadTitle('', tools) || thread.title;
    }
    delete userEntry.pendingTurn;
    turnMessages.push({
      role: 'assistant',
      thinking: joinThinking(thinkingDelta),
      thinkingSeconds,
      tools,
      metrics,
      ...(accessMode === 'read' ? { readTurn: true } : {}),
      ...(evidence.length ? { evidence } : {}),
      ...entry,
    });
    if (metrics) thread.metrics = metrics;
    thread.updatedAt = Date.now();
    // 最近活跃对话排到最前
    chatThreads.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    renderChatBar();
    persistChats(myProjectId);
    if (isVisible()) renderTelemetry(thread, metrics);
    return turnMessages.at(-1);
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
  const finishInterrupted = (message, stopped = false) => {
    if (!isCurrent()) return;
    stopThinking();
    for (const { row, name, target } of pendingSteps) {
      const step = { name, target, ok: false, summary: t('ai.interrupted') };
      collectedTools.push(step);
      finishStep(row, step);
    }
    updateInvestigateSummary(ui.investigate, collectedTools);
    const received = streamedText();
    const partial = Boolean(collectedTools.length || received);
    const recovering = readTurnStatus(turnId, threadId);
    const interruptedText = [received, message].filter(Boolean).join('\n\n');
    cancelPaint();
    dirtyText = false;
    if (!received) textView = null;
    showText(interruptedText);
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
        ...(!stopped && received ? { partial: true } : {}),
        ...(changeset ? { changeset } : {}),
        recovery: {
          turnId, mode: accessMode,
          state: changeset ? 'changed' : status.canRetry ? 'safe' : 'unknown',
          hasContext: Boolean(images.length || attachments.length || uiContext),
        },
      });
      interruptedInputs.set(entry, { images, attachments, uiContext, history: historySnapshot, files, stagedImages });
      if (!isVisible()) return;
      if (changeset) renderChangesetUndo(ui.box, changeset);
      renderRecovery(ui.box, entry, thread);
      if (!messagesEl.contains(ui.box)) renderThreadMessages();
      if (!steering && partial) setChatStatus(message, !stopped);
      if (!steering && status.canRetry && (composerAccess === 'read' || composerAccess === accessMode) && !inputEl.value && !entry.recovery.hasContext &&
          !pendingImages.length && !pendingFiles.length && !pinnedSelections.length) {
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
      if (!streamedText()) {
        textView = null;
        ui.text.textContent = ev.text;
        dirtyScroll = true;
        scheduleStreamPaint();
      }
    } else if (ev.type === 'thinking_delta') {
      thinkingSince ??= performance.now();
      thinkingDelta += ev.delta || '';
      dirtyThinking = true;
      dirtyScroll = true;
      scheduleStreamPaint();
    } else if (ev.type === 'thinking') {
      thinking = joinThinking(ev.text || thinkingDelta);
      thinkingDelta = '';
      stopThinking();
      dirtyScroll = true;
      scheduleStreamPaint();
    } else if (ev.type === 'text_delta') {
      if (thinkingSince !== null) stopThinking();
      stepText += ev.delta || '';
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
      ui.investigate.hidden = false;
      finishStep(addStep(ui.steps, ev.text), { name: ev.text });
    } else if (ev.type === 'tool_start') {
      if (thinkingSince !== null) stopThinking();
      if (ui.investigate) ui.investigate.hidden = false;
      if (stepText.trim()) {
        // 「我再查一下」这类过渡短句移到步骤里，正文只留下回答。
        const note = document.createElement('div');
        note.className = 'ai-step-note';
        note.textContent = stepText.trim();
        ui.steps.appendChild(note);
        stepText = '';
        dirtyText = true;
        scheduleStreamPaint();
      }
      const target = typeof ev.target === 'string' ? ev.target : '';
      pendingSteps.push({ callId: ev.callId, name: ev.name, target,
        row: addStep(ui.steps, [ev.name, target].filter(Boolean).join(' · ')) });
      updateInvestigateSummary(ui.investigate, collectedTools, true);
    } else if (ev.type === 'tool_end') {
      const tool = { name: ev.name, target: ev.target, durationMs: ev.durationMs, access: ev.access, ok: ev.ok !== false, ...(ev.blocked ? { blocked: true } : {}), summary: ev.summary || '', digest: ev.digest || '' };
      collectedTools.push(tool);
      const index = ev.callId
        ? pendingSteps.findIndex((step) => step.callId === ev.callId)
        : pendingSteps.findIndex((step) => step.name === tool.name);
      const row = index >= 0 ? pendingSteps.splice(index, 1)[0].row : addStep(ui.steps, tool.name);
      finishStep(row, tool);
      updateInvestigateSummary(ui.investigate, collectedTools, pendingSteps.length > 0);
      if (ev.evidence?.length) {
        evidence = sourceEvidence([...evidence, ...ev.evidence]);
        renderEvidence(ui.box, evidence);
        // 正文里的「文件:行号」此时才能链接到源码，已显示的部分重新渲染一次。
        if (streamedText()) {
          textView = null;
          dirtyText = true;
          scheduleStreamPaint();
        }
      }
    } else if (ev.type === 'subagent_start') {
      collectedSubagents.push({ id: ev.id, title: ev.title, running: true, steps: 0, summary: '' });
      renderSubagentCards(ui.investigate, collectedSubagents);
    } else if (ev.type === 'subagent_progress') {
      const sa = collectedSubagents.find((s) => s.id === ev.id);
      if (sa) {
        sa.steps = (sa.steps || 0) + 1;
        sa.lastTool = ev.tool;
        sa.lastSummary = ev.summary;
        renderSubagentCards(ui.investigate, collectedSubagents);
      }
    } else if (ev.type === 'subagent_end') {
      const sa = collectedSubagents.find((s) => s.id === ev.id);
      if (sa) {
        sa.running = false;
        sa.ok = ev.ok !== false;
        sa.summary = ev.summary || '';
        sa.steps = ev.steps ?? sa.steps;
        renderSubagentCards(ui.investigate, collectedSubagents);
      }
    } else if (ev.type === 'chains' && Array.isArray(ev.chains)) {
      for (const ch of ev.chains) {
        if (ch && !collectedChains.some((x) => x.id === ch.id)) collectedChains.push(ch);
      }
      renderChainCards(ui.box, ev.chains);
      dirtyScroll = true;
      scheduleStreamPaint();
    } else if (ev.type === 'presentation' && ev.presentation) {
      collectedPresentation = ev.presentation;
      renderPresCard(ui.box, ev.presentation);
      activatePresentation(ev.presentation, 0);
      dirtyScroll = true;
      scheduleStreamPaint();
    } else if (ev.type === 'health_report' && ev.report) {
      collectedHealthReport = ev.report;
      renderHealthCard(ui.box, ev.report);
      dirtyScroll = true;
      scheduleStreamPaint();
    } else if (ev.type === 'canvas_overlay') {
      setAiOverlay(ev.action === 'clear' ? null : {
        action: ev.action || 'highlight',
        nodeIds: ev.nodeIds || [],
        edgeKeys: ev.edgeKeys || [],
        label: ev.label,
      });
    } else if (ev.type === 'changeset' && ev.changesetId) {
      collectedChangeset = { id: ev.changesetId, ops: ev.ops || [] };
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
      if (ui.investigate) {
        updateInvestigateSummary(ui.investigate, collectedTools.length ? collectedTools : ev.toolLog, false);
        ui.investigate.hidden = !(collectedTools.length || ev.toolLog?.length);
      }
      const entry = {};
      if (Array.isArray(ev.toolLog) && ev.toolLog.length) {
        entry.tools = ev.toolLog.map(({ name, ok, blocked, target, access, summary, digest, durationMs }) => ({ name, target, access, durationMs, ok, ...(blocked ? { blocked: true } : {}), summary, digest }));
      }
      const finalChains = Array.isArray(ev.chains) && ev.chains.length ? ev.chains : collectedChains;
      if (finalChains.length) entry.chains = finalChains;
      const finalPres = ev.presentation || collectedPresentation;
      if (finalPres) entry.presentation = finalPres;
      const finalHealth = ev.healthReport || collectedHealthReport;
      if (finalHealth) entry.healthReport = finalHealth;
      const finalSubagents = Array.isArray(ev.subagents) && ev.subagents.length ? ev.subagents : collectedSubagents;
      if (finalSubagents.length) entry.subagents = finalSubagents.map(({ id, title, ok, summary, steps }) => ({ id, title, ok: ok !== false, summary, steps }));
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
      if (!shownText) textView = null;
      showText(entry.text);
      if (finalChangeset?.id) renderChangesetUndo(ui.box, finalChangeset);
      const saved = commitAssistantMsg(entry);
      if (saved && isVisible()) {
        if (!messagesEl.contains(ui.box)) renderThreadMessages();
        else if (Array.isArray(saved.questionOptions)) renderQuestion(ui.text, saved, thread);
        else { renderFollowups(ui.box, saved, thread); organizeResults(ui.box); }
        followChatScroll();
      }
    } else if (ev.type === 'error') {
      delete userEntry.pendingTurn;
      collectedChangeset = ev.changeset || collectedChangeset;
      terminalReceived = true;
      flushStreamPaint(true);
      finishInterrupted(ev.error || t('ai.failed'));
      if (isVisible()) followChatScroll();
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
    if (isCurrent() && !options.original) consumeUnpinnedStagedSelections(uiContext);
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
    if (activeStreamFlush === flushThisStream) activeStreamFlush = null;
    clearTimeout(streamTimer);
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (recoveryLookup) await recoveryLookup;
    let steer = null;
    if (activeAbort === controller) {
      activeAbort = null;
      liveContext = null;
      if (isSteerQueuedForThisTurn() && isVisible()) steer = pendingSteer;
      pendingSteer = null;
      updateChatControls();
      refreshUsage();
    }
    if (isVisible()) followChatScroll();
    if (steer) void sendPrompt(steer.text, steer.uiContext, { ...steer.options, readOnly: steer.readOnly });
  }
}

const singlePane = window.matchMedia('(max-width: 900px)');

function closeDrawer() {
  drawer.classList.remove('show');
  btn.setAttribute('aria-expanded', 'false');
  btn.focus({ preventScroll: true });
}

function revealCanvas() {
  if (!singlePane.matches || !drawer.classList.contains('show')) return;
  closeDrawer();
  const canvas = document.getElementById('cv');
  canvas.scrollIntoView({ block: 'nearest' });
  canvas.focus({ preventScroll: true });
}

function showDrawer(showSetup = false) {
  if (drawer.classList.contains('show')) return apiConfigLoad;
  drawer.classList.add('show');
  btn.setAttribute('aria-expanded', 'true');
  if (singlePane.matches) closeBtn.focus({ preventScroll: true });
  showApiOnOpen = showSetup;
  // 关闭期间积累的芯片在可见后才量得出宽度。
  renderSelectionBar();
  followChatScroll();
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
      if (showApiOnOpen && (!llmConfig.baseUrl || !llmConfig.model)) setTab('api');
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

document.addEventListener('cg:selection-changed', (event) => setCanvasSelection(event.detail));
document.addEventListener('cg:pair-flow-cleared', ({ detail: ids }) => {
  const selection = ids.length === 1 ? { kind: 'node', id: ids[0] } : { kind: 'pair', ids };
  if (selectionKey(canvasSelection) === selectionKey(selection)) setCanvasSelection(null);
});
document.addEventListener('cg:ask-ai', async (event) => {
  const { prompt, ...selection } = event.detail || {};
  setCanvasSelection(selection, true);
  if (selection?.kind) pinSelectionSnapshot(selection, { quiet: true });
  const uiContext = currentUiContext();
  const projectId = state.view?.projectId;
  const threadId = activeChatId;
  const configLoad = showDrawer();
  setTab('chat');
  inputEl.focus({ preventScroll: true });
  if (typeof prompt !== 'string' || !prompt.trim()) return;
  await configLoad;
  if (!drawer.classList.contains('show') || state.view?.projectId !== projectId || (threadId && activeChatId !== threadId)) return;
  if (activeAbort || compacting || !llmConfig.baseUrl || !llmConfig.model) {
    prefillPrompt(prompt);
  } else {
    await sendPrompt(prompt, { uiContext });
  }
});
relationSelectEl.addEventListener('change', () => { selectedRelationIntent = relationSelectEl.value || 'auto'; });

function hideBookmarkBanner() {
  pendingBookmarkSwitch = null;
  if (bookmarkBannerEl) bookmarkBannerEl.hidden = true;
}

const seenBookmarkEvents = new WeakSet();
function handleBookmarkChanged(e) {
  if (!e || seenBookmarkEvents.has(e)) return;
  seenBookmarkEvents.add(e);
  const bm = e.detail?.bookmark || null;
  if (!bm?.id || !chatThreads.length) {
    hideBookmarkBanner();
    return;
  }
  const th = activeThread();
  if (!th.messages.length) {
    th.bookmarkId = bm.id;
    th.bookmarkName = bm.name || '';
    hideBookmarkBanner();
    persistChats();
    return;
  }
  if (th.bookmarkId === bm.id) {
    hideBookmarkBanner();
    return;
  }
  pendingBookmarkSwitch = bm;
  if (bookmarkBannerEl && bookmarkBannerTextEl) {
    bookmarkBannerTextEl.textContent = t('ai.bookmarkSwitch', { name: bm.name });
    bookmarkBannerEl.hidden = false;
  }
}
document.addEventListener('cg:bookmark-changed', handleBookmarkChanged);
window.addEventListener('cg:bookmark-changed', handleBookmarkChanged);

if (bookmarkNewChatBtn) {
  bookmarkNewChatBtn.addEventListener('click', () => {
    const bm = pendingBookmarkSwitch || state.activeBookmark;
    hideBookmarkBanner();
    startNewThread();
    const th = activeThread();
    if (bm?.id) {
      th.bookmarkId = bm.id;
      th.bookmarkName = bm.name || '';
      persistChats();
    }
  });
}
if (bookmarkBindChatBtn) {
  bookmarkBindChatBtn.addEventListener('click', () => {
    const bm = pendingBookmarkSwitch || state.activeBookmark;
    const th = activeThread();
    if (bm?.id) {
      th.bookmarkId = bm.id;
      th.bookmarkName = bm.name || '';
      persistChats();
    }
    hideBookmarkBanner();
  });
}
if (bookmarkDismissBtn) bookmarkDismissBtn.addEventListener('click', hideBookmarkBanner);

if (presPrevBtn) presPrevBtn.addEventListener('click', () => {
  if (state.presentation) activatePresentation(state.presentation, (state.presentation.activeIndex || 0) - 1);
});
if (presNextBtn) presNextBtn.addEventListener('click', () => {
  if (state.presentation) activatePresentation(state.presentation, (state.presentation.activeIndex || 0) + 1);
});
if (presCloseBtn) presCloseBtn.addEventListener('click', () => activatePresentation(null));
document.addEventListener('cg:ai-overlay-changed', () => { syncPresentationHud(); syncOverlayButtons(); });

const SLASH_COMMANDS = [
  { cmd: '/present', desc: 'ai.command.present', fill: '/present ' },
  { cmd: '/check', desc: 'ai.command.check', run: true, prompt: '/check' },
  { cmd: '/flow', desc: 'ai.command.flow', fill: '/flow ' },
  { cmd: '/impact', desc: 'ai.command.impact', fill: '/impact ' },
  { cmd: '/subagent', desc: 'ai.command.subagent', fill: '/subagent ' },
  { cmd: '/git', desc: 'ai.command.git', run: true, prompt: '/git' },
  { cmd: '/labels', desc: 'ai.command.labels', run: true, prompt: '/labels' },
  { cmd: '/find', desc: 'ai.command.find', draft: 'ai.findDraft' },
  { cmd: '/build', desc: 'ai.command.build', run: true, prompt: '/build' },
  { cmd: '/compact', desc: 'ai.command.compact', run: true, prompt: '/compact' },
  { cmd: '/new', desc: 'ai.command.new', run: true, prompt: '/new' },
];

function closeSlashMenu() {
  slashMenuState = { open: false, mode: '', items: [], activeIndex: 0, triggerStart: 0 };
  if (slashMenuEl) {
    slashMenuEl.hidden = true;
    slashMenuEl.replaceChildren();
  }
}

function renderSlashMenu() {
  if (!slashMenuEl) return;
  if (!slashMenuState.open || !slashMenuState.items.length) {
    closeSlashMenu();
    return;
  }
  slashMenuEl.replaceChildren();
  slashMenuState.items.forEach((item, idx) => {
    const btnItem = document.createElement('button');
    btnItem.type = 'button';
    btnItem.className = idx === slashMenuState.activeIndex ? 'ai-slash-item active' : 'ai-slash-item';
    btnItem.setAttribute('role', 'option');
    btnItem.setAttribute('aria-selected', String(idx === slashMenuState.activeIndex));
    const left = document.createElement('strong');
    left.textContent = item.label || item.cmd;
    const right = document.createElement('small');
    right.textContent = item.desc ? t(item.desc) : item.meta || '';
    btnItem.append(left, right);
    btnItem.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      applySlashMenuItem(item);
    });
    slashMenuEl.appendChild(btnItem);
  });
  slashMenuEl.hidden = false;
}

function applySlashMenuItem(item) {
  if (!item || !inputEl) return;
  if (slashMenuState.mode === 'slash') {
    closeSlashMenu();
    if (item.run) {
      inputEl.value = '';
      void sendPrompt(item.prompt);
      return;
    }
    const val = item.draft ? t(item.draft) : item.fill || `${item.cmd} `;
    inputEl.value = val;
    inputEl.focus();
    inputEl.setSelectionRange(val.length, val.length);
    syncInputSuggestion();
    return;
  }
  // '@' 符号插入 + 自动附着上下文
  const val = inputEl.value;
  const start = slashMenuState.triggerStart;
  const cursor = inputEl.selectionStart ?? val.length;
  const before = val.slice(0, start);
  const after = val.slice(cursor);
  const inserted = `${item.id} `;
  inputEl.value = before + inserted + after;
  const nextPos = before.length + inserted.length;
  inputEl.focus();
  inputEl.setSelectionRange(nextPos, nextPos);
  if (item.node) {
    pinSelectionSnapshot({
      kind: 'node',
      id: item.node.id,
      name: item.node.name,
      nodeKind: item.node.kind === 'var' ? 'var' : 'fn',
      file: item.node.file || '',
      line: item.node.line || 0,
    }, { quiet: true });
  }
  closeSlashMenu();
  syncInputSuggestion();
}

function updateAutocompletePopover() {
  if (!inputEl || !slashMenuEl) return;
  const val = inputEl.value;
  const cursor = inputEl.selectionStart ?? val.length;
  const prefix = val.slice(0, cursor);
  if (prefix.startsWith('/') && !/\s/.test(prefix)) {
    const q = prefix.toLowerCase();
    const matches = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
    if (matches.length) {
      slashMenuState = { open: true, mode: 'slash', items: matches, activeIndex: 0, triggerStart: 0 };
      renderSlashMenu();
      return;
    }
  }
  const atMatch = /(?:^|\s)(@[A-Za-z0-9_.:/-]*)$/.exec(prefix);
  if (atMatch) {
    const q = atMatch[1].slice(1).toLowerCase();
    const triggerStart = prefix.length - atMatch[1].length;
    const nodes = state.view?.nodes || [];
    const items = nodes
      .filter((n) => !q || String(n.name || '').toLowerCase().includes(q) || String(n.id || '').toLowerCase().includes(q))
      .slice(0, 8)
      .map((n) => ({ id: n.id, label: `@${n.name || n.id}`, meta: n.file || n.id, node: n }));
    if (items.length) {
      slashMenuState = { open: true, mode: 'at', items, activeIndex: 0, triggerStart };
      renderSlashMenu();
      return;
    }
  }
  closeSlashMenu();
}
if (pinSelectionBtn) pinSelectionBtn.addEventListener('click', pinCurrentSelection);
if (trunkSelectEl) {
  trunkSelectEl.addEventListener('change', () => selectTrunkBranchAt(Number(trunkSelectEl.value)));
}
if (trunkPrevBtn) {
  trunkPrevBtn.addEventListener('click', () => selectTrunkBranchAt(Number(trunkSelectEl?.value || 0) - 1));
}
if (trunkNextBtn) {
  trunkNextBtn.addEventListener('click', () => selectTrunkBranchAt(Number(trunkSelectEl?.value || 0) + 1));
}
clearSelectionBtn.addEventListener('click', () => {
  const key = selectionKey(canvasSelection);
  if (!key) return;
  dismissedSelectionKeys.add(key);
  setCanvasSelection(null);
  inputEl.focus({ preventScroll: true });
});
if (attachShotBtn) attachShotBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (attachMenuEl.hidden) openAttachMenu();
  else closeAttachMenu();
});
document.addEventListener('click', (e) => {
  if (attachMenuEl && !attachMenuEl.hidden && !attachMenuEl.contains(e.target) && !attachShotBtn.contains(e.target)) {
    closeAttachMenu();
  }
});
if (lightboxCloseEl) lightboxCloseEl.addEventListener('click', closeImageLightbox);
if (lightboxEl) lightboxEl.addEventListener('click', (e) => {
  if (e.target === lightboxEl) closeImageLightbox();
});
if (ghostTabHintEl) ghostTabHintEl.addEventListener('click', () => acceptGhostSuggestion());
if (imageFileInputEl) imageFileInputEl.addEventListener('change', async () => {
  const files = [...(imageFileInputEl.files || [])];
  imageFileInputEl.value = '';
  for (const f of files.slice(0, MAX_PENDING_IMAGES)) {
    await addImageFromBlob(f, f.name || t('ai.externalImage'));
  }
});
if (textFileInputEl) textFileInputEl.addEventListener('change', async () => {
  const files = [...(textFileInputEl.files || [])];
  textFileInputEl.value = '';
  for (const f of files.slice(0, MAX_PENDING_FILES)) {
    if (f.type?.startsWith('image/')) await addImageFromBlob(f, f.name);
    else await addExternalTextFile(f);
  }
});
const handlePasteFiles = async (e) => {
  const items = [...(e.clipboardData?.items || [])];
  const imageItems = items.filter((item) => item.kind === 'file' && item.type.startsWith('image/'));
  if (!imageItems.length) return;
  e.preventDefault();
  for (const item of imageItems.slice(0, MAX_PENDING_IMAGES)) {
    const blob = item.getAsFile();
    if (blob) await addImageFromBlob(blob, t('ai.pastedImage'));
  }
};
if (inputEl) inputEl.addEventListener('paste', handlePasteFiles);
if (drawer) drawer.addEventListener('paste', (e) => {
  if (e.target === inputEl) return;
  void handlePasteFiles(e);
});
if (inputShellEl) {
  inputShellEl.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      inputShellEl.classList.add('drag-over');
    }
  });
  inputShellEl.addEventListener('dragleave', () => inputShellEl.classList.remove('drag-over'));
  inputShellEl.addEventListener('drop', async (e) => {
    inputShellEl.classList.remove('drag-over');
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    for (const f of files.slice(0, MAX_PENDING_FILES)) {
      if (f.type?.startsWith('image/')) await addImageFromBlob(f, f.name);
      else await addExternalTextFile(f);
    }
  });
}
messagesEl.addEventListener('click', (event) => {
  const link = event.target.closest('button[data-source-index]');
  if (link) {
    const block = link.closest('.ai-msg').querySelector('.ai-source-list')?.children[Number(link.dataset.sourceIndex)];
    const line = block?.querySelector('[data-line="' + Number(link.dataset.sourceLine) + '"]');
    if (line) {
      block.open = true;
      block.querySelector('[aria-current]')?.removeAttribute('aria-current');
      line.setAttribute('aria-current', 'location');
      line.focus({ preventScroll: true });
      line.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    return;
  }
  const add = event.target?.closest?.('[data-ai-add]');
  if (add) return void addChatSymbol(add.dataset.aiAdd);
  const symBtn = event.target?.closest?.('.ai-sym-link[data-ai-sym]');
  if (!symBtn) return;
  locateSymbolFromChat(symBtn.dataset.aiSym);
});
// 画布拖拽松手后立刻补刷被暂缓的 AI 流式 DOM 更新，保证拖动零卡顿且松手即时同步。
window.addEventListener('pointerup', () => { if (activeStreamFlush) activeStreamFlush(); }, { passive: true });
window.addEventListener('pointercancel', () => { if (activeStreamFlush) activeStreamFlush(); }, { passive: true });
messagesEl.addEventListener('scroll', () => {
  if (!messagesEl.clientHeight) return;
  stickToBottom = isNearBottom(messagesEl);
  if (!stickToBottom && messagesEl.scrollTop < 60 && shownFrom.index && messagesEl.querySelector(':scope > .ai-earlier')) showEarlierMessages();
}, { passive: true });

// 切换工程时自动隔离并切换到目标工程的独立对话列表
document.addEventListener('cg:project-changed', () => {
  state.aiHover = null;
  stopCamAnim();
  activatePresentation(null);
  showEmptyChat();
  finishThreadRename(false);
  dismissedSelectionKeys.clear();
  twinLabels.clear();
  unsavedThreads.clear();
  hideUsageDetails();
  pinnedSelections.length = 0;
  pendingImages.length = 0;
  pendingFiles.length = 0;
  closeAttachMenu();
  closeImageLightbox();
  renderAttachments();
  setCanvasSelection(null);
  renderSelectionBar();
  chatGeneration++;
  if (restoredTurn) inputEl.value = '';
  restoredTurn = null;
  composerAccess = 'read';
  hideChatSearch();
  chatProjectId = null;
  chatThreads = [];
  setActiveChat('');
  renderAccess();
  renameChatBtn.disabled = true;
  pendingSteer = null;
  compacting?.abort();
  compacting = null;
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
  if (drawer?.classList.contains('show')) void loadProjectChats({ force: true });
});

const hideChatSearch = installChatSearch(() => chatThreads, displayThreadTitle, (thread, index) => {
  if (activeAbort || compacting || thread.id === activeChatId && index < 0) return;
  if (index >= 0) shownFrom = { threadId: thread.id, index: Math.max(0, index - 1) };
  chatSelectEl.value = thread.id;
  chatSelectEl.dispatchEvent(new Event('change', { bubbles: true }));
  if (index >= 0) {
    const row = messagesEl.querySelectorAll(':scope > .ai-msg')[index - shownFrom.index];
    row?.scrollIntoView({ block: 'center' });
    row?.animate([{ backgroundColor: '#DCEEFE' }, { backgroundColor: 'transparent' }], 1600);
  }
});
if (chatSelectEl) chatSelectEl.addEventListener('change', () => {
  pendingSteer = null;
  if (activeAbort) activeAbort.abort();
  setActiveChat(chatSelectEl.value);
  renderChatBar();
  renderThreadMessages();
  persistChats();
});
function startNewThread() {
  pendingSteer = null;
  if (activeAbort) activeAbort.abort();
  const th = newThreadObject();
  chatThreads.unshift(th);
  setActiveChat(th.id);
  renderChatBar();
  renderThreadMessages();
  persistChats();
  inputEl?.focus();
}

if (newChatBtn) newChatBtn.addEventListener('click', startNewThread);
renameChatBtn.addEventListener('click', () => {
  if (renamingThread || chatProjectId == null || chatProjectId !== (state.view?.projectId ?? chatProjectId)) return;
  renamingThread = activeThread();
  renameInputEl.defaultValue = renameInputEl.value = displayThreadTitle(renamingThread);
  chatSelectEl.hidden = true;
  renameInputEl.hidden = false;
  renameChatBtn.disabled = true;
  renameInputEl.focus();
  renameInputEl.select();
});
renameInputEl.addEventListener('blur', () => finishThreadRename(true));
renameInputEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== 'Escape') return;
  e.stopPropagation();
  if (e.isComposing) return;
  e.preventDefault();
  finishThreadRename(e.key === 'Enter');
  renameChatBtn.focus();
});
if (deleteChatBtn) deleteChatBtn.addEventListener('click', async () => {
  const th = activeThread();
  const targetId = th?.id;
  if (!targetId) return;
  if (th.messages.length) {
    const ok = await confirmDialog({
      title: t('ai.deleteChat'),
      message: t('ai.deleteConfirm', { name: displayThreadTitle(th), n: th.messages.length }),
      okText: t('ai.deleteChat'),
      danger: true,
    });
    if (!ok || activeChatId !== targetId) return;
  }
  pendingSteer = null;
  if (activeAbort) activeAbort.abort();
  chatThreads = chatThreads.filter((x) => x.id !== targetId);
  deletedThreads.add(targetId);
  if (!chatThreads.length) chatThreads.push(newThreadObject());
  setActiveChat(chatThreads[0].id);
  renderChatBar();
  renderThreadMessages();
  persistChats();
});

if (btn) btn.addEventListener('click', () => {
  if (drawer.classList.contains('show')) closeDrawer();
  else void showDrawer(true);
});
if (closeBtn) closeBtn.addEventListener('click', closeDrawer);
// 隔离抽屉内按键事件，防止 F / Delete / Esc 误触画布快捷键
if (drawer) drawer.addEventListener('keydown', (e) => {
  // 上层弹窗打开时 Esc 归弹窗；输入法选字时 Esc 只取消候选词。
  if (e.key === 'Escape' && isModalOpen()) return;
  e.stopPropagation();
  if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
  if (lightboxEl && !lightboxEl.hidden) { closeImageLightbox(); return; }
  if (attachMenuEl && !attachMenuEl.hidden) { closeAttachMenu(); return; }
  if (!contextPopover.hidden) { hideUsageDetails(); return; }
  // 点完高亮焦点还在抽屉里，先取消画布高亮，再按一次才收起抽屉。
  if (clearAiOverlay()) return;
  closeDrawer();
});
for (const tab of tabs) tab.addEventListener('click', () => setTab(tab.dataset.aiTab));
if (goConfigBtn) goConfigBtn.addEventListener('click', () => setTab('api'));

// 快捷任务按钮
for (const quick of document.querySelectorAll('[data-ai-quick]')) {
  quick.addEventListener('click', () => {
    const kind = quick.dataset.aiQuick;
    if (kind === 'git') {
      sendPrompt(t('ai.quickPrompt.git'));
    } else if (kind === 'find') {
      prefillPrompt(t('ai.findDraft'));
    } else if (kind === 'labels') {
      sendPrompt(t('ai.quickPrompt.labels'), undefined, { accessMode: 'edit', displayText: t('ai.follow.labels') });
    } else if (kind === 'build') {
      sendPrompt(t('ai.quickPrompt.build'), { readOnly: true });
    }
  });
}

if (sendBtn) sendBtn.addEventListener('click', () => sendPrompt());
if (stopBtn) stopBtn.addEventListener('click', () => {
  pendingSteer = null;
  activeAbort?.abort();
});
compactBtn.addEventListener('click', compactChat);
if (quickModelEl) quickModelEl.addEventListener('change', () => {
  const val = quickModelEl.value;
  if (!val || val === QUICK_CONFIG_ACTION) {
    syncQuickControls();
    setTab('api');
    (llmConfig.baseUrl ? modelEl : baseUrlEl)?.focus();
    return;
  }
  if (val === llmConfig.model) return;
  void saveQuickConfig({ model: val }, () => t('ai.modelSwitched', { name: val }));
});
if (quickReasoningEl) quickReasoningEl.addEventListener('change', () => {
  const val = quickReasoningEl.value;
  if (val === (llmConfig.reasoningEffort || 'default')) return;
  void saveQuickConfig({ reasoningEffort: val }, () => t('ai.effortSwitched', { effort: t(EFFORT_KEYS[val]) }));
});
if (inputEl) {
  inputEl.addEventListener('input', () => {
    acceptedSuggestion = null;
    readOnlyDraft = null;
    if (restoredTurn && (!inputEl.value || (restoredTurn.retryOf && inputEl.value.trim() !== restoredTurn.draft))) {
      restoredTurn = null;
      renderAccess();
    }
    syncInputSuggestion();
    updateAutocompletePopover();
    refreshUsage();
  });
  inputEl.addEventListener('keydown', (e) => {
    if (slashMenuState.open && slashMenuState.items.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        slashMenuState.activeIndex = (slashMenuState.activeIndex + 1) % slashMenuState.items.length;
        renderSlashMenu();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        slashMenuState.activeIndex = (slashMenuState.activeIndex - 1 + slashMenuState.items.length) % slashMenuState.items.length;
        renderSlashMenu();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeSlashMenu();
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        if (!e.isComposing) {
          e.preventDefault();
          applySlashMenuItem(slashMenuState.items[slashMenuState.activeIndex]);
          return;
        }
      }
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'a') {
      if (canvasSelection) {
        e.preventDefault();
        pinCurrentSelection();
      }
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing && !inputEl.value && currentGhostSuggestion) {
      e.preventDefault();
      acceptGhostSuggestion();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendPrompt();
    }
  });
}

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
      setTab('chat');
      setChatStatus(() => t('ai.api.readyChat'));
      inputEl.focus({ preventScroll: true });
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
    // 流式回调仍持有当前消息元素，此时只更新控件，不替换消息树。
    if (activeAbort) updateChatControls();
    else renderThreadMessages({ preserveStatus: true });
  } else {
    syncInputSuggestion();
  }
  renderSelectionBar();
  renderAttachments();
  if (slashMenuState.open) renderSlashMenu();
  if (attachMenuEl && !attachMenuEl.hidden) openAttachMenu();
  if (pendingBookmarkSwitch) bookmarkBannerTextEl.textContent = t('ai.bookmarkSwitch', { name: pendingBookmarkSwitch.name });
  syncPresentationHud();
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
