/**
 * 上下文芯片：图标 + 短名称，只在同名时加车型或目录标记，完整信息放在提示里。
 * 前半部分是不依赖页面的计算，后半部分是芯片元素和按宽度收起的一行。
 */
import { icon } from './ai-icons.js';

const tailOf = id => String(id || '').replace(/^var::/, '').split('::').pop();
const baseOf = path => String(path || '').split('/').filter(Boolean).pop() || '.';

/** 图标名和短名称。名称相同的两项由 tag 区分。 */
export function describeChip(item) {
  if (item.kind === 'pair') {
    return { icon: 'pair', name: `${item.fromName || tailOf(item.fromId || item.ids?.[0])} ↔ ${item.toName || tailOf(item.toId || item.ids?.[1])}`,
      ids: [item.fromId || item.ids?.[0], item.toId || item.ids?.[1]] };
  }
  if (item.kind === 'edge') {
    const label = (item.labels || []).find(entry => entry.preset === 'task') || item.labels?.[0];
    return { icon: 'edge', name: `${item.fromName || tailOf(item.from)} → ${item.toName || tailOf(item.to)}`, extra: label?.text || '', ids: [item.from, item.to] };
  }
  if (item.kind === 'dataflow') {
    const id = item.targetId || item.id;
    return { icon: 'flow', name: item.targetName || item.name || tailOf(id), extra: item.focused?.varName || '', ids: [id] };
  }
  if (item.kind === 'file') {
    return item.containerKind === 'dir'
      ? { icon: 'dir', name: baseOf(item.path) + '/', path: item.path || '.' }
      : { icon: 'file', name: baseOf(item.path), path: item.path || '' };
  }
  return { icon: item.nodeKind === 'var' ? 'var' : 'fn', name: item.name || tailOf(item.id), ids: [item.id], path: item.file || '' };
}

/** 路径里其他同名项都没有的那一级；没有时退回上级目录。 */
export function distinguishingPart(path, others) {
  const segments = String(path || '').split('/').filter(Boolean);
  const sets = others.filter(other => other && other !== path).map(other => new Set(other.split('/')));
  if (!sets.length) return '';
  return segments.slice(0, -1).find(segment => sets.every(set => !set.has(segment))) || segments.at(-2) || '';
}

/**
 * 一组芯片的显示内容。twins 来自服务端：{ 完整 ID 或路径: { tag, count } }，说明工程里还有同名定义。
 * 没有服务端信息时，只区分这组芯片内部的同名项。
 */
export function chipLabels(items, twins = {}) {
  const chips = items.map(describeChip);
  const groups = Map.groupBy(chips.filter(chip => chip.path), chip => chip.icon + '\n' + chip.name);
  return chips.map((chip) => {
    const known = (chip.ids || [chip.path]).map(id => twins[id]).find(Boolean);
    const peers = groups.get(chip.icon + '\n' + chip.name) || [];
    const local = peers.length > 1 ? distinguishingPart(chip.path, peers.map(peer => peer.path)) : '';
    return { ...chip, tag: chip.extra || known?.tag || local, sameName: known?.count || 0 };
  });
}

/**
 * 在 rows 行内能完整显示几个芯片。放不下全部时，给「+n」按钮留出位置。
 * lead 是排在最前、始终显示的候选芯片宽度。
 */
export function fitChips(widths, { width, gap, rows, more, lead = 0 }) {
  const place = (list) => {
    let row = 1, x = 0;
    for (const w of list) {
      const size = Math.min(w, width);
      if (x && x + gap + size > width) { row++; x = size; } else x += (x ? gap : 0) + size;
    }
    return row;
  };
  const head = lead ? [lead] : [];
  if (place([...head, ...widths]) <= rows) return widths.length;
  let count = widths.length;
  while (count > 0 && place([...head, ...widths.slice(0, count), more]) > rows) count--;
  return count;
}

/** 名称过长时从中间省略：开头是模块、结尾是动作，两头都能帮助辨认。 */
export function setChipName(element, name) {
  const text = String(name);
  const split = [...text].length > 14 ? [...text].slice(-6).join('') : '';
  const head = document.createElement('span');
  head.className = 'ai-chip-head';
  head.textContent = split ? text.slice(0, text.length - split.length) : text;
  element.replaceChildren(head);
  if (split) {
    const tail = document.createElement('span');
    tail.className = 'ai-chip-tail';
    tail.textContent = split;
    element.append(tail);
  }
}

function iconButton(className, name) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.tabIndex = -1;
  button.append(icon(name));
  return button;
}

/** 已附加的一项。主体单击定位，悬停高亮；固定和移除既有按钮也有按键。 */
export function createChip({ onLocate, onHover, onPin, onRemove }) {
  const element = document.createElement('span');
  element.className = 'ai-pinned-chip';
  element.setAttribute('role', 'listitem');
  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'ai-chip-main';
  main.setAttribute('aria-keyshortcuts', 'P Delete');
  const name = document.createElement('span');
  name.className = 'ai-chip-name';
  const tag = document.createElement('span');
  tag.className = 'ai-chip-tag';
  const actions = document.createElement('span');
  actions.className = 'ai-chip-actions';
  const pin = iconButton('ai-pinned-pin', 'pin');
  const remove = iconButton('ai-pinned-rm', 'remove');
  actions.append(pin, remove);
  element.append(main, actions);
  main.addEventListener('click', onLocate);
  pin.addEventListener('click', onPin);
  remove.addEventListener('click', onRemove);
  element.addEventListener('mouseenter', () => onHover(true));
  element.addEventListener('mouseleave', () => onHover(false));
  // 用类名而不是 :has(:focus-visible)：后者会让每次流式更新都重算整个面板的样式。
  element.addEventListener('focusin', () => { element.classList.toggle('key-focus', main.matches(':focus-visible')); onHover(true); });
  element.addEventListener('focusout', () => { element.classList.remove('key-focus'); onHover(false); });
  main.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); onRemove(); }
    else if (event.key.toLowerCase() === 'p') { event.preventDefault(); onPin(); }
  });
  let shown = '';
  return {
    element, main,
    update({ chip, pinned, title, pinLabel, removeLabel }) {
      const next = JSON.stringify([chip.icon, chip.name, chip.tag]);
      if (next !== shown) {
        shown = next;
        setChipName(name, chip.name);
        tag.textContent = chip.tag;
        main.replaceChildren(icon(chip.icon), name, ...(chip.tag ? [tag] : []));
        element.dataset.kind = chip.icon;
      }
      element.classList.toggle('is-pinned', pinned);
      main.title = title;
      main.setAttribute('aria-label', title);
      pin.setAttribute('aria-pressed', String(pinned));
      pin.setAttribute('aria-label', pinLabel);
      pin.title = pinLabel;
      remove.setAttribute('aria-label', removeLabel);
      remove.title = removeLabel;
    },
  };
}
