/**
 * 图例上的「函数调用」「数据流向」也是开关，位置、线样和文字都不变。
 * 点一下只看这一种线，再点一下恢复。筛选始终不扩图。
 * 导出的页面也用它，不需要服务端。
 */
import { t } from '../i18n.js';
import { state } from './state.js';
import { hooks } from './hooks.js';
import { draw } from './render.js';
import { isDataEdge } from './edge-flow.js';

const legend = document.getElementById('legend');
const reset = document.createElement('button');
reset.id = 'clearLegend';
reset.type = 'button';
reset.hidden = true;
legend.append(reset);
reset.onclick = () => { state.lines = null; draw(); };

function sync() {
  reset.hidden = !state.lines;
  const label = t('quick.clearFilter') + ' ×';
  if (reset.textContent !== label) reset.textContent = label;
  const pressed = { data: state.lines === 'data', call: state.lines === 'call' };
  for (const button of legend.querySelectorAll('[data-lines]')) {
    const now = String(pressed[button.dataset.lines]);
    if (button.getAttribute('aria-pressed') !== now) button.setAttribute('aria-pressed', now);
  }
}

legend.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || !event.target.matches('[data-lines]')) return;
  event.preventDefault();
  if (!event.repeat) event.target.click();
});
legend.addEventListener('click', (event) => {
  const button = event.target.closest('[data-lines]');
  if (!button || !state.view) return;
  const kind = button.dataset.lines, pressed = button.getAttribute('aria-pressed') === 'true';
  hooks.hideNotice?.();
  state.ask = null;
  if (!pressed && kind === 'data' && !state.view.edges.some(isDataEdge)) {
    hooks.showNotice?.(t(state.view.nodes.length ? 'legend.noData' : 'legend.empty'));
  }
  state.lines = pressed ? null : kind;
  draw();
});
hooks.painted.push(sync);
