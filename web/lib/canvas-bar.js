/** 画布左下角：撤销、重做、缩放、看全部，以及画布上有多少。原来这里只有一行灰字「8 / 9 · 71%」。 */
import { t } from '../i18n.js';
import { state, cam } from './state.js';
import { hooks } from './hooks.js';
import { fit, zoomBy, onScreen } from './camera.js';
import { hideNotice } from './add-notice.js';
import { openFamilies, closeStaleFamilies } from './family-view.js';

const $ = (id) => document.getElementById(id);
const bar = $('canvasBar');
let last = '';

/** 每次重画后调用，内容没变就不碰页面。 */
function sync() {
  const nodes = state.view?.nodes || [], lines = state.view?.edges.length || 0;
  const back = hooks.undoLabel(false), again = hooks.undoLabel(true), readOnly = state.at > 0;
  const lost = nodes.length > 0 && !nodes.some(onScreen), percent = Math.round(cam.k * 100);
  const vars = nodes.reduce((n, node) => n + (node.kind === 'var'), 0);
  const families = !window.__EXPORT && !readOnly && !state.view?.comparison && !!state.view?.variableFamilies?.length;
  closeStaleFamilies();
  const now = [nodes.length, vars, lines, percent, back, again, readOnly, lost, families, document.documentElement.lang].join('|');
  if (now === last) return;
  last = now;
  bar.hidden = !nodes.length && !back && !again;
  $('familyToggle').hidden = !families;
  for (const id of ['zoomOut', 'zoomText', 'zoomIn', 'fitView', 'canvasCount']) $(id).hidden = !nodes.length;
  $('undoBtn').disabled = !back || readOnly;
  $('undoBtn').title = back ? t('undo.hint', { step: back }) : t('undo.none');
  $('redoBtn').hidden = !again || readOnly;
  $('redoBtn').title = t('redo.hint', { step: again });
  $('zoomText').textContent = `${percent}%`;
  $('fitView').textContent = t(lost ? 'view.lost' : 'view.fit');
  $('fitView').classList.toggle('primary', lost);
  $('canvasCount').textContent = [t('common.functionCount', { n: nodes.length - vars }), vars && t('common.variableCount', { n: vars }),
    t('view.lines', { n: lines })].filter(Boolean).join(' · ');
}

hooks.painted.push(sync);
$('familyToggle').addEventListener('click', openFamilies);
$('undoBtn').addEventListener('click', () => hooks.undo(false));
$('redoBtn').addEventListener('click', () => hooks.undo(true));
$('zoomOut').addEventListener('click', () => zoomBy(1 / 1.25));
$('zoomIn').addEventListener('click', () => zoomBy(1.25));
$('zoomText').addEventListener('click', () => zoomBy(1 / cam.k));
// 整张图都看得见了，「几个在画面外」那一行就不再成立。
$('fitView').addEventListener('click', () => { hideNotice(); fit(); });
document.addEventListener('callgraph:langchange', sync);
export { sync as syncCanvasBar };
