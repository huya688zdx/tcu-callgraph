/**
 * 带入的对象和附件，在输入框里各占一小格：图标 + 短名称，只在同名时加车型或目录标记，完整信息放在提示里。
 * 同名的几个合成一格、几个标记。前半部分是不依赖页面的计算，后半部分是元素。
 */
import { h, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { nameEl } from './ai-names.js';

const tailOf = id => String(id || '').replace(/^var::/, '').split('::').pop();
const baseOf = path => String(path || '').split('/').filter(Boolean).pop() || '.';

/** 图标名和短名称。名称相同的两项由 tag 区分。ends：一条线或一对函数的两端。 */
export function describeChip(item) {
  if (item.kind === 'pair') {
    const ends = [item.fromName || tailOf(item.fromId || item.ids?.[0]), item.toName || tailOf(item.toId || item.ids?.[1])];
    return { icon: 'pair', name: ends.join(' ↔ '), ends, ids: [item.fromId || item.ids?.[0], item.toId || item.ids?.[1]] };
  }
  if (item.kind === 'edge') {
    const label = (item.labels || []).find(entry => entry.preset === 'task') || item.labels?.[0];
    const ends = [item.fromName || tailOf(item.from), item.toName || tailOf(item.to)];
    return { icon: 'edge', name: ends.join(' → '), ends, extra: label?.text || '', ids: [item.from, item.to] };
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

/** 同名的函数、变量合成一格，其余各占一格。→ [{ key, items, labels }]，按先后。 */
export function groupChips(items, labels, keyOf) {
  const groups = new Map();
  items.forEach((item, i) => {
    const key = item.kind === 'node' ? `name:${labels[i].icon}:${labels[i].name}` : keyOf(item);
    if (!groups.has(key)) groups.set(key, { key, items: [], labels: [] });
    groups.get(key).items.push(item);
    groups.get(key).labels.push(labels[i]);
  });
  return [...groups.values()];
}

/** 在 rows 行内能完整显示几个。放不下全部时，给「+n」按钮留出位置。lead：排在最前、始终显示的宽度。 */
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

/** 一格里最多写几个标记，更多的写成 +n。 */
export const MAX_TAGS = 4;
const tagEl = tag => h('span.tag', null, tag);
/** 名字：一条线、一对函数写两个，各自缩短。max：最多几个字符。 */
export function chipName({ name, ends, icon: mark }, max) {
  const one = (text, limit) => nameEl(text, { px: 12, max: limit, call: mark === 'fn' });
  if (!ends) return h('span.ai-chip-name', null, one(name, max));
  const half = Math.max(12, Math.floor(max / 2));
  return h('span.ai-chip-name.two', null, one(ends[0], half), icon(mark === 'pair' ? 'pair' : 'arr', true), one(ends[1], half));
}

/** 一格。主体点了在画布上定位，指着时高亮；P 固定，Delete 移除。固定的带图钉，在清单里改。 */
export function createChip({ onOpen, onHover, onPin, onRemove }) {
  const main = h('button.ai-chip-main', { type: 'button', 'aria-keyshortcuts': 'P Delete', onclick: onOpen });
  const remove = h('button.ai-chip-rm', { type: 'button', tabindex: -1, onclick: onRemove }, icon('remove', true));
  const element = h('span.ai-pinned-chip', { role: 'listitem', onmouseenter: () => onHover(true), onmouseleave: () => onHover(false) }, main, remove);
  main.addEventListener('focus', () => onHover(true));
  main.addEventListener('blur', () => onHover(false));
  main.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); onRemove(); } else if (event.key.toLowerCase() === 'p') { event.preventDefault(); onPin(); }
  });
  let shown = '';
  return {
    element, main,
    /** labels：这一格里的几项；image：缩略图地址；note：名字后面的灰字，如行号范围。 */
    update({ labels, image = '', note = '', pinned = false, title, removeLabel, max }) {
      const next = JSON.stringify([labels.map(label => [label.icon, label.name, label.tag]), image.length, note, pinned, max]);
      if (next !== shown) {
        shown = next;
        const all = [...new Set(labels.map(label => label.tag).filter(Boolean))].sort(), tags = all.length > MAX_TAGS ? [...all.slice(0, MAX_TAGS - 1), `+${all.length - MAX_TAGS + 1}`] : all;
        put(main, image ? h('img.ai-att-thumb', { src: image, alt: '' }) : icon(labels[0].icon, true), tags.length ? h('span.tags', null, tags.map(tagEl)) : null, chipName(labels[0], max), note ? h('span.mut', null, note) : null, pinned ? icon('pin', true) : null);
        element.dataset.kind = labels[0].icon;
      }
      element.classList.toggle('is-pinned', pinned);
      main.title = title;
      main.setAttribute('aria-label', title);
      remove.title = removeLabel;
      remove.setAttribute('aria-label', removeLabel);
    },
  };
}
