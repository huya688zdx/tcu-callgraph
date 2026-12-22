/**
 * 助手里的弹层：同一时间只有一个。开的时候焦点进去，Esc 关掉后焦点回到打开它的按钮，点别处就关。
 * 正文里打开的跟着正文走，只用按钮上方或下方的空间，点的那一行始终看得见。
 */
import { h } from './ai-dom.js';
import { icon } from './ai-icons.js';

/** 弹层离边缘多远，离按钮多远；再矮就不好用了。 */
const EDGE = 8, GAP = 4, LEAST = 120;
/** 内容多的弹层：上下都没有这么高时先把点的那一行移到顶上；还不够就盖住输入区。 */
const ROOM = 300, TOP = 36;
const FOCUSABLE = 'button:not(:disabled), input, select';

/** panel：整个助手。thread：正文的滚动容器。 */
export function createPopovers({ panel, thread }) {
  let open = null; // { el, at, above, host, roomy, y }，y：为了腾地方滚动以前的位置

  function place() {
    const { el, at, above, roomy } = open;
    el.style.maxHeight = 'none';
    const need = el.offsetHeight, text = thread.getBoundingClientRect();
    if (roomy && thread.contains(at) && open.y === undefined) {
      const { top, bottom } = at.getBoundingClientRect(), enough = Math.min(need, ROOM);
      if (Math.max(text.bottom - bottom, top - text.top - TOP) < enough) {
        open.y = thread.scrollTop;
        thread.scrollTop += top - text.top - TOP;
        if (text.bottom - at.getBoundingClientRect().bottom < enough) { panel.append(el); open.host = panel; }
      }
    }
    const { host } = open, inText = thread.contains(host), from = at.getBoundingClientRect(), limit = (inText ? thread : panel).getBoundingClientRect(), base = host.getBoundingClientRect();
    const below = limit.bottom - from.bottom - GAP - 2, over = from.top - limit.top - GAP - 2 - (inText ? TOP : 0), up = above || (need > below && over > below && open.y === undefined);
    const height = Math.min(need, Math.max(LEAST, up ? over : below)), right = limit.right - base.left - el.offsetWidth - (inText ? 2 * EDGE : EDGE);
    el.style.maxHeight = `${height}px`;
    el.style.left = `${Math.max(limit.left - base.left + EDGE, Math.min(from.left - base.left, right))}px`;
    el.style.top = `${(up ? from.top - height - GAP : from.bottom + GAP) - base.top}px`;
  }

  /** back：焦点回到打开它的按钮。没有打开的弹层时返回 false，Esc 留给别的层。 */
  function close(back = false) {
    if (!open) return false;
    const { el, at, onClose, y } = open;
    open = null;
    el.remove();
    at.setAttribute('aria-expanded', 'false');
    if (back && y !== undefined) thread.scrollTop = y;
    if (back && at.isConnected) at.focus({ preventScroll: true });
    onClose?.();
    return true;
  }
  document.addEventListener('pointerdown', (event) => {
    if (open && !open.el.contains(event.target) && !open.at.contains(event.target)) close();
  });

  return {
    /** at：打开它的按钮，再点一次就是关。host：放进哪个元素，默认整个助手；above：总是往上开；roomy：内容多，地方不够时滚动正文腾出来，关掉再滚回去。 */
    open(at, body, { host = panel, label, menu = false, above = false, wide = false, roomy = false, id = null, onClose } = {}) {
      const same = open?.at === at;
      close();
      if (same) return null;
      const el = h('div.pop' + (wide ? '.wide' : ''), { id, role: menu ? 'menu' : 'dialog', 'aria-label': label, tabindex: -1 }, body);
      // 放在助手外层时，样式仍要从 .ax 起算。
      if (!host.closest('.ax')) el.classList.add('ax');
      host.append(el);
      at.setAttribute('aria-expanded', 'true');
      open = { el, at, above, host, roomy, onClose };
      place();
      // 没有能点的也要接住焦点，Esc 才关得掉它。
      (el.querySelector(FOCUSABLE) || el).focus({ preventScroll: true });
      el.addEventListener('keydown', (event) => {
        const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
        if (!step || event.target.matches('input, select')) return;
        const items = [...el.querySelectorAll(FOCUSABLE)], i = items.indexOf(document.activeElement);
        event.preventDefault();
        items[(i + step + items.length) % items.length]?.focus();
      });
      return el;
    },
    close,
    place: () => { if (open) place(); },
    isOpen: at => Boolean(open) && (!at || open.at === at),
    get el() { return open?.el || null; },
    get at() { return open?.at || null; },
  };
}

/**
 * 菜单里的一行。on：单选项选着没有，不传就不是单选；edit：点了会改画布，后面带铅笔；desc：第二行的说明。
 */
export const menuItem = (name, text, onclick, { on, edit = '', desc = '', ...attrs } = {}) =>
  h('button.mi', { type: 'button', role: on === undefined ? 'menuitem' : 'menuitemradio', 'aria-checked': on === undefined ? null : String(on), onclick, ...attrs },
    name ? icon(name) : null, h('span.grow', null, text, desc ? h('span.dsc', null, desc) : null),
    edit ? h('span.e1', { title: edit }, icon('edit', true)) : null, on ? icon('check', true) : null);
