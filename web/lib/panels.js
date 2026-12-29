/**
 * 侧栏面板：统计 / 文件树 / 搜索结果 / 节点详情
 */
import { frameOf, pathOf } from '/core/frames.js';
import { t } from '../i18n.js';
import { els, state, esc, edgeKey, nodeById } from './state.js';
import { callCountChange, edgeCaption, edgeDirection, edgeBadgeKeys, isDataEdge } from './edge-flow.js';
import { visibleCallEdge } from './relation-focus.js';
import { formatPeriod, nodePeriodBadge, periodCaption } from './period-text.js';
import { api } from './api.js';
import { hooks } from './hooks.js';
import { showMenuSections, hideMenu } from './ctxmenu.js';
import { locateNode, locateBox, peekNode } from './locate.js';
import { draw } from './render.js';
import { sceneOf } from './scene-index.js';
import { analyseDataflow, clearDataflow } from './df.js';
import { findCallOrder } from './call-order.js';
import { absentText, asideText, showExpansion, previewAddition } from './expand.js';
import { setNodeName } from './node-name.js';
import { statusControl, bindStatusControl, statusLabel } from './change-status.js';
import { canOpenFlowchart, openFlowchart } from './flowchart.js';
import { openManualNodeDialog, removeManualNodePermanently } from './manual-node.js';
import { sourceLink } from './source-pane.js';
import { nodePlace } from './variant-text.js';
import { countCallSites, locationHtml, nameHtml, namesakePlace, outsideActive, variantCaption, variantsOfFile, variantTag } from './variants.js';
import { chooseDefinition, outsideHtml } from './definitions.js';
import { sourceButton } from './definition.js';

export function nodeAiDetail(node) {
  return {
    kind: 'node',
    id: node.id,
    name: node.displayName || node.name,
    nodeKind: node.kind || 'fn',
    file: node.file || '',
    ...(node.variant ? { variant: node.variant } : {}),
    line: node.line || 0,
    change: node.change || 'existing',
    taskPeriods: (node.taskPeriods || []).slice(0, 4).map(({ task, us, kind }) => ({ task, us, kind })),
  };
}

export function fileAiDetail(path, containerKind, label) {
  return { kind: 'file', path, containerKind, label };
}

export function publishAiSelection(detail) {
  document.dispatchEvent(new CustomEvent('cg:selection-changed', { detail }));
}

export function askAi(detail) {
  document.dispatchEvent(new CustomEvent('cg:ask-ai', { detail }));
}

// 变量第一次分析完，左上角的「—」就换成数字。
document.addEventListener('cg:analysed', () => { if (els.stats?.querySelector('[data-vars-later]')) void loadStats().catch(() => {}); });
let statsSeq = 0;
async function loadStats() {
  const seq = ++statsSeq;
  const d = await fetch('/api/stats?summary=1').then(res => res.json());
  if (seq !== statsSeq || !d.stats) return;
  const s = d.stats;
  const row = (label, val) => `<div class="stat-row"><span>${label}</span><span>${val}</span></div>`;
  const metrics = [
    row(t('stat.edges'), s.edges),
    // 只有存在重复调用（同一对函数被调多次）时才显示，用来解释与边数的差额
    ...(s.calls && s.calls !== s.edges ? [row(t('stat.calls'), s.calls)] : []),
    row(t('stat.macros'), s.macros),
    row(t('stat.macroEdges'), s.macroEdges),
    row(t('stat.fnptrEdges'), s.fnptrEdges),
    row(t('stat.cycles'), s.cycles),
    row(t('stat.maxFanOut'), s.maxFanOut),
  ].join('') +
    (s.files > 1500
      ? `<div class="stat-row" style="color:#993C1D"><span>${t('stat.hintTitle')}</span><span>${t('stat.hintSlow')}</span></div>`
      : '');
  // 变量还没分析时写「—」：写 0 会让人以为工程里没有变量。
  const later = s.variablesPending;
  els.stats.innerHTML = row(t('stat.filesFnsVars'), later
    ? `${s.files} / ${s.functions} / <span data-vars-later title="${esc(t('stat.varsLater'))}">—</span>` : `${s.files} / ${s.functions} / ${s.variables || 0}`) +
    `<details class="stat-more"><summary>${t('stat.more')}</summary>${metrics}</details>`;
}

els.stats?.addEventListener('click', (event) => {
  const row = event.target.closest('[data-task-id]');
  if (row) searchPick(row.dataset.taskId, row.querySelector('[data-add-function]'));
});

// ---------------- 全局变量 / 常量 ----------------

let varList = null;
let varsByFile = null;
let varsListVersion = 0;
let varsLoading = false;
let varsError = '';
let varsSeq = 0;
let varsCollapsedRev = 0;
let varsRenderGen = 0;
let lastVarsSig = '';
let lastVarsScopeKey = '';
let canvasVarsCache = null;
let varsEventsBound = false;
let activeVarsPump = null;
const viewObjIds = new WeakMap();
let nextViewObjId = 1;
const getViewObjId = (v) => {
  if (!v) return 0;
  let id = viewObjIds.get(v);
  if (!id) { id = nextViewObjId++; viewObjIds.set(v, id); }
  return id;
};

function cancelVarsBatch() {
  varsRenderGen++;
  activeVarsPump = null;
}

function buildVarsByFile(list) {
  const map = new Map();
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const bucket = map.get(item.file);
    if (bucket) bucket.push(item);
    else map.set(item.file, [item]);
  }
  return map;
}

/** O(F × depth) 计算文件最短可区分后缀，避免 O(F²) 扫描 */
function buildVarPlaces(files) {
  const counts = new Map();
  const splitFiles = files.map((file) => file.split('/'));
  for (const parts of splitFiles) {
    for (let n = 2; n <= parts.length; n++) {
      const suf = parts.slice(-n).join('/');
      counts.set(suf, (counts.get(suf) || 0) + 1);
    }
  }
  const places = new Map();
  for (let i = 0; i < files.length; i++) {
    const parts = splitFiles[i];
    let n = 2;
    while (n < parts.length && (counts.get(parts.slice(-n).join('/')) || 0) > 1) n++;
    places.set(files[i], parts.slice(-n).join('/'));
  }
  return places;
}

export function resetVars() {
  varsSeq++;
  cancelVarsBatch();
  varList = null;
  varsByFile = null;
  varsListVersion++;
  varsLoading = false;
  varsError = '';
  varQuery = '';
  varMode = 'all';
  collapsedFiles.clear();
  varsCollapsedRev++;
  lastVarsSig = '';
  lastVarsScopeKey = '';
  canvasVarsCache = null;
  renderVars();
}

async function loadVars() {
  if (varsLoading || varList) return;
  const seq = ++varsSeq;
  varsLoading = true;
  varsError = '';
  renderVars();
  try {
    const result = await api.vars();
    if (seq !== varsSeq) return;
    if (!Array.isArray(result?.list)) throw new Error(result?.error || t('vars.failed'));
    varList = result.list;
    varsByFile = buildVarsByFile(varList);
    varsListVersion++;
    lastVarsSig = '';
    canvasVarsCache = null;
    void loadStats().catch(() => {});
  } catch (err) {
    if (seq !== varsSeq) return;
    varsError = String(err.message || err);
  } finally {
    if (seq === varsSeq) {
      varsLoading = false;
      renderVars();
    }
  }
}

/** 类型显示：常量已经用 const 标签标了，类型里就不再重复 */
const typeLabel = (x) => {
  const type = String(x.typeText || '');
  return (x.isConst ? type.replace(/\bconst\b/g, '') : type).replace(/\s+/g, ' ').trim();
};

const varPeerId = (peer) => typeof peer === 'string' ? peer : peer.id;

function varPeerNames(peers) {
  if (!peers.length) return t('common.none');
  const names = peers.slice(0, 6).map((peer) => (peer.name || varPeerId(peer)).split('::').pop());
  return [...names, peers.length > names.length ? t('vars.otherPeers', { n: peers.length - names.length }) : '']
    .filter(Boolean).join(' · ');
}

function varTitle(x) {
  return [
    x.name,
    `${x.file}:${x.line}`,
    x.typeText || t('vars.unknownType'),
    `${t('vars.writers', { n: x.writers.length })}: ${varPeerNames(x.writers)}`,
    `${t('vars.readers', { n: x.readers.length })}: ${varPeerNames(x.readers)}`,
  ].join('\n');
}

/** 变量面板的搜索、筛选与折叠状态（跨重绘保留） */
let varQuery = '';
let varMode = 'all';
const collapsedFiles = new Set();

/** 一次性事件委托绑定在 #vars 容器上，避免每次渲染批量 querySelectorAll + addEventListener */
function bindVarsEvents(el) {
  if (varsEventsBound) return;
  varsEventsBound = true;
  el.addEventListener('input', (event) => {
    const filter = event.target.closest('#varFilter');
    if (!filter) return;
    const { selectionStart, selectionEnd } = filter;
    varQuery = filter.value;
    const scroller = el.querySelector('.vars-list');
    if (scroller) scroller.scrollTop = 0;
    renderVars();
    const again = el.querySelector('#varFilter');
    if (again) {
      again.focus({ preventScroll: true });
      again.setSelectionRange(selectionStart, selectionEnd);
    }
  });
  el.addEventListener('click', (event) => {
    if (event.target.closest('[data-load-vars]')) {
      void loadVars();
      return;
    }
    const modeBtn = event.target.closest('[data-var-mode]');
    if (modeBtn) {
      varMode = modeBtn.dataset.varMode;
      const scroller = el.querySelector('.vars-list');
      if (scroller) scroller.scrollTop = 0;
      renderVars();
      el.querySelector(`[data-var-mode="${varMode}"]`)?.focus({ preventScroll: true });
      return;
    }
    const fileBtn = event.target.closest('.var-file');
    if (fileBtn) {
      const f = fileBtn.dataset.file;
      if (collapsedFiles.has(f)) collapsedFiles.delete(f);
      else collapsedFiles.add(f);
      varsCollapsedRev++;
      renderVars();
      el.querySelector(`.var-file[data-file="${CSS.escape(f)}"]`)?.focus({ preventScroll: true });
      return;
    }
    const accessBtn = event.target.closest('[data-var-access]');
    if (accessBtn) {
      event.preventDefault();
      analyseDataflow(accessBtn.dataset.varAccess);
    }
  });
  el.addEventListener('change', async (event) => {
    const cb = event.target.closest('.var-row input');
    if (!cb) return;
    const id = cb.closest('.var-row')?.dataset.id;
    if (!id) return;
    try { await hooks.toggleVar(id, cb.checked); }
    catch (error) { alert(error.message || t('app.viewFailed')); }
  });
  el.addEventListener('scroll', (event) => {
    const scroller = event.target;
    if (!scroller?.classList?.contains('vars-list') || !activeVarsPump) return;
    if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 360) {
      activeVarsPump();
    }
  }, true);
}

