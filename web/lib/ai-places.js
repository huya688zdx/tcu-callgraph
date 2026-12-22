/**
 * 长对话里现在读到哪一问：目录、位置条、右侧的标尺（同时是滚动条）、屏幕下方还有没看到的事。
 *
 * 位置只在内容变化以后量一次，滚动时只比较数字，不触发布局。除了读者点「跟着看」，这里从不自己滚动。
 */
import { t } from '../i18n.js';
import { h, iconButton, put } from './ai-dom.js';
import { icon } from './ai-icons.js';

/** 问题多于这么多时，标尺上只留每十问一格和有事的那些。 */
const CROWDED = 40;
/** 边写边收时隔这么久量一次就够了，人看不出差别。 */
const PACE = 160;
/** 离得近才滚过去；远的直接到，路上补画的内容会打断滚动。 */
const NEARBY = 1.5;
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

/**
 * root：滚动的容器。wrap：容器外面，位置条和下方的提示放在这里。outline、ruler：目录和标尺的元素。
 * turns()：每一问 { n, text, state }，state：run | bad | edit | ''。reach(n)：把第 n 问的内容备好、展开。
 * fit()：高度变了，最后一条回答重新占满。waiting()：等读者决定的元素（最后一条回答里）。marked()：此刻标在画布上的是正文里哪个元素。popovers：弹层。
 */
