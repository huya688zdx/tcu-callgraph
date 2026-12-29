/**
 * 视图书签：把「入口集合 + 上下深度 + 分组 + 勾选的变量」存成名字。
 *
 * TCU 这种图每次找入口要点好几下文件树，存成「换挡链路」「ADC 采集」这种书签，
 * 下次一键跳回。书签按工程隔离，换工程看不到别的工程的书签。
 */
import { getLang, t } from '../i18n.js';
import { api } from './api.js';
import { bindingFor, currentViewScope, hasContent, isBookmarkDirty, scopeFingerprint, state } from './state.js';
import { hooks } from './hooks.js';
import { claimDraft, flushDrafts, loadBookmarks, orphanCanvas } from './drafts.js';
import { openModal, closeModal, confirmDialog, wireModals, esc } from './modal.js';
import { describeChange, modeLabel, shortNames } from './scope-diff.js';

const btn = document.getElementById('bookmarkBtn');
const listEl = document.getElementById('bookmarkList');
const nameInput = document.getElementById('bookmarkName');
const descInput = document.getElementById('bookmarkDesc');
const filterInput = document.getElementById('bookmarkFilter');
const sortSelect = document.getElementById('bookmarkSort');
const countEl = document.getElementById('bookmarkCount');
const saveBtn = document.getElementById('bookmarkSave');
const summaryEl = document.getElementById('bookmarkSummary');
const feedbackEl = document.getElementById('bookmarkFeedback');
const modal = document.getElementById('bookmarkModal');
let writing = false;
let refreshPending = false;
let renderSeq = 0;
let filterText = '';
let sortBy = 'updated_desc';
let lastRows = [];
let lastDrafts = [];
let lastReadOnly = false;

// 元数据刷新继承原绑定；重新打开同一 ID 或另存书签会得到独立绑定。
const bookmarkBindings = new WeakMap();
export const bookmarkBinding = bookmark => bookmarkBindings.get(bookmark) || bookmark;
export function reviseBookmark(active, changes) {
  const next = { ...active, ...changes };
  bookmarkBindings.set(next, bookmarkBinding(active));
  return next;
}

/**
 * 本窗口打开过、存过的最新一版。撤销带回的绑定比它旧时跟到这一版：中间的变化用户都见过，
 * 画布只是和它不同（未保存），不是书签在别处被改过。
 */
const seen = new Map();
export function rememberBinding(bookmark) {
  if (bookmark && !(seen.get(bookmark.id)?.revision >= bookmark.revision)) seen.set(bookmark.id, bookmark);
}
export function catchUp(binding) {
  const latest = binding && seen.get(binding.id);
  if (!(latest?.revision > binding?.revision)) return binding;
  return reviseBookmark(binding, { revision: latest.revision, baseFingerprint: latest.baseFingerprint, remote: undefined });
}
window.addEventListener('cg:bookmark-changed', ({ detail }) => rememberBinding(detail.bookmark));

/** 回看时画布是历史，不能拿来和书签比 */
const canvasFingerprint = () => (state.at ? '' : scopeFingerprint(currentViewScope()));

/**
 * 别处写了当前书签：范围不同就记进 remote，由用户决定用哪一份。
 * 正好是画布上这一份（例如助手替用户保存）时没有分歧，跟上新版本。
 */
export function bookmarkMetadata(active, incoming, renamed) {
  if (incoming.revision < active.revision) return active;
  const saved = scopeFingerprint(incoming), untouched = saved === active.baseFingerprint;
  if (!untouched && saved === canvasFingerprint()) return reviseBookmark(active, { ...bindingFor(incoming), remote: undefined });
  // 只跨过已知基线上的一次纯改名；跳号意味着可能漏掉了作用域更新。
  const revision = renamed && incoming.revision === active.revision + 1 ? incoming.revision : active.revision;
  return reviseBookmark(active, { name: incoming.name, revision, remote: untouched || incoming.revision === revision ? undefined : incoming });
}

/**
 * 页面不在线期间书签可能变过，恢复画布时拿书签的现状核对绑定，不再当它原样还在：
 * 书签没了返回 null；只改过名，或保存的就是画布上这一份，跟上新的名字和版本；
 * 范围改过则留着旧版本号并记下 remote。canvas 是画布范围的指纹。
 */
export function checkBinding(binding, row, canvas) {
  if (!binding || !row) return null;
  const saved = scopeFingerprint(row);
  // 服务端恢复历史、旧版本存的绑定没有保存过的范围，从同一版本的书签补上。
  const base = binding.baseFingerprint || (row.revision === binding.revision ? saved : '');
  if (row.revision === binding.revision || saved === base || saved === canvas) {
    if (row.revision === binding.revision && row.name === binding.name && binding.baseFingerprint && !binding.remote) return binding;
    return reviseBookmark(binding, { name: row.name, revision: row.revision, baseFingerprint: saved, remote: undefined });
  }
  return reviseBookmark(binding, { name: row.name, remote: row });
}

