/**
 * 视图书签：把「入口集合 + 上下深度 + 分组 + 勾选的变量」存成名字。
 *
 * TCU 这种图每次找入口要点好几下文件树，存成「换挡链路」「ADC 采集」这种书签，
 * 下次一键跳回。书签按工程隔离，换工程看不到别的工程的书签。
 */
import { t } from '../i18n.js';
import { api } from './api.js';
import { bindingFor, currentViewScope, hasContent, isBookmarkDirty, scopeFingerprint, state } from './state.js';
import { hooks } from './hooks.js';
import { openModal, closeModal, wireModals, esc } from './modal.js';
import { describeChange, modeLabel } from './scope-diff.js';

const btn = document.getElementById('bookmarkBtn');
const listEl = document.getElementById('bookmarkList');
const nameInput = document.getElementById('bookmarkName');
const saveBtn = document.getElementById('bookmarkSave');
const summaryEl = document.getElementById('bookmarkSummary');
const feedbackEl = document.getElementById('bookmarkFeedback');
const modal = document.getElementById('bookmarkModal');
let writing = false;
let refreshPending = false;
let renderSeq = 0;

// 元数据刷新继承原绑定；重新打开同一 ID 或另存书签会得到独立绑定。
const bookmarkBindings = new WeakMap();
export const bookmarkBinding = bookmark => bookmarkBindings.get(bookmark) || bookmark;
export function reviseBookmark(active, changes) {
  const next = { ...active, ...changes };
  bookmarkBindings.set(next, bookmarkBinding(active));
  return next;
}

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

/** 当前画布改绑：更新工具栏、面板和时间轴筛选，并马上存进最近画布 */
export function installBinding(next, { remote = false } = {}) {
  const prev = state.activeBookmark;
  if (next === prev) return;
  state.activeBookmark = next;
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
    installBinding(checkBinding(bound, list.find((b) => b.id === bound.id), canvasFingerprint()), { remote: true });
  }
}

const NAMES_MAX = 8;
const nameList = (ids) => ids.slice(0, NAMES_MAX).map((id) => id.split('::').at(-1)).join(', ') + (ids.length > NAMES_MAX ? '…' : '');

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

function feedback(message, error = false) {
  if (!feedbackEl) return;
  feedbackEl.textContent = message;
  feedbackEl.classList.toggle('error', error);
}