export function createPlaces({ root, wrap, outline, ruler, turns, reach, fit, waiting, marked, popovers }) {
  let tops = [], total = 0, seen = 0; // tops：[第几问, 上沿, 高度]
  let current = 0, following = false, lastTop = 0, timer = 0, frame = 0;
  let later = null; // 面板还没显示时要去的地方，看得见以后再去
  let going = 0; // 正平滑地滚向第几问
  let anchor = null; // 正在读的是哪一问、离它多远，宽度变了以后放回去
  const questionOf = n => root.querySelector(`:scope > .ai-msg.user[data-turn="${n}"]`);
  const word = state => (state === 'bad' ? t('ai.place.bad') : state === 'edit' ? t('ai.place.edit') : state === 'run' ? t('ai.place.run') : '');

  /* ---------- 目录 ---------- */

  const items = pick => turns().map(({ n, text, state }) => h('button.oi', { type: 'button', 'data-go': n, 'aria-current': n === current ? 'true' : null, onclick: () => pick(n) },
    h('span.num', null, n), h('span.t', { title: text }, text), state ? h('span.st', { class: state, title: word(state) }, state === 'run' ? h('i.spin') : icon(state === 'bad' ? 'fail' : 'edit', true), h('span.sr', null, word(state))) : null));
  function paintOutline() {
    const list = turns();
    put(outline, items(go));
    outline.hidden = list.length < 2;
  }

  /* ---------- 位置条和下方的提示 ---------- */

  let bar = null, tail = null, paused = false; // paused：位置条让给查找
  function paintBar(n, list) {
    if (bar?.dataset.n === String(n) && bar.dataset.of === String(list.length)) return;
    bar?.remove();
    bar = n ? h('div.here', { 'data-n': n, 'data-of': list.length }, h('button.go', { type: 'button', title: t('ai.place.back'), onclick: () => go(n) }, h('span.num.mut', null, `${n}/${list.length}`), h('span.el', null, list[n - 1]?.text)),
      iconButton('up', t('ai.place.prev'), () => go(n - 1), { class: 'side', disabled: n < 2 }), iconButton('chevron', t('ai.place.next'), () => go(n + 1), { class: 'side', disabled: n >= list.length }),
      iconButton('list', t('ai.place.all'), event => popovers.open(event.currentTarget, h('div.menu', null, items((to) => { popovers.close(); go(to); })), { label: t('ai.place.all') }), { 'aria-haspopup': 'dialog' })) : null;
    if (bar) wrap.append(bar);
  }
  const TAILS = { run: 'ai.place.follow', ask: 'ai.place.ask', bad: 'ai.place.fault' };
  /** 等着读者决定的事不会因为滚走了就看不见；还在写的时候可以选择跟着看。 */
  function paintTail(y, height) {
    const running = turns().at(-1)?.state === 'run', wait = running ? null : waiting();
    const under = wait && wait.getBoundingClientRect().top > root.getBoundingClientRect().bottom - 24;
    const kind = running ? (total - y - height > 40 && !following ? 'run' : '') : under ? (wait.matches('.bad') ? 'bad' : 'ask') : '';
    if ((tail?.dataset.k || '') === kind) return;
    const focused = tail?.contains(document.activeElement);
    tail?.remove();
    tail = kind ? h('button.tail', { type: 'button', 'data-k': kind, onclick: () => {
      if (kind !== 'run') { waiting()?.scrollIntoView({ block: 'center' }); return; }
      following = true;
      root.scrollTop = root.scrollHeight;
    } }, icon('chevron', true), t(TAILS[kind])) : null;
    if (tail) wrap.append(tail); else if (focused) root.focus({ preventScroll: true });
  }

  /* ---------- 量位置 ---------- */

  function measure() {
    clearTimeout(timer);
    timer = 0;
    if (!root.clientHeight) return;
    // 输入区刚变高变矮：浏览器可能已经把滚动位置压到了底，先放回原来读的地方再量。
    // 读者没有滚动、上面的内容却变高变矮了（名字后来才查到车型），也一样。
    const grown = root.clientHeight !== seen;
    if (grown) fit();
    if (following) root.scrollTop = root.scrollHeight;
    else if (!going && (grown || root.scrollTop === anchor?.y)) {
      const at = anchor && questionOf(anchor.n), y = at && at.offsetTop + anchor.off;
      if (at && root.scrollTop !== y) root.scrollTop = y;
    }
    total = root.scrollHeight || 1;
    seen = root.clientHeight;
    const list = turns();
    tops = [...root.querySelectorAll(':scope > .ai-msg.user')].map(el => [Number(el.dataset.turn), el.offsetTop, el.offsetHeight]);
    const live = marked(), at = live ? live.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop : null;
    const place = y => `top:${(y / total * 100).toFixed(2)}%`;
    put(ruler, h('div.vp', { hidden: total <= seen + 2, style: `height:${(seen / total * 100).toFixed(2)}%` }), tops.map(([n, y]) => {
      const { state } = list[n - 1] || {};
      return tops.length > CROWDED && n % 10 && !state ? null : h('i.m', { class: state || null, style: place(y), title: t('ai.place.nth', { n }) + (state ? t('ai.prose.pause') + word(state) : '') });
    }), at === null ? null : h('i.m.live', { style: place(at), title: t('ai.place.marked') }));
    here();
  }
  /** 内容变了：稍后量一次。soon 为假时等到下一帧，边写边收时隔久一点。 */
  function changed(paced = false) {
    if (following) root.scrollTop = root.scrollHeight;
    if (paced ? timer : false) return;
    clearTimeout(timer);
    timer = setTimeout(measure, paced ? PACE : 0);
  }
  /** 只比较数字：现在在哪一问，标题还看不看得见。 */
  function here() {
    if (root.clientHeight !== seen) { measure(); return; }
    const y = root.scrollTop, view = ruler.firstChild;
    if (view) view.style.top = `${(y / total * 100).toFixed(2)}%`;
    let at = tops[0];
    for (const top of tops) if (top[1] <= y + 8) at = top;
    const n = at?.[0] || 0, titled = !at || at[1] + at[2] > y + 6;
    const el = at && questionOf(n); // 上面刚补上的回答还没量过，这里要用现在的位置
    anchor = el ? { n, off: y - el.offsetTop, y } : null;
    if (current !== n) {
      current = n;
      for (const item of outline.children) { if (Number(item.dataset.go) === n) item.setAttribute('aria-current', 'true'); else item.removeAttribute('aria-current'); }
    }
    paintBar(titled || paused ? 0 : n, turns());
    paintTail(y, seen);
  }

  /** 路上内容变了高度，或者被别的重画打断，滚动会停在半路：直接到。 */
  function arrive() {
    const at = going && questionOf(going), y = at && Math.min(at.offsetTop, root.scrollHeight - root.clientHeight);
    going = 0;
    if (at && Math.abs(root.scrollTop - y) > 1) root.scrollTop = y;
  }
  const letGo = () => { going = 0; };
  /** 到第 n 问。jump：打开对话和发送时直接到。 */
  function go(n, { jump = false } = {}) {
    const to = Math.max(1, Math.min(n, turns().length));
    if (!questionOf(to)) return;
    if (!root.clientHeight) { later = to; return; }
    reach(to);
    later = null;
    following = false;
    // 高度紧接着又变时（输入区换了一行），仍然回到这一问。
    anchor = { n: to, off: 0 };
    const top = questionOf(to).offsetTop, near = Math.abs(top - root.scrollTop) < NEARBY * root.clientHeight && !root.querySelector(':scope > .lazy');
    const smooth = near && !jump && !reduced.matches && Math.abs(top - root.scrollTop) > 1;
    going = smooth ? to : 0;
    root.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
    changed();
  }

  root.addEventListener('scroll', () => {
    // 读者自己往上滚就不再跟着；跟随时只会往下。
    if (root.scrollTop < lastTop - 2) following = false;
    lastTop = root.scrollTop;
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (tops.length) here(); });
  }, { passive: true });
  root.addEventListener('wheel', (event) => { letGo(); if (event.deltaY < 0) following = false; }, { passive: true });
  root.addEventListener('scrollend', arrive);
  for (const type of ['pointerdown', 'keydown']) root.addEventListener(type, letGo, { passive: true }); // 读者自己动手，就不再往那里带
  ruler.addEventListener('pointerdown', (event) => {
    const move = ({ clientY }) => { const box = ruler.getBoundingClientRect(); root.scrollTop = (clientY - box.top) / box.height * root.scrollHeight - root.clientHeight / 2; };
    following = false;
    letGo();
    move(event);
    ruler.setPointerCapture(event.pointerId);
    ruler.onpointermove = move;
    ruler.onpointerup = ruler.onpointercancel = () => { ruler.onpointermove = null; };
  });

  return {
    go, changed, measure,
    /** 换了对话，或问题多了、状态变了：目录重画，位置重量。 */
    refresh() { current = 0; paintOutline(); changed(); },
    reset() { tops = []; later = null; anchor = null; following = false; going = 0; bar?.remove(); tail?.remove(); bar = tail = null; put(outline); outline.hidden = true; put(ruler); },
    /** Alt+↑ / Alt+↓：正读到一半时先回到这一问的开头。 */
    step(by) {
      const at = tops.find(top => top[0] === current);
      go(by < 0 && at && root.scrollTop > at[1] + 4 ? current : current + by);
    },
    /** 宽度变了或整段重画：回到原来读的那一问、原来的位置。 */
    get anchor() { return anchor; },
    restore(to) {
      if (later) { go(later, { jump: true }); return; }
      const el = to && questionOf(to.n);
      if (el) root.scrollTop = el.offsetTop + to.off;
      changed();
    },
    /** 输入区重画时行数会来回变，中间那一下浏览器会把滚动位置压到底：画完放回原处。 */
    still(paint) {
      if (!root.clientHeight) return paint();
      const y = root.scrollTop, out = paint();
      if (root.clientHeight !== seen) fit();
      if (root.scrollTop !== y) root.scrollTop = y;
      changed();
      return out;
    },
    /** 正文的高度和位置是有意一起变的（下面打开了窗口、滚过去看点开的那一行）：做完以后就以那时的位置为准。 */
    take(change) {
      change();
      if (!root.clientHeight) return;
      fit();
      seen = root.clientHeight;
      const y = root.scrollTop, at = [...root.querySelectorAll(':scope > .ai-msg.user')].findLast(el => el.offsetTop <= y + 8);
      following = false;
      going = 0;
      anchor = at ? { n: Number(at.dataset.turn), off: y - at.offsetTop, y } : null;
      changed();
    },
    pause(on) { paused = on; here(); },
    get following() { return following; },
    get current() { return current; },
  };
}