/** 打开书签时的绑定。草稿对照的是它当初依据的那一版，书签后来改过就能看出来。 */
export const bookmarkBindingAt = (bookmark, draft) => (draft
  ? checkBinding({ id: bookmark.id, name: bookmark.name, revision: draft.baseRevision, baseFingerprint: draft.baseFingerprint },
    bookmark, scopeFingerprint(draft.scope))
  : bindingFor(bookmark));

const STATUS_TEXT = { review: 'bookmark.statusReview', empty: 'bookmark.statusEmpty', unnamed: 'bookmark.unnamed',
  saved: 'bookmark.statusSaved', unsaved: 'bookmark.statusUnsaved', changed: 'bookmark.statusChanged' };

/** 画布现在是什么状态、属于哪个书签、比保存的多了什么。工具栏和面板用同一份说法。 */
export function canvasStatus() {
  const bm = state.at ? null : state.activeBookmark;
  const kind = state.at ? 'review' : !bm ? (hasContent() ? 'unnamed' : 'empty')
    : bm.remote ? 'changed' : isBookmarkDirty() ? 'unsaved' : 'saved';
  return { kind, name: bm?.name ?? '', text: t(STATUS_TEXT[kind]),
    change: bm?.baseFingerprint ? describeChange(bm.baseFingerprint, currentViewScope()) : '' };
}

/** 当前画布改绑：更新工具栏、面板和时间轴筛选，并马上存进最近画布。deleted：原来的书签没有了，不是用户脱离的。 */
export function installBinding(next, { remote = false, deleted = false } = {}) {
  const prev = state.activeBookmark;
  if (next === prev) return;
  const unsaved = remote || isBookmarkDirty();
  state.activeBookmark = next;
  state.canvas.orphan = null;
  if (deleted && !next) orphanCanvas(prev, unsaved);
  hooks.syncBookmarkBadge?.();
  window.dispatchEvent(new CustomEvent('cg:bookmark-changed', { detail: { bookmark: next, prev, remote } }));
  hooks.savePage?.();
}

/** 撤销跳转带回早先的绑定、或断线重连后，书签可能已经变过，对一次账。 */
export async function recheckBinding() {
  const bound = state.activeBookmark;
  if (!bound) return;
  const { list } = await api.bookmarks();
  if (list && state.activeBookmark === bound) {
    installBinding(checkBinding(bound, list.find((b) => b.id === bound.id), canvasFingerprint()), { remote: true, deleted: true });
  }
}

/** 范围里有、当前代码里没有的函数和变量，写成一句话 */
export const missingText = () => t('canvas.missing', { n: state.missing.length, names: shortNames(state.missing) });

const NAMES_MAX = 8;
const nameList = (ids) => ids.slice(0, NAMES_MAX).map((id) => id.split('::').at(-1)).join(', ') + (ids.length > NAMES_MAX ? '…' : '');

const MIN_RELIABLE_TS = Date.UTC(2000, 0, 1);
const pad2 = (n) => String(n).padStart(2, '0');

function isReliableTime(ts) {
  return typeof ts === 'number' && Number.isFinite(ts) && ts >= MIN_RELIABLE_TS;
}

