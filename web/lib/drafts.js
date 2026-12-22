/**
 * 没保存的画布改动（草稿）
 *
 * 离开一份画布时把它存到自己的书签名下，再打开时摆回画布并删掉存档。
 * 同一份改动要么在画布上、要么在草稿里，不留两份，否则保存之后旧的那份会冒出来。
 */
import { t } from '../i18n.js';
import { api, clientId } from './api.js';
import { cam, currentViewScope, isUnsaved, scopeFingerprint, state } from './state.js';

/** 本窗口存过的草稿和它的范围；撤销跳转会把画布带回来，那时存档就多余了。 */
const parked = new Map();
const keyOf = (bookmarkId) => state.view?.projectId + ':' + bookmarkId;

/** 当前书签下没保存的画布，没有改动时为 null。canvas 默认取画布现状，回看期间由调用方给出原画布。 */
export function unsavedCanvas(canvas = { ...currentViewScope(), cam: { ...cam } }) {
  if (!isUnsaved(canvas)) return null;
  const bm = state.activeBookmark;
  const { cam: camera, ...scope } = structuredClone(canvas);
  return { bookmarkId: bm?.id ?? 0, name: bm?.name, scope, cam: camera, owner: clientId,
    baseFingerprint: bm?.baseFingerprint, baseRevision: bm?.revision };
}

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
