/**
 * 选中一个函数后，旁边用几句话说出能做什么：谁调用了它、它调用了谁、数据流向哪里、看源码。
 * 数字前有「＋」表示点了会加入这么多个；没有就只是标出来。按下的那句留着颜色，再点一下恢复。
 * 有空位时放在函数下面或上面，会挡住函数、标题或它的连线时停在画布底部，并写上函数名。
 * 回看历史和比较时不能改画布，只标出已经在图上的。
 */
import { t } from '../i18n.js';
import { state, cam, nodeById } from './state.js';
import { api } from './api.js';
import { hooks } from './hooks.js';
import { draw } from './render.js';
import { sceneOf } from './scene-index.js';
import { onScreen } from './camera.js';
import { isDataEdge, edgeDirection } from './edge-flow.js';
import { previewAddition } from './expand.js';
import { analyseDataflow, drawableFlow } from './df.js';
import { openNodeMenu } from './interact.js';
import { locateNode } from './locate.js';
import { selectNode } from './menu.js';
import { ASK_ICONS } from './ask-icons.js';
import { showNotice, hideNotice } from './add-notice.js';
import { openSource } from './source-pane.js';
import { activeValues, outsideActive } from './variants.js';

/** 一次直接加入的上限；更多就先打开清单挑选。 */
const DIRECT = 12;
const bar = document.getElementById('askBar');
const main = document.querySelector('main');
const unique = (list) => [...new Set(list)];
const shown = () => new Set((state.view?.nodes || []).map((n) => n.id));
const readOnly = () => state.at > 0 || !!state.view?.comparison || state.view?.reviewSnapshot !== undefined;

/** 当前选中的是谁、它的对端有哪些。没有找到不等于没有，文案里分开说。 */
let info = { id: null };
let busy = false;

/** calls 是这个函数或变量自己的连线（进和出）。 */
function peersOf(calls, id, isVar) {
  const data = calls.filter(isDataEdge), plain = calls.filter((e) => !isDataEdge(e) && e.from !== e.to);
  if (isVar) return {
    writers: unique(data.filter((e) => edgeDirection(e) !== 'reverse').map((e) => e.from)),
    readers: unique(data.filter((e) => edgeDirection(e) !== 'forward').map((e) => e.from)),
  };
  return { in: unique(plain.filter((e) => e.to === id).map((e) => e.from)), out: unique(plain.filter((e) => e.from === id).map((e) => e.to)) };
}

/** 当前车型没有定义的那一处不是函数；别的车型的那几份，除非已经在图上，也不算在内。 */
const counted = (here) => (e) => !e.absent && (!outsideActive(e.peer?.file) || here.has(e.from === info.id ? e.to : e.from));

async function load(node) {
  const id = node.id, isVar = node.kind === 'var', fixed = readOnly();
  const mine = info = { id, isVar, fixed, vehicles: activeValues().join(), view: fixed ? state.view : null, name: node.displayName || node.name, manual: !!node.manual, file: node.file, line: node.line };
  if (fixed) {
    mine.peers = peersOf(state.view.edges.filter((e) => e.from === id || e.to === id), id, isVar);
    if (!isVar) mine.peers.data = unique(state.view.edges.filter((e) => e.from === id && isDataEdge(e)).map((e) => e.to));
    return;
  }
  // 命中缓存时当场同步填入 peers，避免先写空数字再异步二次 sync()
  const cachedDetail = api.nodePeek?.(id);
  if (cachedDetail && !cachedDetail.error) {
    mine.peers = peersOf([...(cachedDetail.inEdges || []), ...(cachedDetail.outEdges || [])].filter(counted(shown())), id, isVar);
    const cachedFlow = (!isVar && !node.manual && !node.external) ? api.dataflowReadyPeek?.(id) : null;
    if (cachedFlow?.ok && !cachedFlow.pending) {
      mine.flow = drawableFlow(cachedFlow);
      mine.peers.data = [...mine.flow.vars, ...mine.flow.peers];
      return;
    }
    if (isVar || node.manual || node.external) return;
  }
  try {
    const detail = cachedDetail && !cachedDetail.error ? cachedDetail : await api.node(id);
    if (info !== mine || detail?.error) return;
    if (!cachedDetail) {
      mine.peers = peersOf([...(detail.inEdges || []), ...(detail.outEdges || [])].filter(counted(shown())), id, isVar);
      sync();
    }
    if (isVar || node.manual || node.external) return;
    // 变量要全工程分析过才知道；还没分析时不写数字，也不为了一个数字就去分析
    const flow = await api.dataflowReady(id);
    if (info !== mine || !flow?.ok || flow.pending) return;
    mine.flow = drawableFlow(flow);
    mine.peers.data = [...mine.flow.vars, ...mine.flow.peers];
    sync();
  } catch { /* 没拿到数字时按钮照样可用 */ }
}