function formatBookmarkTime(ts) {
  if (!isReliableTime(ts)) return t('bookmark.timeUnknown');
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function entryNamesOf(b) {
  const roots = (b.roots || []).filter(Boolean);
  const added = (b.expansions || []).map((scope) => scope.root).filter(Boolean);
  return [...new Set([...roots, ...added])].map((id) => id.split('::').at(-1));
}

function meta(b) {
  const roots = (b.roots || []).filter(Boolean);
  const added = (b.expansions || []).map((scope) => scope.root);
  const range = new Set([...roots, ...added]).size;
  return [
    roots.length ? t('bookmark.entries', { names: nameList(roots) })
      : added.length ? t('bookmark.added', { names: nameList(added) }) : t('bookmark.noEntries'),
    t('bookmark.range', { n: range }),
    b.vars?.length ? t('bookmark.vars', { n: b.vars.length }) : '',
    modeLabel(b),
  ].filter(Boolean).join(' · ');
}

function matchesFilter(b, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  return [b.name, b.description || '', ...entryNamesOf(b)].some((s) => String(s).toLowerCase().includes(q));
}

function sortBookmarks(rows, mode) {
  const list = [...rows];
  const byTime = (a, b, field, dir) => {
    const ta = isReliableTime(a[field]) ? a[field] : null;
    const tb = isReliableTime(b[field]) ? b[field] : null;
    // 不可靠/未知时间始终稳定排在有真实时间的书签之后，不冒充最新或最早。
    if (ta === null && tb !== null) return 1;
    if (ta !== null && tb === null) return -1;
    if (ta !== null && tb !== null && ta !== tb) return (ta - tb) * dir;
    return (b.updatedAt || 0) - (a.updatedAt || 0) || (b.id - a.id);
  };
  if (mode === 'created_desc') return list.sort((a, b) => byTime(a, b, 'createdAt', -1));
  if (mode === 'created_asc') return list.sort((a, b) => byTime(a, b, 'createdAt', 1));
  if (mode === 'name_asc') return list.sort((a, b) => a.name.localeCompare(b.name, getLang()) || (b.id - a.id));
  return list.sort((a, b) => byTime(a, b, 'updatedAt', -1));
}

const draftTime = (ts) => new Date(ts).toLocaleString(getLang(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/**
 * 一份草稿一行。书签的草稿排在它下面：打开书签就会打开最近那份，所以平时只标在书签上；
 * 书签正在画布上、或草稿不止一份时，标不出是哪一份，才单独成行。
 */
function draftRow(draft, bookmark) {
  const title = bookmark ? t('bookmark.draftOf', { name: bookmark.name })
    : draft.bookmarkId ? t('bookmark.draftOrphan', { name: draft.name }) : t('bookmark.unnamed');
  return `
    <div class="bm bm-draft${bookmark ? ' bm-sub' : ''}" data-canvas="${esc(draft.canvas)}">
      <div class="bm-content">
        <div class="nm">${esc(title)} <span class="bm-draft-tag">${esc(t('bookmark.hasDraft'))}</span></div>
        <div class="meta">${esc([draftTime(draft.updatedAt), meta(draft.scope)].join(' · '))}</div>
      </div>
      <div class="bm-actions">
        <button type="button" class="bm-open">${esc(t('bookmark.open'))}</button>
        <button type="button" class="bm-delete">${esc(t('bookmark.draftDiscard'))}</button>
      </div>
    </div>`;
}

/** 没有书签可归的草稿排在最前面，只摊开最近一份，其余收起，不把书签挤到看不见 */
function looseRows(drafts) {
  const [recent, ...older] = drafts.map((d) => draftRow(d));
  return (recent ?? '') + (older.length ? `<details class="bm-older"><summary>${esc(t('bookmark.olderDrafts', { n: older.length }))}</summary>
    <p class="save-hint">${esc(t('bookmark.draftLimit'))}</p>${older.join('')}</details>` : '');
}

/** 做完还能撤销的步骤，最近的在前。各有一分钟，接着做别的、面板关掉再打开都还在，撤销不了时会说明。 */
let undoables = [];
const UNDO_MS = 60_000;

function feedback(message, error = false, undo = null) {
  if (!feedbackEl) return;
  if (undo) undoables.unshift({ message, undo, until: Date.now() + UNDO_MS });
  undoables = undoables.filter(({ until }) => Date.now() < until);
  const lines = undoables.map((step) => {
    const line = document.createElement('div');
    line.append(step.message(), ' ', actionButton(t('common.undo'), (el) => void write(el, 'bookmark.undoFailed', async () => {
      const message = await step.undo();
      undoables = undoables.filter((other) => other !== step);
      return message;
    })));
    return line;
  });
  feedbackEl.replaceChildren(...(undo || !message ? [] : [message]), ...lines);
  feedbackEl.classList.toggle('error', error);
}

/**
 * 操作后列表会重画，键盘焦点要留在面板里：回到同一行的同一个按钮；它已经不在了就落在面板上，Tab 从头走。
 */
let focused = null;
const rowKey = (row) => row?.dataset.canvas ?? row?.dataset.id;
const buttonKey = (el) => el.className || el.textContent;
function rememberFocus() {
  const el = document.activeElement;
  if (modal.contains(el) && el !== modal) focused = { row: rowKey(el.closest('.bm')), button: buttonKey(el) };
}
function returnFocus() {
  if (!focused || !modal.classList.contains('show') || modal.contains(document.activeElement)) return;
  const scope = focused.row ? [...listEl.querySelectorAll('.bm')].find((row) => rowKey(row) === focused.row) : modal;
  const same = [...scope?.querySelectorAll('button') ?? []].find((el) => !el.disabled && buttonKey(el) === focused.button);
  (same ?? modal).focus();
  focused = null;
}

async function render() {
  if (!listEl) return;
  refreshPending = false;
  const readOnly = !!(state.at || state.view?.comparison);
  lastReadOnly = readOnly;
  saveBtn.disabled = readOnly || writing;
  nameInput.disabled = readOnly;
  if (descInput) descInput.disabled = readOnly;
  if (filterInput) filterInput.disabled = readOnly;
  if (sortSelect) sortSelect.disabled = readOnly;
  const seq = ++renderSeq;
  const projectId = state.view?.projectId;
  const isCurrent = () => seq === renderSeq && state.view?.projectId === projectId;
  if (summaryEl) {
    const nodes = state.view?.nodes || [];
    const vars = nodes.filter((node) => node.kind === 'var').length;
    const baseText = t('bookmark.summary', {
      functions: nodes.length - vars,
      vars,
      mode: modeLabel(state),
    });
    const bm = state.activeBookmark;
    const { kind, name, text, change } = canvasStatus();
    const info = document.createElement('span');
    rememberFocus();
    info.innerHTML = `<b>${esc(name ? `${name} · ${text}` : text)}</b>
      <span>${esc([kind === 'review' ? t('bookmark.reviewLocked') : change && t('bookmark.change', { change }), baseText].filter(Boolean).join(' · '))}</span>`;
    summaryEl.replaceChildren(info);
    summaryEl.dataset.status = kind;
    if (bm && !readOnly) {
      const actions = document.createElement('span');
      actions.className = 'bm-summary-actions';
      if (kind === 'changed') actions.append(...conflictExits(bm, info));
      else if (kind === 'unsaved') {
        const update = actionButton(t('bookmark.updateNamed', { name: bm.name }), (el) => void updateCurrent(el));
        update.className = 'primary';
        update.disabled = !hasContent();
        const discard = actionButton(t('bookmark.discard'), (el) => void write(el, 'bookmark.openFailed', async () => {
          if (!await hooks.confirmDiscard(bm)) return;
          return t('bookmark.discarded', { name: bm.name });
        }));
        discard.title = t('bookmark.discardHint', { name: bm.name });
        actions.append(update, discard);
      }
      const detach = actionButton(t('bookmark.detach'), () => installBinding(null));
      detach.title = t('bookmark.detachHint', { name: bm.name });
      actions.append(detach);
      summaryEl.append(actions);
    }
    if (state.missing.length && !readOnly) {
      const line = document.createElement('div');
      line.className = 'bm-missing bm-summary-actions';
      line.append(Object.assign(document.createElement('span'), { textContent: missingText() }),
        actionButton(t('canvas.missingRemove'), (el) => void write(el, 'bookmark.openFailed', async () => { await hooks.removeMissing(); return ''; })));
      summaryEl.append(line);
    }
  }
  let rows, drafts;
  try {
    const result = await loadBookmarks();
    if (result?.ok === false) throw new Error(result.error);
    rows = result.list || [];
    drafts = result.drafts || [];
  } catch {
    if (isCurrent()) listEl.innerHTML = `<div class="empty">${esc(t('bookmark.loadFailed'))}</div>`;
    return;
  }
  if (!isCurrent()) return;
  if (writing || listEl.querySelector('.bm-rename-input')) {
    refreshPending = true;
    return;
  }
  const loose = drafts.filter((d) => !rows.some((b) => b.id === d.bookmarkId));
  lastRows = rows;
  lastDrafts = drafts;
  paintList(rows, drafts, loose, readOnly);
}

function paintList(rows, drafts, loose, readOnly) {
  if (!rows.length && !loose.length) {
    if (countEl) countEl.textContent = '';
    listEl.innerHTML = `<div class="empty">${t('bookmark.empty')}</div>`;
    returnFocus();
    return;
  }
  const query = filterText.trim();
  const visibleRows = sortBookmarks(rows.filter((b) => matchesFilter(b, query)), sortBy);
  if (countEl) {
    countEl.textContent = query
      ? t('bookmark.countFiltered', { shown: visibleRows.length, total: rows.length })
      : t('bookmark.count', { n: rows.length });
  }
  if (query && !visibleRows.length) {
    listEl.innerHTML = `<div class="bm-empty-filter">
      <span>${esc(t('bookmark.noMatch'))}</span>
      <button type="button" class="bm-clear-filter"${readOnly ? ' disabled' : ''}>${esc(t('bookmark.clearFilter'))}</button>
    </div>`;
    listEl.querySelector('.bm-clear-filter')?.addEventListener('click', () => {
      filterText = '';
      if (filterInput) filterInput.value = '';
      paintList(lastRows, lastDrafts, lastDrafts.filter((d) => !lastRows.some((b) => b.id === d.bookmarkId)), lastReadOnly);
      filterInput?.focus();
    });
    returnFocus();
    return;
  }
  const editLabel = esc(t('bookmark.editInfo'));
  const showLoose = query ? [] : loose;
  listEl.innerHTML = looseRows(showLoose) + visibleRows
    .map(
      (b) => {
        const active = state.activeBookmark?.id === b.id;
        const status = active && canvasStatus();
        const own = drafts.filter((d) => d.bookmarkId === b.id);
        const createdKnown = isReliableTime(b.createdAt);
        const desc = (b.description || '').trim();
        return `
    <div class="bm${active ? ' is-active' : ''}" data-id="${b.id}">
      <div class="bm-content">
        <div class="nm"><span class="bm-title">${esc(b.name)}</span>${active ? ` <span class="bm-active-tag">${esc(t('bookmark.activeTag') + (status.name ? ` · ${status.text}` : ''))}</span>` : own.length ? ` <span class="bm-draft-tag">${esc(t('bookmark.hasDraft'))}</span>` : ''}</div>
        <div class="bm-desc${desc ? '' : ' is-empty'}">${esc(desc || t('bookmark.noDesc'))}</div>
        <div class="bm-times">
          <span class="bm-created${createdKnown ? '' : ' is-unknown'}">${esc(t('bookmark.created', { time: formatBookmarkTime(b.createdAt) }))}</span>
          <span class="bm-updated">${esc(t('bookmark.updatedAt', { time: formatBookmarkTime(b.updatedAt) }))}</span>
        </div>
        <div class="meta">${esc(meta(b))}</div>
      </div>
      <div class="bm-actions">
        <button type="button" class="bm-open">${esc(t('bookmark.open'))}</button>
        ${active ? `<button type="button" class="bm-update">${esc(t('bookmark.update'))}</button>`
          : `<button type="button" class="bm-replace">${esc(t('bookmark.replace'))}</button>`}
        <button type="button" class="bm-rename icon-btn" title="${editLabel}" aria-label="${editLabel}">✎</button>
        <button type="button" class="bm-delete">${esc(t('bookmark.delete'))}</button>
      </div>
    </div>` + own.slice(active ? 0 : 1).map((d) => draftRow(d, b)).join('');
      }
    )
    .join('');

  listEl.querySelectorAll('.bm-draft').forEach((row) => {
    const draft = drafts.find((d) => d.canvas === row.dataset.canvas);
    const open = row.querySelector('.bm-open'), remove = row.querySelector('.bm-delete');
    open.disabled = remove.disabled = readOnly;
    wireOpen(row, open, () => hooks.openDraft(draft, rows.find((b) => b.id === draft.bookmarkId)));
    remove.addEventListener('click', () => write(remove, 'bookmark.deleteFailed', async () => {
      claimDraft(draft);
      await flushDrafts();
      return { message: () => t('bookmark.draftDiscarded'), undo: async () => {
        const result = await api.saveDraft({ ...draft, projectId: state.view?.projectId });
        if (!result?.ok) throw new Error(result?.error);
        return t('bookmark.draftRestored');
      } };
    }));
  });
  listEl.querySelectorAll('.bm:not(.bm-draft)').forEach((row, index) => {
    const b = visibleRows[index];
    const open = row.querySelector('.bm-open');
    const update = row.querySelector('.bm-update'), replace = row.querySelector('.bm-replace');
    const rename = row.querySelector('.bm-rename');
    const remove = row.querySelector('.bm-delete');
    open.disabled = rename.disabled = remove.disabled = readOnly;
    if (update) {
      update.disabled = readOnly || !hasContent() || canvasStatus().kind === 'saved';
      update.title = t('bookmark.updateTarget', { name: b.name });
      update.addEventListener('click', () => updateCurrent(update));
    } else {
      replace.disabled = readOnly || !hasContent();
      replace.addEventListener('click', () => void replaceBookmark(b, replace));
    }
    wireOpen(row, open, () => hooks.applyBookmark(b));
    rename.addEventListener('click', () => editName(row, b, rename));
    remove.addEventListener('click', () => write(remove, 'bookmark.deleteFailed', () => deleteBookmark(b)));
  });
  returnFocus();
}

function actionButton(text, action) {
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = text;
  el.addEventListener('click', () => action(el));
  return el;
}

/** 书签在别处改过：说清两边各改了什么，给出三个出口。任何一个都不会悄悄盖掉对方。 */
function conflictExits(bm, info) {
  const mine = bm.baseFingerprint && describeChange(bm.baseFingerprint, currentViewScope());
  info.textContent = t('bookmark.conflictDetail', { name: bm.name,
    mine: mine || t('scope.none'), theirs: bm.baseFingerprint ? describeChange(bm.baseFingerprint, bm.remote) || t('scope.none') : meta(bm.remote) });
  return [
    actionButton(t('bookmark.keepMine'), (el) => {
      // 用户已看过对方的改动，以那一版为准覆盖；这期间又有人改，服务端仍会拒绝。
      installBinding(reviseBookmark(bm, { ...bindingFor(bm.remote), remote: undefined }));
      void updateCurrent(el, bm.remote);
    }),
    actionButton(t('bookmark.takeTheirs'), (el) => void write(el, 'bookmark.openFailed', async () => {
      if (!await hooks.confirmDiscard(bm)) return;
      return t('bookmark.tookTheirs', { name: bm.name });
    })),
    actionButton(t('bookmark.saveMineAs'), () => { nameInput.focus(); feedback(t('bookmark.needName')); }),
  ];
}

/** 点整行或「打开」都打开这份画布，成功后关面板 */
function wireOpen(row, open, action) {
  row.addEventListener('click', async (event) => {
    const button = event.target.closest('button');
    if ((button && button !== open) || open.disabled || row.querySelector('.bm-rename-input')) return;
    open.disabled = true;
    try {
      await action();
      if (modal?.classList.contains('show')) closeModal();
    } catch (err) {
      feedback(`${t('bookmark.openFailed')}：${err.message || err}`, true);
    } finally {
      open.disabled = false;
    }
  });
}

function editName(row, bookmark, renameButton) {
  if (writing) return;
  listEl.querySelector('.bm-rename-cancel')?.click();
  feedback('');

  const name = row.querySelector('.nm');
  const descEl = row.querySelector('.bm-desc');
  const prevNameHtml = name.innerHTML;
  const prevDescHtml = descEl ? descEl.innerHTML : '';
  const prevDescEmpty = descEl ? descEl.classList.contains('is-empty') : false;
  const actions = row.querySelector('.bm-actions');
  const buttons = [...actions.children];
  name.innerHTML = `<input class="bm-rename-input" type="text" maxlength="80"
    aria-label="${esc(t('project.rename'))}" style="box-sizing: border-box; width: 100%; font: inherit">`;
  if (descEl) {
    descEl.classList.remove('is-empty');
    descEl.innerHTML = `<input class="bm-desc-input" type="text" maxlength="200"
      placeholder="${esc(t('bookmark.descPlaceholder'))}" aria-label="${esc(t('bookmark.descPlaceholder'))}">`;
  }
  actions.innerHTML = `
    <button type="button" class="bm-rename-save primary">${esc(t('common.save'))}</button>
    <button type="button" class="bm-rename-cancel">${esc(t('common.cancel'))}</button>`;
  const input = name.querySelector('input');
  const editDescInput = descEl?.querySelector('input');
  const saveButton = actions.querySelector('.bm-rename-save');
  const cancelButton = actions.querySelector('.bm-rename-cancel');
  input.value = bookmark.name;
  if (editDescInput) editDescInput.value = bookmark.description || '';

  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (!event.isComposing) cancelButton.click();
    } else if (event.key === 'Enter' && (event.target === input || event.target === editDescInput) && !event.isComposing) {
      event.preventDefault();
      saveButton.click();
    }
  };
  row.addEventListener('keydown', onKey);
  cancelButton.addEventListener('click', () => {
    row.removeEventListener('keydown', onKey);
    name.innerHTML = prevNameHtml;
    if (descEl) {
      descEl.innerHTML = prevDescHtml;
      descEl.classList.toggle('is-empty', prevDescEmpty);
    }
    actions.replaceChildren(...buttons);
    feedback('');
    renameButton.focus();
    if (refreshPending) reloadBookmarks();
  });
  saveButton.addEventListener('click', async () => {
    if (writing) return;
    const nextName = input.value.trim();
    const nextDesc = editDescInput ? editDescInput.value.trim() : undefined;
    if (!nextName) {
      feedback(t('bookmark.needName'), true);
      input.focus();
      return;
    }
    input.readOnly = true;
    if (editDescInput) editDescInput.readOnly = true;
    cancelButton.disabled = true;
    try {
      const saved = await write(saveButton, 'bookmark.failed', async () => {
        const result = await api.renameBookmark(bookmark.id, nextName, nextDesc);
        if (!result?.ok) throw new Error(result?.error);
        if (state.activeBookmark?.id === bookmark.id && result.bookmark) {
          installBinding(bookmarkMetadata(state.activeBookmark, result.bookmark, true));
        }
        return t('bookmark.updated');
      });
      if (saved) {
        row.removeEventListener('keydown', onKey);
        name.textContent = nextName;
        if (descEl) {
          descEl.textContent = nextDesc || t('bookmark.noDesc');
          descEl.classList.toggle('is-empty', !nextDesc);
        }
      }
    } finally {
      input.readOnly = false;
      if (editDescInput) editDescInput.readOnly = false;
      cancelButton.disabled = false;
      if (input.isConnected) input.focus();
      if (refreshPending) reloadBookmarks();
    }
  });
  input.focus();
  input.select();
}

async function write(button, errorKey, action) {
  if (writing) return false;
  writing = true;
  rememberFocus();
  button.disabled = true;
  const projectId = state.view?.projectId;
  feedback('');
  try {
    const done = await action();
    if (done === undefined) return false;
    const { message, undo } = typeof done === 'string' ? { message: done } : done;
    if (projectId === state.view?.projectId && (undo || modal?.classList.contains('show'))) {
      feedback(message, false, undo);
      refreshPending = true;
    }
    return true;
  } catch (err) {
    if (projectId === state.view?.projectId) feedback([t(errorKey), err.message].filter(Boolean).join('：'), true);
    return false;
  } finally {
    button.disabled = false;
    writing = false;
    if (refreshPending) reloadBookmarks();
    else returnFocus();
  }
}

/** 更新画布所属的书签。别的书签不走这里，要覆盖它得先确认。overwritten：这次盖掉的是别处存的一版，给撤销。 */
async function updateCurrent(button, overwritten) {
  if (!hasContent()) return feedback(t('bookmark.noRoot'), true);
  const { name } = state.activeBookmark;
  return write(button, 'bookmark.failed', async () => {
    const reply = await hooks.updateActiveBookmark();
    if (reply?.result?.status === 404) throw new Error(t('bookmark.deletedElsewhere', { name }));
    if (!reply?.isCurrent()) return;
    const { result } = reply;
    if (result?.conflict) {
      refreshPending = true;
      throw new Error(t('bookmark.conflict', { name }));
    }
    if (!result?.ok || !result.bookmark) throw new Error(result?.error || t('bookmark.failed'));
    return overwritten ? { message: () => t('bookmark.replaced', { name }), undo: undoWrite(overwritten, result.bookmark.revision) }
      : t('bookmark.updated');
  });
}

const scopeOf = ({ roots, expansions, up, down, groupMode, vars, hiddenVars, positions = [], omitted = [], memberIds }) =>
  ({ roots, expansions, up, down, groupMode, vars, hiddenVars, positions, omitted, memberIds });

/** 撤销对书签的覆盖：放回原来的内容。revision 是覆盖写出的那一版，之后又有人改过就不动它。 */
const undoWrite = (before, revision) => async () => {
  const undone = await api.updateBookmark({ id: before.id, expectedRevision: revision, ...scopeOf(before) });
  if (undone?.conflict) throw new Error(t('bookmark.replaceStale', { name: before.name }));
  if (!undone?.ok) throw new Error(undone?.error);
  const bound = state.activeBookmark;
  if (bound?.id === before.id && bound.revision === revision) installBinding(reviseBookmark(bound, bindingFor(undone.bookmark)));
  return t('bookmark.undone', { name: before.name });
};

/** 用画布覆盖另一个书签：先说清会改掉什么，确认后才写，写完还能撤销。 */
async function replaceBookmark({ id, name }, button) {
  feedback('');
  // 确认框里写的必须是现在的内容，面板列表可能是早先拉的。
  const { list, drafts } = await api.bookmarks();
  const target = list?.find((b) => b.id === id);
  if (!target) { reloadBookmarks(); return feedback(t('bookmark.missing'), true); }
  const change = describeChange(target, currentViewScope());
  if (!change) return feedback(t('bookmark.replaceSame', { name: target.name }));
  const scope = scopeFingerprint(currentViewScope());
  const message = [t('bookmark.replaceConfirm', { name: target.name, meta: meta(target), change }),
    drafts.some((d) => d.bookmarkId === id) && t('bookmark.replaceDraft')].filter(Boolean).join('\n');
  if (!await confirmDialog({ title: t('bookmark.replaceTitle', { name: target.name }), message,
    okText: t('bookmark.replaceOk'), danger: true })) return;
  if (state.at || scopeFingerprint(currentViewScope()) !== scope) return feedback(t('common.viewChanged'), true);
  const before = state.activeBookmark;
  return write(button, 'bookmark.failed', async () => {
    const reply = await hooks.requestBookmarkSave(api.updateBookmark, { id, expectedRevision: target.revision });
    if (!reply) return;
    const { result, fingerprint } = reply;
    if (result?.conflict) {
      refreshPending = true;
      throw new Error(t('bookmark.replaceStale', { name: target.name }));
    }
    if (!result?.ok || !result.bookmark) throw new Error(result?.error || t('bookmark.failed'));
    const { revision } = result.bookmark;
    if (reply.isCurrent()) {
      state.memberIds = result.bookmark.memberIds;
      installBinding({ ...bindingFor(result.bookmark), baseFingerprint: fingerprint });
    }
    const restore = undoWrite(target, revision);
    return { message: () => t('bookmark.replaced', { name: target.name }), undo: async () => {
      const bound = state.activeBookmark, returning = bound?.id === id && bound.revision === revision;
      const message = await restore();
      if (returning) installBinding(before); // 画布还归替换前的书签
      return message;
    } };
  });
}

/** 删除不拦，但给撤销：按删除记录原样放回，画布没动过的话绑定也一起回来。 */
async function deleteBookmark(b) {
  const bound = state.activeBookmark?.id === b.id ? state.activeBookmark : null;
  const result = await api.deleteBookmark(b.id);
  if (!result?.ok) throw new Error(result?.error || t('bookmark.missing'));
  if (bound) installBinding(null, { deleted: true });
  const scope = scopeFingerprint(currentViewScope());
  return { message: () => t('bookmark.deletedNamed', { name: b.name }), undo: async () => {
    const restored = await api.restoreBookmark(result.eventId);
    if (!restored?.ok) throw new Error(restored?.code === 'duplicate' ? t('bookmark.undoTaken', { name: b.name }) : restored?.error);
    if (bound && !state.at && !state.activeBookmark && scopeFingerprint(currentViewScope()) === scope) {
      installBinding(reviseBookmark(bound, { revision: restored.bookmark.revision }));
    }
    return t('bookmark.undone', { name: b.name });
  } };
}

/**
 * 把画布另存为新书签并归它名下。面板和助手的 /bookmark 走同一处：重名只提示，不覆盖已有书签。
 * current 表示回复到达时还是提交的那份画布，不是的话只存书签、不改绑定。
 */
export async function saveCanvasAs(name, description) {
  const cleanDesc = typeof description === 'string' ? description.trim() : '';
  const body = cleanDesc ? { name, description: cleanDesc, createOnly: true } : { name, createOnly: true };
  const reply = await hooks.requestBookmarkSave(api.saveBookmark, body);
  if (!reply) return null;
  const { result, fingerprint } = reply;
  if (result?.code === 'duplicate') throw Object.assign(new Error(t('bookmark.duplicateName')), { duplicate: true });
  if (result?.status === 409) throw new Error(t('project.retryAfterSwitch'));
  if (!result?.ok || !result.bookmark) throw new Error(result?.error || t('bookmark.failed'));
  const current = reply.isCurrent();
  if (current) {
    state.memberIds = result.bookmark.memberIds;
    installBinding({ ...bindingFor(result.bookmark), baseFingerprint: fingerprint });
  }
  return { bookmark: result.bookmark, current };
}

function save(name, description) {
  if (state.at || state.view?.comparison) return;
  if (!name) return feedback(t('bookmark.needName'), true);
  if (!hasContent()) return feedback(t('bookmark.noRoot'), true);
  return write(saveBtn, 'bookmark.failed', async () => {
    try {
      const saved = await saveCanvasAs(name, description);
      if (!saved?.current) return;
    } catch (error) {
      if (error.duplicate) { nameInput.focus(); nameInput.select(); }
      throw error;
    }
    if (nameInput.value.trim() === name) nameInput.value = '';
    if (descInput && descInput.value.trim() === (description || '')) descInput.value = '';
    return t('bookmark.saved');
  });
}

const saveCurrent = () => save(nameInput.value.trim(), descInput?.value.trim() || '');

/** 面板开着时的 Ctrl+S：和画布上一样更新当前书签；正在输名字就按这个名字另存。结果都写在面板里。 */
function saveFromPanel(saveAs) {
  const { kind, name } = canvasStatus();
  if (state.at) return feedback(t('bookmark.reviewLocked'), true);
  if (state.view?.comparison) return feedback(t('bookmark.compareLocked'), true);
  const naming = document.activeElement === nameInput && nameInput.value.trim();
  if (!saveAs && !naming && kind === 'saved') return feedback(t('bookmark.alreadySaved', { name }));
  if (!saveAs && !naming && kind === 'changed') return feedback(t('bookmark.conflict', { name }), true);
  if (!saveAs && !naming && kind === 'unsaved') return void updateCurrent(summaryEl.querySelector('.primary') ?? saveBtn);
  if (!nameInput.value.trim()) nameInput.focus();
  void saveCurrent();
}
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's' || !modal?.classList.contains('show')) return;
  e.preventDefault(); // 否则弹出浏览器自己的「网页另存为」
  if (!document.querySelector('.confirm-modal')) saveFromPanel(e.shiftKey);
});

