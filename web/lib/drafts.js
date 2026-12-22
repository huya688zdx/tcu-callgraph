/**
 * 没保存的画布改动（草稿）
 *
 * 离开一份画布时把它存到自己的书签名下，再打开时摆回画布并删掉存档。
 * 同一份改动要么在画布上、要么在草稿里，不留两份，否则保存之后旧的那份会冒出来。
 */
import { t } from '../i18n.js';
import { api, clientId } from './api.js';
import { cam, currentViewScope, isUnsaved, scopeFingerprint, state } from './state.js';

/**
 * 画布是哪个窗口改出来的。打开工程时会接着上一个窗口留下的画布，没改动之前仍算那个窗口的：
 * 它若还开着并保存了书签，这里存的同一份旧样子就跟着作废。换成另一份画布后不再有来处。
 */
let inherited = null;
const canvasKey = (scope) => (state.activeBookmark?.id ?? 0) + ' ' + scopeFingerprint(scope);
export const inheritCanvas = (owner) => { inherited = owner && { owner, key: canvasKey(currentViewScope()) }; };
export const canvasOwner = (scope = currentViewScope()) => (inherited?.key === canvasKey(scope) ? inherited.owner : clientId);
export const canvasOrigin = () => inherited?.owner ?? null;

/** 本窗口存过的草稿和它的范围；撤销跳转会把画布带回来，那时存档就多余了。 */
const parked = new Map();
const keyOf = (bookmarkId) => state.view?.projectId + ':' + bookmarkId;

/** 要离开的画布和它的书签。canvas 默认取画布现状，回看期间由调用方给出原画布。 */
export function leavingCanvas(canvas = { ...currentViewScope(), cam: { ...cam } }) {
  const bm = state.activeBookmark;
  const { cam: camera, ...scope } = structuredClone(canvas);
  return { bookmarkId: bm?.id ?? 0, name: bm?.name, scope, cam: camera, owner: canvasOwner(scope),
    baseFingerprint: bm?.baseFingerprint, baseRevision: bm?.revision, unsaved: isUnsaved(scope) };
}

/** 没有改动、或用户不要改动了：本窗口的画布被别的窗口顶掉时存下的旧样子也不能再留。 */
export const dropDraft = ({ bookmarkId, scope, owner }) => api.deleteDraft({ bookmarkId, scope, owner });

export async function parkDraft(draft) {
  parked.set(keyOf(draft.bookmarkId), scopeFingerprint(draft.scope));
  const result = await api.saveDraft(draft);
  if (!result?.ok) throw new Error(t('bookmark.draftFailed', { error: result?.error || '' }));
}

/** 画布上已经是这份草稿，删掉存档；存档内容不同（别的窗口后来存的）时服务端会留着。 */
export async function claimDraft(draft) {
  const bookmarkId = draft?.bookmarkId ?? state.activeBookmark?.id ?? 0;
  const scope = draft?.scope ?? currentViewScope();
  if (!draft && parked.get(keyOf(bookmarkId)) !== scopeFingerprint(scope)) return;
  parked.delete(keyOf(bookmarkId));
  await api.deleteDraft({ bookmarkId, scope });
}