function current() {
  if (!state.view || !state.selected || state.multiSelection || state.selectedEdge || state.linkFrom || state.pairFlow ||
      state.moveTarget || state.dragNode || state.presentation) return null;
  return nodeById(state.selected) || null;
}

function describe(kind, here) {
  if (kind === 'source') return { label: t(info.isVar ? 'ask.declaration' : 'ask.source'), off: info.manual, hint: t('ask.sourceHint'), count: '' };
  const peers = info.peers?.[kind], missing = peers && !info.fixed ? peers.filter((id) => !here.has(id)) : [];
  const vars = missing.filter((id) => id.startsWith('var::')).length, n = missing.length;
  const adds = kind === 'data' ? t('ask.dataAdds', { v: vars, n: n - vars }) : t('ask.addHint', { n });
  return { label: t(`ask.${kind}`), none: peers?.length === 0,
    count: !peers ? '' : !peers.length ? t(info.fixed ? 'ask.noneHere' : 'ask.noneShort') : n ? `＋${n}` : String(peers.length),
    hint: !peers ? (kind === 'data' ? t('ask.dataHint') : '') : !peers.length ? t(info.fixed ? 'ask.noneHereHint' : `ask.none.${kind}`)
      : n > DIRECT ? t('ask.manyHint', { n }) : n ? adds : t('ask.markHint') };
}

const buttons = new Map();
const sizeCache = new Map();
let built = '', written = '', size = { w: 0, h: 0 };

/** 按钮只在换成变量或换语言时重建；数字晚到时就地改字，正按着的那一下不会丢。 */
function build(kinds) {
  buttons.clear();
  const make = (kind, className) => {
    const el = Object.assign(document.createElement('button'), { type: 'button', className });
    el.dataset.ask = kind;
    buttons.set(kind, el);
    return el;
  };
  const name = make('name', 'ask-name'), more = make('more', '');
  more.textContent = `${t('ask.more')} ▾`;
  more.setAttribute('aria-haspopup', 'menu');
  bar.replaceChildren(name, ...kinds.map((kind) => {
    const el = make(kind, `ask-${kind}`);
    el.innerHTML = `${ASK_ICONS[kind]}<span></span><b></b>`;
    return el;
  }), more);
}

function write(node) {
  const kinds = info.isVar ? ['writers', 'readers', 'source'] : ['in', 'out', 'data', 'source'];
  const key = kinds.join() + document.documentElement.lang;
  if (built !== key) { build(kinds); built = key; written = ''; }
  const here = shown(), items = kinds.map((kind) => describe(kind, here)), pressed = state.ask?.kind || '';
  const now = JSON.stringify([node.id, items, pressed, busy]);
  if (now === written) return;
  written = now;
  bar.setAttribute('aria-label', t('ask.about', { name: info.name }));
  bar.setAttribute('aria-busy', String(busy));
  buttons.get('name').textContent = info.name;
  buttons.get('name').title = t('ask.toFunction', { name: info.name });
  const counts = [];
  kinds.forEach((kind, i) => {
    const el = buttons.get(kind), { label, count, hint, none, off } = items[i];
    el.children[1].textContent = label;
    if (kind !== 'source') {
      // 用本语言的空结果文案占位。数字回来后若缩窄按钮，指针下的「更多」会移走。
      const badge = el.children[2];
      badge.dataset.reserve = t(info.fixed ? 'ask.noneHere' : 'ask.noneShort');
      (badge.firstElementChild || badge.appendChild(document.createElement('span'))).textContent = count;
      counts.push(count);
    }
    el.title = hint;
    el.disabled = Boolean(off || busy);
    el.classList.toggle('none', Boolean(none));
    if (kind !== 'source') el.setAttribute('aria-pressed', String(pressed === kind));
  });
  buttons.get('more').disabled = busy;
  bar.hidden = false;
  // 按等宽数字归一化形态缓存尺寸，同一形态整个会话只测量一次 offsetWidth/offsetHeight
  const shapeKey = `${key}|${info.fixed ? 1 : 0}|${counts.map((c) => String(c).replace(/\d/g, '0')).join('|')}`;
  const cachedSize = sizeCache.get(shapeKey);
  if (cachedSize) {
    size = cachedSize;
  } else {
    // 总是用紧贴节点时的宽度测量。底栏额外显示函数名，不能用它来给悬浮栏定位。
    bar.classList.add('beside');
    size = { w: bar.offsetWidth, h: bar.offsetHeight };
    if (size.w > 0 && size.h > 0) {
      if (sizeCache.size >= 64) sizeCache.clear();
      sizeCache.set(shapeKey, size);
    }
  }
  where = '';
}

