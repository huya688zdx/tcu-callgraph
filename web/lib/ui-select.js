/** 所有下拉共用一个浮层，原 select 仍负责保存值和触发 change。 */
const controls = new WeakMap();
const nativeValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
const pop = document.createElement('div');
pop.className = 'fsel-pop';
pop.setAttribute('role', 'listbox');
document.body.append(pop);
let active = null;
let highlighted = -1;
/** 浮层里与 select.options 一一对应的条目；分组标题不算。 */
const items = () => [...pop.querySelectorAll('[role=option]')];

function sync(sel) {
  const control = controls.get(sel);
  if (!control) return;
  control.label.textContent = sel.options[sel.selectedIndex]?.textContent ?? '';
  control.button.disabled = sel.disabled;
  const ariaLabel = sel.getAttribute('aria-label');
  if (ariaLabel) control.button.setAttribute('aria-label', ariaLabel);
  else control.button.removeAttribute('aria-label');
  // 原 select 不显示，提示要放到按钮上才看得到。
  if (sel.title) control.button.title = sel.title;
  else control.button.removeAttribute('title');
  if (active === sel && sel.disabled) close();
}

function close() {
  if (!active) return;
  const { wrap, button } = controls.get(active);
  wrap.classList.remove('open');
  button.setAttribute('aria-expanded', 'false');
  pop.style.display = 'none';
  active = null;
}

function position() {
  if (!active || !active.isConnected) { close(); return; }
  const rect = controls.get(active).button.getBoundingClientRect();
  pop.style.minWidth = `${rect.width}px`;
  positionPopover(pop, rect, 266);
}

// 同一套视口边界也用于工具栏的导出和帮助菜单；工具栏换行后锚点可能靠左。
export function positionPopover(panel, rect, maxHeight, alignEnd = false) {
  const below = window.innerHeight - rect.bottom - 12;
  const above = rect.top - 12;
  panel.style.maxHeight = `${Math.max(40, Math.min(maxHeight, Math.max(below, above)))}px`;
  panel.style.left = '0px';
  panel.style.top = '0px';
  const width = panel.offsetWidth, height = panel.offsetHeight;
  const left = alignEnd ? rect.right - width : rect.left;
  panel.style.left = `${Math.max(6, Math.min(left, document.documentElement.clientWidth - width - 6))}px`;
  panel.style.top = `${Math.max(6, height <= below ? rect.bottom + 6 : rect.top - height - 6)}px`;
}

function highlight(index) {
  highlighted = index;
  items().forEach((item, i) => item.classList.toggle('focus', i === index));
  items()[index]?.scrollIntoView({ block: 'nearest' });
}

function choose(index) {
  const sel = active;
  const opt = sel?.options[index];
  if (!opt || opt.disabled || opt.parentElement.disabled) return;
  const changed = sel.selectedIndex !== index;
  sel.selectedIndex = index;
  sync(sel);
  close();
  if (changed) {
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }
  controls.get(sel).button.focus();
}

function open(sel) {
  if (sel.disabled) return;
  close();
  active = sel;
  const { wrap, button } = controls.get(sel);
  pop.replaceChildren();
  for (const opt of sel.options) {
    const group = opt.parentElement;
    if (group.matches('optgroup') && group.firstElementChild === opt) {
      const heading = document.createElement('div');
      heading.className = 'fsel-group';
      heading.textContent = group.label;
      pop.append(heading);
    }
    const item = document.createElement('button');
    item.type = 'button';
    item.setAttribute('role', 'option');
    item.textContent = opt.textContent;
    if (opt.title) item.title = opt.title;
    item.disabled = opt.disabled || opt.parentElement.disabled;
    item.classList.toggle('on', opt.selected);
    item.setAttribute('aria-selected', String(opt.selected));
    pop.append(item);
  }
  wrap.classList.add('open');
  button.setAttribute('aria-expanded', 'true');
  pop.style.display = 'block';
  position();
  highlight(sel.selectedIndex);
}

function upgrade(sel) {
  if (controls.has(sel)) return;
  const wrap = document.createElement('span');
  wrap.className = 'fsel';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'fsel-btn';
  button.setAttribute('aria-haspopup', 'listbox');
  button.setAttribute('aria-expanded', 'false');
  const label = document.createElement('span');
  button.append(label);
  sel.replaceWith(wrap);
  wrap.append(button, sel);
  controls.set(sel, { wrap, button, label });
  Object.defineProperty(sel, 'value', {
    get() { return nativeValue.get.call(this); },
    set(value) { nativeValue.set.call(this, value); sync(this); },
  });
  sel.addEventListener('change', () => sync(sel));
  button.addEventListener('click', () => active === sel ? close() : open(sel));
  button.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') { close(); return; }
    if (event.key === 'Escape') { if (active === sel) { event.preventDefault(); event.stopPropagation(); close(); } return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (active !== sel) { open(sel); return; }
    if (event.key === 'Enter' || event.key === ' ') { choose(highlighted); return; }
    const options = [...sel.options];
    const enabled = options.map((opt, i) => !opt.disabled && !opt.parentElement.disabled ? i : -1).filter((i) => i >= 0);
    if (!enabled.length) return;
    const current = enabled.indexOf(highlighted);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1
      : event.key === 'ArrowDown' ? Math.min(current + 1, enabled.length - 1) : Math.max(current - 1, 0);
    highlight(enabled[next]);
  });
  sync(sel);
}

pop.addEventListener('click', (event) => {
  const item = event.target.closest('button');
  if (item && active) choose(items().indexOf(item));
});
// 窗口捕获阶段早于弹窗的 document 捕获处理：第一次 Escape 只收起选项。
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !active) return;
  const button = controls.get(active).button;
  event.preventDefault();
  event.stopImmediatePropagation();
  close();
  button.focus();
}, true);
document.addEventListener('click', (event) => {
  if (active && !controls.get(active).wrap.contains(event.target) && !pop.contains(event.target)) close();
}, true);
document.addEventListener('scroll', position, true);
window.addEventListener('resize', position);

function scan(node) {
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  if (node.matches('select')) upgrade(node);
  node.querySelectorAll('select').forEach(upgrade);
}
document.querySelectorAll('select').forEach(upgrade);
new MutationObserver((records) => {
  for (const record of records) {
    if (record.type === 'childList') record.addedNodes.forEach(scan);
    const sel = record.target.nodeType === Node.ELEMENT_NODE ? record.target.closest('select') : record.target.parentElement?.closest('select');
    if (sel) sync(sel);
  }
  if (active && !active.isConnected) close();
}).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true, attributeFilter: ['disabled', 'selected', 'label', 'aria-label', 'title'] });
