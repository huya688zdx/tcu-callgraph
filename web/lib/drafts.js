/**
 * 没保存的画布改动（草稿）
 *
 * 离开一份画布时把它存下来，再打开时摆回画布并删掉存档。
 * 同一份改动要么在画布上、要么在草稿里，不留两份，否则保存之后旧的那份会冒出来。
 */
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
  return { projectId: state.view?.projectId, canvas: canvasId(scope), bookmarkId: bm?.id ?? 0, name: bm?.name, scope, cam: camera,
    baseFingerprint: bm?.baseFingerprint, baseRevision: bm?.revision, unsaved, inherited: isInherited(scope) };
}

/**
 * 还没送到服务端的草稿操作，按先后排队，后发的删除不能抢先。
 * 最近画布只有一份，旧画布的改动没存下之前不能让新画布盖上去，所以存最近画布之前总要先送完这里的；
 * 送不出去就留着，下一次定时存档再试。每条都带着自己的工程，切了工程也送得对地方。
 */
const outbox = [];
let sending = null;
export const hasUnsentDrafts = () => outbox.length > 0;
/** 最早一份还没存下的改动，提示用户时说明是哪一份 */
export const unsentDraft = () => outbox.find(({ save }) => save)?.draft ?? null;

export function flushDrafts() {
  sending ??= (async () => {
    while (outbox.length) {
      const [{ save, draft }] = outbox;
      const result = await (save ? api.saveDraft : api.deleteDraft)(draft);
      // 内容本身不合规的再试也没用，不能让它一直挡着后面的
      if (result?.ok || result?.status === 400) outbox.shift();
      if (!result?.ok) throw Object.assign(new Error(result?.error), { status: result?.status });
    }
  })().finally(() => { sending = null; });
  return sending;
}

/**
 * 离开一份画布：有没保存的改动就存成草稿；没有、或用户不要了，就清掉它早先留下的样子。
 * 接来后没动过的画布可能还在别的窗口手里，那边的存档更新，不能盖也不能按编号删。
 * 换上新画布的同一步就排进队，后面接着存最近画布时送出，次序不会错。
 */
export function leaveCanvas({ inherited, unsaved, ...canvas }, { discard = false } = {}) {
  if (discard || !unsaved) dropDraft({ ...canvas, exact: inherited });
  else outbox.push({ save: true, draft: { ...canvas, ifAbsent: inherited, updatedAt: Date.now() } });
}

export function dropDraft({ projectId, canvas, bookmarkId, scope, exact }) {
  outbox.push({ draft: { projectId, canvas, bookmarkId, scope, exact } });
}

/** 草稿已经摆到画布上，或用户不要它了：存档可能刚被别的窗口更新过，内容对得上才删。 */
export const claimDraft = (draft) => dropDraft({ projectId: state.view?.projectId, ...draft, exact: true });

/** 书签和草稿取自同一时刻，最近的草稿在前；还在路上的也算，画布上的这一份不算。 */
export async function loadBookmarks() {
  const result = await api.bookmarks();
  const waiting = outbox.filter(({ save, draft }) => save && draft.projectId === state.view?.projectId).map(({ draft }) => draft).reverse();
  const drafts = [...waiting, ...result.drafts || []].filter((d, index, all) => all.findIndex((o) => o.canvas === d.canvas) === index);
  const here = scopeFingerprint(currentViewScope()), bookmarkId = state.activeBookmark?.id ?? 0;
  return { ...result, drafts: drafts.filter((d) => !isOnScreen(d.canvas) &&
    (state.at || d.bookmarkId !== bookmarkId || scopeFingerprint(d.scope) !== here)) };
}
