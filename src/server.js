import { CHANGE_FILL } from '../web/lib/graph-colors.js';
import { accessGrid } from './core/file-layout.js';
import { ACCESS_GAP, sharedFiles } from './core/placement.js';
import { usesGroups, LAYOUT_MODES } from '../web/lib/layout-mode.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { mergeChats, sanitizeChats } from './core/ai-chats.js';
import { localizeToolError, toolErrorCode } from './core/ai-errors.js';
import { canvasEffect, mergeEffects } from './core/ai-tool-outcome.js';
import { LIST_KINDS, relationCounts, relationList, uncertainCallers, unknownSites } from './core/ai-lists.js';
import { describeNames, periodsOf, searchObjects } from './core/ai-lookup.js';
import { lineDiff } from './core/line-diff.js';
import { searchSources } from './core/ai-source-search.js';
import { competingBranches, nearMisses, variantBranchOf, variantLens } from './core/ai-variants.js';
import { listPage } from './core/ai-tool-view.js';
import { outlineFunctions } from './core/function-outline.js';
import { hasMultipleCallSites, multiTargetDispatchKeys, readFunctionHeaderComment } from './core/detect-tasks.js';
import { createTurnRegistry } from './core/ai-turns.js';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { loadModel, stats, subgraph, search, searchPage, dataflowOf, rebuildIndex } from './core/index.js';
import { decodeSource, sourceDecoder } from './core/source-files.js';
import { definitionsNamed, identify } from './core/definitions.js';
import { isFlowchartFunction } from './core/flowchart.js';
import { dataflowAttachment, dataflowFor, sharedVariables, listGlobals } from './core/dataflow.js';
import { comparisonDataflow, comparisonGlobals } from './core/compare.js';
import { compareGitProject, inspectGitRepo, quickGitDirtySummary, quickGitSources, readHeadFile, watchGitProject } from './core/git-compare.js';
import { pairDataflow, comparisonPairDataflow } from './core/pair-dataflow.js';
import { CHANGE_STATES, statusOverrides, comparisonStatus, statusSummary } from './core/comparison-status.js';
import { exportXlsx } from './core/export-xlsx.js';
import { exportHtml, publicNode } from './core/export.js';
import { exportSvg } from './core/export-svg.js';
import { callSequence, callNumbers } from './core/call-sequence.js';
import { needsCounterAnalysis, periodsWithin, projectTasks, taskPeriods, withTaskPeriods } from './core/task-periods.js';
import { nearbyCallers, traceToTasks } from './core/task-trace.js';
import { readChangeQuery, changesPage } from './core/mcp-changes.js';
import { analysisJob, analysisModel } from './core/analysis-jobs.js';
import { takeOpenThread } from './core/open-thread.js';
import { canvasGraph, createCanvasMemory } from './core/canvas-memory.js';
import { factsCachePath } from './core/data-dir.js';
import { createMcpServer } from './mcp.js';
import {
  DEFAULT_AI_CONFIG,
  SUBAGENT_READONLY_TOOLS,
  isReadOnlyAiTool,
  readIntent,
  canvasEditIntent,
  requestsBookmarkUpdate,
  compactConversation,
  listModels as listAiModels,
  normalizeAiConfig,
  publicAiConfig,
  runAiAgent,
  promptOverhead,
  testConnection as testAiConnection,
} from './core/ai-agent.js';
import { aiTranslator } from './core/ai-messages.js';
import { gitDataflow, modelDataflow, flowForGroup } from './core/ai-git-dataflow.js';
import { changeKeywords, gitDrawIntent, gitFileScope, gitRangeQuestion, matchesChange, selectedGitFiles } from './core/ai-git-scope.js';
import { SUPPORTED_LANGS } from '../web/lib/message-catalog.js';
import { normalizeExpansions } from './core/expansion.js';
import { routeEdges } from './core/routing.js';
import { positionFields, normalizePositions, omittedFields, memberFields, geometryFields } from './core/positions.js';
import { contentPadding, inside } from '../web/lib/hierarchy.js';
import { sanitizeCodeAttachments } from '../web/lib/ai-code-attachments.js';
import { openStore, fingerprintFiles, importLegacyOverlay, cacheKey, resolveGroupMode } from './core/store.js';
import { diffViewScopes, sameViewScope } from './core/view-scope.js';
import { collectOrphans as collectOrphansOf, countOrphans } from './core/orphans.js';
import { getParser, listParsers, resolveParserForTarget } from './core/parsers/registry.js';
import { detectClang, fileKey, findCompileCommands } from './core/parsers/clang-config.js';
import { readBuildConfigFile, resolveBuildFile, scanBuildConfig, summarizeCproject, summarizeDotProject } from './core/build-inspect.js';
import { discoverBuildProfiles, materializeCompileCommands, selectProfileSourceFiles } from './core/build-config.js';
import { resolveBuildProfileOptions } from './core/build-profile-options.js';
import { activeValue, countCalls, describeVariants, distinguish, exclusive, isAlternative, nodeWorlds, projectModel, tellAbsent, variantWalk, variantsOf } from './core/variants.js';
import { hasStaleVariables, variableRemapper } from './core/remap-symbols.js';
import { scheduleConfig } from './core/tcu-schedule.js';
import { applyDataflow, diffParserModels } from './core/parsers/ir.js';
import { foldVariableFamilies, visibleVariableFamilies } from './core/variable-family-view.js';
import {
  LABEL_PRESETS,
  visibleCallOrderMap, hasVisibleCallSequence,
  normalizeLabel,
  normalizeLabels,
  nextConnNumber,
  LABELS_MAX,
  LABEL_MAX_TEXT,
  LABEL_NOTE_MAX,
  CONN_PREFIX,
} from './core/labels.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(__dirname, '../web');
const OUT = path.resolve(__dirname, '../out');

// 静态文件二次校验用：解析软链后的真实根目录
let REAL_WEB = WEB;
try {
  REAL_WEB = fs.realpathSync(WEB);
} catch {
  /* web 目录不存在时保持原值，静态请求统一 404 */
}

/** 程序自带的示例工程，没指定工程时打开它。 */
const EXAMPLE_DIR = 'samples/tcu';
const target = process.argv[2] || EXAMPLE_DIR;
const PORT = Number(process.argv[3] || 5173);

// ---- 会话状态（可切换工程）----
// 这些绑定在切工程时整体替换。处理器都在请求到达时才读它们，
// 所以用 let + 重新赋值就够，不必把每个 handler 都改成传参。
let root = '';
let ROOT_LABEL = '';
let MODEL = null;
let S = null;
// 打开工程时统计在解析线程里稍后算完，不让首屏等它。
let statsPending = null;
const currentStats = async () => S ?? await statsPending ?? S;
let PROJECT = null;
let overlay = { nodes: {}, edges: {}, notes: [], deleted: { nodes: {}, edges: {} }, layout: {} };
// 工程切换互斥：openTarget 里有 await，不挡的话两个切换请求会交错改写上面这批变量
let switching = false;
let sessionRevision = 0;
let COMPARISON = null;
let comparisonPreview = null;
let comparisonRequest = 0;
let comparisonBase = null;
const readSnapshots = new WeakMap();
let latestSnapshotRequest = 0;
let gitWatch;
const comparisonMetadata = ({ macroChanges, macroDetails, changePoints, impactIds }) =>
  ({ macroChanges, macroDetails, changePoints, impactIds });
const comparisonItem = ({ change, reasons, locations, impact, context, macroImpact, macroNames,
  periodImpact, periodBefore, periodAfter, periods, impactRole, impactChainIds }) =>
  ({ change, reasons, locations, impact, context, macroImpact, macroNames,
    periodImpact, periodBefore, periodAfter, periods, impactRole, impactChainIds });
const comparisonInfo = () => COMPARISON ? {
  id: COMPARISON.id, projectPath: COMPARISON.projectPath, projectName: PROJECT.name,
  beforePath: COMPARISON.beforePath, afterPath: COMPARISON.afterPath, git: COMPARISON.git || null,
  summary: COMPARISON.summary, warnings: COMPARISON.warnings, ...comparisonMetadata(COMPARISON),
  totalNodes: COMPARISON.totalNodes,
  mappings: COMPARISON.mappings,
  manualStatusCount: COMPARISON.statusOverrides.nodes.size + COMPARISON.statusOverrides.edges.size,
} : null;

// 页面当前视图状态（入口 / 深度 / 选中）：前端上报，AI 通过 cg_page 工具读取，
// 用来对齐「用户正在看什么」，AI 组图时也会同步更新这里。
let pageState = null;
const reviewingPage = page => !!page?.reviewing || Number(page?.at) > 0;
const savedViewKey = () => 'ui.last-view.' + PROJECT.id;
function latestPage() {
  return COMPARISON ? COMPARISON.composedPage || { roots: COMPARISON.roots, up: 0, down: 0 }
    : store.getSetting(savedViewKey());
}
const reviewWriteResult = () => reviewingPage(pageState)
  ? { updatedWhileReviewing: true, reviewNote: '已写入最新画布，退出回看即可查看' }
  : {};

// 单库多工程：所有状态按 project_id 隔离，见 docs/superpowers/specs/2026-10-22-persistence-design.md
const store = openStore();
const canvasMemory = createCanvasMemory(store);
const viewLayouts = new WeakMap(); // 视图 → 产生它的排版，供页面实际显示之后保存
const modelCacheKeys = new WeakMap();
const modelProjectDefs = new WeakMap(); // 打开工程时见到的 Project.def，界面据此说明没有用上的情况
const analysisPending = new WeakMap();
const configuredParser = () => store.getSetting('parser.active', 'builtin');
const scanRootFor = target => fs.statSync(target, { throwIfNoEntry: false })?.isFile() ? path.dirname(target) : target;
const compileCommandsKey = scanRoot => 'parser.compileCommandsPath.' + fileKey(path.resolve(scanRoot));
const clangBinKey = 'parser.clangBin';
const buildProfileKey = scanRoot => 'parser.buildProfile.' + fileKey(path.resolve(scanRoot));
const strictCompileCommandsKey = scanRoot => 'parser.strictCompileCommands.' + fileKey(path.resolve(scanRoot));
const dispatchPolicyKey = scanRoot => 'parser.dispatchPolicy.' + fileKey(path.resolve(scanRoot));
const configuredClangBin = () => String(store.getSetting(clangBinKey) || '').trim();
const configuredBuildProfile = scanRoot => store.getSetting(buildProfileKey(scanRoot)) || null;
const configuredStrictCompile = scanRoot => store.getSetting(strictCompileCommandsKey(scanRoot));
const configuredDispatchPolicy = scanRoot => store.getSetting(dispatchPolicyKey(scanRoot)) === 'strict' ? 'strict' : 'expand';
const parserOptionsFor = (id, scanRoot = scanRootFor(root)) => {
  const buildProfileId = configuredBuildProfile(scanRoot) || undefined;
  const dispatchPolicy = configuredDispatchPolicy(scanRoot);
  if (id === 'clang-ast') {
    const clangBin = configuredClangBin() || undefined;
    const strictSaved = configuredStrictCompile(scanRoot);
    return {
      compileCommandsPath: store.getSetting(compileCommandsKey(scanRoot)),
      dispatchPolicy,
      ...(clangBin ? { clangBin } : {}),
      ...(buildProfileId ? { buildProfileId } : {}),
      ...(strictSaved !== undefined && strictSaved !== null ? { strictCompileCommands: Boolean(strictSaved) } : {}),
    };
  }
  return { dispatchPolicy, ...(buildProfileId ? { buildProfileId } : {}) };
};
// 当前车型：每个工程各存一份，只影响展开、搜索和 AI 工具看到的范围，模型不需要重新解析。
const activeVariantsKey = projectId => 'variants.active.' + projectId;
const activeVariants = () => store.getSetting(activeVariantsKey(PROJECT.id), {}) || {};
const activeWorlds = (model = MODEL) => variantsOf(model).select(variantsOf(model).none ? {} : activeVariants());
const variantInfo = () => ({ projectId: PROJECT.id, ...describeVariants(MODEL, activeVariants(), modelProjectDefs.get(MODEL)) });
const builtVehicles = new WeakMap();
/**
 * 选了构建配置时，车型由它编译了哪些文件决定，不再从目录推断：{ config, vehicles, rest }。
 * vehicles 是编译到的车型；一个也没有时编译的只有公共文件，即 rest。工程没有车型目录或没有选配置时为 null。
 */
function buildSelection(model) {
  const scanRoot = scanRootFor(root), profileId = configuredBuildProfile(scanRoot);
  if (COMPARISON || model.source === 'dot' || !(profileId || configuredStrictCompile(scanRoot))) return Promise.resolve(null);
  if (!builtVehicles.has(model)) builtVehicles.set(model, analysisJob('vehicles', () => ({ root: scanRoot, inside: model.files.filter(file => !file.manual && !file.isHeader).map(file => file.rel) }))
    .then(({ total, vehicles, rest }) => {
      const profile = profileId && discoverBuildProfiles(scanRoot).profiles.find(p => p.id === profileId);
      return total ? { config: profile?.label || profileId || 'compile_commands.json', vehicles, rest, evidence: 'build' } : null;
    }).catch((error) => { builtVehicles.delete(model); console.warn('[车型] 没能从构建配置得出车型：', error.message); return null; }));
  return builtVehicles.get(model);
}
/** 给 AI 取证用的图。明确点名的函数属于别的车型时仍用完整的图，不当成不存在。 */
const activeModel = (model, ids = []) => {
  const projected = projectModel(model, activeWorlds(model), rebuildIndex);
  return ids.every(id => projected._index.byId.has(id)) ? projected : model;
};
const parserInfo = () => ({ id: MODEL.parserId, name: MODEL.parserName });
let parserFallback = null;
async function compareProjects(projectPath, beforePath, afterPath, options) {
  const comparison = await analysisJob('compare', () => [projectPath, beforePath, afterPath, { ...options, factsCache: factsCachePath(store.file) }]);
  for (const model of [comparison.model, comparison.beforeModel, comparison.afterModel]) rebuildIndex(model);
  return comparison;
}

function analyzeTasks(model, opts = {}) {
  return analysisJob('task', state => {
    const previous = state.index?.deref();
    state.index = new WeakRef(model._index);
    return { ...opts, model: previous === model._index ? undefined : analysisModel(model) };
  });
}

// Electron 停止服务时断开 IPC，让服务先终止正在扫描源码的子进程。
const cacheWrites = new Set();
function trackWrite(promise) {
  const write = promise.catch(() => {}).finally(() => cacheWrites.delete(write));
  cacheWrites.add(write);
}
if (process.connected) process.once('disconnect', async () => {
  try { canvasMemory.flush(); } catch { /* 下次打开时少一张预览 */ }
  // 刚解析完就关闭时让缓存写完，下次才不用重来；主进程最多等 2 秒。
  if (cacheWrites.size) await Promise.race([Promise.all(cacheWrites), new Promise(resolve => setTimeout(resolve, 1500))]);
  process.exit(0);
});

/** 变量/数据流查询或失效标注检查需要 AST 时再构建；完成后升级磁盘缓存。 */
async function ensureAnalysis(model) {
  if (model._df) return;
  if (analysisPending.has(model)) return analysisPending.get(model);
  const pending = (async () => {
    const df = await analysisJob('dataflow', () => analysisModel({
      ...model, variables: model.variables.filter(variable => !variable.manual),
    }));
    const parser = getParser(model.parserId);
    if (!parser || parser.id === 'builtin' || parser.buildDataflow) {
      // 线程返回后投影到当前模型，保留期间用户新增的手工节点和关系。
      // 数据流线程的输入只包含源码符号，期间删掉的规划变量也不会被重新加回。
      applyDataflow(model, df);
      rebuildIndex(model);
    }
    model._df = df;
    if (model === MODEL) S = stats(model);
    const key = modelCacheKeys.get(model);
    if (key && !model._df?.failedFiles) {
      void store.putCachedModelAsync(key, model).then(r => {
        if (!r.cached) console.log(`[缓存] 未缓存变量分析：${r.reason}`);
      }).catch(err => console.warn('[缓存] 变量分析缓存写入失败：', err.message));
    }
  })();
  analysisPending.set(model, pending);
  try { await pending; } finally { analysisPending.delete(model); }
}

// 助手查询函数时愿意为变量信息多等的时间。同一工程只等一次，之后没有就绪就直接返回。
const ANALYSIS_GRACE_MS = 1000;
// 没有同名函数时，要找的很可能是变量，多等一会儿；仍未就绪就说明变量还在分析。
const ANALYSIS_EMPTY_GRACE_MS = 4000;
const analysisLate = new WeakSet();
/** 最多等 ms 毫秒，返回变量分析是否已就绪；没等到时分析在后台继续。 */
async function analysisWithin(model, ms) {
  if (model._df) return true;
  if (ms === ANALYSIS_GRACE_MS) {
    if (analysisLate.has(model)) return false;
    analysisLate.add(model);
  }
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, ms, false); });
  try { return await Promise.race([ensureAnalysis(model).then(() => true), late]); } finally { clearTimeout(timer); }
}

// ---- 界面偏好：范围下拉（向下 / 向上层数）----
// 聚焦查找允许 0–20 层，保存到全局 setting 表，跨重启、跨工程生效。
const validDepth = (v) => Number.isInteger(v) && v >= 0 && v <= 20;
const NAME_MODES = ['alias', 'target'];
const macroNameDefault = () => store.getSetting('ui.macroNameMode', 'alias') === 'target' ? 'target' : 'alias';
function withMacroName(node, viewOverlay, defaultMode) {
  if (!node.headerSymbol) return node;
  const override = viewOverlay.nodes?.[node.id]?.nameMode;
  const nameModeOverride = NAME_MODES.includes(override) ? override : null;
  const nameMode = nameModeOverride || defaultMode;
  return { ...node, nameModeOverride, nameMode,
    displayName: nameMode === 'target' ? node.targetNames.join(' / ') : node.name };
}

// ---- MCP 权限（AI 访问）：环境变量 CALLGRAPH_MCP > 库设置 mcp.access > 默认 readonly ----
const MCP_LEVELS = ['off', 'readonly', 'readwrite'];
function mcpAccess() {
  const env = String(process.env.CALLGRAPH_MCP || '').toLowerCase();
  if (MCP_LEVELS.includes(env)) return env;
  const saved = store.getSetting('mcp.access', null);
  if (MCP_LEVELS.includes(saved)) return saved;
  return 'readonly';
}

// ---- 改动推送（SSE）----
// 写操作落库后广播给所有打开的页面（web/lib/live.js 监听），
// 让 AI 通过 MCP 改的标注 / 删除 / 布局即时反映到界面上，不用手动刷新。
const sseClients = new Set();
function writeSse(res, payload) {
  // 慢客户端断线后自动重连，并核对服务端的最新画布版本。
  if (res.destroyed || res.writableLength > 1024 * 1024) {
    sseClients.delete(res);
    res.destroy();
    return;
  }
  res.write(payload);
}

// 心跳：SSE 连接长时间无数据时可能被中间层掐掉，定时发注释行保活，也顺便探活死连接
const sseHeartbeat = setInterval(() => {
  for (const res of sseClients) {
    try {
      writeSse(res, ': ping\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 25000);
sseHeartbeat.unref?.();

/** 广播一条 change 事件；单个连接写失败只摘掉它，不影响其他页面 */
function broadcastChange(op, actor, extra = {}) {
  if (!sseClients.size) return;
  const payload = `event: change\ndata: ${JSON.stringify({ op, actor, ts: Date.now(), projectId: PROJECT?.id, ...extra })}\n\n`;
  for (const res of sseClients) {
    try {
      writeSse(res, payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

/** 向指定浏览器客户端（或全员）推送非持久化的轻量视觉叠加事件（如 AI 导览高亮 / 数据流动画）。 */
function sendClientEvent(clientId, event, data = {}) {
  if (!sseClients.size) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify({ ...data, projectId: PROJECT?.id, sessionRevision, ts: Date.now() })}\n\n`;
  for (const res of sseClients) {
    if (clientId && res._clientId !== clientId) continue;
    try {
      writeSse(res, payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

// 普通页面上报和推断边写入不一定产生时间轴事件。只对实际内容变化计数。
let canvasEditRevision = 0;
function savedCanvasState() {
  return { page: latestPage(), overlay: store.loadOverlay(PROJECT.id), inferredEdges: loadInferredEdges(PROJECT.id),
    eventId: store.latestCanvasEventId(PROJECT.id), editRevision: canvasEditRevision };
}

function sameCanvasPage(a, b) {
  if (!a || !b) return a === b;
  return (a.revision ?? 0) === (b.revision ?? 0) && isDeepStrictEqual(viewSnapshot(a), viewSnapshot(b));
}

function sameSavedCanvas(a, b) {
  return a.eventId === b.eventId && a.editRevision === b.editRevision && sameCanvasPage(a.page, b.page) &&
    isDeepStrictEqual(a.overlay, b.overlay) &&
    isDeepStrictEqual(a.inferredEdges, b.inferredEdges);
}

// 工作区源码改动的次数，由 Git 监听更新。AI 据此判断之前查过的结果是否还有效。
let sourceRevision = 0;
const aiTurns = createTurnRegistry();
const aiChangesets = new Map();
const activeAiTurns = new Map();
const aiOverhead = () => Object.fromEntries(SUPPORTED_LANGS.map(lang => [lang, promptOverhead(lang)]));
const validTurnId = id => typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
function saveAiChangeset(entry) {
  if (!entry?.id) return;
  if (aiChangesets.has(entry.id)) aiChangesets.delete(entry.id);
  aiChangesets.set(entry.id, entry);
  while (aiChangesets.size > 20) {
    const oldest = aiChangesets.keys().next().value;
    aiChangesets.delete(oldest);
  }
}

// 组图时服务端先提交范围，浏览器拿到布局后才知道新增节点的坐标。
// 只把同一版、同一范围的首次自动补位并回本轮，之后的拖动仍然产生撤销冲突。
function finishAiPlacement(previous, saved, revision) {
  if (!revision || revision !== previous?.revision || !saved.positions?.length ||
      !sameCanvasPage(previous, { ...saved, positions: previous.positions })) return false;
  const placed = new Map(saved.positions.map(([id, x, y]) => [id, [x, y]]));
  if (previous.positions?.some(([id, x, y]) => placed.has(id) && !isDeepStrictEqual(placed.get(id), [x, y]))) return false;
  for (const change of aiChangesets.values()) {
    const c = change.canvas;
    if (!c || c.stale || change.projectId !== PROJECT.id || c.placedRevision === revision ||
        c.before.page?.revision === revision || c.after.editRevision !== canvasEditRevision ||
        !sameCanvasPage(c.after.page, previous)) continue;
    c.after.page = { ...c.after.page, positions: saved.positions };
    c.placedRevision = revision;
    return true;
  }
  return false;
}

/** 本轮写入之后画布或书签又有变化时不能撤销，否则会连带丢掉后来的修改。 */
function changesetConflicts({ canvas, bookmarks }, current) {
  if (canvas && (canvas.stale || !sameSavedCanvas(canvas.after, current))) return true;
  const restoredNames = new Set();
  for (const [id, change] of bookmarks) {
    if ((store.getBookmark(PROJECT.id, id)?.revision ?? null) !== change.revision) return true;
    if (!change.before) continue;
    if (restoredNames.has(change.before.name)) return true;
    restoredNames.add(change.before.name);
    const occupant = store.findBookmark(PROJECT.id, change.before.name);
    if (occupant && occupant.id !== id && bookmarks.get(occupant.id)?.before !== null) return true;
  }
  return false;
}

function startGitWatch(projectPath, projectId) {
  gitWatch?.abort();
  gitWatch = new AbortController();
  return watchGitProject(projectPath, gitWatch.signal, () => {
    sourceRevision++;
    broadcastChange('git.changed', 'system', { projectId, comparisonId: COMPARISON?.id || null });
  }).catch((err) => console.warn('[Git 监听]', err.message));
}

// 旧版 out/overlay.json 一次性导入：成功后改名留底，不删原文件。
// 只在用「默认库」时执行——CALLGRAPH_DB 显式指定的多半是测试/E2E 的临时库，
// 让它去消费并改名真实文件，等于把用户的历史数据搬进一个马上被删掉的库。
const LEGACY_OVERLAY = path.join(OUT, 'overlay.json');
function migrateLegacy(project) {
  if (process.env.CALLGRAPH_DB || !fs.existsSync(LEGACY_OVERLAY)) return;
  try {
    const legacy = JSON.parse(fs.readFileSync(LEGACY_OVERLAY, 'utf8'));
    const r = importLegacyOverlay(store, project.id, legacy);
    if (r.imported) {
      fs.renameSync(LEGACY_OVERLAY, path.join(OUT, `overlay.imported-${Date.now()}.json`));
      console.log(
        `[迁移] 旧 overlay 已导入：标注 ${r.annotations} / 删除节点 ${r.deletedNodes} / 删除边 ${r.deletedEdges}`
      );
    }
  } catch (err) {
    console.warn('[迁移] 旧 overlay 导入失败，原文件保留：', err.message);
  }
}

function scanInProcess(target, scan, options) {
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('./core/scan-model.js', import.meta.url)), [], {
      execArgv: [],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      serialization: 'advanced',
      windowsHide: true,
    });
    let result;
    const stop = () => child.kill();
    process.once('exit', stop);
    const timer = setTimeout(() => {
      stop();
      reject(new Error('源码扫描超时'));
    }, 300_000);
    child.once('message', (message) => { result = message; });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      process.off('exit', stop);
      if (code === 0 && result?.model) resolve(result.model);
      else reject(new Error(result?.error || `源码扫描中断（${signal || code}）`));
    });
    child.send({ target, scan, options }, (error) => {
      if (!error) return;
      stop();
      reject(error);
    });
  });
}

// 行号随扫描确定。记下扫描时的文件时间和大小，读源码时才能发现文件已经改过。
const scanStamps = new WeakMap();
const sourceStamp = ({ mtimeMs, ctimeMs, bytes, size }) => [mtimeMs, ctimeMs, bytes ?? size].join(':');

/** 文件在扫描之后是否改过。没有扫描记录（比较的旧版本、手工节点）时视为没有。 */
async function changedSinceScan(model, file) {
  const stamp = scanStamps.get(model)?.get(file);
  if (!stamp) return false;
  const entry = await fs.promises.stat(path.join(model.root, file)).catch(() => null);
  return !entry || sourceStamp(entry) !== stamp;
}

async function loadTargetModel(abs, isFile, parserId, parserOptions, onProgress = () => {}) {
  const t0 = performance.now();
  onProgress({ phase: 'scan' });
  const parser = resolveParserForTarget(isFile ? abs : abs + path.sep, parserId);
  const status = parser.available(parserOptions);
  if (!status.ok) throw new Error(status.reason || `解析器不可用：${parser.id}`);
  // 解析缓存：源码没动过就直接反序列化模型，省掉整轮词法 + 语法分析。
  // .dot / .gv 走另一套模型（没有文件清单），不参与缓存。
  const isDot = parser.id === 'dot';
  const scanRoot = isFile ? path.dirname(abs) : abs;
  const focus = isFile ? path.relative(path.dirname(abs), abs).replace(/\\/g, '/') : '';
  const thread = isDot ? null : takeOpenThread(scanRoot, factsCachePath(store.file));
  const scan = thread && await thread.scan();
  const resolvedOptions = isDot ? (parserOptions || {}) : resolveBuildProfileOptions(scanRoot, parser.id, parserOptions, scan?.files || []);
  const parserKey = parser.cacheKey?.(scanRoot, resolvedOptions, status) ?? parser.id + ':2';
  const key = scan && !scan.warnings.length ? cacheKey([...scan.files, ...scan.defs], focus, parserKey) : '';
  const scanMs = performance.now() - t0;

  const readAt = performance.now();
  let opened = key ? await store.openCachedModel(key) : null;
  const fromCache = !!opened;
  if (fromCache || !parser.load) thread?.close();
  const cacheReadMs = performance.now() - readAt;
  const parseAt = performance.now();
  if (opened) {
    const { model } = opened;
    model.root = isFile ? path.dirname(abs) : abs;
    model.parserId = parser.id;
    model.parserName = parser.name;
    if (focus) model.focusFile = focus;
  } else if (parser.load) {
    opened = await thread.parse({ target: abs, parserId: parser.id, parserOptions: resolvedOptions }, onProgress);
  } else if (parser.id === 'clang-ast') {
    opened = { model: await scanInProcess(abs, scan, { parserId: parser.id, parserOptions: resolvedOptions }) };
  } else {
    opened = { model: await loadModel(abs, scan, { parserId: parser.id, parserOptions: resolvedOptions }) };
  }
  const model = rebuildIndex(opened.model);
  const analyzeMs = performance.now() - parseAt;

  if (scan) scanStamps.set(model, new Map(scan.files.map(file => [file.rel, sourceStamp(file)])));
  // 首屏只需要调用关系；变量清单/数据流由 ensureAnalysis 按需构建。
  modelCacheKeys.set(model, key);
  // 选定的构建配置已经定好编译哪些文件，不划分车型，机种表自然没有用上，不必说明。
  const divides = !resolvedOptions.activeFiles && !resolvedOptions.strictCompileCommands;
  modelProjectDefs.set(model, divides && scan ? scan.defs.map(({ rel }) => rel) : []);
  const loadMs = Math.round(performance.now() - t0);
  model.elapsedMs = loadMs;
  if (scan) console.log(`[耗时] 文件清单 ${Math.round(scanMs)}ms / 缓存读取 ${Math.round(cacheReadMs)}ms / ${fromCache ? '索引重建' : '源码分析'} ${Math.round(analyzeMs)}ms${
    opened.extracted === undefined ? '' : ` / 重新提取 ${opened.extracted} 个文件`}${opened.threads > 1 ? `（${opened.threads} 线程）` : ''}`);
  // 落盘不影响结果，不让首屏等它。外部解析器重做一遍代价很高，仍等写完再继续。
  if (key && !fromCache && !model.warnings.length && !model._df?.failedFiles) {
    const saving = opened.bytes ? opened.stats.then(summary => store.saveOpenedModel(key, opened.bytes, summary))
      : store.putCachedModelAsync(key, model);
    const saved = saving.then(r => { if (!r.cached) console.log(`[缓存] 未缓存：${r.reason}`); })
      .catch(error => console.warn('[缓存] 解析缓存写入失败：', error.message));
    if (opened.bytes) trackWrite(Promise.all([saved, thread.closed]));
    else await saved;
  }
  // 没有补过手工节点和推断边时，统计可以直接沿用。
  const { _index: index } = model;
  const statsOf = async (current) => {
    const summary = current._index === index && await Promise.resolve(opened.stats).catch(() => null);
    return summary ? { ...summary, elapsedMs: loadMs } : stats(current);
  };
  return { model, fromCache, loadMs, statsOf };
}

const manualNodesKey = (projectId) => `manual.nodes.${projectId}`;

function sanitizeManualFile(raw) {
  const s = String(raw || '').replace(/\\/g, '/').trim().replace(/^\/+/, '');
  if (!s || s.length > 512 || /[\x00-\x1f]/.test(s)) return '';
  if (s.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return '';
  return s;
}

function sanitizeManualName(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 160 || s.includes('::') || /[\x00-\x1f]/.test(s)) return '';
  return s;
}

function loadManualNodes(projectId) {
  const raw = store.getSetting(manualNodesKey(projectId), []);
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const kind = item.kind === 'var' ? 'var' : item.kind === 'fn' ? 'fn' : null;
    const file = sanitizeManualFile(item.file);
    const name = sanitizeManualName(item.name);
    if (!kind || !file || !name) continue;
    const id = kind === 'var' ? `var::${file}::${name}` : `${file}::${name}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      kind,
      file,
      name,
      typeText: kind === 'var' ? String(item.typeText || '').trim().slice(0, 120) : '',
    });
  }
  return out;
}

function saveManualNodes(projectId, list) {
  store.setSetting(manualNodesKey(projectId), list);
}

function toManualModelNode(item) {
  if (item.kind === 'var') {
    return {
      id: item.id,
      kind: 'var',
      name: item.name,
      file: item.file,
      line: 0,
      typeText: item.typeText || '',
      isStatic: true,
      isConst: false,
      manual: true,
      params: [],
    };
  }
  return {
    id: item.id,
    kind: 'fn',
    name: item.name,
    file: item.file,
    line: 0,
    isStatic: false,
    manual: true,
    params: [],
    calls: [],
    varAccess: [],
  };
}

function injectManualNodeIntoModel(model, item) {
  if (!model || model._index?.byId?.has(item.id) || model._df?.byId?.has(item.id)) return null;
  const node = toManualModelNode(item);
  if (!model.files.some((f) => f.rel === item.file)) {
    model.files.push({ rel: item.file, isHeader: /\.h$/i.test(item.file), bytes: 0, manual: true });
  }
  if (item.kind === 'var') {
    model.variables = model.variables || [];
    model.variables.push(node);
    if (model._df) {
      model._df.defs.push(node);
      model._df.byId.set(node.id, node);
    }
  } else {
    model.functions = model.functions || [];
    model.functions.push(node);
  }
  return node;
}

function applyManualNodes(model, projectId, list = loadManualNodes(projectId)) {
  if (!model) return;
  const hadManual = Boolean(
    model.functions?.some((n) => n.manual) ||
    model.variables?.some((v) => v.manual) ||
    model.files?.some((f) => f.manual)
  );
  if (!list.length && !hadManual) return;
  if (hadManual) {
    model.functions = (model.functions || []).filter((n) => !n.manual);
    model.variables = (model.variables || []).filter((v) => !v.manual);
    model.files = (model.files || []).filter((f) => !f.manual);
    if (model._df) {
      model._df.defs = (model._df.defs || []).filter((d) => !d.manual);
      for (const [k, d] of [...(model._df.byId || [])]) {
        if (d?.manual) model._df.byId.delete(k);
      }
    }
    rebuildIndex(model);
  }
  let injected = false;
  for (const item of list) {
    if (injectManualNodeIntoModel(model, item)) injected = true;
  }
  if (injected) rebuildIndex(model);
}

const inferredEdgesKey = (projectId) => `inferred.edges.${projectId}`;

function loadInferredEdges(projectId) {
  const raw = store.getSetting(inferredEdgesKey(projectId), []);
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const from = typeof item.from === 'string' ? item.from.trim() : '';
    const to = typeof item.to === 'string' ? item.to.trim() : '';
    if (!from || !to || from === to) continue;
    const line = Number.isInteger(item.line) && item.line >= 0 ? item.line : 0;
    const via = typeof item.via === 'string' ? item.via.trim().slice(0, 120) : '';
    const reason = typeof item.reason === 'string' ? item.reason.trim().slice(0, 240) : '';
    const k = `${from}|${to}|${line}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ from, to, line, via, reason });
  }
  return out;
}

function saveInferredEdges(projectId, list) {
  if (!isDeepStrictEqual(list, loadInferredEdges(projectId))) canvasEditRevision++;
  store.setSetting(inferredEdgesKey(projectId), list);
}

function applyInferredEdges(model, projectId, list = loadInferredEdges(projectId)) {
  if (!model) return;
  const hadInferred = model.edges.some(e => e.inferred);
  if (!list.length && !hadInferred) return;
  let edges = hadInferred ? model.edges.filter(e => !e.inferred) : model.edges;
  const byId = model._index?.byId;
  const existingKeys = new Set(edges.map(e => `${e.from}|${e.to}|${e.line || 0}`));
  for (const item of list) {
    const fromNode = byId?.get(item.from);
    const toNode = byId?.get(item.to);
    if (!fromNode || !toNode) continue;
    const key = `${item.from}|${item.to}|${item.line || 0}`;
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    // 源码连线索引以边数组为键，补边时换用新数组。
    if (edges === model.edges) edges = [...edges];
    edges.push({
      from: item.from,
      to: item.to,
      callee: toNode.name || item.to.split('::').pop(),
      kind: 'fnptr',
      line: item.line || 0,
      via: item.via || 'AI 核实间接调用',
      ...(item.reason ? { reason: item.reason } : {}),
      inferred: true,
    });
  }
  if (edges !== model.edges) {
    model.edges = edges;
    rebuildIndex(model);
  }
}

// ---- 流程图持久化缓存 + 有变更函数默认预加载保存 ----
const FLOWCHART_CACHE_MAX = 40;
const flowchartMemCache = new Map(); // projectId -> Map<entryKey, { hash, savedAt, data }>
const gitBeforeSnapshotByProject = new Map(); // projectId -> { beforeModel, beforePath }

function loadProjectFlowchartCache(projectId) {
  let mem = flowchartMemCache.get(projectId);
  if (!mem) {
    mem = new Map();
    const saved = store.getSetting(`flowchart.cache.${projectId}`, {});
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [k, v] of Object.entries(saved)) {
        if (v && typeof v === 'object' && typeof v.hash === 'string' && v.data?.ok) {
          mem.set(k, v);
        }
      }
    }
    flowchartMemCache.set(projectId, mem);
  }
  return mem;
}

function saveProjectFlowchartCache(projectId, mem) {
  // 限制单工程缓存条数（按 savedAt 保留最新 N 条）
  if (mem.size > FLOWCHART_CACHE_MAX) {
    const entries = [...mem.entries()].sort((a, b) => (b[1].savedAt || 0) - (a[1].savedAt || 0)).slice(0, FLOWCHART_CACHE_MAX);
    mem.clear();
    for (const [k, v] of entries) mem.set(k, v);
  }
  const obj = Object.fromEntries(mem.entries());
  try {
    store.setSetting(`flowchart.cache.${projectId}`, obj);
  } catch (err) {
    console.warn('[流程图缓存] 写入失败：', err.message);
  }
}

/** 仅读取单个文件在 Git HEAD 下的源码，用于普通模式下对已修改函数做逐块流程图差分（避免全库重解析）。 */
async function readGitHeadFileText(projectRoot, relFile) {
  if (!projectRoot || !relFile || relFile.includes('..')) return null;
  const bytes = await readHeadFile(projectRoot, String(relFile).replace(/\\/g, '/').replace(/^\/+/, ''));
  return bytes && decodeSource(bytes);
}

async function getOrBuildFlowchart(projectId, model, fn, opts = {}) {
  const { version = 'after', expandMacros = false, fnChange = 'existing', otherModel = null, otherFn = null,
    persist = true, signal, ...flowOptions } = opts;
  const entryKey = `${fn.id}|${version}|${expandMacros ? 1 : 0}`;
  const cache = loadProjectFlowchartCache(projectId);
  let hit;
  const { hash, data } = await analysisJob('flowchart', state => {
    const previous = state.indexes || [];
    const models = [model, otherFn ? otherModel : null].map((item, i) => {
      if (!item) return null;
      if (previous[i]?.deref() === item._index) return undefined;
      const { root, parserId, files, includes, functions, externals, edges, headerSymbols, variants,
        externalHeaders, buildDefines, macroArgs, compilationUnits, pruneInactive, includeDirs,
        includeOptions, forcedIncludes, macroIncludes, languageStandard, workingDirectory, _sourceFiles, _sourceBuffers } = item;
      return analysisModel({ root, parserId, files, includes, functions, externals, edges, headerSymbols, variants,
        externalHeaders, buildDefines, macroArgs, compilationUnits, pruneInactive, includeDirs,
        includeOptions, forcedIncludes, macroIncludes, languageStandard, workingDirectory, _sourceFiles, _sourceBuffers });
    });
    state.indexes = [model, otherFn ? otherModel : null].map(item => item && new WeakRef(item._index));
    hit = cache.get(entryKey);
    return { models, id: fn.id, opts: { version, expandMacros, fnChange, ...flowOptions }, cachedHash: hit?.hash };
  }, { signal });
  if (!data) return { ...hit.data, fn: { ...hit.data.fn, hasBefore: !!opts.hasBefore, hasAfter: !!opts.hasAfter }, cached: true };
  cache.set(entryKey, { hash, savedAt: Date.now(), data });
  if (persist) saveProjectFlowchartCache(projectId, cache);
  return data;
}

function prewarmChangedFlowcharts(projectId, model, fnEntries, beforeModel = null, beforeSourceRoot = null, sourceRoot) {
  if (!projectId || !model || !Array.isArray(fnEntries) || !fnEntries.length) return;
  if (beforeModel && !COMPARISON && PROJECT?.id === projectId) {
    gitBeforeSnapshotByProject.clear();
    gitBeforeSnapshotByProject.set(projectId, { beforeModel, beforePath: beforeSourceRoot || null });
  }
  const list = fnEntries.slice(0, 25);
  setImmediate(async () => {
    let dirty = false;
    for (const item of list) {
      if (switching || PROJECT?.id !== projectId || (COMPARISON?.afterModel || MODEL) !== model) break;
      const fn = model._index?.byId?.get(item.id);
      if (!isFlowchartFunction(fn)) continue;
      const otherFn = beforeModel?._index?.byId?.get(item.id) || null;
      try {
        const result = await getOrBuildFlowchart(projectId, model, fn, {
          version: 'after',
          expandMacros: false,
          hasBefore: isFlowchartFunction(otherFn),
          hasAfter: true,
          fnChange: item.change || 'modified',
          otherModel: otherFn ? beforeModel : null,
          otherFn,
          otherSourceRoot: beforeSourceRoot || undefined,
          sourceRoot,
          persist: false,
        });
        dirty ||= !result.cached;
      } catch {
        /* 单个函数预生成失败不影响主流程 */
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (dirty) saveProjectFlowchartCache(projectId, loadProjectFlowchartCache(projectId));
  });
}

function manualNodesMap(list) {
  return Object.fromEntries((list || []).map((item) => [item.id, item]));
}

function variableConflicts(model, { id, file, name }) {
  const get = (key) => model._df?.byId?.get(key) ?? model._index?.byId?.get(key);
  return [get(id), get(`var::${name}`), ...(model.variables || []).filter((v) =>
    v.name === name && (v.file === file || !v.isStatic))].filter(Boolean);
}

/** 将已由同文件源码实现的规划变量及其存档绑定迁移到真实符号。 */
function reconcileManualVariables(model, projectId, list, savedPage) {
  const bindings = new Map();
  for (const item of list) {
    if (item.kind !== 'var') continue;
    const implementation = variableConflicts(model, item).find((v) =>
      !v.manual && !v.isExtern && v.file === item.file);
    if (implementation) bindings.set(item.id, implementation.id);
  }
  if (!bindings.size) return { list, page: savedPage };

  const nodeId = (id) => bindings.get(id) ?? id;
  const nodeIds = (ids) => [...new Set(ids.map(nodeId))];
  const edgeId = (id) => {
    const match = /^(.+?)->(.+?)(:-?\d+)?$/.exec(id);
    return match ? `${nodeId(match[1])}->${nodeId(match[2])}${match[3] || ''}` : id;
  };
  const remapKeys = (entries, idFor) => {
    const result = new Map();
    for (const [key, data] of Object.entries(entries || {})) {
      const id = idFor(key);
      if (id === key) continue;
      result.set(id, data);
    }
    for (const [key, data] of Object.entries(entries || {})) {
      if (idFor(key) !== key) continue;
      const old = result.get(key);
      result.set(key, isPlainObject(old) && isPlainObject(data) ? { ...old, ...data } : data);
    }
    return Object.fromEntries(result);
  };
  const remapPage = (page) => page && {
    ...page,
    roots: nodeIds(page.roots || []),
    vars: nodeIds(page.vars || []),
    ...(page.hiddenVars && { hiddenVars: nodeIds(page.hiddenVars) }),
    ...(page.memberIds && { memberIds: nodeIds(page.memberIds) }),
    ...(page.expansions && { expansions: normalizeExpansions(page.expansions.map((scope) =>
      ({ ...scope, root: nodeId(scope.root), ...(scope.taskTargets && { taskTargets: nodeIds(scope.taskTargets) }) }))) }),
    ...(page.selected && { selected: nodeId(page.selected) }),
    ...(page.selectedEdge && { selectedEdge: edgeId(page.selectedEdge) }),
  };

  const live = store.loadOverlay(projectId);
  const layout = new Map();
  const slots = Object.entries(live.layout).map(([key, slot]) => {
    const mode = key.lastIndexOf('::');
    const roots = nodeIds(key.slice(0, mode).split('+')).join('+');
    return { key, id: roots + key.slice(mode), slot };
  });
  for (const { id, slot } of [...slots.filter((entry) => entry.id !== entry.key),
    ...slots.filter((entry) => entry.id === entry.key)]) {
    const prior = layout.get(id);
    const edges = new Map();
    for (const edge of [...(prior?.manual || []), ...(slot.manual || [])]) {
      const from = nodeId(edge.from), to = nodeId(edge.to);
      if (from !== to) edges.set(edgeKeyOf({ from, to, line: 0 }), { from, to });
    }
    layout.set(id, {
      nodes: { ...prior?.nodes, ...remapKeys(slot.nodes, nodeId) },
      edges: { ...prior?.edges, ...remapKeys(slot.edges, edgeId) },
      manual: [...edges.values()],
    });
  }
  const next = {
    ...live,
    nodes: remapKeys(live.nodes, nodeId),
    edges: remapKeys(live.edges, edgeId),
    deleted: {
      nodes: remapKeys(live.deleted.nodes, nodeId),
      edges: remapKeys(live.deleted.edges, edgeId),
    },
    layout: Object.fromEntries(layout),
  };
  const remaining = list.filter((item) => !bindings.has(item.id));
  store.replaceOverlay(projectId, next);
  saveManualNodes(projectId, remaining);
  const page = rewriteScopes(projectId, savedPage, remapPage);
  return { list: remaining, page, overlay: { ...next, manualNodes: manualNodesMap(remaining) } };
}

/** 标识改写之后，书签、没保存的草稿和最近的画布一起换成新标识。返回换好的画布，由调用方保存。 */
function rewriteScopes(projectId, savedPage, remapPage) {
  // 改写后的画布以服务端为准，不再算哪个窗口的
  let page = savedPage && { ...remapPage(savedPage), owner: null };
  const moved = new Map();
  for (const bookmark of store.listBookmarks(projectId)) {
    const updated = remapPage(bookmark);
    if (JSON.stringify(updated) === JSON.stringify(bookmark)) continue;
    moved.set(bookmark.id, { from: bookmark.revision, to: store.saveBookmark(projectId, updated).bookmark.revision });
  }
  // 书签因改写标识升了版本，不是谁改了范围。画布和草稿的依据跟着走，保存过的范围由页面按新书签补上。
  const follow = (id, revision) => (moved.get(id)?.from === revision ? moved.get(id).to : null);
  const bound = page?.activeBookmark, revision = bound && follow(bound.id, bound.revision);
  if (revision) page = { ...page, activeBookmark: { id: bound.id, name: bound.name, revision } };
  for (const draft of store.listDrafts(projectId)) {
    const base = follow(draft.bookmarkId, draft.baseRevision);
    store.saveDraft(projectId, { ...draft, scope: remapPage(draft.scope), ...(base && { baseRevision: base, baseFingerprint: null }) });
  }
  return page;
}

const variantSignatureKey = projectId => 'variants.ids.' + projectId;
const variantSignature = model => JSON.stringify(model.variants?.dimensions.map(({ id, values, entries }) => [id, values, entries]) ?? null);
const usesVariants = (text, model) => !variantsOf(model).none || text.includes('var::@');

/** 车型划分变化后，存档里 var::名字 这类 id 需要改到各车型的变量上；只有真的引用了变量才分析。 */
async function prepareVariableIds(model, projectId, { force = false } = {}) {
  const saved = store.getSetting(variantSignatureKey(projectId), 'null');
  if (model.source === 'dot' || (!force && saved === variantSignature(model))) return null;
  const read = () => ({ overlay: store.loadOverlay(projectId), page: store.getSetting('ui.last-view.' + projectId), bookmarks: store.listBookmarks(projectId), drafts: store.listDrafts(projectId) });
  const text = JSON.stringify(read());
  if (!usesVariants(text, model) || !hasStaleVariables(text, model)) return { signature: variantSignature(model) };
  await ensureAnalysis(model);
  return { signature: variantSignature(model), read };
}

/** 在事务里写回改过的 id，并在时间轴留一份全量状态，之后的回放从它继续。 */
function migrateVariableIds(model, projectId, prepared) {
  if (!prepared) return;
  store.setSetting(variantSignatureKey(projectId), prepared.signature);
  if (!prepared.read) return;
  const before = prepared.read(), remap = variableRemapper(model), overlay = remap.overlay(before.overlay);
  if (isDeepStrictEqual({ overlay, page: remap.page(before.page), bookmarks: before.bookmarks.map(remap.page),
    drafts: before.drafts.map(draft => ({ ...draft, scope: remap.page(draft.scope) })) }, before)) return;
  store.replaceOverlay(projectId, overlay);
  const page = rewriteScopes(projectId, before.page, remap.page);
  if (page) store.setSetting('ui.last-view.' + projectId, page);
  store.appendEvent(projectId, { op: 'variable.rebind', actor: 'system', target: 'variants',
    after: { ...overlay, manualNodes: manualNodesMap(loadManualNodes(projectId)), ...(page && { view: viewSnapshot(page) }) } });
}

/** 时间轴里的旧快照保持原样，读取时换成当前的变量 id。 */
async function historyAt(at, model = MODEL) {
  const history = { overlay: store.overlayAt(PROJECT.id, at), view: store.viewAt(PROJECT.id, at) };
  const text = JSON.stringify(history);
  if (model.source === 'dot' || !usesVariants(text, model) || !hasStaleVariables(text, model)) return history;
  await ensureAnalysis(model);
  const remap = variableRemapper(model);
  return { overlay: { ...history.overlay, ...remap.overlay(history.overlay) }, view: remap.page(history.view) };
}

/** 加载完成后整体切换会话，工程标注仍以 project_id 为准。 */
async function openTarget(targetPath, { first = false, selection, refreshCurrent, onProgress } = {}) {
  const abs = path.resolve(targetPath);
  const entry = await fs.promises.stat(abs).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!entry) throw new Error(`路径不存在：${abs}`);
  const isFile = entry.isFile();
  const label = path.basename(isFile ? path.dirname(abs) : abs) || abs;
  const parserId = selection?.parserId ?? configuredParser();
  console.log(`[加载] ${abs}`);
  let loaded, fallback = null;
  try {
    loaded = await loadTargetModel(abs, isFile, parserId, selection?.parserOptions ?? parserOptionsFor(parserId, isFile ? path.dirname(abs) : abs), onProgress);
  } catch (error) {
    if (selection || parserId === 'builtin' || (isFile && /\.(dot|gv)$/i.test(abs))) throw error;
    fallback = `${parserId} 加载失败，已回退到内置快速解析：${error.message}`;
    console.warn(`[解析器] ${fallback}`);
    loaded = await loadTargetModel(abs, isFile, 'builtin', parserOptionsFor('builtin', isFile ? path.dirname(abs) : abs), onProgress);
  }
  const { model, fromCache, loadMs, statsOf } = loaded;
  // 同工程刷新期间照常接受写入。先在局部构建模型，发布前再检查会话并读最新存档。
  if (refreshCurrent) {
    refreshCurrent();
    if (model.source !== 'dot' && loadManualNodes(PROJECT.id).some(item => item.kind === 'var')) {
      await ensureAnalysis(model);
      refreshCurrent();
    }
  }
  const variableIds = refreshCurrent ? await prepareVariableIds(model, PROJECT.id) : null;
  refreshCurrent?.();
  const project = store.upsertProject({
    path: abs,
    name: label,
    fingerprint: fingerprintFiles(model.files),
  });
  if (first) migrateLegacy(project);

  const list = loadManualNodes(project.id);
  if (!refreshCurrent && model.source !== 'dot' && list.some((item) => item.kind === 'var')) await ensureAnalysis(model);
  const pageKey = 'ui.last-view.' + project.id;
  const preparedIds = refreshCurrent ? variableIds : await prepareVariableIds(model, project.id);
  const reconciled = store.transaction(() => {
    migrateVariableIds(model, project.id, preparedIds);
    const savedPage = store.getSetting(pageKey);
    const result = reconcileManualVariables(model, project.id, list, savedPage);
    if (result.overlay) {
      if (result.page) store.setSetting(pageKey, result.page);
      store.appendEvent(project.id, {
        op: 'manual.variable.bind', actor: 'system',
        after: { ...result.overlay, ...(result.page && { view: viewSnapshot(result.page) }) },
        ctx: canvasCtx(result.page),
      });
    }
    return result;
  });
  applyManualNodes(model, project.id, reconciled.list);
  applyInferredEdges(model, project.id);
  const ov = store.loadOverlay(project.id);
  ov.deleted = ov.deleted || { nodes: {}, edges: {} };
  ov.deleted.nodes = ov.deleted.nodes || {};
  ov.deleted.edges = ov.deleted.edges || {};

  if (selection) store.transaction(() => {
    store.setSetting('parser.active', selection.parserId);
    if (selection.saveBuildConfig) {
      const cfg = selection.saveBuildConfig;
      if (cfg.clangBin !== undefined) store.setSetting(clangBinKey, cfg.clangBin || '');
      if (cfg.buildProfileId !== undefined) store.setSetting(buildProfileKey(model.root), cfg.buildProfileId || null);
      if (cfg.strictCompileCommands !== undefined) store.setSetting(strictCompileCommandsKey(model.root), Boolean(cfg.strictCompileCommands));
      if (cfg.compileCommandsPath !== undefined) store.setSetting(compileCommandsKey(model.root), cfg.compileCommandsPath || null);
      if (cfg.dispatchPolicy !== undefined) store.setSetting(dispatchPolicyKey(model.root), cfg.dispatchPolicy === 'strict' ? 'strict' : 'expand');
    } else if (selection.parserId === 'clang-ast') {
      store.setSetting(compileCommandsKey(model.root), selection.parserOptions.compileCommandsPath);
    }
  });
  if (!refreshCurrent) sessionRevision++;
  root = abs;
  ROOT_LABEL = project.name;
  MODEL = model;
  parserFallback = fallback;
  S = null;
  if (PROJECT?.id !== project.id) gitBeforeSnapshotByProject.clear();
  PROJECT = project;
  COMPARISON = null;
  overlay = ov;
  if (!refreshCurrent) pageState = null;
  else if (!reviewingPage(pageState)) pageState = reconciled.page;

  // 已有数据但还没钉过起点时，补一条 baseline：
  // 没有它，时间轴只能从空状态开始回放，迁移/导入之前的数据就找不回来了
  if (!store.hasAnchor(project.id)) {
    store.appendEvent(project.id, { op: 'baseline', target: 'open', after: { ...ov, manualNodes: manualNodesMap(reconciled.list) }, actor: 'system' });
  }

  statsPending = statsOf(model).then((st) => {
    if (MODEL === model) S ??= st;
    console.log(
      `[就绪] 文件 ${st.files} / 函数 ${st.functions} / 边 ${st.edges} / 宏 ${st.macros} / 耗时 ${loadMs}ms${
        fromCache ? '（解析缓存）' : ''
      }`
    );
    return st;
  });
  console.log(`[存储] ${store.file} · 工程 #${project.id} ${project.isNew ? '(新建)' : ''}`);
  // Git 监听异步安装，不阻塞切换工程接口返回；同时后台预热已有变更标记的函数流程图
  if (refreshCurrent) return { project, stats: await statsPending };
  void startGitWatch(abs, project.id);
  const prewarmEntries = Object.entries(ov.nodes || {})
    .filter(([, data]) => data && ['modified', 'added'].includes(data.change))
    .map(([id, data]) => ({ id, change: data.change }));
  if (prewarmEntries.length) prewarmChangedFlowcharts(project.id, model, prewarmEntries);
  return { project, stats: first ? null : await statsPending };
}

let liveRefresh;
function refreshLiveProject() {
  const revision = sessionRevision;
  if (liveRefresh?.revision === revision) return liveRefresh.pending;
  const refresh = { revision };
  liveRefresh = refresh;
  refresh.pending = openTarget(root, { refreshCurrent() {
    if (switching || sessionRevision !== revision) throw new Error('工程或比较会话已切换，请重试');
  } }).then(result => {
    comparisonPreview = null;
    return result;
  }).finally(() => {
    if (liveRefresh === refresh) liveRefresh = null;
  });
  return refresh.pending;
}

/** 重新从库里载入 overlay 到内存镜像（清理孤儿标注后用） */
function reloadOverlay() {
  const ov = store.loadOverlay(PROJECT.id);
  ov.deleted = ov.deleted || { nodes: {}, edges: {} };
  ov.deleted.nodes = ov.deleted.nodes || {};
  ov.deleted.edges = ov.deleted.edges || {};
  overlay = ov;
  return ov;
}

/**
 * 找出库里指向「已经不存在的函数 / 连线」的条目。
 * 判定规则在 core/orphans.js，那边能直接拿真实模型写单测。
 */
async function collectOrphans() {
  const model = MODEL;
  const project = PROJECT;
  const comparison = COMPARISON;
  if (switching) return null;
  // 先读库里是否有可检查目标：空库直接返回，避免打开工程面板时对即将离开的旧工程做全量数据流分析。
  const targets = store.listAllTargets(project.id);
  if (!targets.annotations.length && !targets.deleted.length && !targets.layouts.length) {
    return { annotations: [], deleted: [], layoutSlots: [], layoutNodes: [] };
  }
  const needsCAnalysis = !comparison && model.source !== 'dot';
  if (needsCAnalysis) await ensureAnalysis(model);
  if (switching || model !== MODEL || project !== PROJECT || comparison !== COMPARISON) return null;
  if (needsCAnalysis && model._df?.failedFiles) throw new Error('变量索引不完整，无法安全清理标注；请检查源码读取或解析错误，重新打开工程后重试');
  return collectOrphansOf(model, targets);
}

/** 只取 patch 里涉及到的键，事件里存增量而不是全量，避免时间轴被坐标淹没 */
const pickKeys = (obj, keys) => {
  const out = {};
  for (const k of keys) out[k] = obj && Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : null;
  return out;
};




/** 与前端 edgeKey 保持一致 */
const edgeKeyOf = (e) => `${e.from}->${e.to}:${e.line}`;

const ANNOTATION_OPS = new Set(['node.annotate', 'edge.annotate']);
const hasAnnotationValue = (value) => Array.isArray(value) ? value.length > 0 :
  typeof value === 'string' ? value.trim().length > 0 : value != null;

const stringArray = (value) => Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [];

function variablesOnPaths(result, paths) {
  const ids = new Set(paths.flatMap(p => p.edges.map(e => e.variable)));
  return result.nodes.filter(n => n.kind === 'var' && ids.has(n.id));
}

function viewSnapshot(view) {
  const groupMode = resolveGroupMode(view.groupMode, view.group);
  return {
    roots: stringArray(view.roots),
    expansions: normalizeExpansions(view.expansions),
    ...positionFields(view.positions),
    ...omittedFields(view.omitted),
    ...memberFields(view.memberIds),
    up: Math.max(0, Number(view.up) || 0),
    down: Math.max(0, Number(view.down) || 0),
    group: usesGroups(groupMode), groupMode,
    vars: stringArray(view.vars),
    hiddenVars: stringArray(view.hiddenVars),
    empty: !!view.empty,
  };
}

const currentPage = () => !COMPARISON && (pageState && !reviewingPage(pageState) ? pageState : latestPage());

function currentViewSnapshot() {
  const page = currentPage();
  return page ? viewSnapshot(page) : undefined;
}

/** 事件里的画布属于哪个书签，恢复时据此绑定。标注等改动不算书签自己的历史，所以不用 bookmarkId。 */
const canvasCtx = (page) => (page?.activeBookmark ? { canvasBookmarkId: page.activeBookmark.id } : null);

const boundBookmark = (page) => (page?.activeBookmark ? store.getBookmark(PROJECT.id, page.activeBookmark.id) : null);
const bookmarkCtx = (bookmark) => (bookmark ? { bookmarkId: bookmark.id, bookmarkName: bookmark.name } : null);

function emptyCanvasView(groupMode = 'file') {
  return { nodes: [], edges: [], groups: [], containers: [], width: 480, height: 260,
    root: null, roots: [], expansions: [], empty: true, groupMode, projectId: PROJECT.id };
}

/** 从持久化状态比较，避免仅因 updatedAt 改变产生事件。调用方负责事务和广播。 */
function writeAnnotation(kind, target, patch, actor) {
  const { updatedAt, ...previous } = store.getAnnotation(PROJECT.id, kind, target);
  const next = { ...previous, ...patch };
  for (const key of Object.keys(next)) if (next[key] === null) delete next[key];
  if (isDeepStrictEqual(previous, next)) return null;
  // 完整标注只含短文本和标签。保留未改字段，便于区分部分清除和清空整条标注。
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  const annotation = store.setAnnotation(PROJECT.id, kind, target, patch);
  store.appendEvent(PROJECT.id, {
    op: `${kind}.annotate`, target, actor,
    before: pickKeys(previous, keys), after: { ...pickKeys(next, keys), view: currentViewSnapshot() },
    ctx: canvasCtx(currentPage()),
  });
  return annotation;
}

function timelineEvent({ before, after, ...event }, withPayload) {
  if (ANNOTATION_OPS.has(event.op)) {
    const brief = event.brief = {};
    const { view, ...data } = after || {};
    for (const key of ['note', 'tag', 'change', 'nameMode']) {
      if (hasAnnotationValue(data[key])) brief[key] = String(data[key]).slice(0, key === 'note' ? 80 : 40);
    }
    if (data.color) brief.color = 1;
    const labels = normalizeLabels(data.labels ?? data.label);
    if (Object.hasOwn(data, 'labels') || Object.hasOwn(data, 'label')) {
      brief.labels = labels.map((label) => label.text).filter(Boolean);
    }
    if (Object.values(before || {}).some(hasAnnotationValue) &&
        !Object.values(data).some(hasAnnotationValue)) brief.cleared = true;
  } else if (event.op === 'view.compose') {
    event.brief = { count: after?.count, roots: after?.rootCount, reason: after?.reason || '' };
  }
  return withPayload ? { ...event, before, after } : event;
}

const callRank = { direct: 3, macro: 2, fnptr: 1 };
const callLabelOrder = (text) => Number(/^コール順(\d+)$/.exec(text)?.[1]);
const mcpSourceEdgeIndexes = new WeakMap();

function indexSourceEdges(edges) {
  const exact = new Map();
  const pairs = new Map();
  for (const edge of edges) {
    const key = edgeKeyOf(edge);
    if (!exact.has(key)) exact.set(key, edge);
    const pair = `${edge.from}->${edge.to}`;
    // 普通画布将变量读写合并到行号 0；同时接受模型查询返回的真实行号。
    if (edge.kind === 'var') exact.set(pair + ':0', edge);
    const prev = pairs.get(pair);
    if (!prev || (callRank[edge.kind] ?? 0) > (callRank[prev.kind] ?? 0)) pairs.set(pair, edge);
  }
  return { exact, pairs, dispatch: multiTargetDispatchKeys(edges) };
}

function sourceEdgeIndex(model) {
  const edges = model.edges;
  // 数据流分析重建边数组时，新的引用会自动触发索引重建。
  if (!mcpSourceEdgeIndexes.has(edges)) {
    mcpSourceEdgeIndexes.set(edges, indexSourceEdges([...edges, ...(model.headerEdges || [])]));
  }
  return mcpSourceEdgeIndexes.get(edges);
}

function mcpEdgeIndex() {
  const source = sourceEdgeIndex(MODEL);
  const manual = new Map();
  for (const slot of Object.values(overlay.layout || {})) {
    for (const edge of slot?.manual || []) {
      if (!MODEL._index.byId.has(edge?.from) || !MODEL._index.byId.has(edge?.to)) continue;
      const entry = { from: edge.from, to: edge.to, line: 0, kind: 'manual' };
      manual.set(edgeKeyOf(entry), entry);
    }
  }
  const exact = key => source.exact.get(key) || manual.get(key);
  const notDeleted = (e) => e && !overlay.deleted.edges[canvasEdgeKey(e)] && !overlay.deleted.edges[edgeKeyOf(e)];
  const resolvePair = (pair) => {
    const candidate = source.pairs.get(pair);
    if (notDeleted(candidate)) return candidate;
    // 默认候选被删时，从源码边里找同端点未删的边
    const [from, to] = pair.split('->');
    const live = [...(MODEL.edges || []), ...(MODEL.headerEdges || [])]
      .find((e) => e.from === from && e.to === to && notDeleted(e));
    if (live) return live;
    const man = manual.get(`${pair}:0`);
    if (notDeleted(man)) return man;
    return candidate || man;
  };
  return { exact, resolve: key => exact(key) || resolvePair(key), dispatch: source.dispatch };
}

// 普通图上同一函数和变量之间只有一条读写线。沿用前端的键以兼容已保存的标注。
const canvasEdgeKey = edge => edge.kind === 'var' ? `${edge.from}->${edge.to}:0` : edgeKeyOf(edge);

function annotationEdgeKey(edges, edge, model) {
  const canvasKey = canvasEdgeKey(edge);
  if (edge.kind !== 'var' || edges?.[canvasKey]) return canvasKey;
  // 旧版 MCP 可能已经在真实行号保存备注和标签。读写都复用同一条记录。
  const source = edge.line === 0 ? sourceEdgeIndex(model).exact.get(canvasKey) : edge;
  const sourceKey = source && edgeKeyOf(source);
  return sourceKey && edges?.[sourceKey] ? sourceKey : canvasKey;
}

function normalizeAiLabel(raw) {
  if (!isPlainObject(raw) || !['task', 'call', 'conn', 'free'].includes(raw.preset)) {
    throw new Error('标签 preset 必须是 task / call / conn / free');
  }
  const { preset, order, note, num, id, dx, dy } = raw;
  if (preset !== 'free') {
    for (const key of ['border', 'color']) {
      const supplied = typeof raw[key] === 'string' ? raw[key].toUpperCase() : raw[key];
      if (supplied !== undefined && supplied !== LABEL_PRESETS[preset][key]) {
        throw new Error(`${preset} 标签的 ${key} 由预设决定，请省略自定义配色`);
      }
    }
  }
  let { text } = raw;
  if (text !== undefined && (typeof text !== 'string' || text.length > LABEL_MAX_TEXT)) {
    throw new Error(`标签文字最多 ${LABEL_MAX_TEXT} 字`);
  }
  if (note !== undefined && (typeof note !== 'string' || note.length > LABEL_NOTE_MAX)) {
    throw new Error(`标签依据最多 ${LABEL_NOTE_MAX} 字`);
  }
  if (preset === 'task' && !text?.trim()) throw new Error('TASK 标签需要非空文字');
  if (preset === 'free' && !text?.trim()) throw new Error('自由框标签需要非空文字');
  if (preset === 'call') {
    const textOrder = callLabelOrder(text?.trim());
    const n = order === undefined ? textOrder : order;
    if (!Number.isSafeInteger(n) || n <= 0 || (text !== undefined && textOrder !== n)) {
      throw new Error('调用顺序须为正整数 order 或 コール順N 文字，两者并用时须一致');
    }
    text = `コール順${n}`;
  }
  // 复用预设配色，保留原有的标签标识和位置；コール順（call）和自由框（free）标签不附带注释说明。
  const cleanNote = preset === 'call' || preset === 'free' ? undefined : note;
  const style = preset === 'free'
    ? {
        ...(raw.border !== undefined ? { border: raw.border } : {}),
        ...(raw.color !== undefined ? { color: raw.color } : {}),
      }
    : {};
  return { preset, text, ...style, ...(cleanNote === undefined ? {} : { note: cleanNote }), ...(num === undefined ? {} : { num }), id, dx, dy };
}

/** 同一处调用的几个候选，本来就是同一个顺序号。 */
const sameCallSite = (a, b) => isAlternative(a) && isAlternative(b) && a.siteId === b.siteId;

function checkAiCallOrders(index, updates, skipDispatch = false, scope = null) {
  const pending = new Map();
  for (const [key, labels] of updates) {
    const edge = index.exact(key);
    if (!edge || (skipDispatch && index.dispatch.has(key))) continue;
    for (const label of labels || []) {
      const order = callLabelOrder(label.text);
      if (!Number.isSafeInteger(order) || order < 1) continue;
      const id = JSON.stringify([edge.from, order]);
      if (pending.has(id) && !sameCallSite(pending.get(id), edge)) throw new Error(`${edge.from} 的 ${label.text} 重复`);
      pending.set(id, edge);
    }
  }
  if (!pending.size) return;
  for (const [key, annotation] of Object.entries(overlay.edges)) {
    if (updates.has(key)) continue;
    const edge = index.resolve(key);
    if (!edge || (skipDispatch && index.dispatch.has(edgeKeyOf(edge))) ||
        (edge.kind === 'var' && key !== annotationEdgeKey(overlay.edges, edge, MODEL)) ||
        updates.has(canvasEdgeKey(edge)) || overlay.deleted.edges[key] || overlay.deleted.edges[canvasEdgeKey(edge)] ||
        overlay.deleted.nodes[edge.from] || overlay.deleted.nodes[edge.to]) continue;
    const visible = scope?.callOrders.has(key);
    for (const label of scope?.callLabels.get(key) ?? normalizeLabels(annotation.labels ?? annotation.label)) {
      const claimed = pending.get(JSON.stringify([edge.from, callLabelOrder(label.text)]));
      // 画布外已保存的序号不占当前画布的号。无画布的源码标注仍按原规则校验。
      if (claimed && !visible && scope?.callOrders.has(edgeKeyOf(claimed))) continue;
      if (claimed && !sameCallSite(claimed, edge)) {
        throw new Error(`${edge.from} 的 ${label.text} 已用于 ${key}`);
      }
    }
  }
}

function getMcpChangeSnapshot(snapshotId) {
  if (COMPARISON && snapshotId === COMPARISON.id) return { id: COMPARISON.id, comparison: COMPARISON };
  const snapshot = readSnapshots.get(MODEL);
  if (snapshot && snapshot.id === snapshotId && snapshot.revision === sessionRevision) return snapshot;
  throw new Error('查询快照已失效，请重新调用 cg_changes');
}

async function readMcpChanges(q, req, { bypassMcpAccess = false, forceGit = false,
  sessionCurrent = () => currentSession(req) } = {}) {
  const query = readChangeQuery(q);
  const hasRefs = q.has('baseRef') || q.has('targetRef');
  let snapshot, requestId;
  if (!forceGit && (q.has('snapshotId') || COMPARISON)) {
    snapshot = getMcpChangeSnapshot(q.get('snapshotId') ?? COMPARISON.id);
    const git = snapshot.comparison.git;
    if ((hasRefs && (!git || ['baseRef', 'targetRef'].some(k => q.has(k) && q.get(k) !== git[k]))) ||
        (q.has('excludeCommits') && !isDeepStrictEqual(q.getAll('excludeCommits'), git?.excludeCommits))) {
      throw new Error('指定的 Git 引用与当前比较快照不符');
    }
  } else {
    requestId = ++latestSnapshotRequest;
    const model = MODEL;
    if (model.parserId === 'dot') throw new Error('Git 源码变更查询需要打开 C 工程');
    const projectPath = COMPARISON?.projectPath || model.root;
    const comparison = await compareGitProject(projectPath, {
      baseRef: q.get('baseRef') ?? undefined, targetRef: q.get('targetRef') ?? undefined,
      excludeCommits: q.getAll('excludeCommits'),
    }, { parserId: model.parserId, parserOptions: parserOptionsFor(model.parserId, projectPath), runComparison: compareProjects,
      allowEmptyRefresh: !!query.id, deferUnchangedAnalysis: true });
    if (!sessionCurrent() || MODEL !== model || (!bypassMcpAccess && mcpAccess() === 'off')) throw new Error('工程或访问权限已改变');
    if (requestId !== latestSnapshotRequest) throw new Error('较新的 Git 查询已开始，请使用最新查询的快照');
    snapshot = { id: randomUUID(), comparison, revision: sessionRevision,
      ...(bypassMcpAccess && q.has('keywords') && { keywords: q.getAll('keywords') }),
      ...(bypassMcpAccess && q.has('selectedFiles') && { selectedFiles: q.getAll('selectedFiles') }) };
  }
  if (query.id && snapshot.comparison.analyze) {
    // 空差分列表无需重建全图；只有随后查询函数上下文时才解析当时保存的源码。
    snapshot.pending ??= snapshot.comparison.analyze();
    try {
      const analyzed = await snapshot.pending;
      if (!sessionCurrent() || (!bypassMcpAccess && mcpAccess() === 'off')) throw new Error('工程或访问权限已改变');
      getMcpChangeSnapshot(snapshot.id);
      snapshot.comparison = analyzed;
    } finally { delete snapshot.pending; }
  }
  const result = changesPage(snapshot.comparison, query, activeWorlds);
  if (requestId !== undefined) readSnapshots.set(MODEL, snapshot);
  return { ok: true, source: !forceGit && COMPARISON ? 'active-comparison' : 'git', snapshotId: snapshot.id,
    comparisonId: !forceGit ? (COMPARISON?.id ?? null) : null, ...result };
}

function callEvidenceSides(model, comparison, ids = []) {
  const sides = comparison ? [['before', comparison.beforeModel], ['after', comparison.afterModel]] : [['current', model]];
  return sides.map(([version, side]) => [version, activeModel(side, ids.filter(id => side._index.byId.has(id)))]);
}

function isCallEvidence(edge) {
  return (CALL_KINDS.has(edge.kind) || edge.kind === 'manual') && !edge.headerReference && edge.resolution !== 'unresolved';
}

// 比较画布把同一条件下的多个调用点画为一条边。证据来自源版本，着色使用画布实际的键。
function evidenceEdgeKey(edge, version, comparison) {
  if (!comparison) return edgeKeyOf(edge);
  const visible = comparison.model._index.outAdj.get(edge.from)?.find(e => e.to === edge.to && e.kind !== 'var' &&
    e[version + 'Calls']?.some(call => call.line === edge.line && call.kind === edge.kind && call.cond === edge.cond));
  return edgeKeyOf(visible || edge);
}

function possibleCall(edge) {
  return edge.inferred || edge.ambiguous || edge.dynamicDispatch || (edge.kind === 'fnptr' && edge.resolution !== 'exact');
}

function taskCallEvidence(model, id, limit) {
  const { upstreamTasks, upstreamChains } = traceToTasks(model, id, { limit, worlds: activeWorlds(model) });
  return new Map(upstreamTasks.map((task, i) => [task.id, {
    name: task.name, possible: upstreamChains[i].edges.some(possibleCall),
  }]));
}

function shortestCallPath(model, from, to, version, comparison) {
  if (overlay.deleted.nodes[from] || overlay.deleted.nodes[to]) return null;
  // 与子图同一口径：一条路径上的函数必须能同时出现在一次构建里。
  const walk = variantWalk(model), queue = [{ id: from, path: [from], possible: false, worlds: walk.start(from) }];
  const deletedEdges = Object.keys(overlay.deleted.edges).length > 0;
  for (let i = 0; i < queue.length; i++) {
    const { id, path, possible, worlds } = queue[i];
    if (path.length > 5) continue;
    for (const edge of model._index.outAdj.get(id) || []) {
      if (!isCallEvidence(edge) || overlay.deleted.nodes[edge.to] ||
          (deletedEdges && overlay.deleted.edges[evidenceEdgeKey(edge, version, comparison)])) continue;
      const onward = walk.next(worlds, edge, edge.to);
      if (!onward) continue;
      const next = { id: edge.to, path: [...path, edge.to], possible: Boolean(possible || possibleCall(edge)), worlds: onward };
      if (edge.to === to) return next;
      queue.push(next);
    }
  }
  return null;
}

// 比较的合并图含两个版本的边；在一个确定版本内回溯，防止拼出从未存在的路径。
function traceContext(id, version = null) {
  if (version != null && (!COMPARISON || !['before', 'after'].includes(version))) {
    throw new Error('version 仅在比较模式下可选 before 或 after');
  }
  if (!COMPARISON) return { model: MODEL, traceVersion: 'current' };
  const deleted = !COMPARISON.afterModel._index.byId.has(id) && COMPARISON.beforeModel._index.byId.has(id);
  const traceVersion = version ?? (deleted ? 'before' : 'after');
  return { model: COMPARISON[traceVersion + 'Model'], traceVersion };
}

const checkedSourcePaths = new WeakMap();
// 校验过的真实路径后来被换成链接时拒绝打开，不跟随到工程之外。
const READ_NO_FOLLOW = { flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) };
async function readIndexedSourceBytes(model, file, comparison, { bulk = false } = {}) {
  const source = await model._sourceBuffers?.getAsync(file);
  if (source) return source;
  // 全文检索会反复读取全部文件，边界检查每个文件只做一次；读单个文件时每次都查。
  if (!checkedSourcePaths.has(model)) checkedSourcePaths.set(model, new Map());
  const checked = checkedSourcePaths.get(model);
  if (bulk && checked.has(file)) return fs.promises.readFile(checked.get(file), READ_NO_FOLLOW);
  if (!checked.has('')) checked.set('', await fs.promises.realpath(model.root));
  const realRoot = checked.get('');
  const realFile = await fs.promises.realpath(model._sourceFiles?.get(file) ?? path.join(realRoot, file));
  const roots = [realRoot, comparison?.beforePath, comparison?.afterPath].filter(Boolean);
  const withinRoots = roots.some(root => {
    const rel = path.relative(root, realFile);
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  });
  if (!withinRoots || !(await fs.promises.stat(realFile)).isFile()) {
    throw new Error('源码文件必须位于当前工程或对照目录内');
  }
  checked.set(file, realFile);
  return fs.promises.readFile(realFile, READ_NO_FOLLOW);
}

async function readMcpSource(q, { analysisWait } = {}) {
  const id = q.get('id');
  if (q.has('id') === ['file', 'startLine', 'endLine'].some((key) => q.has(key))) {
    throw new Error('请传函数 id，或同时传 file、startLine、endLine');
  }
  const comparison = COMPARISON;
  const activeModel = MODEL;
  const { model, traceVersion } = traceContext(id, q.get('version'));
  const fn = id ? model._index.byId.get(id) : null;
  if (q.has('id') && (!fn?.endLine || fn.external || fn.kind === 'var')) {
    throw new Error(`无法找到函数源码：${id}`);
  }
  const file = fn?.file ?? q.get('file');
  let startLine = fn?.line ?? Number(q.get('startLine'));
  let requestedEndLine = fn?.endLine ?? Number(q.get('endLine'));
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(requestedEndLine) ||
      startLine < 1 || requestedEndLine < startLine) {
    throw new Error('行范围需要 1 起始的整数，且 endLine 不小于 startLine');
  }
  if (!model.files?.some((entry) => entry.rel === file)) {
    throw new Error('只允许读取当前工程内已索引的源码相对路径');
  }
  // A scoped Git link must resolve from the captured snapshot, including for worktree comparisons.
  const source = comparison?.git && q.has('comparisonId')
    ? await model._sourceBuffers?.getAsync(file) : await readIndexedSourceBytes(model, file, comparison);
  if (!source) throw new Error('比较快照中没有此文件的源码');
  const decoder = sourceDecoder(source, q.get('encoding') ?? 'auto', { fatal: true });
  let decoded;
  try { decoded = decoder.decode(source.subarray(decoder.bomLength)); }
  catch { throw new Error(`${file} 含无效的 ${decoder.encoding} 字节，请核对原文件编码`); }
  const lines = decoded.split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') lines.pop();
  // 扫描后改过的文件不能再用扫描时的行号，否则会把别的函数当成这个函数。
  const edited = Boolean(fn && !comparison) && await changedSinceScan(model, file);
  if (edited) {
    const now = outlineFunctions(decoded, file).get(fn.name);
    if (!now) throw new Error(`${file} 在扫描后改过，当前文件里找不到 ${fn.name}。请重新加载工程后再查`);
    startLine = now.line;
    requestedEndLine = now.endLine;
  }
  if (startLine > lines.length) throw new Error('起始行超出源码文件范围');
  const endLine = Math.min(requestedEndLine, startLine + 249, lines.length);
  if (fn && !comparison) await (analysisWait ? analysisWithin(model, analysisWait).catch(() => {}) : ensureAnalysis(model));
  if (switching || COMPARISON !== comparison || activeModel !== MODEL) {
    throw new Error('工程已切换，请重新调用');
  }
  return {
    ok: true, id: fn?.id ?? null, name: fn?.name ?? null, file, startLine, endLine,
    requestedEndLine, truncated: endLine < requestedEndLine, sourceEncoding: decoder.encoding,
    totalLines: lines.length,
    source: lines.slice(startLine - 1, endLine).join('\n'),
    taskPeriods: fn ? periodsWithin(model, taskPeriods(model).get(id) || [], activeWorlds(model)) : [],
    traceVersion, ...(fn ? traceToTasks(model, id, { worlds: activeWorlds(model) }) : {}),
    calls: fn ? (model._index.outAdj.get(id) || []).filter((edge) => edge.kind !== 'var')
      .map((edge) => ({ ...edge, edgeKey: edgeKeyOf(edge) })) : [],
    varAccess: fn?.varAccess || [],
    ...(edited && { editedAfterScan: true }),
  };
}

/** 关系清单里不列用户移除了的节点，也不列没有调用证据的边和「这个车型没有定义」的占位。 */
const shownRelations = (model = MODEL) => ({ worlds: activeWorlds(model), hidden: node => Boolean(!COMPARISON && overlay.deleted.nodes[node]), isCall: edge => isCallEvidence(edge) && !edge.absent });

/** 首次变量分析尚未完成，此时查不到变量不等于没有。 */
const variablesMissing = () => !COMPARISON && !MODEL._df && MODEL.source !== 'dot';

const SOURCE_VIEW_LINES = 400;
/**
 * 助手回答里点开的源码：带未提交的旧行和所在函数。
 * 只读当前工程已索引的文件，与外部程序的访问级别无关，所以不走 /api/source。
 */
/** whole：只给文件和行号时，返回这一行所在的整个函数；不在函数里就给前后各 12 行。 */
async function readSourceView({ id, file, from, to, line, version, old: before, whole: around }) {
  if (id?.startsWith('var::') && variablesMissing()) await ensureAnalysis(MODEL);
  const comparison = COMPARISON, notFound = message => Object.assign(new Error(message), { errorCode: 'notFound' });
  const has = side => id ? side._index.byId.has(id) : side.files?.some(entry => entry.rel === file);
  // 比较模式下默认看改动后；只存在于改动前的内容从改动前读取。
  let { model, traceVersion } = traceContext(id, version ?? null);
  if (comparison && version == null && !has(model) && has(comparison.beforeModel)) ({ model, traceVersion } = traceContext(id, 'before'));
  const node = id ? model._index.byId.get(id) : null;
  if (id && (!node?.file || node.external)) throw notFound(`无法找到函数源码：${id}`);
  const rel = node?.file ?? file;
  if (!model.files?.some(entry => entry.rel === rel)) throw notFound('只允许读取当前工程内已索引的源码相对路径');
  const split = bytes => {
    const lines = decodeSource(bytes).split(/\r\n|\n|\r/);
    if (lines.at(-1) === '') lines.pop();
    return lines;
  };
  const lines = split(await readIndexedSourceBytes(model, rel, comparison));
  const whole = value => Math.trunc(Number(value)) || 0;
  if (around && !node) {
    const here = Math.min(Math.max(1, whole(line)), Math.max(1, lines.length));
    const fn = model.functions.find(f => f.file === rel && !f.external && f.line <= here && (f.endLine || f.line) >= here);
    // 函数太长时让要看的那一行留在中间
    from = fn ? Math.max(fn.line, here - SOURCE_VIEW_LINES / 2) : here - 12;
    to = fn ? fn.endLine || fn.line : here + 12;
  }
  const start = node ? (node.endLine ? node.line : node.line - 4) : whole(from) || 1;
  const first = Math.min(Math.max(1, start), Math.max(1, lines.length));
  const wanted = Math.min(lines.length, Math.max(first, node ? node.endLine || node.line + 4 : whole(to) || first + SOURCE_VIEW_LINES - 1));
  const last = Math.min(wanted, first + SOURCE_VIEW_LINES - 1);
  const other = comparison?.[traceVersion === 'before' ? 'afterModel' : 'beforeModel'];
  const base = comparison ? (other.files?.some(entry => entry.rel === rel) ? await readIndexedSourceBytes(other, rel, comparison) : null)
    : await readHeadFile(model.root, rel);
  const old = base && split(base);
  // 只看改动以前的全文：行号是当时的，不再逐行比较。
  if (before === true && !node) {
    if (!old) throw notFound(`无法找到函数源码：${rel}`);
    const top = Math.min(Math.max(1, whole(from) || 1), Math.max(1, old.length)), end = Math.min(old.length, Math.max(top, whole(to) || Infinity), top + SOURCE_VIEW_LINES - 1);
    return { file: rel, from: top, to: end, total: old.length, lines: old.slice(top - 1, end), old: true, functions: [], enclosing: null };
  }
  const hunks = old && lineDiff(old, lines);
  const at = whole(line) || (node ? node.line : first);
  const shown = model.functions.filter(fn => fn.file === rel && !fn.external && fn.line <= last && (fn.endLine || fn.line) >= first)
    .map(fn => ({ id: fn.id, name: fn.name, line: fn.line, end: fn.endLine || fn.line }));
  return { file: rel, from: first, to: last, total: lines.length, lines: lines.slice(first - 1, last), ...(node && { id: node.id, line: node.line }),
    ...(wanted > last && { truncated: true }), ...(comparison && { version: traceVersion }),
    functions: shown, enclosing: shown.find(fn => fn.line <= at && fn.end >= at) ?? null,
    // 没有基准时不出现 changes，界面不能说「没有改动」。
    ...(old && { base: comparison ? (traceVersion === 'before' ? 'after' : 'before') : 'HEAD',
      changeTotal: hunks.length, changes: hunks.filter(({ b: [index, count] }) => index < last && index + Math.max(1, count) >= first)
        .map(({ a, b }) => ({ line: b[0] + 1, count: b[1], oldLine: a[0] + 1, old: old.slice(a[0], a[0] + Math.min(a[1], SOURCE_VIEW_LINES)), ...(a[1] > SOURCE_VIEW_LINES && { oldCount: a[1] }) })) }) };
}

// 查询与入图共用区间解析。只有未指定的端点才使用默认值，非法引用不降级到工作区。
function aiGitQuery(args, req) {
  const { baseRef = 'HEAD', targetRef = 'WORKTREE' } = args;
  if ([baseRef, targetRef].some(ref => typeof ref !== 'string' || !ref.trim())) throw new Error('Git 基准或目标引用无效');
  const q = new URLSearchParams({ limit: '80', baseRef, targetRef });
  const { excludeCommits = [] } = args;
  if (!Array.isArray(excludeCommits) || excludeCommits.some(ref => typeof ref !== 'string' || !ref.trim())) {
    throw new Error('excludeCommits 需要提交引用数组');
  }
  for (const ref of excludeCommits) q.append('excludeCommits', ref);
  for (const file of selectedGitFiles(args.selectedFiles)) q.append('selectedFiles', file);
  for (const term of changeKeywords(args.keywords)) q.append('keywords', term);
  const forceGit = Boolean(COMPARISON && (COMPARISON.git?.baseRef !== baseRef || COMPARISON.git?.targetRef !== targetRef ||
    !isDeepStrictEqual(excludeCommits, COMPARISON.git?.excludeCommits ?? [])));
  return sharedGitChanges(q, req, forceGit);
}

function gitRangeOf(comparison) {
  const git = comparison?.git;
  return git ? { baseRef: git.baseRef, targetRef: git.targetRef,
    ...(git.excludeCommits && { excludeCommits: git.excludeCommits, excludedShas: git.excludedShas }) } : {};
}

let pendingGitChanges = null;
/** 完整 Git 比较在大工程里很慢。同一模型、同一区间的查询共用一次计算，对话中途再问也不重来。 */
function sharedGitChanges(q, req, forceGit) {
  const key = q + '|' + forceGit;
  if (pendingGitChanges?.model === MODEL && pendingGitChanges.key === key) return pendingGitChanges.promise;
  const revision = sessionRevision;
  const promise = readMcpChanges(q, req, { bypassMcpAccess: true, forceGit,
    sessionCurrent: () => !switching && sessionRevision === revision });
  const entry = pendingGitChanges = { model: MODEL, key, promise, startedAt: Date.now() };
  promise.catch(() => {}).finally(() => { if (pendingGitChanges === entry) pendingGitChanges = null; });
  return promise;
}

/** 只比较改动文件的两版函数定义，不依赖扫描时的行号。变量、宏的影响和车型分支要等完整比较。 */
async function quickGitChanges(root) {
  const files = await quickGitSources(root);
  if (!files?.length) return null;
  const changedFunctions = [], unreadFiles = [];
  for (const { file, status, before, after } of files) {
    if (!before && !after) { unreadFiles.push(file); continue; }
    const [old, now] = [before, after].map(source => source ? outlineFunctions(decodeSource(source), file) : new Map());
    const push = (name, line, change) => changedFunctions.push({ id: `${file}::${name}`, name, file, line, change });
    for (const [name, fn] of now) {
      const prior = old.get(name);
      if (prior?.value !== fn.value) push(name, fn.line, prior ? 'modified' : 'added');
    }
    // 磁盘上的内容没读到时，不能把旧函数都说成已删除。
    if (after || status === 'deleted') for (const [name, fn] of old) if (!now.has(name)) push(name, fn.line, 'deleted');
    await breathe();
  }
  return { changedFiles: files.map(({ file, status }) => ({ file, status })), changedFunctions, unreadFiles };
}

const EDITED_FILES_LIMIT = 60;
/** 扫描之后改过的文件里现有的函数，用来说明「没找到」是不是因为还没有重新扫描。 */
async function functionsEditedSinceScan(model) {
  const files = [...scanStamps.get(model)?.keys() || []], edited = [];
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(32, files.length) }, async () => {
    while (cursor < files.length) {
      const file = files[cursor++];
      if (await changedSinceScan(model, file)) edited.push(file);
    }
  }));
  const functions = [];
  for (const file of edited.sort().slice(0, EDITED_FILES_LIMIT)) {
    const source = await readIndexedSourceBytes(model, file, null).catch(() => null);
    if (source) for (const [name, { line }] of outlineFunctions(decodeSource(source), file)) functions.push({ id: `${file}::${name}`, name, file, line });
  }
  return { files: edited, functions };
}

const breathe = () => new Promise(resolve => setImmediate(resolve));

const tableCallerIndexes = new WeakMap();
/** 分派表候选很多时只画出一部分连线。这里给出其余候选对应的调用点，免得它们看起来没有调用者。 */
function unlinkedTableCallers(model) {
  if (!tableCallerIndexes.has(model._index)) {
    const index = new Map();
    for (const site of model.indirectCalls || []) {
      if (!site.candidates?.length) continue;
      const linked = new Set((model._index.outAdj.get(site.caller) || []).filter(edge => edge.line === site.line).map(edge => edge.to));
      for (const id of new Set(site.candidates.map(candidate => candidate.id))) {
        if (!id || id.startsWith('ext::') || linked.has(id)) continue;
        if (!index.has(id)) index.set(id, []);
        index.get(id).push({ from: site.caller, line: site.line, via: site.expr, ...(site.table && { table: site.table.name }) });
      }
    }
    tableCallerIndexes.set(model._index, index);
  }
  return tableCallerIndexes.get(model._index);
}

/**
 * 变量的全部读写者，或函数读写的全部变量，直接取自数据流索引。dataflowFor 为界面限制了数量，
 * 也不列没有其他函数使用的变量，而「写了却没人读」正是要查的结论。
 */
function accessSummary(models, id, dir, cut, offset) {
  const indexes = models.map(model => model._df).filter(Boolean);
  const firstLine = record => record?.lines.size ? Math.min(...record.lines) : 0;
  if (indexes.some(df => df.byId.has(id))) {
    const list = (peers, access) => [...new Map(indexes.flatMap(df => [...df[peers].get(id) || []]
      .map(fn => [fn, { id: fn, line: firstLine(df.fnAccess.get(fn)?.[access].get(id)) }]))).values()];
    const writers = list('writers', 'writes'), readers = list('readers', 'reads');
    return { writerCount: writers.length, readerCount: readers.length,
      ...((cut || offset > 0) && { ...(dir !== 'out' && listPage('writers', writers, 300, offset)), ...(dir !== 'in' && listPage('readers', readers, 300, offset)) }) };
  }
  const used = (access, peers, count) => [...new Map(indexes.flatMap(df => [...df.fnAccess.get(id)?.[access]?.keys() || []].map(variable =>
    [variable, { id: variable, [count]: [...df[peers].get(variable) || []].filter(fn => fn !== id).length }]))).values()];
  const writes = used('writes', 'readers', 'otherReaders'), reads = used('reads', 'writers', 'otherWriters');
  return { writeCount: writes.length, readCount: reads.length,
    ...(dir !== 'in' && listPage('writes', writes, 200, offset)), ...(dir !== 'out' && listPage('reads', reads, 200, offset)) };
}

/** 没有已知目标的调用经过什么：这个函数的参数，或一个指针变量；都不是时为 null。 */
function pointerOrigin(model, fn, name) {
  if (fn.params?.includes(name)) return { through: 'parameter' };
  const variable = (model.variables || []).find(item => item.name === name && (item.file === fn.file || !item.isStatic));
  return variable ? { through: 'variable', variable: variable.id } : null;
}

/** 函数里经参数或指针变量发起、又没有已知目标的调用点。 */
function pointerCallSites(model, id) {
  const fn = model._index.byId.get(id);
  if (!fn || fn.external || fn.kind === 'var') return [];
  return (model._index.outAdj.get(id) || []).flatMap(edge => {
    if (edge.kind === 'var' || !edge.to.startsWith('ext::')) return [];
    const name = edge.to.slice(5), origin = pointerOrigin(model, fn, name);
    return origin ? [{ caller: id, callerName: fn.name, file: fn.file, line: edge.line, expr: name, receiver: name, resolution: 'unresolved', candidates: [], ...origin }] : [];
  });
}

/** 源码里提到某个函数名的位置，不含它自己的定义和原型。 */
async function mentionsOf(model, fn) {
  if (!fn?.name) return [];
  const word = new RegExp(`(?<![\\w])${fn.name.replace(/[^\w]/g, '\\$&')}(?![\\w])`), declared = new RegExp(`^[\\w\\s*]*[\\w*]\\s*\\b${fn.name.replace(/[^\w]/g, '\\$&')}\\s*\\([^()]*\\)\\s*[;{]?\\s*$`);
  const found = await searchSources({ files: (model.files || []).filter(file => !file.manual).map(file => file.rel), query: fn.name, limit: 40,
    readBytes: file => readIndexedSourceBytes(model, file, null, { bulk: true }) });
  return found.matches.filter(({ file, line, text }) => word.test(text) && !(file === fn.file && line >= fn.line && line <= fn.endLine) &&
    (!declared.test(text) || /^(?:return|else|do)\b/.test(text))).slice(0, 8).map(({ file, line, text }) => ({ file, line, text }));
}

function normalizeFilterPath(value) {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
}

function normalizePathPrefixes(raw) {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' && raw.trim() ? [raw] : [];
  return [...new Set(arr.map(s => normalizeFilterPath(String(s || '').trim())).filter(Boolean))];
}

function fileMatchesPathPrefix(filePath, prefix) {
  const norm = normalizeFilterPath(String(filePath || ''));
  if (!norm || !prefix) return false;
  return norm === prefix || norm.startsWith(prefix + '/') || norm.includes('/' + prefix + '/');
}

function fileOfNodeId(model, id) {
  const node = model?._index?.byId?.get(id);
  if (node?.file) return node.file;
  const raw = String(id || '');
  const parts = raw.split('::');
  if (parts[0] === 'var') return parts.length >= 3 ? parts[1] : '';
  return parts.length >= 2 ? parts[0] : '';
}

function matchesNodePath(model, id, prefixes) {
  if (!prefixes.length) return false;
  const file = fileOfNodeId(model, id);
  return prefixes.some(prefix => fileMatchesPathPrefix(file, prefix));
}

function chainMatchesPathFilters(model, chain, targetSet, includePaths, excludePaths) {
  const files = (chain.path || []).map((fnId) => ({ fnId, file: fileOfNodeId(model, fnId) }));
  if (excludePaths.length) {
    // 任一上游节点（或非目标本身节点）命中排除路径，整条支路排除
    if (files.some(({ fnId, file }) => !targetSet.has(fnId) && excludePaths.some((p) => fileMatchesPathPrefix(file, p)))) {
      return false;
    }
  }
  if (includePaths.length) {
    // 只要整条上游链路中存在命中 includePaths 的节点，即保留（共通改动函数自动保留）
    if (!files.some(({ file }) => includePaths.some((p) => fileMatchesPathPrefix(file, p)))) {
      return false;
    }
  }
  return true;
}

function fallbackCallerPaths(model, id, isNode, includePaths, excludePaths) {
  const maxNodes = 25; // 目标函数和最多 24 个上游调用者
  const maxDepth = 6;
  const matches = file => includePaths.some(prefix => fileMatchesPathPrefix(file, prefix));
  const walk = variantWalk(model);
  const queue = [{ id, path: [], matched: !includePaths.length || matches(fileOfNodeId(model, id)), worlds: walk.start(id, activeWorlds(model)) || walk.start(id) }];
  const seenMatched = new Set([id]), seenUnmatched = new Set([id]);
  const retained = new Set([id]), roots = new Set();

  for (let qi = 0; qi < queue.length && retained.size < maxNodes; qi++) {
    const current = queue[qi];
    if (current.path.length >= maxDepth) continue;
    const path = [current, ...current.path];
    for (const edge of model._index.inAdj.get(current.id) || []) {
      const caller = edge.from;
      if (edge.kind === 'var' || edge.headerReference || !isNode(caller) || overlay.deleted.edges[edgeKeyOf(edge)]) continue;
      const file = fileOfNodeId(model, caller);
      if (excludePaths.some(prefix => fileMatchesPathPrefix(file, prefix))) continue;
      const matched = current.matched || matches(file);
      const seen = matched ? seenMatched : seenUnmatched;
      const worlds = walk.step(current.worlds, edge, caller);
      if (!worlds || seen.has(caller) || path.some(step => step.id === caller)) continue;
      const next = { id: caller, path, matched, worlds };
      if (matched) {
        // 只有完整链路命中所选目录后才占用名额，共通中间函数随链路一起保留。
        const newNodes = Number(!retained.has(caller)) + path.filter(step => !retained.has(step.id)).length;
        if (retained.size + newNodes > maxNodes) continue;
        retained.add(caller);
        for (const step of path) {
          retained.add(step.id);
          roots.delete(step);
        }
        roots.add(next);
      }
      seen.add(caller);
      queue.push(next);
      if (retained.size === maxNodes) break;
    }
  }
  return [...roots].map(root => [root.id, ...root.path.map(step => step.id)]);
}

// 一个调用者到同一被调函数的多处调用在比较图里可能合并为一条边。
function addedGitCalls(gitModel, fnIds) {
  const calls = [];
  for (const from of fnIds) {
    for (const e of gitModel?._index.outAdj.get(from) || []) {
      if (!isCallEvidence(e) || e.absent || e.change === 'deleted') continue;
      const added = (e.afterCalls?.length ?? 0) - (e.beforeCalls?.length ?? 0);
      if (added <= 0) continue;
      const target = gitModel._index.byId.get(e.to);
      if (!target || target.external || target.headerSymbol) continue;
      calls.push({ from, to: e.to, kind: e.kind, added,
        ...(e.change === 'added' && { line: e.line }), ...(possibleCall(e) && { possible: true }) });
    }
  }
  return calls;
}

// 从改动函数向下找，不能从上游 TASK 展开同级的无关分支。当前工程里没有的历史边不凭空补画。
function gitCallees(model, gitModel, fnIds, { includeNewCalls, down, canAdd, max }) {
  if (!includeNewCalls && !down) return [];
  const added = new Map();
  if (includeNewCalls) for (const call of addedGitCalls(gitModel, fnIds)) {
    if (call.possible) continue;
    if (!added.has(call.from)) added.set(call.from, new Set());
    added.get(call.from).add(call.to);
  }
  const walk = variantWalk(model), worlds = activeWorlds(model);
  const todo = fnIds.map(id => ({ id, depth: 0, worlds: walk.start(id, worlds) }));
  const result = new Set();
  for (const cur of todo) {
    if (cur.depth && cur.depth >= down) continue;
    for (const e of model._index.outAdj.get(cur.id) || []) {
      if (!isCallEvidence(e) || possibleCall(e) || e.absent || overlay.deleted.edges[edgeKeyOf(e)] || !canAdd(e.to)) continue;
      if (!down && !added.get(cur.id)?.has(e.to)) continue;
      const next = walk.next(cur.worlds, e, e.to);
      if (!next) continue;
      result.add(e.to);
      if (result.size > max) return [...result];
      if (cur.depth + 1 < down) todo.push({ id: e.to, depth: cur.depth + 1, worlds: next });
    }
  }
  return [...result];
}

function changedFunctionScope(model, comparison, changes, isNode, pathFilter = null, { fallbackCallers = false, includeNewCalls = true, includeDataflow = true } = {}) {
  const taskRoots = new Set(), functionIds = new Set(changes), variableIds = new Set();
  const untracedIds = [], untracedVersions = [], omittedRelationTargets = new Set();
  const taskTargets = new Map();
  const rememberPath = path => {
    for (let i = 1; i + 1 < path.length; i++) {
      const id = path[i];
      if (!taskTargets.has(id)) taskTargets.set(id, new Set());
      taskTargets.get(id).add(path[i + 1]);
    }
  };
  const includePaths = normalizePathPrefixes(pathFilter?.includePaths);
  const excludePaths = normalizePathPrefixes(pathFilter?.excludePaths);
  const targetSet = new Set(changes);
  const sides = comparison
    ? [['after', comparison.afterModel], ['before', comparison.beforeModel]]
    : [['current', model]];
  for (const id of new Set(changes)) {
    let reached = false;
    // 两侧独立寻路。比较图中存在的边可能分属不同版本。
    for (const [version, side] of sides) {
      if (!side._index.byId.has(id)) continue;
      const trace = traceToTasks(side, id, { limit: 81, worlds: activeWorlds(side) });
      if (trace.traceTruncated) throw new Error('入口过多，请按版本分页选链，分批传 functionIds 和 changedFunctionIds: []');
      if (!trace.totalTasks) untracedVersions.push({ id, version });
      for (const chain of trace.upstreamChains) {
        if ((includePaths.length || excludePaths.length) &&
            !chainMatchesPathFilters(side, chain, targetSet, includePaths, excludePaths)) {
          continue;
        }
        reached = true;
        taskRoots.add(chain.taskId);
        rememberPath(chain.path);
        for (const fn of chain.path) {
          if (!isNode(fn)) throw new Error('入口路径包含已隐藏或无效的函数：' + fn);
          functionIds.add(fn);
        }
        const hidden = chain.edges.find(edge => overlay.deleted.edges[edge.edgeKey]);
        if (hidden) throw new Error('入口路径包含已隐藏的调用线：' + hidden.edgeKey);
      }
      // AI 组图场景：若修改函数的上游没有正式 TASK/ISR 入口，自动沿直接调用关系回溯上级调用者（最多 6 层），避免只放孤立叶子函数。
      if (fallbackCallers && !reached) {
        for (const chainPath of fallbackCallerPaths(side, id, isNode, includePaths, excludePaths)) {
          reached = true;
          taskRoots.add(chainPath[0]);
          rememberPath(chainPath);
          for (const fn of chainPath) functionIds.add(fn);
        }
      }
    }
    if (!reached) untracedIds.push(id);
    if (!comparison) continue;
    for (const adjacency of [model._index.inAdj, model._index.outAdj]) {
      for (const edge of adjacency.get(id) || []) {
        if (edge.change !== 'added' && edge.change !== 'deleted') continue;
        if (!includeDataflow && edge.kind === 'var') continue;
        if (!includeNewCalls && edge.from === id && edge.change === 'added' && isCallEvidence(edge)) continue;
        const other = edge.from === id ? edge.to : edge.from;
        if (excludePaths.length && excludePaths.some((p) => fileMatchesPathPrefix(fileOfNodeId(model, other), p))) continue;
        if (!isNode(other) || overlay.deleted.edges[edgeKeyOf(edge)]) omittedRelationTargets.add(other);
        else if (model._index.byId.get(other).kind === 'var') variableIds.add(other);
        else functionIds.add(other);
      }
    }
  }
  for (const id of [...taskRoots, ...targetSet]) taskTargets.delete(id);
  return { taskRoots, functionIds, variableIds, taskTargets,
    details: { untracedIds, untracedVersions, omittedRelationTargets: [...omittedRelationTargets] } };
}

// up/down 自动展开也会带入排除目录中的函数。只遮住本次实际展开的节点，不写全工程移除记录。
function omitExpandedPaths(model, page, paths) {
  if (!paths?.length) return {};
  const omitted = new Set(page.omitted || []);
  const scopes = [...page.roots.map(root => ({ root, up: page.up, down: page.down })), ...(page.expansions || [])];
  const worlds = activeWorlds(model);
  for (const { root, up, down } of scopes) {
    if (!up && !down) continue;
    const graph = subgraph(model, root, { up, down, maxNodes: 600, worlds });
    for (const { id } of graph.nodes) if (matchesNodePath(model, id, paths)) omitted.add('n:' + id);
  }
  return omittedFields([...omitted]);
}

/** 只对为了连接 TASK 而补齐的中转函数限制同画布自动补边，普通零层展开仍显示全部可见关系。 */
function pathExpansion(root, targets) {
  const next = targets?.get(root);
  return { root, up: 0, down: 0, ...(next && { taskTargets: [...next] }) };
}

function composeMcpView(p, { chatClientId, excludeColorPaths, excludePaths = [], selectedFiles, includeNewCalls, includeDataflow,
  fromGit = false, groupTargets, peerTargets = null, existingFunctions } = {}) {
  // 所有检查在切换画布前完成，失败时不改变工程、预览或时间轴。
  const comparison = p.snapshotId === undefined ? COMPARISON : getMcpChangeSnapshot(p.snapshotId).comparison;
  const entering = comparison && !COMPARISON;
  const switchingComparison = comparison && comparison !== COMPARISON;
  if (entering && p.mode !== 'replace') throw new Error('首次按 Git 快照组图请使用 replace 打开比较');
  if (switchingComparison && !comparison.model) throw new Error('该 Git 快照没有源码变更');
  const model = comparison?.model || MODEL;
  const sourceOverlay = switchingComparison ? comparisonBase?.overlay ?? overlay : overlay;
  const isNode = (id) => typeof id === 'string' && !id.startsWith('ext::') &&
    !model._index.byId.get(id)?.external && !sourceOverlay.deleted.nodes[id] && model._index.byId.has(id);
  const isFn = (id) => {
    const node = model._index.byId.get(id);
    return isNode(id) && node.kind !== 'var' && !node.headerSymbol;
  };
  const ids = (value, key) => {
    if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !id)) {
      throw new Error(`${key} 必须是函数或变量 ID 数组`);
    }
    return value;
  };
  const { mode, up = 0, selected = null } = p;
  let roots = ids(p.roots === undefined ? [] : p.roots, 'roots');
  let functions = ids(p.functionIds === undefined ? [] : p.functionIds, 'functionIds');
  const changes = p.changedFunctionIds === undefined
    ? [...roots, ...functions].filter(id => ['modified', 'added', 'deleted'].includes(
      comparison ? model._index.byId.get(id)?.change : overlay.nodes[id]?.change))
    : ids(p.changedFunctionIds, 'changedFunctionIds');
  const down = p.down ?? (p.functionIds === undefined && !changes.length ? 1 : 0);
  let vars = ids(p.vars === undefined ? [] : p.vars, 'vars');
  if (!['replace', 'add'].includes(mode)) throw new Error('mode 必须是 replace 或 add');
  if (roots.length + functions.length + (p.changedFunctionIds?.length || 0) > 80 || !roots.length && !functions.length && !changes.length) {
    throw new Error('每次提交 1–80 个函数，请筛选核心调用链');
  }
  if (![up, down].every((n) => Number.isInteger(n) && n >= 0 && n <= 5)) {
    throw new Error('up 和 down 必须是 0–5 的整数');
  }
  if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 240)) {
    throw new Error('reason 必须是最多 240 字的文字');
  }
  const invalid = new Set([
    ...[...roots, ...functions, ...changes].filter((id) => !isFn(id)),
    ...vars.filter((id) => !isNode(id) || model._index.byId.get(id).kind !== 'var'),
    ...(p.selected !== undefined && !isNode(selected) ? [selected] : []),
  ]);
  if (invalid.size) throw Object.assign(new Error(`以下 ID 无效、类型不符、为外部节点或已隐藏：${[...invalid].join('、')}`),
    { invalidIds: [...invalid] });

  const pathFilter = (p.includePaths?.length || p.excludePaths?.length)
    ? { includePaths: p.includePaths, excludePaths: p.excludePaths }
    : null;
  const scope = changedFunctionScope(model, comparison, changes, isNode, pathFilter, { fallbackCallers: Boolean(p.fallbackCallers), includeNewCalls, includeDataflow });
  let targets = fromGit ? groupTargets ?? scope.taskTargets : null;
  if (targets && !groupTargets) {
    for (const id of functions) if (!peerTargets?.has(id)) targets.delete(id);
  }
  if (peerTargets?.size) {
    // 合并跨函数数据流对端的上游中转目标，避免中转节点带出无关兄弟调用边。
    const merged = new Map(targets ? [...targets].map(([id, next]) => [id, new Set(next)]) : []);
    const protectedIds = new Set([...changes, ...roots]);
    for (const [id, next] of peerTargets) {
      if (protectedIds.has(id)) continue;
      const set = merged.get(id) || new Set();
      for (const target of next) set.add(target);
      merged.set(id, set);
    }
    targets = merged;
  }
  if (changes.length) {
    roots = [...new Set([...scope.taskRoots, ...roots])];
    const rootSet = new Set(roots);
    functions = [...new Set([...functions, ...scope.functionIds])].filter(id => !rootSet.has(id));
    if (roots.length + functions.length > 80) throw new Error('入口路径与变更关系涉及超过 80 个函数，请分批选链，显式传 changedFunctionIds: [] 与所选 functionIds');
    vars = [...new Set([...vars, ...scope.variableIds])];
  }
  const key = savedViewKey();
  const before = latestPage();
  let prior = mode === 'add' ? before : null;
  if (prior && (switchingComparison || excludePaths.length)) {
    const keep = id => (!switchingComparison || isNode(id)) && !matchesNodePath(model, id, excludePaths);
    prior = {
      ...before,
      roots: (before.roots || []).filter(keep),
      expansions: (before.expansions || []).filter(({ root }) => keep(root)),
      vars: (before.vars || []).filter(keep),
      hiddenVars: (before.hiddenVars || []).filter(keep),
      selected: before.selected && keep(before.selected) ? before.selected : null,
    };
  }
  const keepRoots = Boolean(prior?.roots?.length);
  const allRoots = keepRoots ? prior.roots : [...new Set(roots)];
  if (!allRoots.length) allRoots.push(functions[0]);
  // 保留画布入口和全局深度，追加入口用各自的局部深度。
  const existing = new Set([...allRoots, ...(prior?.expansions || []).map(scope => scope.root)]);
  // 已在原画布主动展示的函数不能因为这次又被追到而丢边。旧的路径中转点则合并新旧目标。
  const priorBridges = new Set((prior?.expansions || []).filter(s => s.taskTargets).map(s => s.root));
  const explicitRoots = new Set(roots);
  const addedScopes = keepRoots ? [...new Set(roots)].filter(root => !existing.has(root)).map(root => ({ root, up, down })) : [];
  const expansions = normalizeExpansions([
    ...(prior?.expansions || []).map(s => s.taskTargets && explicitRoots.has(s.root) ? pathExpansion(s.root) : s),
    ...addedScopes,
    ...[...(keepRoots ? [] : allRoots.slice(1)), ...functions].map(root =>
      pathExpansion(root, existingFunctions?.has(root) && !priorBridges.has(root) ? null : targets)),
  ]);
  const page = {
    projectId: PROJECT.id, roots: allRoots, expansions,
    up: keepRoots ? prior.up : roots.length ? up : 0,
    down: keepRoots ? prior.down : roots.length ? down : 0,
    group: before?.group ?? true,
    groupMode: resolveGroupMode(before?.groupMode, before?.group),
    vars: [...new Set([...(prior?.vars || []), ...vars])],
    hiddenVars: (prior?.hiddenVars || []).filter((id) => !vars.includes(id)),
    ...positionFields(prior?.positions),
    ...memberFields(prior?.memberIds),
    ...omittedFields(prior?.omitted?.filter(key => ![...roots, ...functions].some(id => key === 'n:' + id))),
    selected: selected ?? prior?.selected ?? null,
    // 追加仍是原来那份画布；替换是另起一份，不再属于原来的书签，否则下次保存会盖掉它
    activeBookmark: mode === 'add' ? before?.activeBookmark ?? null : null,
    canvas: mode === 'add' ? before?.canvas ?? null : randomUUID(), unsaved: true,
    selectedEdge: null, ctxBox: null, cam: prior?.cam ?? null, at: 0, reviewing: false, ts: Date.now(),
  };
  if (!comparison) {
    Object.assign(page, omitExpandedPaths(model, page, excludePaths));
    // 旧书签的成员快照继续限制原入口。只为本次主动追加的入口解析局部层数，
    // 防止旧入口在重扫后多带出邻居，也不让原快照挡住新入口的上下游。
    if (page.memberIds && addedScopes.length) {
      const added = bookmarkMembers({ expansions: addedScopes, omitted: page.omitted });
      if (added) page.memberIds = memberFields([...new Set([...page.memberIds, ...added])]).memberIds;
    }
  }
  const reason = p.reason?.trim() ?? '';
  if (comparison) {
    const visible = [...new Set([...allRoots, ...expansions.map(scope => scope.root), ...page.vars])];
    if (visible.length > 600) throw new Error('比较画布最多支持 600 个显式选择的节点');
    if (switchingComparison) {
      const nextStats = stats(model);
      const nextOverlay = structuredClone(sourceOverlay);
      const next = { ...comparison, id: p.snapshotId, statusOverrides: { nodes: new Map(), edges: new Map() }, totalNodes: model._index.byId.size };
      comparisonBase ??= { MODEL, S, overlay, pageState };
      COMPARISON = next;
      MODEL = model;
      S = nextStats;
      overlay = nextOverlay;
      comparisonPreview = null;
      sessionRevision++;
    }
    COMPARISON.excludePaths = excludePaths;
    if (excludeColorPaths) COMPARISON.excludeColorPaths = excludeColorPaths;
    if (selectedFiles) COMPARISON.selectedFiles = selectedFiles;
    page.comparisonId = COMPARISON.id;
    page.revision = (COMPARISON.composedPage?.revision ?? 0) + 1;
    COMPARISON.roots = visible;
    COMPARISON.composedPage = page;
    pageState = page;
    broadcastChange(switchingComparison ? 'project.switch' : 'view.compose', 'ai', {
      project: PROJECT.name, projectId: PROJECT.id, page, reason, ...(switchingComparison && chatClientId ? { chatClientId } : {}),
    });
    return { ok: true, page, ...scope.details, eventId: null };
  }
  store.transaction(() => {
    // 页面没开着时也不能把没保存的画布换掉就算了
    if (mode === 'replace' && before?.unsaved) parkDraft(PROJECT.id, pageDraft(before));
    page.revision = store.appendEvent(PROJECT.id, {
      op: 'view.compose', actor: 'ai', target: roots[0] || functions[0], before,
      after: { ...page, count: roots.length + functions.length, rootCount: roots.length, reason, view: viewSnapshot(page) },
      ctx: bookmarkCtx(page.activeBookmark),
    });
    store.setSetting(key, page);
  });
  const review = reviewWriteResult();
  if (!review.updatedWhileReviewing) pageState = page;
  broadcastChange('view.compose', 'ai', { page, bookmark: boundBookmark(page), created: mode === 'replace', reason });
  return { ok: true, page, ...scope.details, ...review, eventId: page.revision };
}

const fixedCallLabel = item => item.preset === 'call' ||
  (item.preset === 'free' && callLabelOrder(String(item.text ?? '').trim()) > 0);

function applyMcpTaskLabels({ items, merge = true }, scope = null) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 200 || typeof merge !== 'boolean') {
    throw new Error('items 需要 1–200 条标签，merge 必须是布尔值');
  }
  const index = mcpEdgeIndex();
  const updates = new Map();
  const skipped = new Set();
  const presetsByEdge = new Map();
  const occupied = Object.values(overlay.edges).flatMap((o) => normalizeLabels(o.labels ?? o.label));
  for (const item of items) {
    const edge = index.resolve(item?.edgeKey);
    if (!edge) throw new Error(`找不到实际连线：${item?.edgeKey}`);
    // 在创建更新前跳过，避免 merge:false 清空只提交了固定顺序的分派边。
    if (fixedCallLabel(item) && index.dispatch.has(edgeKeyOf(edge))) {
      skipped.add(item.edgeKey);
      continue;
    }
    const label = normalizeAiLabel(item);
    const key = annotationEdgeKey(overlay.edges, edge, MODEL);
    if (!updates.has(key)) {
      const current = overlay.edges[key];
      updates.set(key, merge ? normalizeLabels(current?.labels ?? current?.label) : []);
      presetsByEdge.set(key, new Set());
    }
    const touched = presetsByEdge.get(key);
    if (label.preset !== 'free' && touched.has(label.preset)) {
      throw new Error(`同一连线不得重复提交 ${label.preset} 标签：${key}`);
    }
    touched.add(label.preset);
    const labels = updates.get(key);
    const current = overlay.edges[key];
    const currentLabels = normalizeLabels(current?.labels ?? current?.label);
    const old = label.preset === 'free'
      ? currentLabels.find((entry) => entry.preset === 'free' &&
          ((label.id && entry.id === label.id) || entry.text === label.text))
      : currentLabels.find((entry) => entry.preset === label.preset);
    const replacement = { ...label, id: label.id ?? old?.id, dx: label.dx ?? old?.dx, dy: label.dy ?? old?.dy };
    if (label.preset === 'conn') replacement.num = old?.num ?? nextConnNumber(occupied);
    const next = normalizeLabel(replacement);
    occupied.push(next);
    const position = old ? labels.findIndex((entry) => entry.id === old.id) : -1;
    const remaining = old ? labels.filter((entry) => entry.id !== old.id) : labels.slice();
    remaining.splice(position < 0 ? remaining.length : position, 0, next);
    updates.set(key, remaining);
  }
  for (const [key, labels] of updates) {
    if (labels.length > LABELS_MAX) throw new Error(`一条连线最多 ${LABELS_MAX} 条标签：${key}`);
    updates.set(key, normalizeLabels(labels));
  }
  const result = { ok: true, edgeKeys: [...updates.keys()], ...(skipped.size && { skippedEdgeKeys: [...skipped] }) };
  if (!updates.size) return result;
  checkAiCallOrders(index, updates, true, scope);
  // 兼容仍传整份源码序号的模型。只校正本次要写的 call，不能改动同一条线上的人工标注。
  let adjusted = false;
  for (const [key, labels] of updates) {
    const order = scope?.callOrders.get(key);
    if (!order || !presetsByEdge.get(key).has('call')) continue;
    const label = labels.find(l => l.preset === 'call');
    if (label && callLabelOrder(label.text) !== order) {
      label.text = LABEL_PRESETS.call.text + order;
      adjusted = true;
    }
  }
  if (adjusted) checkAiCallOrders(index, updates, true, scope);
  const stored = store.transaction(() => [...updates].map(([target, labels]) => {
    const after = { labels, label: null };
    const annotation = writeAnnotation('edge', target, after, 'ai');
    return [target, annotation];
  }).filter(([, annotation]) => annotation));
  for (const [target, annotation] of stored) overlay.edges[target] = annotation;
  if (stored.length) broadcastChange('labels.apply', 'ai', { edgeKeys: stored.map(([target]) => target), projectId: PROJECT.id });
  return result;
}

// 外部写入（MCP / 脚本）只接受默认四色，不受浏览器自定义主题影响。
const NODE_COLORS = Object.values(CHANGE_FILL);

/** 命中白名单则归一成大写返回，否则 null */
function matchNodeColor(v) {
  if (typeof v !== 'string') return null;
  return NODE_COLORS.find((x) => x.toLowerCase() === v.trim().toLowerCase()) || null;
}

function buildFileTree(model) {
  const root = { name: ROOT_LABEL, type: 'dir', path: '', children: new Map() };
  const fileNodes = new Map();
  const symbols = [...model.functions, ...(model.headerSymbols || [])];
  const files = new Set([...model.files.map((f) => f.rel), ...symbols.map((n) => n.file)]);
  for (const rel of files) {
    const parts = String(rel).split('/');
    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i];
      const isFile = i === parts.length - 1;
      if (!cur.children.has(name)) {
        cur.children.set(name, {
          name,
          type: isFile ? 'file' : 'dir',
          path: parts.slice(0, i + 1).join('/'),
          children: isFile ? null : new Map(),
          functions: isFile ? [] : undefined,
        });
      }
      cur = cur.children.get(name);
      if (isFile) fileNodes.set(rel, cur);
    }
  }
  for (const fn of symbols) {
    fileNodes.get(fn.file)?.functions.push({ id: fn.id, name: fn.name, line: fn.line, ...(fn.manual ? { manual: true } : {}) });
  }
  const toObj = (n) => ({
    name: n.name,
    type: n.type,
    path: n.path,
    functions: n.functions,
    children: n.children ? [...n.children.values()].map(toObj) : undefined,
  });
  return toObj(root);
}

/**
 * 页面用的文件树：路径和函数 ID 都能由层级推出，几万个函数时响应从数 MB 减到几百 KB。
 * 展开见 web/lib/file-tree.js。
 */
const compactTrees = new WeakMap();
function compactTree({ name, type, path: at, functions, children }) {
  if (type === 'dir') return [name, children.map(compactTree)];
  return [name, functions.flatMap(({ id, name: fn, line, manual }) =>
    (id === `${at}::${fn}` && !manual ? [fn, line] : [[id, fn, line, manual ? 1 : 0]])), 0];
}

const MIME = {  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const sendJson = (res, body, code = 200) => {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
};
const json = (res, obj, code = 200) => sendJson(res, JSON.stringify(obj), code);

const bad = (res, msg) => json(res, { ok: false, error: msg }, 400);

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * 书签事件的载荷：把一份书签摊平成「能完整重建它」的最小集合。
 * 时间轴的 before/after 都用它——漏字段的话事件就是有损的，
 * 以后想「恢复到删掉书签之前」会还原出一个缺深度 / vars 的残本。
 */
const bookmarkEventPayload = (b) => ({
  name: b.name,
  roots: b.roots || [],
  up: b.up,
  down: b.down,
  group: !!b.group,
  ...(['period', 'levels'].includes(b.groupMode) && { groupMode: b.groupMode }),
  vars: b.vars || [],
  ...(Array.isArray(b.hiddenVars) && b.hiddenVars.length && { hiddenVars: b.hiddenVars }),
  expansions: b.expansions || [],
  ...positionFields(b.positions),
  ...omittedFields(b.omitted),
  ...memberFields(b.memberIds),
});

// 书签只限制层数自动带出的函数。主动加的入口和局部范围始终可以加入。
function memberLimit(memberIds, roots, expansions) {
  return memberIds == null ? null : new Set([...memberIds, ...roots, ...expansions.map(s => s.root)]);
}

// 在保存时解析一次。旧书签缺少历史成员，读取时不按现在的源码反推旧图。
// 与 buildView 一样先取子图再应用局部移出，工程级隐藏是另外一层，不改变书签归属。
function bookmarkMembers({ roots = [], up = 1, down = 1, expansions = [], omitted, memberIds }) {
  if (!Array.isArray(roots)) throw new Error('roots 必须是数组');
  const local = normalizeExpansions(expansions);
  const saved = memberFields(memberIds).memberIds;
  const limit = memberLimit(saved, roots, local);
  const scopes = [...roots.map(root => ({ root, up: Number(up) || 0, down: Number(down) || 0 })), ...local];
  if (!scopes.some(s => s.up || s.down)) return null;
  const skip = new Set(omittedFields(omitted).omitted);
  // 首次固定时排除画布外的邻居。已经属于书签的函数，局部移出仅改变可见性，仍能在重开后恢复。
  for (const id of saved || []) skip.delete('n:' + id);
  const ids = new Set(), worlds = activeWorlds(MODEL);
  const maxNodes = Math.max(120, Math.floor(600 / Math.max(1, roots.length)));
  for (const s of scopes) {
    for (const id of remapLegacyExt(s.root, MODEL)) {
      const graph = subgraph(MODEL, id, { up: s.up, down: s.down, maxNodes, includeVariables: false, worlds });
      for (const n of graph.nodes) if (n.kind !== 'var' && (!limit || limit.has(n.id))) ids.add(n.id);
      if (ids.size >= 600) break;
    }
    if (ids.size >= 600) break;
  }
  return [...ids].slice(0, 600).filter(id => !skip.has('n:' + id)).sort();
}

function saveBookmarkWithEvent(data, actor = 'user', { isForeground = true, action, canvas } = {}) {
  return store.transaction(() => {
    const prev = store.findBookmark(PROJECT.id, data.name);
    const result = store.saveBookmark(PROJECT.id, { ...data, memberIds: bookmarkMembers(data) });
    const bm = result.bookmark;
    const afterPayload = bookmarkEventPayload(bm);
    const diff = prev ? diffViewScopes(prev, bm) : null;
    const resolvedAction = action || (prev ? 'update' : 'create');
    store.appendEvent(PROJECT.id, {
      op: 'bookmark.save',
      actor,
      target: bm.name,
      before: prev ? bookmarkEventPayload(prev) : null,
      after: {
        ...afterPayload,
        ...(isForeground ? { view: viewSnapshot(bm) } : {}),
      },
      ctx: {
        bookmarkId: bm.id,
        bookmarkName: bm.name,
        revision: bm.revision || 1,
        action: resolvedAction,
        milestone: true,
        ...(diff?.changed ? { diffSummary: diff.summary } : {}),
      },
    });
    dropDraft(PROJECT.id, { canvas, bookmarkId: bm.id, scope: bm }, { saved: true });
    return { ...result, prev };
  });
}

/** 同一个书签（或未命名画布）最多留这么多份草稿，再多就清掉最早的；书签面板里写明了这一点。 */
const DRAFTS_MAX = 20;

/**
 * 离开后会丢东西的画布才值得留：书签的画布要和保存的内容不同；未命名的不能只是一个入口（点一下就能重开），
 * 也不能和哪个书签存着的一模一样。
 */
function worthKeeping(projectId, bookmarkId, scope) {
  if (!bookmarkId) {
    const { roots, expansions, vars, hiddenVars } = scope;
    const single = roots.length === 1 && !expansions.length && !vars.length && !hiddenVars.length && !scope.omitted?.length;
    return !single && !store.listBookmarks(projectId).some((b) => sameViewScope(b, scope));
  }
  const saved = store.getBookmark(projectId, bookmarkId);
  return !saved || !sameViewScope(saved, scope);
}

const textOrNull = (value, max = Infinity) => (typeof value === 'string' && value ? value.slice(0, max) : null);

/**
 * 存下离开时没保存的画布，一份画布一行，互不顶替。没有东西可留时返回 null，这份画布早先留下的也一起删掉。
 * 每个编号只有一个窗口在写，存进来的总是最新的样子。copyOf：接着别的窗口的画布、自己没改过，
 * 只是它的副本；原画布已有存档时以那份为准。
 */
function parkDraft(projectId, p) {
  const canvas = textOrNull(p.canvas, 64) ?? randomUUID(), copyOf = textOrNull(p.copyOf, 64);
  const bookmarkId = Math.max(0, Number(p.bookmarkId) || 0);
  const scope = viewSnapshot(p.scope);
  const original = copyOf && store.getDraft(projectId, copyOf);
  if (original) return original;
  if (!worthKeeping(projectId, bookmarkId, scope)) {
    store.deleteDraft(projectId, canvas);
    return null;
  }
  const others = store.listDrafts(projectId).filter((d) => d.bookmarkId === bookmarkId && d.canvas !== canvas);
  const differing = others.filter((d) => !sameViewScope(d.scope, scope));
  for (const d of others) if (!differing.includes(d) || differing.indexOf(d) >= DRAFTS_MAX - 1) store.deleteDraft(projectId, d.canvas);
  const cam = p.cam && [p.cam.x, p.cam.y, p.cam.k].every(Number.isFinite) && p.cam.k > 0 ? p.cam : null;
  return store.saveDraft(projectId, { canvas, bookmarkId, scope, cam, copyOf, name: textOrNull(p.name, 80) ?? '',
    baseFingerprint: textOrNull(p.baseFingerprint), baseRevision: Number(p.baseRevision) || null });
}

/** 最近画布写成草稿的样子 */
const pageDraft = ({ activeBookmark: bm, ...page }) => ({ canvas: page.canvas, copyOf: page.copyOf, bookmarkId: bm?.id ?? 0, name: bm?.name ?? '',
  scope: viewSnapshot(page), cam: page.cam, baseFingerprint: bm?.baseFingerprint, baseRevision: bm?.revision, updatedAt: page.ts });

const windowOpen = (clientId) => !!clientId && [...sseClients].some((res) => res._clientId === clientId);

/**
 * 最近画布只有一份，换成 next 时原来那份没保存的改动转成草稿，它的窗口关掉或重启后仍找得回。
 * 窗口自己换画布时由它自己决定留不留。刷新、重启后接着原来那份（from），原来的窗口已经不在，也不算顶掉，
 * 那份早先留下的样子一并收走；存档比最近画布还新的不动（切换途中断电）。
 */
function parkDisplaced(previous, next) {
  if (!previous?.unsaved || !next.canvas || previous.canvas === next.canvas) return null;
  const own = previous.owner === next.owner;
  if (previous.canvas && previous.canvas === next.from && (own || !windowOpen(previous.owner))) {
    const stale = store.getDraft(PROJECT.id, previous.canvas);
    if (stale && stale.updatedAt <= previous.ts) store.deleteDraft(PROJECT.id, previous.canvas);
    return null;
  }
  return own ? null : parkDraft(PROJECT.id, pageDraft(previous));
}

/**
 * 窗口关掉时没保存的画布停在「最近画布」里，没有进草稿表。也当作草稿列出来，否则别的窗口打开同一个书签时
 * 看到「已保存」，接着就把它顶掉了。
 */
function listDrafts() {
  const rows = store.listDrafts(PROJECT.id), page = store.getSetting(savedViewKey());
  const draft = page?.unsaved && page.canvas && !windowOpen(page.owner) && pageDraft(page);
  if (!draft || !worthKeeping(PROJECT.id, draft.bookmarkId, draft.scope) || rows.some((d) => d.canvas === draft.copyOf)) return rows;
  return [draft, ...rows.filter((d) => d.canvas !== draft.canvas)];
}

/**
 * 内容已经存进书签、摆回画布或用户不要了：删掉这份画布早先留下的样子，和同一个书签名下一模一样的那份。
 * 别的画布留下的草稿不动。exact：不是这份画布的窗口，只能认内容，存档可能已经更新过。
 * saved：存进了书签，别的窗口接着它、自己没改过的副本也跟着作废。
 */
function dropDraft(projectId, { canvas, bookmarkId = 0, scope, exact = false }, { saved = false } = {}) {
  const key = 'ui.last-view.' + projectId, page = store.getSetting(key);
  // 停在最近画布里的那份已经有人接手，或是刚存进书签的画布的副本，不用再转成草稿
  if (page?.unsaved && (saved ? page.copyOf === canvas
    : exact && page.canvas === canvas && !windowOpen(page.owner) && sameViewScope(page, scope))) {
    store.setSetting(key, { ...page, unsaved: false });
  }
  const gone = store.listDrafts(projectId).filter((d) => {
    const same = !!scope && d.bookmarkId === bookmarkId && sameViewScope(d.scope, scope);
    return same || (!exact && !!canvas && (d.canvas === canvas || (saved && d.copyOf === canvas)));
  });
  for (const d of gone) store.deleteDraft(projectId, d.canvas);
  return gone.length > 0;
}

function updateBookmarkWithEvent(id, patch, actor, expectedRevision, canvas) {
  return store.transaction(() => {
    const current = store.getBookmark(PROJECT.id, id);
    if (current && ['roots', 'expansions', 'up', 'down', 'omitted', 'memberIds'].some(k => Object.hasOwn(patch, k))) {
      // 整图覆盖来自另一张画布时，不能沿用被覆盖书签的成员限制。
      const scope = { ...current, ...patch };
      if (patch.roots !== undefined) scope.memberIds = patch.memberIds;
      patch = { ...patch, memberIds: bookmarkMembers(scope) };
    }
    const result = store.updateBookmarkById(PROJECT.id, id, patch, expectedRevision);
    if (!result || result.conflict) return result;
    const bm = result.bookmark;
    const diff = diffViewScopes(result.prev, bm);
    store.appendEvent(PROJECT.id, {
      op: 'bookmark.save',
      actor,
      target: bm.name,
      before: bookmarkEventPayload(result.prev),
      after: { ...bookmarkEventPayload(bm), view: viewSnapshot(bm) },
      ctx: {
        bookmarkId: bm.id,
        bookmarkName: bm.name,
        action: 'update',
        milestone: true,
        ...(diff.changed ? { diffSummary: diff.summary } : {}),
      },
    });
    // 和书签写在同一个事务里：保存过的改动不能再以草稿的样子冒出来
    dropDraft(PROJECT.id, { canvas, bookmarkId: bm.id, scope: bm }, { saved: true });
    return result;
  });
}

/** 本机来源白名单：Electron / 浏览器都用 127.0.0.1 或 localhost 打开 */
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

/**
 * 写接口守卫：拒绝跨站来源与非 JSON 请求。
 * Origin 为空时放行（curl、同源导航不带 Origin）；跨站带 application/json 的请求
 * 会先触发预检，这里不回应预检，浏览器侧根本发不出来，415 再兜住 text/plain 表单提交。
 */
/** 全局配置写守卫（如 AI API 配置）：校验本机来源与 JSON 类型，不因工程切换/AI 刷新锁死全局配置保存。 */
function guardLocalJson(req, res) {
  const origin = req.headers.origin;
  if (origin && !LOCAL_ORIGIN.test(origin)) {
    json(res, { ok: false, error: 'forbidden origin' }, 403);
    return false;
  }
  const type = String(req.headers['content-type'] || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (type !== 'application/json') {
    json(res, { ok: false, error: 'unsupported media type' }, 415);
    return false;
  }
  return true;
}

function guardWrite(req, res) {
  if (!guardLocalJson(req, res)) return false;
  if (!currentSession(req) || (req.headers['x-callgraph-project'] !== undefined &&
      Number(req.headers['x-callgraph-project']) !== PROJECT.id)) {
    json(res, { ok: false, error: '工程正在切换或请求所属工程已改变，请刷新后重试' }, 409);
    return false;
  }
  return true;
}

function currentSession(req, allowSwitch = false) {
  const expected = req.headers['x-callgraph-session'];
  return req.sessionRevision === sessionRevision &&
    (expected === undefined || Number(expected) === sessionRevision) && (!switching || allowSwitch);
}

function sessionConflict(res) {
  return json(res, { ok: false, error: '工程已切换，请刷新后重试' }, 409);
}

function responseSignal(res) {
  const controller = new AbortController();
  const closed = () => { if (!res.writableEnded) controller.abort(); };
  if (res.destroyed) closed();
  else res.once('close', closed);
  return controller.signal;
}

/**
 * 读取 JSON body：Buffer 分片收集（多字节字符不会跨片被截断）+ 体积上限 + 顶层结构校验。
 * 失败时响应已写好，调用方只需 catch 掉拒绝。
 */
function readJson(req, res, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (code, msg, drain = false) => {
      if (done) return;
      done = true;
      json(res, { ok: false, error: msg }, code);
      if (drain) {
        // 继续排空入站数据再断开：带着未读数据直接 destroy 会发 RST，客户端可能收不到 413
        req.resume();
        const timer = setTimeout(() => req.destroy(), 2000);
        timer.unref?.();
        req.on('end', () => {
          clearTimeout(timer);
          if (!req.destroyed) req.destroy();
        });
      }
      reject(new Error(msg));
    };
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) return fail(413, '请求体过大', true);
      chunks.push(c);
    });
    req.on('error', () => fail(400, '读取请求体失败'));
    req.on('aborted', () => fail(400, '请求已中断'));
    req.on('end', () => {
      if (done) return;
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return fail(400, 'body 不是合法 JSON');
      }
      if (!isPlainObject(parsed)) return fail(400, 'body 必须是 JSON 对象');
      if (!currentSession(req, req.switchRequest)) {
        return fail(409, '工程已切换，请刷新后重试');
      }
      done = true;
      resolve(parsed);
    });
  });
}

/**
 * 流式回传文件：打开失败时若还没发头就回 500，已发头则直接断开，
 * 避免 ReadStream 的 error 事件没人接导致进程退出。
 */
function sendFile(res, file, headers) {
  const rs = fs.createReadStream(file);
  rs.on('error', (err) => {
    console.error(`[文件] 读取失败 ${file}:`, err.message);
    if (!res.headersSent) json(res, { ok: false, error: '文件读取失败' }, 500);
    else res.destroy();
  });
  rs.once('open', () => {
    res.writeHead(200, headers);
    rs.pipe(res);
  });
  res.on('close', () => rs.destroy());
}

/**
 * 布局存档按「入口函数 + 布局模式」隔离。
 * 不同入口的子图节点集合与文件框位置完全不同，绝对坐标不可跨视图复用，
 * 否则会出现函数节点脱离所属文件框、散落到框外的问题。
 */
const layoutKey = (rootId, mode) => `${rootId || ''}::${mode}`;

const CANVAS_SNAPSHOT_LIMIT = 200;
// 画布最多显示 600 个节点，快照完整时查看布局不必重新排版。
const CANVAS_VIEW_LIMIT = 600;
const canvasNumber = (value) => Number.isFinite(value) && Math.abs(value) <= 1_000_000;
const canvasRect = ({ id, x, y, w, h }) => ({ id, x, y, w, h });
const canvasNode = (node) => ({ ...canvasRect(node), name: node.name, kind: node.kind, file: node.file });

function sanitizeCanvasLayout(raw) {
  if (!isPlainObject(raw) || typeof raw.root !== 'string' || raw.root.length > 32_000 ||
      !['group', ...LAYOUT_MODES].includes(raw.mode) || !Array.isArray(raw.nodes)) return null;
  const rects = (items, nodes = false) => {
    if (!Array.isArray(items)) return null;
    const byId = new Map();
    for (const item of items.slice(0, CANVAS_VIEW_LIMIT)) {
      if (!isPlainObject(item) || typeof item.id !== 'string' || item.id.length > 1024 ||
          (nodes && !item.id) || byId.has(item.id) ||
          ![item.x, item.y, item.w, item.h].every(canvasNumber) || item.w <= 0 || item.h <= 0) continue;
      byId.set(item.id, canvasRect(item));
    }
    return byId;
  };
  const dimension = (n) => canvasNumber(n) && n >= 0 ? n : undefined;
  return {
    root: remapLayoutRoot(raw.root, MODEL), mode: raw.mode,
    width: dimension(raw.width), height: dimension(raw.height),
    nodes: rects(raw.nodes, true), groups: rects(raw.groups), containers: rects(raw.containers),
  };
}

// 找出移动轴上第一个无冲突的位置。均匀分布时整排节点使用同一偏移。
function clearCanvasAxis(rects, obstacles, axis, direction = 1) {
  const [across, length, breadth] = axis === 'x' ? ['y', 'w', 'h'] : ['x', 'h', 'w'];
  const blocked = [];
  for (const rect of rects) for (const other of obstacles) {
    if (rect[across] >= other[across] + other[breadth] || other[across] >= rect[across] + rect[breadth]) continue;
    const low = other[axis] - rect[axis] - rect[length];
    const high = other[axis] + other[length] - rect[axis];
    blocked.push(direction > 0 ? [low, high] : [-high, -low]);
  }
  let offset = 0;
  for (const [low, high] of blocked.sort((a, b) => a[0] - b[0])) {
    if (low >= offset) break;
    offset = Math.max(offset, high);
  }
  return direction * offset;
}

function arrangedTargets(nodes, positions, groupMode) {
  return nodes.flatMap(node => {
    const position = positions?.[node.id];
    return position?.arrangedFor === groupMode && [position.x, position.y].every(Number.isFinite)
      ? [{ node, x: position.x, y: position.y }] : [];
  });
}

const rectangleOverlapArea = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

function discardCollidingArrangements(nodes, targets) {
  const moves = new Map(targets.filter(({ node, x, y }) => node.x !== x || node.y !== y)
    .map(({ node, x, y }) => [node, { x, y, w: node.w, h: node.h }]));
  while (moves.size) {
    const blocked = new Set();
    for (const [node, target] of moves) {
      for (const other of nodes) {
        if (node === other || rectangleOverlapArea(target, moves.get(other) || other) <=
            rectangleOverlapArea(node, other) + 0.01) continue;
        blocked.add(node);
        if (moves.has(other)) blocked.add(other);
      }
    }
    if (!blocked.size) break;
    // 某个节点退回自动位置后，可能挡到另一条覆盖坐标，因此重新检查剩余移动。
    for (const node of blocked) moves.delete(node);
  }
  return targets.filter(({ node, x, y }) => moves.has(node) || (node.x === x && node.y === y));
}

function arrangementBoxGeometry(view, targets) {
  const targetByNode = new Map(targets.map(({ node, x, y }) => [node.id, { x, y, w: node.w, h: node.h }]));
  const files = new Map(view.groups.map(box => [box.id, { box, bounds: canvasRect(box), kind: 'file' }]));
  const directories = view.containers.map(box => ({ box, bounds: canvasRect(box), kind: 'dir' }));
  directories.sort((a, b) => Number(!!a.box.root) - Number(!!b.box.root) || b.box.id.length - a.box.id.length);
  const boxes = [...files.values(), ...directories];
  const touchedFiles = new Set();
  for (const { node } of targets) {
    if (files.has(node.group)) touchedFiles.add(node.group);
  }
  const expanded = new Set();
  const fitBounds = (entry, rects) => {
    if (!rects.length) return;
    const { pad, top } = contentPadding(entry);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const r of rects) {
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.w > maxX) maxX = r.x + r.w;
      if (r.y + r.h > maxY) maxY = r.y + r.h;
    }
    const left = minX - pad;
    const upper = minY - top;
    const right = maxX + pad;
    const bottom = maxY + pad;
    Object.assign(entry.bounds, { x: left, y: upper, w: Math.max(1, right - left), h: Math.max(1, bottom - upper) });
    expanded.add(entry);
  };
  const nodesByGroup = new Map();
  for (const n of view.nodes || []) {
    if (!n.group || !touchedFiles.has(n.group)) continue;
    if (!nodesByGroup.has(n.group)) nodesByGroup.set(n.group, []);
    nodesByGroup.get(n.group).push(targetByNode.get(n.id) || { x: n.x, y: n.y, w: n.w, h: n.h });
  }
  for (const groupId of touchedFiles) {
    fitBounds(files.get(groupId), nodesByGroup.get(groupId) || []);
  }
  // 从最深目录逐层向上重算祖先容器边界：节点整组移走后文件框同步收紧，不再残留旧占位导致误判碰撞。
  for (const dir of directories) {
    const children = boxes.filter(candidate => inside(dir, candidate));
    if (!children.some(child => expanded.has(child))) continue;
    if (dir.box.root) {
      const { pad, top } = contentPadding(dir);
      let minX = dir.bounds.x, minY = dir.bounds.y;
      let maxX = dir.bounds.x + dir.bounds.w;
      let maxY = dir.bounds.y + dir.bounds.h;
      for (const child of children) {
        maxX = Math.max(maxX, child.bounds.x + child.bounds.w + pad);
        maxY = Math.max(maxY, child.bounds.y + child.bounds.h + pad);
        minX = Math.min(minX, child.bounds.x - pad);
        minY = Math.min(minY, child.bounds.y - top);
      }
      Object.assign(dir.bounds, { x: minX, y: minY, w: maxX - minX, h: maxY - minY });
      expanded.add(dir);
      continue;
    }
    fitBounds(dir, children.map(child => child.bounds));
  }
  return { expanded, boxes, directories };
}

function expandedArrangementBoxes(view, targets) {
  const { expanded, boxes } = arrangementBoxGeometry(view, targets);
  for (const a of expanded) for (const b of boxes) {
    if (a !== b && !inside(a, b) && !inside(b, a) &&
        rectangleOverlapArea(a.bounds, b.bounds) > rectangleOverlapArea(a.box, b.box) + 0.01) {
      return { error: '调整后文件框或目录容器会重叠，请改用其他位置' };
    }
  }
  return { boxes: expanded };
}

function applyArrangedPositions(view, positions, groupMode, previous) {
  const arranged = arrangedTargets(view.nodes, positions, groupMode);
  if (!arranged.length) return;
  const lastApplied = previous?.layoutSlots?.aiPositions;
  const previousNodes = new Map((previous?.nodes || []).map(node => [node.id, node]));
  const retained = [], pending = [];
  for (const target of arranged) {
    const { node, x, y } = target;
    const prior = previousNodes.get(node.id);
    const applied = lastApplied?.[node.id];
    // 增量布局沿用了浏览器位置时，只应用浏览器尚未收到的新 AI 坐标。
    const alreadyApplied = applied?.x === x && applied?.y === y && prior?.x === node.x && prior?.y === node.y;
    (alreadyApplied ? retained : pending).push(target);
  }
  const candidates = discardCollidingArrangements(view.nodes, pending);
  const { boxes } = expandedArrangementBoxes(view, candidates);
  const applicable = boxes ? candidates : [];
  if (!retained.length && !applicable.length) return;
  // 增量刷新会把 layoutSlots 传回服务端。重置时据此丢弃已调整的旧几何。
  const slots = view.layoutSlots || {
    nodes: view.nodes.map(n => ({ ...canvasRect(n), file: n.file, group: n.group })),
    edges: view.edges.map(e => ({ ...e })),
    groups: view.groups.map(box => ({ ...box })),
    containers: view.containers.map(box => ({ ...box })),
    width: view.width, height: view.height, layoutDirection: view.layoutDirection,
  };
  const aiPositions = Object.fromEntries([...retained, ...applicable].map(({ node, x, y }) => [node.id, { x, y }]));
  view.layoutSlots = { ...slots, aiArranged: true, aiPositions };
  const changed = applicable.some(({ node, x, y }) => node.x !== x || node.y !== y);
  if (!changed) return;
  for (const { node, x, y } of applicable) {
    Object.assign(node, { x, y });
  }
  for (const { box, bounds } of boxes) Object.assign(box, bounds);
  routeEdges(view.nodes, view.edges, { layoutDirection: view.layoutDirection });
  for (const rect of [...view.nodes, ...view.groups, ...view.containers]) {
    if (rect.root) continue;
    view.width = Math.max(view.width, rect.x + rect.w + 24);
    view.height = Math.max(view.height, rect.y + rect.h + 24);
  }
  for (const edge of view.edges) for (const [x, y] of edge.points || []) {
    view.width = Math.max(view.width, x + 24);
    view.height = Math.max(view.height, y + 24);
  }
  for (const box of view.containers) if (box.root) Object.assign(box, { w: view.width - box.x, h: view.height - box.y });
}

/**
 * 旧存档的外部占位节点若已有真实定义，优先绑定到生产源码；各车型都有实现时取所选车型，未选则全部列出。
 * 仍有几份说不清是哪一份的同名定义时一份也不取，由页面请用户选择（见 ambiguousNames）。
 */
function remapLegacyExt(id, model) {
  if (typeof id !== 'string' || !id.startsWith('ext::')) return [id];
  const list = model._index?.byName?.get(id.slice(5));
  if (!list?.length) return [];
  const prod = list.filter((f) => !/(^|\/)(tests?|unit|stubs?|mocks?|host|sim)(\/|_|-)/i.test(f.file));
  const space = variantsOf(model), found = prod.length ? prod : list, worlds = activeWorlds(model);
  // 选定的车型没有这个函数时不拿别的车型的代替，同样请用户指明。
  const matches = found.filter(f => nodeWorlds(space, f) & worlds);
  return matches.length === 1 || (!space.none && exclusive(space, matches)) ? matches.map(f => f.id) : [];
}

/**
 * 指不到哪一份定义、但工程里有这个名字的入口：旧画布只存了名字而对应几份，或者原来的文件挪走、改名了。
 * 不替用户挑，也不悄悄丢掉：留在画布的展开范围里，用户指明或放弃之后才去掉。
 */
function unresolvedEntries(ids, model) {
  return [...new Set(ids)].flatMap((id) => {
    const node = model._index.byId.get(id);
    if (typeof id !== 'string' || id.startsWith('var::') || (node && !node.external)) return [];
    const at = id.indexOf('::'), moved = !id.startsWith('ext::'), name = id.slice(at + 2);
    if (at < 0 || id.startsWith('header::') || !model._index.byName.has(name) || (!moved && remapLegacyExt(id, model).length)) return [];
    return [{ id, name, moved }];
  });
}

/** 从画布移出或恢复函数与连线：存档、时间轴、当前状态和其他页面一起更新。 */
function setRemoved({ nodes = [], edges = [] }, restore, actor) {
  const counts = store.transaction(() => {
    const counts = store.setDeleted(PROJECT.id, { nodes, edges }, restore);
    store.appendEvent(PROJECT.id, {
      op: restore ? 'delete.restore' : 'delete',
      target: nodes.length === 1 && !edges.length ? nodes[0] : null,
      // 回放要区分节点和边，不能只留一个拼接字符串
      after: { nodes, edges, view: currentViewSnapshot() },
      ctx: canvasCtx(currentPage()),
      actor,
    });
    return counts;
  });
  for (const [ids, removed] of [[nodes, overlay.deleted.nodes], [edges, overlay.deleted.edges]]) for (const id of ids) {
    if (restore) delete removed[id];
    else removed[id] = 1;
  }
  broadcastChange(restore ? 'delete.restore' : 'delete', actor);
  return counts;
}

const outsideSources = new WeakMap();
/**
 * 当前构建配置没有编译的源文件，没有选配置时为 null。
 * 函数只在这些文件里时文件树、搜索和层级都找不到它，页面据此说明原因。
 */
function sourcesOutsideBuild(model) {
  const scanRoot = scanRootFor(root), profileId = configuredBuildProfile(scanRoot);
  if (COMPARISON || model.source === 'dot' || !(profileId || configuredStrictCompile(scanRoot))) return Promise.resolve(null);
  if (!outsideSources.has(model)) outsideSources.set(model, analysisJob('scan', () => scanRoot).then(({ files }) => {
    const inside = new Set(model.files.filter(file => !file.manual).map(file => file.rel));
    const profile = profileId && discoverBuildProfiles(scanRoot).profiles.find(p => p.id === profileId);
    return { config: profile?.label || profileId || '', files: files.filter(file => !file.isHeader && !inside.has(file.rel)) };
  }).catch((error) => { outsideSources.delete(model); throw error; }));
  return outsideSources.get(model);
}

const remapLayoutRoot = (root, model) => root.split('+').map((id) => remapLegacyExt(id, model).join('+') || id).join('+');

function legacyManualKeys(layout, root, mode, model) {
  const suffix = `::${mode}`;
  const canonicalKey = layoutKey(root, mode);
  return Object.keys(layout).filter((key) => key !== canonicalKey && key.endsWith(suffix) &&
    layout[key]?.manual?.length && layoutKey(remapLayoutRoot(key.slice(0, -suffix.length), model), mode) === canonicalKey);
}

const CALL_KINDS = new Set(['direct', 'macro', 'fnptr']);

/** 预览可临时指定车型："all" 或标签列表，如 "Z144"、"Z144/hw1"。 */
function chosenWorlds(model, variant) {
  const space = variantsOf(model);
  return variant === 'all' ? space.all : space.maskOf(variant.split(',').filter(Boolean)) || space.all;
}

/** 同样的展开范围不限车型时会遇到哪些车型的函数，供用户选择按哪个车型添加。 */
function variantChoices(model, root, { up, down }) {
  const space = variantsOf(model);
  if (space.none) return [];
  const names = new Map(), replaced = new Set();
  for (const node of subgraph(model, root, { up, down, maxNodes: 600, includeVariables: false }).nodes) {
    if (space.replacedBy(node.file).length) replaced.add(node.name);
    for (const label of space.tag(node.file).split('/').filter(Boolean)) {
      if (!names.has(label)) names.set(label, new Set());
      names.get(label).add(node.name);
    }
  }
  return space.dimensions.map(({ id, name, values }, d) => {
    const own = values.filter(value => names.has(value)).map(value => ({ value, functions: names.get(value).size }));
    // 有的车型没有自己的一份时，它们用公共的那份，或者根本没有这个函数；这也是一种选择。
    const uneven = own.length && (replaced.size || own.length < values.length || new Set(own.map(({ functions }) => functions)).size > 1);
    return { id, name, values: [...own, ...(uneven ? [{ value: space.rests[d], functions: replaced.size, rest: true }] : [])] };
  }).filter(({ values }) => values.length > 1);
}

function previewRecommendations(root, model, comparison, hiddenNodes, nodes, edges, worlds) {
  const sourceModel = comparison ? (comparison.afterModel._index.byId.has(root)
    ? comparison.afterModel : comparison.beforeModel) : model;
  const contexts = taskPeriods(sourceModel);
  const periods = { has: id => contexts.has(id), get: id => periodsWithin(sourceModel, contexts.get(id) || [], worlds) };
  const { byId, inAdj, outAdj } = sourceModel._index;
  const nodeInfo = (id) => {
    const fn = byId.get(id);
    return fn ? { id, name: fn.name, file: fn.file, line: fn.line, ...identify(sourceModel, fn) } : { id, name: id };
  };
  // 建议只看所选车型；预览起点自己属于某个车型时，也不推荐别的车型的函数。
  const walk = variantWalk(sourceModel), here = walk.start(root, worlds) || walk.start(root);
  const reachable = (edge, id) => (walk.step(here, edge, id) & worlds) !== 0n;
  const candidate = (id) => ({ ...nodeInfo(id), taskPeriods: periods.get(id) || [] });
  // 预览只附第一页，入口较多时通过 trace-to-task 续查完整路径。
  const trace = traceToTasks(sourceModel, root, { worlds });
  const taskChains = trace.upstreamChains.flatMap(({ path, taskId }, i) => {
    const task = trace.upstreamTasks[i];
    const nodes = path.map(nodeInfo);
    return task.periods.map(({ us, source }) => ({ taskId, taskName: task.name, us, source, path, nodes }));
  });
  const isRealFn = (id) => !id.startsWith('ext::') && !byId.get(id)?.external;
  const directCalls = (outAdj.get(root) || []).filter(e => CALL_KINDS.has(e.kind) && isRealFn(e.to) && reachable(e, e.to));
  // 只写了名字、链接不到任何一份的直接调用：工程里有同名定义时告诉页面有几份，由用户指明。
  // 所看的车型没有这个函数、别的车型才有时，另外写明是哪些车型没有。
  const space = variantsOf(sourceModel), gaps = new Map();
  for (const e of outAdj.get(root) || []) if (CALL_KINDS.has(e.kind) && e.to.startsWith('ext::')) {
    const absentIn = tellAbsent(space, e, here & worlds || worlds);
    if (!e.absent || absentIn) gaps.set(e.to.slice(5), absentIn);
  }
  const unlinked = [...gaps].map(([name, absentIn]) => ({ name, definitions: sourceModel._index.byName.get(name)?.length || 0, ...(absentIn && { absentIn }) })).filter(item => item.definitions);
  const numbers = callNumbers(callSequence(sourceModel, root));
  const callees = [...new Set(directCalls.map(e => e.to))].map(id => ({
    ...candidate(id), callNumbers: numbers.get(id) || [],
  })).sort((a, b) => (parseInt(a.callNumbers[0], 10) || Infinity) - (parseInt(b.callNumbers[0], 10) || Infinity));
  const callers = [...new Set((inAdj.get(root) || []).filter(e => CALL_KINDS.has(e.kind) && isRealFn(e.from) && reachable(e, e.from)).map(e => e.from))].slice(0, 8);
  const siblings = callers.flatMap(callerId => {
    const orders = callNumbers(callSequence(sourceModel, callerId));
    const target = orders.get(root);
    if (!target?.length) return [];
    return [...orders].filter(([id]) => id !== root && isRealFn(id) && (nodeWorlds(variantsOf(sourceModel), byId.get(id)) & here)).map(([id, callNumbers]) => {
      const position = parseInt(callNumbers.at(-1), 10) < parseInt(target[0], 10) ? 'before'
        : parseInt(callNumbers[0], 10) > parseInt(target.at(-1), 10) ? 'after' : 'same';
      return { ...candidate(id), callerId, callerName: nodeInfo(callerId).name, callNumbers, position };
    });
  });
  return {
    target: { id: root, name: model._index.byId.get(root)?.name || root, taskPeriods: periods.get(root) || [] },
    taskChains, taskChainTotal: trace.totalTasks, taskChainNextOffset: trace.nextOffset,
    callSequence: { callees, siblings }, hiddenIds: Object.keys(hiddenNodes), ...(unlinked.length ? { unlinked } : {}),
    // 周边建议沿用预览节点与边的精简协议，周期和序号单独返回。
    relatedPeriods: nodes.filter(node => periods.has(node.id)).map(node => [node.id, periods.get(node.id)]),
    edgeOrders: edges.map(callOrderForEdges(model, comparison)),
  };
}

function callOrderForEdges(model, comparison, visibleNodes = null) {
  const orders = new Map();
  return (e) => {
    if (!CALL_KINDS.has(e.kind) || e.headerReference) return undefined;
    const version = comparison && !e.versions?.includes('after') ? 'before' : 'after';
    const orderKey = version + ':' + e.from;
    if (!orders.has(orderKey)) {
      const source = comparison ? comparison[version + 'Model'] : model;
      orders.set(orderKey, callNumbers(callSequence(source, e.from), visibleNodes));
    }
    return orders.get(orderKey).get(e.to);
  };
}

// 先按实际画出的调用边分组，再在调用方内部连续编号。即使目标节点仍在，移出的线也不占号。
function ordersOnCanvas(edges, { model, singles } = {}) {
  const callers = new Map(), orders = new Map();
  for (const edge of edges) {
    if (!CALL_KINDS.has(edge.kind) || edge.headerReference) continue;
    if (!callers.has(edge.from)) callers.set(edge.from, []);
    callers.get(edge.from).push(edge);
  }
  for (const [caller, outgoing] of callers) {
    const visible = visibleCallOrderMap({ edges: outgoing }, caller);
    // 代表边可能合并了同一行的多处调用，不能只看边数或行数。
    if (model && visible.size === 1 && hasMultipleCallSites(model._index.outAdj.get(caller) || [], visible)) {
      visible.values().next().value.edge.multipleCallSites = true;
    }
    const single = singles && !hasVisibleCallSequence(visible);
    for (const { edge, order } of visible.values()) {
      const key = edgeKeyOf(edge);
      orders.set(key, order);
      if (single) singles.add(key);
    }
  }
  return orders;
}

// 旧 AI 编号属于当时的画布。切换书签或缩小范围时只调整本次视图，不改原始标注或手填编号。
function canvasCallLabels(orders, viewOverlay, singles) {
  const replacements = new Map();
  if (COMPARISON || viewOverlay.edges !== overlay.edges) return replacements;
  const stale = new Map();
  for (const [key, order] of orders) {
    const ov = viewOverlay.edges[key];
    if (!ov) continue;
    const call = normalizeLabels(ov.labels ?? ov.label).find(l => l.preset === 'call');
    if (call && callLabelOrder(call.text) && (singles.has(key) || callLabelOrder(call.text) !== order)) stale.set(key, call.text);
  }
  for (const key of store.aiCallLabels(PROJECT.id, stale)) {
    const ov = viewOverlay.edges[key];
    const labels = normalizeLabels(ov.labels ?? ov.label);
    // 只调整已核实来源的第一条编号，不连带隐藏同一条线上用户另加的文字。
    const call = labels.find(l => l.preset === 'call');
    replacements.set(key, singles.has(key)
      ? labels.filter(l => l !== call)
      : labels.map(l => l === call ? { ...l, text: LABEL_PRESETS.call.text + orders.get(key) } : l));
  }
  return replacements;
}

async function canvasLabelScope(page) {
  const scope = viewSnapshot(page || {});
  const { nodes, edges, callOrders, callLabels } = await buildView(scope.roots, scope.up, scope.down, scope.group, null, {
    want: scope.vars, skip: scope.hiddenVars, omitted: scope.omitted, memberIds: scope.memberIds, expansions: scope.expansions,
    groupMode: scope.groupMode, labelScope: true,
  });
  const nodeIds = new Set(nodes.filter(n => n.kind !== 'var').map(n => n.id));
  const edgeMap = new Map(edges.filter(e => !e.headerReference && nodeIds.has(e.from) && nodeIds.has(e.to))
    .map(e => [edgeKeyOf(e), e]));
  return { nodeIds, edgeMap, callOrders, callLabels };
}

async function buildView(
  rootIds,
  up,
  down,
  group = true,
  dfNode = null,
  varSel = {},
  // 时间轴回看时传历史 overlay：视图构建逻辑完全复用，只是输入换了一份
  viewOverlay = overlay,
  previous = null
) {
  const projectId = PROJECT.id;
  const revision = sessionRevision;
  const model = MODEL;
  const assertCurrent = () => {
    if (revision !== sessionRevision) throw new Error('工程已切换，请刷新后重试');
  };
  const layoutElk = (...args) => analysisJob('layout', () => args, { signal: varSel.signal });
  if (varSel.omitted?.length && !COMPARISON) {
    // 只给本次取图叠加局部遮罩，不向工程写入，也不影响调用查询。
    const nodes = { ...viewOverlay.deleted.nodes }, edges = { ...viewOverlay.deleted.edges };
    for (const key of varSel.omitted) {
      const target = key.startsWith('n:') ? nodes : edges;
      Object.defineProperty(target, key.slice(2), { value: 1, enumerable: true, configurable: true });
    }
    viewOverlay = { ...viewOverlay, deleted: { nodes, edges } };
  }
  const requestedRoots = Array.isArray(rootIds) ? rootIds : rootIds ? [rootIds] : [];
  const mustAnalyzeForView = Boolean(varSel.want?.length || dfNode || requestedRoots.some((id) => id?.startsWith('var::')));
  const needCounter = Boolean((requestedRoots.length || varSel.expansions?.length) && needsCounterAnalysis(model));
  if (!COMPARISON && (mustAnalyzeForView || (needCounter && (varSel.groupMode === 'period' || (model.files?.length || 0) <= 40)))) {
    await ensureAnalysis(model);
    assertCurrent();
  } else if (!COMPARISON && needCounter && !model._df) {
    // 大工程首帧恢复普通视图时异步预热全工程数据流分析，避免冷启动卡顿数秒。
    void ensureAnalysis(model).catch(() => {});
  }
  // 多个入口各自取子图，并将旧占位入口迁移为工程内定义。
  const roots = [...new Set(requestedRoots.flatMap((id) => remapLegacyExt(id, model)))].filter(Boolean);
  // 回看和比较时画布上缺了什么由那时的代码决定，不提示。
  const pending = viewOverlay !== overlay || COMPARISON ? [] : unresolvedEntries([...requestedRoots, ...(varSel.expansions || []).map(s => s.root)], model);
  const unresolved = pending.length ? { ambiguousNames: [...new Set(pending.map(({ name }) => name))],
    ...(pending.some(({ moved }) => moved) && { movedFrom: Object.fromEntries(pending.filter(({ moved }) => moved).map(({ name, id }) => [name, id.slice(0, id.indexOf('::'))])) }) } : {};
  const waiting = pending.map(({ id }) => ({ root: id, up: 0, down: 0 }));
  const perRoot = Math.max(120, Math.floor(600 / Math.max(1, roots.length)));
  const nodeMap = new Map();
  const edgeList = [];
  const seenEdge = new Set();
  let truncated = false;
  const cleanExpansions = normalizeExpansions((varSel.expansions || [])
    .flatMap((s) => remapLegacyExt(s.root, model).map((root) => ({ ...s, root })))
    .filter((s) => model._index.byId.has(s.root) && model._index.byId.get(s.root).kind !== 'var'));
  const scopes = [...roots.map((root) => ({ root, up, down })), ...cleanExpansions];
  const limit = memberLimit(varSel.memberIds, roots, cleanExpansions);
  const worlds = varSel.variant === undefined ? activeWorlds(model) : chosenWorlds(model, varSel.variant);
  for (const scope of scopes) {
    const part = subgraph(model, scope.root, { up: scope.up, down: scope.down,
      maxNodes: perRoot, includeVariables: !!COMPARISON, worlds });
    truncated ||= part.truncated;
    for (const n of part.nodes) if ((!limit || limit.has(n.id)) && !nodeMap.has(n.id)) nodeMap.set(n.id, n);
    for (const e of part.edges) {
      const k = `${e.from}|${e.to}|${e.line}|${e.kind}`;
      if (seenEdge.has(k)) continue;
      seenEdge.add(k);
      edgeList.push(e);
    }
  }
  const g = {
    root: roots[0] || null,
    roots,
    nodes: [...nodeMap.values()],
    edges: edgeList,
  };
  const recommendations = (nodes, edges) => g.root ? {
    recommendations: { ...previewRecommendations(g.root, model, COMPARISON, viewOverlay.deleted.nodes, nodes, edges, worlds),
      variantChoices: variantChoices(model, g.root, { up, down }) },
  } : {};
  // 局部范围补当前已显示节点之间的关系，不带入邻接函数；同时补齐当前可见节点之间经 AI 核实的推断调用边。
  const allowedIds = new Set(nodeMap.keys());
  for (const scope of cleanExpansions) {
    const part = subgraph(model, scope.root, { up: 1, down: 1, maxNodes: 600, includeVariables: !!COMPARISON, allowedIds });
    for (const e of part.edges) {
      const k = `${e.from}|${e.to}|${e.line}|${e.kind}`;
      if (!seenEdge.has(k)) { seenEdge.add(k); edgeList.push(e); }
    }
  }
  for (const e of model.edges) {
    if (!e.inferred || !allowedIds.has(e.from) || !allowedIds.has(e.to)) continue;
    const k = `${e.from}|${e.to}|${e.line}|${e.kind}`;
    if (!seenEdge.has(k)) { seenEdge.add(k); edgeList.push(e); }
  }
  truncated ||= g.nodes.length > 600;
  if (g.nodes.length > 600) {
    g.nodes = g.nodes.slice(0, 600);
  }
  // 过滤用户删掉的函数与连线。文件框 / 目录容器是从节点推导出来的，
  // 所以某个文件或目录里的函数被删空时，对应层级会自动消失
  // 页面、脚本或旧书签仍可能提交车型划分变化前的变量 id。
  const stale = [...(varSel.want || []), ...(varSel.skip || [])].some(id => !model._index.byId.has(id) && !model._df?.byId.has(id));
  const currentIds = stale && model._df && !COMPARISON ? variableRemapper(model).idsOf : id => [id];
  const wantVars = new Set((varSel.want || []).flatMap(currentIds));
  const skipVars = new Set((varSel.skip || []).flatMap(currentIds));

  // 挑选窗口要列出移出过的函数并注明，不能让它们悄悄消失。
  let alive = g.nodes.filter((n) => (varSel.picker || !viewOverlay.deleted.nodes[n.id]) &&
    !(viewOverlay !== overlay && n.manual && !viewOverlay.manualNodes?.[n.id]));
  // 时间轴回看：补回当时存在但后来被永久删除的手工函数
  if (viewOverlay !== overlay && viewOverlay.manualNodes) {
    const presentIds = new Set(alive.map((n) => n.id));
    const wantedIds = new Set([...roots, ...(varSel.expansions || []).map((s) => s.root)]);
    for (const [id, entry] of Object.entries(viewOverlay.manualNodes)) {
      if (entry.kind !== 'fn' || !wantedIds.has(id) || presentIds.has(id) || viewOverlay.deleted.nodes[id]) continue;
      alive.push(toManualModelNode(entry));
      presentIds.add(id);
    }
  }
  // 右侧面板里被取消勾选的全局变量：连节点带边一起去掉
  if (COMPARISON?.excludePaths?.length) alive = alive.filter(n => !matchesNodePath(model, n.id, COMPARISON.excludePaths));
  if (skipVars.size) alive = alive.filter((n) => !(n.kind === 'var' && skipVars.has(n.id)));
  const aliveIds = new Set(alive.map((n) => n.id));
  let viewEdges = g.edges.filter(
    (e) =>
      aliveIds.has(e.from) &&
      aliveIds.has(e.to) &&
      !viewOverlay.deleted.edges[edgeKeyOf(e)] &&
      !(e.kind === 'var' && (skipVars.has(e.to) || skipVars.has(e.from)))
  );
  let clean = alive.map(({ bodyTokens, ...rest }) => rest);
  // 右侧面板里勾选的全局变量：补节点 + 视图内函数对它的引用边
  if (wantVars.size) {
    const ids = new Set(clean.map((n) => n.id));
    const df = model._df;
    for (const id of wantVars) {
      if (ids.has(id) || skipVars.has(id) || viewOverlay.deleted.nodes[id]) continue;
      const indexed = model._index.byId.get(id);
      const histManual = viewOverlay !== overlay ? viewOverlay.manualNodes?.[id] : null;
      const rawDef = df?.byId.get(id) || (indexed?.kind === 'var' ? indexed : null);
      const def = viewOverlay !== overlay && (!rawDef || rawDef.manual)
        ? (histManual?.kind === 'var' ? toManualModelNode(histManual) : null)
        : rawDef;
      if (!def) continue;
      clean.push({
        ...(COMPARISON ? def : {}),
        id,
        name: def.name,
        kind: 'var',
        file: def.file,
        line: def.line,
        typeText: def.typeText,
        isStatic: !!def.isStatic,
        isConst: !!def.isConst,
        ...(def.manual ? { manual: true } : {}),
        params: [],
      });
      ids.add(id);
    }
    // 引用关系：视图内的函数 → 该变量（AST 索引里记着每个变量的写者/读者）
    const seen = new Set(viewEdges.filter((e) => e.kind === 'var').map((e) => `${e.from}|${e.to}`));
    const varEdgeOf = new Map(); // fnId|varId → edge，读写合并成一条
    const pushVarEdge = (fnId, varId, via) => {
      if (!ids.has(fnId) || !ids.has(varId)) return;
      const k = `${fnId}|${varId}`;
      const prev = varEdgeOf.get(k);
      if (prev) {
        if (prev.via !== via) prev.via = '读写';
        return;
      }
      if (seen.has(k)) return;
      seen.add(k);
      const def = (df && df.byId.get(varId)) || model._index.byId.get(varId);
      const edge = {
        from: fnId,
        to: varId,
        callee: def ? def.name : varId,
        kind: 'var',
        line: 0,
        via,
      };
      varEdgeOf.set(k, edge);
      viewEdges.push(edge);
    };
    if (df) {
      for (const id of wantVars) {
        for (const fnId of df.writers.get(id) || []) pushVarEdge(fnId, id, '写');
        for (const fnId of df.readers.get(id) || []) pushVarEdge(fnId, id, '读');
      }
    } else {
      for (const e of model.edges) {
        if (e.kind !== 'var' || !wantVars.has(e.to)) continue;
        pushVarEdge(e.from, e.to, e.via || '变量');
      }
    }
  }

  // 画布范围里有、当前代码里没有的函数和变量（改了名、换了分支）：告诉页面，免得当成用户移走的
  const known = (id) => model._index.byId.has(id) || model._df?.byId.has(id) || !!viewOverlay.manualNodes?.[id];
  const missing = COMPARISON ? [] : [...new Set([...roots, ...(varSel.expansions || []).flatMap((s) => remapLegacyExt(s.root, model)),
    ...wantVars])].filter((id) => id && !known(id) && !pending.some((entry) => entry.id === id));

  if (!clean.length) {
    if (varSel.labelScope) return { nodes: [], edges: [], callOrders: new Map(), callLabels: new Map() };
    if (varSel.preview) return { nodes: [], edges: [], projectId, truncated, ...recommendations([], []),
      ...(COMPARISON ? { comparison: comparisonInfo() } : {}) };
    const groupMode = varSel.groupMode || (group ? 'file' : 'flat');
    const emptyLayout = previous ? await layoutElk([], [], { group, groupMode, rootLabel: ROOT_LABEL, previous })
      : emptyCanvasView(groupMode);
    assertCurrent();
    return { ...emptyLayout, ...unresolved, root: g.root, roots, groupMode,
      empty: true, projectId, expansions: [...cleanExpansions, ...waiting], missing, comparison: COMPARISON ? { ...comparisonInfo(), shownNodes: 0, truncated } : null };
  }

  // 数据流（按需展开）：把相关的函数也拉进视图，否则只有连线看不到两端
  if (dfNode) {
    const flows = dataflowOf(model, dfNode);
    const ids = new Set(clean.map((n) => n.id));
    for (const f of flows) {
      for (const id of [f.from, f.to]) {
        if (ids.has(id) || viewOverlay.deleted.nodes[id]) continue;
        const fn = model._index.byId.get(id);
        if (!fn) continue;
        const { bodyTokens, ...rest } = fn;
        clean.push(rest);
        ids.add(id);
      }
    }
    for (const f of flows) {
      if (!ids.has(f.from) || !ids.has(f.to)) continue;
      viewEdges.push({
        from: f.from,
        to: f.to,
        callee: f.varName,
        kind: 'dataflow',
        line: 0,
        via: f.varName,
      });
    }
  }

  // 恢复手工关系和当前布局模式下的 AI 坐标，旧固定坐标和折线仍保持原有兼容行为。
  const mode = group ? 'group' : 'flat';
  const layout = viewOverlay.layout || {};
  const layoutRoot = roots.join('+');
  const slot = layout[layoutKey(layoutRoot, mode)];
  const manual = slot?.manual;
  const byId = new Map(clean.map((n) => [n.id, n]));
  // 比较模式的 roots 是「保留+选中」的合集，和存手工关系时的原视图槽位键对不上；
  // 改为从全部槽位按「两端都在当前图上」找回，按端点对去重，保证手工关系仍可见。
  const manualPool = COMPARISON
    ? Object.values(layout).flatMap((s) => s?.manual || [])
    : manual?.length ? manual : legacyManualKeys(layout, layoutRoot, mode, model).flatMap((key) => layout[key].manual);
  const seenManual = new Set();
  for (const m of manualPool) {
    const mk = `${m.from}\u0000${m.to}`;
    if (seenManual.has(mk)) continue;
    seenManual.add(mk);
    if (!byId.has(m.from) || !byId.has(m.to) || viewOverlay.deleted.edges[edgeKeyOf({ ...m, line: 0 })]) continue;
    // 已有同向行号 0 边（如合并后的变量读写边）时不重复注入手工边，避免边键冲突。
    if (viewEdges.some((e) => e.from === m.from && e.to === m.to && e.line === 0)) continue;
    viewEdges.push({ from: m.from, to: m.to, callee: byId.get(m.to).name,
      kind: 'manual', line: 0, via: '手动', manual: true });
  }
  if (COMPARISON) {
    const ids = new Set(clean.map((n) => n.id));
    viewEdges = [...model.edges, ...(model.headerEdges || []).map((e) => ({ ...e, change: 'existing' })),
      ...viewEdges.filter((e) => e.manual)].filter((e) => ids.has(e.from) && ids.has(e.to));
  }
  // 放在所有补边（包括推断调用和比较图）之后，预览、导出及调用序计算之前。读写、手工连线不受限制。
  const taskTargets = new Map(cleanExpansions.filter(s => s.taskTargets && !roots.includes(s.root))
    .map(s => [s.root, new Set(s.taskTargets)]));
  viewEdges = viewEdges.filter(e => !viewOverlay.deleted.edges[edgeKeyOf(e)] &&
    (!taskTargets.has(e.from) || !CALL_KINDS.has(e.kind) || e.manual || taskTargets.get(e.from).has(e.to)))
    .map((e) => COMPARISON ? comparisonStatus(e, COMPARISON.statusOverrides.edges, e.comparisonKey || edgeKeyOf(e))
      : { ...e, change: viewOverlay.edges?.[annotationEdgeKey(viewOverlay.edges, e, model)]?.change || 'existing' });
  if (COMPARISON) clean = clean.map((n) => comparisonStatus(n, COMPARISON.statusOverrides.nodes, n.id));
  const macroNameMode = macroNameDefault();
  clean = clean.map((n) => withMacroName(n, viewOverlay, macroNameMode));
  if (varSel.preview) return {
    nodes: clean.map((n) => ({ id: n.id, name: n.name, file: n.file, line: n.line, kind: n.kind, ...identify(model, n),
      ...(viewOverlay.deleted.nodes[n.id] ? { hidden: true } : {}),
      ...(COMPARISON ? comparisonItem(n) : {}) })),
    edges: viewEdges.map(({ from, to, kind, line, change, ambiguous }) => ({ from, to, kind, line, change, ...(ambiguous ? { ambiguous } : {}) })),
    projectId,
    truncated,
    ...(COMPARISON ? { comparison: comparisonInfo() } : {}),
    ...recommendations(clean, viewEdges),
  };
  clean = withTaskPeriods(clean, model, COMPARISON, worlds).map((n) => ({ ...publicNode(n), ...identify(model, n) }));
  const visibleNodes = new Set(clean.map((n) => n.id));
  const getCallOrder = callOrderForEdges(model, COMPARISON, visibleNodes);
  for (const e of viewEdges) {
    const numbers = getCallOrder(e);
    if (numbers) e.callNumbers = numbers;
  }
  const singles = new Set();
  const callOrders = ordersOnCanvas(viewEdges, COMPARISON ? {} : { model, singles });
  const callLabels = canvasCallLabels(callOrders, viewOverlay, singles);
  if (varSel.labelScope) return { nodes: clean, edges: viewEdges, callOrders, callLabels };
  if (!COMPARISON) {
    for (const e of viewEdges) {
      const order = callOrders.get(edgeKeyOf(e));
      if (order && e.callNumbers?.length) e.callNumbers = [String(order)];
    }
  }
  const groupMode = varSel.groupMode || (group ? 'file' : 'flat');
  const folding = !COMPARISON && varSel.foldFamilies?.length;
  if (folding) {
    // 重新检查本图的有效标注，避免在打开预览期间把刚改过的成员折叠掉。
    const nodes = clean.map(n => {
      const ov = viewOverlay.nodes?.[n.id];
      return { ...n, note: ov?.note, color: ov?.color, tag: ov?.tag, change: ov?.change || 'existing' };
    });
    const edges = viewEdges.map(e => {
      if (e.kind !== 'var') return e;
      const ov = viewOverlay.edges?.[annotationEdgeKey(viewOverlay.edges, e, model)];
      return { ...e, labels: normalizeLabels(ov?.labels ?? ov?.label) };
    });
    ({ nodes: clean, edges: viewEdges } = foldVariableFamilies({ nodes, edges, truncated }, model._df, varSel.foldFamilies));
    previous = null;
  }
  const positions = COMPARISON || folding ? null : slot?.nodes;
  if (previous?.layoutSlots?.aiArranged && !clean.some(n => positions?.[n.id]?.arrangedFor === groupMode)) previous = null;
  const anchors = COMPARISON || folding ? [] : varSel.anchors;
  const layoutOptions = { group, groupMode, rootLabel: ROOT_LABEL, anchors };
  const ordinary = !COMPARISON && !folding && viewOverlay === overlay;
  const graph = ordinary ? canvasGraph(clean, viewEdges, layoutOptions) : null;
  const last = varSel.restore && ordinary && !previous ? canvasMemory.layout(projectId) : null;
  if (!anchors?.length && last && last.graph !== graph && last.laid.groupMode === groupMode) previous = last.laid;
  const laid = !anchors?.length && last?.graph === graph ? last.laid : await layoutElk(clean, viewEdges, { ...layoutOptions, previous });
  assertCurrent();
  const arrangement = ordinary ? { graph, laid: structuredClone({ ...laid, groupMode }) } : null;
  if (!anchors?.length || varSel.aiLayout) applyArrangedPositions(laid, positions, groupMode, previous);

  // 比较视图只隐藏自动着色，保留差分事实和用户手动调整的状态。
  const uncolored = COMPARISON?.excludeColorPaths?.length
    ? new Set(laid.nodes.filter(n => matchesNodePath(model, n.id, COMPARISON.excludeColorPaths)).map(n => n.id)) : null;
  const inSelectedFiles = COMPARISON?.selectedFiles?.length ? matchesChange([], COMPARISON.selectedFiles) : null;
  // 合并标注 + 变更状态
  for (const n of laid.nodes) {
    if ((uncolored?.has(n.id) || (inSelectedFiles && !inSelectedFiles(model._index.byId.get(n.id)))) && n.statusSource !== 'manual') n.skipChangeColor = true;
    const ov = viewOverlay.nodes?.[n.id];
    if (ov) Object.assign(n, { note: ov.note, color: COMPARISON ? undefined : ov.color, tag: ov.tag });
    // 既存 / 変更 / 追加 / 削除，前端据此决定背景色与线框样式
    n.change = COMPARISON ? n.change || 'existing' : (ov && ov.change) || 'existing';
    n.kind = n.kind === 'var' ? 'var' : 'fn';
  }
  for (const e of laid.edges) {
    if ((uncolored?.has(e.from) || uncolored?.has(e.to) || (inSelectedFiles && !inSelectedFiles(model._index.byId.get(e.from)))) && e.statusSource !== 'manual') e.skipChangeColor = true;
    const ov = viewOverlay.edges?.[COMPARISON ? edgeKeyOf(e) : annotationEdgeKey(viewOverlay.edges, e, model)];
    // 原有 / 新增 / 删除
    e.change = COMPARISON ? e.change || 'existing' : (ov && ov.change) || 'existing';
    // 连线标签（一线可多条）：统一在这里规整，前端与导出拿到的都是干净数据。
    // 旧库存的是单条 label，读出来同样归成数组；e.label 保留为首条做兼容
    const labels = callLabels.get(edgeKeyOf(e)) ?? normalizeLabels(ov ? ov.labels ?? ov.label : null);
    if (labels.length) {
      e.labels = labels;
      e.label = labels[0];
    }
  }
  const view = { ...laid, ...unresolved, root: g.root, roots, groupMode, expansions: [...cleanExpansions, ...waiting], missing, truncated, layoutEngine: 'elk', projectId, macroNameMode,
    ...(!roots.length && !cleanExpansions.length ? { empty: true } : {}),
    comparison: COMPARISON ? { ...comparisonInfo(), shownNodes: laid.nodes.length, truncated } : null };
  const families = visibleVariableFamilies(view, model._df);
  if (families.length) view.variableFamilies = families;
  if (arrangement) viewLayouts.set(view, arrangement);
  return view;
}

// ---- MCP（AI 访问）----
// 工具桥接到进程内 HTTP（打自己的 127.0.0.1），与 UI 走同一路径：
// 校验、事件记录、持久化全部复用，时间轴里 actor=ai 可区分 AI 改动。
const mcp = createMcpServer({
  // 端口传 0 时由系统分配，listen 之后才知道真实端口，这里必须惰性取
  baseUrl: () => `http://127.0.0.1:${server.address().port}`,
  getAccess: mcpAccess,
  writeOut: async (name, buf, expected) => {
    if (expected !== sessionRevision || switching) throw new Error('工程已切换，请重新调用');
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, buf);
    return file;
  },
});

/** /mcp 专用 body 读取：JSON-RPC 允许顶层数组（批量），不能复用只认对象的 readJson */
function readRawBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        req.destroy();
        return reject(new Error('请求体过大'));
      }
      chunks.push(c);
    });
    req.on('error', () => reject(new Error('读取请求体失败')));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

// ---- 启动 ----
// 端口先开，工程在后台打开。页面立刻可以显示上次的画布和真实进度；依赖模型的接口一律等工程就绪后再回答，
// 不返回半成品。页面侧见 web/lib/startup.js。
const startup = { ready: false, phase: 'scan', done: 0, total: 0, error: null, startedAt: Date.now() };
const opening = openTarget(target, { first: true, onProgress: progress => Object.assign(startup, { done: 0, total: 0 }, progress) })
  .then(() => { startup.ready = true; });
opening.catch((error) => {
  startup.error = String(error?.message || error);
  console.error('[启动] 工程未能打开：', error);
  process.send?.({ failed: startup.error });
  process.exitCode = 1;
  // 留出时间让页面取到原因。
  setTimeout(() => process.exit(1), 400);
});

function startupState(withCanvas) {
  const { startedAt, ...state } = startup;
  const abs = path.resolve(target), project = PROJECT || store.getProjectByPath(abs);
  return { ...state, elapsedMs: Date.now() - startedAt, project: { name: project?.name || path.basename(abs), path: abs },
    ...(withCanvas && !startup.ready && project && { canvas: canvasMemory.view(project.id), page: store.getSetting('ui.last-view.' + project.id) }) };
}
/** 静态文件、启动进度和推送通道与工程内容无关，工程打开之前就能回答。 */
const servedWhileOpening = pathname => pathname === '/api/startup' || pathname === '/api/stream' ||
  !(pathname.startsWith('/api/') || pathname === '/mcp');

// 回调是 async：/mcp 端点里要 await body 读取；其他端点不受影响（同步 return 路径不变）
export const server = http.createServer(async (req, res) => {
  if (!/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(req.headers.host || '')) {
    return json(res, { ok: false, error: 'forbidden host' }, 403);
  }
  // 畸形请求目标（如 "//["）会让 new URL 抛异常，必须挡在 try 内，
  // 否则异常冒泡成未捕获异常，整个进程退出
  let u;
  try {
    u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    req.switchRequest = ['/api/switch', '/api/compare', '/api/compare/apply', '/api/compare/exit',
      '/api/parsers', '/api/parsers/diff', '/api/build-configs'].includes(u.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('bad request');
  }
  if (!startup.ready && !servedWhileOpening(u.pathname)) {
    await opening.catch(() => {});
    if (res.destroyed) return;
    if (!startup.ready) return json(res, { ok: false, error: startup.error }, 503);
  }
  // 请求体可能稍后才读完，工程身份必须在进入请求时固定。
  req.projectId = PROJECT?.id;
  req.sessionRevision = sessionRevision;

  try {
    if (u.pathname === '/api/startup') return json(res, startupState(u.searchParams.get('canvas') === '1'));
    if (req.method === 'GET' && req.headers['x-callgraph-session'] !== undefined && !currentSession(req)) {
      return sessionConflict(res);
    }
    if (req.method === 'GET' && ['/api/export/xlsx', '/api/export/html'].includes(u.pathname) &&
        ((req.headers.origin && !LOCAL_ORIGIN.test(req.headers.origin)) || req.headers['sec-fetch-site'] === 'cross-site')) {
      return json(res, { ok: false, error: 'forbidden origin' }, 403);
    }
    if (COMPARISON && ((req.method === 'POST' && /^\/api\/(overlay|delete|layout|orphans\/purge|bookmarks|session|restore|labels|mcp-task-labels)/.test(u.pathname)) ||
        u.pathname === '/api/session/export')) {
      return json(res, { ok: false, error: '比较视图仅供查看，请退出比较后编辑普通工程' }, 409);
    }
    // MCP Streamable HTTP 端点。无会话模式：不返回 Mcp-Session-Id，
    // 客户端每次 POST 都独立处理；GET/DELETE 没有对应的流 / 会话，统一 405。
    if (u.pathname === '/mcp') {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' });
        return res.end(JSON.stringify({ error: '只支持 POST' }));
      }
      // 与其他写端点同一道守卫：拒绝跨站来源与非 JSON 请求。
      // 少了这一步，任意网页都能用 text/plain 的「简单请求」（不触发预检）跨站调用工具，
      // 在 readwrite 权限下等于把改标注 / 删节点的能力开放给整个互联网。
      if (!guardWrite(req, res)) return;
      let raw;
      try {
        raw = await readRawBody(req);
      } catch (err) {
        return json(res, { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(err.message || err) } }, 400);
      }
      if (!currentSession(req)) return sessionConflict(res);
      const r = await mcp.handlePost(raw, req.projectId, req.sessionRevision);
      if (r.body === null) {
        res.writeHead(202);
        return res.end();
      }
      return json(res, r.body, r.status);
    }

    // MCP / AI 权限设置：UI 的「AI 访问」面板读写这里
    if (u.pathname === '/api/mcp-config') {
      if (req.method === 'POST') {
        if (!guardWrite(req, res)) return;
        return readJson(req, res)
          .then((p) => {
            if (!MCP_LEVELS.includes(p.level)) return bad(res, 'level 必须是 off / readonly / readwrite');
            // 环境变量锁定时库里照写，但运行权限不跟——让调用方能拿到明确反馈
            const env = String(process.env.CALLGRAPH_MCP || '').toLowerCase();
            if (MCP_LEVELS.includes(env)) {
              return json(res, {
                ok: false,
                error: `环境变量 CALLGRAPH_MCP=${env} 优先于界面设置，如需从界面控制请清掉该变量`,
                level: env,
                source: 'env',
              });
            }
            store.setSetting('mcp.access', p.level);
            json(res, { ok: true, level: p.level, source: 'setting' });
          })
          .catch(() => {});
      }
      const env = String(process.env.CALLGRAPH_MCP || '').toLowerCase();
      const level = mcpAccess();
      const source = MCP_LEVELS.includes(env) ? 'env' : store.getSetting('mcp.access', null) ? 'setting' : 'default';
      return json(res, { level, source });
    }

    // ---- 内置直连 OpenAI 兼容模型（本地 27B / 旧版接口均可） ----
    if (u.pathname === '/api/ai/config') {
      const saved = normalizeAiConfig({}, store.getSetting('ai.llm.config', DEFAULT_AI_CONFIG));
      if (req.method === 'POST') {
        if (!guardLocalJson(req, res)) return;
        let p;
        try { p = await readJson(req, res); } catch { return; }
        try {
          const next = normalizeAiConfig(p, saved);
          store.setSetting('ai.llm.config', next);
          return json(res, { ok: true, config: publicAiConfig(next), overhead: aiOverhead() });
        } catch (err) {
          return bad(res, err.message);
        }
      }
      return json(res, { ok: true, config: publicAiConfig(saved), overhead: aiOverhead() });
    }

    // 上下文芯片只显示短名称；同名定义由这里给出能区分的车型或目录。
    if (u.pathname === '/api/ai/describe' && req.method === 'POST') {
      if (!guardLocalJson(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      const wanted = Array.isArray(p.names) ? p.names.filter(name => typeof name === 'string' && name.length <= 320).slice(0, 400) : null;
      // 全局变量要等首次变量分析。页面先取得函数和文件，再带 waitVariables 问一次。
      if (wanted && p.waitVariables === true && variablesMissing()) await analysisWithin(MODEL, 300_000).catch(() => {});
      const lens = variantLens(MODEL), labels = {};
      for (const id of (Array.isArray(p.ids) ? p.ids : []).slice(0, 64)) {
        if (typeof id !== 'string') continue;
        const node = MODEL._index?.byId?.get(id);
        const twin = node ? lens.distinguish(node) : lens.distinguishFile(id, (MODEL.files || []).map(file => file.rel));
        if (twin) labels[id] = twin;
      }
      const names = wanted && describeNames(MODEL, wanted, lens);
      return json(res, { ok: true, projectId: PROJECT.id, labels, ...(names && { names }),
        ...(names && variablesMissing() && wanted.some(name => !Object.hasOwn(names, name)) && { variablesPending: true }) });
    }

    if (u.pathname === '/api/ai/source' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      const { id: projectId } = PROJECT, comparison = COMPARISON;
      try {
        const view = async query => ({ ...await readSourceView(query), ...(query.id && { tag: variantLens(MODEL).distinguish(MODEL._index.byId.get(query.id))?.tag }) });
        const text = value => typeof value === 'string' && value ? value : undefined;
        let body;
        if (text(p.a) && text(p.b)) {
          const [a, b] = await Promise.all([p.a, p.b].map(id => view({ id })));
          const diff = lineDiff(a.lines, b.lines).map(part => ({ aLine: a.from + part.a[0], aCount: part.a[1], bLine: b.from + part.b[0], bCount: part.b[1] }));
          body = { a, b, diff, differing: diff.reduce((n, part) => n + Math.max(part.aCount, part.bCount), 0) };
        } else if (text(p.id) || text(p.file)) body = await view({ id: text(p.id), file: text(p.file)?.replace(/\\/g, '/'), from: p.from, to: p.to, line: p.line, whole: p.whole === true, version: p.version, old: p.old });
        else return bad(res, localizeToolError('请传函数 id，或同时传 file、startLine、endLine', p.language));
        if (PROJECT.id !== projectId || COMPARISON !== comparison || !currentSession(req)) return sessionConflict(res);
        return json(res, { ok: true, projectId: PROJECT.id, ...body });
      } catch (err) {
        const errorCode = err.errorCode || toolErrorCode(err.message) || (err.code === 'ENOENT' ? 'notFound' : 'other');
        return json(res, { ok: false, errorCode, error: localizeToolError(String(err.message || err), p.language) }, errorCode === 'notFound' ? 404 : 400);
      }
    }

    // 查看全部、函数卡上的数字：直接读静态图，和模型无关。
    if (u.pathname === '/api/ai/list' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      const id = typeof p.id === 'string' ? p.id : '', counted = Array.isArray(p.counts) ? p.counts.filter(kind => LIST_KINDS.includes(kind)) : null;
      if (p.kind === 'changes') {
        const comparison = COMPARISON, quick = await quickGitChanges(MODEL.root);
        if (COMPARISON !== comparison || !currentSession(req)) return sessionConflict(res);
        const lens = variantLens(MODEL);
        const items = (quick?.changedFunctions || []).map(({ id: fn, name, file, line, change }) => {
          const node = MODEL._index.byId.get(fn), twin = node && lens.distinguish(node);
          return { id: fn, kind: 'fn', name, file, lines: [line], change, ...(twin && { tag: twin.tag }), periods: node ? periodsOf(MODEL, node) : [] };
        });
        return json(res, { ok: true, projectId: PROJECT.id, items, total: items.length, files: quick?.changedFiles.length || 0, unknown: [], ...(!quick && { unavailable: true }) });
      }
      if (!id || !(counted || LIST_KINDS.includes(p.kind))) return bad(res, 'kind 或 id 无效');
      const { model } = traceContext(id), needsVariables = (counted || [p.kind]).some(kind => ['access', 'uses'].includes(kind)) || id.startsWith('var::');
      // 变量要等首次变量分析。只要数字时先答其余的，页面随后带 waitVariables 再问。
      if (needsVariables && !model._df && MODEL.source !== 'dot' && (!counted || p.waitVariables === true)) await ensureAnalysis(model).catch(() => {});
      if (!currentSession(req)) return sessionConflict(res);
      const options = shownRelations(model);
      if (counted) return json(res, { ok: true, projectId: PROJECT.id, counts: relationCounts(model, id, model._df ? counted : counted.filter(kind => !['access', 'uses'].includes(kind)), options), ...(needsVariables && !model._df && { variablesPending: true }) });
      const list = relationList(model, { kind: p.kind, id }, options);
      if (!list) return json(res, { ok: false, errorCode: 'notFound', error: localizeToolError(`无法找到函数源码：${id}`, p.language) }, 404);
      return json(res, { ok: true, projectId: PROJECT.id, id, ...list });
    }

    if (u.pathname === '/api/ai/models' && req.method === 'POST') {
      if (!guardLocalJson(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      try {
        const saved = normalizeAiConfig({}, store.getSetting('ai.llm.config', DEFAULT_AI_CONFIG));
        const cfg = normalizeAiConfig(p, saved);
        return json(res, await listAiModels(cfg, { language: p.language, signal: responseSignal(res) }));
      } catch (err) {
        return bad(res, err.message);
      }
    }

    if (u.pathname === '/api/ai/test' && req.method === 'POST') {
      if (!guardLocalJson(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      try {
        const saved = normalizeAiConfig({}, store.getSetting('ai.llm.config', DEFAULT_AI_CONFIG));
        const cfg = normalizeAiConfig(p, saved);
        return json(res, await testAiConnection(cfg, { language: p.language, signal: responseSignal(res) }));
      } catch (err) {
        return bad(res, err.message);
      }
    }

    if (u.pathname === '/api/ai/changeset' && req.method === 'GET') {
      const id = u.searchParams.get('turnId'), projectId = Number(u.searchParams.get('projectId'));
      const pending = activeAiTurns.get(id);
      if (projectId === PROJECT.id && pending?.projectId === projectId) await pending.finished;
      const snap = aiChangesets.get(id);
      const available = !switching && projectId === PROJECT.id && snap?.projectId === projectId && snap.sessionRevision === sessionRevision;
      return json(res, { ok: true, changeset: available ? { id: snap.id, ops: snap.ops } : null,
        ...(available && { interrupted: snap.interrupted }) });
    }

    if (u.pathname === '/api/ai/turn-status' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      if (!currentSession(req)) return sessionConflict(res);
      const turn = aiTurns.lookup(p.turnId, { projectId: PROJECT.id, sessionRevision, threadId: p.threadId });
      if (!turn) return json(res, { state: 'unknown', canRetry: false });
      const change = turn.changesetId && aiChangesets.get(turn.changesetId);
      return json(res, {
        state: turn.settled ? 'settled' : 'running',
        canRetry: aiTurns.canRetry(turn),
        writeStarted: turn.writeStarted,
        ...(change && turn.settled ? { changeset: { id: change.id, ops: change.ops } } : {}),
      });
    }
    // 能否撤销取决于画布现在的样子，不随对话保存，每次打开时询问。
    if (u.pathname === '/api/ai/undo-state' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      const ids = (Array.isArray(p.ids) ? p.ids : []).filter(id => typeof id === 'string' && id.length <= 80).slice(0, 30);
      let canvas;
      const states = Object.fromEntries(ids.map(id => {
        const snap = aiChangesets.get(id);
        if (snap?.projectId === PROJECT.id && snap.sessionRevision === sessionRevision && !COMPARISON) {
          return [id, changesetConflicts(snap, canvas ??= savedCanvasState()) ? 'conflict' : 'ready'];
        }
        return [id, store.changesetUndone(PROJECT.id, id) ? 'undone' : 'expired'];
      }));
      return json(res, { ok: true, projectId: PROJECT.id, states });
    }

    if (u.pathname === '/api/ai/undo-changeset' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      const tr = aiTranslator(p?.language);
      if (COMPARISON) return bad(res, tr('undo.compare'));
      const changesetId = typeof p?.changesetId === 'string' ? p.changesetId.trim() : '';
      if (!changesetId) return bad(res, tr('undo.id'));
      const snap = aiChangesets.get(changesetId);
      if (!snap || snap.projectId !== PROJECT.id) {
        return json(res, { ok: false, error: tr('undo.missing') }, 404);
      }
      if (snap.sessionRevision !== sessionRevision) {
        return json(res, { ok: false, error: tr('undo.session') }, 409);
      }
      const canvas = snap.canvas;
      const restorePage = canvas && !sameCanvasPage(canvas.before.page, canvas.after.page);
      const bookmarkEvents = [];
      let nextPage;
      // 上一轮改图之后没有其他修改时，本轮改图前的状态就是上一轮改图后的状态。撤销会写入新的事件和版本号，
      // 内容却与那时相同，所以撤销后让上一轮重新可撤，才能依次往回撤。
      const earlier = !canvas ? [] : [...aiChangesets.values()].filter(change => change !== snap && change.projectId === PROJECT.id &&
        change.canvas && !change.canvas.stale && sameSavedCanvas(change.canvas.after, canvas.before));
      const restoredRevisions = new Map();
      const eventId = store.transaction(() => {
        if (changesetConflicts(snap, canvas && savedCanvasState())) return null;
        // 同名重建会获得新 ID。先移除本轮新建的记录，为原 ID 释放名字。
        for (const [id, { before }] of snap.bookmarks) {
          if (before) continue;
          store.deleteBookmark(PROJECT.id, id);
          bookmarkEvents.push(['bookmark.delete', { bookmarkId: id }]);
        }
        for (const [id, { before, revision, lastRevision }] of snap.bookmarks) {
          if (!before) continue;
          const bookmark = revision === null ? store.restoreDeletedBookmark(PROJECT.id, before, lastRevision)
            : store.updateBookmarkById(PROJECT.id, id, before).bookmark;
          restoredRevisions.set(id, { from: before.revision, to: bookmark.revision });
          bookmarkEvents.push(['bookmark.save', { bookmark }]);
        }
        const restored = canvas ? canvas.before.overlay : store.loadOverlay(PROJECT.id);
        if (canvas) {
          store.replaceOverlay(PROJECT.id, restored);
          saveInferredEdges(PROJECT.id, canvas.before.inferredEdges);
        }
        const currentPage = latestPage();
        nextPage = restorePage ? { ...(canvas.before.page ?? { ...viewSnapshot({ empty: true }), projectId: PROJECT.id }),
          reviewing: false, at: 0, ts: Date.now() } : currentPage;
        if (restorePage && nextPage && currentPage) {
          // AI 另起过画布的话，之后给那份画布起的书签名不属于换回来的这一份
          const same = canvas.before.page?.canvas === canvas.after.page?.canvas;
          for (const key of ['cam', 'ctxBox', 'selected', 'selectedEdge', ...(same ? ['activeBookmark'] : [])]) {
            if (!isDeepStrictEqual(currentPage[key], canvas.after.page?.[key])) nextPage[key] = currentPage[key];
          }
        }
        const snapshot = { ...restored, manualNodes: manualNodesMap(loadManualNodes(PROJECT.id)) };
        if (nextPage) snapshot.view = viewSnapshot(nextPage);
        const evId = store.appendEvent(PROJECT.id, {
          op: 'restore_point', target: `ai-undo#${changesetId.slice(0, 8)}`,
          after: snapshot, actor: 'user',
          ctx: { canvasChanged: Boolean(canvas), changesetId, ...bookmarkCtx(nextPage?.activeBookmark) },
        });
        if (restorePage) {
          if (nextPage) nextPage.revision = evId;
          store.setSetting(savedViewKey(), nextPage);
        }
        return evId;
      });
      if (eventId === null) return json(res, { ok: false, conflict: true, error: tr('undo.conflict') }, 409);
      if (canvas) {
        applyInferredEdges(MODEL, PROJECT.id, canvas.before.inferredEdges);
        S = stats(MODEL);
        Object.assign(overlay, canvas.before.overlay);
        if (restorePage) pageState = nextPage;
      }
      aiChangesets.delete(changesetId);
      const restoredState = earlier.length ? savedCanvasState() : null;
      for (const change of earlier) change.canvas.after = restoredState;
      for (const change of aiChangesets.values()) {
        if (change.projectId !== PROJECT.id) continue;
        for (const [id, revision] of restoredRevisions) {
          const saved = change.bookmarks.get(id);
          if (saved && saved.revision === revision.from) Object.assign(saved, { revision: revision.to, lastRevision: revision.to });
        }
      }
      for (const [op, detail] of bookmarkEvents) broadcastChange(op, 'user', { projectId: PROJECT.id, ...detail });
      broadcastChange('restore_point', 'user', { projectId: PROJECT.id, clientId: req.headers['x-callgraph-client'],
        ...(restorePage && { revision: eventId }) });
      return json(res, { ok: true, eventId, canvasChanged: Boolean(canvas), scopeChanged: Boolean(restorePage), undoneOps: snap.ops || [] });
    }

    if (u.pathname === '/api/ai/chats') {
      const chatKey = `ai.chats.${PROJECT.id}`;
      if (req.method === 'POST') {
        if (!guardWrite(req, res)) return;
        let p;
        try { p = await readJson(req, res, 16 * 1024 * 1024); } catch { return; }
        if (p?.projectId != null && Number(p.projectId) !== PROJECT.id) {
          return json(res, { ok: false, error: localizeToolError('工程已切换，请刷新对话列表', p.language) }, 409);
        }
        const { chats, ...changes } = mergeChats(store.getSetting(chatKey, null), p);
        store.setSetting(chatKey, chats);
        // 逐轮保存时不回传全部对话，页面只需要知道哪些要补传、哪些和别的窗口合并过、哪些被移除。
        if (p.partial === true) return json(res, { ok: true, projectId: PROJECT.id, ...changes });
        return json(res, { ok: true, projectId: PROJECT.id, projectName: PROJECT.name, ...chats });
      }
      const saved = sanitizeChats(store.getSetting(chatKey, { activeId: '', threads: [] }));
      return json(res, { ok: true, projectId: PROJECT.id, projectName: PROJECT.name, ...saved });
    }

    if (u.pathname === '/api/ai/compact' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      let p;
      try { p = await readJson(req, res, 4 * 1024 * 1024); } catch { return; }
      if (p?.projectId != null && Number(p.projectId) !== PROJECT.id) {
        return json(res, { ok: false, error: localizeToolError('工程已切换，请刷新对话列表', p.language) }, 409);
      }
      try {
        const saved = normalizeAiConfig({}, store.getSetting('ai.llm.config', DEFAULT_AI_CONFIG));
        const compacted = await compactConversation({
          language: p?.language,
          config: saved,
          messages: Array.isArray(p?.messages) ? p.messages : [],
          signal: responseSignal(res),
        });
        return json(res, compacted);
      } catch (err) {
        return bad(res, String(err?.message || err));
      }
    }

    if (u.pathname === '/api/ai/chat' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      let p;
      try { p = await readJson(req, res, 8 * 1024 * 1024); } catch { return; }
      if (!currentSession(req)) return sessionConflict(res);
      const saved = normalizeAiConfig({}, store.getSetting('ai.llm.config', DEFAULT_AI_CONFIG));
      const tr = aiTranslator(p.language);
      let cfg;
      try { cfg = normalizeAiConfig(p.config || {}, saved, tr); } catch (err) { return bad(res, err.message); }
      const prompt = String(p.prompt || '').trim();
      if (!prompt) return bad(res, tr('noPrompt'));
      const editPage = !COMPARISON && latestPage();
      const priorMessage = Array.isArray(p.history) ? p.history.at(-1) : null;
      const choosing = priorMessage?.role === 'assistant' && (priorMessage.content ?? priorMessage.text) === tr('canvas.choose');
      let editIntent = !COMPARISON && canvasEditIntent(prompt, editPage);
      if (!COMPARISON && choosing && editIntent !== 'new') {
        editIntent = editPage?.activeBookmark?.name === prompt || editIntent === 'current' ? 'current' : 'choose';
      }
      // 在对话里选名字不会自动切换网页。明确指向另一张图时不能误写屏幕上这一张。
      if (editIntent === 'current' && store.listBookmarks(PROJECT.id).some(b => b.id !== editPage.activeBookmark?.id &&
          ['给', '在', '到', '往', '书签', '「', '“', 'to ', 'into '].some(prefix => prompt.includes(prefix + b.name)))) {
        editIntent = 'choose';
      }
      const keepCanvas = editIntent === 'current';
      const saveCurrent = keepCanvas && requestsBookmarkUpdate(prompt);
      const targetChanged = () => {
        const now = latestPage();
        return editPage?.activeBookmark?.id !== now?.activeBookmark?.id || (editPage?.canvas ?? null) !== (now?.canvas ?? null);
      };
      const accessMode = p.readOnly === true ? 'read' : p.accessMode ?? 'edit';
      if (!['read', 'edit'].includes(accessMode)) return bad(res, tr('turn.mode'));
      const scope = { projectId: PROJECT.id, sessionRevision, threadId: p.threadId };
      for (const field of ['turnId', 'retryOf']) {
        if (p[field] !== undefined && (typeof p[field] !== 'string' || !/^[\w-]{12,80}$/.test(p[field]))) return bad(res, tr('turn.invalid'));
      }
      if ((p.retryOf && !p.turnId) || (p.turnId && !(p.threadId === undefined && validTurnId(p.turnId)) && (typeof p.threadId !== 'string' ||
          !p.threadId.length || p.threadId.length > 64))) return bad(res, tr('turn.invalid'));
      const images = [];
      for (const item of Array.isArray(p.images) ? p.images : []) {
        const dataUrl = typeof item === 'string' ? item : item?.dataUrl;
        if (typeof dataUrl !== 'string' || dataUrl.length > 3_000_000 ||
            !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) continue;
        images.push({ dataUrl, ...(typeof item?.label === 'string' ? { label: item.label.slice(0, 120) } : {}) });
        if (images.length === 2) break;
      }
      const attachments = sanitizeCodeAttachments(p.attachments);
      const canvasLayoutRoots = (ids) => ids.flatMap(id => remapLegacyExt(id, MODEL)).filter(Boolean);
      let canvasSnapshot = reviewingPage(pageState) ? null : sanitizeCanvasLayout(p.canvasLayout);
      const snapshotPage = canvasSnapshot && latestPage();
      const snapshotView = snapshotPage ? viewSnapshot(snapshotPage) : null;
      const snapshotRoots = canvasLayoutRoots(snapshotView?.roots || []);
      const snapshotRoot = snapshotRoots.join('+');
      if (canvasSnapshot && canvasSnapshot.root !== snapshotRoot && canvasSnapshot.root !== snapshotRoots[0]) canvasSnapshot = null;
      const snapshotKey = canvasSnapshot && layoutKey(snapshotRoot, usesGroups(canvasSnapshot.mode) || canvasSnapshot.mode === 'group' ? 'group' : 'flat');
      let snapshotSlot = snapshotKey && overlay.layout[snapshotKey];
      const turn = p.turnId && aiTurns.begin(p.turnId, scope, accessMode, p.retryOf);
      if (p.turnId && !turn) return json(res, { ok: false, error: tr('turn.invalid') }, 409);
      const turnId = p.turnId ?? randomUUID();
      if (activeAiTurns.has(turnId) || aiChangesets.has(turnId)) return json(res, { ok: false, error: localizeToolError('本轮 AI 请求已存在', p.language) }, 409);
      const finished = Promise.withResolvers();
      activeAiTurns.set(turnId, { projectId: PROJECT.id, finished: finished.promise });

      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.flushHeaders?.();
      const abort = new AbortController();
      const cancel = () => { if (!res.writableEnded) abort.abort(new Error('用户已取消')); };
      req.on('close', cancel);
      res.on('close', cancel);
      const sendEvent = (ev) => {
        if (abort.signal.aborted || res.writableEnded || res.destroyed) return;
        if (res.writableLength > 1024 * 1024) {
          cancel();
          res.destroy();
          return;
        }
        res.write(JSON.stringify(ev) + '\n');
      };

      const chatProjectId = PROJECT.id;
      let expectedSession = sessionRevision;
      const sameSession = () => !switching && PROJECT?.id === chatProjectId && sessionRevision === expectedSession;
      const sessionCurrent = () => !abort.signal.aborted && sameSession();
      const assertActive = () => {
        if (abort.signal.aborted) throw new Error('已取消');
        if (!sameSession()) {
          throw new Error(tr('sessionChanged'));
        }
      };

      /** 分页列表给界面的数量：这一页列了几个、一共几个。 */
      const pageFacts = (total, limit, offset) => {
        const shown = Math.min(limit, Math.max(0, total - offset));
        return { count: total, cut: total > shown, ...(total > shown && { shown, total }) };
      };
      const gitFacts = (files, functions, vars, offset) => {
        const listed = [functions, vars].reduce((n, total) => n + Math.min(GIT_LIST, Math.max(0, total - offset)), 0), total = functions + vars;
        return { count: total, cut: total > listed || files > GIT_LIST, ...(total > listed && { shown: listed, total }) };
      };

      // 重名时先看当前车型；仍不唯一就把候选连同车型交给调用方，绝不取第一个。
      const narrowToActive = (model, nodes) => {
        const space = variantsOf(model), worlds = activeWorlds(model);
        if (nodes.length < 2 || worlds === space.all) return nodes;
        const live = nodes.filter(n => nodeWorlds(space, n) & worlds), own = live.filter(n => space.size(n.file));
        return own.length ? own : live.length ? live : nodes;
      };
      const ambiguity = (model, query, nodes) => {
        const candidates = nodes.slice(0, 24), tags = candidates.map(n => distinguish(model, n).variant);
        return { query, candidates: candidates.map(n => n.id), ...(tags.some(Boolean) ? { variants: tags.map(tag => tag || '') } : {}),
          ...(nodes.length > candidates.length ? { candidateCount: nodes.length } : {}) };
      };
      // 从画布移出过不改变名字指的是谁：裸名字照样有歧义，完整 ID 照样读得到，结果由 markHidden 注明。
      const resolveSymbols = (model, rawList, kind, matchPath) => {
        const resolved = [], seen = new Set(), ambiguous = [], notFound = [], { byId, byName, varsByName } = model._index;
        const take = (id) => { if (!seen.has(id)) { seen.add(id); resolved.push(id); } };
        const items = Array.isArray(rawList) ? rawList : typeof rawList === 'string' && rawList.trim() ? [rawList] : [];
        for (const raw of items) {
          const text = String(raw || '').trim();
          if (!text) continue;
          const clean = kind === 'fn' ? text.replace(/\(\s*\)$/, '').trim() : text;
          const exact = byId.get(clean);
          if (exact && !exact.external && (kind === 'var' ? exact.kind === 'var' : exact.kind !== 'var' && !exact.headerSymbol)) {
            take(exact.id);
            continue;
          }
          let matches;
          if (kind === 'var') {
            const common = byId.get('var::' + clean);
            // 公共定义与各车型定义并存时，裸名字不能直接当成公共的那个。
            if (common?.kind === 'var' && !varsByName?.get(clean)?.some(v => v.id !== common.id && !v.isStatic)) {
              take(common.id);
              continue;
            }
            matches = (model.variables || []).filter(v => v.name === clean || v.name.toLowerCase() === clean.toLowerCase());
          } else {
            matches = (byName.get(clean) || []).filter(n => !n.external);
            if (!matches.length) {
              const lower = clean.toLowerCase();
              matches = (model.functions || []).filter(n => !n.external && n.name.toLowerCase() === lower);
            }
          }
          if (matches.length > 1 && matchPath) matches = matches.filter(matchPath);
          matches = narrowToActive(model, matches);
          if (matches.length === 1) take(matches[0].id);
          else if (matches.length) ambiguous.push(ambiguity(model, text, matches));
          else notFound.push(text);
        }
        return { resolved, ambiguous, notFound };
      };

      /** 名字唯一时返回完整 ID，供界面在执行前就写明对象；重名和不存在都返回空。 */
      const identifySymbol = (text) => {
        for (const kind of ['fn', 'var']) {
          const { resolved, ambiguous } = resolveSymbols(MODEL, [text], kind);
          if (resolved.length || ambiguous.length) return resolved[0] || '';
        }
        return '';
      };

      /** 没找到的名字附上最接近的完整 ID，模型不必再单独搜索一次。 */
      const missing = (model, names) => {
        const list = names.filter(Boolean).slice(0, 12);
        const similar = Object.fromEntries(list.map(name => [name, nearMisses(model, name)]).filter(([, ids]) => ids.length));
        return { notFound: names, ...(Object.keys(similar).length && { similar }) };
      };

      const collectCanvasLabelContext = async (model, page, scope) => {
        scope ??= await canvasLabelScope(page);
        assertActive();
        return canvasLabelsForEdges(model, scope.nodeIds, scope.edgeMap, overlay, scope.callOrders, scope.callLabels);
      };

      const canvasLabelsForEdges = async (model, nodeIds, edgeMap, viewOverlay, callOrders = ordersOnCanvas(edgeMap.values()), callLabels = new Map()) => {
        if (!nodeIds.size) {
          return { canvasNodeCount: 0, canvasEdges: [], suggestedLabels: [], commentTasks: [] };
        }
        const detected = model.parserId === 'dot' ? { suggestions: [], tasks: [] }
          : await analyzeTasks(model, { onlyIds: nodeIds, callOrders });
        assertActive();
        const { dispatch } = sourceEdgeIndex(model);
        const skippedCallOrders = [...edgeMap.keys()].filter(key => dispatch.has(key)).length;
        const canvasEdges = [...edgeMap.values()].slice(0, 60).map((e) => {
          const key = annotationEdgeKey(viewOverlay.edges, e, model);
          const existing = callLabels.get(key) ?? normalizeLabels(viewOverlay.edges?.[key]?.labels ?? viewOverlay.edges?.[key]?.label);
          return {
            from: e.from,
            to: e.to,
            line: e.line,
            ...(dispatch.has(key) && { skipCallOrder: true }),
            labels: existing.map((l) => ({ preset: l.preset, text: l.text })),
          };
        });
        const suggestedLabels = [];
        for (const s of detected.suggestions || []) {
          if (!edgeMap.has(s.edgeKey)) continue;
          const key = annotationEdgeKey(viewOverlay.edges, { from: s.from, to: s.to, line: s.line }, model);
          const existing = callLabels.get(key) ?? normalizeLabels(viewOverlay.edges?.[key]?.labels ?? viewOverlay.edges?.[key]?.label);
          if (existing.some((l) => l.preset === s.preset)) continue;
          const orderMatch = s.preset === 'call' ? /^コール順(\d+)$/.exec(s.text) : null;
          suggestedLabels.push({
            from: s.from,
            to: s.to,
            line: s.line,
            preset: s.preset,
            text: s.text,
            ...(orderMatch ? { order: Number(orderMatch[1]) } : {}),
            evidence: s.evidence,
          });
        }
        return {
          canvasNodeCount: nodeIds.size,
          canvasEdges,
          ...(skippedCallOrders && { skippedCallOrders }),
          ...(edgeMap.size > canvasEdges.length && { canvasEdgesOmitted: edgeMap.size - canvasEdges.length }),
          suggestedLabels: suggestedLabels.slice(0, 60),
          ...(suggestedLabels.length > 60 && { suggestedLabelsOmitted: suggestedLabels.length - 60 }),
          commentTasks: (detected.tasks || []).filter((t) => t.period).slice(0, 20),
        };
      };

      // 将 Git 改动的函数按调用链、上游 TASK 及共享全局变量做连通分量拆分，互不关联的独立改动分到不同书签。
      const splitChangedGroups = async (model, fnIds, varIds = [], dataflow = []) => {
        const list = [...new Set(fnIds)].filter((id) => model._index?.byId?.has(id));
        if (list.length <= 1) {
          return list.length ? [{
            index: 1,
            fnIds: list,
            varIds: [...new Set(varIds)],
            taskIds: [],
            taskNames: [],
            name: `Git改动: ${list[0].split('::').pop()}`,
          }] : [];
        }
        const parent = new Map(list.map((id) => [id, id]));
        const find = (x) => {
          let r = x;
          while (parent.get(r) !== r) r = parent.get(r);
          while (parent.get(x) !== r) { const nx = parent.get(x); parent.set(x, r); x = nx; }
          return r;
        };
        const unite = (a, b) => {
          const ra = find(a), rb = find(b);
          if (ra !== rb) parent.set(rb, ra);
        };
        const fnSet = new Set(list);
        const touchOwner = new Map(); // shared node/var/task -> first fnId
        const claim = (token, fnId) => {
          const prev = touchOwner.get(token);
          if (prev) unite(prev, fnId);
          else touchOwner.set(token, fnId);
        };
        const tasksByFn = new Map();
        const df = model._df;
        for (const id of list) {
          await breathe();
          claim(`fn:${id}`, id);
          for (const e of model._index.outAdj.get(id) || []) {
            if (e.kind !== 'var' && fnSet.has(e.to)) unite(id, e.to);
          }
          for (const e of model._index.inAdj.get(id) || []) {
            if (e.kind !== 'var' && fnSet.has(e.from)) unite(id, e.from);
          }
          const fnTasks = new Set();
          try {
            const trace = traceToTasks(model, id, { limit: 30, worlds: activeWorlds(model) });
            for (const chain of trace.upstreamChains || []) {
              if (chain.taskId) fnTasks.add(chain.taskId);
              for (const nodeId of chain.path || []) claim(`fn:${nodeId}`, id);
            }
          } catch { /* ignore trace errors */ }
          // 也向上回溯最多 4 层直接调用者，避免同属一个非标准命名入口（如注释标周期函数）的改动被误拆
          {
            const q = [{ node: id, depth: 0 }];
            const seenUp = new Set([id]);
            for (let qi = 0; qi < q.length; qi++) {
              const { node, depth } = q[qi];
              if (depth >= 4) continue;
              for (const e of model._index.inAdj.get(node) || []) {
                if (e.kind === 'var' || seenUp.has(e.from)) continue;
                seenUp.add(e.from);
                claim(`fn:${e.from}`, id);
                q.push({ node: e.from, depth: depth + 1 });
              }
            }
          }
          tasksByFn.set(id, fnTasks);
        }
        // 已有读写关系也参与分组。未修改的传递函数可以同时读取一个变量并写入另一个变量。
        for (const v of dataflow) {
          const peers = [...v.writers, ...v.readers];
          const seed = peers.find(id => fnSet.has(id));
          if (seed) for (const id of peers) claim('fn:' + id, seed);
        }
        const grouped = new Map();
        for (const id of list) {
          const r = find(id);
          if (!grouped.has(r)) grouped.set(r, { fnIds: [], taskIds: new Set(), varIds: new Set() });
          const g = grouped.get(r);
          g.fnIds.push(id);
          for (const tid of tasksByFn.get(id) || []) g.taskIds.add(tid);
        }
        // 把变更的全局变量分配到读写它的分组中；若无归属则挂到第一组
        const groupList = [...grouped.values()];
        for (const vid of new Set(varIds)) {
          let placed = false;
          const peers = new Set([...(df?.readers?.get(vid) || []), ...(df?.writers?.get(vid) || [])]);
          for (const g of groupList) {
            if (g.fnIds.some((fid) => peers.has(fid)) || [...g.taskIds].some((tid) => peers.has(tid))) {
              g.varIds.add(vid);
              placed = true;
            }
          }
          if (!placed && groupList[0]) groupList[0].varIds.add(vid);
        }
        groupList.sort((a, b) => b.fnIds.length - a.fnIds.length || a.fnIds[0].localeCompare(b.fnIds[0]));
        const usedNames = new Set();
        return groupList.map((g, idx) => {
          const taskIds = [...g.taskIds];
          const taskNames = taskIds.map((id) => id.split('::').pop());
          const leadId = g.fnIds[0];
          const leadFn = leadId.split('::').pop();
          const leadFile = fileOfNodeId(model, leadId);
          const dirParts = leadFile.split('/').filter(Boolean);
          const scopeTag = dirParts.length > 1 ? dirParts[0] : (dirParts[0] ? dirParts[0].replace(/\.[^.]+$/, '') : '');
          const periodMatch = taskNames.map((n) => /(\d+\s*(?:ms|us|s))/i.exec(n)?.[1]).find(Boolean);
          const headParts = [scopeTag, leadFn].filter(Boolean);
          let baseName = headParts.join(' · ');
          if (periodMatch && !baseName.toLowerCase().includes(periodMatch.toLowerCase())) {
            baseName += ` (${periodMatch})`;
          } else if (g.fnIds.length > 1) {
            baseName += ` (+${g.fnIds.length - 1})`;
          }
          baseName = (baseName || `改动模块 ${idx + 1}`).slice(0, 56);
          let finalName = baseName;
          let seq = 2;
          while (usedNames.has(finalName)) finalName = `${baseName.slice(0, 50)} #${seq++}`;
          usedNames.add(finalName);
          return {
            index: idx + 1,
            name: finalName,
            fnIds: g.fnIds,
            varIds: [...g.varIds],
            taskIds,
            taskNames,
          };
        });
      };

      // 检测改动/目标函数自身同名多车型副本或上游调用链是否横跨多个车型/目录前缀（兼容任意嵌套深度，如 z145/ 或 src/z145/ 与 src/z144/），便于 AI 提前询问筛选。
      const dirSegments = new Map();
      const dirSegsOfFile = (file) => {
        // 公共库函数的上游有上万个节点，却只分布在几百个文件里。
        if (!dirSegments.has(file)) {
          dirSegments.set(file, String(file || '').replace(/\\/g, '/').split('/').filter(Boolean).slice(0, -1));
        }
        return dirSegments.get(file);
      };
      const commonDirLenOf = (dirLists) => {
        if (!dirLists.length) return 0;
        let commonLen = dirLists[0].length;
        for (let i = 1; i < dirLists.length; i++) {
          let k = 0;
          while (k < commonLen && k < dirLists[i].length && dirLists[i][k].toLowerCase() === dirLists[0][k].toLowerCase()) k++;
          commonLen = k;
        }
        return commonLen;
      };
      const branchesFromIds = (model, ids) => {
        const items = ids.map((id) => ({ id, file: fileOfNodeId(model, id) }))
          .map((item) => ({ ...item, segs: dirSegsOfFile(item.file) }))
          .filter((item) => item.segs.length > 0);
        if (items.length < 2) return [];
        const commonLen = commonDirLenOf(items.map((item) => item.segs));
        const byPrefix = new Map();
        for (const item of items) {
          if (item.segs.length <= commonLen) continue;
          const pref = item.segs.slice(0, commonLen + 1).join('/');
          if (!byPrefix.has(pref)) byPrefix.set(pref, { prefix: pref, taskIds: new Set(), sampleFunctions: new Set(), chainCount: 0 });
          const entry = byPrefix.get(pref);
          entry.sampleFunctions.add(item.id);
          entry.chainCount++;
        }
        const out = [...byPrefix.values()]
          .map((b) => ({ prefix: b.prefix, taskIds: [], sampleFunctions: [...b.sampleFunctions].slice(0, 8), chainCount: b.chainCount }))
          .sort((a, b) => b.chainCount - a.chainCount || a.prefix.localeCompare(b.prefix));
        return out.length > 1 ? out : [];
      };
      /** 目标函数自身或它们的上游调用者分属多个车型目录时，列出各个分支。普通模块目录（bsw、os）不算。 */
      const summarizeVehicleBranches = async (model, fnIds, { includeUpstream = true } = {}) => {
        const targets = [...new Set(fnIds)].filter(id => model._index?.byId?.has(id));
        const branchOf = id => variantBranchOf(model, fileOfNodeId(model, id));
        const byPrefix = new Map();
        const note = (id, isTask = false) => {
          const prefix = branchOf(id);
          if (!prefix) return;
          if (!byPrefix.has(prefix)) byPrefix.set(prefix, { taskIds: new Set(), sampleFunctions: new Set(), chainCount: 0 });
          const entry = byPrefix.get(prefix);
          entry[isTask ? 'taskIds' : 'sampleFunctions'].add(id);
          entry.chainCount++;
        };
        // 目标里有同名函数或同名文件分属不同车型时，目标自身就构成选择。
        const twins = new Set();
        for (const keyOf of [id => model._index.byId.get(id).name, id => fileOfNodeId(model, id).split('/').pop()]) {
          for (const group of Map.groupBy(targets.filter(branchOf), keyOf).values()) {
            if (new Set(group.map(branchOf)).size > 1) for (const id of group) twins.add(id);
          }
        }
        for (const id of twins) note(id);
        const own = new Set(targets.map(branchOf).filter(Boolean));
        if (includeUpstream && targets.length) {
          await breathe();
          const { callers, taskIds } = nearbyCallers(model, targets, 6, activeWorlds(model));
          for (const id of callers) if (twins.size || !own.has(branchOf(id))) note(id, taskIds.has(id));
        }
        const competing = competingBranches(byPrefix.keys());
        return [...byPrefix].filter(([prefix]) => competing.has(prefix)).map(([prefix, entry]) => ({
          prefix, taskIds: [...entry.taskIds].slice(0, 12), sampleFunctions: [...entry.sampleFunctions].slice(0, 8), chainCount: entry.chainCount,
        })).sort((a, b) => b.chainCount - a.chainCount || a.prefix.localeCompare(b.prefix));
      };
      const findCrossVehicleDuplicateBranches = (model, fnIds, { selectedIds, promptText }) => {
        const lowerPrompt = String(promptText || '').toLowerCase();
        const mentionsBranch = (file, prefix) => {
          const normFile = String(file || '').replace(/\\/g, '/').toLowerCase();
          const normPref = String(prefix || '').toLowerCase();
          const leaf = normPref.split('/').pop() || '';
          if (normFile && lowerPrompt.includes(normFile)) return true;
          if (normPref && lowerPrompt.includes(normPref)) return true;
          if (leaf && leaf.length >= 2) {
            const escaped = leaf.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`, 'i').test(lowerPrompt)) return true;
          }
          return false;
        };
        const byPrefix = new Map();
        for (const id of fnIds) {
          if (selectedIds.has(id)) continue;
          const fn = model._index?.byId?.get(id);
          if (!fn?.name) continue;
          // 用户已经在界面上选定了这个车型，不必再问。
          const active = activeWorlds(model), space = variantsOf(model);
          if (active !== space.all && space.size(fn.file) && (nodeWorlds(space, fn) & active)) continue;
          // 只有车型目录之间的同名函数需要确认；模型已用完整 ID 指明的普通同名函数不再追问。
          const own = variantBranchOf(model, fileOfNodeId(model, id));
          const siblings = !own ? [] : (model._index.byName.get(fn.name) || [])
            .filter((n) => !n.external && !overlay.deleted.nodes[n.id] && variantBranchOf(model, n.file));
          if (!competingBranches(siblings.map(n => variantBranchOf(model, n.file))).has(own)) continue;
          const siblingBranches = [...Map.groupBy(siblings, n => variantBranchOf(model, n.file))]
            .map(([prefix, nodes]) => ({ prefix, sampleFunctions: nodes.map(n => n.id), chainCount: nodes.length }));
          const chosenFile = fileOfNodeId(model, id);
          const chosenBranch = siblingBranches.find((b) => b.sampleFunctions.includes(id));
          if (chosenBranch && mentionsBranch(chosenFile, chosenBranch.prefix)) continue;
          for (const b of siblingBranches) {
            if (!byPrefix.has(b.prefix)) byPrefix.set(b.prefix, { prefix: b.prefix, taskIds: [], sampleFunctions: new Set(), chainCount: 0 });
            const entry = byPrefix.get(b.prefix);
            for (const sid of b.sampleFunctions) entry.sampleFunctions.add(sid);
            entry.chainCount += b.chainCount;
          }
        }
        const out = [...byPrefix.values()]
          .map((b) => ({ prefix: b.prefix, taskIds: [], sampleFunctions: [...b.sampleFunctions].slice(0, 8), chainCount: b.chainCount }))
          .sort((a, b) => b.chainCount - a.chainCount || a.prefix.localeCompare(b.prefix));
        return out.length > 1 ? out : [];
      };
      let uiSelectedIds = new Set();
      const recentUserPromptText = [
        ...(Array.isArray(p.history) ? p.history.filter((m) => m?.role === 'user').slice(-3).map((m) => String(m.content || m.text || '')) : []),
        prompt,
      ].join('\n');

      const arrangeCanvas = async (args) => {
        const fail = error => ({ ok: false, error });
        if (COMPARISON) return fail('比较模式不支持调整画布布局');
        const page = latestPage();
        if (!page || (!page.roots?.length && !page.expansions?.length && !page.vars?.length)) return fail('当前画布为空，请先把函数加入画布');
        const { action } = args;
        if (!['inspect', 'move', 'align', 'move_group', 'align_groups', 'tidy', 'reset'].includes(action)) {
          return fail('未知的画布布局操作');
        }
        const activeView = viewSnapshot(page);
        const { roots, up, down, group, groupMode, vars, hiddenVars, expansions } = activeView;
        const layoutRoot = canvasLayoutRoots(roots).join('+');
        const layoutMode = group ? 'group' : 'flat';
        const key = layoutKey(layoutRoot, layoutMode);
        const beforeSlot = overlay.layout[key];
        const shown = canvasSnapshot && snapshotKey === key && snapshotSlot === beforeSlot &&
          (canvasSnapshot.mode === groupMode || canvasSnapshot.mode === layoutMode) &&
          isDeepStrictEqual(snapshotView, activeView) ? canvasSnapshot : null;
        if (action === 'inspect' && shown?.groups && shown.containers) {
          // 浏览器已随请求送来当前坐标，只需核对范围和关系。重新排版在大图上要十几秒。
          const scope = await buildView(roots, up, down, group, null, {
            want: vars, skip: hiddenVars, omitted: activeView.omitted, memberIds: activeView.memberIds, expansions, groupMode, preview: true, signal: abort.signal,
          });
          assertActive();
          if (scope.nodes.length && scope.nodes.every(n => shown.nodes.has(n.id)) && isDeepStrictEqual(activeView, viewSnapshot(latestPage() || {}))) {
            return {
              ok: true, action, root: layoutRoot, mode: layoutMode,
              nodes: scope.nodes.map(n => canvasNode({ ...n, ...shown.nodes.get(n.id), kind: n.kind === 'var' ? 'var' : 'fn' })),
              groups: [...shown.groups.values()], containers: [...shown.containers.values()],
              canvas: { width: shown.width, height: shown.height },
              edges: scope.edges.map(({ from, to, kind }) => ({ from, to, kind })),
              ...(scope.truncated ? { truncated: true } : {}),
            };
          }
        }
        const view = await buildView(roots, up, down, group, null, {
          want: vars, skip: hiddenVars, omitted: activeView.omitted, memberIds: activeView.memberIds, expansions, groupMode, signal: abort.signal,
        });
        assertActive();
        const current = latestPage();
        if (!current || !isDeepStrictEqual(activeView, viewSnapshot(current)) || overlay.layout[key] !== beforeSlot) {
          return fail('画布布局已变化，请重新查看当前布局');
        }
        if (!view.nodes.length) return fail('当前画布为空，请先把函数加入画布');
        const snapshot = canvasSnapshot && snapshotKey === key && snapshotSlot === beforeSlot &&
          (canvasSnapshot.mode === groupMode || canvasSnapshot.mode === layoutMode) &&
          isDeepStrictEqual(snapshotView, activeView) ? canvasSnapshot : null;
        const live = snapshot && view.nodes.some(n => snapshot.nodes.has(n.id)) ? snapshot : null;
        const nodes = view.nodes.map(n => canvasNode({ ...n, ...live?.nodes.get(n.id) }));
        if (action === 'inspect') {
          return {
            ok: true, action, root: layoutRoot, mode: layoutMode, nodes,
            groups: view.groups.map(box => live?.groups?.get(box.id) ?? canvasRect(box)),
            containers: view.containers.map(box => live?.containers?.get(box.id) ?? canvasRect(box)),
            canvas: { width: live?.width ?? view.width, height: live?.height ?? view.height },
            edges: view.edges.map(({ from, to, kind }) => ({ from, to, kind })),
            ...(view.truncated ? { truncated: true } : {}),
          };
        }

        const byId = new Map(nodes.map(n => [n.id, n]));
        const nodeGroup = new Map(view.nodes.map(n => [n.id, n.group || '']));
        const resolveNode = (query) => {
          if (typeof query !== 'string' || !query.trim()) throw new Error('请提供画布节点的名称或 ID');
          query = query.trim();
          if (byId.has(query)) return byId.get(query);
          const onCanvas = n => byId.has(n.id);
          const matches = ['fn', 'var'].flatMap(kind => {
            const { resolved, ambiguous } = resolveSymbols(MODEL, [query], kind, onCanvas);
            return [...resolved, ...ambiguous.flatMap(item => item.candidates)].filter(id => byId.has(id));
          });
          // 画布也可能包含外部占位节点或具有显示别名的节点。
          const shortName = query.replace(/\(\s*\)$/, '').toLowerCase();
          for (const n of nodes) if (n.name?.toLowerCase() === shortName) matches.push(n.id);
          const unique = [...new Set(matches)];
          if (unique.length > 1) throw Object.assign(new Error(`画布节点「${query}」重名，请使用完整 ID：${unique.slice(0, 8).join('、')}`),
            { parts: [{ query, errorCode: 'ambiguous', candidates: unique, count: unique.length }] });
          if (!unique.length) throw Object.assign(new Error(`当前画布没有节点「${query}」，可用 action:"inspect" 查看现有节点`),
            { parts: [{ query, errorCode: 'offCanvas' }] });
          return byId.get(unique[0]);
        };
        const gapOf = (value) => {
          if (value == null) return 24;
          if (!canvasNumber(value) || value < 0) throw new Error('gap 必须为非负数');
          return value;
        };
        const updated = new Map();
        if (action === 'move') {
          if (!Array.isArray(args.moves) || !args.moves.length || args.moves.length > CANVAS_SNAPSHOT_LIMIT) {
            return fail('moves 必须包含 1 至 200 项');
          }
          for (const move of args.moves) {
            if (!isPlainObject(move) || ['x', 'y', 'dx', 'dy'].some(k => move[k] !== undefined && !canvasNumber(move[k]))) {
              return fail('移动坐标和偏移必须是有效数字');
            }
            const node = resolveNode(move.id);
            const target = { ...node };
            let axis, direction, relativeLimit;
            if (move.relativeTo !== undefined || move.placement !== undefined) {
              const anchor = resolveNode(move.relativeTo);
              const placement = move.placement;
              if (anchor === node || !['left', 'right', 'above', 'below'].includes(placement)) {
                return fail('相对移动需要另一个参照节点和有效的 placement');
              }
              const gap = gapOf(move.gap);
              axis = ['left', 'right'].includes(placement) ? 'x' : 'y';
              direction = ['left', 'above'].includes(placement) ? -1 : 1;
              target.x = anchor.x;
              target.y = anchor.y;
              const size = axis === 'x' ? 'w' : 'h';
              target[axis] += direction * ((direction > 0 ? anchor[size] : node[size]) + gap);
              relativeLimit = target[axis];
            } else if (['x', 'y', 'dx', 'dy'].every(k => move[k] === undefined)) {
              return fail('请提供目标坐标、移动偏移或相对位置');
            }
            target.x = (move.x ?? target.x) + (move.dx ?? 0);
            target.y = (move.y ?? target.y) + (move.dy ?? 0);
            if (relativeLimit !== undefined) {
              target[axis] = direction > 0 ? Math.max(target[axis], relativeLimit) : Math.min(target[axis], relativeLimit);
            }
            const dx = target.x - node.x, dy = target.y - node.y;
            axis ??= Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
            direction ??= (axis === 'x' ? dx : dy) < 0 ? -1 : 1;
            target[axis] += clearCanvasAxis([target], nodes.filter(n => n !== node), axis, direction);
            if (relativeLimit !== undefined && direction < 0 && target[axis] > relativeLimit) {
              return fail('参照节点在该方向没有足够的无重叠空间');
            }
            Object.assign(node, { x: target.x, y: target.y });
            updated.set(node.id, node);
          }
        } else if (action === 'align') {
          const { axis } = args;
          if (!['x', 'y'].includes(axis)) return fail('axis 必须为 x（同行）或 y（同列）');
          if (!Array.isArray(args.nodes) || args.nodes.length < 2 || args.nodes.length > CANVAS_SNAPSHOT_LIMIT) {
            return fail('请选择 2 至 200 个要对齐的节点');
          }
          const selected = [...new Set(args.nodes.map(resolveNode))];
          if (selected.length < 2) return fail('请选择至少两个不同的画布节点');
          const obstacles = nodes.filter(n => !selected.includes(n));
          const [across, length] = axis === 'x' ? ['y', 'w'] : ['x', 'h'];
          const line = selected[0][across];
          selected.sort((a, b) => a[axis] - b[axis]);
          const targets = selected.map(n => ({ ...n, [across]: line }));
          if (args.distribute === true) {
            const gap = gapOf(args.gap);
            for (let i = 1; i < targets.length; i++) targets[i][axis] = targets[i - 1][axis] + targets[i - 1][length] + gap;
            const offset = clearCanvasAxis(targets, obstacles, axis);
            for (const target of targets) target[axis] += offset;
          } else {
            for (const target of targets) {
              target[axis] += clearCanvasAxis([target], obstacles, axis);
              obstacles.push(target);
            }
          }
          for (const target of targets) updated.set(target.id, target);
        } else if (action === 'move_group' || action === 'align_groups') {
          const geometry = {
            nodes: nodes.map(n => ({ ...n, group: nodeGroup.get(n.id) })),
            groups: view.groups.map(box => ({ ...box, ...live?.groups?.get(box.id) })),
            containers: view.containers.map(box => ({ ...box, ...live?.containers?.get(box.id) })),
          };
          const allBoxes = [
            ...geometry.groups.map(box => ({ kind: 'file', box })),
            ...geometry.containers.filter(c => !c.root).map(box => ({ kind: 'dir', box })),
          ];
          const resolveBox = (query) => {
            if (typeof query !== 'string' || !query.trim()) throw new Error('请提供文件框或目录容器的 ID 或名称');
            const q = query.trim();
            const exact = allBoxes.find(b => b.box.id === q);
            if (exact) return exact;
            const lower = q.toLowerCase();
            const matches = allBoxes.filter(b =>
              b.box.id.toLowerCase() === lower ||
              String(b.box.label || '').toLowerCase() === lower ||
              b.box.id.toLowerCase().endsWith('/' + lower)
            );
            if (matches.length === 1) return matches[0];
            if (matches.length > 1) throw Object.assign(new Error(`容器「${q}」重名，请使用完整路径：${matches.slice(0, 6).map(m => m.box.id).join('、')}`),
              { parts: [{ query: q, errorCode: 'ambiguous' }] });
            throw Object.assign(new Error(`当前画布没有文件框或目录容器「${q}」`), { parts: [{ query: q, errorCode: 'offCanvas' }] });
          };
          const boxMembers = (entry) => entry.kind === 'file'
            ? nodes.filter(n => nodeGroup.get(n.id) === entry.box.id)
            : nodes.filter(n => {
              const g = nodeGroup.get(n.id);
              return g && (g === entry.box.id || g.startsWith(entry.box.id + '/'));
            });
          const boundsForMove = entries => {
            // 本批已移动和即将移动的节点都按保存时的规则包框；未改动的参照框沿用当前尺寸。
            const moved = new Set([...updated.values(), ...entries.flatMap(boxMembers)]);
            const targets = [...moved].map(n => ({ node: { ...n, group: nodeGroup.get(n.id) }, x: n.x, y: n.y }));
            const { boxes } = arrangementBoxGeometry(geometry, targets);
            return new Map(boxes.map(({ box, bounds }) => [box, bounds]));
          };
          const shiftEntry = (entry, dx, dy) => {
            const members = boxMembers(entry);
            for (const n of members) {
              n.x = Math.round(n.x + dx);
              n.y = Math.round(n.y + dy);
              updated.set(n.id, n);
            }
          };

          if (action === 'move_group') {
            const list = Array.isArray(args.moves) && args.moves.length ? args.moves
              : args.group ? [{ id: args.group, x: args.x, y: args.y, dx: args.dx, dy: args.dy, relativeTo: args.relativeTo, placement: args.placement, gap: args.gap }] : [];
            if (!list.length) return fail('move_group 需要提供 group 或 moves');
            for (const move of list) {
              const entry = resolveBox(move.id ?? move.group);
              const bounds = boundsForMove([entry]);
              const cur = bounds.get(entry.box);
              let targetX = cur.x;
              let targetY = cur.y;
              let axis = 'x';
              let direction = 1;
              if (move.relativeTo !== undefined || move.placement !== undefined) {
                const anchorEntry = resolveBox(move.relativeTo);
                if (anchorEntry.box.id === entry.box.id || !['left', 'right', 'above', 'below'].includes(move.placement)) {
                  return fail('相对移动容器需要另一个参照容器和有效的 placement');
                }
                const anchor = bounds.get(anchorEntry.box);
                const gap = gapOf(move.gap ?? 36);
                axis = ['left', 'right'].includes(move.placement) ? 'x' : 'y';
                direction = ['left', 'above'].includes(move.placement) ? -1 : 1;
                targetX = anchor.x;
                targetY = anchor.y;
                if (move.placement === 'right') targetX = anchor.x + anchor.w + gap;
                else if (move.placement === 'left') targetX = anchor.x - cur.w - gap;
                else if (move.placement === 'below') targetY = anchor.y + anchor.h + gap;
                else if (move.placement === 'above') targetY = anchor.y - cur.h - gap;
              } else {
                if (canvasNumber(move.x)) targetX = move.x;
                if (canvasNumber(move.y)) targetY = move.y;
                if (canvasNumber(move.dx)) targetX += move.dx;
                if (canvasNumber(move.dy)) targetY += move.dy;
                axis = Math.abs(targetX - cur.x) >= Math.abs(targetY - cur.y) ? 'x' : 'y';
                direction = (axis === 'x' ? targetX - cur.x : targetY - cur.y) < 0 ? -1 : 1;
              }
              const targetRect = { x: targetX, y: targetY, w: cur.w, h: cur.h };
              const memberIds = new Set(boxMembers(entry).map(n => n.id));
              const obstacleRects = allBoxes
                .filter(b => b.kind === 'file' && !boxMembers(b).some(n => memberIds.has(n.id)))
                .map(b => {
                  const r = bounds.get(b.box);
                  return { x: r.x - 16, y: r.y - 16, w: r.w + 32, h: r.h + 32 };
                });
              targetRect[axis] += clearCanvasAxis([targetRect], obstacleRects, axis, direction);
              shiftEntry(entry, targetRect.x - cur.x, targetRect.y - cur.y);
            }
          } else {
            const axis = args.axis || 'x';
            if (!['x', 'y'].includes(axis)) return fail('axis 必须为 x（同行）或 y（同列）');
            const queries = Array.isArray(args.groups) && args.groups.length >= 2 ? args.groups
              : Array.isArray(args.nodes) && args.nodes.length >= 2 ? args.nodes
              : view.groups.map(g => g.id);
            const entries = [...new Map(queries.map(q => { const b = resolveBox(q); return [b.box.id, b]; })).values()];
            if (entries.length < 2) return fail('至少需要 2 个文件框或目录容器才能对齐');
            const gap = gapOf(args.gap ?? 36);
            const bounds = boundsForMove(entries);
            const items = entries.map(entry => ({ entry, rect: bounds.get(entry.box) }));
            items.sort((a, b) => a.rect[axis] - b.rect[axis]);
            const across = axis === 'x' ? 'y' : 'x';
            const length = axis === 'x' ? 'w' : 'h';
            const line = items[0].rect[across];
            let cursor = items[0].rect[axis];
            for (const item of items) {
              const next = { ...item.rect, [across]: line, [axis]: cursor };
              shiftEntry(item.entry, next.x - item.rect.x, next.y - item.rect.y);
              cursor = next[axis] + item.rect[length] + gap;
            }
          }
        } else if (action === 'tidy' && groupMode === 'file' && !args.direction && args.gap == null && args.groupGap == null) {
          // buildView 已按当前范围完整排版。此前手动整理过的画布从覆盖坐标之前的快照取回自动位置。
          const automatic = view.layoutSlots?.aiArranged ? view.layoutSlots.nodes : view.nodes;
          for (const n of automatic) updated.set(n.id, n);
        } else if (action === 'tidy') {
          // 按调用拓扑深度一键整理画布：支持 LR（从左到右）与 TB（从上到下），自动按文件/目录干净紧凑排布且零重叠。
          const direction = args.direction === 'TB' ? 'TB' : 'LR';
          const nodeGapX = gapOf(args.gap ?? 28);
          const nodeGapY = gapOf(args.gap ?? 22);
          const groupGap = gapOf(args.groupGap ?? 44);

          // 1. 计算每个节点的调用层级（rank）
          const fnIds = new Set(nodes.filter(n => n.kind !== 'var').map(n => n.id));
          const outAdj = new Map(nodes.map(n => [n.id, []]));
          const inDeg = new Map(nodes.map(n => [n.id, 0]));
          for (const e of view.edges || []) {
            if (!fnIds.has(e.from) || !fnIds.has(e.to) || e.from === e.to) continue;
            outAdj.get(e.from).push(e.to);
            inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1);
          }
          const rank = new Map();
          const queue = [...fnIds].filter(id => (inDeg.get(id) || 0) === 0);
          if (!queue.length && fnIds.size) queue.push([...fnIds][0]);
          const visited = new Set();
          for (const id of queue) rank.set(id, 0);
          while (queue.length) {
            const u = queue.shift();
            visited.add(u);
            const ru = rank.get(u) || 0;
            for (const v of outAdj.get(u) || []) {
              const nextR = ru + 1;
              if ((rank.get(v) ?? -1) < nextR && nextR <= nodes.length) {
                rank.set(v, nextR);
              }
              const deg = (inDeg.get(v) || 1) - 1;
              inDeg.set(v, deg);
              if (deg === 0 && !visited.has(v)) queue.push(v);
            }
          }
          for (const n of nodes) {
            if (n.kind === 'var') {
              const peers = (view.edges || [])
                .filter(e => e.from === n.id || e.to === n.id)
                .map(e => rank.get(e.from === n.id ? e.to : e.from))
                .filter(Number.isFinite);
              rank.set(n.id, peers.length ? Math.round(peers.reduce((s, r) => s + r, 0) / peers.length) : 0);
            } else if (!rank.has(n.id)) {
              rank.set(n.id, 0);
            }
          }

          const layoutNodeCluster = (cluster, startX, startY) => {
            const buckets = new Map();
            for (const n of cluster) {
              const r = rank.get(n.id) ?? 0;
              if (!buckets.has(r)) buckets.set(r, []);
              buckets.get(r).push(n);
            }
            const layers = [...buckets.keys()].sort((a, b) => a - b).map(r => buckets.get(r));
            for (const layer of layers) {
              layer.sort((a, b) => (a.kind === 'var') - (b.kind === 'var') || String(a.name || a.id).localeCompare(String(b.name || b.id)));
            }
            let maxX = startX, maxY = startY;
            if (direction === 'LR') {
              let cx = startX;
              for (const layer of layers) {
                let cy = startY;
                let colW = 0;
                for (const n of layer) {
                  n.x = Math.round(cx);
                  n.y = Math.round(cy);
                  updated.set(n.id, n);
                  colW = Math.max(colW, n.w);
                  cy += n.h + nodeGapY;
                }
                maxY = Math.max(maxY, cy - nodeGapY);
                cx += colW + nodeGapX;
              }
              maxX = Math.max(maxX, cx - nodeGapX);
            } else {
              let cy = startY;
              for (const layer of layers) {
                let cx = startX;
                let rowH = 0;
                for (const n of layer) {
                  n.x = Math.round(cx);
                  n.y = Math.round(cy);
                  updated.set(n.id, n);
                  rowH = Math.max(rowH, n.h);
                  cx += n.w + nodeGapX;
                }
                maxX = Math.max(maxX, cx - nodeGapX);
                cy += rowH + nodeGapY;
              }
              maxY = Math.max(maxY, cy - nodeGapY);
            }
            return { w: Math.max(1, maxX - startX), h: Math.max(1, maxY - startY) };
          };

          if (layoutMode === 'flat' || !view.groups?.length) {
            layoutNodeCluster(nodes, 48, 48);
          } else {
            // 按目录树自底向上排列文件框，确保所有目录容器互不重叠且按拓扑层级从左到右（或从上到下）排列。
            const groupNodes = new Map();
            for (const n of nodes) {
              const gid = nodeGroup.get(n.id) || '__ungrouped__';
              if (!groupNodes.has(gid)) groupNodes.set(gid, []);
              groupNodes.get(gid).push(n);
            }
            const dirIds = new Set((view.containers || []).filter(c => !c.root).map(c => c.id));
            const parentOf = (id) => {
              const parts = String(id).split('/');
              for (let i = parts.length - 1; i >= 1; i--) {
                const cand = parts.slice(0, i).join('/');
                if (dirIds.has(cand)) return cand;
              }
              return '__root__';
            };
            const childrenOf = new Map();
            const addChild = (parent, item) => {
              if (!childrenOf.has(parent)) childrenOf.set(parent, []);
              childrenOf.get(parent).push(item);
            };
            const groupMetrics = new Map();
            const networks = groupMode === 'file' ? sharedFiles(nodes, view.edges) : new Set();
            for (const g of view.groups) {
              const members = groupNodes.get(g.id) || [];
              if (!members.length) continue;
              const grid = networks.has(g.id) && accessGrid(members, view.edges, direction === 'TB', args.gap == null ? ACCESS_GAP.x : nodeGapX,
                args.gap == null ? ACCESS_GAP.y : nodeGapY);
              if (grid) for (const n of members) Object.assign(n, grid.pos.get(n.id));
              const { w, h } = grid || layoutNodeCluster(members, 0, 0);
              const avgRank = members.reduce((s, n) => s + (rank.get(n.id) || 0), 0) / members.length;
              const entry = { kind: 'file', id: g.id, members, pad: 8, top: 32, w: w + 16, h: h + 40, rank: avgRank, relX: 0, relY: 0 };
              groupMetrics.set(g.id, entry);
              addChild(parentOf(g.id), entry);
            }
            const dirMetrics = new Map();
            const sortedDirs = [...dirIds].sort((a, b) => b.length - a.length);
            for (const dirId of sortedDirs) {
              const entry = { kind: 'dir', id: dirId, pad: 10, top: 32, children: [], w: 0, h: 0, rank: 0, relX: 0, relY: 0 };
              dirMetrics.set(dirId, entry);
              addChild(parentOf(dirId), entry);
            }
            const packChildren = (items, gap) => {
              if (!items.length) return { w: 0, h: 0 };
              items.sort((a, b) => a.rank - b.rank || String(a.id).localeCompare(String(b.id)));
              // 按 rank 分栏/分行，使同一层级的模块竖排（LR 模式）或横排（TB 模式），避免拉成超长一字长蛇。
              const bands = new Map();
              for (const item of items) {
                const band = Math.round(item.rank);
                if (!bands.has(band)) bands.set(band, []);
                bands.get(band).push(item);
              }
              const orderedBands = [...bands.keys()].sort((a, b) => a - b).map(k => bands.get(k));
              let maxX = 0, maxY = 0;
              if (direction === 'LR') {
                let cx = 0;
                for (const band of orderedBands) {
                  let cy = 0, colW = 0;
                  for (const item of band) {
                    item.relX = cx;
                    item.relY = cy;
                    colW = Math.max(colW, item.w);
                    cy += item.h + gap;
                  }
                  maxY = Math.max(maxY, cy - gap);
                  cx += colW + gap;
                }
                maxX = Math.max(0, cx - gap);
              } else {
                let cy = 0;
                for (const band of orderedBands) {
                  let cx = 0, rowH = 0;
                  for (const item of band) {
                    item.relX = cx;
                    item.relY = cy;
                    rowH = Math.max(rowH, item.h);
                    cx += item.w + gap;
                  }
                  maxX = Math.max(maxX, cx - gap);
                  cy += rowH + gap;
                }
                maxY = Math.max(0, cy - gap);
              }
              return { w: maxX, h: maxY };
            };
            for (const dirId of sortedDirs) {
              const dir = dirMetrics.get(dirId);
              dir.children = childrenOf.get(dirId) || [];
              if (!dir.children.length) continue;
              const inner = packChildren(dir.children, Math.max(24, Math.round(groupGap * 0.75)));
              dir.w = inner.w + dir.pad * 2;
              dir.h = inner.h + dir.top + dir.pad;
              dir.rank = dir.children.reduce((s, c) => s + c.rank, 0) / dir.children.length;
            }
            const topItems = (childrenOf.get('__root__') || []).filter(item => item.w > 0 && item.h > 0);
            packChildren(topItems, groupGap);
            const placeTree = (item, baseX, baseY) => {
              const x = baseX + item.relX;
              const y = baseY + item.relY;
              if (item.kind === 'file') {
                for (const n of item.members) {
                  n.x = Math.round(x + item.pad + n.x);
                  n.y = Math.round(y + item.top + n.y);
                  updated.set(n.id, n);
                }
              } else {
                for (const child of item.children) {
                  placeTree(child, x + item.pad, y + item.top);
                }
              }
            };
            for (const item of topItems) placeTree(item, 48, 56);
            const ungrouped = groupNodes.get('__ungrouped__') || [];
            if (ungrouped.length) {
              const bottomY = Math.max(56, ...[...updated.values()].map(n => n.y + n.h)) + groupGap;
              layoutNodeCluster(ungrouped, 48, bottomY);
            }
          }
        }

        const clear = action === 'reset';
        const op = clear ? 'layout.clear' : 'layout.save';
        const positions = [...updated.values()].map(({ id, x, y }) => ({ id, x, y }));
        const patch = Object.fromEntries(positions.map(({ id, x, y }) => [id, { x, y, arrangedFor: groupMode }]));
        if (positions.length) {
          const geometry = view.layoutSlots?.aiArranged ? view.layoutSlots : view;
          const targets = arrangedTargets(view.nodes, { ...beforeSlot?.nodes, ...patch }, groupMode);
          const { error } = expandedArrangementBoxes(geometry, targets);
          if (error) return fail(error);
        }
        const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 240) : '';
        const slot = withCanvasWrite('arrange_canvas', () => store.transaction(() => {
          const before = store.getLayout(PROJECT.id, layoutRoot, layoutMode);
          const resetPositions = clear ? groupMode : undefined;
          const savedSlot = store.saveLayout(PROJECT.id, layoutRoot, layoutMode, { nodes: patch, resetPositions });
          store.appendEvent(PROJECT.id, {
            op, target: key, actor: 'ai',
            before: clear ? before : { nodes: pickKeys(before.nodes, [...updated.keys()]) },
            after: { nodes: patch, resetPositions, reason, view: activeView },
            ctx: canvasCtx(currentPage()),
          });
          return savedSlot;
        }));
        overlay.layout[key] = slot;
        if (live && !clear) {
          snapshotSlot = slot;
          for (const node of updated.values()) live.nodes.set(node.id, canvasRect(node));
          // 写入后文件框和画布范围由服务端重新计算。
          live.groups = live.containers = null;
          live.width = live.height = undefined;
        } else if (key === snapshotKey) {
          canvasSnapshot = null;
        }
        broadcastChange(op, 'ai', { projectId: PROJECT.id });
        return { ok: true, action, root: layoutRoot, mode: layoutMode, updatedCount: positions.length, positions, ...reviewWriteResult() };
      };

      const chatClientId = String(req.headers['x-callgraph-client'] || '').slice(0, 128);
      const GIT_GRACE_MS = 4000;
      // 列表在这里只防止无限增长，放不下时由 ai-tool-view 按窗口截断；两处都写明省略了多少。
      const GIT_LIST = 200, CALL_LIST = 200, TRACED_FUNCTIONS = 20, MAX_CALL_EDGES = 200, MAX_CANVAS_BATCH = 80, MAX_GROUPED_FUNCTIONS = 400;
      const listOffset = args => Math.max(0, Math.trunc(Number(args.offset) || 0));
      let quickGitGiven = false;
      // 只在本轮内承接上一次查询，不能拿别的对话或工程的比较结果着色。
      let queriedGitSnapshot, queriedTarget, gitDraw;
      let queriedKeywords = [], queriedFiles = [], queriedRange;
      const collectedSubagents = [];
      let turnChangeset = null, savedChangeset = null;
      const eventsBefore = store.latestEventId(chatProjectId);
      const turnWriteOps = new Set();
      const ensureTurnSnapshot = op => {
        turnWriteOps.add(op);
        turnChangeset ??= { id: turnId, projectId: chatProjectId, sessionRevision: expectedSession,
          bookmarks: new Map(), ops: [], createdAt: Date.now() };
        return turnChangeset;
      };

      const registerCommittedChange = () => {
        if (!turnChangeset.canvas && !turnChangeset.bookmarks.size) {
          aiChangesets.delete(turnChangeset.id);
          return;
        }
        turnChangeset.ops = [...turnWriteOps];
        saveAiChangeset(turnChangeset);
        if (turn) turn.changesetId = turnChangeset.id;
      };

      // 仅在同步写入两侧取样。模型等待、布局计算或其他工具运行期间的独立编辑不能算作本轮写入。
      let callEffects = [];
      const visibleNodeIds = (page) => {
        const ids = new Set();
        if (!page) return ids;
        const { roots, up, down, expansions, vars, hiddenVars, memberIds, omitted } = viewSnapshot(page);
        const limit = memberLimit(memberIds, roots, expansions);
        const skip = new Set(omitted);
        for (const scope of [...roots.map(root => ({ root, up, down })), ...expansions]) {
          ids.add(scope.root);
          if (!scope.up && !scope.down) continue;
          for (const node of subgraph(MODEL, scope.root, { up: scope.up, down: scope.down, includeVariables: false }).nodes) {
            if (!limit || limit.has(node.id)) ids.add(node.id);
          }
        }
        for (const id of vars) if (!hiddenVars.includes(id)) ids.add(id);
        for (const id of ids) if (overlay.deleted.nodes[id] || skip.has('n:' + id)) ids.delete(id);
        return ids;
      };
      const noteEffect = (before, after) => callEffects.push(canvasEffect(before, after, visibleNodeIds));
      const withCanvasWrite = (op, write) => {
        if (COMPARISON) {
          const before = { page: latestPage() };
          const result = write();
          noteEffect(before, { page: latestPage() });
          return result;
        }
        const { result, before, after } = store.transaction(() => {
          const before = savedCanvasState(), last = store.latestEventId(PROJECT.id);
          const result = write();
          store.markEvents(PROJECT.id, last, turnId);
          return { result, before, after: COMPARISON ? null : savedCanvasState() };
        });
        noteEffect(before, after ?? { ...before, page: latestPage() });
        if (after && !sameSavedCanvas(before, after)) {
          const change = ensureTurnSnapshot(op);
          if (change.canvas) {
            if (!sameSavedCanvas(change.canvas.after, before)) change.canvas.stale = true;
            change.canvas.after = after;
          } else change.canvas = { before, after, stale: false };
          registerCommittedChange();
        }
        return result;
      };
      const recordBookmarkWrite = ({ prev = null, bookmark = null }, op = 'manage_bookmarks') => {
        const changes = ensureTurnSnapshot(op).bookmarks;
        const id = (bookmark || prev).id;
        const last = changes.get(id);
        const before = last && last.revision === prev?.revision ? last.before : prev;
        if (!before && !bookmark) changes.delete(id);
        else changes.set(id, { before, revision: bookmark?.revision ?? null, lastRevision: (bookmark || prev).revision });
        callEffects.push({ counts: { bookmarks: 1 } });
        store.markEvents(PROJECT.id, eventsBefore, turnId, id);
        registerCommittedChange();
      };

      const executeAiTool = async (name, args, call) => {
        const write = operation => withCanvasWrite(name, operation);
        const compose = (...params) => write(() => composeMcpView(...params));
        assertActive();
        if (!isReadOnlyAiTool(name, args)) {
          if (accessMode === 'read') return { ok: false, blocked: true, error: tr('turn.readOnly'), _step: { errorCode: 'readOnly' } };
          if (turn) turn.writeStarted = true;
        }
        if (name === 'arrange_canvas') {
          return arrangeCanvas(args);
        }
        if (name === 'get_git_changes') {
          const keywords = changeKeywords(args.keywords ?? (args.offset ? queriedKeywords : []), gitDraw?.part);
          if (gitDraw?.refs) args = { ...args, ...gitDraw.refs };
          if (args.offset && queriedRange) args = { ...queriedRange, ...args };
          const chosenFiles = args.selectedFiles === undefined && args.offset ? queriedFiles : selectedGitFiles(args.selectedFiles);
          const wantsWorktree = !keywords.length && !chosenFiles.length && !args.excludeCommits?.length && args.baseRef === undefined && args.targetRef === undefined;
          queriedGitSnapshot = queriedTarget = queriedRange = undefined;
          queriedKeywords = queriedFiles = [];
          const full = aiGitQuery({ ...args, keywords, ...(chosenFiles.length && { selectedFiles: chosenFiles }) }, req);
          let timer;
          const waited = pendingGitChanges ? Date.now() - pendingGitChanges.startedAt : 0;
          const late = new Promise(resolve => { timer = setTimeout(resolve, Math.max(200, GIT_GRACE_MS - waited), null); });
          let result;
          try {
            // 已经给过一次摘要的，再次查询就等到底。
            result = await (COMPARISON || !wantsWorktree || quickGitGiven ? full : Promise.race([full, late]));
          } finally { clearTimeout(timer); }
          assertActive();
          const offset = listOffset(args);
          if (!result) {
            const quick = await quickGitChanges(MODEL.root);
            assertActive();
            if (quick) {
              quickGitGiven = true;
              return { ok: true, source: 'git', preliminary: tr('gitPending'),
                _step: { facts: { files: quick.changedFiles.length, ...pageFacts(quick.changedFunctions.length, GIT_LIST, offset) } },
                totals: { files: quick.changedFiles.length, functions: quick.changedFunctions.length },
                ...listPage('changedFiles', quick.changedFiles, GIT_LIST, offset), ...listPage('changedFunctions', quick.changedFunctions, GIT_LIST, offset),
                ...(quick.unreadFiles.length && { note: tr('gitUnread'), ...listPage('unreadFiles', quick.unreadFiles, GIT_LIST) }) };
            }
            result = await full;
            assertActive();
          }
          const snap = getMcpChangeSnapshot(result.snapshotId);
          queriedGitSnapshot = result.snapshotId;
          queriedTarget = snap.comparison.afterModel;
          queriedKeywords = keywords;
          queriedFiles = chosenFiles;
          queriedRange = gitRangeOf(snap.comparison);
          const compared = snap.comparison.model;
          // 分页接口每页最多 100 项，这里要的是全部改动，才能给出准确的总数。
          const allNodes = compared ? changesPage(snap.comparison, { offset: 0, limit: compared.functions.length + compared.variables.length }).nodes : [];
          const direct = matchesChange(keywords, chosenFiles);
          const describe = c => ({ id: c.id, name: c.name, file: c.file, line: c.line,
            change: keywords.length ? c.detectedChange : c.change, ...(keywords.length && { keywordMatch: direct(c) }) });
          const files = snap.comparison.git?.changedFiles || [];
          const matches = gitFileScope(snap.comparison, keywords, chosenFiles);
          const filtered = keywords.length || chosenFiles.length;
          const selected = filtered ? allNodes.filter(n => matches(n) && (!keywords.length || n.detectedChange !== 'existing')) : allNodes;
          const selectedFiles = new Set(selected.map(c => c.file));
          const allFiles = filtered ? files.filter(f => selectedFiles.has(f.file) || matches(f)) : files;
          const changedFunctions = selected.filter(c => c.kind !== 'var').map(describe);
          const changedVars = selected.filter(c => c.kind === 'var').map(describe);
          // 分组和车型分支只分析前面一部分，改动极多时不会长时间占用服务端。
          const analyzed = changedFunctions.slice(0, GIT_LIST);
          const addedCalls = addedGitCalls(compared, changedFunctions.map(f => f.id));
          const groupModel = snap?.comparison?.afterModel || snap?.comparison?.model || MODEL;
          if (snap.comparison.model) await ensureAnalysis(groupModel);
          assertActive();
          const fnIds = analyzed.map(f => f.id), varIds = changedVars.map(v => v.id);
          const { dataflow, newlyReferencedVars } = gitDataflow(snap.comparison, fnIds, varIds, {
            allReferences: args.dataflowScope === 'all',
            visible: id => !overlay.deleted.nodes[id], worlds: activeWorlds(groupModel),
          });
          const changedIds = new Set(changedFunctions.map(fn => fn.id));
          const accessChanges = (snap.comparison.accessChanges || []).filter(site => changedIds.has(site.fnId));
          const groups = analyzed.length > 1
            ? await splitChangedGroups(groupModel, fnIds, varIds, dataflow)
            : [];
          const pathBranches = analyzed.length
            ? await summarizeVehicleBranches(groupModel, analyzed.map((f) => f.id))
            : [];
          assertActive();
          return {
            _step: { facts: { files: allFiles.length, ...gitFacts(allFiles.length, changedFunctions.length, changedVars.length, offset) } },
            ok: true,
            source: result.source,
            snapshotId: result.snapshotId,
            ...gitRangeOf(snap.comparison),
            noChanges: !allNodes.length && !(result.edges?.length) && !files.length,
            ...(keywords.length && { keywords }),
            ...(chosenFiles.length && { selectedFiles: chosenFiles }),
            // 让模型用实际工程命名补充同义词，示例不计入匹配结果。
            ...(filtered && !allFiles.length && !selected.length && (allNodes.length || files.length) && {
              noMatch: true, note: tr('git.noMatch'),
              samplePaths: files.filter(matchesChange([], chosenFiles)).slice(0, 12).map(f => f.file),
              sampleNames: allNodes.filter(matchesChange([], chosenFiles)).slice(0, 24).map(n => n.name),
            }),
            totals: { files: allFiles.length, functions: changedFunctions.length, vars: changedVars.length },
            ...listPage('changedFiles', allFiles, GIT_LIST, offset),
            ...listPage('changedFunctions', changedFunctions, GIT_LIST, offset),
            ...listPage('changedVars', changedVars, GIT_LIST, offset),
            ...listPage('accessChanges', accessChanges, GIT_LIST, offset),
            ...listPage('addedCalls', addedCalls, GIT_LIST, offset),
            ...listPage('newlyReferencedVars', newlyReferencedVars, 40),
            ...listPage('dataflow', dataflow.map(v => ({ id: v.id, name: v.name, file: v.file, line: v.line,
              ...listPage('writers', v.writers, 20), ...listPage('readers', v.readers, 20) })), 40, offset),
            ...(pathBranches.length > 1 ? { pathBranches } : {}),
            ...(groups.length > 1 ? {
              isolatedGroupCount: groups.length,
              ...(analyzed.length < changedFunctions.length && { groupedFunctions: analyzed.length }),
              isolatedGroups: groups.map((g) => ({
                index: g.index,
                name: g.name,
                ...listPage('functions', g.fnIds, 12),
                vars: [...new Set([...g.varIds, ...flowForGroup(dataflow, g.fnIds, g.varIds).map(v => v.id)])]
                  .map((id) => id.replace(/^var::/, '')),
                ...listPage('tasks', g.taskIds, 8),
              })),
            } : {}),
          };
        }
        if (name === 'trace_upstream') {
          // Git 查询之后追踪该区间目标版本的完整调用图，画布尚未刷新时也能查到新函数。
          const traceModel = !COMPARISON && queriedTarget ? queriedTarget : MODEL;
          const rawFns = Array.isArray(args.functions) ? args.functions : (args.name ? [args.name] : []);
          const { resolved, ambiguous, notFound } = resolveSymbols(traceModel, rawFns, 'fn');
          if (!resolved.length) {
            return {
              ok: false,
              error: ambiguous.length ? '函数名在多个路径下重名，请指定完整「文件::函数名」或先按目录过滤' : '未找到指定函数，请用 find_symbols 按关键词查找',
              ambiguous,
              ...missing(traceModel, notFound),
            };
          }
          const direction = ['up', 'down', 'both'].includes(args.direction) ? args.direction : 'up';
          const depth = Math.max(1, Math.min(6, Math.trunc(Number(args.depth) || 4)));
          const limit = Math.max(1, Math.min(60, Number(args.limit) || 40));
          const toChainStep = (side, id, edgeKind) => {
            const cleanId = String(id || '');
            const node = side._index?.byId?.get(cleanId);
            return {
              id: cleanId,
              name: node?.name || cleanId.replace(/^var::/, '').split('::').pop() || cleanId,
              file: node?.file || '',
              line: Number(node?.line) || 0,
              ...(edgeKind ? { edgeKind } : {}),
            };
          };
          const structuredChains = [];
          // maybe：每一段是不是候选。界面据此标出是哪一段，不把整条路径都说成不确定。
          const addChain = (side, version, direction, path, edgeKeys, maybe) => {
            if (path.length < 2 || structuredChains.length >= 8) return;
            const possible = maybe.some(Boolean);
            const first = toChainStep(side, path[0]), last = toChainStep(side, path.at(-1));
            const label = COMPARISON ? '[' + version + '] ' : '';
            structuredChains.push({
              id: `${direction}:${first.id}->${last.id}:${structuredChains.length}`,
              title: label + (possible ? tr('chain.possible') : '') + (direction === 'down' ? tr('chain.down') : '') + `${first.name} → ${last.name}`,
              kind: 'call', ...(COMPARISON ? { traceVersion: version } : {}), ...(possible ? { possible: true } : {}),
              steps: path.map((nid, i) => toChainStep(side, nid, i ? (maybe[i - 1] ? 'possible' : 'call') : undefined)), edgeKeys,
            });
          };
          const offset = listOffset(args);
          const trace = (side, version, id) => {
            const keyFor = edge => evidenceEdgeKey(edge, version, COMPARISON);
            const worlds = activeWorlds(side), upstream = direction === 'down' ? null : traceToTasks(side, id, { limit, worlds });
            // 分派表候选过多时图上没有连线，入口要从表的调用点继续向上找。
            const tableCallers = unlinkedTableCallers(side).get(id) || [];
            if (upstream && !upstream.totalTasks) for (const { from, line } of tableCallers.slice(0, 3)) {
              const found = traceToTasks(side, from, { limit, worlds });
              for (const [i, chain] of found.upstreamChains.entries()) {
                if (upstream.upstreamTasks.some(task => task.id === chain.taskId)) continue;
                upstream.upstreamTasks.push(found.upstreamTasks[i]);
                upstream.upstreamChains.push({ ...chain, path: [...chain.path, id], edges: [...chain.edges, { from, to: id, line, kind: 'fnptr' }] });
              }
              upstream.totalTasks = Math.max(upstream.upstreamTasks.length, found.totalTasks);
            }
            for (const chain of upstream?.upstreamChains.slice(0, 4) || []) {
              addChain(side, version, 'up', chain.path, chain.edges.map(keyFor), chain.edges.map(possibleCall));
            }
            // 隐藏只影响画布显示，调用关系照常列出，隐藏的连线单独标明。
            const relations = (edges, end) => (edges || []).filter(isCallEvidence).map(e => ({ [end]: e[end], kind: e.kind, line: e.line,
              ...(e.via && { via: e.via }), ...(e.inferred && { inferred: true }), ...(e.resolution && { resolution: e.resolution }),
              ...(e.ambiguous && { ambiguous: true }), ...(e.absent && { absent: true }), ...(e.variants && { variants: e.variants }),
              ...(overlay.deleted.edges[keyFor(e)] && { hiddenEdge: true }) }));
            const callers = relations(side._index?.inAdj?.get(id), 'from');
            const callees = direction === 'up' ? null : relations(side._index?.outAdj?.get(id), 'to');
            const downstreamPaths = [], seenPaths = new Set();
            let reachedEnds = 0, unexplored = 0;
            if (direction === 'down' || direction === 'both') {
              const walk = variantWalk(side);
              const stack = [{ node: id, path: [id], edgeKeys: [], maybe: [], worlds: walk.start(id) }];
              while (stack.length && downstreamPaths.length < 24 && reachedEnds < 200) {
                const cur = stack.shift();
                const outs = (side._index?.outAdj?.get(cur.node) || []).filter((e) => isCallEvidence(e) && !cur.path.includes(e.to) && walk.step(cur.worlds, e, e.to));
                if (!outs.length || cur.path.length > depth) {
                  if (cur.path.length > 1) {
                    // 同一条路径的多个调用点各有链路卡，但只占一个路径名额。
                    const reached = cur.path.join('\n');
                    if (!seenPaths.has(reached)) { seenPaths.add(reached); downstreamPaths.push(cur.path); }
                    if (++reachedEnds <= 4) addChain(side, version, 'down', cur.path, cur.edgeKeys, cur.maybe);
                  }
                  continue;
                }
                for (const e of outs) {
                  if (stack.length >= 2000) { unexplored++; continue; }
                  stack.push({ node: e.to, path: [...cur.path, e.to], edgeKeys: [...cur.edgeKeys, keyFor(e)],
                    maybe: [...cur.maybe, Boolean(possibleCall(e))], worlds: walk.step(cur.worlds, e, e.to) });
                }
              }
              unexplored += stack.length;
            }
            const tasks = (upstream?.upstreamTasks || []).map((t) => ({ id: t.id, name: t.name, file: t.file, kind: t.kind }));
            const chains = (upstream?.upstreamChains || []).map((c) => ({ taskId: c.taskId, path: c.path }));
            return {
              id,
              ...(COMPARISON ? { traceVersion: version } : {}),
              // 只查下游时没有向上找过入口，不写 totalTasks: 0。
              ...(upstream && { upstreamTasks: tasks, chains, totalTasks: upstream.totalTasks,
                ...(upstream.totalTasks > tasks.length && { upstreamTasksOmitted: upstream.totalTasks - tasks.length }) }),
              ...(direction !== 'up' && { downstreamPaths, ...(unexplored && { downstreamPathsTruncated: true, note: tr('trace.more') }) }),
              callerCount: callers.length,
              ...listPage('directCallers', callers, CALL_LIST, offset),
              ...(callees && { calleeCount: callees.length, ...listPage('directCallees', callees, CALL_LIST, offset) }),
              ...(tableCallers.length && { tableCallers: tableCallers.slice(0, 20), tableNote: tr('trace.table') }),
            };
          };
          const sides = callEvidenceSides(traceModel, COMPARISON, resolved);
          const traces = [];
          for (const [version, side] of sides) for (const id of resolved.slice(0, TRACED_FUNCTIONS)) {
            if (!side._index.byId.has(id)) continue;
            traces.push(trace(side, version, id));
            await breathe();
          }
          // 没有调用者的函数可能登记为回调。给出源码里提到它的位置，不让「没有调用者」成为结论。
          if (direction !== 'down' && !COMPARISON && traceModel === MODEL && MODEL.source !== 'dot') {
            const unused = traces.filter(item => !item.callerCount && !item.tableCallers && !item.totalTasks).slice(0, 3);
            for (const item of unused) {
              const mentions = await mentionsOf(MODEL, MODEL._index.byId.get(item.id));
              if (mentions.length) Object.assign(item, { mentions, mentionsNote: tr('trace.mentions') });
            }
          }
          const pathBranches = [];
          if (direction !== 'down') for (const [version, side] of sides) {
            const found = await summarizeVehicleBranches(side, resolved.slice(0, TRACED_FUNCTIONS));
            pathBranches.push(...found.map(branch => COMPARISON ? { ...branch, traceVersion: version } : branch));
          }
          assertActive();
          // 只问一个函数时写明一共几个直接调用者、哪些没有确认，界面据此给出清单。
          const callers = resolved.length === 1 && direction !== 'down' && !COMPARISON ? uncertainCallers(sides[0][1], resolved[0], shownRelations(traceModel)) : null;
          const cut = resolved.length > TRACED_FUNCTIONS || traces.some(item => item.downstreamPathsTruncated || item.upstreamTasksOmitted ||
            item.directCallersOmitted || item.directCalleesOmitted);
          return {
            _step: { facts: { ...(callers && { callers: callers.total, uncertain: callers.uncertain }), ...(cut && { cut }) } },
            ok: true,
            direction,
            ...(traceModel !== MODEL && { snapshotId: queriedGitSnapshot, ...queriedRange }),
            functions: resolved.slice(0, TRACED_FUNCTIONS),
            ...(resolved.length > TRACED_FUNCTIONS && { notTraced: resolved.slice(TRACED_FUNCTIONS) }),
            traces,
            ...(structuredChains.length ? { chains: structuredChains } : {}),
            ...(pathBranches.length > 1 ? { pathBranches } : {}),
            ambiguous,
            ...missing(MODEL, notFound),
          };
        }
        if (name === 'remove_from_canvas') {
          if (COMPARISON) return { ok: false, error: '当前处于比较视图（只读），退出比较后才能局部移除节点' };
          const excludePaths = normalizePathPrefixes(args.excludePaths);
          const rawFns = Array.isArray(args.functions) ? args.functions : [];
          if (!excludePaths.length && !rawFns.length) {
            return { ok: false, error: '请提供要移除的 functions 或 excludePaths（例如 ["z144"]）' };
          }
          const removeIdSet = new Set();
          const shouldRemove = (id) => removeIdSet.has(id) ||
            (excludePaths.length > 0 && excludePaths.some((pref) => fileMatchesPathPrefix(fileOfNodeId(MODEL, id), pref)));

          const key = savedViewKey();
          const before = latestPage();
          if (!before || (!(before.roots?.length) && !(before.expansions?.length))) {
            return { ok: false, error: '当前画布为空，没有可移除的节点' };
          }
          // 展开当前画布实际可见节点，确保通过 up/down 带进来的被排除车型节点也能彻底去掉。
          const visibleFnIds = new Set();
          const baseRoots = (before.roots || []).flatMap((id) => remapLegacyExt(id, MODEL)).filter((id) => MODEL._index.byId.has(id));
          const baseExps = normalizeExpansions((before.expansions || [])
            .flatMap((s) => remapLegacyExt(s.root, MODEL).map((root) => ({ ...s, root })))
            .filter((s) => MODEL._index.byId.has(s.root)));
          const scopes = [
            ...baseRoots.map((r) => ({ root: r, up: Number(before.up) || 0, down: Number(before.down) || 0 })),
            ...baseExps,
          ];
          const perRoot = Math.max(120, Math.floor(600 / Math.max(1, baseRoots.length)));
          const limit = memberLimit(before.memberIds, baseRoots, baseExps);
          const skip = new Set(before.omitted);
          for (const scope of scopes) {
            const part = subgraph(MODEL, scope.root, { up: scope.up, down: scope.down, maxNodes: perRoot, includeVariables: false, worlds: activeWorlds() });
            for (const n of part.nodes) {
              if ((!limit || limit.has(n.id)) && !skip.has('n:' + n.id) &&
                  !overlay.deleted.nodes[n.id] && n.kind !== 'var') visibleFnIds.add(n.id);
            }
          }
          // 名字只在画布上现有的对象里查找。画布上有几个同名函数时先问清楚，不能一起移除。
          const shownVars = (before.vars || []).filter(id => MODEL._index.byId.has(id));
          const ambiguous = [], notFound = [];
          for (const raw of rawFns) {
            const clean = String(raw || '').trim().replace(/\(\s*\)$/, '');
            if (!clean) continue;
            const exact = [clean, 'var::' + clean].find(id => visibleFnIds.has(id) || shownVars.includes(id));
            const nameOf = id => MODEL._index.byId.get(id).name;
            const matching = test => [...visibleFnIds, ...shownVars].filter(id => test(nameOf(id)));
            let found = exact ? [exact] : matching(name => name === clean);
            if (!found.length) found = matching(name => name.toLowerCase() === clean.toLowerCase());
            const matches = narrowToActive(MODEL, found.map(id => MODEL._index.byId.get(id)));
            if (matches.length > 1) ambiguous.push(ambiguity(MODEL, clean, matches));
            else if (matches.length) removeIdSet.add(matches[0].id);
            else notFound.push(clean);
          }
          if (ambiguous.length) {
            const branches = branchesFromIds(MODEL, ambiguous.flatMap(entry => entry.candidates));
            return { ok: false, needsVehicleChoice: true, ...(branches.length > 1 && { pathBranches: branches }), ambiguous,
              ...(notFound.length && { notFound }), error: tr('remove.ambiguous') };
          }
          const removedIds = [...visibleFnIds].filter(shouldRemove), removedVars = shownVars.filter(shouldRemove);
          const parts = notFound.map(query => ({ query, errorCode: MODEL._index.byId.has(query) || MODEL._index.byName.get(query)?.length ? 'offCanvas' : 'notFound' }));
          if (!removedIds.length && !removedVars.length) {
            return { _step: { parts }, ok: true, removedCount: 0, removed: [], remainingCount: visibleFnIds.size, ...(notFound.length && { notFound }), note: '当前画布上没有匹配该条件的函数' };
          }
          const keptIds = [...visibleFnIds].filter((id) => !shouldRemove(id));
          const keptRoots = baseRoots.filter((id) => !shouldRemove(id));
          const nextRoots = keptRoots.length ? keptRoots : keptIds.slice(0, 1);
          const nextRootSet = new Set(nextRoots);
          const nextExpansions = normalizeExpansions(
            keptIds.filter(id => !nextRootSet.has(id)).map(root => {
              const prior = baseExps.find(s => s.root === root);
              return prior?.taskTargets ? prior : pathExpansion(root);
            })
          );
          const nextVars = (before.vars || []).filter((vid) => !shouldRemove(vid));
          const reason = typeof args.reason === 'string' && args.reason.trim()
            ? args.reason.trim().slice(0, 240)
            : (excludePaths.length ? tr('reason.removePaths', { paths: excludePaths.join(', ') }) : tr('reason.remove'));
          const nextPage = {
            ...before,
            projectId: PROJECT.id,
            roots: nextRoots,
            expansions: nextExpansions,
            up: 0,
            down: 0,
            vars: nextVars,
            empty: !nextRoots.length && !nextExpansions.length,
            selected: before.selected && !shouldRemove(before.selected) ? before.selected : null,
            selectedEdge: null,
            unsaved: true,
            at: 0,
            reviewing: false,
            ts: Date.now(),
          };
          write(() => store.transaction(() => {
            nextPage.revision = store.appendEvent(PROJECT.id, {
              op: 'view.compose',
              actor: 'ai',
              target: nextRoots[0] || removedIds[0] || removedVars[0],
              before,
              after: { ...nextPage, count: keptIds.length, rootCount: nextRoots.length, reason, view: viewSnapshot(nextPage) },
              ctx: bookmarkCtx(nextPage.activeBookmark),
            });
            store.setSetting(key, nextPage);
          }));
          const review = reviewWriteResult();
          if (!review.updatedWhileReviewing) pageState = nextPage;
          broadcastChange('view.compose', 'ai', { page: nextPage, bookmark: boundBookmark(nextPage), reason });
          return {
            _step: { parts },
            ok: true,
            removedCount: removedIds.length + removedVars.length,
            ...listPage('removed', [...removedIds, ...removedVars], 60),
            ...(notFound.length && { notFound }),
            remainingCount: keptIds.length,
            ...listPage('roots', nextRoots, 20),
            ...review,
          };
        }
        if (name === 'inspect_build_config') {
          const action = ['scan', 'summarize_cproject', 'read'].includes(args.action) ? args.action : 'scan';
          const scanRoot = scanRootFor(MODEL.root);
          if (action === 'scan') {
            const report = scanBuildConfig(scanRoot);
            const clangStatus = detectClang();
            const byName = MODEL._index?.byName;
            const duplicateFnNames = byName ? [...byName.values()].filter((list) => list.length > 1).length : 0;
            return {
              ...report,
              parserStatus: {
                activeParser: MODEL.parserId,
                activeParserName: MODEL.parserName,
                clangAvailable: Boolean(clangStatus.ok),
                clangVersion: clangStatus.version || null,
                clangReason: clangStatus.reason || null,
                files: MODEL.files?.length || 0,
                functions: MODEL.functions?.length || 0,
                duplicateFnNames,
                warnings: MODEL.warnings?.length || 0,
              },
            };
          }
          if (action === 'summarize_cproject') {
            const fileArg = typeof args.file === 'string' ? args.file.trim() : '';
            if (!fileArg) return { ok: false, error: 'summarize_cproject 需要提供 file（如 ".cproject" 或 "CPU0/.cproject"）' };
            const resolved = resolveBuildFile(scanRoot, fileArg);
            if (!resolved) return { ok: false, error: `未找到构建文件：${fileArg}` };
            const raw = fs.readFileSync(resolved.abs);
            const summary = summarizeCproject(decodeSource(raw));
            const sibRel = path.posix.join(path.posix.dirname(resolved.rel) === '.' ? '' : path.posix.dirname(resolved.rel), '.project');
            const sib = resolveBuildFile(scanRoot, sibRel);
            const dotProject = sib ? { file: sib.rel, ...summarizeDotProject(decodeSource(fs.readFileSync(sib.abs))) } : null;
            return { ok: true, file: resolved.rel, ...summary, ...(dotProject ? { dotProject } : {}) };
          }
          return readBuildConfigFile(scanRoot, {
            file: args.file,
            startLine: args.startLine,
            endLine: args.endLine,
            query: args.query,
            encoding: args.encoding,
          });
        }
        if (name === 'find_symbols') {
          const query = String(args.query || '').trim();
          const kind = ['fn', 'var', 'all'].includes(args.kind) ? args.kind : 'all';
          const limit = Math.max(1, Math.min(50, Number(args.limit) || 20));
          const activeModel = MODEL;
          if (!query) {
            const tasks = activeModel.parserId === 'dot' ? [] : projectTasks(activeModel).map(t => ({
              id: t.id, name: t.name, kind: t.kind, periodUs: t.us,
            }));
            const page = latestPage();
            const labelCtx = await collectCanvasLabelContext(activeModel, page);
            const { dimensions } = variantInfo();
            return {
              ok: true,
              project: PROJECT.name,
              ...(dimensions.length ? { vehicles: dimensions.map(({ id, active, values }) => ({ dimension: id, active, values: values.map(v => v.value) })) } : {}),
              ...listPage('canvasRoots', page?.roots || [], 40),
              ...listPage('tasks', tasks, 40),
              ...labelCtx,
            };
          }
          const lens = variantLens(activeModel);
          const describe = (node) => {
            const twin = lens.distinguish(node);
            return twin ? { variant: twin.tag, sameName: twin.count } : {};
          };
          const space = variantsOf(activeModel), worlds = activeWorlds(activeModel);
          const functions = kind === 'var' ? [] : search(activeModel, query, Infinity, { worlds });
          // 首次变量分析在大工程里要十几秒。没有指明要查变量时只等片刻，变量在后台继续分析，结果里注明。
          const analyzed = kind === 'fn' || COMPARISON || activeModel.source === 'dot' || Boolean(activeModel._df) ||
            await analysisWithin(activeModel, kind === 'var' ? 300_000 : functions.length ? ANALYSIS_GRACE_MS : ANALYSIS_EMPTY_GRACE_MS);
          assertActive();
          const lower = query.toLowerCase();
          const variables = kind === 'fn' || !analyzed ? [] : (activeModel.variables || [])
            .filter(v => v.name.toLowerCase().includes(lower) || v.id.toLowerCase().includes(lower));
          const accesses = COMPARISON && variables.length ? new Map(comparisonGlobals(COMPARISON).map(v => [v.id, v])) : null;
          const countOf = (id, key) => (accesses ? accesses.get(id)?.[key]?.length : activeModel._df?.[key].get(id)?.size) || 0;
          // 函数很多时仍给变量留几个位置，避免全局变量完全不出现。
          // limit 按名字计：一个函数或变量在各车型里的几份一起返回，只占一个名额。
          const entries = new Set(functions.map(fn => `${fn.name}\0${space.family(fn.file)}`)).size;
          const variableSlots = Math.min(variables.length, Math.max(limit - entries, Math.min(5, Math.floor(limit / 4))));
          const names = new Set([...new Set(variables.map(v => v.name))].slice(0, variableSlots));
          const listedVariables = space.none ? variables.slice(0, variableSlots) : variables.filter(v => names.has(v.name));
          // 比较时行号属于其中一个版本：已删除的定义只在修改前，其余取修改后。
          const versionOf = node => !COMPARISON || !node.change || node.change === 'existing' ? {}
            : { change: node.change, lineVersion: node.change === 'deleted' ? 'before' : 'after' };
          const tableCallers = COMPARISON ? null : unlinkedTableCallers(activeModel);
          const matches = [
            ...search(activeModel, kind === 'var' ? '' : query, limit - variableSlots, { worlds }).map(fn => ({ id: fn.id, name: fn.name, kind: 'fn', file: fn.file, line: fn.line, fanIn: fn.fanIn, fanOut: fn.fanOut,
              ...(tableCallers?.has(fn.id) && { tableCallers: tableCallers.get(fn.id).length }), ...versionOf(fn), ...describe(fn) })),
            ...listedVariables.map(v => ({ id: v.id, name: v.name, kind: 'var', file: v.file, line: v.line, writers: countOf(v.id, 'writers'), readers: countOf(v.id, 'readers'), ...versionOf(v), ...describe(v) })),
          ];
          const total = functions.length + variables.length;
          let edited = null;
          if (!functions.length && kind !== 'var' && !COMPARISON) {
            const { files, functions: current } = await functionsEditedSinceScan(activeModel);
            assertActive();
            const found = current.filter(fn => fn.name.toLowerCase().includes(lower) && !activeModel._index.byId.has(fn.id));
            if (found.length) edited = { ...listPage('notScannedYet', found, 20), note: tr('symbols.edited', { n: files.length }) };
          }
          return { ok: true, query, matches, total, ...edited,
            ...(total > matches.length && { truncated: true, more: tr('more.find_symbols') }),
            ...(!analyzed && { variablesPending: tr('variablesPending') }),
            ...(!total && { similar: nearMisses(activeModel, query, 5) }) };
        }
        /** 调用边交给助手时不能丢掉的几项：说不清是哪一份、只在哪些车型成立、这里没有定义。 */
        const callMarks = ({ ambiguous, variants, absent, setAside, callee }) => ({ ...(ambiguous && { ambiguous: true }), ...(variants && { variants }), ...(setAside && { setAside }),
          ...(absent && { absent: true, definedIn: (MODEL._index.byName.get(callee) || []).map(fn => fn.id).slice(0, 12) }) });
        if (name === 'read_function') {
          const readSingleFunction = async (fnId, encoding) => {
            const q = new URLSearchParams({ id: fnId });
            if (['auto', 'cp932', 'utf-8'].includes(encoding)) q.set('encoding', encoding);
            // 源码先行：变量分析首次要等很久，超过片刻就先返回源码和调用关系，读写信息随后可查。
            const src = await readMcpSource(q, { analysisWait: ANALYSIS_GRACE_MS });
            assertActive();
            const fnNode = MODEL._index.byId.get(fnId);
            const headerInfo = fnNode && !COMPARISON ? readFunctionHeaderComment(MODEL, fnNode)
              : fnNode ? await analyzeTasks(MODEL, { headerId: fnNode.id }) : { comment: '', period: null };
            assertActive();
            const twin = fnNode && variantLens(MODEL).distinguish(fnNode);
            const lines = String(src.source || '').split('\n');
            const kept = [];
            let chars = 0;
            let clipped = false;
            for (const line of lines) {
              if (kept.length >= 120 || chars + line.length + 1 > 8000) { clipped = true; break; }
              kept.push(line);
              chars += line.length + 1;
            }
            return {
              ok: true,
              id: src.id,
              name: src.name,
              traceVersion: src.traceVersion,
              file: src.file,
              startLine: src.startLine,
              endLine: kept.length ? src.startLine + kept.length - 1 : src.startLine,
              truncated: Boolean(src.truncated || clipped),
              ...(src.truncated || clipped ? { functionEndLine: src.requestedEndLine } : {}),
              ...(src.editedAfterScan && { editedAfterScan: tr('source.edited') }),
              sourceEncoding: src.sourceEncoding,
              ...(headerInfo.comment ? { headerComment: headerInfo.comment.slice(0, 1200) } : {}),
              ...(headerInfo.period ? { commentPeriod: headerInfo.period } : {}),
              source: clipped ? kept.join('\n') + '\n/* ... */' : kept.join('\n'),
              taskPeriods: src.taskPeriods,
              upstreamTasks: src.upstreamTasks?.slice(0, 12) || [],
              ...(src.totalTasks > 12 && { upstreamTasksOmitted: src.totalTasks - 12 }),
              ...listPage('calls', (src.calls || []).map(c => ({ to: c.to, callee: c.callee, line: c.line, ...callMarks(c) })), CALL_LIST),
              ...((src.calls || []).some(c => c.ambiguous) && { callsNote: tr('calls.ambiguous') }),
              ...listPage('indirectCalls', (MODEL.indirectCalls || []).filter(ic => ic.caller === src.id), 40),
              ...listPage('varAccess', src.varAccess || [], CALL_LIST),
              ...(twin && { variant: twin.tag, sameName: twin.count }),
              ...(!COMPARISON && !MODEL._df && MODEL.source !== 'dot' && { varAccessPending: tr('variablesPending') }),
            };
          };
          const rawNames = Array.isArray(args.names) && args.names.length
            ? args.names
            : [String(args.name || args.id || '').trim()].filter(Boolean);
          if (!rawNames.length) return { ok: false, error: '请提供函数名 name 或批量 names 列表' };
          const { resolved, ambiguous, notFound } = resolveSymbols(MODEL, rawNames, 'fn');
          if (!resolved.length) {
            return { ok: false, error: ambiguous.length ? '函数名重名，请改用候选中的完整「文件::函数名」' : `未找到函数：${rawNames[0]}`, ambiguous, ...missing(MODEL, notFound) };
          }
          if (Array.isArray(args.names) && args.names.length) {
            // 单个函数读不到（例如改过的文件里已经没有它）不影响其余函数。
            const items = await Promise.all(resolved.slice(0, 6).map(id => readSingleFunction(id, args.encoding).catch(error => {
              assertActive();
              return { ok: false, id, error: localizeToolError(String(error?.message || error), p.language) };
            })));
            return { ok: true, batch: true, items, ...(resolved.length > 6 && { notRead: resolved.slice(6) }), ambiguous, ...missing(MODEL, notFound) };
          }
          return await readSingleFunction(resolved[0], args.encoding);
        }
        if (name === 'read_source') {
          const encoding = ['auto', 'cp932', 'utf-8'].includes(args.encoding) ? args.encoding : 'auto';
          const fileArg = typeof args.file === 'string' ? args.file.replace(/\\/g, '/').trim() : '';
          const query = typeof args.query === 'string' ? args.query.trim() : '';
          if (fileArg && !query) {
            const start = Math.max(1, Math.trunc(Number(args.startLine) || 1));
            const end = Math.max(start, Math.min(start + 199, Math.trunc(Number(args.endLine) || (start + 119))));
            const q = new URLSearchParams({ file: fileArg, startLine: String(start), endLine: String(end), encoding });
            const src = await readMcpSource(q);
            assertActive();
            return {
              ok: true,
              file: src.file,
              startLine: src.startLine,
              endLine: src.endLine,
              totalLines: src.totalLines,
              traceVersion: src.traceVersion,
              truncated: src.endLine < Math.min(src.totalLines, Math.trunc(Number(args.endLine)) || end),
              sourceEncoding: src.sourceEncoding,
              source: src.source,
            };
          }
          if (!query) return { ok: false, error: 'read_source 需要提供 file（按行读取）或 query（全文检索）' };
          const limit = Math.max(1, Math.min(50, Math.trunc(Number(args.limit) || 25)));
          const pathPrefixes = normalizePathPrefixes(args.paths);
          const comparison = COMPARISON;
          const { model } = traceContext(null);
          // 先按从工程根目录起的前缀匹配。没有这样的目录时与 add_to_canvas 的 includePaths 一样按目录名匹配，「Z144」能找到 vehicle/Z144。
          const pathRules = pathPrefixes.map(prefix => {
            const fromRoot = rel => { const file = normalizeFilterPath(rel); return file === prefix || file.startsWith(prefix + '/'); };
            return (model.files || []).some(f => f.rel && fromRoot(f.rel)) ? fromRoot : rel => fileMatchesPathPrefix(rel, prefix);
          });
          const withinPaths = rel => pathRules.some(matches => matches(rel));
          const candidateFiles = (model.files || [])
            .filter(f => !f.manual && f.rel)
            .filter(f => !fileArg || f.rel === fileArg || f.rel.endsWith('/' + fileArg))
            .filter(f => !pathPrefixes.length || withinPaths(f.rel));
          // 一个文件都没查到时不能回答「没有匹配」，那会被当成代码里没有用到。
          if (!candidateFiles.length) {
            const wanted = [fileArg, ...(Array.isArray(args.paths) ? args.paths : [])].filter(Boolean).map(String);
            const base = path.posix.basename(wanted[0] || '').toLowerCase(), stem = base.replace(/\.\w+$/, '');
            const similar = (model.files || []).map(f => f.rel).filter(rel => rel && stem.length > 1 && rel.toLowerCase().includes(stem)).slice(0, 6);
            return { ok: false, error: tr('files.none', { names: wanted.join(', ') }), scannedFiles: 0, ...(similar.length && { similarFiles: similar }) };
          }
          const found = await searchSources({
            files: candidateFiles.map(f => f.rel), query, limit, encoding, check: assertActive,
            readBytes: file => readIndexedSourceBytes(model, file, comparison, { bulk: true }),
          });
          return { ok: true, query, ...found, scannedFiles: candidateFiles.length,
            ...(found.total > found.matches.length && { truncated: true, more: tr('more.searchSource') }) };
        }
        if (name === 'inspect_indirect_calls') {
          const fnQuery = typeof args.function === 'string' ? args.function.trim() : '';
          const tableQuery = typeof args.table === 'string' ? args.table.trim() : '';
          const limit = Math.max(1, Math.min(60, Math.trunc(Number(args.limit) || 30)));
          const allIndirect = Array.isArray(MODEL.indirectCalls) ? MODEL.indirectCalls : [];
          const allTables = Array.isArray(MODEL.fnptrTables) ? MODEL.fnptrTables : [];

          let targetFnIds = new Set();
          let targetFnNames = new Set();
          let unknownFn = false;
          if (fnQuery) {
            const { resolved, ambiguous, notFound } = resolveSymbols(MODEL, [fnQuery], 'fn');
            unknownFn = notFound.length > 0;
            for (const id of [...resolved, ...ambiguous.flatMap(a => a.candidates)]) {
              targetFnIds.add(id);
              const node = MODEL._index?.byId?.get(id);
              if (node?.name) targetFnNames.add(node.name);
            }
            const short = fnQuery.split('::').pop().replace(/\(\s*\)$/, '');
            if (short) targetFnNames.add(short);
          }

          const allMatchedTables = allTables.filter((tb) => {
            if (tableQuery && !tb.name.toLowerCase().includes(tableQuery.toLowerCase())) return false;
            if (fnQuery && !tableQuery) {
              const vals = Object.values(tb.map || {});
              const holdsTarget = vals.some((v) => targetFnNames.has(v));
              const usedByCaller = allIndirect.some((ic) => targetFnIds.has(ic.caller) && ic.table?.name === tb.name);
              return holdsTarget || usedByCaller;
            }
            return true;
          });
          const matchedTables = allMatchedTables.slice(0, limit).map((tb) => {
            const entries = Object.entries(tb.map || {});
            for (const slot of tb.unresolvedSlots || []) entries.push([slot, null]);
            return {
              name: tb.name,
              file: tb.file || '',
              line: tb.line || 0,
              isStatic: Boolean(tb.isStatic),
              slotCount: entries.length,
              slots: entries.slice(0, 60).map(([slot, fnName]) => ({ slot, target: fnName })),
              ...(entries.length > 60 ? { truncated: true } : {}),
            };
          });

          const matchedTableNames = new Set(allMatchedTables.map(t => t.name));
          const matchedCalls = allIndirect.filter((ic) => {
            if (tableQuery && ic.table?.name !== tableQuery && ic.receiver !== tableQuery) return false;
            if (fnQuery) {
              if (targetFnIds.has(ic.caller)) return true;
              if (ic.candidates?.some((c) => targetFnIds.has(c.id) || targetFnNames.has(c.name))) return true;
              if (ic.table && matchedTableNames.has(ic.table.name)) return true;
              return false;
            }
            return true;
          }).map((ic) => {
            const fn = ic.resolution === 'unresolved' && !ic.candidates?.length && !ic.member ? MODEL._index.byId.get(ic.caller) : null;
            return fn && ic.receiver ? { ...ic, ...pointerOrigin(MODEL, fn, ic.receiver) } : ic;
          });
          // 通过没有已知赋值的指针变量发起的调用，图谱里只留下一个外部符号，这里还原成未解析的调用点。
          if (targetFnIds.size && !COMPARISON && MODEL.source !== 'dot') await analysisWithin(MODEL, ANALYSIS_GRACE_MS);
          assertActive();
          for (const id of targetFnIds) matchedCalls.push(...pointerCallSites(MODEL, id));
          if (unknownFn || (tableQuery && !allMatchedTables.length && !matchedCalls.length)) {
            const names = [...(unknownFn ? [fnQuery] : []), ...(tableQuery && !allMatchedTables.length ? [tableQuery] : [])];
            return { ok: false, error: tr('indirect.none', { names: names.join(', ') }), ...missing(MODEL, unknownFn ? [fnQuery] : []) };
          }

          return {
            _step: { facts: { uncertain: unknownSites(matchedCalls.filter(call => call.resolution === 'unresolved')) } },
            ok: true,
            ...(targetFnIds.size && { functions: [...targetFnIds] }),
            ...listPage('indirectCalls', matchedCalls, limit),
            tables: matchedTables,
            ...(allMatchedTables.length > limit && { tablesOmitted: allMatchedTables.length - limit }),
            ...listPage('inferredEdges', loadInferredEdges(PROJECT.id), 40),
          };
        }
        if (name === 'add_call_edge') {
          if (COMPARISON) return { ok: false, error: '比较模式不支持添加推断调用边' };
          const rawEdges = Array.isArray(args.edges) ? args.edges : [];
          if (!rawEdges.length) return { ok: false, error: 'edges 不能为空' };
          const removing = args.remove === true;
          const addToCanvas = args.addToCanvas !== false;
          const includeTasks = args.includeTasks !== false;
          const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 240) : '';
          const resolvedEdges = [];
          const ambiguous = [];
          const notFound = [];
          const skipped = rawEdges.slice(MAX_CALL_EDGES).map(item => `${item?.from ?? ''} -> ${item?.to ?? ''}`);
          for (const item of rawEdges.slice(0, MAX_CALL_EDGES)) {
            if (!item || typeof item !== 'object') continue;
            const fromRes = resolveSymbols(MODEL, [item.from], 'fn');
            const toRes = resolveSymbols(MODEL, [item.to], 'fn');
            if (fromRes.ambiguous.length) { ambiguous.push(...fromRes.ambiguous); continue; }
            if (toRes.ambiguous.length) { ambiguous.push(...toRes.ambiguous); continue; }
            if (!fromRes.resolved.length) { notFound.push(String(item.from || '')); continue; }
            if (!toRes.resolved.length) { notFound.push(String(item.to || '')); continue; }
            const fromId = fromRes.resolved[0];
            const toId = toRes.resolved[0];
            if (fromId === toId) { skipped.push(`${fromId} -> ${toId}`); continue; }
            resolvedEdges.push({
              from: fromId,
              to: toId,
              line: Number.isInteger(item.line) && item.line >= 0 ? item.line : 0,
              via: typeof item.via === 'string' && item.via.trim() ? item.via.trim().slice(0, 120) : tr('reason.indirect'),
              reason: typeof item.reason === 'string' ? item.reason.trim().slice(0, 240) : reason,
            });
          }
          if (ambiguous.length) {
            return {
              ok: false,
              needsVehicleChoice: true,
              error: tr('ambiguousFn'),
              ambiguous,
            };
          }
          if (!resolvedEdges.length) {
            return { ok: false, error: '未解析到有效的调用边端点', ...missing(MODEL, notFound), ...(skipped.length && { skipped }) };
          }
          const currentList = loadInferredEdges(PROJECT.id);
          const pairOf = edge => `${edge.from}|${edge.to}`;
          const existingPairs = new Set(currentList.map(pairOf));
          const absent = removing ? resolvedEdges.filter(edge => !existingPairs.has(pairOf(edge))) : [];
          if (removing && absent.length === resolvedEdges.length) {
            return { _step: { errorCode: 'notFound' }, ok: false, error: tr('edges.missing'), notRemoved: absent.map(({ from, to }) => ({ from, to })), ...(notFound.length && { notFound }) };
          }
          let nextList;
          let newlyAddedCount = 0;
          let alreadyExistedCount = 0;
          if (removing) {
            const rmSet = new Set(resolvedEdges.map(e => `${e.from}|${e.to}`));
            nextList = currentList.filter(e => !rmSet.has(`${e.from}|${e.to}`));
          } else {
            const byPair = new Map(currentList.map(e => [`${e.from}|${e.to}|${e.line}`, e]));
            for (const e of resolvedEdges) {
              const key = `${e.from}|${e.to}|${e.line}`;
              if (byPair.has(key)) alreadyExistedCount++;
              else newlyAddedCount++;
              byPair.set(key, e);
            }
            nextList = [...byPair.values()];
          }
          write(() => saveInferredEdges(PROJECT.id, nextList));
          applyInferredEdges(MODEL, PROJECT.id, nextList);
          S = stats(MODEL);

          let review = reviewWriteResult();
          let canvasNodeCount = 0;
          let upstreamCount = 0;
          if (!removing && addToCanvas) {
            const fromIds = [...new Set(resolvedEdges.map((e) => e.from))];
            const toIds = [...new Set(resolvedEdges.map((e) => e.to))];
            const isAliveFn = (id) => {
              const n = MODEL._index.byId.get(id);
              return Boolean(n && n.kind !== 'var' && !n.external && !overlay.deleted.nodes[id]);
            };
            const aliveFrom = fromIds.filter(isAliveFn);
            const aliveTo = toIds.filter(isAliveFn);
            const endpointIds = [...new Set([...aliveFrom, ...aliveTo])];
            if (endpointIds.length) {
              // 复用 composeMcpView(mode:'add')，自动补齐调用方（from）的上游 TASK/上级调用链，并保留被调方（to）与连线
              let composed = null;
              if (includeTasks && aliveFrom.length) {
                try {
                  composed = compose({
                    mode: 'add',
                    changedFunctionIds: aliveFrom,
                    functionIds: aliveTo.filter((id) => !aliveFrom.includes(id)),
                    fallbackCallers: true,
                    up: 0,
                    down: 0,
                    reason: reason || tr('reason.indirectChain'),
                  });
                } catch {
                  composed = null;
                }
              }
              if (!composed) {
                try {
                  composed = compose({
                    mode: 'add',
                    changedFunctionIds: [],
                    functionIds: endpointIds,
                    up: 0,
                    down: 0,
                    reason: reason || tr('reason.indirectChain'),
                  });
                } catch {
                  composed = null;
                }
              }
              if (composed?.page) {
                const visibleSet = new Set([
                  ...(composed.page.roots || []),
                  ...(composed.page.expansions || []).map((s) => s.root),
                ]);
                canvasNodeCount = visibleSet.size;
                upstreamCount = Math.max(0, (composed.taskRoots?.length || 0) + (composed.upstreamFunctions?.length || 0));
                if (composed.updatedWhileReviewing) review = { updatedWhileReviewing: true, reviewNote: composed.reviewNote };
              } else {
                broadcastChange('edge.annotate', 'ai', { projectId: PROJECT.id });
              }
            } else {
              broadcastChange('edge.annotate', 'ai', { projectId: PROJECT.id });
            }
          } else {
            broadcastChange('edge.annotate', 'ai', { projectId: PROJECT.id });
          }

          return {
            _step: { facts: { count: removing ? currentList.length - nextList.length : newlyAddedCount,
              action: removing ? 'remove' : 'add', none: removing && nextList.length === currentList.length } },
            ok: true,
            removed: removing,
            ...(removing ? { removedCount: resolvedEdges.length - absent.length, ...(absent.length && { notRemoved: absent.map(({ from, to }) => ({ from, to })) }) }
              : { addedCount: resolvedEdges.length, newlyAddedCount, alreadyExistedCount, canvasNodeCount, upstreamCount }),
            edges: removing ? resolvedEdges.filter(edge => !absent.includes(edge)) : resolvedEdges,
            notFound,
            ...(skipped.length && { skipped }),
            ...review,
          };
        }
        if (name === 'add_to_canvas') {
          if (editIntent === 'choose' || (keepCanvas && targetChanged())) return { ok: false, error: tr('canvas.choose') };
          // 用户要求补图时，即使模型沿用上一轮的拆分、替换或另存参数，也只追加到原画布。
          if (keepCanvas) {
            if (Array.isArray(args.groups)) return { ok: false, error: tr('canvas.continue') };
            args = { ...args, mode: 'add', splitByGroup: false, bookmarkName: undefined };
          }
          const includeTasks = args.includeTasks !== false;
          const includePaths = normalizePathPrefixes(args.includePaths);
          const excludePaths = normalizePathPrefixes(args.excludePaths);
          const up = Math.max(0, Math.min(3, Math.trunc(Number(args.up) || 0)));
          const down = Math.max(0, Math.min(3, Math.trunc(Number(args.down) || 0)));
          const reason = typeof args.reason === 'string' ? args.reason.slice(0, 240) : '';
          let targetModel = MODEL;
          let defaultFnIds = [];
          let defaultVarIds = [];
          let deletedFnIds = [];
          let snapshotId;
          let gitComparison = null;
          const detectedNodeChanges = new Map();
          const detectedAddedEdges = [];

          const custom = Array.isArray(args.groups);
          if (custom && (args.groups.length < 2 || args.groups.some(g => !g || typeof g.name !== 'string' || !g.name.trim() ||
              !Array.isArray(g.functions) || !g.functions.length || (g.vars !== undefined && !Array.isArray(g.vars))))) {
            return { ok: false, error: '请给至少两个分组分别指定书签名和函数列表' };
          }
          const fromGit = Boolean(gitDraw?.picked || args.fromGit || args.snapshotId !== undefined || args.baseRef !== undefined ||
            args.targetRef !== undefined || args.selectedFiles !== undefined || args.excludeCommits !== undefined);
          const includeNewCalls = fromGit && (args.includeNewCalls ?? !custom);
          let includeDataflow = Boolean((fromGit || args.includeDataflow === true) && args.includeDataflow !== false);
          // 本轮用户选中的范围优先。同轮查询已锁定快照时继续使用快照，不能悄悄改查工作区。
          if (fromGit && gitDraw?.refs) args = { ...args, ...gitDraw.refs, snapshotId: args.snapshotId ?? queriedGitSnapshot };
          const hasRefs = args.baseRef !== undefined || args.targetRef !== undefined || args.excludeCommits !== undefined;
          const sameRange = queriedRange && ['baseRef', 'targetRef', 'excludeCommits'].every(k =>
            args[k] === undefined || isDeepStrictEqual(args[k], queriedRange[k] ?? (k === 'excludeCommits' ? [] : undefined)));
          const reuseQuery = sameRange && (args.snapshotId === undefined || args.snapshotId === queriedGitSnapshot);
          let chosenFiles = fromGit && args.selectedFiles === undefined && reuseQuery ? queriedFiles : selectedGitFiles(args.selectedFiles);
          let snapshotKeywords;
          const excludeColorPaths = normalizePathPrefixes(args.excludeColorPaths);
          if (fromGit || (custom && COMPARISON)) {
            if (fromGit) {
              // 显式区间优先于本轮隐式快照。显式快照失效或与区间冲突时，不能改查别的差分。
              const requested = args.snapshotId !== undefined ? args.snapshotId : (!hasRefs || reuseQuery) ? queriedGitSnapshot : undefined;
              let snap;
              if (requested !== undefined) {
                try {
                  snap = getMcpChangeSnapshot(typeof requested === 'string' ? requested.trim() : '');
                } catch {
                  return { ok: false, error: tr('gitSnapshotExpired') };
                }
                if (['baseRef', 'targetRef'].some(key => args[key] !== undefined && args[key] !== snap.comparison.git?.[key]) ||
                    (args.excludeCommits !== undefined && !isDeepStrictEqual(args.excludeCommits, snap.comparison.git?.excludeCommits ?? []))) {
                  throw new Error('指定的 Git 引用与当前比较快照不符');
                }
              } else {
                const gitRes = await aiGitQuery(args, req);
                assertActive();
                snap = getMcpChangeSnapshot(gitRes.snapshotId);
              }
              if (args.selectedFiles === undefined && snap.selectedFiles) chosenFiles = snap.selectedFiles;
              snapshotKeywords = snap.keywords;
              gitComparison = snap.comparison;
              if (!gitComparison.model) return { ok: false, ...gitRangeOf(gitComparison), error: tr('gitClean') };
              if (COMPARISON) snapshotId = snap.id;
              targetModel = gitComparison.model;
            } else gitComparison = COMPARISON;
            const hidden = (snapshotId ? comparisonBase?.overlay ?? overlay : overlay).deleted.nodes;
            const directFns = (targetModel.functions || []).filter(n => !n.external && !hidden[n.id] && n.change !== 'existing');
            const impactFns = directFns.length ? directFns : (targetModel.functions || []).filter(n => !n.external && !hidden[n.id] && (n.impact || n.macroImpact || n.periodImpact));
            const keywords = fromGit ? changeKeywords(args.keywords?.length ? args.keywords : reuseQuery ? queriedKeywords : snapshotKeywords, gitDraw?.part) : [];
            const matches = gitFileScope(gitComparison, keywords, chosenFiles);
            defaultFnIds = (keywords.length ? directFns : impactFns).filter(matches).map(n => n.id);
            defaultVarIds = (targetModel.variables || []).filter(v => !hidden[v.id] && v.change !== 'existing' && matches(v)).map(v => v.id);
            if ((keywords.length || chosenFiles.length) && !defaultFnIds.length && !defaultVarIds.length && !custom && !args.functions?.length) {
              return { ok: false, noMatch: true, keywords, error: tr('git.noMatch') };
            }
            for (const n of [...(targetModel.functions || []), ...(targetModel.variables || [])]) {
              if (['modified', 'added', 'deleted'].includes(n.change)) detectedNodeChanges.set(n.id, n.change);
            }
            for (const e of targetModel.edges || []) {
              if (e.change === 'added') detectedAddedEdges.push(e);
            }
            // 普通画布用当前工程解析可编辑节点与连线。变更分类始终来自上面选定的区间。
            if (!COMPARISON && gitComparison) {
              assertActive();
              await refreshLiveProject();
              assertActive();
              targetModel = MODEL;
              // 已删除的函数在当前源码里没有节点，普通画布画不出来，写明而不是悄悄略过。
              deletedFnIds = defaultFnIds.filter((id) => !MODEL._index?.byId?.has(id));
              defaultFnIds = defaultFnIds.filter((id) => MODEL._index?.byId?.has(id));
            }
          }
          const groupModel = gitComparison?.afterModel || COMPARISON?.afterModel || MODEL;
          if (includeDataflow || defaultVarIds.length || args.vars?.length || args.groups?.some(g => g.vars?.length)) {
            if (!COMPARISON && MODEL.source !== 'dot') await ensureAnalysis(MODEL);
            if (groupModel !== MODEL) await ensureAnalysis(groupModel);
            assertActive();
          }
          defaultVarIds = defaultVarIds.filter(id => targetModel._index.byId.has(id));

          assertActive();
          const hasExplicitFns = Array.isArray(args.functions) && args.functions.length > 0;
          const hasExplicitVars = Array.isArray(args.vars) && args.vars.length > 0;
          const matchesFile = matchesChange([], chosenFiles);
          const filterByPath = ids => ids.filter(id => matchesFile(targetModel._index.byId.get(id)) && !matchesNodePath(targetModel, id, excludePaths));
          if (deletedFnIds.length) deletedFnIds = deletedFnIds.filter(id => !matchesNodePath(gitComparison.model, id, excludePaths));
          const resolveGroupSymbols = (items, kind) => {
            const res = resolveSymbols(targetModel, items, kind, node =>
              matchesFile(node) && !excludePaths.some(prefix => fileMatchesPathPrefix(node.file, prefix)) &&
              (!includePaths.length || includePaths.some(prefix => fileMatchesPathPrefix(node.file, prefix))));
            res.resolved = filterByPath(res.resolved);
            return res;
          };
          const explicitGroups = [];
          for (const g of args.groups || []) {
            const fns = resolveGroupSymbols(g.functions, 'fn'), vars = resolveGroupSymbols(g.vars, 'var');
            if (!fns.resolved.length || fns.ambiguous.length || vars.ambiguous.length || fns.notFound.length || vars.notFound.length) {
              return { ok: false, error: '分组符号无法确定：' + g.name, ambiguous: [...fns.ambiguous, ...vars.ambiguous],
                notFound: [...fns.notFound, ...vars.notFound] };
            }
            const name = g.name.trim().slice(0, 60);
            if (explicitGroups.some(group => group.name === name)) return { ok: false, error: '分组书签名称重复：' + name };
            explicitGroups.push({ name, fnIds: fns.resolved, varIds: vars.resolved, taskNames: [] });
          }
          const fnRes = hasExplicitFns ? resolveGroupSymbols(args.functions, 'fn') : { resolved: filterByPath(defaultFnIds), ambiguous: [], notFound: [] };
          const implicitVars = hasExplicitFns || (fromGit && !includeDataflow) ? [] : filterByPath(defaultVarIds);
          const varRes = hasExplicitVars ? resolveGroupSymbols(args.vars, 'var') : { resolved: implicitVars, ambiguous: [], notFound: [] };
          // 按改动自动分组时每组各存一个书签，不受一张画布 80 个函数的限制；其余情况先取前 80 个，剩下的在结果里列出。
          const splitting = !custom && !COMPARISON && fromGit && args.mode !== 'add' && args.splitByGroup !== false && !hasExplicitFns;
          let actualFnIds = custom ? [...new Set(explicitGroups.flatMap(g => g.fnIds))]
            : fnRes.resolved.slice(0, splitting ? MAX_GROUPED_FUNCTIONS : MAX_CANVAS_BATCH);
          const varIds = custom ? [...new Set(explicitGroups.flatMap(g => g.varIds))] : varRes.resolved.slice(0, MAX_CANVAS_BATCH);
          // 重名函数/变量（如不同车型目录下同名文件/同名函数）绝不静默跳过或私自猜选：先拦截要求询问。
          const allAmbiguous = [...fnRes.ambiguous, ...varRes.ambiguous];
          if (allAmbiguous.length) {
            const candidateIds = allAmbiguous.flatMap((entry) => entry.candidates || []);
            const ambBranches = branchesFromIds(targetModel, candidateIds);
            return {
              ok: false,
              needsVehicleChoice: true,
              ...(ambBranches.length > 1 ? { pathBranches: ambBranches } : {}),
              ambiguous: allAmbiguous,
              notFound: [...fnRes.notFound, ...varRes.notFound],
              error: ambBranches.length > 1
                ? tr('ambiguousBranches', { branches: ambBranches.map((b) => b.prefix).join(tr('itemSep')) })
                : tr('ambiguousSymbols'),
            };
          }
          // 仅勾选了变量定义文件时，用实际读写函数连接变量。读写者只作为上下文，不再从它们寻找其他改动。
          const variableOnly = fromGit && !actualFnIds.length && varIds.length > 0 && !hasExplicitFns && !custom;
          const hidden = (snapshotId ? comparisonBase?.overlay ?? overlay : overlay).deleted.nodes;
          // 即使漏传 fromGit/snapshotId，若当前处于对比会话、同轮已查 Git 快照，或所选函数含改动标记，也自动开启数据流追踪。
          let dataflowComparison = gitComparison;
          let modelDataflowSeeds = null;
          if (!dataflowComparison && args.includeDataflow !== false && !variableOnly && actualFnIds.length) {
            const isModOrAdd = (model, id) => ['modified', 'added'].includes(model?._index?.byId?.get(id)?.change);
            if (COMPARISON && actualFnIds.some(id => isModOrAdd(COMPARISON.model, id))) {
              dataflowComparison = COMPARISON;
              includeDataflow = true;
            } else if (queriedGitSnapshot) {
              try {
                const snap = getMcpChangeSnapshot(queriedGitSnapshot);
                if (snap?.comparison?.model && actualFnIds.some(id => isModOrAdd(snap.comparison.model, id))) {
                  dataflowComparison = snap.comparison;
                  includeDataflow = true;
                }
              } catch { /* 快照已过期时不强行报错，继续按普通标记判断 */ }
            }
            if (!includeDataflow) {
              const modifiedOverlayFns = actualFnIds.filter(id => ['modified', 'added'].includes(overlay.nodes?.[id]?.change));
              if (modifiedOverlayFns.length) {
                modelDataflowSeeds = modifiedOverlayFns;
                includeDataflow = true;
              }
            }
          }
          const dfGroupModel = dataflowComparison?.afterModel || groupModel;
          if (includeDataflow) {
            if (!COMPARISON && MODEL.source !== 'dot') await ensureAnalysis(MODEL);
            if (dfGroupModel !== MODEL) await ensureAnalysis(dfGroupModel);
            assertActive();
          }
          const visibleNode = id => !hidden[id] && !matchesNodePath(targetModel, id, excludePaths);
          const dfResult = includeDataflow || variableOnly
            ? (dataflowComparison
              ? gitDataflow(dataflowComparison, actualFnIds, varIds, {
                live: COMPARISON ? dfGroupModel : MODEL, worlds: activeWorlds(dfGroupModel),
                allReferences: args.dataflowScope === 'all',
                visible: visibleNode,
              })
              : modelDataflow(targetModel, modelDataflowSeeds ?? actualFnIds, varIds, {
                worlds: activeWorlds(targetModel),
                visible: visibleNode,
              }))
            : { dataflow: [], truncated: false };
          const { dataflow } = dfResult;
          let contextTruncated = Boolean(dfResult.truncated);
          if (variableOnly) {
            const peers = new Set(dataflow.flatMap(v => [...v.writers, ...v.readers]));
            contextTruncated = peers.size > MAX_CANVAS_BATCH;
            actualFnIds = [...peers].slice(0, MAX_CANVAS_BATCH);
          }
          // 支持仅追加全局变量到已有画布
          const currentPage = latestPage();
          const pureVars = !actualFnIds.length && varIds.length > 0 && !fromGit && (currentPage?.roots?.length > 0);
          if (!actualFnIds.length && !pureVars) {
            return {
              ok: false,
              error: varIds.length ? '当前画布为空，添加变量时请同时指定至少一个相关函数'
                : '未匹配到可加入画布的函数，请用 find_symbols 查找正确的名称',
              ambiguous: [],
              ...missing(targetModel, [...fnRes.notFound, ...varRes.notFound]),
            };
          }
          const mode = custom ? 'replace' : args.mode === 'replace' || args.mode === 'add'
            ? args.mode
            : (fromGit || (typeof args.bookmarkName === 'string' && args.bookmarkName.trim()) ? 'replace' : 'add');
          // 安全拦截：检测到多车型同名文件/函数或上游调用链横跨多个车型目录分支（如 z145 与 z144）且未指定筛选时，先让 AI 询问用户再入图。
          if (!COMPARISON && !pureVars && !includePaths.length && !excludePaths.length && !args.includeAllBranches) {
            let branches = await summarizeVehicleBranches(groupModel, actualFnIds, { includeUpstream: includeTasks });
            if (!branches.length && !fromGit && hasExplicitFns) {
              branches = findCrossVehicleDuplicateBranches(groupModel, actualFnIds, {
                selectedIds: uiSelectedIds,
                promptText: recentUserPromptText,
              });
            }
            if (branches.length > 1) {
              return {
                ok: false,
                needsVehicleChoice: true,
                pathBranches: branches,
                error: tr('chooseBranches', { n: branches.length, branches: branches.map((b) => b.prefix).join(tr('itemSep')) }),
              };
            }
          }
          const splitGroups = custom ? explicitGroups : (splitting && !variableOnly && !pureVars && actualFnIds.length > 1)
            ? await splitChangedGroups(groupModel, actualFnIds, varIds, dataflow)
            : [];
          assertActive();
          const grouped = splitGroups.length > 1;
          if (!grouped) actualFnIds = actualFnIds.slice(0, MAX_CANVAS_BATCH);
          const scopes = grouped ? splitGroups : [{ name: '', fnIds: actualFnIds, varIds }];
          const pathFilter = { includePaths, excludePaths };
          // 目标与补齐的上下文分开记录。不能给追加前已在画布上的无关函数、同名变量顺手上色。
          const targets = new Set(variableOnly ? varIds : scopes.flatMap(g => [...g.fnIds, ...g.varIds]));
          const skipColor = id => matchesNodePath(targetModel, id, excludeColorPaths) || !matchesFile(targetModel._index.byId.get(id));
          // 调用和读写发生在发起一端。按文件筛选时，目标在外部仍可有新增连线。
          const skipEdgeColor = e => skipColor(e.from) || matchesNodePath(targetModel, e.to, excludeColorPaths);
          // 点名要加入的函数以前移出过：先恢复，否则加入以后仍然看不见。
          const removedEarlier = COMPARISON || snapshotId ? [] : [...new Set([...actualFnIds, ...varIds])].filter(id => overlay.deleted.nodes[id]);
          if (removedEarlier.length) write(() => setRemoved({ nodes: removedEarlier }, true, 'ai'));
          const isNode = id => targetModel._index.byId.has(id) && !hidden[id] && !targetModel._index.byId.get(id).external;
          const assignedFns = new Set(actualFnIds);
          const mergeTaskTargets = (dst, src, skipIds = new Set()) => {
            if (!src?.size) return;
            for (const [id, next] of src) {
              if (skipIds.has(id)) continue;
              const set = dst.get(id) || new Set();
              for (const t of next) set.add(t);
              dst.set(id, set);
            }
          };
          for (const g of scopes) {
            const flows = flowForGroup(dataflow, g.fnIds, g.varIds);
            g.varIds = [...new Set([...g.varIds, ...flows.map(v => v.id)])];
            // 连接函数的变量沿用定义处的差分，不能因新增了读写关系就视为新增变量。
            for (const v of flows) if (detectedNodeChanges.has(v.id)) targets.add(v.id);
            const capacity = Math.max(0, MAX_CANVAS_BATCH - g.fnIds.length);
            const callees = fromGit && !variableOnly ? gitCallees(COMPARISON ? groupModel : MODEL, gitComparison.model, g.fnIds, {
              includeNewCalls, down, max: capacity,
              canAdd: id => isNode(id) && !assignedFns.has(id) && !matchesNodePath(targetModel, id, excludePaths),
            }) : [];
            const peers = [...new Set(flows.flatMap(v => [...v.writers, ...v.readers]).filter(id => !assignedFns.has(id)))];
            const context = [...new Set([...callees, ...peers])];
            contextTruncated ||= context.length > capacity;
            g.contextIds = context.slice(0, capacity);
            g.callees = callees.slice(0, capacity);
            g.peerRoots = [];
            g.peerChainFns = [];
            g.peerTargets = new Map();
            await breathe();
            assertActive();
            const withinGroup = id => !assignedFns.has(id) || g.fnIds.includes(id);
            const trace = (grouped && includeTasks) ? changedFunctionScope(dfGroupModel, null, g.fnIds, isNode, pathFilter, { fallbackCallers: true }) : null;
            // 为跨函数数据流对端补齐上游 TASK / 调用链，并限制其上游中转节点不带出无关兄弟调用边。
            if (includeTasks && includeDataflow && !variableOnly && peers.length) {
              const peerSet = new Set(peers);
              const baseCountIds = new Set([...g.fnIds, ...g.contextIds, ...(trace?.taskRoots || []), ...(trace?.functionIds || [])].filter(withinGroup));
              const addedPeerRoots = new Set();
              const addedPeerChain = new Set();
              const protectedPeerTargets = new Set([...g.fnIds, ...peers, ...(trace?.taskRoots || [])]);
              for (const peer of peers) {
                if (!g.contextIds.includes(peer)) continue;
                let peerTrace;
                try {
                  peerTrace = changedFunctionScope(dfGroupModel, null, [peer], isNode, pathFilter, { fallbackCallers: true });
                } catch {
                  contextTruncated = true;
                  continue;
                }
                const nextRoots = [...peerTrace.taskRoots].filter(withinGroup);
                const nextChain = [...peerTrace.functionIds].filter(id => withinGroup(id) && !peerSet.has(id));
                const nextAll = new Set([...baseCountIds, ...addedPeerRoots, ...addedPeerChain, ...nextRoots, ...nextChain]);
                if (nextAll.size > MAX_CANVAS_BATCH) {
                  contextTruncated = true;
                  continue;
                }
                for (const id of nextRoots) {
                  addedPeerRoots.add(id);
                  protectedPeerTargets.add(id);
                }
                for (const id of nextChain) addedPeerChain.add(id);
                mergeTaskTargets(g.peerTargets, peerTrace.taskTargets, protectedPeerTargets);
              }
              for (const id of protectedPeerTargets) g.peerTargets.delete(id);
              g.peerRoots = [...addedPeerRoots];
              g.peerChainFns = [...addedPeerChain].filter(id => !addedPeerRoots.has(id));
            }
            if (!grouped) continue;
            if (fromGit && trace) {
              g.taskTargets = trace.taskTargets;
              for (const id of g.contextIds) g.taskTargets.delete(id);
              mergeTaskTargets(g.taskTargets, g.peerTargets, new Set([...g.fnIds, ...g.contextIds, ...trace.taskRoots, ...g.peerRoots]));
            }
            const roots = [...new Set([...(trace?.taskRoots || []), ...g.peerRoots])].filter(withinGroup);
            g.roots = roots.length ? roots : g.fnIds;
            g.functions = [...new Set([...(trace?.functionIds || g.fnIds), ...g.contextIds, ...g.peerChainFns])]
              .filter(id => withinGroup(id) && !g.roots.includes(id));
            if (g.roots.length + g.functions.length > MAX_CANVAS_BATCH) {
              if (custom) return { ok: false, error: '分组超过 80 个函数：' + g.name };
              // 自动分组放不下上游链路时只保留改动函数本身，仍放不下的在结果里列出。
              g.roots = g.fnIds.slice(0, MAX_CANVAS_BATCH);
              g.functions = [];
              g.withoutChain = true;
            }
          }
          const active = scopes[0];
          const activeGroup = grouped ? active : null;
          const activeFnsForCanvas = active.fnIds;
          const activeVarsForCanvas = active.varIds;
          const activeNonGroupFns = [...new Set([...active.contextIds, ...active.peerChainFns])];
          const composePayload = pureVars
            ? { mode: 'add', roots: currentPage.roots.slice(0, 1), changedFunctionIds: [], vars: varIds, up: 0, down: 0, reason: reason || tr('reason.addVars') }
            : {
              mode,
              ...(snapshotId ? { snapshotId } : {}),
              ...(includePaths.length ? { includePaths } : {}),
              ...(excludePaths.length ? { excludePaths } : {}),
              ...(grouped ? { roots: active.roots, functionIds: active.functions, changedFunctionIds: [] }
                : includeTasks ? {
                  changedFunctionIds: activeFnsForCanvas,
                  ...(active.peerRoots.length ? { roots: active.peerRoots } : {}),
                  functionIds: activeNonGroupFns,
                  fallbackCallers: true,
                }
                : { roots: activeFnsForCanvas, functionIds: active.contextIds, changedFunctionIds: [] }),
              vars: activeVarsForCanvas,
              up: custom ? 0 : up,
              down: custom || fromGit ? 0 : down,
              reason: reason || (activeGroup ? tr('reason.split', { name: activeGroup.name }) : tr(fromGit ? 'reason.addGit' : 'reason.add')),
            };
          let composed;
          let fallbackNote = '';
          const composeOptions = {
            chatClientId,
            excludePaths,
            ...(active.peerTargets?.size ? { peerTargets: active.peerTargets } : {}),
            ...(fromGit && {
              excludeColorPaths, selectedFiles: chosenFiles,
              includeNewCalls, includeDataflow, fromGit, groupTargets: active.taskTargets,
              existingFunctions: mode === 'add' ? visibleNodeIds(currentPage) : null,
            }),
          };
          if (keepCanvas && targetChanged()) return { ok: false, error: tr('canvas.choose') };
          try {
            composed = compose(composePayload, composeOptions);
          } catch (err) {
            if (includeTasks && !pureVars && !grouped && /80|入口过多/.test(err.message)) {
              actualFnIds = activeFnsForCanvas.slice(0, MAX_CANVAS_BATCH - active.contextIds.length);
              composed = compose({
                mode,
                ...(snapshotId ? { snapshotId } : {}),
                ...(excludePaths.length ? { excludePaths } : {}),
                roots: actualFnIds,
                functionIds: active.contextIds,
                changedFunctionIds: [],
                vars: activeVarsForCanvas,
                up: Math.min(up, 1),
                down: fromGit ? 0 : Math.min(down, 1),
                reason: reason || tr('reason.add'),
              }, composeOptions);
              fallbackNote = '上游入口链超过 80 个函数，只加入了目标函数本体，没有加入上游';
            } else throw err;
          }
          // 此处同步组图已经完成，只有本工具引发的比较切换可以更新对话的会话版本。
          if (snapshotId && COMPARISON?.id === snapshotId) expectedSession = sessionRevision;
          // 多个相互隔离的改动自动拆分为多个书签视图（或用户显式指定 bookmarkName 时保存书签）
          const createdBookmarks = [];
          const bookmarkWrites = [];
          const allGroupCanvasIds = new Set([
            ...(composed.page.roots || []),
            ...(composed.page.expansions || []).map((s) => s.root),
          ]);
          if (grouped) {
            const groupMode = composed.page.groupMode || 'file';
            store.transaction(() => {
              for (const g of splitGroups) {
                const bmRoots = g.roots, bmVars = g.varIds;
                const bmExpansions = normalizeExpansions([...bmRoots.slice(1), ...g.functions].map(root => pathExpansion(root, g.taskTargets)));
                const bmName = !custom && includePaths.length && !g.name.toLowerCase().includes(includePaths[0])
                  ? `${includePaths.join('+')} · ${g.name}`.slice(0, 60)
                  : g.name;
                for (const id of [...bmRoots, ...bmExpansions.map((s) => s.root)]) allGroupCanvasIds.add(id);
                const savedBm = saveBookmarkWithEvent({
                  name: bmName,
                  roots: bmRoots,
                  up: composed.page.up,
                  down: composed.page.down,
                  group: composed.page.group ?? true,
                  groupMode,
                  vars: bmVars,
                  expansions: bmExpansions,
                  ...omitExpandedPaths(targetModel, { ...composed.page, roots: bmRoots, expansions: bmExpansions, omitted: [] }, excludePaths),
                }, 'ai', { isForeground: false });
                bookmarkWrites.push(savedBm);
                createdBookmarks.push({
                  id: savedBm.bookmark?.id ?? null,
                  name: bmName,
                  functions: g.fnIds.map((id) => id.split('::').pop()),
                  vars: bmVars.map((id) => id.replace(/^var::/, '')),
                  tasks: g.taskNames,
                });
              }
            });
          } else if (!COMPARISON && typeof args.bookmarkName === 'string' && args.bookmarkName.trim()) {
            const bmName = args.bookmarkName.trim().slice(0, 60);
            try {
              const savedBm = saveBookmarkWithEvent({
                name: bmName,
                roots: composed.page.roots || [],
                up: composed.page.up ?? 0,
                down: composed.page.down ?? 0,
                group: composed.page.group ?? true,
                groupMode: composed.page.groupMode || 'file',
                vars: composed.page.vars || [],
                expansions: composed.page.expansions || [],
                ...omittedFields(composed.page.omitted),
                ...memberFields(composed.page.memberIds),
              }, 'ai', { isForeground: false });
              bookmarkWrites.push(savedBm);
              createdBookmarks.push({ id: savedBm.bookmark?.id ?? null, name: bmName });
            } catch { /* ignore */ }
          }
          bookmarkWrites.forEach(saved => recordBookmarkWrite(saved, 'add_to_canvas'));
          if (createdBookmarks.length) broadcastChange('bookmark.save', 'ai', { projectId: PROJECT.id });
          // 着色只取所选区间与本次目标的交集。保留上下文和手工注释，两端任一被排除就跳过该线。
          const placed = new Set([...allGroupCanvasIds, ...scopes.flatMap(g => g.varIds), ...(composed.page.vars || [])]);
          // 两个端点分别放入不同书签时，之间的连线没有入图。
          const groupIds = grouped ? scopes.map(g => new Set([...g.roots, ...g.functions, ...g.varIds])) : null;
          const colored = { nodes: 0, edges: 0 };
          if (!COMPARISON && fromGit && (detectedNodeChanges.size || detectedAddedEdges.length || excludeColorPaths.length)) {
            write(() => store.transaction(() => {
              overlay.nodes = overlay.nodes || {};
              overlay.edges = overlay.edges || {};
              const edgeIdx = sourceEdgeIndex(MODEL);
              if (excludeColorPaths.length || chosenFiles.length || mode === 'replace') {
                // 跳过本次写入还不够，之前按 Git 画过的节点和边会带着旧分类重新出现。
                const shown = new Set([...placed, ...visibleNodeIds(composed.page)]);
                const resetNodes = [...shown].filter(id => skipColor(id) || (mode === 'replace' && !detectedNodeChanges.has(id)));
                const added = new Set(detectedAddedEdges.map(e => edgeKeyOf(e)));
                const stale = [];
                for (const target of resetNodes) {
                  const change = overlay.nodes[target]?.change;
                  if (change) stale.push({ kind: 'node', target, change });
                }
                for (const [target, { change }] of Object.entries(overlay.edges)) {
                  if (!change) continue;
                  const e = edgeIdx.exact.get(target);
                  if (!e || !shown.has(e.from) || !shown.has(e.to)) continue;
                  if (!skipEdgeColor(e) && (mode !== 'replace' || added.has(edgeKeyOf(e)))) continue;
                  if (groupIds && !groupIds.some(ids => ids.has(e.from) && ids.has(e.to))) continue;
                  stale.push({ kind: 'edge', target, change });
                }
                for (const { kind, target, change } of store.priorGitChanges(PROJECT.id, stale)) {
                  const merged = writeAnnotation(kind, target, { change }, 'ai');
                  if (merged) (kind === 'node' ? overlay.nodes : overlay.edges)[target] = merged;
                }
              }
              for (const [id, ch] of detectedNodeChanges) {
                if (!targets.has(id) || !placed.has(id) || skipColor(id) || !MODEL._index.byId.has(id)) continue;
                const prevColor = overlay.nodes?.[id]?.color;
                const patch = prevColor ? { change: ch } : { change: ch, color: null };
                const merged = writeAnnotation('node', id, patch, 'ai');
                if (merged) overlay.nodes[id] = merged;
                colored.nodes++;
              }
              for (const e of detectedAddedEdges) {
                if (!placed.has(e.from) || !placed.has(e.to) || (!targets.has(e.from) && !targets.has(e.to))) continue;
                if (groupIds && !groupIds.some(ids => ids.has(e.from) && ids.has(e.to))) continue;
                if (skipEdgeColor(e)) continue;
                const live = edgeIdx.exact.get(edgeKeyOf(e)) || edgeIdx.pairs.get(`${e.from}->${e.to}`);
                if (!live) continue;
                const key = annotationEdgeKey(overlay.edges, live, MODEL);
                const merged = writeAnnotation('edge', key, { change: 'added' }, 'ai');
                if (merged) overlay.edges[key] = merged;
                colored.edges++;
              }
            }));
          }
          // 自动将画布上可达的 TASK 周期（含函数头注释中的周期）以线段标签（TASK:xms）形式标出，替代函数左上角角标。
          let autoTaskLabels = 0;
          if (!COMPARISON && includeTasks) {
            try {
              const labelModel = MODEL;
              const detected = await analyzeTasks(labelModel, { onlyIds: allGroupCanvasIds });
              assertActive();
              const taskItems = [];
              const seenEdge = new Set();
              for (const s of detected.suggestions || []) {
                if (s.kind !== 'task' || !allGroupCanvasIds.has(s.from) || !allGroupCanvasIds.has(s.to)) continue;
                if (seenEdge.has(s.edgeKey)) continue;
                const existingLabels = normalizeLabels(overlay.edges?.[s.edgeKey]?.labels ?? overlay.edges?.[s.edgeKey]?.label);
                if (existingLabels.some((l) => l.preset === 'task')) continue;
                seenEdge.add(s.edgeKey);
                taskItems.push({ edgeKey: s.edgeKey, preset: 'task', text: s.text });
              }
              if (taskItems.length && MODEL === labelModel) {
                const applied = write(() => applyMcpTaskLabels({ items: taskItems, merge: true }));
                autoTaskLabels = applied.edgeKeys?.length || 0;
              }
            } catch { /* 自动 TASK 线段标签不影响主组图结果 */ }
          }
          // 后台为有变更的函数预生成并保存流程图（带修改前后颜色对比）
          if (sessionCurrent() && !COMPARISON && gitComparison) {
            const changedEntries = actualFnIds
              .filter(id => placed.has(id) && !skipColor(id) && ['modified', 'added'].includes(detectedNodeChanges.get(id)))
              .map((id) => ({ id, change: detectedNodeChanges.get(id) }));
            if (changedEntries.length) {
              prewarmChangedFlowcharts(PROJECT.id, MODEL, changedEntries, gitComparison.beforeModel, gitComparison.beforePath);
            }
          }
          const addedIds = [...new Set([...actualFnIds, ...scopes.flatMap(g => [...g.varIds, ...g.contextIds])])].filter(id => placed.has(id));
          const wanted = custom ? actualFnIds : [...fnRes.resolved, ...varRes.resolved];
          const notAdded = wanted.filter(id => !placed.has(id));
          if (scopes.some(g => g.withoutChain)) fallbackNote = '上游入口链超过 80 个函数，只加入了目标函数本体，没有加入上游';
          const addedNames = addedIds.map((id) => {
            const node = targetModel._index?.byId?.get(id);
            return node?.name || String(id).replace(/^var::/, '').split('::').pop();
          }).filter(Boolean);
          return {
            _step: { facts: { action: mode, ...(notAdded.length && { shown: wanted.length - notAdded.length, total: wanted.length }) } },
            ok: true,
            editable: !COMPARISON,
            ...(fromGit && { ...gitRangeOf(gitComparison), ...(!COMPARISON && { colored }),
              ...(excludeColorPaths.length && { excludeColorPaths }), ...(chosenFiles.length && { selectedFiles: chosenFiles }) }),
            ...((fromGit || includeDataflow || args.includeDataflow !== undefined) && { includeDataflow }),
            ...(fromGit && { includeNewCalls, ...listPage('downstreamIds', [...new Set(scopes.flatMap(g => g.callees))].filter(id => placed.has(id)), 80) }),
            ...(contextTruncated && { contextTruncated: true, contextNote: tr('git.contextLimit') }),
            addedCount: addedIds.length,
            addedNames: [...new Set(addedNames)].slice(0, 30),
            ...(notAdded.length && { ...listPage('notAdded', notAdded, 200), notAddedNote: tr('notAdded', { max: MAX_CANVAS_BATCH }) }),
            ...(deletedFnIds.length && listPage('deletedFunctions', deletedFnIds, 60)),
            ...(removedEarlier.length && { shownAgain: removedEarlier, shownAgainNote: tr('shownAgain') }),
            autoTaskLabels,
            ...(createdBookmarks.length ? { bookmarks: createdBookmarks, activeBookmark: createdBookmarks[0].name } : {}),
            ...(keepCanvas && { updatedCurrentCanvas: true, currentBookmarkId: composed.page.activeBookmark?.id }),
            ...listPage('roots', composed.page.roots, 30),
            ...listPage('vars', composed.page.vars, 40),
            resolved: actualFnIds.filter(id => placed.has(id)),
            ambiguous: [...fnRes.ambiguous, ...varRes.ambiguous],
            notFound: [...fnRes.notFound, ...varRes.notFound],
            untracedIds: composed.untracedIds || [],
            ...(composed.updatedWhileReviewing ? { updatedWhileReviewing: true, reviewNote: composed.reviewNote } : {}),
            ...(fallbackNote ? { note: fallbackNote } : {}),
          };
        }
        if (name === 'apply_labels') {
          if (COMPARISON) return { ok: false, error: '当前处于比较视图（只读），退出比较后才能写入标签' };
          let rawItems = Array.isArray(args.items) ? args.items : [];
          let remaining = 0;
          let skippedCallOrders = 0;
          const page = latestPage();
          const scope = (!rawItems.length && args.autoDetect) || rawItems.some(item => item && fixedCallLabel(item))
            ? await canvasLabelScope(page) : null;
          assertActive();
          if (!rawItems.length && args.autoDetect) {
            const model = MODEL;
            const labelCtx = await collectCanvasLabelContext(model, page, scope);
            if (MODEL !== model) return { ok: false, error: '源码已刷新，请重新检测标签' };
            rawItems = labelCtx.suggestedLabels;
            remaining = labelCtx.suggestedLabelsOmitted || 0;
            skippedCallOrders = labelCtx.skippedCallOrders || 0;
          }
          if (!rawItems.length && !args.autoDetect) return { ok: false, error: tr('labels.needItems') };
          const items = [];
          const seenEdgePreset = new Set();
          for (const item of rawItems) {
            const from = resolveSymbols(MODEL, [item.from], 'fn');
            const to = resolveSymbols(MODEL, [item.to], 'fn');
            if (!from.resolved.length || !to.resolved.length) {
              return {
                ok: false,
                error: tr('labels.endpoints', { from: item.from, to: item.to }),
                ambiguous: [...from.ambiguous, ...to.ambiguous],
                notFound: [...from.notFound, ...to.notFound],
              };
            }
            const lineSuffix = Number.isInteger(Number(item.line)) && Number(item.line) > 0 ? `:${Number(item.line)}` : '';
            const edgeKey = `${from.resolved[0]}->${to.resolved[0]}${lineSuffix}`;
            const dedupeKey = item.preset === 'free'
              ? `${edgeKey}|${item.preset}|${item.text ?? ''}`
              : `${edgeKey}|${item.preset}`;
            if (seenEdgePreset.has(dedupeKey)) continue;
            seenEdgePreset.add(dedupeKey);
            items.push({
              edgeKey,
              preset: item.preset,
              ...(item.text !== undefined ? { text: String(item.text) } : {}),
              ...(item.order !== undefined ? { order: Number(item.order) } : {}),
              ...(item.preset === 'free' && item.border !== undefined ? { border: item.border } : {}),
              ...(item.preset === 'free' && item.color !== undefined ? { color: item.color } : {}),
              ...(item.preset !== 'call' && item.preset !== 'free' && item.note !== undefined ? { note: String(item.note) } : {}),
            });
          }
          assertActive();
          const applied = items.length ? write(() => applyMcpTaskLabels({ items, merge: true }, scope)) : { edgeKeys: [] };
          const skipped = new Set(applied.skippedEdgeKeys);
          skippedCallOrders += skipped.size;
          const accepted = items.filter(item => !fixedCallLabel(item) || !skipped.has(item.edgeKey));
          const written = mergeEffects(callEffects).effect.labels || 0;
          const notes = [];
          if (skippedCallOrders) notes.push(tr('labels.skipDispatch', { n: skippedCallOrders }));
          if (remaining) notes.push(tr('labels.remaining', { n: remaining }));
          if (!notes.length && !items.length) notes.push(tr('labels.complete'));
          return { _step: { facts: { ids: accepted.flatMap(item => item.edgeKey.replace(/:\d+$/, '').split('->')), count: written,
            kinds: [...new Set(accepted.map(item => item.preset))] } },
            ok: true, applied: applied.edgeKeys.length, edgeKeys: applied.edgeKeys,
            ...(skippedCallOrders && { skippedCallOrders }), ...(skipped.size && { skippedEdgeKeys: [...skipped] }),
            ...(remaining && { remainingSuggestions: remaining }), ...(notes.length && { note: notes.join(' ') }),
            ...reviewWriteResult() };
        }
        const flowModel = name === 'inspect_dataflow' && !COMPARISON && queriedTarget ? queriedTarget : MODEL;
        const toChainStep = (id, edgeKind) => {
          const cleanId = String(id || '');
          const node = flowModel._index?.byId?.get(cleanId);
          return {
            id: cleanId,
            name: node?.name || cleanId.replace(/^var::/, '').split('::').pop() || cleanId,
            file: node?.file || '',
            line: Number(node?.line) || 0,
            ...(edgeKind ? { edgeKind } : {}),
          };
        };
        const resolveFnOrVar = (raw) => {
          const text = String(raw || '').trim();
          if (!text) return { resolved: [], ambiguous: [], notFound: [] };
          const exact = flowModel._index?.byId?.get(text);
          if (exact && !exact.external) {
            return { resolved: [exact.id], ambiguous: [], notFound: [] };
          }
          const fnRes = resolveSymbols(flowModel, [text], 'fn');
          if (fnRes.resolved.length || fnRes.ambiguous.length) return fnRes;
          return resolveSymbols(flowModel, [text], 'var');
        };
        if (name === 'inspect_dataflow') {
          const rawTarget = String(args.target || '').trim();
          if (!rawTarget) return { ok: false, error: tr('flow.target') };
          const maxPaths = Math.max(1, Math.min(20, Math.trunc(Number(args.maxPaths) || 10)));
          if (!COMPARISON && flowModel.source !== 'dot') {
            await ensureAnalysis(flowModel);
            assertActive();
          }
          const tRes = resolveFnOrVar(rawTarget);
          if (!tRes.resolved.length) {
            return {
              ok: false,
              error: tRes.ambiguous.length ? tr('flow.ambiguous') : tr('flow.missing', { name: rawTarget }),
              ambiguous: tRes.ambiguous,
              ...missing(flowModel, tRes.notFound),
            };
          }
          const targetId = tRes.resolved[0];
          const targetNode = flowModel._index?.byId?.get(targetId);
          const rawPeer = typeof args.peer === 'string' ? args.peer.trim() : '';
          if (rawPeer) {
            const pRes = resolveFnOrVar(rawPeer);
            if (!pRes.resolved.length) {
              return {
                ok: false,
                error: pRes.ambiguous.length ? tr('flow.ambiguousPeer') : tr('flow.noPeer', { peer: rawPeer }),
                ambiguous: pRes.ambiguous,
                ...missing(flowModel, pRes.notFound),
              };
            }
            const peerId = pRes.resolved[0];
            if (peerId === targetId) return { ok: false, error: tr('flow.same') };
            const peerNode = flowModel._index?.byId?.get(peerId);
            const df = await (COMPARISON ? comparisonPairDataflow(COMPARISON, targetId, peerId) : pairDataflow(flowModel, targetId, peerId));
            assertActive();
            const pathTotal = df.paths?.length || 0, rwPaths = (df.paths || []).slice(0, maxPaths);
            const sharedVars = variablesOnPaths(df, rwPaths).slice(0, 20);
            const chains = rwPaths.slice(0, 6).map((p, idx) => ({
              id: `dfpair:${targetId}:${peerId}:${idx}`,
              title: `${toChainStep(p.nodes[0]).name} → ${toChainStep(p.nodes.at(-1)).name}`,
              kind: 'dataflow',
              steps: p.nodes.map((nid, si) => toChainStep(nid, si > 0 ? 'var' : undefined)),
            }));
            return {
              ok: true,
              ...(flowModel !== MODEL && { snapshotId: queriedGitSnapshot, ...queriedRange }),
              target: targetId,
              targetName: targetNode?.name || targetId,
              peer: peerId,
              peerName: peerNode?.name || peerId,
              rwPaths,
              sharedVars,
              ...((df.truncated || pathTotal > rwPaths.length) && { truncated: true, pathTotal }),
              ...(df.partial ? { partial: true } : {}),
              chains,
            };
          }
          const dir = ['in', 'out', 'both'].includes(args.dir) ? args.dir : 'both';
          const dirs = dir === 'both' ? ['in', 'out'] : [dir];
          const allEdges = [];
          const touchedVarIds = new Set();
          const touchedPeerIds = new Set();
          let cut = false;
          for (const d of dirs) {
            const resDf = await (COMPARISON ? comparisonDataflow(COMPARISON, targetId, d) : dataflowFor(flowModel, targetId, d));
            assertActive();
            cut ||= Boolean(resDf.truncated || resDf.vars?.some(v => v.truncated) || (targetNode?.kind !== 'var' && resDf.vars?.length >= 16));
            const own = (resDf.edges || []).map(e => ({ ...e, dir: d }));
            // 两个方向各占一半，不让写入者把读取者挤掉。
            allEdges.push(...own.slice(0, 40 / dirs.length));
            cut ||= own.length > 40 / dirs.length;
            for (const v of resDf.vars || []) if (v?.id) touchedVarIds.add(v.id);
            for (const n of resDf.nodes || []) if (n?.id && n.id !== targetId) touchedPeerIds.add(n.id);
          }
          const chains = [];
          const seenChain = new Set();
          for (const e of allEdges.slice(0, maxPaths)) {
            const k = `${e.from}->${e.to}`;
            if (seenChain.has(k)) continue;
            seenChain.add(k);
            chains.push({
              id: `df:${k}:${chains.length}`,
              title: `${toChainStep(e.from).name} → ${toChainStep(e.to).name}`,
              kind: 'dataflow',
              // at：在函数的哪一行读写。
              steps: [toChainStep(e.from), { ...toChainStep(e.to, 'var'), ...(e.line > 0 && { at: e.line }) }],
            });
          }
          // 不同周期的任务同时读写、又没有找到保护：会不会真的撞上只是推断，没有运行记录。
          const across = !COMPARISON && targetNode?.kind === 'var' ? withTaskPeriods([targetNode], flowModel)[0]?.crossPeriod : null;
          return {
            ...(across && !across.protected && { _step: { facts: { uncertain: [{ cert: 'inferred', kind: 'race' }] } } }),
            ok: true,
            ...(flowModel !== MODEL && { snapshotId: queriedGitSnapshot, ...queriedRange }),
            target: targetId,
            targetName: targetNode?.name || targetId,
            dir,
            ...accessSummary(COMPARISON ? [COMPARISON.beforeModel, COMPARISON.afterModel] : [flowModel], targetId, dir, cut, listOffset(args)),
            vars: [...touchedVarIds].slice(0, 20).map((id) => toChainStep(id)),
            peers: [...touchedPeerIds].slice(0, 20).map((id) => toChainStep(id)),
            edges: allEdges,
            ...(cut && { truncated: true, more: tr('more.inspect_dataflow') }),
            chains: chains.slice(0, 8),
          };
        }
        if (name === 'present_logic') {
          const rawTargets = [
            ...(typeof args.root === 'string' && args.root.trim() ? [args.root.trim()] : []),
            ...(Array.isArray(args.targets) ? args.targets : []),
          ].filter(Boolean);
          let seedIds = [];
          if (!rawTargets.length) {
            const cur = latestPage();
            seedIds = (cur?.roots || []).slice(0, 6);
            if (!seedIds.length) return { ok: false, error: tr('walk.empty'), _step: { errorCode: 'offCanvas' } };
          } else {
            let matches = rawTargets.map(resolveFnOrVar);
            if (matches.some(m => m.notFound.length) && !COMPARISON && MODEL.source !== 'dot') {
              // 暂定全局定义可能要到数据流索引建立后才成为图节点。
              await ensureAnalysis(MODEL);
              assertActive();
              matches = rawTargets.map(resolveFnOrVar);
            }
            const ambiguous = matches.flatMap(m => m.ambiguous);
            if (ambiguous.length) {
              const branches = branchesFromIds(MODEL, ambiguous.flatMap(a => a.candidates || []));
              return { ok: false, needsVehicleChoice: branches.length > 1,
                ...(branches.length > 1 ? { pathBranches: branches } : {}), ambiguous,
                error: tr('walk.ambiguous') };
            }
            const notFound = matches.flatMap(m => m.notFound);
            if (notFound.length) return { ok: false, error: tr('walk.missing', { names: notFound.join(', ') }), ...missing(MODEL, notFound) };
            seedIds = [...new Set(matches.flatMap(m => m.resolved))];
          }
          const direction = ['up', 'down', 'both'].includes(args.direction) ? args.direction : 'both';
          const depth = Math.max(1, Math.min(5, Math.trunc(Number(args.depth) || 2)));
          const focusFilter = normalizePathPrefixes(args.focusFilter);
          const includeDataflow = args.includeDataflow !== false;
          const addToCanvas = args.addToCanvas !== false;
          if (addToCanvas && COMPARISON) return { ok: false, error: tr('walk.compare'), _step: { errorCode: 'comparison' } };
          // 一份导览只能讲述一个版本。优先修改后，删除的根可回到修改前。
          const side = callEvidenceSides(MODEL, COMPARISON, seedIds).reverse().find(([, m]) => !COMPARISON || seedIds.every(id => m._index.byId.has(id)));
          if (!side) return { ok: false, error: tr('walk.versions'), _step: { errorCode: 'comparison' } };
          const [traceVersion, source] = side;
          const sliceNodes = new Map(); // 节点 ID → 相对根的有向层级
          const sliceEdges = [];
          const seenEdge = new Set();
          const allowId = (id) => {
            const n = source._index?.byId?.get(id);
            if (!n || n.external || n.headerSymbol || overlay.deleted.nodes[id]) return false;
            if (focusFilter.length && n.kind !== 'var') {
              const file = fileOfNodeId(source, id);
              if (!focusFilter.some(pref => fileMatchesPathPrefix(file, pref)) && !seedIds.includes(id)) return false;
            }
            return true;
          };
          for (const sid of seedIds) {
            if (allowId(sid) && !sliceNodes.has(sid)) sliceNodes.set(sid, 0);
          }
          // 数据流按「写者 → 变量 → 读者」讲解，画布则将读写合为「函数 → 变量」一条边。
          const presentationEdgeKey = e => {
            if (!e.df) return evidenceEdgeKey(e, traceVersion, COMPARISON);
            const writer = e.kind === 'df-write';
            const fn = writer ? e.from : e.to, variable = writer ? e.to : e.from;
            if (COMPARISON) {
              const edge = MODEL._index.outAdj.get(fn)?.find(edge => edge.kind === 'var' && edge.to === variable &&
                edge.versions?.includes(traceVersion) && (edge.via === '读写' || edge.via === (writer ? '写' : '读')));
              if (edge) return edgeKeyOf(edge);
            }
            return canvasEdgeKey({ from: fn, to: variable, kind: 'var' });
          };
          for (const upstream of [true, false]) {
            if (upstream ? direction === 'down' : direction === 'up') continue;
            const walk = variantWalk(source);
            const queue = seedIds.filter(id => sliceNodes.has(id)).map(id => ({ id, d: 0, worlds: walk.start(id) })).filter(item => item.worlds);
            while (queue.length && sliceNodes.size < 40) {
              const { id, d, worlds } = queue.shift();
              if (d >= depth) continue;
              let edges;
              if (source._index.byId.get(id)?.kind === 'var') {
                const dir = upstream ? 'in' : 'out';
                const flow = await dataflowFor(source, id, dir);
                assertActive();
                edges = flow.edges;
              } else {
                const adj = upstream ? source._index.inAdj : source._index.outAdj;
                edges = (adj.get(id) || []).filter(isCallEvidence);
              }
              for (const e of edges) {
                const peer = upstream ? e.from : e.to;
                const key = presentationEdgeKey(e);
                if (!allowId(peer) || overlay.deleted.edges[key] || !walk.step(worlds, e, peer)) continue;
                const relation = e.df ? e.kind + ':' + key : key;
                if (!seenEdge.has(relation)) { seenEdge.add(relation); sliceEdges.push(e); }
                if (!sliceNodes.has(peer)) sliceNodes.set(peer, (upstream ? -1 : 1) * (d + 1));
                const onward = walk.next(worlds, e, peer);
                if (onward) queue.push({ id: peer, d: d + 1, worlds: onward });
                if (sliceNodes.size >= 40) break;
              }
            }
          }
          const fnSliceIds = [...sliceNodes.keys()].filter(id => MODEL._index?.byId?.get(id)?.kind !== 'var');
          const varSliceIds = [...sliceNodes.keys()].filter(id => MODEL._index?.byId?.get(id)?.kind === 'var');
          if (includeDataflow && !COMPARISON && MODEL.source !== 'dot') {
            await ensureAnalysis(MODEL);
            assertActive();
            const df = MODEL._df;
            if (df?.fnAccess) {
              const fnSet = new Set(fnSliceIds);
              const varScore = new Map();
              for (const fid of fnSliceIds) {
                const acc = df.fnAccess.get(fid);
                if (!acc) continue;
                for (const vid of [...(acc.reads?.keys() || []), ...(acc.writes?.keys() || [])]) {
                  if (overlay.deleted.nodes[vid]) continue;
                  varScore.set(vid, (varScore.get(vid) || 0) + 1);
                }
              }
              const topVars = [...varScore.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 6)
                .map(([vid]) => vid);
              for (const vid of topVars) {
                if (!varSliceIds.includes(vid) && fnSet.size) varSliceIds.push(vid);
              }
            }
          }
          let composedResult = null;
          if (!sliceNodes.size) return { ok: false, error: tr('walk.noVisible'), _step: { errorCode: 'offCanvas' } };
          if (addToCanvas) {
            if (!fnSliceIds.length) return { ok: false, error: tr('walk.noFunctions'), addedToCanvas: false };
            const minLayer = Math.min(...fnSliceIds.map(id => sliceNodes.get(id) ?? 0));
            const topRoots = fnSliceIds.filter(id => (sliceNodes.get(id) ?? 0) === minLayer);
            const restFns = fnSliceIds.filter(id => !topRoots.includes(id));
            try {
              composedResult = compose({
                mode: args.mode === 'replace' ? 'replace' : 'add',
                roots: topRoots.length ? topRoots : fnSliceIds.slice(0, 4),
                functionIds: restFns,
                changedFunctionIds: [],
                vars: varSliceIds,
                up: 0,
                down: 0,
                reason: String(args.title || tr('walk.reason')).slice(0, 120),
              }, { chatClientId });
            } catch (error) {
              return { ok: false, error: error.message, addedToCanvas: false };
            }
          }
          // 构建按执行层级排序的 Walkthrough 步骤
          const layers = new Map();
          for (const id of fnSliceIds) {
            const d = sliceNodes.get(id) ?? 0;
            if (!layers.has(d)) layers.set(d, []);
            layers.get(d).push(id);
          }
          const sortedDepths = [...layers.keys()].sort((a, b) => a - b);
          const presTitle = (COMPARISON ? '[' + traceVersion + '] ' : '') + String(args.title || tr('walk.title', { name: toChainStep(seedIds[0]).name })).slice(0, 80);
          const steps = sortedDepths.slice(0, 6).map((d, idx) => {
            const nids = layers.get(d).slice(0, 10);
            const names = nids.map(id => toChainStep(id).name);
            const stepEdges = sliceEdges.filter(e => nids.includes(e.from) || nids.includes(e.to)).slice(0, 24).map(presentationEdgeKey);
            const roleLabel = d < 0 ? tr('walk.up') : d === 0 ? tr('walk.core') : tr('walk.down');
            return {
              index: idx,
              title: `${roleLabel} (${names.slice(0, 3).join(tr('itemSep'))}${names.length > 3 ? '…' : ''})`,
              summary: tr('walk.functions', { n: nids.length, names: names.join(tr('itemSep')) }),
              nodeIds: nids,
              edgeKeys: stepEdges,
              focusNodeId: nids[0],
            };
          });
          if (varSliceIds.length) {
            steps.push({
              index: steps.length,
              title: tr('walk.globals', { n: varSliceIds.length }),
              summary: tr('walk.rw', { names: varSliceIds.map(v => toChainStep(v).name).join(tr('itemSep')) }),
              nodeIds: varSliceIds,
              edgeKeys: [...new Set(sliceEdges.filter(e => e.df).map(presentationEdgeKey))],
              focusNodeId: varSliceIds[0],
            });
          }
          const presentation = {
            id: `pres_${Date.now().toString(36)}`,
            title: presTitle,
            steps,
          };
          const chains = [];
          for (const e of sliceEdges.slice(0, 6)) {
            const label = COMPARISON ? '[' + traceVersion + '] ' : '';
            chains.push({
              id: `pres_edge:${e.kind}:${presentationEdgeKey(e)}`,
              title: label + (possibleCall(e) ? tr('chain.possible') : '') + `${toChainStep(e.from).name} → ${toChainStep(e.to).name}`,
              kind: e.df ? 'dataflow' : 'call',
              edgeKeys: [presentationEdgeKey(e)],
              steps: [toChainStep(e.from), toChainStep(e.to, e.kind || 'call')],
            });
          }
          const canvasOverlay = {
            action: 'highlight',
            nodeIds: [...fnSliceIds, ...varSliceIds].slice(0, 60),
            edgeKeys: [...new Set(sliceEdges.map(presentationEdgeKey))].slice(0, 80),
            label: presTitle,
          };
          // 浏览器会从对话流启动逐步导览。无浏览器发起的请求仍向观察画布广播全图摘要。
          if (composedResult && !chatClientId) sendClientEvent(chatClientId, 'canvas_overlay', canvasOverlay);
          // 层数、每层函数数和节点总数都有上限，超出时写明，讲解不能当作全貌。
          const truncated = sliceNodes.size >= 40 || sortedDepths.length > 6 || [...layers.values()].some(layer => layer.length > 10);
          return {
            _step: { facts: { ids: seedIds } },
            ok: true,
            ...(truncated && { truncated: true }),
            title: presTitle,
            ...(COMPARISON ? { traceVersion } : {}),
            nodeCount: fnSliceIds.length + varSliceIds.length,
            ...(sliceNodes.size >= 40 && { truncated: true, note: tr('walk.limited', { n: 40 }) }),
            edgeCount: sliceEdges.length,
            presentation,
            chains,
            addedToCanvas: Boolean(composedResult),
            ...(composedResult ? { canvasOverlay } : {}),
            ...(composedResult?.updatedWhileReviewing ? { updatedWhileReviewing: true, reviewNote: composedResult.reviewNote } : {}),
          };
        }
        if (name === 'canvas_visual') {
          const action = args.action || 'highlight';
          if (!['highlight', 'play_flow', 'clear'].includes(action)) return { ok: false, error: tr('visual.unsupported') };
          const wanted = (Array.isArray(args.nodeIds) ? args.nodeIds : []).slice(0, 80).map(String);
          const known = new Map(wanted.map(text => [text, identifySymbol(text)]));
          const parts = wanted.filter(text => !known.get(text)).map(query => {
            const same = (MODEL._index.byName.get(query.replace(/\(\s*\)$/, '')) || []).map(node => node.id);
            return same.length > 1 ? { query, errorCode: 'ambiguous', candidates: same, count: same.length } : { query, errorCode: 'notFound' };
          });
          const marked = [...new Set([...known.values()].filter(Boolean))];
          const payload = {
            action,
            // 模型只写名称且没有重名时换成完整 ID，否则画布上什么都不会亮。
            nodeIds: wanted.map(text => known.get(text) || text),
            edgeKeys: (Array.isArray(args.edgeKeys) ? args.edgeKeys : []).slice(0, 120).map(String),
            ...(typeof args.label === 'string' && args.label.trim() ? { label: args.label.trim().slice(0, 80) } : {}),
          };
          sendClientEvent(chatClientId, 'canvas_overlay', payload);
          return { ...(wanted.length && { _step: { parts, facts: { ids: marked, count: marked.length } } }), ok: true, ...payload, canvasOverlay: payload };
        }
        if (name === 'diagnose_canvas') {
          const check = ['all', 'orphans', 'indirect', 'labels', 'layout'].includes(args.check) ? args.check : 'all';
          const page = pageState?.projectId === PROJECT.id && (pageState.comparisonId ?? null) === (COMPARISON?.id ?? null)
            ? pageState : latestPage();
          const at = !COMPARISON && page?.at > 0 ? page.at : 0;
          const historical = at ? store.viewAt(PROJECT.id, at) : null;
          const viewOverlay = at ? store.overlayAt(PROJECT.id, at) : overlay;
          const scope = viewSnapshot(historical || page || {});
          const roots = historical?.empty ? [] : scope.roots;
          const expansions = historical?.empty ? [] : scope.expansions;
          const fallback = COMPARISON && !roots.length && !(scope.empty && !expansions.length && !scope.vars.length);
          const view = await buildView(fallback ? COMPARISON.roots : roots, fallback ? 0 : scope.up, fallback ? 0 : scope.down,
            scope.group, null, { want: scope.vars, skip: scope.hiddenVars, omitted: scope.omitted, memberIds: scope.memberIds, expansions, groupMode: scope.groupMode,
              preview: true, signal: abort.signal }, viewOverlay);
          assertActive();
          if (!view.nodes.length) {
            return {
              ok: true,
              healthReport: {
                score: 100,
                summary: tr('health.empty'),
                issues: [],
              },
            };
          }
          const issues = [];
          const visNodes = new Set(view.nodes.map(n => n.id));
          const connected = new Set(view.edges.flatMap(e => [e.from, e.to]));
          let labelCtx;
          if (check === 'all' || check === 'labels') {
            const functions = new Set(view.nodes.filter(n => n.kind !== 'var').map(n => n.id));
            const edges = new Map(view.edges.filter(e => functions.has(e.from) && functions.has(e.to)).map(e => [edgeKeyOf(e), e]));
            labelCtx = await canvasLabelsForEdges(MODEL, functions, edges, viewOverlay);
          }
          if (labelCtx?.suggestedLabels.length) {
            const sample = labelCtx.suggestedLabels.slice(0, 6);
            issues.push({
              id: 'missing_labels',
              category: 'labels',
              severity: 'medium',
              title: tr('health.labels', { n: labelCtx.suggestedLabels.length }),
              detail: sample.map(s => `${toChainStep(s.from).name}→${toChainStep(s.to).name}(${s.text})`).join(tr('stepSep')),
              nodeIds: [...new Set(sample.flatMap(s => [s.from, s.to]))],
              fixPrompt: tr('health.fixLabels'),
            });
          }
          if (check === 'all' || check === 'indirect') {
            const unexpanded = [];
            for (const ic of MODEL.indirectCalls || []) {
              if (!visNodes.has(ic.caller)) continue;
              const missing = (ic.candidates || []).filter(c => c?.id && !visNodes.has(c.id) && !viewOverlay.deleted.nodes[c.id]);
              if (missing.length || ic.resolution === 'unresolved') unexpanded.push({ ic, missing });
            }
            if (unexpanded.length) {
              issues.push({
                id: 'indirect_unexpanded',
                category: 'indirect',
                severity: 'high',
                title: tr('health.indirect', { n: unexpanded.length }),
                detail: unexpanded.slice(0, 4).map(({ ic }) => `${toChainStep(ic.caller).name} (${ic.expr || ic.table?.name || 'fnptr'})`).join(tr('stepSep')),
                nodeIds: [...new Set(unexpanded.map(u => u.ic.caller))].slice(0, 20),
                fixPrompt: tr('health.fixIndirect'),
              });
            }
          }
          if ((check === 'all' || check === 'orphans') && visNodes.size >= 2) {
            const orphans = [...visNodes].filter(id => !connected.has(id));
            if (orphans.length) {
              issues.push({
                id: 'isolated_nodes',
                category: 'orphans',
                severity: 'low',
                title: tr('health.orphans', { n: orphans.length }),
                detail: orphans.slice(0, 6).map(id => toChainStep(id).name).join(tr('itemSep')),
                nodeIds: orphans.slice(0, 15),
                fixPrompt: tr('health.fixOrphans', { names: orphans.slice(0, 3).map(id => toChainStep(id).name).join(tr('itemSep')) }),
              });
            }
          }
          if ((check === 'all' || check === 'layout') && canvasSnapshot?.nodes?.size) {
            const rects = [...canvasSnapshot.nodes.entries()].filter(([id]) => visNodes.has(id)).map(([id, r]) => ({ id, ...r }));
            const overlaps = [];
            for (let i = 0; i < rects.length; i++) {
              for (let j = i + 1; j < rects.length; j++) {
                const a = rects[i], b = rects[j];
                if (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y) {
                  overlaps.push([a.id, b.id]);
                }
              }
            }
            if (overlaps.length) {
              issues.push({
                id: 'layout_overlaps',
                category: 'layout',
                severity: 'medium',
                title: tr('health.overlap', { n: overlaps.length }),
                detail: overlaps.slice(0, 4).map(([a, b]) => tr('health.pair', { a: toChainStep(a).name, b: toChainStep(b).name })).join(tr('stepSep')),
                nodeIds: [...new Set(overlaps.flat())].slice(0, 12),
                fixPrompt: tr('health.fixOverlap'),
              });
            }
          }
          const penalty = issues.reduce((sum, it) => sum + (it.severity === 'high' ? 25 : it.severity === 'medium' ? 15 : 8), 0);
          const score = Math.max(20, 100 - penalty);
          return {
            ok: true,
            healthReport: {
              score,
              summary: issues.length ? tr('health.score', { score, n: issues.length }) : tr('health.passed'),
              issues,
            },
          };
        }
        if (name === 'manage_bookmarks') {
          const action = String(args.action || '').trim();
          if (editIntent === 'choose' && action !== 'list') return { ok: false, error: tr('canvas.choose') };
          if (keepCanvas && (action === 'save' || action === 'delete' || (action === 'update' &&
              (!saveCurrent || targetChanged() || Number(args.id) !== editPage.activeBookmark?.id)))) {
            return { ok: false, error: tr('canvas.continue') };
          }
          if (action === 'list') {
            return { ok: true, action, bookmarks: store.listBookmarks(PROJECT.id) };
          }
          if (COMPARISON) return { ok: false, error: tr('bookmark.compare'), _step: { errorCode: 'comparison' } };
          if (action === 'checkpoint') {
            const label = String(args.checkpointName || args.name || tr('bookmark.defaultCheckpoint')).trim().slice(0, 80);
            const page = latestPage() || { roots: [], expansions: [], up: 0, down: 0, group: true, groupMode: 'file', vars: [], hiddenVars: [], empty: true };
            const eventId = store.appendEvent(PROJECT.id, {
              op: 'view.checkpoint',
              actor: 'ai',
              target: label,
              after: { view: viewSnapshot(page) },
              ctx: { milestone: true, action: 'checkpoint', checkpointName: label },
            });
            broadcastChange('view.checkpoint', 'ai', { eventId, target: label });
            return { ok: true, action, checkpointName: label, eventId };
          }
          if (action === 'save') {
            const bmName = String(args.name || '').trim().slice(0, 60);
            if (!bmName) return { ok: false, error: tr('bookmark.needName') };
            const page = latestPage() || { roots: [], expansions: [], up: 0, down: 0, group: true, groupMode: 'file', vars: [], hiddenVars: [], empty: true };
            const r = saveBookmarkWithEvent({ ...viewSnapshot(page), name: bmName }, 'ai', { isForeground: true });
            recordBookmarkWrite(r);
            broadcastChange('bookmark.save', 'ai', { bookmark: r.bookmark, projectId: PROJECT.id, clientId: chatClientId });
            return { ok: true, action, bookmark: r.bookmark };
          }
          if (action === 'update') {
            const id = Number(args.id);
            if (!Number.isFinite(id) || id <= 0) return { ok: false, error: tr('bookmark.updateId') };
            const page = latestPage() || { roots: [], expansions: [], up: 0, down: 0, group: true, groupMode: 'file', vars: [], hiddenVars: [], empty: true };
            const resUp = updateBookmarkWithEvent(id, viewSnapshot(page), 'ai');
            if (!resUp) return { ok: false, error: tr('bookmark.missing'), _step: { errorCode: 'notFound' } };
            recordBookmarkWrite(resUp);
            broadcastChange('bookmark.save', 'ai', { bookmark: resUp.bookmark, projectId: PROJECT.id, clientId: chatClientId });
            return { ok: true, action, bookmark: resUp.bookmark };
          }
          if (action === 'delete') {
            const id = Number(args.id);
            if (!Number.isFinite(id) || id <= 0) return { ok: false, error: tr('bookmark.deleteId') };
            const removed = store.transaction(() => {
              const before = store.getBookmark(PROJECT.id, id);
              if (!before || !store.deleteBookmark(PROJECT.id, id)) return null;
              store.appendEvent(PROJECT.id, {
                op: 'bookmark.delete', actor: 'ai', target: before.name, before: bookmarkEventPayload(before),
                ctx: { bookmarkId: id, bookmarkName: before.name, action: 'delete', milestone: true },
              });
              return before;
            });
            if (removed) {
              recordBookmarkWrite({ prev: removed });
              broadcastChange('bookmark.delete', 'ai', { bookmarkId: id, bookmarkName: removed.name, projectId: PROJECT.id, clientId: chatClientId });
            }
            return { _step: { errorCode: 'notFound', facts: { query: removed?.name } }, ok: Boolean(removed), action, removed: removed ? 1 : 0 };
          }
          return { ok: false, error: tr('bookmark.action', { action }) };
        }
        if (name === 'run_subagent') {
          if (!cfg.subagentEnabled) {
            return { ok: false, error: tr('sub.off') };
          }
          const rawTasks = Array.isArray(args.tasks) ? args.tasks.slice(0, 3) : [];
          const notRun = (Array.isArray(args.tasks) ? args.tasks.slice(3) : []).map((task, i) => String(task?.title || task?.goal || tr('subTitle', { n: i + 4 })).slice(0, 80));
          if (!rawTasks.length) return { ok: false, error: tr('sub.tasks') };
          const maxConcurrency = Math.max(1, Math.min(3, Number(cfg.subagentMaxConcurrency) || 2));
          const subMaxSteps = Math.max(2, Math.min(12, Number(cfg.subagentMaxSteps) || 6));
          const readOnlyExecute = async (toolName, toolArgs) => {
            if (!SUBAGENT_READONLY_TOOLS.has(toolName)) {
              return { ok: false, blocked: true, error: tr('sub.denied', { toolName }), _step: { errorCode: 'readOnly' } };
            }
            return await runLocalizedTool(toolName, toolArgs);
          };
          const subSystemPrompt = [
            tr('subRole'),
            tr('subRules'),
            tr('subFinish'),
            tr('project', { name: PROJECT.name, fn: MODEL.functions?.length || 0, vars: MODEL.variables?.length || 0 }),
          ].join('\n');
          const taskDefs = rawTasks.map((t, idx) => ({
            id: `sub_${Date.now().toString(36)}_${idx + 1}`,
            title: String(t?.title || tr('subTitle', { n: idx + 1 })).trim().slice(0, 80) || tr('subTitle', { n: idx + 1 }),
            goal: String(t?.goal || '').trim().slice(0, 1200),
            seedSymbols: (Array.isArray(t?.seedSymbols) ? t.seedSymbols : []).slice(0, 8).map(s => String(s || '').trim()).filter(Boolean),
          })).filter(t => t.goal);
          if (!taskDefs.length) return { ok: false, error: tr('sub.noGoal') };
          const results = new Array(taskDefs.length);
          let cursor = 0;
          const runWorker = async () => {
            while (cursor < taskDefs.length) {
              const myIdx = cursor++;
              const task = taskDefs[myIdx];
              assertActive();
              const track = { id: task.id, title: task.title, goal: task.goal, ids: task.seedSymbols.map(identifySymbol).filter(Boolean),
                ...(call?.callId && { callId: call.callId }) };
              let steps = 0;
              sendEvent({ type: 'subagent_start', index: myIdx, seedSymbols: task.seedSymbols, ...track });
              const subPrompt = [
                tr('subTopic', { title: task.title }),
                tr('subGoal', { goal: task.goal }),
                ...(task.seedSymbols.length ? [tr('subSeeds', { symbols: task.seedSymbols.join(', ') })] : []),
              ].join('\n');
              try {
                const subRes = await runAiAgent({
                  config: {
                    ...cfg,
                    reasoningEffort: cfg.reasoningEffort === 'high' ? 'medium' : cfg.reasoningEffort,
                  },
                  prompt: subPrompt,
                  context: {
                    language: p.language,
                    projectName: PROJECT.name,
                    fnCount: MODEL.functions?.length || 0,
                    varCount: MODEL.variables?.length || 0,
                    canvasRoots: (latestPage()?.roots || []).slice(0, 8),
                  },
                  executeTool: readOnlyExecute,
                  identify: identifySymbol,
                  onEvent: (ev) => {
                    if (ev.type !== 'tool_start' && ev.type !== 'tool_end') return;
                    if (ev.type === 'tool_end') steps++;
                    const { evidence, digest, arguments: _args, type, callId, ...step } = ev;
                    sendEvent({ ...step, type: type === 'tool_start' ? 'subagent_tool' : 'subagent_progress', id: task.id, title: task.title,
                      tool: ev.name, stepId: callId, steps });
                  },
                  allowedTools: SUBAGENT_READONLY_TOOLS,
                  systemPromptOverride: subSystemPrompt,
                  isSubagent: true,
                  maxSteps: subMaxSteps,
                  signal: abort.signal,
                });
                const item = {
                  ...track,
                  ok: true,
                  summary: subRes.answer || '',
                  chains: subRes.chains || [],
                  steps: subRes.toolLog?.length || 0,
                };
                results[myIdx] = item;
                const { chains: _chains, ...saved } = item;
                collectedSubagents.push({ ...saved, index: myIdx });
                sendEvent({ type: 'subagent_end', ...item });
              } catch (err) {
                if (abort.signal.aborted) throw err;
                const item = {
                  ...track,
                  ok: false,
                  summary: tr('sub.failed', { error: String(err?.message || err).slice(0, 200) }),
                  errorCode: err?.errorCode || 'other',
                  ...(err?.status && { status: err.status }),
                  error: String(err?.message || err).slice(0, 240),
                  chains: [],
                  steps,
                };
                results[myIdx] = item;
                const { chains: _chains, ...saved } = item;
                collectedSubagents.push({ ...saved, index: myIdx });
                sendEvent({ type: 'subagent_end', ...item });
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(maxConcurrency, taskDefs.length) }, () => runWorker()));
          const mergedChains = results.flatMap(r => Array.isArray(r?.chains) ? r.chains : []).slice(0, 8);
          const failedCodes = [...new Set(results.filter(item => !item.ok).map(item => item.errorCode))];
          return {
            ...(failedCodes.length === 1 && { _step: { errorCode: failedCodes[0] } }),
            ok: true,
            count: results.length,
            results: results.map(({ id, title, ok, summary, steps }) => ({ id, title, ok, summary, steps })),
            ...(notRun.length && { notRun }),
            ...(mergedChains.length ? { chains: mergedChains } : {}),
          };
        }
        return { ok: false, error: tr('unknownTool', { name }) };
      };
      /** 隐藏的对象在查询结果里照常出现，统一在这里注明哪些已从画布隐藏。 */
      const markHidden = (output) => {
        const hidden = overlay.deleted.nodes, found = new Set();
        if (!isPlainObject(output) || output.hiddenOnCanvas || !Object.keys(hidden).length) return output;
        const { _step, ...told } = output; // _step 只给界面，模型看不到，不必注明
        const visit = value => {
          if (typeof value === 'string') { if (Object.hasOwn(hidden, value) && hidden[value]) found.add(value); }
          else if (value && typeof value === 'object') Object.values(value).forEach(visit);
        };
        visit(told);
        return found.size ? { ...output, hiddenOnCanvas: [...found] } : output;
      };
      /** 画布和源码接口的报错以中文写成，这里统一换成本轮语言。 */
      const runLocalizedTool = async (name, args, call) => {
        const edits = !isReadOnlyAiTool(name, args);
        if (edits) callEffects = [];
        const facts = (step, message) => ({ ...step, ...(edits && mergeEffects(callEffects)),
          ...(message && !step?.errorCode && { errorCode: toolErrorCode(message) }) });
        try {
          const result = await executeAiTool(name, args, call);
          // 改图的工具没做成时列出的候选也要注明，用户才知道其中一份是自己移出过的
          const output = edits && result.ok !== false ? result : markHidden(result);
          const { error, note } = output;
          return { ...output, _step: facts(output._step, output.ok === false && error),
            ...(typeof error === 'string' && { error: localizeToolError(error, p.language) }),
            ...(typeof note === 'string' && { note: localizeToolError(note, p.language) }) };
        } catch (error) {
          const message = String(error?.message || error);
          throw Object.assign(new Error(localizeToolError(message, p.language), { cause: error }), {
            _step: facts({ errorCode: error?.errorCode, parts: error?.parts, aborted: abort.signal.aborted }, message) });
        }
      };

      let analysisTimer;
      try {
        if (p.uiContext && !COMPARISON && !MODEL._df) sendEvent({ type: 'status', text: tr('preparing') });
        let gitInfo, rangeQuestion;
        if (MODEL.parserId !== 'dot') {
          const intent = readIntent(prompt);
          if (!COMPARISON && (!intent.explaining || intent.hasEditIntent)) gitDraw = gitDrawIntent(prompt, p.history, tr);
          if (p.gitSelection && !COMPARISON) {
            const { baseRef, targetRef, excludeCommits = [], selectedFiles } = p.gitSelection;
            if (!baseRef || !targetRef || !Array.isArray(excludeCommits)) throw new Error('Git 选择范围无效');
            if (selectedFiles !== undefined) selectedGitFiles(selectedFiles);
            gitDraw = { picked: true, part: gitDraw?.part, refs: { baseRef, targetRef, excludeCommits, selectedFiles } };
          }
          if (gitDraw && (!gitDraw.refs || gitDraw.count)) {
            const info = await inspectGitRepo(root, { firstParent: true });
            gitInfo = { isRepo: info.isRepo, dirtyFiles: info.workingTree?.files.map(f => f.file) || [] };
            // 自然语言“最近 N 次”若恰好覆盖整个仓库，HEAD~N 并不存在。
            if (gitDraw.count && info.historyComplete && gitDraw.count === info.recentCommits.length) {
              gitDraw.refs.baseRef = ':empty';
            }
            if (!gitDraw.refs) rangeQuestion = gitRangeQuestion(info, tr);
          } else {
            gitInfo = await quickGitDirtySummary(COMPARISON?.projectPath || root).catch(() => null);
          }
          if (!gitInfo?.isRepo) gitDraw = null;
          assertActive();
        }
        const tasks = MODEL.parserId === 'dot' ? [] : projectTasks(MODEL).slice(0, 10).map(t => t.name);
        const sanitizeUiContext = async (raw) => {
          if (!raw || typeof raw !== 'object') return null;
          const lens = variantLens(MODEL);
          const twinOf = (id) => {
            const twin = lens.distinguish(MODEL._index?.byId?.get(String(id || '')));
            return twin ? { variant: twin.tag, sameName: twin.count } : {};
          };
          const sanitizeNode = (n) => (!n || typeof n !== 'object' ? null : {
            kind: 'node',
            ...twinOf(n.id),
            id: String(n.id || '').slice(0, 200),
            name: String(n.name || '').slice(0, 120),
            nodeKind: n.nodeKind === 'var' || n.kind === 'var' ? 'var' : 'fn',
            file: String(n.file || '').slice(0, 200),
            line: Number(n.line) || 0,
            change: String(n.change || 'existing').slice(0, 32),
          });
          const sanitizeEdge = (e) => (!e || typeof e !== 'object' ? null : {
            kind: 'edge',
            edgeKey: String(e.edgeKey || '').slice(0, 320),
            from: String(e.from || '').slice(0, 200),
            to: String(e.to || '').slice(0, 200),
            fromName: String(e.fromName || '').slice(0, 120),
            toName: String(e.toName || '').slice(0, 120),
            line: Number(e.line) || 0,
            edgeKind: String(e.edgeKind || 'direct').slice(0, 32),
            change: String(e.change || 'existing').slice(0, 32),
            labels: (Array.isArray(e.labels) ? e.labels : []).slice(0, 8).map((l) => ({
              preset: String(l?.preset || '').slice(0, 24),
              text: String(l?.text || '').slice(0, 80),
              ...(l?.note ? { note: String(l.note).slice(0, 120) } : {}),
            })),
          });
          const sanitizeFile = (f) => (!f || typeof f !== 'object' ? null : {
            kind: 'file',
            path: String(f.path || '').slice(0, 240),
            containerKind: f.containerKind === 'dir' ? 'dir' : 'file',
            label: String(f.label || '').slice(0, 120),
          });
          const sanitizePair = (pr) => (!pr || typeof pr !== 'object' ? null : {
            kind: 'pair',
            fromId: String(pr.fromId || '').slice(0, 200),
            fromName: String(pr.fromName || '').slice(0, 120),
            toId: String(pr.toId || '').slice(0, 200),
            toName: String(pr.toName || '').slice(0, 120),
            visiblePaths: (Array.isArray(pr.visiblePaths) ? pr.visiblePaths : []).slice(0, 8).map(vp => ({
              direction: String(vp?.direction || '').slice(0, 16),
              edgeKeys: (Array.isArray(vp?.edgeKeys) ? vp.edgeKeys : []).slice(0, 20).map(k => String(k).slice(0, 320)),
              names: (Array.isArray(vp?.names) ? vp.names : []).slice(0, 20).map(s => String(s).slice(0, 120)),
            })),
            rwPaths: (Array.isArray(pr.rwPaths) ? pr.rwPaths : []).slice(0, 10).map(rp => typeof rp === 'string' ? rp.slice(0, 600) : ({
              direction: String(rp?.direction || '').slice(0, 16),
              varId: String(rp?.varId || '').slice(0, 200),
              varName: String(rp?.varName || '').slice(0, 120),
              writer: String(rp?.writer || '').slice(0, 200),
              reader: String(rp?.reader || '').slice(0, 200),
              line: Number(rp?.line) || 0,
            })),
            sharedVars: (Array.isArray(pr.sharedVars) ? pr.sharedVars : []).slice(0, 16).map(v => ({
              id: String(v?.id || v || '').slice(0, 200),
              name: String(v?.name || v || '').slice(0, 120),
            })),
          });
          const flows = new Map();
          const sanitizeDataflow = async (df) => {
            if (!df || typeof df !== 'object' || (df.projectId != null && df.projectId !== chatProjectId) ||
                (df.sessionRevision != null && df.sessionRevision !== expectedSession) ||
                (Object.hasOwn(df, 'comparisonId') && df.comparisonId !== (COMPARISON?.id ?? null))) return null;
            const id = df.targetId || df.fnId || df.id;
            if (typeof id !== 'string' || !id || id.length > 200 || !MODEL._index) return null;
            const dir = ['in', 'out', 'both'].includes(df.dir) ? df.dir : 'out';
            const key = JSON.stringify([id, dir]);
            if (!flows.has(key)) {
              if (!COMPARISON) await ensureAnalysis(MODEL);
              assertActive();
              if (!MODEL._index.byId.has(id)) return null;
              const result = await (COMPARISON ? comparisonDataflow(COMPARISON, id, dir) : dataflowFor(MODEL, id, dir));
              assertActive();
              flows.set(key, result);
            }
            const result = flows.get(key);
            return result.fn ? dataflowAttachment(result, dir, df.focused) : null;
          };
          const out = {};
          const types = [
            ['node', 'selectedNode', sanitizeNode],
            ['edge', 'selectedEdge', sanitizeEdge],
            ['file', 'selectedFile', sanitizeFile],
            ['pair', 'selectedPair', sanitizePair],
            ['dataflow', 'selectedDataflow', sanitizeDataflow],
          ];
          const flat = types.find(([kind]) => raw.kind === kind);
          for (const [, key, sanitize] of flat ? [flat] : types) {
            if (flat) {
              const item = await sanitize(raw);
              if (item) Object.assign(out, item, { [key]: item });
            } else if (raw[key]) {
              const item = await sanitize(raw[key]);
              if (item) out[key] = item;
            }
          }
          if (typeof raw.relationIntent === 'string' && ['auto', 'compare', 'path', 'dataflow', 'common_callers'].includes(raw.relationIntent)) {
            out.relationIntent = raw.relationIntent;
          }
          if (Array.isArray(raw.items)) {
            const items = new Map();
            for (const entry of raw.items.slice(0, 16)) {
              let item, id;
              if (entry?.kind === 'node') {
                item = sanitizeNode(entry);
                id = item?.id || (item?.name && JSON.stringify([item.name, item.file, item.line]));
              } else if (entry?.kind === 'edge') {
                item = sanitizeEdge(entry);
                id = item?.edgeKey || (item?.from && item?.to && `${item.from}->${item.to}:${item.line}`);
              } else if (entry?.kind === 'pair') {
                item = sanitizePair(entry);
                id = item?.fromId && item?.toId && [item.fromId, item.toId].sort().join('<->');
              } else if (entry?.kind === 'dataflow') {
                item = await sanitizeDataflow(entry);
                id = item && JSON.stringify([item.targetId, item.dir, item.focused?.path]);
              } else if (entry?.kind === 'file') {
                item = sanitizeFile(entry);
                id = item?.path;
              }
              if (!id) continue;
              const key = JSON.stringify([item.kind, id]);
              if (!items.has(key)) items.set(key, item);
            }
            if (items.size) out.items = [...items.values()];
          }
          return Object.keys(out).length ? out : null;
        };
        const enrichTurnContext = async (model, ui) => {
          if (!ui || !model?._index) return '';
          const nodeIds = [];
          const pushNode = (id) => {
            if (id && model._index.byId.has(id) && !nodeIds.includes(id)) nodeIds.push(id);
          };
          const pairs = [];
          if (ui.selectedPair?.fromId && ui.selectedPair?.toId) pairs.push([ui.selectedPair.fromId, ui.selectedPair.toId]);
          if (ui.selectedNode?.id) pushNode(ui.selectedNode.id);
          if (ui.selectedDataflow?.targetId) pushNode(ui.selectedDataflow.targetId);
          for (const item of ui.items || []) {
            if (item?.kind === 'node' && item.id) pushNode(item.id);
            else if (item?.kind === 'pair' && item.fromId && item.toId) pairs.push([item.fromId, item.toId]);
            else if (item?.kind === 'dataflow' && item.targetId) pushNode(item.targetId);
          }
          if (!pairs.length && nodeIds.length >= 2) pairs.push([nodeIds[0], nodeIds[1]]);
          const needsAnalysis = Boolean(pairs.length || ui.selectedDataflow || (ui.items || []).some(i => i?.kind === 'dataflow') || ui.relationIntent === 'dataflow');
          if (needsAnalysis && !COMPARISON && model.source !== 'dot') {
            await ensureAnalysis(model);
            assertActive();
          }
          const lines = [];
          const shortName = (id) => model._index.byId.get(id)?.name || String(id).replace(/^var::/, '').split('::').pop();
          const sides = callEvidenceSides(model, COMPARISON);
          for (const [a, b] of pairs.slice(0, 2)) {
            if (!model._index.byId.has(a) || !model._index.byId.has(b) || a === b) continue;
            for (const [version, side] of sides) {
              const label = version === 'current' ? '' : ' [' + version + ']';
              const byId = side._index.byId;
              if (!byId.has(a) || !byId.has(b)) {
                lines.push(tr('graph.missingEndpoint', { version: label }));
                continue;
              }
              const found = shortestCallPath(side, a, b, version, COMPARISON) || shortestCallPath(side, b, a, version, COMPARISON);
              if (found) {
                const path = found.path.map(id => byId.get(id)?.name || id).join(' → ') + (found.possible ? tr('graph.possiblePath') : '');
                lines.push(tr('graph.path', { version: label, path }));
              } else {
                lines.push(tr('graph.noPath', { version: label, a: shortName(a), b: shortName(b) }));
              }
              const tasksA = taskCallEvidence(side, a, 20), tasksB = taskCallEvidence(side, b, 20);
              const common = [];
              for (const [id, task] of tasksA) {
                const other = tasksB.get(id);
                if (other) common.push(task.name + (task.possible || other.possible ? tr('graph.possible') : ''));
              }
              if (common.length) lines.push(tr('graph.common', { version: label, tasks: common.slice(0, 4).join(tr('itemSep')) }));
            }
            try {
              const df = await (COMPARISON ? comparisonPairDataflow(COMPARISON, a, b) : pairDataflow(model, a, b));
              assertActive();
              const variables = variablesOnPaths(df, df.paths);
              if (variables.length) lines.push(tr('graph.globals', { vars: variables.slice(0, 8).map(v => v.name + ' (' + v.id + ')').join(tr('itemSep')) }));
              const nodes = new Map(df.nodes.map(n => [n.id, n]));
              for (const p of df.paths.slice(0, 5)) {
                for (const [version, edges] of Object.entries(p.evidenceByVersion || { '': p.edges })) {
                  const parts = [nodes.get(p.nodes[0])?.name || p.nodes[0]];
                  for (const e of edges) {
                    const write = e.kind === 'df-write';
                    const file = nodes.get(write ? e.from : e.to)?.file;
                    const loc = e.line ? ' ' + (file ? file + ':' : 'L') + e.line : '';
                    parts.push('--' + (write ? 'W' : 'R') + loc + '-->', nodes.get(e.to)?.name || e.to);
                  }
                  lines.push(tr('graph.flow', { version: version ? ' [' + version + ']' : '', label: parts.join(' ') }));
                }
              }
            } catch { /* ignore enrichment dataflow errors */ }
          }
          if (!pairs.length && nodeIds.length === 1) {
            for (const [version, side] of sides) {
              const tasks = [...taskCallEvidence(side, nodeIds[0], 10).values()];
              const label = version === 'current' ? '' : ' [' + version + ']';
              if (tasks.length) lines.push(tr('graph.tasks', { version: label, tasks: tasks.slice(0, 6).map(t => t.name + (t.possible ? tr('graph.possible') : '')).join(tr('itemSep')) }));
            }
          }
          return lines.slice(0, 28).join('\n');
        };
        const uiContext = await sanitizeUiContext(p.uiContext);
        if (uiContext) {
          const enrichment = await enrichTurnContext(MODEL, uiContext);
          if (enrichment) uiContext.enrichment = enrichment;
        }
        uiSelectedIds = new Set([
          ...(uiContext?.selectedNode?.id ? [uiContext.selectedNode.id] : []),
          ...(uiContext?.selectedEdge?.from ? [uiContext.selectedEdge.from] : []),
          ...(uiContext?.selectedEdge?.to ? [uiContext.selectedEdge.to] : []),
          ...(uiContext?.selectedPair?.fromId ? [uiContext.selectedPair.fromId] : []),
          ...(uiContext?.selectedPair?.toId ? [uiContext.selectedPair.toId] : []),
          ...(uiContext?.selectedDataflow?.targetId ? [uiContext.selectedDataflow.targetId] : []),
          ...((uiContext?.items || []).flatMap((item) => item?.kind === 'node' && item.id
            ? [item.id]
            : item?.kind === 'edge' ? [item.from, item.to].filter(Boolean)
            : item?.kind === 'pair' ? [item.fromId, item.toId].filter(Boolean)
            : item?.kind === 'dataflow' && item.targetId ? [item.targetId]
            : [])),
        ]);
        const context = {
          language: p.language,
          readOnly: p.readOnly === true,
          accessMode,
          projectName: PROJECT.name,
          fnCount: MODEL.functions?.length || 0,
          varCount: MODEL.variables?.length || 0,
          canvasRoots: (latestPage()?.roots || []).slice(0, 12),
          isGitRepo: Boolean(gitInfo?.isRepo),
          gitDirtyFiles: gitInfo?.isRepo ? gitInfo.dirtyFiles : [],
          rangeQuestion, gitDraw,
          ...(editIntent === 'choose' && { bookmarkQuestion: { question: tr('canvas.choose'), allowCustom: true,
            options: editPage?.activeBookmark ? [{ label: editPage.activeBookmark.name }] : [] } }),
          tasks,
          ...(uiContext ? { uiContext } : {}),
        };
        // 只读查询可复用结果的前提：模型、比较、画布范围和标注都没有变化。
        // 多数问题随后都会读函数或变量。请求发出后再启动首次变量分析，趁模型思考时完成，不推迟首个字。
        if (!COMPARISON && MODEL.source !== 'dot' && !MODEL._df) {
          analysisTimer = setTimeout(() => { if (sessionCurrent() && !COMPARISON) void ensureAnalysis(MODEL).catch(() => {}); }, 150);
        }
        const readState = () => [MODEL, COMPARISON, sourceRevision, canvasEditRevision, store.latestCanvasEventId(PROJECT.id), JSON.stringify(latestPage())];
        await runAiAgent({
          config: cfg,
          prompt,
          images,
          attachments,
          history: p.history || [],
          context,
          executeTool: runLocalizedTool,
          identify: identifySymbol,
          readState,
          onEvent: sendEvent,
          signal: abort.signal,
          beforeDone: ({ onEvent, interrupted }) => {
            const extra = {};
            if (turnChangeset && (turnChangeset.canvas || turnChangeset.bookmarks.size)) {
              turnChangeset.interrupted = interrupted || !sessionCurrent();
              turnChangeset.ops = [...turnWriteOps];
              saveAiChangeset(turnChangeset);
              savedChangeset = { id: turnId, ops: turnChangeset.ops };
              if (sessionCurrent()) {
                onEvent({ type: 'changeset', changesetId: turnId, ops: savedChangeset.ops });
                extra.changeset = savedChangeset;
              }
            }
            if (!sameSession()) assertActive();
            // 并行的子调查先完成的先登记，保存时恢复成提出时的顺序。
            if (collectedSubagents.length) extra.subagents = Map.groupBy(collectedSubagents, item => item.callId).values()
              .flatMap(group => group.sort((a, b) => a.index - b.index)).map(({ index, ...item }) => item).toArray();
            return extra;
          },
        });
      } catch (err) {
        sendEvent({ type: 'error', error: localizeToolError(String(err?.message || err), p.language),
          errorCode: err?.errorCode || 'other', ...(err?.status && { status: err.status }),
          ...(savedChangeset && sessionCurrent() ? { changeset: savedChangeset } : {}) });
      } finally {
        clearTimeout(analysisTimer);
        activeAiTurns.delete(turnId);
        finished.resolve();
        if (turn) turn.settled = true;
        req.off('close', cancel);
        res.off('close', cancel);
        if (!res.writableEnded) res.end();
      }
      return;
    }

    if (u.pathname === '/api/flowchart' && req.method === 'GET') {
      const { origin, host } = req.headers;
      if ((origin && (!LOCAL_ORIGIN.test(origin) || new URL(origin).host !== host.toLowerCase())) ||
          ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
        return json(res, { ok: false, error: 'forbidden origin' }, 403);
      }
      const base = MODEL, comparison = COMPARISON, project = PROJECT;
      const q = u.searchParams;
      const changed = () => !currentSession(req) || COMPARISON !== comparison || PROJECT.id !== project.id ||
        (q.has('projectId') && q.get('projectId') !== String(project.id)) ||
        (q.has('comparisonId') && q.get('comparisonId') !== (comparison?.id ?? ''));
      const conflict = () => json(res, { ok: false, error: '工程或比较版本已切换，请重新选择函数' }, 409);
      if (changed()) return conflict();
      const id = q.get('id');
      const version = q.get('version') ?? 'after';
      const expand = q.get('expandMacros') ?? '0';
      if (!id?.trim() || !['before', 'after'].includes(version) || !['0', '1'].includes(expand)) {
        return bad(res, '请传入有效的函数 ID、version 和 expandMacros');
      }
      const gitBefore = !comparison ? gitBeforeSnapshotByProject.get(project.id) : null;
      const beforeModel = comparison?.beforeModel || gitBefore?.beforeModel || null;
      const beforeRoot = comparison?.beforePath || gitBefore?.beforePath || undefined;
      const afterModel = comparison?.afterModel || base;
      const afterRoot = comparison?.afterPath || undefined;
      const model = version === 'before' ? beforeModel : afterModel;
      const otherModel = version === 'before' ? afterModel : beforeModel;
      const fn = model?._index?.byId?.get(id);
      if (!fn) return json(res, { ok: false, error: '此版本找不到该函数' }, 404);
      if (!isFlowchartFunction(fn)) return bad(res, '该节点没有可生成流程图的函数定义');
      const otherFn = otherModel?._index?.byId?.get(id) || null;
      const fnChange = comparison
        ? (comparisonStatus(comparison.model?._index?.byId?.get(id) || fn, comparison.statusOverrides.nodes, id)?.change || 'existing')
        : (overlay.nodes?.[id]?.change || 'existing');
      let otherSourceText = null;
      if (!comparison && version === 'after' && fnChange === 'modified' && !isFlowchartFunction(otherFn) && model.root) {
        otherSourceText = await readGitHeadFileText(model.root, fn.file);
        if (changed()) return conflict();
      }
      try {
        const result = await getOrBuildFlowchart(project.id, model, fn, {
          version, expandMacros: expand === '1',
          hasBefore: isFlowchartFunction(beforeModel?._index?.byId?.get(id)),
          hasAfter: isFlowchartFunction(afterModel?._index?.byId?.get(id)),
          sourceRoot: version === 'before' ? beforeRoot : afterRoot,
          fnChange,
          otherModel: isFlowchartFunction(otherFn) ? otherModel : null,
          otherFn: isFlowchartFunction(otherFn) ? otherFn : null,
          otherSourceText,
          otherSourceRoot: version === 'before' ? afterRoot : beforeRoot,
          signal: responseSignal(res),
        });
        return changed() ? conflict() : json(res, result);
      } catch (err) {
        return changed() ? conflict() : bad(res, err.message);
      }
    }

    if (['/api/source', '/api/mcp-changes'].includes(u.pathname) && req.method === 'GET') {
      if ((req.headers.origin && !LOCAL_ORIGIN.test(req.headers.origin)) || req.headers['sec-fetch-site'] === 'cross-site') {
        return json(res, { ok: false, error: 'forbidden origin' }, 403);
      }
      if (mcpAccess() === 'off') return json(res, { ok: false, error: 'MCP 已禁用' }, 403);
      if (!currentSession(req) || (req.headers['x-callgraph-project'] !== undefined &&
          Number(req.headers['x-callgraph-project']) !== PROJECT.id)) {
        return json(res, { ok: false, error: '工程已切换，请重新调用' }, 409);
      }
      if (u.pathname === '/api/source' && u.searchParams.has('comparisonId') &&
          u.searchParams.get('comparisonId') !== String(COMPARISON?.id ?? '')) return sessionConflict(res);
      try {
        const source = u.pathname === '/api/source' ? await readMcpSource(u.searchParams) : await readMcpChanges(u.searchParams, req);
        if (!currentSession(req)) return sessionConflict(res);
        if (mcpAccess() === 'off') return json(res, { ok: false, error: 'MCP 已禁用' }, 403);
        return json(res, source);
      } catch (err) {
        if (!currentSession(req)) return sessionConflict(res);
        if (mcpAccess() === 'off') return json(res, { ok: false, error: 'MCP 已禁用' }, 403);
        return bad(res, err.message);
      }
    }

    if (['/api/mcp-compose', '/api/mcp-task-labels'].includes(u.pathname) && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      let payload;
      try { payload = await readJson(req, res); } catch { return; }
      if (mcpAccess() !== 'readwrite') return json(res, { ok: false, error: '需要 MCP 读写权限' }, 403);
      try {
        const needsVars = u.pathname === '/api/mcp-compose'
          ? (Array.isArray(payload.vars) && payload.vars.length) || (typeof payload.selected === 'string' && payload.selected.startsWith('var::'))
          : Array.isArray(payload.items) && payload.items.some(item => typeof item?.edgeKey === 'string' && item.edgeKey.includes('->var::'));
        if (needsVars && !COMPARISON && payload.snapshotId === undefined && MODEL.source !== 'dot') {
          await ensureAnalysis(MODEL);
          if (!currentSession(req)) return sessionConflict(res);
        }
        let scope;
        if (u.pathname === '/api/mcp-task-labels' && Array.isArray(payload.items) && payload.items.some(item => item && fixedCallLabel(item))) {
          scope = await canvasLabelScope(latestPage());
          if (!currentSession(req)) return sessionConflict(res);
        }
        if (mcpAccess() !== 'readwrite') return json(res, { ok: false, error: '需要 MCP 读写权限' }, 403);
        return json(res, u.pathname === '/api/mcp-compose' ? composeMcpView(payload) : applyMcpTaskLabels(payload, scope));
      } catch (err) {
        if (err.invalidIds) return json(res, { ok: false, error: err.message, invalidIds: err.invalidIds }, 400);
        return bad(res, err.message);
      }
    }

    // SSE 推送通道：页面（web/lib/live.js）连上后接收写操作广播。
    // 只 GET；跨站页面虽然读不到无 CORS 头的流，还是显式拒掉，不白占连接。
    if (u.pathname === '/api/stream') {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET' });
        return res.end(JSON.stringify({ ok: false, error: '只支持 GET' }));
      }
      const origin = req.headers.origin;
      if (origin && !LOCAL_ORIGIN.test(origin)) {
        return json(res, { ok: false, error: 'forbidden origin' }, 403);
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      res.write('retry: 2000\n\n'); // 断开后浏览器自动重连的间隔
      res._clientId = String(u.searchParams.get('clientId') || req.headers['x-callgraph-client'] || '').slice(0, 128);
      sseClients.add(res);
      res.on('close', () => sseClients.delete(res));
      return;
    }

    // 页面当前视图状态：前端上报（POST）/ AI 经 cg_page 读取（GET）。
    // 当前页供 MCP 读取；最近的正常视图按工程保存，不广播、不进时间轴。
    if (u.pathname === '/api/page') {
      if (req.method === 'POST') {
        if (!guardWrite(req, res)) return;
        return readJson(req, res)
          .then((p) => {
            if (p.projectId != null && p.projectId !== PROJECT.id) return json(res, { ok: false, error: '工程已切换' }, 409);
            if (p.comparisonId !== undefined && p.comparisonId !== (COMPARISON?.id ?? null)) return sessionConflict(res);
            const key = 'ui.last-view.' + PROJECT.id;
            const previous = COMPARISON ? COMPARISON.composedPage : store.getSetting(key);
            const revision = previous?.revision ?? 0;
            const reviewing = Number(p.at) > 0;
            if (!reviewing && (!COMPARISON || COMPARISON.composedPage) && p.revision !== undefined && p.revision !== revision) {
              return json(res, { ok: false, code: 'stale', revision, error: '已有新版画布，旧视图未保存' }, 409);
            }
            const str = (v) => (typeof v === 'string' ? v : null);
            const activeBookmark = isPlainObject(p.activeBookmark) && Number(p.activeBookmark.id) > 0
              ? {
                  id: Number(p.activeBookmark.id),
                  name: String(p.activeBookmark.name || ''),
                  revision: Number(p.activeBookmark.revision) || 1,
                  ...(typeof p.activeBookmark.baseFingerprint === 'string'
                    ? { baseFingerprint: p.activeBookmark.baseFingerprint } : {}),
                }
              : null;
            pageState = {
              ...viewSnapshot(p),
              ...geometryFields(p.manualGeometry),
              projectId: PROJECT.id,
              ...(COMPARISON ? { comparisonId: COMPARISON.id } : {}),
              activeBookmark,
              selected: str(p.selected),
              selectedEdge: str(p.selectedEdge),
              reviewing,
              at: Math.max(0, Number(p.at) || 0),
              ts: Date.now(),
              revision,
              canvas: textOrNull(p.canvas, 64),
              from: textOrNull(p.from, 64),
              copyOf: textOrNull(p.copyOf, 64),
              owner: textOrNull(p.owner, 64),
              unsaved: p.unsaved === true,
            };
            if ((pageState.roots.length || pageState.expansions.length || p.empty === true) && !pageState.reviewing) {
              const cam = p.cam && [p.cam.x, p.cam.y, p.cam.k].every(Number.isFinite) && p.cam.k > 0 ? p.cam : null;
              const ctxBox = p.ctxBox && ['file', 'dir'].includes(p.ctxBox.kind) && typeof p.ctxBox.id === 'string' ? p.ctxBox : null;
              const saved = { ...pageState, cam, ctxBox };
              if (!COMPARISON) {
                const changed = store.transaction(() => {
                  store.setSetting(key, saved);
                  // 编号的主人刚报上最新的样子，早先被顶掉时留下的就过时了。先删它，再看被顶掉的副本要不要留
                  const stale = !!saved.canvas && store.deleteDraft(PROJECT.id, saved.canvas);
                  return !!parkDisplaced(previous, saved) || stale;
                });
                if (changed) broadcastChange('bookmark.draft', 'user', { projectId: PROJECT.id });
                if (!sameCanvasPage(previous, saved) && !finishAiPlacement(previous, saved, p.placedRevision)) canvasEditRevision++;
              } else if (COMPARISON.composedPage) COMPARISON.composedPage = saved;
            }
            json(res, { ok: true });
          })
          .catch((err) => { if (!res.headersSent) bad(res, err.message); });
      }
      const saved = u.searchParams.has('saved');
      const page = saved ? COMPARISON ? COMPARISON.composedPage || null : store.getSetting('ui.last-view.' + PROJECT.id) : pageState;
      return json(res, {
        page,
        // 和画布一起取回绑定的书签，页面据此核对绑定，不会读到两个时刻的数据
        ...(saved ? { bookmark: boundBookmark(page) } : {}),
        project: PROJECT ? { id: PROJECT.id, name: PROJECT.name, path: root } : null,
        comparisonId: COMPARISON?.id ?? null,
        hint: pageState
          ? undefined
          : '还没有页面连上来过：打开应用页面后，这里会返回用户当前正在看的视图',
      });
    }

    if (u.pathname === '/api/view-event' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      if (p.projectId != null && p.projectId !== PROJECT.id) return json(res, { ok: false, error: '工程已切换' }, 409);
      // 在回看的是发请求的窗口才忽略；没带 at 的旧调用沿用最近上报的状态，别的窗口在回看不影响这里
      if (COMPARISON || p.reviewing === true || (p.at === undefined ? pageState?.reviewing : Number(p.at) > 0)) {
        return json(res, { ok: true, ignored: true });
      }
      if (p.revision !== undefined && p.revision !== (store.getSetting('ui.last-view.' + PROJECT.id)?.revision ?? 0)) {
        return json(res, { ok: false, error: '已有新版画布，旧视图未保存' }, 409);
      }
      if (!['view.snapshot', 'view.clear', 'view.checkpoint'].includes(p.op) || !isPlainObject(p.view)) {
        return bad(res, '画布事件需要 view.snapshot / view.clear / view.checkpoint，以及视图参数');
      }
      let view;
      try { view = viewSnapshot(p.view); } catch (err) { return bad(res, err.message); }
      if (p.label !== undefined && typeof p.label !== 'string') return bad(res, 'label 必须是文字');
      const label = p.label?.trim() ?? '';
      const latest = store.latestEventId(PROJECT.id);
      const prevView = store.viewAt(PROJECT.id, latest);
      if (p.op !== 'view.checkpoint' && isDeepStrictEqual(view, prevView)) {
        return json(res, { ok: true, deduplicated: true });
      }
      const rawCtx = isPlainObject(p.ctx) ? p.ctx : {};
      const checkpointName = typeof rawCtx.checkpointName === 'string' ? rawCtx.checkpointName.trim().slice(0, 80) : '';
      const diff = prevView ? diffViewScopes(prevView, view) : null;
      const ctx = {
        ...(label && { label }),
        ...(Number(rawCtx.bookmarkId) > 0 && { bookmarkId: Number(rawCtx.bookmarkId) }),
        ...(typeof rawCtx.bookmarkName === 'string' && rawCtx.bookmarkName.trim() && { bookmarkName: rawCtx.bookmarkName.trim().slice(0, 80) }),
        ...(checkpointName && { checkpointName }),
        ...(typeof rawCtx.diffSummary === 'string' && rawCtx.diffSummary.trim()
          ? { diffSummary: rawCtx.diffSummary.trim().slice(0, 120) }
          : (diff?.changed ? { diffSummary: diff.summary } : {})),
        ...(p.op === 'view.checkpoint' || rawCtx.milestone ? { milestone: 1 } : {}),
      };
      const eventId = store.appendEvent(PROJECT.id, {
        op: p.op,
        actor: 'user',
        target: checkpointName || label || ctx.bookmarkName || view.roots[0] || '',
        after: { view },
        ctx: Object.keys(ctx).length ? ctx : null,
      });
      broadcastChange(p.op, 'user', { eventId, ...(ctx.bookmarkId ? { bookmarkId: ctx.bookmarkId } : {}) });
      return json(res, { ok: true, eventId });
    }

    // 自动挑入口函数（/api/view 与 /api/export/svg 共用）：优先入度为 0 的函数
    function pickEntryId() {
      if (!MODEL.functions.length) return null;
      const pool = MODEL.focusFile ? MODEL.functions.filter((f) => f.file === MODEL.focusFile) : MODEL.functions;
      const deg = (id) => countCalls(MODEL._index.outAdj.get(id) || []);
      const entries = pool
        .filter((f) => !(MODEL._index.inAdj.get(f.id) || []).length)
        .sort((a, b) => deg(b.id) - deg(a.id));
      return (entries[0] || [...pool].sort((a, b) => deg(b.id) - deg(a.id))[0] || MODEL.functions[0]).id;
    }

    // 服务端 SVG 导出：与界面「导出 SVG」同款样式，但由后端按当前视图数据直接生成，
    // MCP 与脚本都可调用（前端导出仍走浏览器侧，那条路能带上交互时的最新分组）
    if (u.pathname === '/api/export/svg' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res)
        .then(async (p) => {
          const rootId = typeof p.root === 'string' && p.root ? p.root : pickEntryId();
          if (!rootId) return bad(res, '工程里没有函数，无从导出');
          const up = Math.max(0, Number(p.up ?? 0) || 0);
          const down = Math.max(0, Number(p.down ?? 3) || 3);
          const groupMode = resolveGroupMode(p.groupMode, p.group);
          // 导出与屏幕统一使用 ELK 排版。
          const view = await buildView([rootId], up, down, usesGroups(groupMode), null, { groupMode, signal: responseSignal(res) }, overlay);
          if (!currentSession(req)) return sessionConflict(res);
          if (!view.nodes || !view.nodes.length) return bad(res, '视图为空：入口函数不存在或全被删除');
          const svg = exportSvg(view, { title: PROJECT.name + ' / ' + rootId });
          let name = typeof p.out === 'string' ? p.out.trim() : '';
          if (!name) name = `view-${randomUUID()}.svg`;
          if (/[\\/]|\.\./.test(name)) return bad(res, 'out 只能是 out/ 下的文件名');
          if (!/\.svg$/i.test(name)) name += '.svg';
          fs.mkdirSync(OUT, { recursive: true });
          const file = path.join(OUT, name);
          fs.writeFileSync(file, svg, 'utf8');
          json(res, { ok: true, path: file, bytes: Buffer.byteLength(svg), nodes: view.nodes.length, edges: view.edges.length });
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    if (u.pathname === '/api/build-configs' && req.method === 'GET') {
      const scanRoot = scanRootFor(root);
      const isDot = fs.statSync(root, { throwIfNoEntry: false })?.isFile() && /\.(dot|gv)$/i.test(root);
      if (isDot) {
        return json(res, { ok: true, unsupported: true, activeParser: MODEL.parserId, profiles: [] });
      }
      const scan = await analysisJob('scan', () => scanRoot);
      const discovered = discoverBuildProfiles(scanRoot);
      const activeProfileId = configuredBuildProfile(scanRoot);
      const clangBin = configuredClangBin();
      const clangStatus = detectClang(clangBin || undefined, { refresh: true });
      const strictSaved = configuredStrictCompile(scanRoot);
      const strictCompileCommands = strictSaved === undefined || strictSaved === null
        ? Boolean(activeProfileId) : Boolean(strictSaved);
      const customCompileCommandsPath = store.getSetting(compileCommandsKey(scanRoot)) || '';
      const detectedCompileCommands = findCompileCommands(scanRoot, customCompileCommandsPath || undefined);
      const profiles = discovered.profiles.map((p) => {
        const activeFiles = selectProfileSourceFiles(p, scan.files);
        return {
          id: p.id,
          label: p.label,
          source: p.source,
          configFile: p.configFile,
          dir: p.dir,
          arch: p.arch,
          compiler: p.compiler,
          includeCount: (p.includeDirs || []).length,
          defineCount: (p.defines || []).length,
          exclusionCount: (p.exclusions || []).length,
          activeFileCount: activeFiles.length,
          sampleDefines: (p.defines || []).slice(0, 8),
          sampleIncludes: (p.includeDirs || []).slice(0, 4).map((d) => {
            const rel = path.relative(scanRoot, d).replace(/\\/g, '/');
            return rel && !rel.startsWith('..') ? rel : d;
          }),
        };
      });
      return json(res, {
        ok: true,
        activeParser: MODEL.parserId,
        configuredParser: configuredParser(),
        clangBin,
        clangStatus,
        activeProfileId,
        strictCompileCommands,
        dispatchPolicy: configuredDispatchPolicy(scanRoot),
        compileCommandsPath: customCompileCommandsPath,
        detectedCompileCommands,
        totalSourceFiles: scan.files.filter((f) => !f.isHeader).length,
        multiCoreHint: discovered.multiCoreHint,
        cprojectCount: discovered.cprojectCount,
        profiles,
      });
    }

    if (u.pathname === '/api/build-configs' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      switching = true;
      try {
        const body = await readJson(req, res);
        const scanRoot = scanRootFor(root);
        const isDot = fs.statSync(root).isFile() && /\.(dot|gv)$/i.test(root);
        if (isDot) return bad(res, 'DOT 文件不支持构建配置');

        const {
          profileId,
          parserId,
          clangBin,
          strictCompileCommands,
          compileCommandsPath,
          dispatchPolicy,
          exportCompileCommands,
          exportPath,
        } = body || {};

        if (dispatchPolicy !== undefined && !['expand', 'strict'].includes(dispatchPolicy)) {
          return bad(res, 'dispatchPolicy 必须是 expand 或 strict');
        }

        if (clangBin !== undefined && (typeof clangBin !== 'string' || clangBin.includes('\0'))) {
          return bad(res, 'clangBin 必须是有效的可执行文件路径');
        }
        if (profileId !== undefined && profileId !== null && (typeof profileId !== 'string' || profileId.includes('\0'))) {
          return bad(res, 'profileId 无效');
        }
        if (compileCommandsPath !== undefined && compileCommandsPath !== null &&
            (typeof compileCommandsPath !== 'string' || compileCommandsPath.includes('\0'))) {
          return bad(res, 'compileCommandsPath 无效');
        }

        const discovered = discoverBuildProfiles(scanRoot);

        if (exportCompileCommands) {
          const targetId = profileId !== undefined ? (profileId || null) : configuredBuildProfile(scanRoot);
          let profile = targetId ? discovered.profiles.find((p) => p.id === targetId) : null;
          if (targetId && !profile) return bad(res, `未找到构建配置：${targetId}`);
          if (!profile) {
            profile = {
              id: 'default:all',
              label: '全部源码',
              dir: '.',
              arch: 'generic',
              compiler: 'C',
              includeDirs: [],
              defines: [],
              forcedIncludes: [],
              exclusions: [],
              sourceRoots: [],
              explicitSources: [],
            };
          }
          const relExport = String(exportPath || 'compile_commands.json').trim();
          const absExport = path.resolve(scanRoot, relExport);
          const relCheck = path.relative(scanRoot, absExport).replace(/\\/g, '/');
          if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck) || !/\.json$/i.test(relCheck)) {
            return bad(res, '导出路径必须位于工程目录内且以 .json 结尾');
          }
          const scan = await analysisJob('scan', () => scanRoot);
          const mat = materializeCompileCommands(scanRoot, profile, { files: scan.files, exportPath: relCheck });
          return json(res, {
            ok: true,
            exportedPath: mat.compileCommandsPath,
            shimPath: mat.shimPath,
            unitCount: mat.unitCount,
            includeCount: mat.includeCount,
            defineCount: mat.defineCount,
          });
        }

        const nextParserId = parserId ?? MODEL.parserId ?? configuredParser();
        if (typeof nextParserId !== 'string' || !getParser(nextParserId) || nextParserId === 'dot') {
          return bad(res, '未知源码解析器');
        }
        const nextClangBin = clangBin !== undefined ? clangBin.trim() : configuredClangBin();
        const nextProfileId = profileId !== undefined
          ? (typeof profileId === 'string' && profileId.trim() ? profileId.trim() : null)
          : configuredBuildProfile(scanRoot);
        if (nextProfileId && !discovered.profiles.some((p) => p.id === nextProfileId)) {
          return bad(res, `未找到构建配置：${nextProfileId}`);
        }
        const nextStrict = strictCompileCommands !== undefined
          ? Boolean(strictCompileCommands)
          : (nextProfileId ? true : Boolean(configuredStrictCompile(scanRoot)));
        const nextDbPath = compileCommandsPath !== undefined
          ? (compileCommandsPath && compileCommandsPath.trim() ? path.resolve(scanRoot, compileCommandsPath.trim()) : null)
          : (store.getSetting(compileCommandsKey(scanRoot)) || null);

        const clangStatus = detectClang(nextClangBin || undefined, { refresh: true });
        if (nextParserId === 'clang-ast' && !clangStatus.ok) {
          return json(res, { ok: false, error: clangStatus.reason || 'Clang 不可用', clangStatus }, 400);
        }

        const nextDispatchPolicy = dispatchPolicy !== undefined
          ? (dispatchPolicy === 'strict' ? 'strict' : 'expand')
          : configuredDispatchPolicy(scanRoot);
        const nextParserOptions = nextParserId === 'clang-ast'
          ? {
              compileCommandsPath: nextDbPath,
              strictCompileCommands: nextStrict,
              dispatchPolicy: nextDispatchPolicy,
              ...(nextClangBin ? { clangBin: nextClangBin } : {}),
              ...(nextProfileId ? { buildProfileId: nextProfileId } : {}),
            }
          : { dispatchPolicy: nextDispatchPolicy, ...(nextProfileId ? { buildProfileId: nextProfileId } : {}) };

        const { stats: st } = await openTarget(root, {
          selection: {
            parserId: nextParserId,
            parserOptions: nextParserOptions,
            saveBuildConfig: {
              clangBin: nextClangBin,
              buildProfileId: nextProfileId,
              strictCompileCommands: nextStrict,
              compileCommandsPath: nextDbPath,
              dispatchPolicy: nextDispatchPolicy,
            },
          },
        });
        comparisonPreview = null;
        comparisonBase = null;
        broadcastChange('project.switch', 'user', { project: ROOT_LABEL, projectId: PROJECT.id, clientId: req.headers['x-callgraph-client'] });
        return json(res, {
          ok: true,
          activeParser: MODEL.parserId,
          activeProfileId: nextProfileId,
          strictCompileCommands: nextStrict,
          dispatchPolicy: nextDispatchPolicy,
          clangBin: nextClangBin,
          clangStatus,
          parser: parserInfo(),
          stats: st,
          warnings: MODEL.warnings,
        });
      } catch (error) {
        if (!res.headersSent) return json(res, { ok: false, error: error.message }, 400);
      } finally { switching = false; }
      return;
    }

    if (u.pathname === '/api/parsers' && req.method === 'GET') {
      const scanRoot = fs.statSync(root, { throwIfNoEntry: false })?.isFile() ? path.dirname(root) : root;
      const parsers = listParsers().map((parser) => {
        const options = parserOptionsFor(parser.id);
        const status = parser.available(options);
        const database = parser.id === 'clang-ast' && findCompileCommands(scanRoot, options.compileCommandsPath);
        return { id: parser.id, name: parser.name, available: status.ok, reason: status.reason || null,
          hasCompileCommands: !!(database && fs.statSync(database, { throwIfNoEntry: false })?.isFile()) };
      });
      return json(res, { ok: true, active: MODEL.parserId, configured: configuredParser(), parsers, fallbackReason: parserFallback });
    }

    if (u.pathname === '/api/parsers' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      switching = true;
      try {
        const { parserId, compileCommandsPath } = await readJson(req, res);
        if (!getParser(parserId) || typeof parserId !== 'string') return bad(res, '未知解析器');
        const isDot = fs.statSync(root).isFile() && /\.(dot|gv)$/i.test(root);
        if (isDot !== (parserId === 'dot')) return bad(res, '所选解析器与当前工程文件类型不匹配');
        if (compileCommandsPath !== undefined && (parserId !== 'clang-ast' ||
            (compileCommandsPath !== null && (typeof compileCommandsPath !== 'string'
              || !compileCommandsPath.trim() || compileCommandsPath.includes('\0'))))) {
          return bad(res, 'compileCommandsPath 必须是 Clang 编译数据库的文件路径');
        }
        const parserOptions = parserOptionsFor(parserId);
        if (compileCommandsPath !== undefined) parserOptions.compileCommandsPath = compileCommandsPath &&
          path.resolve(scanRootFor(root), compileCommandsPath);
        const { stats: st } = await openTarget(root, { selection: { parserId, parserOptions } });
        comparisonPreview = null;
        comparisonBase = null;
        broadcastChange('project.switch', 'user', { project: ROOT_LABEL, projectId: PROJECT.id, clientId: req.headers['x-callgraph-client'] });
        return json(res, { ok: true, active: MODEL.parserId, configured: configuredParser(), parser: parserInfo(), stats: st,
          warnings: MODEL.warnings });
      } catch (error) {
        if (!res.headersSent) return json(res, { ok: false, error: error.message }, 400);
      } finally { switching = false; }
      return;
    }

    if (u.pathname === '/api/parsers/diff' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      try {
        const { other, parserId = MODEL.parserId } = await readJson(req, res);
        if (typeof parserId !== 'string' || typeof other !== 'string' || !getParser(parserId) || !getParser(other)
            || parserId === other || [parserId, other].includes('dot') || MODEL.parserId === 'dot') {
          return bad(res, '请选择两个不同的源码解析器');
        }
        const targetPath = root;
        const isFile = (await fs.promises.stat(targetPath)).isFile();
        const { model: a } = await loadTargetModel(targetPath, isFile, parserId, parserOptionsFor(parserId, scanRootFor(targetPath)));
        const { model: b } = await loadTargetModel(targetPath, isFile, other, parserOptionsFor(other, scanRootFor(targetPath)));
        await Promise.all([ensureAnalysis(a), ensureAnalysis(b)]);
        if (!currentSession(req)) return sessionConflict(res);
        return json(res, { ok: true, a: parserId, b: other, ...diffParserModels(a, b),
          warnings: { a: a.warnings, b: b.warnings }, failedFiles: { a: a._df.failedFiles, b: b._df.failedFiles } });
      } catch (error) {
        if (!res.headersSent) return json(res, { ok: false, error: error.message }, 400);
      }
      return;
    }

    if (u.pathname === '/api/stats') {
      const S = await currentStats();
      const tasks = () => COMPARISON ? [
        ...projectTasks(COMPARISON.beforeModel).map(task => ({ ...task, version: 'before' })),
        ...projectTasks(COMPARISON.afterModel).map(task => ({ ...task, version: 'after' })),
      ] : projectTasks(MODEL);
      // 变量还没分析时的 0 是「没查」，不是「没有」，要让界面分得清
      const counted = !COMPARISON && !MODEL._df && MODEL.source !== 'dot' ? { ...S, variablesPending: true } : S;
      if (u.searchParams.get('summary') === '1') {
        const { cycleGroups, selfLoops, ...stats } = counted;
        return json(res, u.searchParams.get('tasks') === '1'
          ? { stats, parser: parserInfo(), projectId: PROJECT.id, tasks: tasks() } : { stats, parser: parserInfo() });
      }
      return json(res, {
        stats: counted,
        parser: parserInfo(),
        projectId: PROJECT.id, tasks: tasks(),
        scheduleWarnings: COMPARISON ? [COMPARISON.beforeModel, COMPARISON.afterModel].flatMap(m => scheduleConfig(m).warnings)
          : scheduleConfig(MODEL).warnings,
        root,
        macros: MODEL.macros
          .filter((m) => m.raw && m.raw.trim())
          .map((m) => ({
            name: m.name,
            params: m.params,
            raw: m.raw,
            file: m.file,
            line: m.line,
            cond: m.cond,
          })),
        fnptrTables: MODEL.fnptrTables,
        files: MODEL.files,
        cycles: S.cycleGroups,
        deleted: {
          nodes: Object.keys(overlay.deleted.nodes).length,
          edges: Object.keys(overlay.deleted.edges).length,
        },
      });
    }

    // 车型：列出识别到的维度与取值，设置当前车型（value 为 null 表示全部）。
    if (u.pathname === '/api/variants') {
      if (req.method !== 'POST') {
        const model = MODEL, build = await buildSelection(model);
        if (!currentSession(req) || MODEL !== model) return sessionConflict(res);
        return json(res, { ...variantInfo(), ...(build && { build }) });
      }
      if (!guardWrite(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      if (p.projectId != null && p.projectId !== PROJECT.id) return json(res, { ok: false, error: '工程已切换，请重试' }, 409);
      const { dimensions, rests } = variantsOf(MODEL);
      if (!dimensions.length) return bad(res, '当前工程没有识别到互斥的车型目录');
      const wanted = isPlainObject(p.active) ? p.active : { [p.dimension ?? dimensions[0].id]: p.value ?? null };
      // 维度改过名的旧选择换成现在的叫法，留着会在清除以后又冒出来。
      const optionsOf = d => [...dimensions[d].values, rests[d]], saved = activeVariants();
      const next = Object.fromEntries(dimensions.flatMap(({ id }, d) => { const value = activeValue({ id }, optionsOf(d), saved); return value === null ? [] : [[id, value]]; }));
      for (const [id, value] of Object.entries(wanted)) {
        const at = dimensions.findIndex(d => d.id === id);
        if (at < 0) return bad(res, `没有这个维度：${id}，可选：${dimensions.map(d => d.id).join('、')}`);
        if (value !== null && !optionsOf(at).includes(value)) return bad(res, `没有这个取值：${value}，可选：${optionsOf(at).join('、')}`);
        if (value === null) delete next[id];
        else next[id] = value;
      }
      store.setSetting(activeVariantsKey(PROJECT.id), next);
      broadcastChange('variants.active', p.actor === 'ai' ? 'ai' : 'user', { active: next, clientId: req.headers['x-callgraph-client'] });
      return json(res, { ok: true, ...variantInfo() });
    }

    if (u.pathname === '/api/tree') {
      if (u.searchParams.get('compact') !== '1') return json(res, buildFileTree(MODEL));
      // 工程可以改名，只缓存根目录以下的部分。
      const { _index: index } = MODEL;
      if (!compactTrees.has(index)) compactTrees.set(index, JSON.stringify(compactTree(buildFileTree(MODEL))[1]));
      return sendJson(res, `[${JSON.stringify(ROOT_LABEL)},${compactTrees.get(index)}]`);
    }

    // 当前工程身份：前端用它显示工程名、判断是否需要提示「代码已变更」
    if (u.pathname === '/api/project') {
      const fp = fingerprintFiles(MODEL.files);
      return json(res, {
        id: PROJECT.id,
        name: PROJECT.name,
        path: root,
        focusFile: MODEL.focusFile || null,
        example: path.resolve(root) === path.resolve(EXAMPLE_DIR),
        fingerprint: fp,
        scannedFingerprint: PROJECT.prevFingerprint || PROJECT.fingerprint,
        changed: !!PROJECT.prevFingerprint && PROJECT.prevFingerprint !== fp,
        db: store.file,
        parser: parserInfo(),
        parserFallback,
        comparison: comparisonInfo(),
      });
    }

    // 最近打开的工程列表，供启动页选择
    if (u.pathname === '/api/projects') {
      return json(
        res,
        store.listProjects(50).map((p) => ({
          id: p.id,
          name: p.name,
          path: p.path,
          pinned: !!p.pinned,
          openedAt: p.opened_at,
          fingerprint: p.fingerprint,
          current: p.id === PROJECT.id,
        }))
      );
    }

    // 管理最近工程：重命名仅改显示名，移出列表不删除源码或存档。
    if (['/api/projects/rename', '/api/projects/remove'].includes(u.pathname) && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      try {
        const p = await readJson(req, res);
        if (!Number.isSafeInteger(p.id) || !store.getProject(p.id)) return bad(res, '工程不存在');
        if (u.pathname.endsWith('/rename')) {
          const project = store.renameProject(p.id, p.name);
          if (p.id === PROJECT.id) { PROJECT.name = project.name; ROOT_LABEL = project.name; }
          return json(res, { ok: true, project: { id: project.id, name: project.name } });
        }
        store.removeProject(p.id);
        return json(res, { ok: true });
      } catch (err) {
        if (!res.headersSent) return bad(res, String(err.message || err));
      }
      return;
    }

    if (u.pathname === '/api/git/status' && req.method === 'GET') {
      return json(res, await inspectGitRepo(COMPARISON?.projectPath || root, { firstParent: u.searchParams.get('firstParent') === '1' }));
    }
    if (u.pathname === '/api/git/selection-files' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      const { baseRef, targetRef, excludeCommits, language } = await readJson(req, res);
      try {
        const { git } = await compareGitProject(COMPARISON?.projectPath || root, { baseRef, targetRef, excludeCommits }, { filesOnly: true });
        if (!currentSession(req)) return bad(res, localizeToolError('工程或访问权限已改变', language));
        return json(res, { ok: true, files: git.changedFiles.map(f => f.file) });
      } catch (err) { return bad(res, localizeToolError(err.message, language)); }
    }
    if (u.pathname === '/api/compare' && req.method !== 'POST') return json(res, { comparison: comparisonInfo() });
    if (u.pathname === '/api/compare/status' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      const p = await readJson(req, res);
      if (!COMPARISON || p.comparisonId !== COMPARISON.id) return json(res, { ok: false, error: '比较已切换，请刷新后重试' }, 409);
      if (p.actor === 'ai') return bad(res, 'AI 请读取比较自动判定，人工状态调整仅供用户使用');
      if (p.change !== null && !CHANGE_STATES.includes(p.change)) return bad(res, '状态必须是未修改、修改、新增、删除，或恢复自动判断');
      const isNode = typeof p.nodeId === 'string';
      const isEdge = typeof p.edgeId === 'string';
      if (isNode === isEdge) return bad(res, '必须指定一个节点或连线');
      let target = isNode ? MODEL._index.byId.get(p.nodeId) : MODEL.edges.find((e) => (e.comparisonKey || edgeKeyOf(e)) === p.edgeId);
      if (!target && isEdge) {
        const header = (MODEL.headerEdges || []).find((e) => edgeKeyOf(e) === p.edgeId);
        if (header) target = { ...header, change: 'existing' };
      }
      if (!target && isEdge) {
        for (const slot of Object.values(overlay.layout || {})) {
          const manual = (slot.manual || []).find((e) => edgeKeyOf({ ...e, line: 0 }) === p.edgeId);
          if (manual) { target = { ...manual, line: 0, kind: 'manual', change: 'existing' }; break; }
        }
      }
      if (!target) return bad(res, '对象不在当前比较中');
      const id = isNode ? p.nodeId : p.edgeId;
      const overrides = COMPARISON.statusOverrides[isNode ? 'nodes' : 'edges'];
      if (p.change === null) overrides.delete(id); else overrides.set(id, p.change);
      COMPARISON.summary = statusSummary(COMPARISON);
      broadcastChange('comparison.status', p.actor === 'ai' ? 'ai' : 'user', { comparisonId: COMPARISON.id });
      return json(res, { ok: true, target: comparisonStatus(target, overrides, id), comparison: comparisonInfo() });
    }
    if (u.pathname === '/api/compare/cancel' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      const p = await readJson(req, res);
      if (comparisonPreview?.id === p.previewId) comparisonPreview = null;
      return json(res, { ok: true });
    }
    if (['/api/compare', '/api/compare/apply', '/api/compare/exit'].includes(u.pathname) && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      const activate = u.pathname !== '/api/compare';
      if (activate) switching = true;
      try {
        const p = await readJson(req, res);
        if (u.pathname.endsWith('/exit')) {
          if (COMPARISON && comparisonBase) {
            sessionRevision++;
            ({ MODEL, S, overlay, pageState } = comparisonBase);
            COMPARISON = null;
            comparisonBase = null;
          }
          comparisonPreview = null;
        } else if (u.pathname.endsWith('/apply')) {
          if (p.actor === 'ai' && (Object.keys(p.statusOverrides ?? {}).length || p.resetStatusIds?.length)) {
            return bad(res, 'AI 请使用比较自动判定，人工状态调整仅供用户使用');
          }
          const preview = comparisonPreview;
          if (!preview || p.previewId !== preview.id || preview.model !== MODEL || preview.projectId !== PROJECT.id) {
            return json(res, { ok: false, error: '比较预览已失效，请重新解析' }, 409);
          }
          const ids = (value, name) => {
            if (!Array.isArray(value) || value.length > 600 || value.some((id) => typeof id !== 'string')) throw new Error(`${name} 必须是最多 600 项的标识数组`);
            return [...new Set(value)];
          };
          const selected = ids(p.selectedIds, '选择项');
          if (!selected.length && !preview.refresh) throw new Error('请至少选择一个函数或变量');
          if (selected.some((id) => !preview.candidateIds.has(id))) throw new Error('选择项不在本次比较结果中');
          const comparison = preview.comparison;
          const statuses = { nodes: statusOverrides(p.statusOverrides, preview.candidateIds), edges: new Map() };
          if (preview.refresh) {
            const resetIds = new Set(ids(p.resetStatusIds || [], '恢复自动判定项'));
            for (const [id, status] of COMPARISON.statusOverrides.nodes) {
              if (comparison.model._index.byId.has(id) && !resetIds.has(id) && !statuses.nodes.has(id)) {
                statuses.nodes.set(id, status);
              }
            }
            const edgeIds = new Set([...comparison.model.edges, ...(comparison.model.headerEdges || [])]
              .map(edge => edge.comparisonKey || edgeKeyOf(edge)));
            for (const slot of Object.values(overlay.layout || {})) {
              for (const edge of slot.manual || []) {
                if (comparison.model._index.byId.has(edge.from) && comparison.model._index.byId.has(edge.to)) {
                  edgeIds.add(edgeKeyOf({ ...edge, line: 0 }));
                }
              }
            }
            for (const [id, status] of COMPARISON.statusOverrides.edges) {
              if (edgeIds.has(id)) statuses.edges.set(id, status);
            }
          }
          const retained = ids(p.retainIds || [], '保留项').filter((id) => MODEL._index.byId.has(id) && comparison.model._index.byId.has(id));
          const roots = [...new Set([...retained, ...selected])];
          if (roots.length > 600) throw new Error('保留与选择的节点合计超过 600 个，请减少选择');
          const nextStats = stats(comparison.model);
          const nextOverlay = structuredClone(overlay);
          const chosen = new Set(selected);
          for (const id of selected) delete nextOverlay.deleted.nodes[id];
          for (const edge of comparison.model.edges) if (chosen.has(edge.from) || chosen.has(edge.to)) delete nextOverlay.deleted.edges[edgeKeyOf(edge)];
          if (!comparisonBase) comparisonBase = { MODEL, S, overlay, pageState };
          sessionRevision++;
          COMPARISON = { ...comparison, roots, statusOverrides: statuses, id: randomUUID(), previousComparisonId: COMPARISON?.id,
            totalNodes: comparison.model._index.byId.size };
          COMPARISON.summary = statusSummary(COMPARISON);
          MODEL = comparison.model;
          ROOT_LABEL = PROJECT.name;
          S = nextStats; pageState = null;
          // 原图的标注、手工关系仍可见；主动选择的对象允许重新入图。
          overlay = nextOverlay;
          comparisonPreview = null;
          // 进入比较视图后，后台预生成并保存有变更函数的流程图（带修改前后对比色）
          const changedFlowTargets = [...(COMPARISON.afterModel?.functions || [])]
            .filter((n) => {
              const merged = COMPARISON.model?._index?.byId?.get(n.id);
              const st = merged ? comparisonStatus(merged, COMPARISON.statusOverrides.nodes, n.id).change : 'existing';
              return ['modified', 'added'].includes(st);
            })
            .map((n) => ({
              id: n.id,
              change: comparisonStatus(COMPARISON.model._index.byId.get(n.id), COMPARISON.statusOverrides.nodes, n.id).change,
            }));
          if (changedFlowTargets.length) {
            prewarmChangedFlowcharts(PROJECT.id, COMPARISON.afterModel, changedFlowTargets,
              COMPARISON.beforeModel, COMPARISON.beforePath, COMPARISON.afterPath);
          }
        } else {
          const requestId = ++comparisonRequest;
          const model = MODEL;
          const projectPath = COMPARISON?.projectPath || root;
          const git = COMPARISON?.git;
          const refresh = p.mode === 'git' && p.refresh === true && git?.targetRef === 'WORKTREE' &&
            p.baseRef === git.baseRef && p.targetRef === git.targetRef && (p.includeUntracked !== false) === git.includeUntracked;
          const parserOpts = { parserId: MODEL.parserId, parserOptions: parserOptionsFor(MODEL.parserId) };
          const comparison = p.mode === 'git'
            ? await compareGitProject(projectPath, { baseRef: p.baseRef, targetRef: p.targetRef, includeUntracked: p.includeUntracked },
              { ...parserOpts, allowEmptyRefresh: refresh, runComparison: compareProjects })
            : await compareProjects(projectPath, p.beforePath, p.afterPath, parserOpts);
          if (!currentSession(req) || MODEL !== model || requestId !== comparisonRequest) return sessionConflict(res);
          const candidates = (comparison.git?.noSourceChanges ? [] : [...comparison.model.functions, ...comparison.model.variables])
            .filter((n) => !n.external)
            .map((n) => ({ id: n.id, name: n.name, file: n.file, line: n.line, kind: n.kind, ...distinguish(comparison.model, n), ...comparisonItem(n) }));
          comparisonPreview = comparison.model ? { id: randomUUID(), projectId: PROJECT.id, model: MODEL, comparison,
            refresh, candidateIds: new Set(candidates.map((n) => n.id)) } : null;
          return json(res, { ok: true, preview: { id: comparisonPreview?.id ?? null, projectId: PROJECT.id, refresh,
            summary: comparison.summary, warnings: comparison.warnings, mappings: comparison.mappings, candidates,
            git: comparison.git || null, ...comparisonMetadata(comparison),
            statusOverrides: refresh ? Object.fromEntries(COMPARISON.statusOverrides.nodes) : undefined,
            validRetainIds: comparison.model ? [...comparison.model._index.byId.keys()] : [] } });
        }
        broadcastChange('project.switch', p.actor === 'ai' ? 'ai' : 'user', { project: ROOT_LABEL, projectId: PROJECT.id, clientId: req.headers['x-callgraph-client'] });
        return json(res, { ok: true, comparison: comparisonInfo(), roots: COMPARISON?.roots || [] });
      } catch (err) {
        if (!res.headersSent) return json(res, { ok: false, error: String(err.message || err) }, 400);
      } finally { if (activate) switching = false; }
      return;
    }

    // 切换工程：重新解析目标并整体替换会话状态，前端拿到新统计后重载数据即可
    if (u.pathname === '/api/switch' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      // openTarget 里有 await（重建数据流索引），期间第二个切换请求会插进来
      // 交错改写 MODEL / PROJECT / overlay——A 工程的标注就可能写进 B 的 project_id。
      // 这里用一把简单的锁：切换期间再来的请求直接 409，让前端等上一次完成。
      switching = true;
      try {
        const p = await readJson(req, res);
        let targetPath = typeof p.path === 'string' ? p.path : '';
        if (!targetPath && p.id !== undefined) {
          const pr = store.getProject(Number(p.id));
          if (!pr) return bad(res, '工程不存在');
          targetPath = pr.path;
        }
        if (!targetPath) return bad(res, 'id 或 path 必须给一个');
        const { project, stats: st } = await openTarget(targetPath);
        comparisonPreview = null;
        comparisonBase = null;
        // 打开着的页面整体重载：跨工程没有任何状态可保留。
        broadcastChange('project.switch', p.actor === 'ai' ? 'ai' : 'user', { project: project.name, projectId: PROJECT.id, clientId: req.headers['x-callgraph-client'] });
        json(res, {
          ok: true,
          project: { id: project.id, name: project.name, path: root },
          parser: parserInfo(), parserFallback,
          stats: st,
        });
      } catch (err) {
        if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 400);
      } finally {
        switching = false;
      }
      return;
    }

    // 孤儿标注：库里指向已不存在的函数 / 连线的条目
    if (u.pathname === '/api/orphans') {
      const o = await collectOrphans();
      if (!o) return json(res, { ok: false, error: '工程已切换，请刷新后重试' }, 409);
      return json(res, { ...o, total: countOrphans(o) });
    }

    if (u.pathname === '/api/orphans/purge' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res)
        .then(async (p) => {
          const o = await collectOrphans();
          if (!o || !currentSession(req)) return sessionConflict(res);
          const total = countOrphans(o);
          if (!total) return json(res, { ok: true, removed: 0 });
          // dry=1 只看会删什么，不动库——批量删除前先让用户能预览
          if (p.dry) return json(res, { ok: true, removed: 0, wouldRemove: total, detail: o });
          const removed = store.transaction(() => {
            const removed = store.purgeTargets(PROJECT.id, o);
            store.appendEvent(PROJECT.id, {
              op: 'orphan.purge',
              target: 'orphans',
              after: o,
              actor: p.actor === 'ai' ? 'ai' : 'user',
            });
            return removed;
          });
          reloadOverlay();
          broadcastChange('orphan.purge', p.actor === 'ai' ? 'ai' : 'user');
          json(res, { ok: true, removed: total, detail: removed });
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    // 书签：把「入口集合 + 深度 + 模式」存成名字，一键跳回
    if (u.pathname === '/api/bookmarks') {
      if (req.method === 'GET') return json(res, { list: store.listBookmarks(PROJECT.id), drafts: listDrafts() });
      if (req.method === 'POST') {
        if (!guardWrite(req, res)) return;
        readJson(req, res)
          .then((p) => {
            try {
              if (p.createOnly && store.findBookmark(PROJECT.id, p.name)) {
                return json(res, { ok: false, code: 'duplicate', error: '已存在同名书签，请换个名称或选择更新已有书签' }, 409);
              }
              const r = saveBookmarkWithEvent(p, 'user', { isForeground: p.foreground !== false, canvas: p.canvas });
              broadcastChange('bookmark.save', 'user', {
                bookmark: r.bookmark,
                projectId: PROJECT.id,
                clientId: req.headers['x-callgraph-client'],
              });
              json(res, { ok: true, bookmark: r.bookmark, overwritten: r.overwritten });
            } catch (err) {
              bad(res, String(err.message || err));
            }
          })
          .catch((err) => {
            if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
          });
        return;
      }
    }

    // 没保存的画布改动：离开画布时存，重新打开、存进书签或用户放弃时删。
    // 按草稿自己的工程存取，不看当前是哪个工程：切工程时还在路上的草稿不能丢，更不能落进新工程。
    if (['/api/drafts', '/api/drafts/delete'].includes(u.pathname) && req.method === 'POST') {
      if (!guardLocalJson(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      const projectId = Number(p.projectId ?? req.headers['x-callgraph-project'] ?? PROJECT.id);
      if (!store.getProject(projectId)) return bad(res, '没有这个工程');
      const removing = u.pathname.endsWith('/delete');
      const id = p.bookmarkId ?? 0;
      if (!Number.isInteger(id) || id < 0) return bad(res, 'bookmarkId 必须是非负整数');
      if (removing && !p.canvas) return bad(res, 'canvas 必须是画布编号');
      try {
        if (p.scope !== undefined || !removing) normalizeExpansions(p.scope.expansions);
      } catch { return bad(res, 'scope 必须是画布范围'); }
      const result = store.transaction(() => (removing ? { removed: dropDraft(projectId, p) } : { draft: parkDraft(projectId, p) }));
      if (!removing || result.removed) {
        broadcastChange('bookmark.draft', 'user', { projectId, clientId: req.headers['x-callgraph-client'] });
      }
      return json(res, { ok: true, ...result });
    }

    if (u.pathname === '/api/bookmarks/update' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res)
        .then((p) => {
          const id = Number(p.id);
          if (!Number.isFinite(id) || id <= 0) return bad(res, 'id 必须是正整数');
          try {
            const out = updateBookmarkWithEvent(id, p, 'user', p.expectedRevision, p.canvas);
            if (!out) return json(res, { ok: false, error: '找不到该书签' }, 404);
            if (out.conflict) {
              return json(res, { ok: false, conflict: true, bookmark: out.current, error: '该书签已被其他窗口修改' }, 409);
            }
            broadcastChange('bookmark.save', 'user', {
              bookmark: out.bookmark,
              projectId: PROJECT.id,
              clientId: req.headers['x-callgraph-client'],
            });
            json(res, { ok: true, bookmark: out.bookmark });
          } catch (err) {
            bad(res, String(err.message || err));
          }
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    if (u.pathname === '/api/bookmarks/rename' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res)
        .then((p) => {
          const id = Number(p.id);
          if (!Number.isFinite(id) || id <= 0) return bad(res, 'id 必须是正整数');
          try {
            const result = store.transaction(() => {
              const prev = store.listBookmarks(PROJECT.id).find((b) => b.id === id);
              const bookmark = store.renameBookmark(PROJECT.id, id, p.name, p.description);
              if (!bookmark) throw new Error('找不到该书签');
              store.appendEvent(PROJECT.id, {
                op: 'bookmark.save',
                target: bookmark.name,
                before: prev ? bookmarkEventPayload(prev) : null,
                after: bookmarkEventPayload(bookmark),
                ctx: { bookmarkId: bookmark.id, bookmarkName: bookmark.name, action: 'rename', milestone: true },
              });
              return bookmark;
            });
            broadcastChange('bookmark.rename', 'user', {
              bookmark: result,
              projectId: PROJECT.id,
              clientId: req.headers['x-callgraph-client'],
            });
            json(res, { ok: true, bookmark: result });
          } catch (err) {
            bad(res, String(err.message || err));
          }
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    if (u.pathname === '/api/bookmarks/delete' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res)
        .then((p) => {
          const id = Number(p.id);
          if (!Number.isFinite(id) || id <= 0) return bad(res, 'id 必须是正整数');
          let deletedBm = null, eventId;
          const ok = store.transaction(() => {
            const gone = store.listBookmarks(PROJECT.id).find((b) => b.id === id);
            deletedBm = gone || null;
            const ok = store.deleteBookmark(PROJECT.id, id);
            // 删掉的整份内容进 before，将来要按事件重建才不至于只剩个名字
            if (ok) {
              eventId = store.appendEvent(PROJECT.id, {
                op: 'bookmark.delete',
                target: gone?.name || `#${id}`,
                before: gone ? bookmarkEventPayload(gone) : null,
                ctx: { ...(gone?.id && { bookmarkId: gone.id, revision: gone.revision, createdAt: gone.createdAt }),
                  bookmarkName: gone?.name || `#${id}`, action: 'delete', milestone: true },
              });
            }
            return ok;
          });
          if (ok) {
            broadcastChange('bookmark.delete', 'user', {
              bookmarkId: id,
              bookmarkName: deletedBm?.name || null,
              projectId: PROJECT.id,
              clientId: req.headers['x-callgraph-client'],
            });
          }
          json(res, { ok, removed: ok ? 1 : 0, ...(ok && { eventId }) });
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    // 撤销删除：按时间轴里那条删除事件原样放回。编号不变，草稿和历史仍对得上；版本接着往后走，旧页面不会误盖。
    if (u.pathname === '/api/bookmarks/restore' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      let p;
      try { p = await readJson(req, res); } catch { return; }
      const event = store.getEvent(PROJECT.id, p.eventId);
      const id = event?.op === 'bookmark.delete' && event.before ? event.ctx?.bookmarkId : null;
      if (!id) return bad(res, '当前工程没有这条删除记录');
      const { name } = event.before;
      if (store.getBookmark(PROJECT.id, id) || store.findBookmark(PROJECT.id, name)) {
        return json(res, { ok: false, code: 'duplicate', error: '已存在同名书签，无法放回' }, 409);
      }
      const bookmark = store.transaction(() => {
        const restored = store.restoreDeletedBookmark(PROJECT.id,
          { ...viewSnapshot(event.before), id, name, createdAt: event.ctx.createdAt ?? event.ts }, event.ctx.revision ?? 1);
        store.appendEvent(PROJECT.id, { op: 'bookmark.save', target: name, after: bookmarkEventPayload(restored),
          ctx: { bookmarkId: id, bookmarkName: name, action: 'restore', milestone: true } });
        return restored;
      });
      broadcastChange('bookmark.save', 'user', { bookmark, projectId: PROJECT.id, clientId: req.headers['x-callgraph-client'] });
      return json(res, { ok: true, bookmark });
    }

    // 导出会话：标注 + 删除记录 + 手工布局 + 书签 + 操作历史，打成单个 .cgx
    if (u.pathname === '/api/session/export') {
      const withEvents = u.searchParams.get('events') !== '0';
      const S = await currentStats();
      const eventsTotal = store.countEvents(PROJECT.id);
      const savedPage = store.getSetting('ui.last-view.' + PROJECT.id);
      const payload = {
        format: 'tcu-callgraph-session',
        version: 1,
        exportedAt: new Date().toISOString(),
        project: {
          name: PROJECT.name,
          path: root,
          fingerprint: fingerprintFiles(MODEL.files),
          functions: S.functions,
          edges: S.edges,
        },
        overlay: store.loadOverlay(PROJECT.id),
        manualNodes: loadManualNodes(PROJECT.id),
        bookmarks: store.listBookmarks(PROJECT.id),
        ...(savedPage ? { lastView: viewSnapshot(savedPage), activeBookmark: savedPage.activeBookmark || null } : {}),
        events: withEvents ? store.dumpEvents(PROJECT.id, 5000) : [],
        eventsTotal,
        eventsTruncated: withEvents && eventsTotal > 5000,
      };
      // 中文工程名不能直接塞进 header：HTTP 头是 latin1，Node 会抛
      // ERR_INVALID_CHAR，导出直接 500。按 RFC 5987 给一份 ASCII 兜底名 +
      // 一份 UTF-8 名（现代浏览器优先用 filename*）。
      const safe = String(PROJECT.name || 'session').replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_') || 'session';
      const ascii = safe.replace(/[^\x20-\x7e]/g, '_') || 'session';
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${ascii}.cgx"; filename*=UTF-8''${encodeURIComponent(`${safe}.cgx`)}`,
        'Cache-Control': 'no-store',
      });
      return res.end(JSON.stringify(payload, null, 1));
    }

    // 导入会话：合并标注 / 删除记录 / 布局 / 书签。
    // 事件不导入——历史是每台机器自己的，混进来会打乱回放的先后顺序
    if (u.pathname === '/api/session/import' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res, 32 * 1024 * 1024)
        .then(async (p) => {
          if (!p || p.format !== 'tcu-callgraph-session') return bad(res, '不是 .cgx 会话文件');
          if (Number(p.version) > 1) return bad(res, `会话文件版本 ${p.version} 高于当前支持的 1`);
          if (p.overlay !== undefined && !isPlainObject(p.overlay)) return bad(res, 'overlay 必须是对象');
          if (p.bookmarks !== undefined && !Array.isArray(p.bookmarks)) return bad(res, 'bookmarks 必须是数组');

          if (MODEL.source !== 'dot' && Array.isArray(p.manualNodes) && p.manualNodes.some((item) => item?.kind === 'var')) {
            await ensureAnalysis(MODEL);
            if (!currentSession(req)) return sessionConflict(res);
          }

          // 会话可能导出自车型划分不同的旧版本，变量 id 先换成当前的。
          const importedText = JSON.stringify([p.overlay, p.bookmarks]) || '';
          if (MODEL.source !== 'dot' && usesVariants(importedText, MODEL) && hasStaleVariables(importedText, MODEL)) {
            await ensureAnalysis(MODEL);
            if (!currentSession(req)) return sessionConflict(res);
            const remap = variableRemapper(MODEL);
            if (p.overlay) p.overlay = remap.overlay(p.overlay);
            p.bookmarks = p.bookmarks?.map((bookmark) => {
              try { return isPlainObject(bookmark) ? remap.page(bookmark) : bookmark; } catch { return bookmark; }
            });
          }

          const ov = p.overlay || {};
          const nodes = isPlainObject(ov.nodes) ? ov.nodes : {};
          const edges = isPlainObject(ov.edges) ? ov.edges : {};
          const layoutSlots = isPlainObject(ov.layout) ? ov.layout : {};
          const delNodes = Object.keys(isPlainObject(ov.deleted?.nodes) ? ov.deleted.nodes : {});
          const delEdges = Object.keys(isPlainObject(ov.deleted?.edges) ? ov.deleted.edges : {});

          // 整段导入放一个事务：半路失败不留半份数据，也不会出现
          // 「标注进来了、事件没记」导致回放和现状对不上
          const result = store.transaction(() => {
            let annotations = 0;
            for (const [id, data] of Object.entries(nodes)) {
              // 值必须是对象：字符串/数字会变成 {...'abc'} 这种垃圾写进库
              if (!isPlainObject(data)) continue;
              // 会话文件是外部来源：框色不在固定四色内就丢弃，与标签规整同一思路
              if (data.color !== undefined && data.color !== null && !matchNodeColor(data.color)) {
                delete data.color;
              }
              store.setAnnotation(PROJECT.id, 'node', id, data);
              annotations++;
            }
            for (const [k, data] of Object.entries(edges)) {
              if (!isPlainObject(data)) continue;
              // 会话文件是外部来源：标签同样要过一遍规整，
              // 别把别人手改的颜色 / 超长文字写进库（多标签数组与旧版单条都收，落库统一成 labels）
              if (data.labels !== undefined) {
                data.labels = data.labels === null ? null : normalizeLabels(data.labels);
                data.label = null;
              } else if (data.label !== undefined) {
                const one = data.label === null ? null : normalizeLabel(data.label);
                data.label = null;
                data.labels = one ? [one] : null;
              }
              if (data.color !== undefined && data.color !== null && !matchNodeColor(data.color)) {
                delete data.color;
              }
              store.setAnnotation(PROJECT.id, 'edge', k, data);
              annotations++;
            }

            if (delNodes.length || delEdges.length) {
              store.setDeleted(PROJECT.id, { nodes: delNodes, edges: delEdges });
            }

            let layout = 0;
            for (const [key, slot] of Object.entries(layoutSlots)) {
              const idx = key.lastIndexOf('::');
              if (idx < 0 || !isPlainObject(slot)) continue;
              store.saveLayout(PROJECT.id, key.slice(0, idx), key.slice(idx + 2), {
                nodes: isPlainObject(slot.nodes) ? slot.nodes : {},
                edges: isPlainObject(slot.edges) ? slot.edges : {},
                manual: Array.isArray(slot.manual) ? slot.manual : [],
              });
              layout++;
            }

            let bookmarks = 0;
            for (const b of p.bookmarks || []) {
              try {
                if (!isPlainObject(b)) continue;
                store.saveBookmark(PROJECT.id, { ...b, fromImport: true });
                bookmarks++;
              } catch {
                /* 单条书签不合法不影响整体导入 */
              }
            }

            let importedManual = 0;
            if (Array.isArray(p.manualNodes)) {
              const mergedMap = new Map(loadManualNodes(PROJECT.id).map((item) => [item.id, item]));
              for (const rawItem of p.manualNodes) {
                if (!isPlainObject(rawItem)) continue;
                const kind = rawItem.kind === 'var' ? 'var' : rawItem.kind === 'fn' ? 'fn' : null;
                const file = sanitizeManualFile(rawItem.file);
                const name = sanitizeManualName(rawItem.name);
                if (!kind || !file || !name) continue;
                const id = kind === 'var' ? `var::${file}::${name}` : `${file}::${name}`;
                mergedMap.set(id, {
                  id,
                  kind,
                  file,
                  name,
                  typeText: kind === 'var' ? String(rawItem.typeText || '').trim().slice(0, 120) : '',
                });
                importedManual++;
              }
              saveManualNodes(PROJECT.id, [...mergedMap.values()]);
            }

            const pageKey = 'ui.last-view.' + PROJECT.id;
            const beforePage = store.getSetting(pageKey);
            const reconciled = reconcileManualVariables(MODEL, PROJECT.id, loadManualNodes(PROJECT.id), beforePage);
            if (reconciled.overlay && reconciled.page) store.setSetting(pageKey, reconciled.page);

            // 代码版本对不上时标注可能挂不到节点上，返回给前端提示
            const fp = fingerprintFiles(MODEL.files);
            const sameCode = !p.project?.fingerprint || p.project.fingerprint === fp;

            // 事件必须带**导入后的全量状态**：回放靠它把这一刻整体覆盖回来。
            // 只记几个计数的话，at=这一刻 重放出来是导入前的样子，restore 还会把导入的东西抹掉。
            store.appendEvent(PROJECT.id, {
              op: 'session.import',
              target: p.project?.name || 'session',
              ctx: { milestone: 1, action: 'import', ...canvasCtx(reconciled.page) },
              after: {
                ...store.loadOverlay(PROJECT.id),
                manualNodes: manualNodesMap(reconciled.list),
                ...(reconciled.overlay && reconciled.page && { view: viewSnapshot(reconciled.page) }),
                summary: { annotations, layout, bookmarks, manualNodes: importedManual, sameCode },
              },
            });

            return { annotations, layout, bookmarks, manualNodes: importedManual, delNodes, delEdges, sameCode, reconciled };
          });

          applyManualNodes(MODEL, PROJECT.id, result.reconciled.list);
          if (result.reconciled.overlay && result.reconciled.page) pageState = result.reconciled.page;
          S = stats(MODEL);
          reloadOverlay();
          broadcastChange('session.import', 'user');
          json(res, {
            ok: true,
            sameCode: result.sameCode,
            from: p.project?.name || '',
            imported: {
              annotations: result.annotations,
              layout: result.layout,
              bookmarks: result.bookmarks,
              deleted: result.delNodes.length + result.delEdges.length,
            },
          });
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    // 时间轴：分页 + 过滤。默认只回 brief，不回完整载荷
    if (u.pathname === '/api/events') {
      // 用 Number.isFinite 兜住 limit=abc 这种输入：Math.max(1, NaN) 还是 NaN，
      // 一路传进 SQL 的 LIMIT 会变成 datatype mismatch（500）
      const rawLimit = Number(u.searchParams.get('limit') ?? 50);
      const limit = Math.min(200, Math.max(1, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 50));
      const beforeId = Number(u.searchParams.get('before') || 0) || 0;
      const ops = (u.searchParams.get('ops') || '').split(',').filter(Boolean);
      const query = (u.searchParams.get('q') || '').trim();
      const level = (u.searchParams.get('level') || '').trim();
      const bookmarkId = u.searchParams.get('bookmarkId');
      const withPayload = u.searchParams.get('detail') === '1';
      // 多取一条用来判断还有没有下一页，避免 count 和分页对不上
      const rows = store.listEventsPage(PROJECT.id, {
        limit: limit + 1, beforeId, ops, q: query, level, bookmarkId, withPayload: true,
      });
      const hasMore = rows.length > limit;
      return json(res, {
        latest: store.latestEventId(PROJECT.id),
        total: store.countEvents(PROJECT.id, { ops, q: query, level, bookmarkId }),
        hasMore,
        events: rows.slice(0, limit).map((event) => timelineEvent(event, withPayload)),
      });
    }

    // 恢复到此：把历史某一刻的状态整体写回，并追加一条 restore_point 事件
    if (u.pathname === '/api/restore' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res)
        .then(async (p) => {
          const at = Number(p.eventId);
          if (!Number.isSafeInteger(at) || at <= 0) return bad(res, 'eventId 必须是正整数');
          if (!store.hasEvent(PROJECT.id, at)) return bad(res, '当前工程没有此历史事件');
          let { overlay: restored, view: restoredView } = await historyAt(at);
          if (!currentSession(req)) return sessionConflict(res);
          let restoredPage, checkpointId, bookmark;
          // 覆盖状态与记 restore_point 必须同事务：否则中途崩溃会留下
          // 「状态已回退、时间轴上却看不出发生过恢复」的库，后续回放全乱
          let restoredManualList = Object.values(restored.manualNodes || {}).filter((item) => item && item.id && item.file && item.name);
          if (MODEL.source !== 'dot' && restoredManualList.some((item) => item.kind === 'var')) {
            await ensureAnalysis(MODEL);
            if (!currentSession(req)) return sessionConflict(res);
          }
          const eventId = store.transaction(() => {
            // 在覆盖前读取同一事务中的最新工作区，含回看期间其他客户端的写入。
            const live = latestPage();
            bookmark = restoredView && store.bookmarkAt(PROJECT.id, at);
            // 被顶掉的可能是另一个窗口的画布，它不会自己来存
            if (restoredView && live?.unsaved) parkDraft(PROJECT.id, pageDraft(live));
            const view = viewSnapshot(live ?? { empty: true });
            const label = '恢复前自动快照';
            checkpointId = store.appendEvent(PROJECT.id, {
              op: 'view.checkpoint', target: label, actor: p.actor === 'ai' ? 'ai' : 'user',
              after: { ...store.loadOverlay(PROJECT.id), manualNodes: manualNodesMap(loadManualNodes(PROJECT.id)), view },
              ctx: { milestone: 1, beforeRestore: true, checkpointName: label, ...bookmarkCtx(live?.activeBookmark) },
            });
            store.replaceOverlay(PROJECT.id, restored);
            saveManualNodes(PROJECT.id, restoredManualList);
            const reconciled = reconcileManualVariables(MODEL, PROJECT.id, restoredManualList, restoredView);
            if (reconciled.overlay) {
              restored = reconciled.overlay;
              restoredManualList = reconciled.list;
              restoredView = reconciled.page;
            }
            const eventId = store.appendEvent(PROJECT.id, {
              op: 'restore_point',
              target: `event#${at}`,
              after: restoredView ? { ...restored, view: restoredView } : restored,
              actor: p.actor === 'ai' ? 'ai' : 'user',
              ctx: bookmarkCtx(bookmark),
            });
            if (restoredView) {
              restoredPage = { ...restoredView, projectId: PROJECT.id, selected: null, selectedEdge: null,
                activeBookmark: bookmark ? { id: bookmark.id, name: bookmark.name, revision: bookmark.revision } : null,
                canvas: randomUUID(), owner: textOrNull(req.headers['x-callgraph-client'], 64),
                unsaved: !bookmark || !sameViewScope(bookmark, restoredView), reviewing: false, at: 0, ts: Date.now(), revision: eventId };
              store.setSetting('ui.last-view.' + PROJECT.id, restoredPage);
            }
            return eventId;
          });
          // 同步内存镜像，后续请求直接读到恢复后的状态
          applyManualNodes(MODEL, PROJECT.id, restoredManualList);
          S = stats(MODEL);
          if (restoredPage) pageState = restoredPage;
          overlay.nodes = restored.nodes;
          overlay.edges = restored.edges;
          overlay.deleted = restored.deleted;
          overlay.layout = restored.layout;
          broadcastChange('restore_point', p.actor === 'ai' ? 'ai' : 'user',
            { clientId: req.headers['x-callgraph-client'], ...(restoredPage && { revision: eventId }) });
          json(res, { ok: true, eventId, checkpointId, ...(restoredView ? { restoredView, bookmark } : {}) });
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    if (u.pathname === '/api/search') {
      const q = u.searchParams.get('q') || '';
      if (u.searchParams.has('kinds')) {
        const limit = Math.max(1, Math.min(40, Math.trunc(Number(u.searchParams.get('limit'))) || 20));
        return json(res, { ok: true, projectId: PROJECT.id, ...searchObjects(MODEL, q, { kinds: u.searchParams.get('kinds').split(','), limit }),
          ...(variablesMissing() && { variablesPending: true }) });
      }
      // 界面只取前 40 条，all 为 1 时全部给出。MCP 带 offset 查询，需要知道总数、有没有列完、哪些从画布移出过。
      const paged = u.searchParams.has('offset');
      const offset = Math.max(0, Math.trunc(Number(u.searchParams.get('offset'))) || 0);
      const limit = Math.max(1, Math.min(200, Math.trunc(Number(u.searchParams.get('limit'))) || 40));
      const { list: found, total } = searchPage(MODEL, q, paged || u.searchParams.get('all') === '1' ? Infinity : 40, { worlds: activeWorlds() });
      const list = (paged ? found.slice(offset, offset + limit) : found).map((f) => ({
        id: f.id,
        name: f.name,
        file: f.file,
        line: f.line,
        isStatic: f.isStatic,
        ...identify(MODEL, f),
        inCount: countCalls(MODEL._index.inAdj.get(f.id) || []),
        outCount: countCalls(MODEL._index.outAdj.get(f.id) || []),
        ...(paged && overlay.deleted.nodes[f.id] && { hidden: true }),
      }));
      if (paged) {
        const nextOffset = offset + list.length < total ? offset + list.length : null;
        return json(res, { results: list, total, truncated: nextOffset !== null, nextOffset });
      }
      return json(res, u.searchParams.get('detail') === '1' ? { list, total } : list);
    }

    // 一个名字的全部定义；带 id 时给出这份定义的源码，供选择前核对。
    if (u.pathname === '/api/definitions' && req.method === 'GET') {
      const id = u.searchParams.get('id'), model = MODEL, comparison = COMPARISON;
      if (id === null) {
        const name = u.searchParams.get('name') || '';
        // 完整的「文件::函数名」只对应它自己。
        const exact = model._index.byId.get(name), only = exact && exact.kind !== 'var' && !exact.external;
        return json(res, { ok: true, projectId: PROJECT.id, name, definitions: definitionsNamed(model, only ? exact.name : name)
          .filter(item => !only || item.id === name)
          .map(item => ({ ...item, ...(!comparison && overlay.deleted.nodes[item.id] ? { hidden: true } : {}) })) });
      }
      const { model: side } = traceContext(id), fn = side._index.byId.get(id);
      if (!fn?.file || fn.external || fn.manual) return json(res, { ok: false, error: '找不到这个函数的源码' }, 404);
      const lines = decodeSource(await readIndexedSourceBytes(side, fn.file, comparison)).split(/\r\n|\n|\r/);
      if (!currentSession(req)) return sessionConflict(res);
      // 同一个文件里按条件写了几份时，line 指明看哪一份。
      const { line, endLine = line } = fn.branches?.find(branch => branch.line === Number(u.searchParams.get('line'))) ?? fn;
      const last = Math.min(endLine, line + 199, lines.length);
      return json(res, { ok: true, id, file: fn.file, line, endLine, lines: lines.slice(line - 1, last) });
    }

    // 当前构建配置之外的源文件：不带 q 只给数量，带 q 在里面找函数定义。
    if (u.pathname === '/api/definitions/outside' && req.method === 'GET') {
      const model = MODEL, query = (u.searchParams.get('q') || '').trim(), outside = await sourcesOutsideBuild(model);
      if (!currentSession(req) || MODEL !== model) return sessionConflict(res);
      const { config, files } = outside || { config: '', files: [] };
      const found = query && files.length ? await analysisJob('outside', () => ({ files, query })) : { matches: [], total: 0 };
      if (!currentSession(req) || MODEL !== model) return sessionConflict(res);
      return json(res, { ok: true, projectId: PROJECT.id, active: !!outside, config, files: files.length,
        ...(query ? {} : { paths: files.slice(0, 2000).map(file => file.rel) }), ...found });
    }

    if (u.pathname === '/api/view') {
      res.setHeader('X-Callgraph-Session', String(req.sessionRevision));
      const at = Number(u.searchParams.get('at') || 0);
      let emptyRequested = u.searchParams.get('empty') === '1';
      let useSnapshot = u.searchParams.get('useSnapshot') === '1';
      let previous = null;
      let expansions = [];
      let bodyRoots = null;
      const depths = { up: Number(u.searchParams.get('up') ?? 1), down: Number(u.searchParams.get('down') ?? 1) };
      let bodyVars = null, bodyHiddenVars = null, foldFamilies, anchors = [], omitted, memberIds, aiLayout = false;
      if (req.method === 'POST') {
        if (!guardWrite(req, res)) return;
        let body;
        try { body = await readJson(req, res); } catch { return; }
        for (const key of ['up', 'down']) {
          if (u.searchParams.get(key)?.trim() || body[key] == null) continue;
          if (!validDepth(body[key])) return bad(res, key + ' 必须是 0 到 20 的整数');
          depths[key] = body[key];
        }
        emptyRequested ||= body.empty === true;
        useSnapshot ||= body.useSnapshot === true;
        try { expansions = normalizeExpansions(body.expansions); } catch (err) { return bad(res, err.message); }
        if (body.projectId != null && body.projectId !== PROJECT.id) return json(res, { error: '工程已切换，请重试' }, 409);
        if (body.roots !== undefined) {
          if (!Array.isArray(body.roots) || body.roots.length > 600 || body.roots.some((id) => typeof id !== 'string')) return bad(res, 'roots 必须是最多 600 项的标识数组');
          bodyRoots = body.roots;
        }
        for (const key of ['vars', 'hiddenVars', 'foldFamilies']) if (body[key] !== undefined &&
          (!Array.isArray(body[key]) || body[key].some((id) => typeof id !== 'string'))) return bad(res, `${key} 必须是标识数组`);
        bodyVars = body.vars;
        bodyHiddenVars = body.hiddenVars;
        foldFamilies = body.foldFamilies;
        anchors = normalizePositions(body.positions);
        omitted = omittedFields(body.omitted).omitted;
        try { memberIds = memberFields(body.memberIds).memberIds; } catch (err) { return bad(res, err.message); }
        aiLayout = body.aiLayout === true;
        if (body.previous == null && !expansions.length && !bodyRoots?.length && !bodyVars?.length &&
            !bodyHiddenVars?.length && !u.searchParams.has('root') && !u.searchParams.has('roots') &&
            !emptyRequested && !(at > 0 && useSnapshot)) {
          return bad(res, '缺少增量布局、局部展开或入口参数');
        }
        previous = body.previous;
        if (previous != null) {
          for (const snapshot of [previous, previous.layoutSlots].filter(item => item != null)) {
            const rect = n => n && typeof n.id === 'string' &&
              [n.x, n.y, n.w, n.h].every(Number.isFinite) && n.w > 0 && n.h > 0;
            if (!Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.edges) ||
                !Array.isArray(snapshot.groups) || !Array.isArray(snapshot.containers) ||
                ![snapshot.width, snapshot.height].every(Number.isFinite) ||
                ![...snapshot.nodes, ...snapshot.groups, ...snapshot.containers].every(rect)) {
              return bad(res, '增量布局数据无效');
            }
            const ids = new Set(snapshot.nodes.map(n => n.id));
            if (!snapshot.edges.every(e => e && ids.has(e.from) && ids.has(e.to) &&
                Array.isArray(e.points) && e.points.length >= 2 &&
                e.points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)))) {
              return bad(res, '增量布局连线无效');
            }
          }
          const sameComparison = previous.comparisonId === COMPARISON?.id ||
            (COMPARISON && previous.comparisonId === COMPARISON.previousComparisonId);
          if (previous.projectId !== PROJECT.id || !sameComparison) return json(res, { error: '增量布局不属于当前工程或比较会话' }, 409);
        }
      }
      const rootsParam = u.searchParams.get('roots');
      const rootId = u.searchParams.get('root');
      const roots = bodyRoots || (rootsParam
        ? rootsParam.split(',').filter(Boolean)
        : rootId
        ? [rootId]
        : []);
      const { up, down } = depths;
      const groupMode = resolveGroupMode(u.searchParams.get('groupMode'), u.searchParams.get('group') !== '0');
      const group = usesGroups(groupMode);
      const prevMode = previous && (previous.groupMode || ((previous.groups.length || previous.layoutSlots?.groups?.length) ? 'file' : 'flat'));
      if (previous && prevMode !== groupMode) previous = null;
      const df = u.searchParams.get('df') || null;
      const split = (k) => (u.searchParams.get(k) ? u.searchParams.get(k).split(',').filter(Boolean) : []);
      // 页面主画布的请求：show 会成为下次打开时的预览，restore 是打开工程后的第一张，沿用上次的排版。
      const canvas = u.searchParams.get('canvas');
      const varSel = { anchors, aiLayout, omitted, memberIds, foldFamilies: !canvas && !at ? foldFamilies : undefined, restore: canvas === 'restore', want: bodyVars || split('vars'), skip: bodyHiddenVars || split('novars'), expansions,
        groupMode, preview: u.searchParams.get('preview') === '1', picker: u.searchParams.get('picker') === '1', signal: responseSignal(res),
        ...(u.searchParams.get('variant') ? { variant: u.searchParams.get('variant') } : {}) };
      // 时间轴回看：at=<eventId> 时用重放出来的历史状态，而不是当前状态
      if (COMPARISON && at > 0) return bad(res, '比较视图不支持回看普通工程历史');
      const history = at > 0 ? await historyAt(at) : null;
      if (history && !currentSession(req)) return sessionConflict(res);
      const reviewSnapshot = history && useSnapshot ? history.view : undefined;
      const withReviewSnapshot = (view) => reviewSnapshot === undefined ? view
        : { ...view, reviewSnapshot, reviewBookmark: bookmarkCtx(store.bookmarkAt(PROJECT.id, at)) };
      const viewOverlay = history?.overlay ?? overlay;
      const reply = (view) => {
        if (canvas && !COMPARISON && !at && !varSel.preview) canvasMemory.remember(PROJECT.id, view, viewLayouts.get(view));
        return json(res, withReviewSnapshot(view));
      };
      if (reviewSnapshot) {
        const histRoots = reviewSnapshot.empty ? [] : reviewSnapshot.roots;
        const histVars = { want: reviewSnapshot.vars || [], skip: reviewSnapshot.hiddenVars || [],
          anchors: reviewSnapshot.positions, omitted: reviewSnapshot.omitted, memberIds: reviewSnapshot.memberIds, expansions: reviewSnapshot.empty ? [] : reviewSnapshot.expansions || [], groupMode: reviewSnapshot.groupMode, signal: varSel.signal };
        if (!histRoots?.length && !histVars.expansions.length && !histVars.want.length) {
          return json(res, withReviewSnapshot(emptyCanvasView(reviewSnapshot.groupMode)));
        }
        const view = await buildView(histRoots, reviewSnapshot.up, reviewSnapshot.down, reviewSnapshot.group,
          null, histVars, viewOverlay);
        return json(res, withReviewSnapshot(view));
      }
      if (emptyRequested && !roots.length && !expansions.length && !varSel.want.length) {
        return reply({ ...emptyCanvasView(groupMode), ...(COMPARISON ? { comparison: comparisonInfo() } : {}) });
      }
      if (!roots.length) {
        if (COMPARISON) return json(res, await buildView(COMPARISON.roots, 0, 0, group, null, varSel, viewOverlay, previous));
        if (expansions.length) {
          return reply(await buildView([], up, down, group, df, varSel, viewOverlay, previous));
        }
        if (emptyRequested) {
          return reply(await buildView([], up, down, group, df, varSel, viewOverlay, previous));
        }
        if (!MODEL.functions.length && !MODEL.headerSymbols?.length) {
          if (varSel.want.length) {
            return reply(await buildView([], up, down, group, df, varSel, viewOverlay, previous));
          }
          return reply(emptyCanvasView(groupMode));
        }
        // 默认：入度为 0 的入口函数（如 main / ISR）；单文件模式优先该文件
        const pool = MODEL.focusFile
          ? [...MODEL.functions, ...(MODEL.headerSymbols || [])].filter((f) => f.file === MODEL.focusFile)
          : MODEL.functions.length ? MODEL.functions : MODEL.headerSymbols;
        const deg = (id) => countCalls(MODEL._index.outAdj.get(id) || []);
        const entries = pool
          .filter((f) => !(MODEL._index.inAdj.get(f.id) || []).length)
          .sort((a, b) => deg(b.id) - deg(a.id));
        const pick = entries[0] || [...pool].sort((a, b) => deg(b.id) - deg(a.id))[0] || MODEL.functions[0] || MODEL.headerSymbols?.[0];
        return reply(await buildView([pick.id], up, down, group, df, varSel, viewOverlay, previous));
      }
      return reply(await buildView(roots, up, down, group, df, varSel, viewOverlay, previous));
    }

    if (u.pathname === '/api/trace-to-task' && req.method === 'GET') {
      if (!currentSession(req) || (req.headers['x-callgraph-project'] !== undefined &&
          Number(req.headers['x-callgraph-project']) !== PROJECT.id)) return sessionConflict(res);
      const q = u.searchParams, id = q.get('id');
      const offset = Number(q.get('offset') ?? 0), limit = Number(q.get('limit') ?? 32);
      if (!id || !Number.isSafeInteger(offset) || offset < 0 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        return bad(res, '需要节点 id，offset 为非负整数，limit 为 1 至 100 的整数');
      }
      let context;
      try { context = traceContext(id, q.get('version')); } catch (err) { return bad(res, err.message); }
      if (!context.model._index.byId.has(id)) return json(res, { ok: false, error: '此版本找不到该节点' }, 404);
      return json(res, { ok: true, id, traceVersion: context.traceVersion, ...traceToTasks(context.model, id, { offset, limit, worlds: activeWorlds(context.model) }) });
    }

    if (u.pathname === '/api/node') {
      const id = u.searchParams.get('id');
      const fn = MODEL._index.byId.get(id);
      if (!fn) return json(res, { error: 'not found' }, 404);
      const { model: traceModel, traceVersion } = traceContext(id);
      const getCallOrder = callOrderForEdges(MODEL, COMPARISON);
      // 只有名字的一端（ext::）也写明工程里有几份同名定义，由用户选择。
      const peerOf = (peerId) => {
        const peer = MODEL._index.byId.get(peerId);
        if (!peer || peer.external) return { namesakes: MODEL._index.byName.get(peerId.slice(5))?.length || 0 };
        return { file: peer.file, line: peer.line, ...identify(MODEL, peer) };
      };
      const detailEdge = (e) => ({
        ...(COMPARISON ? comparisonStatus(e, COMPARISON.statusOverrides.edges, e.comparisonKey || edgeKeyOf(e))
          : { ...e, change: overlay.edges?.[annotationEdgeKey(overlay.edges, e, MODEL)]?.change || 'existing' }),
        callNumbers: getCallOrder(e),
        // 调用语句所在的文件：页面据此打开源码，不从标识里拆路径
        file: MODEL._index.byId.get(e.from)?.file || '',
        peer: peerOf(e.from === id ? e.to : e.from),
        ...(e.absent && { absentIn: tellAbsent(variantsOf(MODEL), e, activeWorlds()) }),
      });
      // 选定车型以外的「这里没有定义」，以及每个车型都有实现时只差「其余车型」的，都不占一行。
      const worthTelling = e => !e.absent || tellAbsent(variantsOf(MODEL), e, activeWorlds()) !== null;
      const chain = new Set(fn.impactChainIds);
      return json(res, {
        node: { ...publicNode(COMPARISON ? comparisonStatus(fn, COMPARISON.statusOverrides.nodes, id) : fn), ...identify(MODEL, fn) },
        traceVersion, ...traceToTasks(traceModel, id, { worlds: activeWorlds(traceModel) }),
        callSequence: callSequence(COMPARISON?.afterModel || MODEL, id),
        ...(COMPARISON ? { previousCallSequence: callSequence(COMPARISON.beforeModel, id),
          changePoints: COMPARISON.changePoints.filter(point => chain.has(point.id)),
          macroDetails: COMPARISON.macroDetails.filter(macro => chain.has(macro.id)) } : {}),
        hidden: !COMPARISON && !!overlay.deleted.nodes[id],
        inEdges: (fn.headerSymbol ? (MODEL.headerEdges || []).filter((e) => e.to === id) : MODEL._index.inAdj.get(id) || [])
          .map(detailEdge),
        outEdges: (fn.headerSymbol ? (MODEL.headerEdges || []).filter((e) => e.from === id) : MODEL._index.outAdj.get(id) || [])
          .filter(worthTelling).map(detailEdge),
        overlay: overlay.nodes?.[id] || {},
      });
    }

    if (u.pathname === '/api/dataflow/pair') {
      if (req.method !== 'POST') return json(res, { error: '只支持 POST' }, 405);
      if (!guardWrite(req, res)) return;
      let body;
      try { body = await readJson(req, res); } catch { return; }
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          ![body.a, body.b].every(id => typeof id === 'string' && id.length > 0 && id.length <= 2048) || body.a === body.b) {
        return bad(res, '请选择两个不同的函数或变量');
      }
      const model = MODEL, comparison = COMPARISON, projectId = PROJECT.id;
      if (body.projectId !== projectId || body.comparisonId !== comparison?.id) return json(res, { error: '工程或比较会话已切换，请重新选择' }, 409);
      if (!comparison) await ensureAnalysis(model);
      if (!currentSession(req)) return sessionConflict(res);
      if (![body.a, body.b].every(id => model._index.byId.has(id))) return bad(res, '所选函数或变量不存在');
      const result = await (comparison ? comparisonPairDataflow(comparison, body.a, body.b) : pairDataflow(model, body.a, body.b));
      if (!currentSession(req)) return sessionConflict(res);
      return json(res, { ...result, projectId, comparisonId: comparison?.id });
    }

    // 数据流：按需分析，不在扫描阶段做
    if (u.pathname === '/api/dataflow') {
      const fnId = u.searchParams.get('fn');
      const dir = u.searchParams.get('dir') || 'out';
      if (!fnId) return json(res, { error: 'missing fn' }, 400);
      if (!MODEL._index) return json(res, { error: '该视图不支持数据流分析' }, 400);
      const comparison = COMPARISON, model = MODEL;
      if (!comparison && !model._df && u.searchParams.get('ready') === '1') return json(res, { ok: true, pending: true, projectId: PROJECT.id });
      if (!comparison) await ensureAnalysis(model);
      if (!currentSession(req)) return sessionConflict(res);
      return (comparison ? comparisonDataflow(comparison, fnId, dir) : dataflowFor(model, fnId, dir))
        .then((r) => {
          if (!currentSession(req)) return sessionConflict(res);
          if (!comparison && r.fn) r.fn.taskPeriods = periodsWithin(model, taskPeriods(model).get(r.fn.id) || [], activeWorlds(model));
          return json(res, { ...r, projectId: PROJECT.id, comparisonId: comparison?.id ?? null, sessionRevision });
        })
        .catch((err) => {
          console.error('[数据流]', err);
          json(res, { ok: false, error: String(err.message || err) }, 500);
        });
    }

    if (u.pathname === '/api/vars') {
      if (COMPARISON) return json(res, { list: comparisonGlobals(COMPARISON) });
      const model = MODEL;
      await ensureAnalysis(model);
      if (!currentSession(req)) return sessionConflict(res);
      return listGlobals(model)
        .then((list) => currentSession(req) ? json(res, { list }) : sessionConflict(res))
        .catch((err) => json(res, { ok: false, error: String(err.message || err) }, 500));
    }

    if (u.pathname === '/api/shared-vars') {
      if (COMPARISON) {
        const records = [];
        for (const [version, m] of [['before', COMPARISON.beforeModel], ['after', COMPARISON.afterModel]]) {
          records.push(...(await sharedVariables(m)).map((v) => ({ ...v, version })));
        }
        return json(res, { list: records });
      }
      const model = MODEL;
      await ensureAnalysis(model);
      if (!currentSession(req)) return sessionConflict(res);
      return sharedVariables(model)
        .then((list) => currentSession(req) ? json(res, { list }) : sessionConflict(res))
        .catch((err) => json(res, { ok: false, error: String(err.message || err) }, 500));
    }

    if (u.pathname === '/api/export/xlsx') {
      // 随机文件名：并发导出不会互相覆盖，也不会读到别人写了一半的文件
      const out = path.join(OUT, `callgraph-${randomUUID()}.xlsx`);
      res.on('close', () => fs.unlink(out, () => {}));
      exportXlsx(MODEL, out);
      return sendFile(res, out, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': 'attachment; filename="callgraph.xlsx"',
        'Cache-Control': 'no-store',
      });
    }

    if (u.pathname === '/api/export/html') {
      const rootId = u.searchParams.get('root');
      const up = Number(u.searchParams.get('up') ?? 1);
      const down = Number(u.searchParams.get('down') ?? 1);
      if (!rootId) return json(res, { error: 'missing root' }, 400);
      const model = MODEL, revision = sessionRevision;
      if (!COMPARISON && needsCounterAnalysis(model)) {
        await ensureAnalysis(model);
        if (revision !== sessionRevision || MODEL !== model) return sessionConflict(res);
      }
      const g = subgraph(MODEL, rootId, { up, down, maxNodes: 600, worlds: activeWorlds() });
      if (COMPARISON) {
        g.nodes = g.nodes.map((n) => comparisonStatus(n, COMPARISON.statusOverrides.nodes, n.id));
        g.edges = g.edges.map((e) => comparisonStatus(e, COMPARISON.statusOverrides.edges, e.comparisonKey || edgeKeyOf(e)));
      }
      g.nodes = g.nodes.map((n) => withMacroName(n, overlay, macroNameDefault()));
      g.nodes = withTaskPeriods(g.nodes, MODEL, COMPARISON, activeWorlds()).map(n => ({ ...n, ...distinguish(MODEL, n) }));
      const getCallOrder = callOrderForEdges(MODEL, COMPARISON);
      g.edges = g.edges.map(e => ({ ...e, callNumbers: getCallOrder(e) }));
      const byId = new Map(g.nodes.map((n) => [n.id, n]));
      const outAdj = new Map();
      const inAdj = new Map();
      for (const e of g.edges) {
        if (!outAdj.has(e.from)) outAdj.set(e.from, []);
        outAdj.get(e.from).push(e);
        if (!inAdj.has(e.to)) inAdj.set(e.to, []);
        inAdj.get(e.to).push(e);
      }
      const tmp = {
        ...MODEL,
        functions: g.nodes,
        edges: g.edges,
        _index: { byId, byName: new Map(), outAdj, inAdj },
      };
      const out = path.join(OUT, `view-${randomUUID()}.html`);
      res.on('close', () => fs.unlink(out, () => {}));
      await exportHtml(tmp, out, { root: g.root });
      return sendFile(res, out, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': 'attachment; filename="callgraph.html"',
        'Cache-Control': 'no-store',
      });
    }

    if (u.pathname === '/api/manual-nodes' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      if (COMPARISON) return json(res, { ok: false, error: '比较视图仅供查看' }, 409);
      let body;
      try { body = await readJson(req, res); } catch { return; }
      if (!isPlainObject(body)) return bad(res, '请求体必须是对象');
      const kind = body.kind === 'var' ? 'var' : body.kind === 'fn' ? 'fn' : null;
      if (!kind) return bad(res, 'kind 必须是 fn 或 var');
      const file = sanitizeManualFile(body.file);
      if (!file) return bad(res, '文件路径无效');
      if (!MODEL.files.some((f) => f.rel === file && !f.manual)) {
        return bad(res, '请选择工程内已有的源码文件');
      }
      const name = sanitizeManualName(body.name);
      if (!name) return bad(res, '名称不能为空且不能包含 ::');
      const typeText = kind === 'var' ? String(body.typeText || '').trim().slice(0, 120) : '';
      const change = body.change == null ? 'existing' : String(body.change);
      if (!['existing', 'modified', 'added', 'deleted'].includes(change)) return bad(res, 'change 不合法');
      const id = kind === 'var' ? `var::${file}::${name}` : `${file}::${name}`;
      if (kind === 'var' && !MODEL._df && MODEL.source !== 'dot') {
        const model = MODEL;
        await ensureAnalysis(model);
        if (!currentSession(req) || MODEL !== model) return sessionConflict(res);
      }
      const globalVarConflict = kind === 'var' && variableConflicts(MODEL, { id, file, name }).length;
      if (MODEL._index?.byId?.has(id) || MODEL._df?.byId?.has(id) || globalVarConflict) {
        return json(res, { ok: false, error: `该文件中已存在同名${kind === 'var' ? '变量' : '函数'}：${name}` }, 409);
      }
      const list = loadManualNodes(PROJECT.id);
      if (list.some((item) => item.id === id)) {
        return json(res, { ok: false, error: `该文件中已存在同名${kind === 'var' ? '变量' : '函数'}：${name}` }, 409);
      }
      const entry = { id, kind, file, name, typeText };
      const node = injectManualNodeIntoModel(MODEL, entry);
      if (!node) return json(res, { ok: false, error: '无法添加该手工节点' }, 409);
      rebuildIndex(MODEL);
      store.transaction(() => {
        saveManualNodes(PROJECT.id, [...list, entry]);
        // 清理可能残留的旧同名节点标注，确保新建手工节点状态干净
        store.deleteAnnotation(PROJECT.id, 'node', id);
        if (overlay.nodes) delete overlay.nodes[id];
        if (change !== 'existing') {
          const merged = writeAnnotation('node', id, { change }, 'user');
          if (merged) {
            overlay.nodes = overlay.nodes || {};
            overlay.nodes[id] = merged;
          }
        }
        store.appendEvent(PROJECT.id, {
          op: 'manual.node.add',
          target: id,
          after: { ...entry, change },
          actor: 'user',
        });
      });
      S = stats(MODEL);
      broadcastChange('manual.node.add', 'user', { target: id });
      return json(res, { ok: true, node: { ...publicNode(node), change } });
    }

    if (u.pathname === '/api/manual-nodes/delete' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      if (COMPARISON) return json(res, { ok: false, error: '比较视图仅供查看' }, 409);
      let body;
      try { body = await readJson(req, res); } catch { return; }
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id) return bad(res, '缺少节点 id');
      const list = loadManualNodes(PROJECT.id);
      const existing = list.find((item) => item.id === id);
      if (!existing) return json(res, { ok: false, error: '找不到该手工节点' }, 404);
      const nextList = list.filter((item) => item.id !== id);
      // 仅移除 manual: true 的手工节点，绝不误删后来在源码中实现的同名真实函数/变量。
      MODEL.functions = (MODEL.functions || []).filter((n) => !(n.id === id && n.manual));
      MODEL.variables = (MODEL.variables || []).filter((n) => !(n.id === id && n.manual));
      if (MODEL._df) {
        MODEL._df.defs = MODEL._df.defs.filter((d) => !(d.id === id && d.manual));
        if (MODEL._df.byId.get(id)?.manual) MODEL._df.byId.delete(id);
      }
      if (MODEL.files.some((f) => f.rel === existing.file && f.manual) &&
          !MODEL.functions.some((f) => f.file === existing.file) &&
          !MODEL.variables.some((v) => v.file === existing.file)) {
        MODEL.files = MODEL.files.filter((f) => !(f.rel === existing.file && f.manual));
      }
      rebuildIndex(MODEL);
      const keptSourceSymbol = Boolean(MODEL._index?.byId?.has(id) || MODEL._df?.byId?.has(id));
      store.transaction(() => {
        saveManualNodes(PROJECT.id, nextList);
        if (!keptSourceSymbol) {
          for (const [k, slot] of Object.entries(overlay.layout || {})) {
            if (!slot?.manual?.length) continue;
            const filtered = slot.manual.filter((m) => m.from !== id && m.to !== id);
            if (filtered.length !== slot.manual.length) {
              const sep = k.lastIndexOf('::');
              const rootKey = sep >= 0 ? k.slice(0, sep) : k;
              const mode = sep >= 0 && k.slice(sep + 2) === 'flat' ? 'flat' : 'group';
              overlay.layout[k] = store.saveLayout(PROJECT.id, rootKey, mode, { manual: filtered });
            }
          }
          store.deleteAnnotation(PROJECT.id, 'node', id);
          if (overlay.nodes) delete overlay.nodes[id];
          store.setDeleted(PROJECT.id, 'node', id, false);
          delete overlay.deleted.nodes[id];
        }
        store.appendEvent(PROJECT.id, {
          op: 'manual.node.delete',
          target: id,
          before: existing,
          after: { keptSourceSymbol },
          actor: 'user',
        });
      });
      S = stats(MODEL);
      broadcastChange('manual.node.delete', 'user', { target: id });
      return json(res, { ok: true, id, keptSourceSymbol });
    }

    if (u.pathname === '/api/layout' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res)
        .then((patch) => {
          if (!currentSession(req)) return sessionConflict(res);
          if (patch.nodes !== undefined && !isPlainObject(patch.nodes)) return bad(res, 'nodes 必须是对象');
          if (patch.edges !== undefined && !isPlainObject(patch.edges)) return bad(res, 'edges 必须是对象');
          if (patch.manual !== undefined && !Array.isArray(patch.manual)) return bad(res, 'manual 必须是数组');
          if (patch.addManual !== undefined && !Array.isArray(patch.addManual)) return bad(res, 'addManual 必须是数组');
          if (patch.removeManual !== undefined && !Array.isArray(patch.removeManual)) return bad(res, 'removeManual 必须是数组');
          const mode = patch.mode === 'group' ? 'group' : 'flat';
          const rootId = remapLayoutRoot(String(patch.root || ''), MODEL);
          const key = layoutKey(rootId, mode);
          const resetPositions = patch.resetPositions;
          if (resetPositions !== undefined && (!LAYOUT_MODES.includes(resetPositions) ||
              !usesGroups(resetPositions) !== (mode === 'flat') || patch.clear)) return bad(res, '无效的坐标重置模式');
          const op = patch.clear || resetPositions ? 'layout.clear' : 'layout.save';
          const hasManualOp = patch.manual !== undefined || patch.addManual !== undefined || patch.removeManual !== undefined;
          if (resetPositions && !hasManualOp && !patch.nodes && !patch.edges &&
              !Object.values(overlay.layout[key]?.nodes || {}).some(position => position?.arrangedFor === resetPositions)) {
            return json(res, { ok: true });
          }
          const migrated = patch.clear || hasManualOp
            ? legacyManualKeys(overlay.layout || {}, rootId, mode, MODEL) : [];
          const slot = store.transaction(() => {
            const before = store.getLayout(PROJECT.id, rootId, mode);
            let nextManual = patch.manual;
            if (nextManual === undefined && (patch.addManual !== undefined || patch.removeManual !== undefined)) {
              const merged = [];
              const seen = new Set();
              const removed = new Set((patch.removeManual || []).map((m) => `${m?.from}\u0000${m?.to}`));
              const legacy = migrated.flatMap((key) => overlay.layout[key].manual);
              for (const m of [...legacy, ...(before.manual || []), ...(patch.addManual || [])]) {
                if (!m || typeof m.from !== 'string' || typeof m.to !== 'string') continue;
                const mk = `${m.from}\u0000${m.to}`;
                if (removed.has(mk) || seen.has(mk)) continue;
                seen.add(mk);
                merged.push({ from: m.from, to: m.to });
              }
              nextManual = merged;
            }
            const slot = store.saveLayout(PROJECT.id, rootId, mode, {
              nodes: patch.nodes,
              edges: patch.edges,
              manual: nextManual,
              clear: !!patch.clear,
              resetPositions,
            });
            // 手工线是整组替换，清空旧别名的连线以免之后又被回退读取。
            for (const legacyKey of migrated) {
              store.saveLayout(PROJECT.id, legacyKey.slice(0, -mode.length - 2), mode, { manual: [] });
            }
            // 事件只存增量：nodeIds 是被写过的键，before 是它们原来的值
            store.appendEvent(PROJECT.id, {
              op,
              target: key,
              before: {
                nodes: resetPositions ? before.nodes : pickKeys(before.nodes, Object.keys(patch.nodes || {})),
                edges: pickKeys(before.edges, Object.keys(patch.edges || {})),
                manual: nextManual ? before.manual : undefined,
              },
              after: { nodes: patch.nodes || {}, edges: patch.edges || {}, manual: nextManual, resetPositions,
                clearedLegacyManual: migrated.length ? migrated : undefined, view: currentViewSnapshot() },
              ctx: canvasCtx(currentPage()),
              actor: patch.actor === 'ai' ? 'ai' : 'user',
            });
            return slot;
          });
          overlay.layout = overlay.layout || {};
          overlay.layout[key] = slot;
          for (const legacyKey of migrated) overlay.layout[legacyKey].manual = [];
          broadcastChange(op, patch.actor === 'ai' ? 'ai' : 'user');
          json(res, { ok: true });
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    if (u.pathname === '/api/overlay' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res)
        .then(async (patch) => {
          if (!isPlainObject(patch.data)) return bad(res, 'data 必须是对象');
          if (Object.keys(patch.data).some((key) => !['note', 'color', 'tag', 'change', 'nameMode', 'label', 'labels'].includes(key))) return bad(res, 'data 包含不支持的字段');
          if (patch.data.change !== undefined && ![null, 'existing', 'modified', 'added', 'deleted'].includes(patch.data.change)) return bad(res, 'change 不合法');
          if (patch.data.nameMode !== undefined && patch.data.nameMode !== null && !NAME_MODES.includes(patch.data.nameMode)) return bad(res, 'nameMode 必须是 alias / target，或 null（跟随设置）');
          if (patch.nodeId !== undefined && typeof patch.nodeId !== 'string') return bad(res, 'nodeId 必须是字符串');
          if (patch.edgeKey !== undefined && typeof patch.edgeKey !== 'string') return bad(res, 'edgeKey 必须是字符串');
          const ai = patch.actor === 'ai';
          let aiEdges;
          if (ai) {
            if (mcpAccess() !== 'readwrite') return json(res, { ok: false, error: '需要 MCP 读写权限' }, 403);
            if (!!patch.nodeId === !!patch.edgeKey) return bad(res, 'nodeId 与 edgeKey 必须二选一');
            if (Object.hasOwn(patch.data, 'color')) return bad(res, 'AI 标注请用 change 分类，节点与连线的颜色由分类决定');
            if (patch.edgeKey && patch.data.change === 'modified') return bad(res, '连线 change 只能是 existing / added / deleted，或 null 清除');
            if (patch.edgeKey && patch.data.nameMode !== undefined) return bad(res, 'nameMode 只用于节点');
            if (!MODEL._df && MODEL.source !== 'dot' && (patch.nodeId?.startsWith('var::') || patch.edgeKey?.includes('->var::'))) {
              await ensureAnalysis(MODEL);
              if (!currentSession(req)) return sessionConflict(res);
              if (mcpAccess() !== 'readwrite') return json(res, { ok: false, error: '需要 MCP 读写权限' }, 403);
            }
            if (patch.nodeId && !MODEL._index.byId.has(patch.nodeId)) return bad(res, `找不到节点：${patch.nodeId}`);
            // 历史数据可能用独立的底色覆盖分类；明确改变分类时一并恢复按分类着色。
            if (patch.nodeId && patch.data.change !== undefined) patch.data.color = null;
            if (patch.edgeKey) {
              aiEdges = mcpEdgeIndex();
              const edge = aiEdges.resolve(patch.edgeKey);
              if (!edge) return bad(res, `找不到实际连线：${patch.edgeKey}`);
              patch.edgeKey = annotationEdgeKey(overlay.edges, edge, MODEL);
            }
          } else if (patch.edgeKey?.includes('->var::')) {
            const edge = sourceEdgeIndex(MODEL).exact.get(patch.edgeKey);
            if (edge?.kind === 'var') patch.edgeKey = annotationEdgeKey(overlay.edges, edge, MODEL);
          }
          // 连线标签（一线可多条）：
          //   data.labels = 数组 → 整组替换（先读现有再合并提交，空数组=清空）
          //   data.label  = 旧版单条 → null 清空全部 / 对象则整组替换成这一条
          // 写入时同步把旧字段 label 清掉，回放（键级合并）才不会残留两份。
          if (patch.data.labels !== undefined || patch.data.label !== undefined) {
            if (ai && (!patch.edgeKey || (patch.data.labels !== undefined && patch.data.label !== undefined))) {
              return bad(res, '连线标签必须指定 edgeKey，且 label 与 labels 只能传一个');
            }
            let incoming = null; // 最终的整组标签；undefined 表示不动
            if (patch.data.labels !== undefined) {
              if (patch.data.labels !== null) {
                if (!Array.isArray(patch.data.labels)) return bad(res, 'labels 必须是数组或 null');
                if (patch.data.labels.length > LABELS_MAX) {
                  return bad(res, `一条连线最多 ${LABELS_MAX} 条标签`);
                }
                incoming = patch.data.labels;
              }
            } else if (patch.data.label !== null) {
              incoming = [patch.data.label];
            }
            if (incoming) {
              if (ai) {
                try {
                  incoming = incoming.map(normalizeAiLabel);
                  checkAiCallOrders(aiEdges, new Map([[patch.edgeKey, incoming]]));
                } catch (err) { return bad(res, err.message); }
              }
              // 结合点缺编号时替外部写入补全库最小未占用值
              //（界面会算好 num 传上来；MCP / 脚本通常只给 preset，
              //  不补的话每条都归一成 1，同一画面里全重号）。
              // 必须在 normalizeLabels 之前做：归一后 num 永远有值，分不清「没给」
              const used = Object.values(overlay.edges || {})
                .flatMap((o) => normalizeLabels(o ? o.labels ?? o.label : null));
              for (let i = 0; i < incoming.length; i++) {
                const rawItem = incoming[i];
                if (rawItem && rawItem.preset === 'conn' && !Number.isFinite(Number(rawItem.num))) {
                  const num = nextConnNumber(used);
                  incoming[i] = { ...rawItem, num };
                  used.push(incoming[i]);
                }
              }
              const given = incoming.length;
              incoming = normalizeLabels(incoming);
              if (given > 0 && !incoming.length) return bad(res, 'labels 里没有可用的标签');
              if (incoming && !incoming.length) incoming = null; // 空组等同清空
            }
            patch.data.labels = incoming; // null=清空；数组=新的一组
            patch.data.label = null; // 旧字段永远不再单独存在
          }
          // 框底色只收固定四色（与 CHANGE_FILL 一致，大小写不敏感），
          // 传 null 清除自定义色、回落 change 分类的颜色。界面没有自由取色入口，
          // 这条主要约束 MCP / 脚本——AI 不能往既定配色规则里塞任意颜色。
          if (patch.data.color !== undefined && patch.data.color !== null) {
            const hit = matchNodeColor(patch.data.color);
            if (!hit) {
              return bad(
                res,
                `color 只能是固定四色：${NODE_COLORS.join(' / ')}（既存/変更/追加/削除），` +
                  '传 null 清除。按规则改框色建议直接用 change 分类'
              );
            }
            patch.data.color = hit;
          }
          overlay.nodes = overlay.nodes || {};
          overlay.edges = overlay.edges || {};
          const kind = patch.nodeId ? 'node' : patch.edgeKey ? 'edge' : null;
          const targetId = patch.nodeId || patch.edgeKey || null;
          if (!kind) return bad(res, 'nodeId 或 edgeKey 必须给一个');
          const bucket = kind === 'node' ? overlay.nodes : overlay.edges;
          const actor = ai ? 'ai' : 'user';
          const merged = store.transaction(() => writeAnnotation(kind, targetId, patch.data, actor));
          if (merged) {
            bucket[targetId] = merged;
            broadcastChange(`${kind}.annotate`, actor, { target: targetId });
          }
          json(res, { ok: true });
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    // 自动检测 TASK / コール順：扫当前工程模型出建议清单（不落库），
    // 界面面板勾选应用 / AI 经 cg_detect_tasks 读取后自己 cg_annotate
    if (u.pathname === '/api/detect-tasks') {
      const model = MODEL;
      const page = u.searchParams.get('canvas') === '1' && latestPage();
      const scope = page?.roots?.length || page?.expansions?.length ? await canvasLabelScope(page) : null;
      if (MODEL !== model || !currentSession(req)) return sessionConflict(res);
      const result = await analyzeTasks(model, { from: u.searchParams.get('from'),
        ...(scope && { onlyIds: scope.nodeIds, callOrders: scope.callOrders }) });
      return MODEL === model && currentSession(req) ? json(res, result) : sessionConflict(res);
    }

    // 结合点编号模式：fixed=固定（删除不前移，新增从空缺号+下一号里挑）
    // / renumber=重排（删除后当前画面的结合点自动紧凑成 1..n）。存 setting 表。
    if (u.pathname === '/api/labels/config') {      if (req.method === 'POST') {
        if (!guardWrite(req, res)) return;
        return readJson(req, res)
          .then((p) => {
            if (p.mode !== 'fixed' && p.mode !== 'renumber') return bad(res, 'mode 必须是 fixed / renumber');
            store.setSetting('labels.conn.mode', p.mode);
            json(res, { ok: true, mode: p.mode });
          })
          .catch(() => {});
      }
      const mode = store.getSetting('labels.conn.mode', 'fixed');
      return json(res, { mode: mode === 'renumber' ? 'renumber' : 'fixed' });
    }

    // 界面偏好：范围下拉的向下 / 向上层数。不是工程数据、不进时间轴，
    // 回看模式下也允许改（改的只是「下次打开时的默认范围」）。
    if (u.pathname === '/api/ui-prefs') {
      if (req.method === 'POST') {
        if (!guardWrite(req, res)) return;
        return readJson(req, res)
          .then((p) => {
            const hasDepth = p.down !== undefined || p.up !== undefined;
            const hasName = p.macroNameMode !== undefined;
            if (!hasDepth && !hasName) return bad(res, '缺少界面偏好');
            const down = p.down == null || p.down === '' ? NaN : Number(p.down);
            const up = p.up == null || p.up === '' ? NaN : Number(p.up);
            if (hasDepth && !validDepth(down)) return bad(res, 'down 必须是 0–20 的整数');
            if (hasDepth && !validDepth(up)) return bad(res, 'up 必须是 0–20 的整数');
            if (hasName && !NAME_MODES.includes(p.macroNameMode)) return bad(res, 'macroNameMode 必须是 alias / target');
            store.transaction(() => {
              if (hasDepth) store.setSetting('ui.depth', { down, up });
              if (hasName) store.setSetting('ui.macroNameMode', p.macroNameMode);
            });
            json(res, { ok: true, ...(hasDepth ? { down, up } : {}), macroNameMode: macroNameDefault() });
          })
          .catch(() => {});
      }
      const saved = store.getSetting('ui.depth', null) || {};
      return json(res, {
        down: validDepth(saved.down) ? saved.down : 1,
        up: validDepth(saved.up) ? saved.up : 1,
        macroNameMode: macroNameDefault(),
      });
    }

    // 结合点重排：items = [{edgeKey, id, num}]。前端在删除结合点后按
    // 「当前画面全部结合点升序 → 1..n」算出差异项提交，这里一个事务 + 一条事件写回，
    // 回放走 store.applyEvent 的 labels.renumber 分支。
    if (u.pathname === '/api/labels/renumber' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res)
        .then((p) => {
          if (!Array.isArray(p.items)) return bad(res, 'items 必须是数组');
          const items = [];
          for (const it of p.items) {
            if (!isPlainObject(it) || typeof it.edgeKey !== 'string' || typeof it.id !== 'string') {
              return bad(res, 'items 每项要带 edgeKey 与 id');
            }
            const num = Number(it.num);
            if (!Number.isInteger(num) || num < 1 || num > 999) return bad(res, 'num 必须是 1..999 的整数');
            items.push({ edgeKey: it.edgeKey, id: it.id, num });
          }
          if (!items.length) return json(res, { ok: true, changed: 0 });
          let applied = 0;
          store.transaction(() => {
            const before = {};
            const after = {};
            for (const it of items) {
              const ov = store.getAnnotation(PROJECT.id, 'edge', it.edgeKey);
              const labels = normalizeLabels(ov ? ov.labels ?? ov.label : null);
              const target = labels.find((l) => l.id === it.id && l.preset === 'conn');
              if (!target) continue; // 目标已不存在：跳过这一项，别让整次重排失败
              before[it.edgeKey] = labels;
              target.num = it.num;
              target.text = CONN_PREFIX + it.num;
              after[it.edgeKey] = labels;
              store.setAnnotation(PROJECT.id, 'edge', it.edgeKey, { labels, label: null });
              const live = { ...(overlay.edges[it.edgeKey] || {}), labels, label: null };
              for (const k of Object.keys(live)) if (live[k] === null) delete live[k];
              overlay.edges[it.edgeKey] = live;
              applied++;
            }
            if (Object.keys(after).length) {
              store.appendEvent(PROJECT.id, {
                op: 'labels.renumber',
                target: null,
                before,
                after,
                actor: p.actor === 'ai' ? 'ai' : 'user',
              });
            }
          });
          if (applied) broadcastChange('labels.renumber', p.actor === 'ai' ? 'ai' : 'user');
          json(res, { ok: true, changed: applied });
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    // 删除 / 恢复函数与连线：只记录 id，不改动源码
    if (u.pathname === '/api/delete' && req.method === 'POST') {
      if (!guardWrite(req, res)) return;
      readJson(req, res)
        .then((p) => {
          let nodeIds = p.nodes === undefined ? [] : p.nodes;
          let edgeKeys = p.edges === undefined ? [] : p.edges;
          // 必须是字符串数组：否则 for...of 会把字符串按字符拆开写进 overlay
          if (!Array.isArray(nodeIds) || nodeIds.some((x) => typeof x !== 'string')) {
            return bad(res, 'nodes 必须是字符串数组');
          }
          if (!Array.isArray(edgeKeys) || edgeKeys.some((x) => typeof x !== 'string')) {
            return bad(res, 'edges 必须是字符串数组');
          }
          if (p.clear) {
            // 一次性恢复所有被删除的函数与连线
            store.transaction(() => {
              store.clearDeleted(PROJECT.id);
              const view = currentViewSnapshot();
              store.appendEvent(PROJECT.id, {
                op: 'delete.clear', after: view ? { view } : null, actor: p.actor === 'ai' ? 'ai' : 'user', ctx: canvasCtx(currentPage()),
              });
            });
            overlay.deleted = { nodes: {}, edges: {} };
            broadcastChange('delete.clear', p.actor === 'ai' ? 'ai' : 'user');
            return json(res, { ok: true, nodes: 0, edges: 0 });
          }
          const restore = !!p.restore;
          if (restore) {
            nodeIds = nodeIds.filter((id) => Object.hasOwn(overlay.deleted.nodes, id));
            edgeKeys = edgeKeys.filter((key) => Object.hasOwn(overlay.deleted.edges, key));
            if (!nodeIds.length && !edgeKeys.length) return json(res, { ok: true, nodes: 0, edges: 0 });
          }
          const counts = setRemoved({ nodes: nodeIds, edges: edgeKeys }, restore, p.actor === 'ai' ? 'ai' : 'user');
          json(res, { ok: true, nodes: counts.nodes, edges: counts.edges });
        })
        .catch((err) => {
          if (!res.headersSent) json(res, { ok: false, error: String(err.message || err) }, 500);
        });
      return;
    }

    // 共享路由模块（浏览器端动态重路由用）
    if (['/core/routing.js', '/core/route-index.js', '/core/route-search.js', '/core/route-board.js', '/core/variable-family-view.js', '/core/layout-metrics.js', '/core/frames.js', '/core/file-pieces.js', '/core/step-paint.js', '/core/step-picture.js', '/core/step-svg.js'].includes(u.pathname)) {
      return sendFile(res, path.join(__dirname, 'core', path.basename(u.pathname)), {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    }

    // 连线标签的纯数据/几何：前后端共用一份，避免两套规则漂移
    if (u.pathname === '/core/labels.js') {
      return sendFile(res, path.join(__dirname, 'core', 'labels.js'), {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    }

    // 静态文件
    const p = u.pathname === '/' ? '/index.html' : u.pathname;
    // 先按相对路径判定，再 realpath 二次校验：前者挡住 ../，后者挡住软链逃逸
    const rel = path.relative(WEB, path.resolve(WEB, '.' + p));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      res.writeHead(403);
      return res.end('forbidden');
    }
    let file;
    try {
      file = fs.realpathSync(path.join(WEB, rel));
    } catch {
      res.writeHead(404);
      return res.end('not found');
    }
    if (file !== REAL_WEB && !file.startsWith(REAL_WEB + path.sep)) {
      res.writeHead(403);
      return res.end('forbidden');
    }
    let st = null;
    try {
      st = fs.statSync(file);
    } catch {
      st = null;
    }
    if (st && st.isFile()) {
      const ext = path.extname(file);
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
      };
      // 页面 CSP：源码里的函数名/文件名会进 DOM，禁掉内联脚本与外链加载
      if (ext === '.html') {
        headers['Content-Security-Policy'] =
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
          "img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
        headers['X-Content-Type-Options'] = 'nosniff';
      }
      return sendFile(res, file, headers);
    }

    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    if (res.destroyed) return;
    console.error(err);
    json(res, { error: String(err) }, 500);
  }
});

// 只接受本机连接：原本不传 host 会绑到 0.0.0.0，同网段可直接读写用户的布局存档
server.on('clientError', (err, socket) => {
  if (!socket.destroyed) socket.destroy();
});
server.on('close', () => {
  gitWatch?.abort();
  clearInterval(sseHeartbeat);
  store.close();
});

server.once('listening', () => {
  const actual = server.address().port;
  console.log(`[服务] http://localhost:${actual}`);
  if (process.send) process.send({ ready: true, port: actual });
  opening.then(() => process.send?.({ opened: true }), () => {});
});

if (PORT === 0) {
  // 系统分配的端口可能是 Fetch 禁用的 6000。直接绑定高位动态端口，避开探测后再绑定的竞态。
  for (let attempt = 1; ; attempt++) {
    server.listen(randomInt(49152, 65536), '127.0.0.1');
    try {
      await once(server, 'listening');
      break;
    } catch (err) {
      // Windows 的保留端口也可能返回 EACCES。绑定失败可直接重试，close 会关闭数据库。
      if (attempt >= 32 || !['EADDRINUSE', 'EACCES'].includes(err.code)) throw err;
    }
  }
}

// 兜底：任何漏网的未捕获异常只记日志，避免 Electron 侧只看到「exited with 1」
process.on('uncaughtException', (err) => {
  console.error('[未捕获异常]', err && err.stack ? err.stack : err);
});

server.on('error', (err) => {
  console.error('[服务] 启动失败：', err.message);
  process.exitCode = 1;
});

if (PORT !== 0) server.listen(PORT, '127.0.0.1');

// 被其他模块导入时，导入完成仍表示工程已经打开。
await opening.catch(() => {});
await statsPending;
