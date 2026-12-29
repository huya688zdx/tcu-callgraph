import { usesGroups } from './layout-mode.js';
/**
 * 后端接口封装：所有 HTTP 调用集中在这里，便于统一处理错误与取消
 */
import { state } from './state.js';
import { expandTree } from './file-tree.js';

// 页面标识用于识别延迟到达的自身切换广播，不依赖请求是否已经结束。
export const clientId = crypto.randomUUID();

/** 工程仍在后台打开时，其余请求在页面里等着，不占用浏览器有限的连接，也不会提前超时。 */
let opened = null;
export function holdRequestsUntil(promise) { opened = promise; }

const REQUEST_TIMEOUT = 15_000;
const ANALYSIS_TIMEOUT = 300_000;
const MODEL_TIMEOUT = 200_000;
function request(url, init, parse, timeout = REQUEST_TIMEOUT) {
  return opened ? opened.then(() => send(url, init, parse, timeout)) : send(url, init, parse, timeout);
}
function send(url, init, parse, timeout) {
  const deadline = AbortSignal.timeout(timeout);
  const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  return fetch(url, { ...init, signal }).then(parse).catch(error => {
    if (signal.reason === deadline.reason && deadline.aborted) {
      throw new Error('请求超时，请重试');
    }
    throw error;
  });
}
const get = (url, { parse = parseJson, timeout, signal } = {}) => request(url, { signal }, parse, timeout);
let layoutWrites = Promise.resolve();
const chatWrites = new Map();
// 本窗口保存后得到的新版本号。界面手里的对话可能还带着旧号，发送时换成最新的；
// 别的窗口改出来的版本不在这里，服务端才能发现两边都改过。
const ownChatRevs = new Map();
const chatRevKey = (projectId, id, rev) => [projectId, id, rev ?? 0].join('/');
function latestChatRev(projectId, { id, rev }) {
  for (let next; (next = ownChatRevs.get(chatRevKey(projectId, id, rev))) !== undefined;) rev = next;
  return rev;
}

async function parseJson(response) {
  if (response.ok) return response.json();
  const body = await response.json().catch(() => null);
  return { ...body, ok: false, error: body?.error || `HTTP ${response.status}`, status: response.status };
}

async function parseView(response) {
  const view = await parseJson(response);
  if (!response.ok) return view;
  const revision = response.headers.get('X-Callgraph-Session');
  return revision === null ? view : { ...view, sessionRevision: Number(revision) };
}

const NODE_CACHE_MAX = 64;
const NO_CACHE_INVALIDATE_URLS = new Set(['/api/page', '/api/ai/chats', '/api/ai/turn-status']);
const nodeCache = new Map();
const nodeInflight = new Map();
const dfReadyCache = new Map();
const dfReadyInflight = new Map();
const readCacheKey = (id) =>
  `${state.view?.projectId ?? ''}|${state.view?.sessionRevision ?? ''}|${state.view?.comparison?.id ?? ''}|${state.at ?? 0}|${id}`;
function touchLru(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > NODE_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}
export function clearApiReadCache() {
  nodeCache.clear();
  nodeInflight.clear();
  dfReadyCache.clear();
  dfReadyInflight.clear();
}
if (typeof document !== 'undefined') {
  for (const evt of ['cg:project-changed', 'cg:variants', 'cg:analysed', 'cg:history']) {
    document.addEventListener(evt, clearApiReadCache);
  }
}

const post = (url, body, { parse = parseJson, timeout, signal } = {}) => {
  if (!NO_CACHE_INVALIDATE_URLS.has(url)) clearApiReadCache();
  return request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Callgraph-Client': clientId,
      ...((body.projectId ?? state.view?.projectId) == null ? {} :
        { 'X-Callgraph-Project': String(body.projectId ?? state.view.projectId) }),
      ...(body.sessionRevision == null ? {} : { 'X-Callgraph-Session': String(body.sessionRevision) }) },
    body: JSON.stringify(body),
    // 窗口隐藏时刚冲刷的标签小请求在刷新后也允许完成。
    ...(url === '/api/overlay' && body.data?.labels && globalThis.document?.hidden && { keepalive: true }),
    signal,
  }, parse, timeout);
};

