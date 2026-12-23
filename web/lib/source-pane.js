/**
 * 看源码：在画布下半部打开所在的整个函数，要看的那一行标黄。图还在上面，Esc 收起后画面回到原处。
 * 页面上所有「文件:行」都带 data-src-file / data-src-line，点一下走这里。
 */
import { getLang, t } from '../i18n.js';
import { state, cam, esc, nodeById } from './state.js';
import { api } from './api.js';
import { hooks } from './hooks.js';
import { animateCam } from './camera.js';

const pane = document.getElementById('sourcePane');
const main = document.querySelector('main');
let sequence = 0;
let opener = null;
let camBefore = null;

/** 可以点的源码位置。离线页面没有源码，只留文字。 */
export function sourceLink(file, line, text = `:${line}`) {
  if (!file || !(line > 0) || window.__EXPORT) return esc(text);
  return `<button type="button" class="src-link" data-src-file="${esc(file)}" data-src-line="${Number(line)}" title="${esc(t('source.openAt', { place: `${file}:${line}` }))}">${esc(text)}</button>`;
}

export const sourceOpen = () => !!pane && !pane.hidden;

export function closeSource() {
  if (!sourceOpen()) return false;
  sequence++;
  pane.hidden = true;
  pane.replaceChildren();
  // 打开时为了不挡住函数才移过画面，收起就放回去；期间自己动过画面则不管。
  if (camBefore && Math.abs(cam.x - camBefore.to.x) < 1 && Math.abs(cam.y - camBefore.to.y) < 1 && cam.k === camBefore.to.k) {
    animateCam(camBefore.from, 220);
  }
  camBefore = null;
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  opener = null;
  return true;
}

/** 宽窗口里源码盖住画布下半部：选中的函数被挡住时整张图上移，缩放不变。 */
function keepSelectedVisible() {
  const node = nodeById(state.selected);
  if (!node || getComputedStyle(pane).position === 'fixed') return;
  const top = node.y * cam.k + cam.y, bottom = (node.y + node.h) * cam.k + cam.y;
  const free = main.clientHeight - pane.offsetHeight - 92;
  if (bottom <= free || top < 0) return;
  const to = { x: cam.x, y: cam.y - (bottom - free), k: cam.k };
  camBefore = camBefore ? { from: camBefore.from, to } : { from: { ...cam }, to };
  animateCam(to, 220);
}

export async function openSource({ id = null, file = null, line = null }) {
  if (!pane) return;
  const seq = ++sequence;
  if (!sourceOpen()) opener = document.activeElement;
  pane.hidden = false;
  pane.innerHTML = `<div class="src-body" role="status">${esc(t('source.loading'))}</div>`;
  keepSelectedVisible();
  let data;
  try { data = await api.aiSource({ ...(id ? { id } : { file, line, whole: true }), language: getLang() }); } catch (error) { data = { error: error.message }; }
  if (seq !== sequence) return;
  const at = line || 0, place = data.ok ? `${data.file}:${at || data.from}` : `${file || ''}${at ? `:${at}` : ''}`, { name } = data.enclosing || {};
  const head = `<div class="src-head"><b>${esc(name ? `${name}()` : (data.file || file || '').split('/').pop())}</b>
    <span class="src-path">${esc(place)}</span>
    <button type="button" data-src-copy="${esc(place)}">${esc(t('source.copy'))}</button>
    <button type="button" data-src-close>${esc(t('source.close'))}</button></div>`;
  pane.innerHTML = head + (data.ok
    ? `<div class="src-body" tabindex="0">${data.lines.map((text, i) => {
      const number = data.from + i;
      return `<div class="src-row${number === at ? ' on' : ''}"${number === at ? ' aria-current="location"' : ''}><i>${number}</i><code>${esc(text) || ' '}</code></div>`;
    }).join('')}</div>`
    : `<div class="src-body" role="alert">${esc(t('source.failed', { reason: data.error || t('common.unknown') }))}</div>`);
  // 只滚源码自己：scrollIntoView 会把画布所在的整块也滚动一截。
  const body = pane.querySelector('.src-body'), row = pane.querySelector('.on');
  if (row) body.scrollTop = row.offsetTop - body.offsetTop - body.clientHeight / 2 + 10;
  pane.querySelector('[data-src-close]').focus({ preventScroll: true });
}
hooks.openSource = openSource;

document.addEventListener('click', (event) => {
  const link = event.target.closest?.('[data-src-file]');
  if (link) {
    event.preventDefault();
    event.stopPropagation();
    void openSource({ file: link.dataset.srcFile, line: Number(link.dataset.srcLine) });
    return;
  }
  if (event.target.closest?.('[data-src-close]')) closeSource();
  const copy = event.target.closest?.('[data-src-copy]');
  if (copy) navigator.clipboard?.writeText(copy.dataset.srcCopy).then(() => { copy.textContent = t('source.copied'); }).catch(() => {});
}, true);

// 源码开着时 Esc 先收源码，不清选中，也不退出别的状态。
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !sourceOpen() || document.querySelector('.modal.show') ||
      document.getElementById('ctxMenu')?.classList.contains('show')) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  closeSource();
}, true);