function renderVarRowHtml({ x, checked, linked }) {
  return `<label class="var-row" data-id="${esc(x.id)}" title="${esc(varTitle(x))}">
      <span class="var-name">
        <input type="checkbox" aria-label="${esc(x.name)}" ${checked ? 'checked' : ''} ${state.at ? 'disabled' : ''}>
        <span class="vn">${esc(x.name)}</span>${variantTag(x)}
      </span>
      <span class="var-meta">
        ${x.isConst ? '<span class="vg">const</span>' : ''}
        ${x.isStatic ? '<span class="vg static">static</span>' : ''}
        <span class="vt">${esc(typeLabel(x))}${x.line ? ` :${esc(x.line)}` : ''}</span>
        ${linked ? `<span class="vg in-canvas">${t('vars.linked')}</span>` : ''}
        ${window.__EXPORT || !x.writers.length && !x.readers.length ? `<span class="vc ro">${t('vars.rwCount', { write: x.writers.length, read: x.readers.length })}</span>`
          : `<button type="button" class="vc src-link" data-var-access="${esc(x.id)}" title="${esc(t('df.openAccesses'))}">${t('vars.rwCount', { write: x.writers.length, read: x.readers.length })}</button>`}
      </span>
    </label>`;
}

const VARS_BATCH_THRESHOLD = 120;
const VARS_INITIAL_BATCH = 36;
const VARS_STEP_BATCH = 48;

/**
 * 渲染右侧「全局变量 / 常量」清单
 * 范围跟随当前点选的框：点文件框 → 该文件；点层级框 → 该目录下所有文件；
 * 什么都没点 → 提示先选一个框
 * 顶部搜索和快速筛选，列表按优先级排序，跨文件时显示可折叠的文件标题。
 */
export function renderVars() {
  const el = els.vars;
  if (!el) return;
  bindVarsEvents(el);
  const v = state.view;
  // 周期组和层级组不是文件名。选中函数以后始终按真实文件定位。
  const selected = state.selected ? nodeById(state.selected) : null;
  const file = selected?.file;
  const boxes = state.groupMode === 'file' && state.ctxBox && !state.ctxBox.of;
  const ctx = file ? { kind: 'file', id: file } : boxes ? state.ctxBox :
    v?.nodes.length ? { kind: 'canvas', id: '' } : null;
  if (!v || !ctx) {
    const emptySig = 'empty';
    if (lastVarsSig === emptySig && el.firstChild) return;
    cancelVarsBatch();
    lastVarsSig = emptySig;
    el.innerHTML = `<div class="empty">${t('vars.hint')}</div>`;
    return;
  }
  if (!varList) {
    const loadSig = `load|${ctx.kind}|${varsLoading ? 1 : 0}|${varsError}`;
    if (lastVarsSig === loadSig && el.firstChild) return;
    cancelVarsBatch();
    lastVarsSig = loadSig;
    el.innerHTML = `<div class="empty">${esc(varsError || t('vars.onDemand'))}</div>
      <button type="button" data-load-vars ${varsLoading ? 'disabled' : ''}>${t(varsLoading ? 'vars.loading' : ctx.kind === 'canvas' ? 'vars.canvasFiles' : 'vars.load')}</button>`;
    return;
  }

  const varNodeIds = [];
  let fnCount = 0;
  for (let i = 0; i < v.nodes.length; i++) {
    const n = v.nodes[i];
    if (n.kind === 'var') varNodeIds.push(n.id);
    else fnCount++;
  }
  const path = pathOf(ctx), prefix = path ? path + '/' : '';
  const scopeKey = `${getViewObjId(v)}|${ctx.kind}|${path}`;
  const sameScope = scopeKey === lastVarsScopeKey;
  const lang = document.documentElement.lang || '';
  const sig = `${scopeKey}|${varsListVersion}|${varQuery}|${varMode}|${varsCollapsedRev}|${state.at}|${fnCount}|${varNodeIds.join(',')}|${lang}`;
  if (sig === lastVarsSig && el.firstChild) return;

  // 若用户从节点切回画布空白且整画布变量 DOM 缓存签名一致，直接复用已挂载子树，0ms 瞬切
  if (ctx.kind === 'canvas' && canvasVarsCache && canvasVarsCache.sig === sig) {
    cancelVarsBatch();
    lastVarsSig = sig;
    lastVarsScopeKey = scopeKey;
    el.replaceChildren(canvasVarsCache.barEl, canvasVarsCache.listEl);
    activeVarsPump = canvasVarsCache.done ? null : canvasVarsCache.pump;
    return;
  }

  cancelVarsBatch();
  lastVarsSig = sig;
  lastVarsScopeKey = scopeKey;

  const filesInView = ctx.kind === 'canvas' ? new Set(v.nodes.map((n) => n.file)) : null;
  let scope = [];
  if (ctx.kind === 'file') {
    scope = varsByFile?.get(path) || [];
  } else if (ctx.kind === 'canvas') {
    for (const f of filesInView) {
      const bucket = varsByFile?.get(f);
      if (bucket) for (let i = 0; i < bucket.length; i++) scope.push(bucket[i]);
    }
  } else if (varsByFile) {
    for (const [f, bucket] of varsByFile) {
      if (f === path || f.startsWith(prefix)) {
        for (let i = 0; i < bucket.length; i++) scope.push(bucket[i]);
      }
    }
  }
  if (!scope.length) {
    el.innerHTML = `<div class="empty">${t(varList.length ? 'vars.none' : 'vars.projectEmpty')}</div>`;
    return;
  }

  const inView = new Set(varNodeIds);
  const functions = new Set();
  for (let i = 0; i < v.nodes.length; i++) {
    const n = v.nodes[i];
    if (n.kind !== 'var') functions.add(n.id);
  }
  const isInCanvas = (peer) => functions.has(varPeerId(peer));
  const rows = scope.map((x) => {
    const checked = inView.has(x.id);
    const linked = x.writers.some(isInCanvas) || x.readers.some(isInCanvas);
    const mutable = !x.isConst && x.writers.length > 0;
    return { x, checked, linked, mutable };
  });
  const fileSet = new Set();
  for (let i = 0; i < scope.length; i++) fileSet.add(scope[i].file);
  const files = [...fileSet], multiFile = files.length > 1;
  const varPlaces = multiFile ? buildVarPlaces(files) : null;
  let checkedCount = 0;
  let mutableCount = 0;
  let linkedCount = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].checked) checkedCount++;
    if (rows[i].mutable) mutableCount++;
    if (rows[i].linked) linkedCount++;
  }
  const modes = [
    ['all', t('common.all'), rows.length],
    ['linked', t('vars.linked'), linkedCount],
    ['mutable', t('vars.mutable'), mutableCount],
    ['readonly', t('vars.readonly'), rows.length - mutableCount],
  ];

  const q = varQuery.trim().toLowerCase();
  const list = rows.filter(({ x, linked, mutable }) => {
    if (varMode === 'linked' && !linked) return false;
    if (varMode === 'mutable' && !mutable) return false;
    if (varMode === 'readonly' && mutable) return false;
    return !q || x.name.toLowerCase().includes(q) || String(x.typeText || '').toLowerCase().includes(q);
  }).sort((a, b) =>
    Number(b.checked) - Number(a.checked) ||
    Number(b.linked) - Number(a.linked) ||
    Number(b.mutable) - Number(a.mutable) ||
    a.x.file.localeCompare(b.x.file) ||
    a.x.line - b.x.line
  );

  const fileCounts = new Map();
  if (multiFile) {
    for (let i = 0; i < list.length; i++) {
      const row = list[i];
      let count = fileCounts.get(row.x.file);
      if (!count) { count = { rows: [], checked: 0 }; fileCounts.set(row.x.file, count); }
      count.rows.push(row);
      if (row.checked) count.checked++;
    }
  }
  const groupedList = multiFile ? Array.from(fileCounts.values()).flatMap((group) => group.rows) : list;

  const filterLabel = esc(t('vars.filter'));
  const barHtml = `<div class="vars-bar">
    <div class="vars-search">
      <input id="varFilter" type="search" aria-label="${filterLabel}" placeholder="${filterLabel}" value="${esc(varQuery)}">
      <span class="vars-cnt" title="${t('vars.checked')}">${checkedCount}/${scope.length}</span>
    </div>
    <div class="vars-modes">${modes.map(([mode, label, count]) =>
      `<button type="button" data-var-mode="${mode}" aria-pressed="${varMode === mode}">${label} (${count})</button>`
    ).join('')}</div>
  </div>`;

  // 小列表保持全同步一次渲染，DOM 与原有结构完全一致
  if (groupedList.length <= VARS_BATCH_THRESHOLD) {
    const parts = [];
    let lastFile = null;
    for (let i = 0; i < groupedList.length; i++) {
      const row = groupedList[i];
      const f = row.x.file;
      const folded = multiFile && collapsedFiles.has(f);
      if (multiFile && f !== lastFile) {
        if (lastFile !== null) parts.push('</div>');
        lastFile = f;
        const count = fileCounts.get(f);
        parts.push(`<div>
        <button type="button" class="var-file" data-file="${esc(f)}" title="${esc(f)}" aria-expanded="${!folded}">
          <span class="tw" aria-hidden="true">${folded ? '▶' : '▼'}</span>
          <span class="fn">${esc(varPlaces.get(f))}</span><span class="cnt">${count.checked}/${count.rows.length}</span>
        </button>`);
      }
      if (!folded) parts.push(renderVarRowHtml(row));
    }
    if (lastFile !== null) parts.push('</div>');
    if (!list.length) parts.push(`<div class="empty">${t('vars.noMatch')}</div>`);
    const scrollTop = sameScope ? (el.querySelector('.vars-list')?.scrollTop || 0) : 0;
    el.innerHTML = `${barHtml}<div class="vars-list">${parts.join('')}</div>`;
    const scroller = el.querySelector('.vars-list');
    if (scroller && scrollTop > 0) scroller.scrollTop = scrollTop;
    return;
  }

  // 超长列表：首屏同步渲染前 VARS_INITIAL_BATCH 行，其余行仅在用户滚动靠近底部时按需追加
  const prevScrollTop = sameScope ? (el.querySelector('.vars-list')?.scrollTop || 0) : 0;
  el.innerHTML = `${barHtml}<div class="vars-list"></div>`;
  const barEl = el.firstElementChild;
  const listEl = el.lastElementChild;
  let cursor = 0;
  let lastFile = null;
  let currentGroupEl = null;

  const appendChunk = (limit) => {
    const end = Math.min(groupedList.length, cursor + limit);
    let buffer = [];
    const flushGroup = () => {
      if (!buffer.length) return;
      if (currentGroupEl) currentGroupEl.insertAdjacentHTML('beforeend', buffer.join(''));
      else listEl.insertAdjacentHTML('beforeend', buffer.join(''));
      buffer = [];
    };
    while (cursor < end) {
      const row = groupedList[cursor++];
      const f = row.x.file;
      const folded = multiFile && collapsedFiles.has(f);
      if (multiFile && f !== lastFile) {
        flushGroup();
        lastFile = f;
        const count = fileCounts.get(f);
        currentGroupEl = document.createElement('div');
        currentGroupEl.innerHTML = `<button type="button" class="var-file" data-file="${esc(f)}" title="${esc(f)}" aria-expanded="${!folded}">
          <span class="tw" aria-hidden="true">${folded ? '▶' : '▼'}</span>
          <span class="fn">${esc(varPlaces.get(f))}</span><span class="cnt">${count.checked}/${count.rows.length}</span>
        </button>`;
        listEl.appendChild(currentGroupEl);
      }
      if (!folded) buffer.push(renderVarRowHtml(row));
    }
    flushGroup();
    if (cursor >= groupedList.length) {
      if (cacheEntry) cacheEntry.done = true;
      if (activeVarsPump === pump) activeVarsPump = null;
      return true;
    }
    return false;
  };

  const pump = () => {
    if (!listEl.isConnected) return;
    appendChunk(VARS_STEP_BATCH);
  };

  const cacheEntry = ctx.kind === 'canvas' ? { sig, barEl, listEl, done: false, pump } : null;
  if (cacheEntry) canvasVarsCache = cacheEntry;

  const doneNow = appendChunk(VARS_INITIAL_BATCH);
  if (prevScrollTop > 0) listEl.scrollTop = prevScrollTop;
  activeVarsPump = doneNow ? null : pump;
}

