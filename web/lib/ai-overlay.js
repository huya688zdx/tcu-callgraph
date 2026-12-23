/**
 * AI 临时高亮的唯一入口：画布上此刻标着什么、从哪里点出来的、上一次标的是什么。
 *
 * 高亮只是叠加在画布上的显示，不进撤销栈，也不写布局和书签，更不移动镜头。设置与取消都从这里走；
 * 正文、路径图、画布提示条只听 cg:ai-overlay-changed，自己不记状态，才不会各说各话。
 *
 * overlay：
 *   action   highlight 标出 | play_flow 沿方向播放 | spotlight（外部程序）
 *   nodeIds edgeKeys   标的是哪些，包括此刻不在画布上的
 *   kind     one 一个函数或变量 | path 调用路径 | data 读写 | tour 导览；模型直接指定的没有这一项
 *   key      标的是哪一处。同一处在标出和播放之间切换不算新的一次高亮
 *   origin   从对话的哪里点出来的，「回到原文」用
 */
import { state } from './state.js';
import { draw } from './render.js';

/** 「上一个高亮」最多往回这么多次。 */
const MAX_BACK = 20;
let previous = []; // { overlay, presentation }

export const overlayKey = (nodeIds, edgeKeys = []) => JSON.stringify([nodeIds, edgeKeys]);
export const isMarked = key => key != null && state.aiOverlay?.key === key;

const samePlace = (overlay, presentation) => (presentation?.steps && presentation.steps === state.presentation?.steps) || isMarked(overlay?.key);

function show(overlay, presentation, paint = true) {
  state.aiOverlay = overlay;
  state.presentation = presentation;
  document.dispatchEvent(new CustomEvent('cg:ai-overlay-changed'));
  if (paint) draw({ geometryUnchanged: true });
}

/** 换上新的高亮或导览；两者都为空即清除。 */
export function setAiOverlay(overlay, presentation = null, { paint = true } = {}) {
  if (!overlay && !presentation) previous = [];
  else if (state.aiOverlay && !samePlace(overlay, presentation)) {
    previous = [...previous, { overlay: state.aiOverlay, presentation: state.presentation }].slice(-MAX_BACK);
  }
  show(overlay, presentation, paint);
}

/** 没有高亮时返回 false，调用方可以继续处理这次按键。 */
export function clearAiOverlay() {
  if (!state.aiOverlay && !state.presentation) return false;
  setAiOverlay(null);
  return true;
}

/** 同一个按钮第二次点击就是取消；换一处或换一种显示则直接切过去。返回现在是不是标着。 */
export function toggleAiOverlay(overlay) {
  const on = !(isMarked(overlay.key) && state.aiOverlay.action === overlay.action);
  setAiOverlay(on ? overlay : null);
  return on;
}

export const hasPreviousOverlay = () => previous.length > 0;
/** 换回上一次标的那一处。 */
export function backAiOverlay() {
  const last = previous.at(-1);
  if (!last) return false;
  previous = previous.slice(0, -1);
  show(last.overlay, last.presentation);
  return true;
}

/* ---------- 导览 ---------- */

export const tourKey = presentation => JSON.stringify(['tour', presentation.steps.map(step => step.nodeIds)]);

/** 停在导览的第 index 步。不自动开始，由读者点「逐步看」或画布上的按钮。 */
export function showTourStep(presentation, index = 0, origin = state.aiOverlay?.origin) {
  const steps = presentation?.steps || [];
  if (!steps.length) return;
  const at = Math.max(0, Math.min(steps.length - 1, index)), step = steps[at];
  setAiOverlay({
    action: 'highlight', kind: 'tour', key: tourKey(presentation), origin,
    nodeIds: step.nodeIds || [], edgeKeys: step.edgeKeys || [], label: step.title || presentation.title,
  }, { ...presentation, activeIndex: at });
}
export const stepTour = by => state.presentation && showTourStep(state.presentation, (state.presentation.activeIndex || 0) + by);