btn?.addEventListener('click', () => {
  openModal('bookmarkModal');
  feedback('');
  render();
  nameInput?.focus();
  nameInput?.select();
});
saveBtn?.addEventListener('click', saveCurrent);
nameInput?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) saveCurrent();
});
descInput?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) saveCurrent();
});
filterInput?.addEventListener('input', () => {
  filterText = filterInput.value;
  if (!listEl.querySelector('.bm-rename-input')) {
    paintList(lastRows, lastDrafts, lastDrafts.filter((d) => !lastRows.some((b) => b.id === d.bookmarkId)), lastReadOnly);
  }
});
sortSelect?.addEventListener('change', () => {
  sortBy = sortSelect.value || 'updated_desc';
  if (!listEl.querySelector('.bm-rename-input')) {
    paintList(lastRows, lastDrafts, lastDrafts.filter((d) => !lastRows.some((b) => b.id === d.bookmarkId)), lastReadOnly);
  }
});

wireModals();
modal?.addEventListener('cg:modal-closed', () => {
  renderSeq++;
  listEl.replaceChildren();
});
document.addEventListener('callgraph:langchange', () => { if (undoables.length) feedback(''); reloadBookmarks(); });
window.addEventListener('cg:bookmark-changed', reloadBookmarks);
document.addEventListener('cg:project-changed', () => { undoables = []; feedback(''); }); // 撤销只对原来的工程有效

export function reloadBookmarks() {
  if (!modal?.classList.contains('show')) return;
  if (writing || listEl.querySelector('.bm-rename-input')) refreshPending = true;
  else void render();
}
