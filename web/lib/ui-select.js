/** 所有下拉共用一个浮层，原 select 仍负责保存值和触发 change。 */
const controls = new WeakMap();
const nativeValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
const pop = document.createElement('div');
pop.className = 'fsel-pop';
pop.setAttribute('role', 'listbox');
document.body.append(pop);
let active = null;
let highlighted = -1;
let typed = '', typedAt = 0;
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
  // 几十个车型的清单要尽量多显示几项，高度只受窗口限制。
  positionPopover(pop, rect, Infinity);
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

const enabledIndexes = sel => [...sel.options].flatMap((opt, i) => (opt.disabled || opt.parentElement.disabled ? [] : [i]));

/** 连续键入的字符合成一个前缀，跳到以它开头的条目，没有时找含有它的；重复按同一个字母则依次往下。 */
function typeAhead(sel, { key, timeStamp }) {
  typed = timeStamp - typedAt < 1000 ? typed + key.toLowerCase() : key.toLowerCase();
  typedAt = timeStamp;
  const text = [...typed].every(c => c === typed[0]) ? typed[0] : typed;
  const at = highlighted + (text.length === 1), indexes = enabledIndexes(sel);
  const order = [...indexes.filter(i => i >= at), ...indexes.filter(i => i < at)];
  const find = matches => order.find(i => matches(sel.options[i].textContent.trim().toLowerCase()));
  const hit = find(label => label.startsWith(typed)) ?? find(label => label.startsWith(text)) ?? find(label => label.includes(typed));
  if (hit !== undefined) highlight(hit);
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
    const printable = event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing;
    if (!printable && !['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (active !== sel) { open(sel); if (!printable) return; }
    if (printable) { if (active === sel) typeAhead(sel, event); return; }
    if (event.key === 'Enter' || event.key === ' ') { choose(highlighted); return; }
    const enabled = enabledIndexes(sel);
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
  if (node.tagName === 'SELECT') { upgrade(node); return; }
  // 无子元素节点时不可能包含后代 select，直接跳过
  if (!node.firstElementChild) return;
  const selects = node.getElementsByTagName('select');
  for (let i = 0; i < selects.length; i++) upgrade(selects[i]);
}
document.querySelectorAll('select').forEach(upgrade);
new MutationObserver((records) => {
  for (const record of records) {
    const target = record.target;
    if (record.type === 'childList') {
      // 目标子树中不含任何 select 时 O(1) 跳过整批 addedNodes（例如上千行变量列表重建）
      if (target.nodeType === Node.ELEMENT_NODE && target.tagName !== 'SELECT' &&
          target.getElementsByTagName('select').length === 0) continue;
      record.addedNodes.forEach(scan);
      if (target.nodeType === Node.ELEMENT_NODE && target.tagName === 'SELECT') sync(target);
      else if (target.parentElement?.tagName === 'OPTGROUP' && target.parentElement.parentElement?.tagName === 'SELECT') {
        sync(target.parentElement.parentElement);
      }
      continue;
    }
    // 仅属性/文本变更落在 select/option/optgroup 内部时才触发同步
    const el = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
    if (!el) continue;
    const tag = el.tagName;
    if (tag !== 'SELECT' && tag !== 'OPTION' && tag !== 'OPTGROUP') continue;
    const sel = tag === 'SELECT' ? el : el.closest('select');
    if (sel) sync(sel);
  }
  if (active && !active.isConnected) close();
}).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true, attributeFilter: ['disabled', 'selected', 'label', 'aria-label', 'title'] });