/** 每次重画都会来：点选没变就只挪位置。 */
function sync() {
  const node = current();
  if (state.ask && state.ask.id !== state.selected) state.ask = null;
  if (!node) {
    if (bar.hidden && !state.selected && info.id === null) return;
    bar.hidden = true;
    written = '';
    if (!state.selected) info = { id: null };
    return;
  }
  if (info.id !== node.id || info.fixed !== readOnly() || info.vehicles !== activeValues().join() || info.view && info.view !== state.view) { side = ''; void load(node); }
  write(node);
  bar.hidden = false;
  place(node);
}

// ---------------- 位置 ----------------

let side = '', where = '';
const hit = (a, b, pad = 0) => a.l < b.r + pad && a.r > b.l - pad && a.t < b.b + pad && a.b > b.t - pad;
const toScreen = (b) => ({ l: b.x * cam.k + cam.x, t: b.y * cam.k + cam.y, r: (b.x + b.w) * cam.k + cam.x, b: (b.y + b.h) * cam.k + cam.y });

/** 只避开函数、框标题和这个函数自己的线；都避不开就停到底部。 */
function free(rect, node, floor) {
  if (rect.t < 40 || rect.b > floor) return false;
  const { view } = state;
  const scene = sceneOf(view, false);
  const worldArea = {
    left: (rect.l - 3 - cam.x) / cam.k,
    right: (rect.r + 3 - cam.x) / cam.k,
    top: (rect.t - 3 - cam.y) / cam.k,
    bottom: (rect.b + 3 - cam.y) / cam.k,
  };
  for (const n of scene ? scene.nodesIn(worldArea) : view.nodes) {
    if (n !== node && hit(rect, toScreen(n), 3)) return false;
  }
  for (const boxes of [view.groups || [], view.containers || []]) for (const box of boxes) {
    const { l, t: top, r } = toScreen(box);
    if (hit(rect, { l, t: top, r: Math.min(r, l + 190 * cam.k), b: top + 28 * cam.k })) return false;
  }
  const ownEdges = scene ? scene.edgesOf(node.id) : view.edges;
  for (const e of ownEdges) {
    if (e.from !== node.id && e.to !== node.id) continue;
    for (let i = 1; i < (e.points?.length || 0); i++) {
      const [a, b] = [e.points[i - 1], e.points[i]];
      const line = { l: Math.min(a[0], b[0]) * cam.k + cam.x, r: Math.max(a[0], b[0]) * cam.k + cam.x, t: Math.min(a[1], b[1]) * cam.k + cam.y, b: Math.max(a[1], b[1]) * cam.k + cam.y };
      if (hit(rect, line, 2)) return false;
    }
  }
  return true;
}

/** 画布看得见的大小，减去打开着的源码盖住的那一截。只在大小变了时量，拖动画面时不碰页面。 */
const room = { w: 0, h: 0 };
const pane = document.getElementById('sourcePane');
function measure() {
  room.w = main.clientWidth;
  room.h = main.clientHeight - (!pane.hidden && getComputedStyle(pane).position === 'absolute' ? pane.offsetHeight : 0);
  sizeCache.clear();
  side = '';
  if (current()) sync();
}

function place(node) {
  const { w: W, h: H } = room, box = toScreen(node), left = Math.max(8, Math.min(W - size.w - 8, (box.l + box.r - size.w) / 2));
  const spots = { below: box.b + 10, above: box.t - size.h - 10 };
  if (!state.panning || !side) {
    // 画布很矮时放在函数旁边会横在正中，直接停到底部；H - 46 是底部那排按钮的上沿
    const fits = (name) => name in spots && H >= 360 && size.w <= W - 16 && box.l >= 0 && box.r <= W &&
      free({ l: left, r: left + size.w, t: spots[name], b: spots[name] + size.h }, node, H - 46);
    side = [side, 'below', 'above'].find(fits) || 'dock';
  }
  // 窄画布上函数自己看得见时不再重复它的名字，留出一行的位置
  const visible = onScreen(node);
  const now = side === 'dock' ? `dock${visible}` : `${side}${Math.round(left)},${Math.round(spots[side])}`;
  if (now === where) return;
  where = now;
  bar.classList.toggle('beside', side !== 'dock');
  bar.classList.toggle('named', !visible);
  bar.style.transform = side === 'dock' ? '' : `translate(${Math.round(left)}px, ${Math.round(spots[side])}px)`;
}

// ---------------- 点下去 ----------------