// ---------------- 文件树 ----------------

let treeData = null;
/** 当前构建配置没有编译的源文件；没有选配置时为 null。 */
let outsideBuild = null;
let treeSeq = 0;
let showEmptyFiles = false;
const emptyTreeFiles = new Set();
let visibleTreeNodes = new WeakSet();
const populateTreeFiles = new Map();

function hasVisibleContent(node) {
  return showEmptyFiles || visibleTreeNodes.has(node);
}

function visibleTreeChildren(node) {
  const rank = (child) => {
    if (child.type === 'dir') return 0;
    if (/\.c$/i.test(child.name)) return 1;
    return /\.h$/i.test(child.name) ? 3 : 2;
  };
  return (node.children || []).filter(hasVisibleContent)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

async function loadTree() {
  const seq = ++treeSeq;
  try {
    const data = await api.tree();
    if (seq !== treeSeq) return;
    treeData = data;
    emptyTreeFiles.clear();
    visibleTreeNodes = new WeakSet();
    const visit = (node) => {
      let visible = Boolean(node.functions?.length);
      if (node.type === 'file' && !visible) emptyTreeFiles.add(node.path);
      for (const child of node.children || []) if (visit(child)) visible = true;
      if (visible) visibleTreeNodes.add(node);
      return visible;
    };
    visit(treeData);
    renderTree();
    document.dispatchEvent(new CustomEvent('cg:tree-loaded', { detail: treeData }));
    const outside = window.__EXPORT ? null : await api.definitionsOutside().catch(() => null);
    if (seq !== treeSeq || !(outside?.files || outsideBuild)) return;
    outsideBuild = outside?.active ? outside : null;
    renderTree(true);
  } catch {
    if (seq !== treeSeq) return;
    document.getElementById('tree').innerHTML = `<div class="empty">${t('tree.loadFail')}</div>`;
  }
}

function renderTree(preserveExpansion = false) {
  const el = document.getElementById('tree');
  if (!el) return;
  const expanded = new Map();
  if (preserveExpansion) {
    for (const row of el.querySelectorAll('.tn[aria-expanded]')) {
      expanded.set(row.dataset.path, row.getAttribute('aria-expanded') === 'true');
    }
  }
  const scroller = el.closest('.tree-sec');
  const scrollTop = scroller?.scrollTop || 0;
  el.innerHTML = '';
  populateTreeFiles.clear();
  if (!treeData) return;
  const frag = document.createDocumentFragment();
  // 根节点就是打开的目录本身（名字由服务端给出），
  // 直接铺子节点会让人看不出这些文件属于哪个根目录
  if (treeData.name && hasVisibleContent(treeData)) {
    frag.appendChild(buildTreeNode(treeData, 0, expanded));
  } else {
    for (const child of visibleTreeChildren(treeData)) frag.appendChild(buildTreeNode(child, 0, expanded));
  }
  const hiddenEmptyCount = showEmptyFiles ? 0 : emptyTreeFiles.size;
  if (outsideBuild?.files) {
    // 没有编译的文件不在树里，不说明的话会以为工程里没有这份代码。
    const note = document.createElement('details');
    note.className = 'tree-outside';
    note.innerHTML = `<summary>${esc(t('definition.outsideFiles', { n: outsideBuild.files, config: outsideBuild.config }))}</summary>
      <button type="button" data-open-build-config>${esc(t('definition.openConfig'))}</button>
      <ul>${outsideBuild.paths.map(file => `<li>${esc(file)}</li>`).join('')}${outsideBuild.files > outsideBuild.paths.length ? '<li>…</li>' : ''}</ul>`;
    frag.appendChild(note);
  }
  if (emptyTreeFiles.size) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tree-empty-toggle';
    toggle.textContent = showEmptyFiles ? t('tree.hideEmpty') : t('tree.showEmpty', { n: hiddenEmptyCount });
    toggle.addEventListener('click', () => {
      showEmptyFiles = !showEmptyFiles;
      renderTree(true);
      el.querySelector('.tree-empty-toggle')?.focus();
    });
    frag.appendChild(toggle);
  }
  el.appendChild(frag);
  if (preserveExpansion && scroller) scroller.scrollTop = scrollTop;
}

let shownOnly = false;
const shownFilter = document.getElementById('shownFunctions');
const batchBar = document.getElementById('shownBatchBar');
const selectShown = document.getElementById('shownBatchSelect');
const removeShown = document.getElementById('shownBatchRemove');
const clearShown = document.getElementById('shownBatchClear');
const checkedFunctions = new Set();
let checkedProjectId;

/**视图切换后同步已加入数量、函数状态与当前筛选。 */
export function syncTreeSelection() {
  const shown = new Set(state.view?.nodes.map((n) => n.id) || []);
  document.querySelectorAll('#tree .tn.fn').forEach((row) => {
    row.classList.toggle('shown', shown.has(row.dataset.fnid));
  });
  document.querySelectorAll('[data-add-function]').forEach((button) => {
    const inView = shown.has(button.dataset.addFunction);
    const label = inView ? t('tree.locateManage') : t('tree.addOrOpen');
    button.textContent = inView ? t('tree.manage') : t('tree.add');
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-haspopup', 'menu');
    button.hidden = !!window.__EXPORT;
  });
  if (shownFilter) shownFilter.lastElementChild.textContent = (state.view?.nodes || []).filter((n) => n.kind !== 'var').length;
  if (shownOnly) renderShownFunctions();
}

const inCanvas = (id) => Boolean(nodeById(id));

function addFunctionButton(id, node) {
  if (id.startsWith('var::')) return '';
  const inView = inCanvas(id);
  const label = inView ? t('tree.locateManage') : t('tree.addOrOpen');
  const key = esc(id);
  return `<button type="button" class="add-function" data-add-function="${key}"${node?.line ? ` data-line="${esc(node.line)}"` : ''}${node?.variant === undefined ? '' : ` data-variant="${esc(variantCaption(node))}"`} title="${label}" aria-label="${label}" aria-haspopup="menu" aria-expanded="false" ${window.__EXPORT ? 'hidden' : ''}>${inView ? t('tree.manage') : t('tree.add')}</button>`;
}

async function removeShownFunction(id) {
  try { await hooks.removeFunction(id); }
  catch (error) { alert(error.message || t('common.removeFailed')); }
}

async function addSingleFunction(id) {
  try {
    await hooks.addFunction(id);
    // 紧接着又加入别的函数时这次请求没有返回值，但函数可能已经在画布上，以画布为准。
    if (!inCanvas(id)) throw new Error(t('tree.addRetry'));
  } catch (error) { alert(error.message || t('tree.addFailed')); }
}

