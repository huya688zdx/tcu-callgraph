/**
 * 定位：把某个函数 / 文件框 / 目录容器放到视野中央并高亮一下。
 * 如果它当前不在视图里，先用它（或它下面的函数）作为入口重新加载。
 *
 * 只依赖 state / camera / render / hooks，不依赖 panels 或 menu，
 * 避免「文件树 → 定位 → 文件树」的循环引用。
 */
import { frameOf } from '/core/frames.js';
import { state, nodeById } from './state.js';
import { boxInViewport, focusBox } from './camera.js';
import { draw } from './render.js';
import { hooks } from './hooks.js';
import { renderLabelPanel } from './label-panel.js';
import { clearPairFlow } from './pair-flow.js';
import { applySelection } from './selection-state.js';

const FLASH_MS = 1500;

function flash(box) {
  if (!box) return;
  state.flash = { view: state.view, box, until: performance.now() + FLASH_MS, dur: FLASH_MS };
  draw({ selectionOnly: true });
}

const findNode = (id) => nodeById(id);

/** 定位到某个函数：选中、居中并闪一下。 */
export async function locateNode(id) {
  let n = findNode(id);
  if (!n) {
    await hooks.addFunction(id);
    n = findNode(id);
  }
  if (!n) return false;
  if (state.pairFlow) clearPairFlow({ paint: false });
  applySelection(state, { node: id, group: n.group });
  state.flash = { view: state.view, box: n, until: performance.now() + FLASH_MS, dur: FLASH_MS };
  hooks.renderDetail(id);
  hooks.renderVars?.();
  hooks.loadVars?.();
  renderLabelPanel();
  // 合并原本的 3 次连续 draw：居中动画首帧或直接重绘均会一并画上选中与闪烁
  focusBox(n);
  draw({ selectionOnly: true });
  return true;
}

/** 闪烁相邻节点，只有靠近视口边缘或超出视口时才平移。 */
export function peekNode(id) {
  const n = findNode(id);
  if (!n) return false;
  if (!boxInViewport(n, 60)) focusBox(n);
  flash(n);
  return true;
}

/**
 * 定位到文件框 / 目录容器
 * @param {'file'|'dir'} kind
 * @param {string} id 文件相对路径 或 目录路径（根目录是空串）
 * @param {string[]} fnIds 该文件/目录下的函数，用于它不在视图里时重新加载
 */
export async function locateBox(kind, id, fnIds = []) {
  const pick = (v) => (kind === 'file' ? v && v.groups : v && v.containers) || [];
  let box = frameOf(pick(state.view), id);

  if (!box) {
    const roots = fnIds.slice(0, 12); // 多入口加载，太多会把图撑爆
    if (!roots.length) return false;
    await hooks.loadView(roots, { fitOnLoad: false, binding: null, browsed: true });
    box = frameOf(pick(state.view), id);
  }
  if (!box) return false;
  if (state.pairFlow) clearPairFlow({ paint: false });
  applySelection(state, { box: { kind, id: box.id, path: box.path } });
  hooks.renderDetail(null);
  renderLabelPanel();
  focusBox(box, 70, { keepZoom: false });
  flash(box);
  return true;
}
