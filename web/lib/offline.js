/** 离线查看器：绘图、节点/层级拖动和折线路由直接使用 GUI 模块。 */
import { state, cam, els, applyTheme } from './state.js';
import { api } from './api.js';
import { applyI18n, t } from '../i18n.js';
import { hooks } from './hooks.js';
import { resize } from './render.js';
import { fit, focusBox, constrainCam } from './camera.js';
import { loadVars, renderVars, renderDetail } from './panels.js';
import { pushHistory, undo, redo } from './history.js';
import { buildSVG } from './svg.js';
import { buildPNG, saveExport } from './export.js';
import './interact.js';
import './ui-select.js';

const saved = window.__EXPORT.snapshot;
applyI18n();
// 导出时的主题色先落回 THEME，离线页与原界面所见一致（file:// 下没有原 localStorage）
applyTheme(saved.theme);
state.view = saved.view;
state.variants = saved.variants || null;
state.root = saved.view.root;
state.roots = saved.view.roots || [state.root];
state.selected = saved.selected;
state.ctxBox = saved.ctxBox;
state.vars = new Set(saved.vars);
state.hiddenVars = new Set(saved.hiddenVars);
Object.assign(cam, saved.cam);

// 面板查询从导出时的完整数据读取，不用图中的局部边反推调用与变量数据。
api.node = async (id) => saved.details[id] || { error: t('offline.nodeMissing') };
api.vars = async () => ({ list: saved.variables });
api.project = async () => saved.project;
// 拖线、撤销仅更新当前离线页面，不访问原工程。
api.overlay = api.layout = async () => ({ ok: true });
hooks.renderDetail = renderDetail;
hooks.loadView = async (id) => {
  const n = state.view.nodes.find((n) => n.id === id);
  if (n) { state.selected = id; await renderDetail(id); focusBox(n); }
};

// 快照不能扫描源码或增删未导出的节点；保留完整清单与入图状态供查看。
const disableVars = () => {
  for (const input of els.vars.querySelectorAll('input[type="checkbox"]')) {
    input.disabled = true;
    input.title = t('offline.vars');
  }
};
new MutationObserver(disableVars).observe(els.vars, { childList: true, subtree: true });
els.cv.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);
window.addEventListener('resize', () => { constrainCam(); resize(); });
document.getElementById('offlineFit').addEventListener('click', fit);
for (const [id, extension, build] of [
  ['offlinePng', 'png', buildPNG],
  ['offlineSvg', 'svg', () => new Blob([buildSVG()], { type: 'image/svg+xml' })],
]) {
  document.getElementById(id).addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try { await saveExport(extension, await build()); }
    catch (error) { alert(t('app.exportFailed', { error: error.message })); }
    finally { button.disabled = false; }
  });
}
document.addEventListener('keydown', (e) => {
  if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
    renderDetail(state.selected); renderVars();
  } else if (e.key.toLowerCase() === 'f') fit();
});

await loadVars();
await renderDetail(state.selected);
// 画布尺寸不同时只补偿中心差，保留导出时的缩放和浏览位置。
cam.x += (els.cv.clientWidth - saved.width) / 2;
cam.y += (els.cv.clientHeight - saved.height) / 2;
constrainCam();
resize();
pushHistory();
window.__cg = { get view() { return state.view; }, cam };