async function openFunctionAlone(id) {
  try {
    const view = await (hooks.openFunctionAlone ?? hooks.loadView)(id);
    if (!view?.nodes.some((node) => node.id === id)) throw new Error(t('tree.openRetry'));
    if (view === state.view) locateNode(id);
  } catch (error) { alert(error.message || t('tree.openFailed')); }
}

function functionViewActions(id) {
  if (!inCanvas(id)) return [
    { value: 'single', label: 'functionAction.single' },
    { value: 'relations', label: 'functionAction.relationsAdd' },
    { value: 'alone', label: 'functionAction.alone' },
  ];
  return [
    { value: 'locate', label: 'functionAction.locate' },
    { value: 'relations', label: 'functionAction.relationsExpand' },
    ...(!state.at && !state.view?.comparison ? [{ value: 'remove', label: 'functionAction.remove' }] : []),
  ];
}

function handleFunctionViewAction(value, id, fromRelation = false) {
  if (value === 'locate' && inCanvas(id)) return (fromRelation ? peekNode : locateNode)(id);
  if (value === 'single') return addSingleFunction(id);
  if (value === 'alone') return openFunctionAlone(id);
  if (value === 'relations') return previewAddition({ id });
  if (value === 'up' || value === 'down') return previewAddition({ id }, { up: +(value === 'up'), down: +(value === 'down') });
  if (value === 'remove') return removeShownFunction(id);
}

function openFunctionAddMenu(button) {
  if (button.getAttribute('aria-expanded') === 'true') { hideMenu(); return; }
  const { addFunction: id, variant, line } = button.dataset;
  // 源码只给出了名字：先由用户指明是哪一份定义，再问怎么加入。
  if (id.startsWith('ext::')) return void chooseDefinition(id.slice(5), { pick: chosen => openFunctionMenu(chosen, button) });
  openFunctionMenu(id, button, { variant, line });
}

/** 标题写明是哪个文件里的函数：加入之前最后一次核对。 */
function openFunctionMenu(id, anchor, { variant, line } = {}) {
  const at = id.lastIndexOf('::'), file = id.slice(0, at).replace(/^header::/, '');
  const title = [id.slice(at + 2), variant, file && `${file}${line ? ':' + line : ''}`].filter(Boolean).join(' · ');
  // 窄窗口里打开画布会收起助手，原来的位置已不可见，改挂在搜索框下。
  if (!anchor?.getClientRects().length) anchor = els.search;
  const rect = anchor.getBoundingClientRect();
  showMenuSections(rect.left, rect.bottom + 4, title, [{ items: functionViewActions(id) }],
    (value) => handleFunctionViewAction(value, id, !!anchor.closest('#edges, #detail')), anchor);
}

/**
 * 从别处带着名字或 id 来到画布（助手里的名字、搜索回车）。已在画布上就定位；只有一份定义时直接问怎么加入，
 * 有几份时先请用户选。返回 false 表示工程里没有这个函数。
 */
let namedSeq = 0;
export async function openNamedFunction(name, anchor) {
  // 接连点了几个名字时只认最后一个，前面的回答晚到了也不能顶掉它的菜单。
  const seq = ++namedSeq;
  const open = (id, node) => (inCanvas(id) ? locateNode(id) : openFunctionMenu(id, anchor, { variant: variantCaption(node), line: node?.line }));
  const result = await api.definitions(name);
  if (seq !== namedSeq) return true;
  const found = result?.definitions || [], own = found.filter(item => !outsideActive(item.file));
  // 选定了当前车型就是一次明确的选择：只有一份属于它时不再追问。
  const [only] = found.length === 1 ? found : own.length === 1 ? own : [];
  if (only) await open(only.id, only);
  else if (found.length) await chooseDefinition(name, { pick: id => open(id, found.find(item => item.id === id)) });
  return found.length > 0;
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-add-function], [data-locate-node]');
  if (!button) return;
  event.stopPropagation();
  if (button.dataset.locateNode) {
    if (inCanvas(button.dataset.locateNode)) locateNode(button.dataset.locateNode);
  } else {
    openFunctionAddMenu(button);
  }
}, true);

/** 展开某一行的所有祖先目录（并可选展开它自己） */
function expandRow(row, includeSelf = false) {
  const open = (head) => {
    const kids = head && head.nextElementSibling;
    if (!kids || kids.tagName !== 'DIV') return;
    if (kids.style.display === 'none') kids.style.display = 'block';
    const tw = head.querySelector('.tw');
    if (tw && head.hasAttribute('aria-expanded')) {
      tw.textContent = '▾';
      head.setAttribute('aria-expanded', 'true');
    }
  };
  if (includeSelf) open(row);
  let p = row.parentElement;
  while (p && p.id !== 'tree') {
    if (p.style && p.style.display === 'none') {
      p.style.display = 'block';
      open(p.previousElementSibling);
    }
    p = p.parentElement;
  }
}

function flashRow(row) {
  row.classList.add('hl');
  setTimeout(() => row.classList.remove('hl'), 1600);
}

/**
 * 在左侧文件列里定位：展开父目录、滚动到可见、高亮一下
 * @param {'fn'|'file'|'dir'} kind
 * @param {string} id 函数 id / 文件相对路径 / 目录路径
 */
export function revealInTree(kind, id) {
  if (kind === 'file' && !showEmptyFiles && emptyTreeFiles.has(id)) {
    showEmptyFiles = true;
    renderTree(true);
  }
  let row = null;
  populateTreeFiles.get(kind === 'fn' ? (id.startsWith('header::') ? id.split('::')[1] : id.split('::')[0]) : id)?.();
  if (kind === 'fn') {
    row = document.querySelector(`#tree .tn.fn[data-fnid="${CSS.escape(id)}"]`);
  } else {
    const cls = kind === 'file' ? 'file' : 'dir';
    row = [...document.querySelectorAll(`#tree .tn.${cls}`)].find(
      (r) => r.dataset.path === (id || '')
    );
  }
  if (!row) return false;
  expandRow(row, kind === 'file'); // 定位到文件时顺手展开它下面的函数
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  flashRow(row);
  return true;
}

/** 目录/文件节点下的所有函数 id —— 定位时如果它不在视图里，用这些函数当入口 */
function collectFnIds(node) {
  const out = [];
  const walk = (n) => {
    for (const f of n.functions || []) out.push(f.id);
    for (const c of n.children || []) walk(c);
  };
  walk(node);
  return out;
}

/** 文件树右键：区分图中定位、以新入口查看，以及文件节点上手工添加函数/变量。 */
function openTreeMenu(ev, kind, payload) {
  ev.preventDefault();
  ev.stopPropagation();
  const editable = !window.__EXPORT && !state.at && !state.view?.comparison;
  const sections = [];
  const items = [];
  if (kind === 'fn') {
    if (!payload.manual) {
      items.push({ value: 'expand', label: 'expand.menu' });
      items.push({ value: 'dataflow', label: 'menu.dataflow' });
      if (!state.view?.comparison) items.push({ value: 'callOrder', label: 'callOrder.find' });
    }
    items.push(...functionViewActions(payload.id).filter(({ value }) => !window.__EXPORT || value === 'locate'));
    if (items.length) sections.push({ items });
    if (payload.manual && editable) {
      sections.push({ id: 'manualDel', items: [{ value: 'deleteManual', label: 'manual.deleteFn' }] });
    }
  } else {
    if (kind === 'file' && editable) {
      sections.push({
        id: 'manualAdd',
        label: 'manual.menuSection',
        items: [
          { value: 'addFn', label: 'manual.addFn' },
          { value: 'addVar', label: 'manual.addVar' },
        ],
      });
    }
    const boxes = kind === 'file' ? state.view?.groups : state.view?.containers;
    if (frameOf(boxes, payload.id)) items.push({ value: 'locate', label: t('common.locateCanvas') });
    else if (!window.__EXPORT && payload.fnIds?.length) items.push({ value: 'alone', label: t('common.openAlone') });
    if (items.length) sections.push({ items });
  }
  if (!window.__EXPORT) sections.push({ items: [{ value: 'askAi', label: 'ai.ask' }] });
  if (!sections.length) return;
  showMenuSections(
    ev.clientX,
    ev.clientY,
    payload.label,
    sections,
    async (v) => {
      if (v === 'askAi') return askAi(kind === 'fn'
        ? nodeAiDetail(nodeById(payload.id) || payload.node)
        : fileAiDetail(payload.id, kind, payload.label));
      if (v === 'addFn') return openManualNodeDialog({ file: payload.id, kind: 'fn' });
      if (v === 'addVar') return openManualNodeDialog({ file: payload.id, kind: 'var' });
      if (v === 'deleteManual') return removeManualNodePermanently({ id: payload.id, name: payload.label });
      if (v === 'expand') return showExpansion({ id: payload.id, name: payload.label });
      if (v === 'dataflow') return analyseDataflow(payload.id);
      if (v === 'callOrder') return findCallOrder(payload.id);
      if (kind === 'fn') return handleFunctionViewAction(v, payload.id);
      if (await locateBox(kind, payload.id, v === 'alone' ? payload.fnIds : [])) {
        renderVars();
        publishAiSelection(fileAiDetail(payload.id, kind, payload.label));
      }
    }
  );
}

