/**
 * 没保存的画布改动（草稿）
 *
 * 离开一份画布时把它存下来，再打开时摆回画布并删掉存档。
 * 同一份改动要么在画布上、要么在草稿里，不留两份，否则保存之后旧的那份会冒出来。
 */
import { t } from '../i18n.js';
import { api, clientId } from './api.js';
import { cam, currentViewScope, isUnsaved, scopeFingerprint, state } from './state.js';

const canvasPrint = (scope = currentViewScope()) => (state.activeBookmark?.id ?? 0) + ' ' + scopeFingerprint(scope);
const isInherited = (scope) => state.canvas.from?.print === canvasPrint(scope);

/**
 * 给刚装上的画布定编号。换一份画布就换编号，改动、另存和脱离书签都不换：
 * 草稿、撤销和窗口之间靠它认出「还是不是同一份」，不能只看属于哪个书签。
 * canvas 是撤销记录里的画布，或服务端那份画布的编号（刷新、别的窗口、AI 组图）：
 * 后者没改动之前仍算原来那份，改了才是本窗口自己的，免得两个窗口用同一个编号互相顶替。
 * created：这一步凭空建的未命名画布，撤销这一步就不用留；browsed：点一下就能重开的，没改过也不用留。
 */
export function installCanvas(canvas, { created = false, browsed = false } = {}) {
  // 撤销带回的若不是离开时的样子（中间换过画布却没留下撤销记录），它的草稿里还有别的改动，不能共用编号
  if (canvas?.id && (!canvas.left || canvas.left === canvasPrint())) { state.canvas = canvas; return; }
  if (canvas?.id) canvas = null;
  state.canvas = { id: crypto.randomUUID(), from: canvas ? { id: canvas, print: canvasPrint() } : null,
    created: created || browsed ? scopeFingerprint(currentViewScope()) : null, browsed };
}

export const canvasId = (scope) => (isInherited(scope) ? state.canvas.from.id : state.canvas.id);
export const isOnScreen = (id) => !!id && [state.canvas.id, state.canvas.from?.id].includes(id);
/** 上报最近画布用：是哪一份、接着哪一份、在哪个窗口 */
export const canvasFields = () => ({ canvas: canvasId(), from: state.canvas.from?.id ?? null, owner: clientId });

/**
 * 画布的书签被删掉了。没保存的改动仍记在它名下，撤销删除后还是它的草稿；
 * 没改过、又是用户自己删的，就不用替他留着。
 */
export function orphanCanvas(bookmark, kept) {
  if (kept) state.canvas.orphan = bookmark;
  else Object.assign(state.canvas, { browsed: true, created: scopeFingerprint(currentViewScope()) });
}

/** 要离开的画布和它的书签。canvas 默认取画布现状，回看期间由调用方给出原画布。 */
export function leavingCanvas(canvas = { ...currentViewScope(), cam: { ...cam } }) {
  const bm = state.activeBookmark ?? state.canvas.orphan;
  const { cam: camera, ...scope } = structuredClone(canvas);
  const unsaved = isUnsaved(scope);
  state.canvas.left = unsaved ? canvasPrint(scope) : null;
  return { canvas: canvasId(scope), bookmarkId: bm?.id ?? 0, name: bm?.name, scope, cam: camera,
    baseFingerprint: bm?.baseFingerprint, baseRevision: bm?.revision, unsaved, inherited: isInherited(scope) };
}

/**
 * 离开一份画布：有没保存的改动就存成草稿；没有、或用户不要了，就清掉它早先留下的样子。
 * 接来后没动过的画布可能还在别的窗口手里，那边的存档更新，不能盖也不能按编号删。
 */
export async function leaveCanvas({ inherited, unsaved, ...canvas }, { discard = false } = {}) {
  if (discard || !unsaved) return dropDraft({ ...canvas, exact: inherited });
  const result = await api.saveDraft({ ...canvas, ifAbsent: inherited });
  if (!result?.ok) throw new Error(t('bookmark.draftFailed', { error: result?.error || '' }));
}

export const dropDraft = ({ canvas, bookmarkId, scope, exact }) => api.deleteDraft({ canvas, bookmarkId, scope, exact });

/** 草稿已经摆到画布上：存档可能刚被别的窗口更新过，内容对得上才删。 */
export const claimDraft = (draft) => dropDraft({ ...draft, exact: true });

/** 书签和草稿取自同一时刻，最近的草稿在前。画布上的这一份不算草稿。 */
export async function loadBookmarks() {
  const result = await api.bookmarks();
  const here = scopeFingerprint(currentViewScope()), bookmarkId = state.activeBookmark?.id ?? 0;
  return { ...result, drafts: (result.drafts || []).filter((d) => !isOnScreen(d.canvas) &&
    (state.at || d.bookmarkId !== bookmarkId || scopeFingerprint(d.scope) !== here)) };
}
