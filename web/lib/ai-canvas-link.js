/**
 * 对话和画布之间的来回：把正文、路径图里指到的东西标在画布上，画布上用一条提示说明标着什么、怎样回去、怎样取消。
 *
 * 标出只是叠加显示。镜头只在标的东西一个都看不见、读者点「移到中间」或导览走到看不见的一步时才动，
 * 动过就能回到原来的画面。补上缺的节点和在画布上手动添加一样，不经过模型。
 */
import { t } from '../i18n.js';
import { h, iconButton, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { nameEl } from './ai-names.js';
import { backAiOverlay, clearAiOverlay, hasPreviousOverlay, overlayKey, setAiOverlay, showTourStep, stepTour, toggleAiOverlay } from './ai-overlay.js';
import { onCanvas } from './ai-refs.js';
import { animateCam, boxInViewport, getSafeViewport, zoomLimits } from './camera.js';
import { hooks } from './hooks.js';
import { selectNode } from './menu.js';
import { cam, els, state } from './state.js';

/** 移到中间时的最小比例：再小就看不清名字。单窗里放不下就一个一个看。 */
const READABLE = 1, READABLE_SINGLE = 1.25;
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

function boxOf(ids) {
  const wanted = new Set(ids), nodes = (state.view?.nodes || []).filter(node => wanted.has(node.id));
  if (!nodes.length) return null;
  const x = Math.min(...nodes.map(n => n.x)), y = Math.min(...nodes.map(n => n.y));
  return { x, y, w: Math.max(...nodes.map(n => n.x + n.w)) - x, h: Math.max(...nodes.map(n => n.y + n.h)) - y };
}
const nodeOf = id => state.view?.nodes?.find(node => node.id === id);
/** 历史画面和比较视图不能改。 */
const canAdd = () => !state.at && !state.view?.comparison;

/**
 * single：单窗布局的 matchMedia。about(id)：名字、种类、车型标记，工程里没有时 missing 为真；known(ids) 等到问清楚。
 * showCanvas()：单窗里换到画布。backToText(overlay)：回到点出这次高亮的那句话。openAssistant()：单窗里回到助手。
 * report(取文字, 是否出错)：给读者的一句话。
 */
export function createCanvasLink({ single, about, known, showCanvas, backToText, openAssistant, report }) {
  const floating = h('div.cv-bar', { id: 'aiOverlayFloat', hidden: true, role: 'region' });
  const hud = h('div.cv-bar.tour', { id: 'aiPresentationHud', hidden: true, role: 'region' });
  const slot = h('div.ax.cv-slot', { hidden: true }, floating, hud);
  // 读屏的播报不放在提示条里：提示条收起来时也要说得出「已取消」。
  const said = h('span.sr', { role: 'status' });
  els.cv?.parentElement?.append(h('div.ax', null, said));

  let home = null; // 移动镜头之前的画面 { cam, view }；画布换过内容就不再能回去
  let added = null; // 刚从提示条加进画布的 { key, ids }
  let adding = false, at = 0; // at：单窗里逐个看到第几个
  let left = false; // 单窗里从助手过来的，还没有回去

  /* ---------- 镜头 ---------- */

  function moveTo(box, readable) {
    const view = getSafeViewport(24), bar = single.matches ? 70 : 0, height = view.height - bar;
    const whole = Math.min((view.width - 40) / box.w, (height - 60) / box.h);
    const k = Math.min(Math.max(zoomLimits().min, Math.min(whole, Math.max(cam.k, readable))), zoomLimits().max);
    if (home?.view !== state.view) home = { cam: { ...cam }, view: state.view };
    animateCam({ k, x: view.left + view.width / 2 - (box.x + box.w / 2) * k, y: view.top + height / 2 - (box.y + box.h / 2) * k }, reduced.matches ? 1 : 300);
  }
  /** 单窗里要不要一个一个看：整条放进来字就太小了。 */
  function walking(ids) {
    const box = single.matches && ids.length > 1 && boxOf(ids), view = getSafeViewport(24);
    return Boolean(box) && Math.min(view.width / box.w, (view.height - 70) / box.h) < READABLE_SINGLE;
  }
  function centre() {
    const ids = shown(), box = boxOf(walking(ids) ? [ids[at]] : ids);
    if (box) moveTo(box, single.matches ? READABLE_SINGLE : READABLE);
    paint();
  }
  /** 刚标出时：看得见就不动镜头，一个都看不见才移过去。单窗里画布小，总是移到能看清的大小。 */
  function look() {
    at = 0;
    const ids = shown();
    if (ids.length && (single.matches || !ids.some(id => boxInViewport(nodeOf(id))))) centre();
  }
  function goHome() {
    if (home?.view === state.view) animateCam({ ...home.cam }, reduced.matches ? 1 : 300);
    home = null;
    paint();
  }

  /* ---------- 标出 ---------- */

  const shown = () => (state.aiOverlay?.nodeIds || []).filter(onCanvas);
  const nameOf = id => [about(id).tag, about(id).name].filter(Boolean).join(' ');

  function announce() {
    const overlay = state.aiOverlay;
    if (!overlay) { said.textContent = t('ai.mark.cleared'); return; }
    said.textContent = shown().length ? t('ai.mark.said', { n: shown().length, total: overlay.nodeIds.length }) : t('ai.mark.none');
  }
  function mark(overlay) {
    showCanvas();
    if (toggleAiOverlay(overlay)) look();
    announce();
  }

  /** 用户自己加入，和在画布上手动添加一样；只加工程里还有的。加完标出来，加了什么一眼看得到。 */
  async function add(ids) {
    if (adding || !canAdd()) return;
    const before = new Set((state.view?.nodes || []).map(node => node.id)), missing = ids.filter(id => !before.has(id));
    const isVar = id => id.startsWith('var::');
    const selected = state.selected, canvas = state.canvas, view = state.view;
    const current = () => canvas === state.canvas && view?.projectId === state.view?.projectId && canAdd();
    adding = true;
    paint();
    try {
      await known(missing);
      // 等名册返回时，用户可能已切换工程或书签。缺失的完整 ID 不能用同名项代替。
      if (!current() || state.view !== view) return;
      const real = missing.filter(id => {
        const item = about(id);
        return !item.missing && item.id === id;
      });
      if (real.length) await hooks.addFunction(real.filter(id => !isVar(id)), { varIds: real.filter(isVar) });
    } catch (error) {
      if (current()) report(() => t('ai.mark.addFailed', { error: error.message || String(error) }), true);
      return;
    } finally {
      adding = false;
      paint();
    }
    if (!current()) return;
    // 加进来的已经标着，不再顺手选中它：选中会把别的都压暗。
    if (!selected && ids.includes(state.selected)) selectNode(null);
    const now = missing.filter(id => !before.has(id) && nodeOf(id));
    added = now.length ? { key: state.aiOverlay?.key, ids: now } : null;
    if (missing.length > now.length) report(() => t('ai.mark.addPart', { n: now.length, total: missing.length }), true);
    paint();
    announce();
  }
  async function undoAdd() {
    const { ids } = added;
    added = null;
    try { await hooks.removeFunctions(ids.filter(onCanvas)); } catch (error) { report(() => t('ai.mark.addFailed', { error: error.message || String(error) }), true); }
    paint();
  }

  /* ---------- 提示条 ---------- */

  /** 两端是同一款车时标记只写一次。 */
  const end = (id, before) => {
    const item = about(id), call = item.kind !== 'var';
    return [item.tag && item.tag !== (before && about(before).tag) ? h('span.tag', null, item.tag) : null, h('b', { title: id }, nameEl(item.name, { call, max: 30 }))];
  };
  function what(overlay) {
    const { kind, nodeIds } = overlay, label = overlay.label || overlay.title, flow = overlay.action === 'play_flow';
    const line = (mark, word, ...who) => [icon(mark), h('span.kd', null, word), h('span.who', null, who)];
    if (kind === 'tour') return line('play', t('ai.mark.tour'), h('b', null, label));
    if (kind === 'one' || (!label && nodeIds.length === 1)) return line('target', t(about(nodeIds[0]).kind === 'var' ? 'manual.kindVar' : 'manual.kindFn'), end(nodeIds[0]));
    if (kind === 'data') return line('data', t(flow ? 'ai.mark.dataFlow' : 'ai.mark.data'), overlay.variable ? end(overlay.variable) : h('b', null, label));
    if (kind === 'path' && overlay.from && overlay.to) return line('path', t(flow ? 'ai.mark.pathFlow' : 'ai.mark.path'), end(overlay.from), icon('arr', true), end(overlay.to, overlay.from));
    // 模型直接指定的，没有起点和终点：写它给的说明。
    return line(flow ? 'flow' : 'spark', t(flow ? 'ai.mark.flow' : 'ai.mark.marked'), h('b', null, label || t('ai.mark.count', { n: nodeIds.length })));
  }

  const button = (key, label, onclick, { ic, title, disabled } = {}) =>
    h('button.b', { type: 'button', 'data-key': key, onclick, title, disabled }, ic ? icon(ic, true) : null, h('span', null, label));

  function actions(overlay) {
    const missing = overlay.nodeIds.filter(id => !onCanvas(id)), here = shown(), tour = state.presentation, out = [];
    if (single.matches) out.push(button('assistant', t('ai.mark.assistant'), () => goBack(overlay), { ic: 'prev' }));
    if (added && added.key === overlay.key && added.ids.some(onCanvas)) {
      out.push(h('span.done', null, icon('check', true), t('ai.mark.added', { n: added.ids.length })), button('undo', t('ai.mark.undoAdd'), undoAdd));
    } else if (missing.length && canAdd()) {
      const label = adding ? t('ai.mark.adding') : t(here.length ? 'ai.mark.missing' : 'ai.mark.absent', { n: missing.length });
      out.push(button('add', label, () => add(missing), { ic: 'add', disabled: adding, title: missing.slice(0, 12).map(nameOf).join('\n') }));
    } else if (missing.length) out.push(h('span.mut', null, t('ai.mark.absentHere', { n: missing.length })));
    if (tour) {
      const last = tour.steps.length - 1, step = tour.activeIndex || 0;
      out.push(h('span.pager', null, iconButton('prev', t('ai.hudPrev'), () => goStep(-1), { id: 'aiPresPrev', 'data-key': 'prev', disabled: step <= 0 }),
        h('span.num', { id: 'aiPresHudCounter' }, `${step + 1}/${last + 1}`),
        iconButton('next', t('ai.hudNext'), () => goStep(1), { id: 'aiPresNext', 'data-key': 'next', disabled: step >= last })));
    } else if (walking(here)) {
      const walk = by => () => { at = Math.max(0, Math.min(here.length - 1, at + by)); centre(); };
      out.push(h('span.pager', null, iconButton('prev', t('ai.mark.prevNode'), walk(-1), { 'data-key': 'prev', disabled: at <= 0 }),
        h('span.num', null, `${Math.min(at, here.length - 1) + 1}/${here.length}`),
        iconButton('next', t('ai.mark.nextNode'), walk(1), { 'data-key': 'next', disabled: at >= here.length - 1 })));
    }
    // 单窗地方小，只留走动、补上和取消；回到助手排在最前。
    if (single.matches) { /* 不移动、不回看 */ }
    else if (home?.view === state.view) out.push(button('camera', t('ai.mark.home'), goHome, { ic: 'undo', title: t('ai.mark.homeHint') }));
    else if (here.length) out.push(button('camera', t('ai.mark.centre'), centre, { ic: 'center' }));
    if (overlay.origin && !single.matches) out.push(button('text', t('ai.mark.text'), () => backToText(overlay), { ic: 'bubble', title: t('ai.mark.textHint') }));
    if (hasPreviousOverlay() && !single.matches) out.push(button('previous', t('ai.mark.previous'), () => { if (backAiOverlay()) look(); announce(); }, { ic: 'undo' }));
    const off = button('off', tour ? t('ai.hudClose') : t('ai.mark.off'), () => { clearAiOverlay(); announce(); }, { title: t('ai.overlayClearHint') });
    if (tour) off.id = 'aiPresClose';
    if (!single.matches) off.append(h('kbd', null, 'Esc'));
    return [...out, off];
  }

  /** 单窗里回到助手：有高亮时回到点出它的那句话。 */
  function goBack(overlay) {
    if (overlay?.origin) backToText(overlay); else openAssistant();
  }
  function goStep(by) {
    stepTour(by);
    const here = shown();
    // 导览走到的这一步要看得见。
    if (here.length && !here.every(id => boxInViewport(nodeOf(id)))) centre();
    announce();
  }

  /** 图例在画布顶上正中，提示条排在它下面；单窗里放在画布底部，手够得着。 */
  function place() {
    const host = single.matches ? els.cv?.parentElement : els.cv?.parentElement?.querySelector('.canvas-status');
    if (host && slot.parentElement !== host) host.append(slot);
    slot.classList.toggle('low', single.matches);
  }
  function paint() {
    const overlay = state.aiOverlay, tour = Boolean(overlay && state.presentation), plain = !overlay && left && single.matches;
    const bar = tour ? hud : floating, focused = slot.contains(document.activeElement) && document.activeElement.dataset.key;
    floating.hidden = tour || (!overlay && !plain);
    hud.hidden = !tour;
    slot.hidden = floating.hidden && hud.hidden;
    if (slot.hidden) return;
    place();
    bar.setAttribute('aria-label', t(tour ? 'ai.hud' : 'ai.mark.bar'));
    if (plain) put(bar, h('span.acts', null, button('assistant', t('ai.mark.assistant'), openAssistant, { ic: 'prev' })));
    else put(bar, h('span.what', null, what(overlay)), h('span.acts', null, actions(overlay)));
    // 按钮重画过，键盘焦点留在同一个按钮上；它不在了就落到取消。
    if (focused) (bar.querySelector(`[data-key="${focused}"]:not(:disabled)`) || bar.querySelector('[data-key=off]'))?.focus({ preventScroll: true });
  }

  document.addEventListener('cg:ai-overlay-changed', () => {
    if (!state.aiOverlay) home = null;
    if (added && added.key !== state.aiOverlay?.key) added = null;
    paint();
  });
  let nodes = null;
  document.addEventListener('cg:canvas-selection', () => {
    if (state.view?.nodes === nodes) return;
    nodes = state.view?.nodes;
    if (state.aiOverlay) paint();
  });
  document.addEventListener('callgraph:langchange', paint);
  single.addEventListener('change', paint);
  place();

  return {
    /** 一个函数或变量。再点一次取消。 */
    markOne: (id, origin) => mark({ action: 'highlight', kind: 'one', key: overlayKey([id]), nodeIds: [id], edgeKeys: [], origin }),
    /** 一条路径、一组读写。再点一次取消；标出和播放之间直接切换。 */
    toggle: mark,
    /** 都不在画布上：先加入，再标出来。 */
    async addAndMark(overlay) {
      if (!canAdd() || adding) return;
      showCanvas();
      setAiOverlay(overlay);
      await add(overlay.nodeIds);
      if (state.aiOverlay?.key === overlay.key) look();
    },
    startTour(presentation, origin) {
      showCanvas();
      showTourStep(presentation, 0, origin);
      const here = shown();
      if (here.length && (single.matches || !here.every(id => boxInViewport(nodeOf(id))))) centre();
      announce();
    },
    clear() { clearAiOverlay(); announce(); },
    /** 单窗里离开了助手、又回来了。 */
    left(value) { left = value; paint(); },
    paint,
  };
}
