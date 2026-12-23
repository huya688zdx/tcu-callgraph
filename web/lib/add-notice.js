/** 画布左下角的一行说明：刚才那一下做了什么、画面外还有几个、怎么退回去。留到下一次操作或点 ×。 */
import { t } from '../i18n.js';
import { hooks } from './hooks.js';

const box = document.getElementById('addNotice');

export function hideNotice() {
  box.hidden = true;
  box.replaceChildren();
}

/** actions: [{ label, run, primary }]，最多两个。 */
export function showNotice(text, actions = []) {
  const button = (label, run, className = '') => {
    const el = Object.assign(document.createElement('button'), { type: 'button', className, textContent: label });
    el.addEventListener('click', () => { hideNotice(); run?.(); });
    return el;
  };
  const close = button('×', null, 'notice-close');
  close.setAttribute('aria-label', t('common.close'));
  box.replaceChildren(Object.assign(document.createElement('span'), { textContent: text }),
    ...actions.map(({ label, run, primary }) => button(label, run, primary ? 'primary' : '')), close);
  box.hidden = false;
}
hooks.showNotice = showNotice;
hooks.hideNotice = hideNotice;
// 换了语言，旧的一行读不懂也改不了
document.addEventListener('callgraph:langchange', hideNotice);
