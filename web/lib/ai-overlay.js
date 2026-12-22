/**
 * AI 临时高亮的唯一入口。
 *
 * 高亮只是叠加在画布上的显示，不进撤销栈，也不写布局和书签。设置与取消都从这里走，
 * 助手卡片上的按钮、画布提示条和画布本身才不会各说各话。
 */
import { t } from '../i18n.js';
import { els, state } from './state.js';
import { draw } from './render.js';

let bar = null;

/** 导览自带控制条，单独的高亮才需要提示条说明「现在高亮着什么、怎么取消」。 */
function renderBar() {
  const overlay = state.presentation ? null : state.aiOverlay;
  if (!overlay && !bar) return;
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'aiOverlayFloat';
    bar.className = 'pair-flow-float ai-overlay-float';
    bar.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.className = 'pair-float-txt';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.addEventListener('click', () => clearAiOverlay());
    bar.append(text, clear);
    (els.cv?.parentElement || document.body).appendChild(bar);
  }
  bar.hidden = !overlay;
  if (!overlay) return;
  const flow = overlay.action === 'play_flow';
  const [text, clear] = bar.children;
  text.textContent = text.title = t(flow ? 'ai.overlayFlow' : 'ai.overlayOn',
    { name: overlay.label || overlay.title || t(flow ? 'ai.flowAnimation' : 'ai.pathHighlight') });
  clear.textContent = t('ai.overlayClear');
  clear.title = t('ai.overlayClearHint');
}

/** 换上新的高亮或导览；两者都为空即清除。 */
export function setAiOverlay(overlay, presentation = null, { paint = true } = {}) {
  state.aiOverlay = overlay;
  state.presentation = presentation;
  renderBar();
  document.dispatchEvent(new CustomEvent('cg:ai-overlay-changed'));
  if (paint) draw({ geometryUnchanged: true });
}

/** 没有高亮时返回 false，调用方可以继续处理这次按键。 */
export function clearAiOverlay() {
  if (!state.aiOverlay && !state.presentation) return false;
  setAiOverlay(null);
  return true;
}

/** 同一个按钮第二次点击就是取消；换一条链路或换一种显示则直接切过去。 */
export function toggleAiOverlay(overlay) {
  setAiOverlay(state.aiOverlay?.key === overlay.key ? null : overlay);
}

document.addEventListener('callgraph:langchange', renderBar);
