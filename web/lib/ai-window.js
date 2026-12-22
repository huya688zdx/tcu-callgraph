/**
 * 正文和输入区之间的窗口：源码、两款车的对照、完整清单。都在同一个位置，一个接一个打开时能退回上一处。
 *
 * 开着的时候正文留在原来读的地方，点开它的那一行始终看得见；关掉以后滚动位置和焦点都回去。对话不会因此变长。
 */
import { t } from '../i18n.js';
import { h, iconButton } from './ai-dom.js';

/** 点开它的那一行离窗口上沿至少这么远。 */
const CLEAR = 28;

/**
 * panel：整个助手。dock：输入区，窗口插在它前面。thread：正文的滚动容器。
 * shift(做的事)：正文的高度和位置一起变，做完以后就以那时的位置为准。onClick(event)：窗口里点名字和源码位置，和正文里一样。
 *
 * 一个视图是 { id, label(), draw(win) }。draw 返回 { head, tools, parts }；win 是 { redraw, big, el }。
 * shown(el)：放上页面以后，量尺寸、放回滚动位置用。
 */
export function createWindow({ panel, dock, thread, shift, onClick }) {
  let stack = [], el = null, from = null, top = 0, big = false;
  const inText = () => (from && thread.contains(from) ? from : null);

  /** 焦点在哪个控件上，重画以后放回去。 */
  const keyOf = at => (el?.contains(at) ? at.dataset.keep || at.closest('.fsel')?.querySelector('select')?.dataset.keep : null);
  function draw() {
    const view = stack.at(-1), { head, tools = [], parts } = view.draw(win), held = keyOf(document.activeElement);
    const next = h('section.ax.low-win' + (big ? '.big' : ''), { id: view.id, 'aria-label': view.label() },
      h('div.swh', null, stack.length > 1 ? iconButton('prev', t('ai.win.back'), back, { 'data-keep': 'back' }) : null, head, h('span.grow'), tools,
        iconButton('large', t(big ? 'ai.win.smaller' : 'ai.win.larger'), () => { big = !big; shift(draw); }, { 'aria-pressed': String(big), 'data-keep': 'big' }),
        iconButton('remove', t('ai.win.close'), () => close(true), { 'data-keep': 'close' })), parts);
    next.addEventListener('click', onClick);
    panel.classList.toggle('winbig', big);
    if (el) el.replaceWith(next); else dock.before(next);
    el = next;
    view.shown?.(el);
    // 下拉要等 ui-select.js 换成按钮才接得住焦点。
    if (held) queueMicrotask(() => { const at = el?.querySelector(`[data-keep="${held}"]`); (at?.closest('.fsel')?.querySelector('button') || at)?.focus({ preventScroll: true }); });
  }
  const win = { redraw: () => { if (el) draw(); }, get el() { return el; }, get big() { return big; }, current: view => stack.at(-1) === view };

  /** at：从哪里点开的。窗口已经开着时放在上面，退回按钮回到原来那个。 */
  function open(view, at = null) {
    shift(() => {
      if (!el) { top = thread.scrollTop; stack = []; from = at; } else if (at && thread.contains(at)) { inText()?.classList.remove('open'); from = at; }
      stack.push(view);
      draw();
      inText()?.classList.add('open');
      const under = inText()?.getClientRects().length ? inText().getBoundingClientRect().bottom - thread.getBoundingClientRect().bottom : -Infinity;
      if (thread.clientHeight && under > -8) thread.scrollTop += under + CLEAR;
    });
    (el.querySelector('input[type=search]') || el.querySelector('.swc'))?.focus({ preventScroll: true });
  }
  function back() {
    stack.pop();
    draw();
    el.querySelector('.swc')?.focus({ preventScroll: true });
  }
  function close(focus = false) {
    if (!el) return false;
    shift(() => {
      el.remove();
      panel.classList.remove('winbig');
      inText()?.classList.remove('open');
      if (focus) thread.scrollTop = top;
    });
    el = null;
    stack = [];
    big = false;
    if (focus) (from?.isConnected ? from : thread).focus({ preventScroll: true });
    from = null;
    return true;
  }
  document.addEventListener('callgraph:langchange', win.redraw);
  return Object.assign(win, {
    open, close,
    /** 从哪里点开的：origin()。收一层：退回上一处，没有了就关掉。没有打开时返回 false，Esc 留给别的层。 */
    step() { if (!el) return false; if (stack.length > 1) back(); else close(true); return true; },
    origin: () => from,
  });
}