function buildTreeNode(node, depth, expanded = new Map()) {
  const wrap = document.createElement('div');
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'tn ' + node.type;
  row.dataset.path = node.path == null ? '' : node.path;
  row.style.paddingInlineStart = `min(${depth * 8 + 4}px, 28%)`;

  const children = visibleTreeChildren(node);
  const count = node.functions?.length || 0;
  const hasKids = children.length > 0 || count > 0;
  const isExpanded = hasKids && (expanded.get(node.path) ?? (node.type === 'dir'));
  if (hasKids) row.setAttribute('aria-expanded', String(isExpanded));
  const tw = document.createElement('span');
  tw.className = 'tw';
  tw.textContent = hasKids ? (isExpanded ? '▾' : '▸') : '';
  row.appendChild(tw);

  const nm = document.createElement('span');
  nm.className = 'nm';
  if (node.type === 'dir' && variantsOfFile(node.path).includes(node.name)) nm.innerHTML = variantTag({ variant: node.name });
  else nm.textContent = node.name;
  nm.title = node.path || node.name;
  row.appendChild(nm);
  if (node.type === 'file') {
    const badge = document.createElement('span');
    badge.className = 'tree-fn-count';
    badge.textContent = count;
    badge.title = t('tree.functionCount', { n: count });
    row.appendChild(badge);
  }
  wrap.appendChild(row);

  const kids = document.createElement('div');
  kids.style.display = isExpanded ? 'block' : 'none';
  for (const child of children) kids.appendChild(buildTreeNode(child, depth + 1, expanded));
  let populated = false;
  const populateFunctions = () => {
    if (populated) return;
    populated = true;
    const shown = new Set(state.view?.nodes.map(node => node.id));
    for (const f of node.functions || []) {
      const fr = document.createElement('div');
      fr.className = 'tn fn';
      fr.dataset.fnid = f.id;
      fr.style.paddingInlineStart = `min(${(depth + 1) * 8 + 18}px, 32%)`;
      const lab = document.createElement('span');
      lab.className = 'nm';
      lab.textContent = f.name;
      lab.title = f.manual ? `${node.path} · ${t('node.manualFn')}` : `${node.path}:${f.line}`;
      fr.appendChild(lab);
      fr.insertAdjacentHTML('beforeend', addFunctionButton(f.id, { ...f, file: node.path }) + sourceButton({ ...f, file: node.path }, true));
      fr.classList.toggle('shown', shown.has(f.id));
      const treeFn = { ...f, file: node.path };
      fr.addEventListener('click', () => {
        if (!inCanvas(f.id)) publishAiSelection(nodeAiDetail(treeFn));
        searchPick(f.id, fr.querySelector('[data-add-function]'));
      });
      fr.addEventListener('contextmenu', (ev) =>
        openTreeMenu(ev, 'fn', { id: f.id, label: f.name, manual: !!f.manual, node: treeFn })
      );
      kids.appendChild(fr);
    }
  };
  if (count) {
    populateTreeFiles.set(node.path, populateFunctions);
    if (isExpanded) populateFunctions();
  }
  wrap.appendChild(kids);

  // 文件 / 目录行右键：定位到该文件或该目录
  const kind = node.type === 'file' ? 'file' : 'dir';
  row.addEventListener('contextmenu', (ev) =>
    openTreeMenu(ev, kind, {
      id: node.path,
      label: node.name,
      fnIds: collectFnIds(node),
    })
  );

  row.addEventListener('click', (ev) => {
    if (ev.target.tagName === 'INPUT') return;
    publishAiSelection(fileAiDetail(node.path, kind, node.name));
    if (!hasKids) return;
    const open = kids.style.display !== 'none';
    if (!open) populateFunctions();
    kids.style.display = open ? 'none' : 'block';
    tw.textContent = open ? '▸' : '▾';
    row.setAttribute('aria-expanded', String(!open));
  });

  return wrap;
}

let searchTimer;
/** 当前列出的结果，回车时据此判断第一个名字是否有几份定义 */
let resultList = [];
/** 这些结果对应的查询词。刚键入、结果还没跟上时，回车不能作用在旧结果上。 */
let resultQuery = '';
els.search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchSeq++;
  syncSearchMode();
  hideMenu();
  if (shownOnly) { runSearch(); return; }
  searchTimer = setTimeout(runSearch, 140);
});

/** 搜索请求序号：快速输入时只认最后一次，避免慢响应覆盖新结果 */
let searchSeq = 0;

shownFilter?.addEventListener('click', () => {
  shownOnly = !shownOnly;
  if (!shownOnly) checkedFunctions.clear();
  shownFilter.setAttribute('aria-pressed', String(shownOnly));
  hideMenu();
  runSearch();
});

/** 同名函数逐行保留名称和完整路径，缩进提示属于同组。 */
function renderFunctionResults(list, { batch = false, total = list.length } = {}) {
  resultList = list;
  resultQuery = els.search.value.trim();
  els.results.innerHTML = (list.length ? list.map((f, i) => {
    const same = i > 0 && f.variant !== undefined && list[i - 1].variant !== undefined && list[i - 1].name === f.name;
    const name = esc(f.displayName || f.name);
    const place = esc((f.file || '') + ':' + (f.line ?? ''));
    const counts = Number.isInteger(f.inCount) ? `<small class="search-counts">↑${f.inCount} ↓${f.outCount}</small>` : '';
    return `<li data-id="${esc(f.id)}" class="${[same && 'same-name', outsideActive(f.file) && 'outside'].filter(Boolean).join(' ')}" title="${esc(`${f.file || ''}:${f.line || ''}\n${t('search.itemHint')}`)}">
    <div class="search-summary">
      ${batch ? `<input type="checkbox" data-batch-function aria-label="${esc(t('tree.selectFunction', { name: [f.displayName || f.name, variantCaption(f)].filter(Boolean).join(' · ') }))}"
        ${checkedFunctions.has(f.id) ? 'checked' : ''}>` : ''}
      <div class="fn">${name}</div>${variantTag(f)}${sourceButton(f, true)}${addFunctionButton(f.id, f)}</div>
    <div class="meta">${place}${counts}</div>
    </li>`;
  }).join('') : `<li class="empty">${shownOnly ? t('tree.noShownMatch') : t('empty.noMatch')}</li>`) + searchNotes(list, total);
}

/** 结果之外还有什么、为什么没列出、怎样看到：条数上限、「仅看已加入」和构建配置都不能悄悄藏掉函数。 */
function searchNotes(list, total) {
  const query = els.search.value.trim();
  if (shownOnly) return query ? `<li class="search-note"><button type="button" data-search-all>${esc(t('search.wholeProject'))}</button></li>` : '';
  return (total > list.length ? `<li class="search-note">${esc(t('search.more', { n: list.length, total }))} <button type="button" data-search-rest>${esc(t('search.showRest'))}</button></li>` : '') +
    (query && outsideBuild?.files ? `<li class="search-note" data-outside>${esc(t('definition.outsideFiles', { n: outsideBuild.files, config: outsideBuild.config }))}
      <button type="button" data-search-outside>${esc(t('search.outside', { name: query }))}</button></li>` : '');
}

async function searchOutside(note) {
  const query = els.search.value.trim(), my = searchSeq;
  note.textContent = t('expand.loading');
  const found = await api.definitionsOutside(query).catch(error => ({ error: error.message }));
  if (my !== searchSeq || !note.isConnected) return;
  note.innerHTML = found.total ? outsideHtml(found) : esc(found.error || t('definition.outsideNone', { name: query, config: found.config || '' }));
}

function syncBatchControls() {
  if (!batchBar || batchBar.hidden) return;
  const checks = [...els.results.querySelectorAll('[data-batch-function]')];
  const allChecked = checks.length > 0 && checks.every((check) => check.checked);
  selectShown.disabled = !checks.length;
  selectShown.setAttribute('aria-pressed', String(allChecked));
  removeShown.disabled = !checkedFunctions.size;
  removeShown.textContent = t('tree.removeChecked', { n: checkedFunctions.size });
  clearShown.disabled = !state.view?.nodes.length;
}

function renderShownFunctions() {
  const q = els.search.value.trim().toLowerCase();
  const nodes = (state.view?.nodes || []).filter((n) => n.kind !== 'var');
  const batch = !!batchBar && !window.__EXPORT && !state.at && !state.view?.comparison;
  if (!batch || state.view?.projectId !== checkedProjectId) checkedFunctions.clear();
  checkedProjectId = state.view?.projectId;
  const ids = new Set(nodes.map((n) => n.id));
  for (const id of checkedFunctions) if (!ids.has(id)) checkedFunctions.delete(id);
  if (batchBar) batchBar.hidden = !batch;
  renderFunctionResults(nodes.filter((n) => !q || `${n.name} ${n.displayName || ''} ${n.file || ''}`.toLowerCase().includes(q)), { batch });
  syncBatchControls();
}

selectShown?.addEventListener('click', () => {
  const checked = selectShown.getAttribute('aria-pressed') !== 'true';
  for (const check of els.results.querySelectorAll('[data-batch-function]')) {
    const id = check.closest('li').dataset.id;
    check.checked = checked;
    if (checked) checkedFunctions.add(id);
    else checkedFunctions.delete(id);
  }
  syncBatchControls();
});
removeShown?.addEventListener('click', () => {
  hooks.removeFunctions([...checkedFunctions]).catch((error) => alert(error.message || t('common.removeFailed')));
});
clearShown?.addEventListener('click', () => {
  hooks.clearCanvas().catch((error) => alert(error.message || t('common.removeFailed')));
});
els.results.addEventListener('change', (e) => {
  if (!e.target.matches('[data-batch-function]')) return;
  const id = e.target.closest('li').dataset.id;
  if (e.target.checked) checkedFunctions.add(id);
  else checkedFunctions.delete(id);
  syncBatchControls();
});

function syncSearchMode() {
  const searching = !!els.search.value.trim();
  const tree = document.getElementById('tree');
  if (tree) tree.hidden = searching || shownOnly;
  els.results.hidden = !searching && !shownOnly;
  if (batchBar && !shownOnly) batchBar.hidden = true;
  const section = els.results.closest('.tree-sec');
  if (section) {
    section.scrollTop = 0;
    section.querySelector('h3').textContent = shownOnly ? t('tree.shownFunctions') : searching ? t('panel.results') : t('panel.files');
  }
}

async function runSearch({ all = false } = {}) {
  const my = ++searchSeq;
  const q = els.search.value.trim();
  syncSearchMode();
  if (shownOnly) { renderShownFunctions(); return; }
  if (!q) {
    els.results.innerHTML = '';
    return;
  }
  const { list, total } = await api.search(q, { all });
  if (my !== searchSeq) return; // 已经有更新的搜索，丢弃这次的结果
  renderFunctionResults(list, { total });
}

