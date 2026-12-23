/**
 * 图例上的「函数调用」「数据流向」也是开关，位置、线样和文字都不变。
 * 没有选中函数时，点一下只看这一种线，再点一下恢复；选中了函数时，「数据流向」就是它旁边的那一句。
 * 导出的页面也用它，不需要服务端。
 */
import { t } from '../i18n.js';
import { state } from './state.js';
import { hooks } from './hooks.js';
import { draw } from './render.js';
import { isDataEdge } from './edge-flow.js';

const legend = document.getElementById('legend');
const DATA = ['data', 'writers', 'readers'];

function sync() {
  const { ask, lines } = state;
  const pressed = { data: ask ? DATA.includes(ask.kind) : lines === 'data', call: ask ? !DATA.includes(ask.kind) : lines === 'call' };
  for (const button of legend.querySelectorAll('[data-lines]')) {
    const now = String(pressed[button.dataset.lines]);
    if (button.getAttribute('aria-pressed') !== now) button.setAttribute('aria-pressed', now);
  }
}

legend.addEventListener('click', (event) => {
  const button = event.target.closest('[data-lines]');
  if (!button || !state.view) return;
  const kind = button.dataset.lines, pressed = button.getAttribute('aria-pressed') === 'true';
  const node = state.selected && state.view.nodes.find((n) => n.id === state.selected);
  hooks.hideNotice?.();
  if (kind === 'data' && node && node.kind !== 'var' && hooks.ask) return hooks.ask('data');
  state.ask = null;
  if (!pressed && kind === 'data' && !state.view.edges.some(isDataEdge)) {
    hooks.showNotice?.(t(state.view.nodes.length ? 'legend.noData' : 'legend.empty'));
    return draw({ cameraOnly: true });
  }
  state.lines = pressed ? null : kind;
  draw({ cameraOnly: true });
});
hooks.painted.push(sync);