async function pick(kind) {
  const { id } = info, mine = info;
  if (state.ask?.kind === kind) { state.ask = null; draw(); return; }
  state.lines = null;
  hideNotice();
  // 没找到也要回答，并说出可能的原因；不能让按钮按了没反应
  if (mine.peers?.[kind]?.length === 0) return kind === 'data' && !mine.fixed ? nothingShared(mine) : showNotice(t(mine.fixed ? 'ask.noneHereHint' : `ask.none.${kind}`));
  if (mine.fixed) { state.ask = { id, kind }; draw(); return; }
  if (kind === 'data') return pickData(mine);
  const here = shown(), missing = (mine.peers?.[kind] || []).filter((peer) => !here.has(peer)), n = missing.length;
  if (n > DIRECT) return mine.isVar ? analyseDataflow(id) : previewAddition({ id, name: mine.name }, { up: kind === 'in' ? 1 : 0, down: kind === 'out' ? 1 : 0 });
  if (n) await hooks.addFunction(missing, { step: { key: `step.${kind}`, params: { name: mine.name, n } }, said: (added) => t(`ask.added.${kind}`, { n: added.length }) });
  if (state.selected !== id) return;
  state.ask = { id, kind };
  draw();
  if (mine.isVar) void analyseDataflow(id);
}

async function pickData(mine) {
  const { id, name } = mine, flow = await api.dataflow(id, 'both');
  if (!flow?.ok) throw new Error(flow?.error || t('df.failed'));
  if (state.selected !== id) return;
  mine.flow = drawableFlow(flow);
  mine.peers = { ...mine.peers, data: [...mine.flow.vars, ...mine.flow.peers] };
  if (!mine.flow.vars.length) return nothingShared(mine);
  const here = shown(), missing = mine.peers.data.filter((peer) => !here.has(peer));
  if (missing.length && missing.length <= DIRECT) {
    await hooks.addFunction(mine.flow.peers, { varIds: mine.flow.vars, step: { key: 'step.data', params: { name } }, said: (added) => {
      const v = added.filter((n) => n.kind === 'var').length;
      return t('ask.added.data', { v, n: added.length - v });
    } });
    if (state.selected !== id) return;
  }
  state.ask = { id, kind: 'data' };
  draw();
  if (missing.length > DIRECT) showNotice(t('ask.manyData', { n: missing.length }));
  await analyseDataflow(id, buttons.get('data'));
}

/** 它自己没有共用的变量时，看看它直接调用的函数里有没有，有就带过去。 */
async function nothingShared(mine) {
  let found = null;
  for (const id of (mine.peers?.out || []).slice(0, DIRECT)) {
    const flow = await api.dataflow(id, 'both').catch(() => null);
    if (info !== mine) return;
    if (flow?.vars?.length) { found = { id, name: flow.fn.name }; break; }
  }
  if (!found) return showNotice(t('ask.none.data'));
  showNotice(t('ask.none.dataBut', { name: found.name }), [{ label: t('ask.dataOf', { name: found.name }), primary: true, run: async () => {
    if (!nodeById(found.id)) await hooks.addFunction([found.id], { step: { key: 'step.add', params: { name: found.name } } });
    if (!nodeById(found.id)) return;
    selectNode(found.id);
    await ask('data');
  } }]);
}

/** 按下一句话；图例上的「数据流向」也走这里。 */
async function ask(kind) {
  if (busy || !current()) return;
  busy = true;
  sync();
  try { await pick(kind); } catch (error) { showNotice(t('add.failed', { reason: error.message })); }
  finally { busy = false; sync(); }
}

bar.addEventListener('click', (event) => {
  const button = event.target.closest('[data-ask]'), node = current();
  if (!button || busy || !node) return;
  const kind = button.dataset.ask;
  if (kind === 'name') return locateNode(node.id);
  if (kind === 'source') return openSource(info.isVar ? { file: node.file, line: node.line } : { id: node.id });
  if (kind === 'more') { const { left, bottom } = button.getBoundingClientRect(); return openNodeMenu(left, bottom + 4, node, button); }
  void ask(kind);
});
// 指针停在浮着的按钮上滚动时，动的仍是画布
document.getElementById('canvasFoot').addEventListener('wheel', (event) => {
  event.preventDefault();
  document.getElementById('cv').dispatchEvent(new WheelEvent('wheel', event));
}, { passive: false });

hooks.ask = ask;
hooks.painted.push(sync);
document.addEventListener('callgraph:langchange', sync);
document.addEventListener('cg:variants', sync); // 选定的车型晚一步才知道，或者刚换过
const sizes = new ResizeObserver(measure);
for (const el of [main, pane]) sizes.observe(el);