/** 点击名称只定位或选择添加方式，不隐式展开和替换画布。 */
function searchPick(id, button) {
  if (inCanvas(id)) return locateNode(id);
  if (button && !window.__EXPORT) openFunctionAddMenu(button);
}

els.results.addEventListener('click', (e) => {
  if (e.target.matches('[data-batch-function]')) return;
  if (e.target.closest('[data-search-rest]')) return void runSearch({ all: true });
  if (e.target.closest('[data-search-all]')) return void shownFilter.click();
  if (e.target.closest('[data-search-outside]')) return void searchOutside(e.target.closest('li'));
  const li = e.target.closest('li[data-id]');
  if (!li) return;
  searchPick(li.dataset.id, li.querySelector('[data-add-function]'));
});

els.search.addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  // 菜单一打开焦点就在第一项上，不拦下的话同一次回车会接着按下它，还没看到选项就已经加入。
  e.preventDefault();
  const query = els.search.value.trim();
  if (query !== resultQuery) {
    clearTimeout(searchTimer);
    await runSearch();
    if (els.search.value.trim() !== query || resultQuery !== query) return;
  }
  const first = els.results.querySelector('li[data-id]');
  if (!first) return;
  // 第一个名字有几份定义时，回车不替用户挑排在最前的那一份，不论有没有识别出车型，也不论是不是只看已加入的。
  const [top] = resultList;
  if (shownOnly ? resultList.filter(item => item.name === top.name).length > 1 : top.namesakes > 1) void openNamedFunction(resultList[0].name, els.search);
  else searchPick(first.dataset.id, first.querySelector('[data-add-function]'));
});

/**
 * 节点详情 / 调用关系只对函数节点有意义：
 * 点文件框、目录层级、变量节点时直接收起来，免得留两块空面板
 */
function syncDetailSections(isFn) {
  if (els.secDetail) els.secDetail.style.display = isFn ? '' : 'none';
  if (els.secEdges) els.secEdges.style.display = isFn ? '' : 'none';
}

/**
 * 详情请求序号：快速点 A→B 时，A 的慢响应不能覆盖 B 的面板
 * （否则面板显示 A 的内容却标在 B 上，或把备注写到已经切换掉的节点）
 */
let detailSeq = 0;
let lastDetailKey = '';

const impactRoles = {
  added: ['added', 'compare.version.added'],
  deleted: ['deleted', 'compare.version.deleted'],
  modified: ['direct', 'compare.role.direct'],
  direct_change: ['direct', 'compare.role.direct'],
  macro_lsb_impact: ['impact', 'compare.role.macro'],
  period_impact: ['period', 'compare.role.period'],
  dataflow_impact: ['impact', 'compare.role.data'],
  caller_impact: ['impact', 'compare.role.caller'],
  callee_context: ['context', 'compare.role.callee'],
};

function impactRoleBadge(node) {
  const automaticRole = node.impactRole === 'direct_change' && node.statusSource === 'manual' ? null : impactRoles[node.impactRole];
  const [style, label] = impactRoles[node.change] || (node.macroImpact && impactRoles.macro_lsb_impact) ||
    (node.periodImpact && impactRoles.period_impact) || automaticRole || (node.context && impactRoles.callee_context) ||
    (node.impact ? ['impact', 'compare.role.affected'] : ['existing', 'status.existing']);
  return `<span class="compare-badge ${style}" title="${esc(t('compare.role.title'))}">${t(label)}</span>`;
}

function compactDetailText(value) {
  const chars = Array.from(value.replace(/\s+/g, ' ').trim());
  return chars.length > 48 ? chars.slice(0, 47).join('') + '…' : chars.join('');
}

function rootChangePoints(node, rootPoints) {
  if (!rootPoints.length) return '';
  const value = (v) => (Array.isArray(v) ? v.join(' / ') : String(v ?? '')) || '—';
  return `<div class="detail-meta"><b>${t('compare.relatedPoints')}</b></div><div class="compare-points">${rootPoints.map((point) => {
    const sourceId = point.sourceId || (point.kind === 'period' ? point.id.replace(/^period::/, '') : point.id);
    const source = inCanvas(sourceId) ? sourceId : point.kind === 'macro_lsb'
      ? state.view?.nodes.find((n) => n.headerSymbol && n.name === point.name && n.file === point.file)?.id : null;
    const affected = point.affectedIds?.find((id) => id !== node.id && inCanvas(id)) || node.id;
    const target = source || affected;
    const before = value(point.beforeValue);
    const after = value(point.afterValue);
    const hasDiff = point.beforeValue != null || point.afterValue != null;
    const diff = hasDiff ? `${compactDetailText(before)} → ${compactDetailText(after)}` : '';
    const summary = compactDetailText(String(point.summary ?? ''));
    const description = point.kind === 'function' ? summary || diff : diff || summary;
    const action = source ? t('compare.point.locate') : t('compare.point.locateAffected');
    const title = [action, point.file, point.summary, hasDiff ? `${before} → ${after}` : ''].filter(Boolean).join('\n');
    return `<button type="button" class="compare-point" data-locate-node="${esc(target)}" title="${esc(title)}"><b>${esc(point.name || point.id)}</b>${description ? ` <span>${esc(description)}</span>` : ''}</button>`;
  }).join('')}</div>`;
}

function comparisonDetail(node, points) {
  const location = (side) => {
    const values = node.locations?.[side];
    const rows = (Array.isArray(values) ? values : values ? [values] : []).map((v) =>
      `${v.file || ''}${v.line ? `:${v.line}` : ''}`
    ).filter(Boolean);
    return rows.join(' · ');
  };
  const before = location('before');
  const after = location('after');
  const locations = before === after ? (before ? [before] : []) : [
    `${t('compare.locationBefore')}: ${before || '—'}`,
    `${t('compare.locationAfter')}: ${after || '—'}`,
  ];
  const ids = new Set(node.impactChainIds);
  const rootPoints = (points || []).filter((point) => ids.has(point.id));
  const reasons = (Array.isArray(node.reasons) ? node.reasons : [node.reasons]).filter(Boolean);
  const reasonText = reasons.map((reason) =>
    typeof reason === 'object' ? reason.reason || reason.text || reason.name || JSON.stringify(reason) : reason
  ).map(esc).join(' · ');
  const count = rootPoints.length + reasons.length + locations.length;
  const period = periodCaption(node);
  return `<div class="detail-meta">${impactRoleBadge(node)}
    ${period.includes('→') ? `<span class="compare-badge period" title="${esc(t('compare.role.period'))}">${esc(period)}</span>` : ''}
    </div>
    ${count ? `<details class="period-detail">
      <summary><span class="period-summary-label">${t('compare.reasons')}</span><span class="period-summary-rate">(${count})</span></summary>
      <div class="period-detail-body">
        ${rootChangePoints(node, rootPoints)}
        ${reasonText ? `<div class="detail-meta">${reasonText}</div>` : ''}
        ${locations.map((line) => `<div class="detail-meta">${esc(line)}</div>`).join('')}
      </div>
    </details>` : ''}`;
}

function showEdgeDetails(edge) {
  const change = edge && callCountChange(edge);
  if (!change) return false;
  const [before, after] = change;
  const name = (id) => state.view.nodes.find((n) => n.id === id)?.name || id;
  if (els.secDetail) els.secDetail.style.display = '';
  els.detail.innerHTML = `<div class="detail-title">${esc(edgeCaption(edge, name))}</div>
    <div class="detail-meta"><b>${t('compare.callsChanged', { before, after })}</b></div>`;
  els.edges.innerHTML = '';
  return true;
}

function compactRateText(c) {
  const rate = formatPeriod(c.us).replace(' ', '');
  return [c.kind === 'isr' && 'ISR', rate].filter(Boolean).join('·') || t('period.unknown');
}

function periodDetail(node) {
  if (node.kind === 'var') {
    const cross = node.crossPeriod;
    if (!cross) return '';
    const rates = values => values.map(formatPeriod).join(' / ') || 'ISR';
    const badge = nodePeriodBadge(node);
    return `<details class="period-detail">
      <summary title="${esc(t('period.triggers'))}"><span class="period-summary-label">${t('period.summary')}</span><span class="period-summary-val">${esc(badge?.text || rates(cross.writerUs))}</span></summary>
      <div class="period-detail-body">
        <div>${t('period.writers', { period: rates(cross.writerUs) })}</div>
        <div>${t('period.readers', { period: rates(cross.readerUs) })}</div>
        ${cross.hasIsr ? `<div class="detail-meta">${t('period.isrContext')}</div>` : ''}
        <div class="period-warning ${cross.protected ? 'guarded' : ''}">${cross.protected ? t('period.guarded') : t('period.hazard')}</div>
      </div>
    </details>`;
  }
  const periods = node.taskPeriods?.length ? node.taskPeriods : node.previousTaskPeriods;
  if (!periods?.length) return '';
  const first = periods[0];
  const firstName = first.task?.split('::').at(-1) || '';
  const firstRate = compactRateText(first);
  const extra = periods.length > 1 ? ` +${periods.length - 1}` : '';
  const fullSummary = `${firstName ? `${firstName} (${firstRate})` : firstRate}${extra}`;
  const rateBadge = firstName ? `(${firstRate})${extra}` : `${firstRate}${extra}`;
  return `<details class="period-detail">
    <summary title="${esc(`${t('period.triggers')}：${fullSummary}`)}"><span class="period-summary-label">${t('period.summary')}</span>${firstName ? `<span class="period-summary-task">${esc(firstName)}</span>` : ''}<span class="period-summary-rate">${esc(rateBadge)}</span></summary>
    <div class="period-detail-body">
      ${node.multiRate ? `<div class="period-multi">${t('period.multiRate')}</div>` : ''}
      <ul>${periods.map(c => {
        const evidence = c.dividers?.map(d => t('period.divider', {
          counter: d.counter, divider: d.divider, location: `${d.file}:${d.line}`,
        })) || [];
        const source = c.source || evidence[0] || '';
        const sourceTitle = [c.source, ...evidence].filter(Boolean).join('\n');
        return `<li><strong title="${esc(c.task || '')}">${esc(c.task?.split('::').at(-1) || '')}</strong> · ${esc(compactRateText(c))}
          ${source ? `<small title="${esc(sourceTitle)}">${esc(compactDetailText(source))}</small>` : ''}</li>`;
      }).join('')}</ul>
    </div>
  </details>`;
}