async function render() {
  if (!listEl) return;
  refreshPending = false;
  const readOnly = !!(state.at || state.view?.comparison);
  saveBtn.disabled = readOnly || writing;
  nameInput.disabled = readOnly;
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
    info.innerHTML = `<b>${esc(name ? `${name} · ${text}` : text)}</b>
      <span>${esc([kind === 'review' ? t('bookmark.reviewLocked') : change && t('bookmark.change', { change }), baseText].filter(Boolean).join(' · '))}</span>`;
    summaryEl.replaceChildren(info);
    summaryEl.dataset.status = kind;
    if (bm && !readOnly) {
      const actions = document.createElement('span');
      actions.className = 'bm-summary-actions';
      if (kind === 'changed') actions.append(...conflictExits(bm, info));
      else if (kind === 'unsaved') {
        const update = actionButton(t('bookmark.updateNamed', { name: bm.name }), (el) => void saveUpdateByBookmark({ ...bm }, el));
        update.className = 'primary';
        update.disabled = !hasContent();
        const discard = actionButton(t('bookmark.discard'), (el) => void write(el, 'bookmark.openFailed', async () => {
          await hooks.applyBookmark(bm, { discard: true });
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
  }
  let rows, drafts;
  try {
    const result = await api.bookmarks();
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
  // 没有书签可归的草稿单独成行；其余的标在书签上，打开书签就是打开草稿。
  const drafted = new Set(drafts.map((d) => d.bookmarkId));
  const loose = drafts.filter((d) => !rows.some((b) => b.id === d.bookmarkId));
  if (!rows.length && !loose.length) {
    listEl.innerHTML = `<div class="empty">${t('bookmark.empty')}</div>`;
    return;
  }
  const renameLabel = esc(t('project.rename'));
  listEl.innerHTML = loose.map((d) => `
    <div class="bm bm-draft">
      <div class="bm-content">
        <div class="nm">${esc(d.bookmarkId ? t('bookmark.draftOrphan', { name: d.name }) : t('bookmark.unnamed'))} <span class="bm-draft-tag">${esc(t('bookmark.hasDraft'))}</span></div>
        <div class="meta">${esc(meta(d.scope))}</div>
      </div>
      <div class="bm-actions">
        <button type="button" class="bm-open">${esc(t('bookmark.open'))}</button>
        <button type="button" class="bm-delete">${esc(t('bookmark.draftDiscard'))}</button>
      </div>
    </div>`).join('') + rows
    .map(
      (b) => {
        const active = state.activeBookmark?.id === b.id;
        const status = active && canvasStatus();
        return `
    <div class="bm${active ? ' is-active' : ''}">
      <div class="bm-content">
        <div class="nm">${esc(b.name)}${active ? ` <span class="bm-active-tag">${esc(t('bookmark.activeTag') + (status.name ? ` · ${status.text}` : ''))}</span>` : drafted.has(b.id) ? ` <span class="bm-draft-tag">${esc(t('bookmark.hasDraft'))}</span>` : ''}</div>
        <div class="meta">${esc(meta(b))}</div>
      </div>
      <div class="bm-actions">
        <button type="button" class="bm-open">${esc(t('bookmark.open'))}</button>
        <button type="button" class="bm-update">${esc(t('bookmark.update'))}</button>
        <button type="button" class="bm-rename icon-btn" title="${renameLabel}" aria-label="${renameLabel}">✎</button>
        <button type="button" class="bm-delete">${esc(t('bookmark.delete'))}</button>
      </div>
    </div>`;
      }
    )
    .join('');

  listEl.querySelectorAll('.bm-draft').forEach((row, index) => {
    const draft = loose[index];
    const open = row.querySelector('.bm-open'), remove = row.querySelector('.bm-delete');
    open.disabled = remove.disabled = readOnly;
    wireOpen(row, open, () => hooks.openDraft(draft));
    remove.addEventListener('click', () => write(remove, 'bookmark.deleteFailed', async () => {
      const result = await api.deleteDraft({ bookmarkId: draft.bookmarkId, scope: draft.scope });
      if (!result?.ok) throw new Error(result?.error);
      return t('bookmark.draftDiscarded');
    }));
  });
  listEl.querySelectorAll('.bm:not(.bm-draft)').forEach((row, index) => {
    const b = rows[index];
    const open = row.querySelector('.bm-open');
    const update = row.querySelector('.bm-update');
    const rename = row.querySelector('.bm-rename');
    const remove = row.querySelector('.bm-delete');
    open.disabled = rename.disabled = remove.disabled = readOnly;
    update.disabled = readOnly || !hasContent() || (state.activeBookmark?.id === b.id && canvasStatus().kind === 'saved');
    update.title = t('bookmark.updateTarget', { name: b.name });
    wireOpen(row, open, () => hooks.applyBookmark(b));
    update.addEventListener('click', () => saveUpdateByBookmark(b, update));
    rename.addEventListener('click', () => editName(row, b, rename));
    remove.addEventListener('click', () => write(remove, 'bookmark.deleteFailed', async () => {
      const result = await api.deleteBookmark(b.id);
      if (!result?.ok) throw new Error(result?.error);
      if (state.activeBookmark?.id === b.id) installBinding(null);
      return t('bookmark.deleted');
    }));
  });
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
      void saveUpdateByBookmark(state.activeBookmark, el);
    }),
    actionButton(t('bookmark.takeTheirs'), (el) => void write(el, 'bookmark.openFailed', async () => {
      await hooks.applyBookmark(bm, { discard: true });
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
  const actions = row.querySelector('.bm-actions');
  const buttons = [...actions.children];
  name.innerHTML = `<input class="bm-rename-input" type="text" maxlength="80"
    aria-label="${esc(t('project.rename'))}" style="box-sizing: border-box; width: 100%; font: inherit">`;
  actions.innerHTML = `
    <button type="button" class="bm-rename-save primary">${esc(t('common.save'))}</button>
    <button type="button" class="bm-rename-cancel">${esc(t('common.cancel'))}</button>`;
  const input = name.querySelector('input');
  const saveButton = actions.querySelector('.bm-rename-save');
  const cancelButton = actions.querySelector('.bm-rename-cancel');
  input.value = bookmark.name;

  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (!event.isComposing) cancelButton.click();
    } else if (event.key === 'Enter' && event.target === input && !event.isComposing) {
      event.preventDefault();
      saveButton.click();
    }
  };
  row.addEventListener('keydown', onKey);
  cancelButton.addEventListener('click', () => {
    row.removeEventListener('keydown', onKey);
    name.textContent = bookmark.name;
    actions.replaceChildren(...buttons);
    feedback('');
    renameButton.focus();
    if (refreshPending) reloadBookmarks();
  });
  saveButton.addEventListener('click', async () => {
    if (writing) return;
    const nextName = input.value.trim();
    if (!nextName) {
      feedback(t('bookmark.needName'), true);
      input.focus();
      return;
    }
    input.readOnly = true;
    cancelButton.disabled = true;
    try {
      const saved = await write(saveButton, 'bookmark.failed', async () => {
        const result = await api.renameBookmark(bookmark.id, nextName);
        if (!result?.ok) throw new Error(result?.error);
        if (state.activeBookmark?.id === bookmark.id && result.bookmark) {
          installBinding(bookmarkMetadata(state.activeBookmark, result.bookmark, true));
        }
        return t('bookmark.updated');
      });
      if (saved) {
        row.removeEventListener('keydown', onKey);
        name.textContent = nextName;
      }
    } finally {
      input.readOnly = false;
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
  button.disabled = true;
  const projectId = state.view?.projectId;
  feedback('');
  try {
    const message = await action();
    if (message === undefined) return false;
    if (projectId === state.view?.projectId && modal?.classList.contains('show')) {
      feedback(message);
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
  }
}

async function saveUpdateByBookmark(bookmark, button) {
  if (!hasContent()) return feedback(t('bookmark.noRoot'), true);
  return write(button, 'bookmark.failed', async () => {
    const active = state.activeBookmark?.id === bookmark.id;
    const reply = active ? await hooks.updateActiveBookmark() : await hooks.requestBookmarkSave(api.updateBookmark,
      { id: bookmark.id, expectedRevision: bookmark.revision });
    if (reply?.result?.status === 404) throw new Error(t('bookmark.deletedElsewhere', { name: bookmark.name }));
    if (!reply?.isCurrent()) return;
    const { result, fingerprint } = reply;
    if (result?.conflict) {
      refreshPending = true;
      throw new Error(t('bookmark.conflict', { name: bookmark.name }));
    }
    if (!result?.ok || !result.bookmark) throw new Error(result?.error || t('bookmark.failed'));
    if (active) return t('bookmark.updated');
    const bm = result.bookmark;
    installBinding({ ...bindingFor(bm), baseFingerprint: fingerprint });
    return t('bookmark.updated');
  });
}

function save(name, button) {
  if (state.at || state.view?.comparison) return;
  if (!name) return feedback(t('bookmark.needName'), true);
  if (!hasContent()) return feedback(t('bookmark.noRoot'), true);
  return write(button, 'bookmark.failed', async () => {
    // 另存只创建；更新已有范围必须走携带 revision 的更新入口。
    const reply = await hooks.requestBookmarkSave(api.saveBookmark, { name, createOnly: true });
    if (!reply?.isCurrent()) return;
    const { result, fingerprint } = reply;
    if (result?.status === 409 && result.code !== 'duplicate') throw new Error(t('project.retryAfterSwitch'));
    if (result?.code === 'duplicate') {
      nameInput.focus();
      nameInput.select();
      throw new Error(t('bookmark.duplicateName'));
    }
    if (!result?.ok) throw new Error(result?.error);
    if (result.bookmark) installBinding({ ...bindingFor(result.bookmark), baseFingerprint: fingerprint });
    if (button !== saveBtn) return t('bookmark.updated');
    if (nameInput.value.trim() === name) nameInput.value = '';
    return t('bookmark.saved');
  });
}

const saveCurrent = () => save(nameInput.value.trim(), saveBtn);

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

wireModals();
modal?.addEventListener('cg:modal-closed', () => {
  renderSeq++;
  listEl.replaceChildren();
});
document.addEventListener('callgraph:langchange', reloadBookmarks);
window.addEventListener('cg:bookmark-changed', reloadBookmarks);

export function reloadBookmarks() {
  if (!modal?.classList.contains('show')) return;
  if (writing || listEl.querySelector('.bm-rename-input')) refreshPending = true;
  else void render();
}