/**
 * 回看模式下拦掉写操作。
 * 历史状态是重放出来的，如果这时还把改动写进当前库，用户会以为改的是过去，
 * 实际上改的是现在——所以干脆不允许，让他先点「回到最新」。
 */
const WRITE_OPS = new Set(['overlay', 'del', 'layout', 'orphans', 'bookmarks', 'session', 'labels', 'viewEvent', 'manualNodes']);
const guardWrite = (name) => {
  if (state.view?.comparison && WRITE_OPS.has(name)) return Promise.resolve({ ok: false, error: '比较视图仅供查看' });
  if (state.at > 0 && WRITE_OPS.has(name)) {
    document.dispatchEvent(new CustomEvent('cg:review-blocked'));
    return Promise.resolve({ ok: false, error: 'review-mode' });
  }
  return null;
};

export const api = {
  /** 取子图：root 为空时由服务端挑选入口函数；at>0 时渲染历史某一刻的状态 */
  view({ root, roots, up = 1, down = 1, group = true, groupMode = group ? 'file' : 'flat', vars, hiddenVars, expansions = [], at = 0, previous = null,
    positions, omitted, memberIds, aiLayout, foldFamilies, preview = false, picker = false, variant, empty = false, useSnapshot = false, canvas = '', signal }) {
    const q = new URLSearchParams({ down, up, group: !usesGroups(groupMode) ? '0' : '1', groupMode });
    if (preview) q.set('preview', '1');
    if (picker) q.set('picker', '1');
    if (variant) q.set('variant', variant);
    if (canvas) q.set('canvas', canvas);
    if (empty) q.set('empty', '1');
    if (useSnapshot) q.set('useSnapshot', '1');
    // 支持多入口：勾选多个函数时一起入图
    const list = (roots && roots.length ? roots : root ? [root] : []).filter(Boolean);
    if (list.length === 1) q.set('root', list[0]);
    else if (list.length > 1) q.set('roots', list.join(','));
    if (vars && vars.length) q.set('vars', vars.join(','));
    if (hiddenVars && hiddenVars.length) q.set('novars', hiddenVars.join(','));
    if (at > 0) q.set('at', String(at));
    const hasComma = [...(list.length > 1 ? list : []), ...(vars || []), ...(hiddenVars || [])]
      .some((id) => id.includes(','));
    if (!foldFamilies?.length && !previous && !memberIds && !omitted?.length && !positions?.length && !expansions.length && !hasComma && q.toString().length <= 6000) {
      return get('/api/view?' + q, { parse: parseView, timeout: ANALYSIS_TIMEOUT, signal });
    }
    for (const key of ['root', 'roots', 'vars', 'novars']) q.delete(key);
    // 只带本次画面的几何信息，不把标注缓存等绘制数据发回服务端。
    return post('/api/view?' + q, { projectId: previous?.projectId ?? state.view?.projectId,
      ...(empty ? { empty: true } : {}), ...(useSnapshot ? { useSnapshot: true } : {}),
      roots: list, vars: vars || [], hiddenVars: hiddenVars || [], expansions, positions, omitted, memberIds, aiLayout, foldFamilies, previous: previous ? {
      projectId: previous.projectId, comparisonId: previous.comparison?.id, width: previous.width, height: previous.height, layoutDirection: previous.layoutDirection, groupMode: previous.groupMode,
      nodes: previous.nodes.map(({ id, file, group, x, y, w, h }) => ({ id, file, group, x, y, w, h })),
      edges: previous.edges.map(({ from, to, kind, line, change, points, custom, fromSide, toSide }) =>
        ({ from, to, kind, line, change, points, custom, fromSide, toSide })),
      groups: previous.groups || [], containers: previous.containers || [],
      layoutSlots: previous.layoutSlots, layoutBase: previous.layoutBase,
    } : null }, { parse: parseView, timeout: ANALYSIS_TIMEOUT, signal });
  },
  /** 工程打开进度；withCanvas 附上次的画布。不受 holdRequestsUntil 影响。 */
  startup: withCanvas => send('/api/startup' + (withCanvas ? '?canvas=1' : ''), undefined, parseJson, REQUEST_TIMEOUT),
  stats: () => get('/api/stats?summary=1'),
  parsers: () => get('/api/parsers').then(result => result?.ok === false ? null : result).catch(() => null),
  setParser: parserId => post('/api/parsers', { parserId }, { timeout: ANALYSIS_TIMEOUT }),
  buildConfigs: () => get('/api/build-configs').then(result => result?.ok === false ? null : result).catch(() => null),
  saveBuildConfig: (body) => post('/api/build-configs', body, { timeout: ANALYSIS_TIMEOUT }),
  /** 当前工程身份（名字、路径、指纹是否变过） */
  project: () => get('/api/project'),
  /** 最近打开的工程列表 */
  projects: () => get('/api/projects'),
  renameProject: (id, name) => post('/api/projects/rename', { id, name }),
  removeProject: (id) => post('/api/projects/remove', { id }),
  /** 切换工程：传 id 或绝对路径，服务端重新解析并整体替换会话状态 */
  switchProject: (body) => post('/api/switch', body, { timeout: ANALYSIS_TIMEOUT }),
  gitStatus: (firstParent = false) => get(firstParent === true ? '/api/git/status?firstParent=1' : '/api/git/status'),
  gitSelectionFiles: body => post('/api/git/selection-files', body, { timeout: ANALYSIS_TIMEOUT }),
  compare: (body) => post('/api/compare', body, { timeout: ANALYSIS_TIMEOUT }),
  applyComparison: (body) => post('/api/compare/apply', body, { timeout: ANALYSIS_TIMEOUT }),
  comparisonStatus: (body) => post('/api/compare/status', body),
  cancelComparison: (previewId) => post('/api/compare/cancel', { previewId }),
  exitComparison: () => post('/api/compare/exit', {}),
  /** 时间轴事件列表：分页 + 过滤，只回 brief 不回完整载荷 */
  events: ({ limit = 50, before = 0, ops = [], q = '', level = '', bookmarkId = null } = {}) => {
    const p = new URLSearchParams({ limit: String(limit) });
    if (before) p.set('before', String(before));
    if (ops && ops.length) p.set('ops', ops.join(','));
    if (q) p.set('q', q);
    if (level) p.set('level', level);
    if (bookmarkId !== null && bookmarkId !== undefined && bookmarkId !== '') p.set('bookmarkId', String(bookmarkId));
    return get('/api/events?' + p);
  },
  /** 恢复到历史某一刻（会追加一条 restore_point 事件） */
  restore: (eventId) => post('/api/restore', { eventId }),
  recordViewEvent: (body) => guardWrite('viewEvent') || post('/api/view-event', body),
  saveCheckpoint: (checkpointName, view, ctx = {}) =>
    guardWrite('viewEvent') ||
    post('/api/view-event', {
      op: 'view.checkpoint',
      at: state.at,
      projectId: state.view?.projectId,
      label: checkpointName,
      view,
      ctx: { ...ctx, checkpointName, milestone: 1 },
    }),
  /** 失效标注：库里指向已不存在的函数 / 连线的条目 */
  orphans: () => get('/api/orphans'),
  purgeOrphans: () => guardWrite('orphans') || post('/api/orphans/purge', {}),
  /** 书签：保存的视图（入口集合 + 深度 + 模式） */
  bookmarks: () => get('/api/bookmarks'),
  saveBookmark: (body) => guardWrite('bookmarks') || post('/api/bookmarks', body),
  updateBookmark: (body) => guardWrite('bookmarks') || post('/api/bookmarks/update', body),
  renameBookmark: (id, name, description) => guardWrite('bookmarks') || post('/api/bookmarks/rename', description === undefined ? { id, name } : { id, name, description }),
  deleteBookmark: (id) => guardWrite('bookmarks') || post('/api/bookmarks/delete', { id }),
  /** 撤销删除：eventId 是删除时返回的时间轴事件 */
  restoreBookmark: (eventId) => guardWrite('bookmarks') || post('/api/bookmarks/restore', { eventId }),
  /** 离开画布时没保存的改动；书签列表连同草稿一起返回。先后顺序由 drafts.js 排 */
  saveDraft: (body) => post('/api/drafts', body),
  deleteDraft: (body) => post('/api/drafts/delete', body),
  /** 导入 .cgx 会话（导出走浏览器直接下载，不需要接口封装） */
  importSession: (body) => guardWrite('session') || post('/api/session/import', body),
  /** 全工程全局变量 / 常量清单 */
  vars: () => get('/api/vars', { timeout: ANALYSIS_TIMEOUT }),
  tree: () => get('/api/tree?compact=1').then(tree => (Array.isArray(tree) ? expandTree(tree) : tree)),
  /** 互斥的车型目录：列出维度与取值；value 为 null 表示看全部 */
  variants: () => get('/api/variants').catch(() => null),
  setVariant: (dimension, value) => post('/api/variants', { dimension, value }),
  /** 搜索函数：{ list, total }，all 为真时不设上限 */
  search: (q, { all = false } = {}) => get(`/api/search?detail=1${all ? '&all=1' : ''}&q=` + encodeURIComponent(q)),
  /** 一个名字的全部定义；某一份定义的源码；构建配置之外的源文件（带名字时在其中查找） */
  definitions: (name) => get('/api/definitions?name=' + encodeURIComponent(name)),
  definitionSource: (id, line = '') => get(`/api/definitions?id=${encodeURIComponent(id)}&line=${encodeURIComponent(line)}`),
  definitionsOutside: (name = '') => get('/api/definitions/outside?q=' + encodeURIComponent(name), { timeout: ANALYSIS_TIMEOUT }),
  /** 函数、变量、文件和目录一起找，每类最多 limit 个，附各类的总数。 */
  aiSearch: (q, limit) => get('/api/search?' + new URLSearchParams({ q, kinds: 'fn,var,file,dir', limit })),
  nodePeek: (id) => nodeCache.get(readCacheKey(id)) || null,
  // 合并同一次点击内 renderDetail 与 ask-bar 的并发请求，并对最近 64 个节点做短缓存
  node: (id) => {
    const key = readCacheKey(id);
    if (nodeCache.has(key)) {
      const value = nodeCache.get(key);
      touchLru(nodeCache, key, value);
      return Promise.resolve(value);
    }
    const existing = nodeInflight.get(key);
    if (existing) return existing;
    const req = get('/api/node?id=' + encodeURIComponent(id))
      .then((data) => {
        if (data && !data.error) touchLru(nodeCache, key, data);
        return data;
      })
      .finally(() => {
        if (nodeInflight.get(key) === req) nodeInflight.delete(key);
      });
    nodeInflight.set(key, req);
    return req;
  },
  flowchart(id, { version, expandMacros, projectId, comparisonId, signal }) {
    const query = new URLSearchParams({ id, version, expandMacros: expandMacros ? '1' : '0',
      projectId, comparisonId: comparisonId ?? '' });
    return get('/api/flowchart?' + query, { timeout: ANALYSIS_TIMEOUT, signal });
  },
  /** 节点 / 连线的标注与变更分类 */
  overlay: (body) => guardWrite('overlay') || post('/api/overlay', body),
  /** 删除 / 恢复函数与连线 */
  del: (body) => guardWrite('del') || post('/api/delete', body),
  /** 手动布局存档 */
  layout(body) {
    const blocked = guardWrite('layout');
    if (blocked) return blocked;
    const patch = { ...body, projectId: body.projectId ?? state.view?.projectId,
      sessionRevision: body.sessionRevision ?? state.view?.sessionRevision };
    // 连续撤销与重做的手工关系增量必须按触发顺序落库。
    const write = layoutWrites.then(() => post('/api/layout', patch));
    layoutWrites = write.catch(() => {});
    return write;
  },
  /** 手工添加 / 永久删除文件内的函数或变量（即使源码中不存在） */
  addManualNode: (body) => guardWrite('manualNodes') || post('/api/manual-nodes', body),
  deleteManualNode: (body) => guardWrite('manualNodes') || post('/api/manual-nodes/delete', body),
  /** 按需数据流分析：out=它的写影响谁，in=谁的状态影响它 */
  dataflow: (fn, dir = 'out') =>
    get('/api/dataflow?fn=' + encodeURIComponent(fn) + '&dir=' + encodeURIComponent(dir), { timeout: ANALYSIS_TIMEOUT }),
  dataflowReadyPeek: (fn) => dfReadyCache.get(readCacheKey(fn)) || null,
  /** 只问现成的结果，还没分析过就回答 pending，不会因此开始分析；仅对已完成结果做短缓存 */
  dataflowReady: (fn) => {
    const key = readCacheKey(fn);
    if (dfReadyCache.has(key)) {
      const value = dfReadyCache.get(key);
      touchLru(dfReadyCache, key, value);
      return Promise.resolve(value);
    }
    const existing = dfReadyInflight.get(key);
    if (existing) return existing;
    const req = get('/api/dataflow?dir=both&ready=1&fn=' + encodeURIComponent(fn))
      .then((data) => {
        if (data?.ok && !data.pending) touchLru(dfReadyCache, key, data);
        return data;
      })
      .finally(() => {
        if (dfReadyInflight.get(key) === req) dfReadyInflight.delete(key);
      });
    dfReadyInflight.set(key, req);
    return req;
  },
  dataflowSource: (scope, version, { file, line }, signal) => {
    const q = new URLSearchParams({ comparisonId: scope.comparisonId, version, file,
      startLine: Math.max(1, line - 2), endLine: line + 2 });
    return request('/api/source?' + q, { signal, headers: {
      'X-Callgraph-Project': String(scope.projectId), 'X-Callgraph-Session': String(scope.sessionRevision),
    } }, parseJson);
  },
  pairDataflow: (a, b, { signal } = {}) => post('/api/dataflow/pair', {
    a,
    b,
    projectId: state.view?.projectId,
    comparisonId: state.view?.comparison?.id,
    sessionRevision: state.view?.sessionRevision,
  }, { timeout: ANALYSIS_TIMEOUT, signal }),
  /** AI 访问（MCP）权限：level ∈ off / readonly / readwrite */
  mcpConfig: () => get('/api/mcp-config'),
  setMcpConfig: (level) => post('/api/mcp-config', { level }),
  /** 内置直连 OpenAI 兼容模型配置、拉取模型、连通性测试、按工程隔离的对话管理与对话 */
  aiConfig: () => get('/api/ai/config'),
  saveAiConfig: (body) => post('/api/ai/config', body),
  /** names 是只写了名字的函数、变量或文件，返回工程里全部同名的定义。waitVariables 等到变量分析完再答。 */
  aiDescribe: (ids, names, waitVariables) => post('/api/ai/describe', { ids, ...(names && { names }), ...(waitVariables && { waitVariables }) },
    waitVariables ? { timeout: ANALYSIS_TIMEOUT } : {}),
  aiSource: (body) => post('/api/ai/source', body),
  /** 一个函数或变量的完整关系清单 { kind, id }，或只要各种关系的数目 { id, counts: [种类] }。 */
  aiList: (body) => post('/api/ai/list', body, { timeout: ANALYSIS_TIMEOUT }),
  aiChats: () => Promise.resolve(chatWrites.get(state.view?.projectId)).catch(() => {}).then(() => get('/api/ai/chats')),
  saveAiChats(body) {
    const id = body.projectId;
    const snapshot = structuredClone(body);
    const write = Promise.resolve(chatWrites.get(id)).catch(() => {}).then(async () => {
      for (const thread of snapshot.threads || []) {
        const rev = latestChatRev(id, thread);
        if (rev !== undefined) thread.rev = rev;
      }
      const result = await post('/api/ai/chats', snapshot);
      if (!result?.ok) throw new Error(result?.error || '保存对话失败');
      // 合并过的对话由界面换上合并结果后才算最新，在那之前继续按旧号保存，不会盖掉另一个窗口的内容。
      const merged = new Set((result.merged || []).map(thread => thread.id));
      for (const { id: threadId, rev } of snapshot.threads || []) {
        const next = result.revs?.[threadId];
        if (next === undefined || next === rev || merged.has(threadId)) continue;
        // 刚存下的就是最新的。对话删掉再恢复时版本号从头编起，不去掉它以前的去向，几个版本会互相指着转不出来。
        ownChatRevs.delete(chatRevKey(id, threadId, next));
        ownChatRevs.set(chatRevKey(id, threadId, rev), next);
      }
      return result;
    }).finally(() => {
      if (chatWrites.get(id) === write) chatWrites.delete(id);
    });
    chatWrites.set(id, write);
    return write;
  },
  compactChat: (body, signal) => post('/api/ai/compact', body, { timeout: MODEL_TIMEOUT, signal }),
  aiTurnChangeset: (turnId, projectId) => get('/api/ai/changeset?' + new URLSearchParams({ turnId, projectId })),
  aiTurnStatus: (turnId, threadId) => post('/api/ai/turn-status', { turnId, threadId, projectId: state.view?.projectId, sessionRevision: state.view?.sessionRevision }, { timeout: 2500 }),
  /** 每次改动现在还能不能撤销：ready | undone | conflict | expired。 */
  aiUndoState: (ids) => post('/api/ai/undo-state', { ids }),
  aiUndoChangeset: (changesetId, language) => post('/api/ai/undo-changeset', { changesetId, language }),
  aiModels: (body, signal) => post('/api/ai/models', body, { timeout: MODEL_TIMEOUT, signal }),
  aiTest: (body) => post('/api/ai/test', body, { timeout: MODEL_TIMEOUT }),
  aiChat: (body, signal) =>
    fetch('/api/ai/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Callgraph-Client': clientId,
        ...(state.view?.projectId == null ? {} : { 'X-Callgraph-Project': String(state.view.projectId) }),
      },
      body: JSON.stringify(body),
      signal,
    }),
  /** 上报并保存当前页面状态，AI 经 cg_page 工具读取；退出时等待保存结果。 */
  reportPage: (body) => post('/api/page', body),
  savedPage: () => get('/api/page?saved=1'),
  /** 结合点编号模式：fixed=固定（新增挑空缺号）/ renumber=重排（删除后自动紧凑） */
  labelConfig: () => get('/api/labels/config'),
  setLabelConfig: (mode) => guardWrite('labels') || post('/api/labels/config', { mode }),
  /** 界面偏好：范围下拉的向下/向上层数（全局记忆，跨重启生效） */
  uiPrefs: () => get('/api/ui-prefs'),
  setUiPrefs: (body) => post('/api/ui-prefs', body),
  /** 结合点重排：把算好的新编号整体写回 */
  renumberConns: (items) => guardWrite('labels') || post('/api/labels/renumber', { items }),
  /** 自动检测 task/コール順 候选（服务端扫源码，返回建议清单，应用走 overlay） */
  detectTasks: (from) => get('/api/detect-tasks' + (from ? '?from=' + encodeURIComponent(from) : ''), { timeout: ANALYSIS_TIMEOUT }),
};