const EDGES_BATCH_THRESHOLD = 80;
const EDGES_INITIAL_BATCH = 40;
const EDGES_STEP_BATCH = 60;
let activeEdgesPump = null;
let edgesScrollBound = false;

function bindEdgesScroll() {
  if (edgesScrollBound) return;
  const scroller = els.edges?.closest('#right');
  if (!scroller) return;
  edgesScrollBound = true;
  scroller.addEventListener('scroll', () => {
    if (activeEdgesPump) activeEdgesPump();
  }, { passive: true });
}

async function renderDetail(id, boxDetail = null, { notifySelection = true } = {}) {
  clearDataflow();
  state.hoverRelation = null;
  const target = id ? nodeById(id) : null;
  const isFn = !!target && target.kind !== 'var';
  const comparison = state.compareInfo?.active ? state.compareInfo : state.view?.comparison;
  const boxKey = boxDetail ? `${boxDetail.kind || ''}:${boxDetail.id || boxDetail.path || ''}` : '';
  const detailKey = [
    getViewObjId(state.view), id || '', boxKey, comparison?.id || '', state.at,
    state.view?.nodes?.length || 0, state.view?.edges?.length || 0,
    target?.change || '', target?.name || '', target?.displayName || '', target?.nameModeOverride || '',
    state.selectedEdge ? edgeKey(state.selectedEdge) : '',
  ].join('|');
  // 对同一节点/空白态重复调用且相关状态未变时直接跳过重写
  if (!boxDetail && detailKey === lastDetailKey && (isFn || !target ? true : Boolean(els.detail.firstChild))) {
    if (notifySelection && (target || !state.selectedEdge)) publishAiSelection(target ? nodeAiDetail(target) : boxDetail);
    return;
  }
  activeEdgesPump = null;
  const my = ++detailSeq;
  if (notifySelection && (target || !state.selectedEdge)) publishAiSelection(target ? nodeAiDetail(target) : boxDetail);
  syncDetailSections(isFn);
  if (!target && comparison && showEdgeDetails(state.selectedEdge)) { lastDetailKey = detailKey; return; }
  const askAiButton = target && !window.__EXPORT
    ? `<button class="flowchart-detail" type="button" data-node-ask-ai="${esc(target.id)}">${t('ai.ask')}</button>`
    : '';
  // 通过场景索引 O(deg) 获取目标节点的关联边，避免全图扫描
  const ownEdges = target && state.view ? (sceneOf(state.view, false)?.edgesOf(id) || []) : [];
  const dataEdges = target ? ownEdges.filter((e) => isDataEdge(e) && (e.from === id || e.to === id)) : [];
  const dataDir = (e) => {
    const dir = edgeDirection(e);
    if (dir === 'both') return 'both';
    if (dir === 'unknown') return '';
    return (dir === 'forward') === (e.from === id) ? 'out' : 'in';
  };
  const dataRows = dataEdges.map(e => {
    const peerId = e.from === id ? e.to : e.from;
    const peerNode = nodeById(peerId);
    const dir = dataDir(e);
    const inView = Boolean(peerNode);
    const fullCaption = edgeCaption(e, nodeId => { const nd = nodeById(nodeId); return nd?.displayName || nd?.name || nodeId; });
    // 用字说出读写，不让人猜 ↔ 和 ←。
    const verb = dir === 'both' ? 'df.verb.both' : (dir === 'out') === (e.from === id) ? 'df.verb.write' : 'df.verb.read';
    const caption = dir ? '' : edgeCaption(e, nodeId => { const nd = nodeById(nodeId); return compactDetailText((nd?.displayName || nd?.name || nodeId).split('::').at(-1)); });
    const peerLabel = (peerNode?.displayName || peerNode?.name || peerId).split('::').at(-1);
    const words = `<b class="rel-dir ${dir === 'both' ? 'both' : dir}">${dir === 'both' ? '↔' : dir === 'in' ? '←' : '→'}</b> ${esc(e.from === id ? t(verb) : '')} ${esc(compactDetailText(peerLabel))} ${esc(e.from === id ? '' : t(verb))}`;
    return `<div class="df-dir-item call-relation${inView ? ' in-view' : ''}" data-peer-id="${esc(peerId)}" data-edge-key="${esc(edgeKey(e))}"${dir ? ` data-rel-dir="${dir}"` : ''}${inView ? ` title="${esc(t('common.locateClick'))}"` : ''}><span title="${esc(fullCaption)}">${variantTag(peerNode)}${dir ? words : esc(caption)}</span>${addFunctionButton(peerId, peerNode)}</div>`;
  }).join('');
  const dataDirections = dataEdges.length > 4 ? `<details class="period-detail" open>
    <summary><span class="period-summary-label">${t('node.rwDirections')}</span><span class="period-summary-rate">(${dataEdges.length})</span></summary>
    <div class="period-detail-body detail-directions">${dataRows}</div>
  </details>` : dataRows ? `<div class="detail-directions"><b>${t('node.rwDirections')}</b>${dataRows}</div>` : '';
  if (target?.kind === 'var') {
    if (els.secDetail) els.secDetail.style.display = '';
    if (els.secEdges) els.secEdges.style.display = 'none';
    els.detail.innerHTML = `<div class="detail-title">${nameHtml(target.name, target)}</div>
      <div class="detail-meta">${target.manual ? `${esc(target.file || '')} · ${t('node.manualVar')}${target.typeText ? ' · ' + esc(target.typeText) : ''}` : sourceLink(target.file, target.line, `${target.file || ''}:${target.line || ''}`)}</div>
      ${askAiButton}
      ${comparison ? comparisonDetail(target, comparison.changePoints ?? state.view?.comparison?.changePoints) : ''}
      ${dataDirections}
      ${statusControl(target)}
      ${periodDetail(target)}
      `;
    bindStatusControl(els.detail, target);
    els.edges.innerHTML = '';
    lastDetailKey = detailKey;
    return;
  }
  if (!isFn) {
    if (els.detail.firstChild) els.detail.innerHTML = '';
    if (els.edges.firstChild) els.edges.innerHTML = '';
    lastDetailKey = detailKey;
    return;
  }
  if (!id) {
    els.detail.innerHTML = `<div class="empty">${t('empty.detail')}</div>`;
    els.edges.innerHTML = `<div class="empty">${t('empty.edges')}</div>`;
    lastDetailKey = detailKey;
    return;
  }
  const d = await api.node(id);
  if (my !== detailSeq) return; // 已经切到别的节点，丢弃这次的结果
  if (d.error) return;
  lastDetailKey = detailKey;
  const n = comparison ? { ...d.node, ...target } : d.node;

  els.detail.innerHTML = `
    <div class="detail-title">${nameHtml(target.displayName || n.name, target.variant === undefined ? n : target)}</div>
    <div class="detail-meta">${n.manual ? `${esc(n.file)} · ${t('node.manualFn')}` : n.external ? `${esc(n.file)}:${n.line}` : sourceLink(n.file, n.line, `${n.file}:${n.line}`)}${n.isStatic ? ' · ' + t('node.static') : ''}${n.external ? ' · ' + t('node.externalTag') : ''}</div>
    ${d.node.namesakes > 1 && !window.__EXPORT ? `<button class="flowchart-detail" type="button" data-node-namesakes>${esc(t('definition.others', { n: d.node.namesakes - 1 }))}</button>` : ''}
    ${comparison?.git && !n.external && !n.manual && !n.headerSymbol && !window.__EXPORT ? `<button class="flowchart-detail" type="button" data-node-dataflow>${t('df.openAccesses')}</button>` : ''}
    ${canOpenFlowchart(n) ? `<button class="flowchart-detail" type="button" data-node-flowchart>${t('flowchart.menu')}</button>` : ''}
    ${askAiButton}
    ${comparison ? comparisonDetail(n, comparison.changePoints ?? state.view?.comparison?.changePoints ?? d.changePoints) : ''}
    ${dataDirections}
    ${statusControl(target)}
    ${n.headerSymbol ? `<div class="detail-meta">#define ${esc(n.name)}${Array.isArray(n.macroParams) ? '(' + esc(n.macroParams.join(', ')) + ')' : ''} ${esc(n.raw)}</div>
      <label>${t('name.title')} <select data-node-name ${state.at > 0 || state.view?.comparison ? 'disabled' : ''}>
        <option value="default" ${!target.nameModeOverride ? 'selected' : ''}>${t('name.default')}（${t(target.nameMode === 'target' ? 'name.target' : 'name.alias')}）</option>
        <option value="alias" ${target.nameModeOverride === 'alias' ? 'selected' : ''}>${t('name.alias')}: ${esc(n.name)}</option>
        <option value="target" ${target.nameModeOverride === 'target' ? 'selected' : ''}>${t('name.target')}: ${esc(n.targetNames.join(' / '))}</option>
      </select></label>` : ''}
    ${periodDetail(target)}
  `;
  els.detail.querySelector('[data-node-name]')?.addEventListener('change', (ev) => setNodeName(target, ev.target.value));
  els.detail.querySelector('[data-node-dataflow]')?.addEventListener('click', (ev) => analyseDataflow(id, ev.currentTarget));
  els.detail.querySelector('[data-node-flowchart]')?.addEventListener('click', () => openFlowchart(id));
  els.detail.querySelector('[data-node-namesakes]')?.addEventListener('click', (ev) => {
    const anchor = ev.currentTarget;
    void chooseDefinition(n.name, { pick: chosen => (inCanvas(chosen) ? locateNode(chosen) : openFunctionMenu(chosen, anchor)) });
  });
  bindStatusControl(els.detail, target);

  const inE = (d.inEdges || []).filter(e => !isDataEdge(e));
  const outE = (d.outEdges || []).filter(e => !isDataEdge(e));
  if (!state.at && !comparison && !window.__EXPORT && !n.external) {
    const actions = document.createElement('div');
    actions.className = 'quick-actions';
    for (const [direction, edges, key] of [['up', inE, 'from'], ['down', outE, 'to']]) {
      const targets = new Set(edges.map(e => e[key]));
      const missing = [...targets].filter(peer => !nodeById(peer)).length;
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.quick = direction;
      button.textContent = t('quick.' + direction) + ' ' + (missing ? '+' + missing : targets.size);
      button.title = t(missing ? 'quick.count' : 'quick.allShown', { n: missing });
      button.disabled = !targets.size;
      button.addEventListener('click', () => {
        if (missing) return handleFunctionViewAction(direction, id);
        const dir = direction === 'up' ? 'in' : 'out';
        els.edges.querySelector('.call-group-heading.' + dir)?.scrollIntoView({ block: 'nearest' });
        let animCount = 0;
        for (const row of els.edges.querySelectorAll('[data-rel-dir="' + dir + '"]')) {
          if (++animCount > 40) break;
          row.animate([{ backgroundColor: '#CFE5FB' }, { backgroundColor: 'transparent' }], 1600);
        }
      });
      actions.appendChild(button);
    }
    const flow = document.createElement('button');
    flow.type = 'button';
    flow.textContent = t('quick.flow');
    flow.addEventListener('click', () => analyseDataflow(id, flow));
    actions.appendChild(flow);
    els.detail.querySelector('.detail-meta')?.after(actions);
  }
  const callsByPeer = new Map();
  for (const edge of ownEdges) {
    if (isDataEdge(edge) || (edge.from !== id && edge.to !== id)) continue;
    const peer = edge.from === id ? edge.to : edge.from;
    if (!callsByPeer.has(peer)) callsByPeer.set(peer, []);
    callsByPeer.get(peer).push(edge);
  }
  const item = (e, dir) => {
    const other = dir === 'in' ? e.from : e.to;
    const nm = e.callee || other.split('::')[1] || other;
    const inView = Boolean(nodeById(other));
    let chip = '';
    if (e.kind === 'macro') chip = `<span class="chip macro">${t('edge.chipMacro')}${e.via ? ':' + esc(e.via) : ''}</span>`;
    else if (e.kind === 'fnptr') chip = `<span class="chip fnptr">${t('edge.chipFnptr')}${e.via ? ':' + esc(e.via) : ''}</span>`;
    else if (e.kind === 'manual') chip = `<span class="chip manual">${t('edge.chipManual')}</span>`;
    const cond = e.cond ? `<span class="chip">${esc(e.cond)}</span>` : '';
    const status = e.change && e.change !== 'existing' ? ` · ${statusLabel(e.change)}` : '';
    const arrow = `<span class="rel-dir ${dir}">${dir === 'in' ? '←' : '→'}</span> `;
    const route = visibleCallEdge(e, callsByPeer.get(other) || []);
    if (route) for (const key of edgeBadgeKeys(route)) chip += `<span class="chip">${esc(t(key))}</span>`;
    const file = e.file || (dir === 'out' ? n.file : nodeById(other)?.file);
    const outside = outsideActive(e.peer?.file || other.split('::')[0]) ? ' outside' : '';
    if (e.absentIn) chip += `<span class="chip" title="${esc(t('definition.absentHint'))}">${esc(absentText(e.absentIn))}</span>`;
    if (e.setAside) chip += `<button type="button" class="chip" data-choose-name="${esc(nm)}" title="${esc(t('definition.asideHint'))}">${esc(asideText(e.setAside))}</button>`;
    if (e.ambiguous) chip += `<span class="chip" title="${esc(t('definition.ambiguousHint'))}">${esc(t('definition.ambiguous'))}</span>`;
    else if (other.startsWith('ext::') && e.peer?.namesakes) chip += `<span class="chip">${esc(t('definition.count', { n: e.peer.namesakes }))}</span>`;
    const place = namesakePlace(e.peer);
    // 名字唯一时标签省去了车型；只有个别车型才有的函数仍要写明是哪个车型的。
    const tag = variantTag(e.peer?.file && e.peer.variant === undefined && !variantsOfFile(n.file).length ? { variant: variantsOfFile(e.peer.file).join('/') || undefined } : e.peer);
    return `<div class="edge-item call-relation${inView ? ' in-view' : ''}${outside}"${inView ? ` data-peer-id="${esc(other)}" data-rel-dir="${dir}" data-edge-key="${esc(edgeKey(route || e))}" title="${t('common.locateCanvas')}"` : ''}><span>${arrow}<b>${esc(dir === 'in' ? other.split('::').pop() : nm)}</b> ${tag}${place ? `<span class="peer-place">${esc(place)}</span> ` : ''}${sourceLink(file, e.line)}${status} ${chip}${cond}</span>${addFunctionButton(other, e.peer)}</div>`;
  };

  const sites = countCallSites(outE);
  const outTitle = sites < outE.length
    ? t('edge.outTargets', { n: sites, targets: new Set(outE.map(e => e.to)).size })
    : t('edge.calls', { n: sites });
  const totalRows = inE.length + outE.length;
  if (!totalRows) {
    els.edges.innerHTML = `<div class="empty">${t('empty.noEdges')}</div>`;
  } else if (totalRows <= EDGES_BATCH_THRESHOLD) {
    // 小列表保持一次同步全量渲染，行为与原实现完全一致
    els.edges.innerHTML =
      (inE.length
        ? `<div class="call-group-heading in">${t('edge.calledBy', { n: countPeers(inE, 'from') })}</div>` +
          inE.map((e) => item(e, 'in')).join('')
        : '') +
        (outE.length
          ? `<div class="call-group-heading out">${outTitle}</div>` +
            outE.map((e) => item(e, 'out')).join('')
          : '');
  } else {
    // 高扇入/高扇出函数（如公共库函数）按需分批追加，标题仍显示精确总人数
    els.edges.innerHTML =
      (inE.length
        ? `<div class="call-group-heading in">${t('edge.calledBy', { n: countPeers(inE, 'from') })}</div><div class="edge-group" data-dir="in"></div>`
        : '') +
      (outE.length
        ? `<div class="call-group-heading out">${outTitle}</div><div class="edge-group" data-dir="out"></div>`
        : '');
    const groups = [];
    if (inE.length) groups.push({ el: els.edges.querySelector('.edge-group[data-dir="in"]'), list: inE, dir: 'in', index: 0 });
    if (outE.length) groups.push({ el: els.edges.querySelector('.edge-group[data-dir="out"]'), list: outE, dir: 'out', index: 0 });
    const appendBatch = (g, count) => {
      const end = Math.min(g.list.length, g.index + count);
      if (end <= g.index) return false;
      let html = '';
      for (let i = g.index; i < end; i++) html += item(g.list[i], g.dir);
      g.index = end;
      g.el.insertAdjacentHTML('beforeend', html);
      return true;
    };
    for (const g of groups) appendBatch(g, EDGES_INITIAL_BATCH);
    if (groups.some((g) => g.index < g.list.length)) {
      const scroller = els.edges.closest('#right');
      const pump = () => {
        if (my !== detailSeq || activeEdgesPump !== pump) return;
        const bottomLimit = scroller
          ? scroller.getBoundingClientRect().bottom + 420
          : window.innerHeight + 420;
        for (const g of groups) {
          if (g.index >= g.list.length) continue;
          let guard = 0;
          while (g.index < g.list.length && guard < 4 && g.el.getBoundingClientRect().bottom <= bottomLimit) {
            appendBatch(g, EDGES_STEP_BATCH);
            guard++;
          }
          if (g.index < g.list.length) break;
        }
        if (groups.every((g) => g.index >= g.list.length)) activeEdgesPump = null;
      };
      activeEdgesPump = pump;
      bindEdgesScroll();
    }
  }
}

