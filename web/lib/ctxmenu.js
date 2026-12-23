/**
 * 右键菜单渲染原语（纯 DOM，不依赖任何业务模块）
 * 拆出来是为了让文件树、画布、节点菜单都能用，又不产生循环依赖
 */
import { t } from '../i18n.js';
import { els, esc } from './state.js';
let menuAnchor = null;

export function hideMenu() {
  if (!els.ctxMenu) return;
  menuAnchor?.setAttribute('aria-expanded', 'false');
  menuAnchor = null;
  els.ctxMenu.classList.remove('show');
  els.ctxMenu.innerHTML = '';
}

function place(el, x, y, anchor = null) {
  menuAnchor = anchor;
  menuAnchor?.setAttribute('aria-expanded', 'true');
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  el.classList.add('show');
  // 菜单打开后不再留着指针旁的大提示，它会盖住菜单项。
  if (els.tooltip) els.tooltip.style.opacity = '0';
  el.scrollTop = 0;
  fitMenu();
  if (anchor) el.querySelector('button')?.focus({ preventScroll: true });
}

/** 放不下时往上翻：由按钮打开的菜单停在按钮上方，不盖住指针，连点两下不会误选一项。 */
export function fitMenu() {
  const el = els.ctxMenu, r = el.getBoundingClientRect();
  if (r.right > window.innerWidth - 8) el.style.left = `${Math.max(8, window.innerWidth - r.width - 8)}px`;
  const at = menuAnchor?.getBoundingClientRect();
  if ((at ? at.bottom + 4 + r.height : r.bottom) <= window.innerHeight - 8) return;
  const above = at ? at.top - r.height - 4 : 0;
  el.style.top = `${above >= 8 ? above : Math.max(8, window.innerHeight - r.height - 8)}px`;
}

/** 单层菜单（带色块，用于变更分类这类互斥选项） */
export function showMenu(x, y, title, items, current, onPick) {
  const el = els.ctxMenu;
  if (!el) return;
  el.innerHTML =
    `<div class="title">${esc(title)}</div>` +
    items
      .map(
        (it, i) =>
          `<button data-i="${i}" class="${it.value === current ? 'active' : ''}">` +
          (it.color ? `<span class="swatch" style="background:${it.color}"></span>` : '') +
          `<span>${esc(t(it.label))}</span></button>`
      )
      .join('');
  place(el, x, y);
  el.onclick = (ev) => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    const it = items[Number(btn.dataset.i)];
    hideMenu();
    if (it) onPick(it.value);
  };
}

/**
 * 分组菜单：sections = [{ id, label, items: [{ value, label, color?, active? }] }]
 */
export function showMenuSections(x, y, title, sections, onPick, anchor = null) {
  const el = els.ctxMenu;
  if (!el) return;
  hideMenu();
  const html = [`<div class="title">${esc(title)}</div>`];
  sections.forEach((sec, si) => {
    if (sec.label) html.push(`<div class="sec-title">${esc(t(sec.label))}</div>`);
    for (let ii = 0; ii < sec.items.length; ii++) {
      const it = sec.items[ii];
      html.push(
        `<button data-s="${si}" data-i="${ii}" class="${it.active ? 'active' : ''}">` +
          (it.color ? `<span class="swatch" style="background:${it.color}"></span>` : '') +
          `<span>${esc(t(it.label))}</span></button>`
      );
    }
  });
  el.innerHTML = html.join('');
  place(el, x, y, anchor);
  el.onclick = (ev) => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    const sec = sections[Number(btn.dataset.s)];
    const it = sec && sec.items[Number(btn.dataset.i)];
    hideMenu();
    if (it && onPick) onPick(it.value, sec.id);
  };
}

document.addEventListener('pointerdown', (event) => {
  if (!els.ctxMenu?.contains(event.target) && !menuAnchor?.contains(event.target)) hideMenu();
}, true);
document.addEventListener('focusin', (event) => {
  if (!els.ctxMenu?.contains(event.target) && !menuAnchor?.contains(event.target)) hideMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && els.ctxMenu?.classList.contains('show')) {
    event.preventDefault();
    event.stopPropagation();
    const anchor = menuAnchor;
    hideMenu();
    anchor?.focus({ preventScroll: true });
  }
}, true);
document.addEventListener('scroll', (event) => {
  if (!els.ctxMenu?.contains(event.target)) hideMenu();
}, true);
window.addEventListener('resize', hideMenu);