/** 对方是几个函数。同一处调用的几个候选（各车型各有实现，或看不出是哪一份）按一个算。 */
function countPeers(edges, end) {
  return new Set(edges.map((e) => (e.variants || e.ambiguous ? `name:${e[end].split('::').pop()}` : e[end]))).size;
}

function setHoverRelation(next) {
  const cur = state.hoverRelation;
  if ((cur?.peerId || null) === (next?.peerId || null) &&
      (cur?.dir || null) === (next?.dir || null) &&
      (cur?.edgeKey || null) === (next?.edgeKey || null)) return;
  state.hoverRelation = next;
  draw({ geometryUnchanged: true });
}

for (const panel of [els.edges, els.detail]) {
  if (!panel) continue;
  panel.addEventListener('click', (event) => {
    if (!state.selected) return;
    const ask = event.target.closest('[data-node-ask-ai]');
    if (ask?.dataset.nodeAskAi === state.selected) {
      const node = nodeById(state.selected);
      if (node) askAi(nodeAiDetail(node));
      return;
    }
    const named = event.target.closest('[data-choose-name]');
    if (named) return void chooseDefinition(named.dataset.chooseName, { pick: chosen => (inCanvas(chosen) ? locateNode(chosen) : openFunctionMenu(chosen, named)) });
    if (event.target.closest('button, select, input, a')) return;
    const row = event.target.closest('[data-peer-id].in-view');
    if (row) peekNode(row.dataset.peerId);
  });
  panel.addEventListener('mouseover', (event) => {
    if (!state.selected) { setHoverRelation(null); return; }
    const row = event.target.closest('[data-peer-id].in-view');
    setHoverRelation(row ? { peerId: row.dataset.peerId, dir: row.dataset.relDir || null, edgeKey: row.dataset.edgeKey || null } : null);
  });
  panel.addEventListener('mouseleave', () => setHoverRelation(null));
}
export { loadStats, loadTree, loadVars, renderTree, buildTreeNode, runSearch, renderDetail };
