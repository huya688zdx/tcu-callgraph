/**
 * 回答里能点的几种东西，各有各的样子，不靠颜色也分得出来：
 * 函数是方块加括号，变量是菱形，源码位置是尖括号加点状下划线，路径用箭头连着，网页是实线下划线加外跳箭头。
 * 方块表示此刻在不在画布上，标在画布上时变紫；同名而定不下来的不给方块，写明有几个，点开再选。
 */
import { t } from '../i18n.js';
import { h } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { breakable, nameEl } from './ai-names.js';
import { state } from './state.js';

const baseOf = path => path.split('/').pop();
/** 车型标记、图形和间距占掉的宽度，名字按剩下的宽度取写法。 */
const MARK = 12, TAG = 32, PADDING = 12;

const shown = { nodes: null, size: 0, ids: new Set() };
export function onCanvas(id) {
  const nodes = state.view?.nodes || [];
  if (shown.nodes !== nodes || shown.size !== nodes.length) {
    Object.assign(shown, { nodes, size: nodes.length, ids: new Set(nodes.map(node => node.id)) });
  }
  return shown.ids.has(id);
}

/** 此刻单独标在画布上的就是这一个。 */
const isMarked = id => state.aiOverlay?.kind === 'one' && state.aiOverlay.nodeIds[0] === id;

const tagEl = tag => (tag ? h('span.tag', null, tag) : null);
const kindName = kind => t(kind === 'var' ? 'manual.kindVar' : 'manual.kindFn');

function describeSymbol(button) {
  const { aiSym: id, name, many, tag, kind } = button.dataset;
  if (many) return t('ai.ref.many', { kind: kindName(kind), name, n: many });
  return t('ai.ref.symbol', { kind: kindName(kind), name: [tag, name].filter(Boolean).join(' '), where: t(onCanvas(id) ? 'ai.ref.onCanvas' : 'ai.ref.offCanvas') });
}

/**
 * 函数或变量。found 来自名册；cell：表格里按单词换行，不省略；plain：清单里没有底色的一种，能用满一行，或最多 max 个字符。
 * tag、square：车型标记和方块，别处已经写明时不写。used：同一行里旁边占掉的宽度。
 */
export function symbolEl(found, { cell = false, plain = false, tag: tagged = true, square = true, max = 0, used = 0 } = {}) {
  const item = found.one || found.list[0], many = found.one ? 0 : found.count, call = item.kind !== 'var';
  const tag = !tagged ? null : many ? h('span.tag.x', null, `×${many}`) : tagEl(item.tag);
  const button = h('button.sym.ai-sym-link' + (cell ? '.cell' : plain ? '.pl' : '') + (!many && isMarked(item.id) ? '.live' : ''), {
    type: 'button', 'data-ai-sym': many ? item.name : item.id, 'data-name': item.name, 'data-kind': item.kind,
    'data-tag': many ? null : item.tag || null, 'data-many': many || null,
  }, many || !square ? null : h('i.mk' + (call ? '' : '.var') + (onCanvas(item.id) ? '.on' : '')), tag,
  cell ? h('span.nmw', null, breakable(item.name), call ? '()' : '')
    : nameEl(item.name, { call, inText: !plain, px: plain ? 12 : 13, max, used: used + MARK + PADDING + (tag ? TAG : 0) }));
  button.ref = found;
  labelRef(button);
  return button;
}

/** 同名的几个定义写一个名字、几个标记，点开先选；只有一个就直接是它。items 的名字相同。 */
export function namesEl(items, options = {}) {
  const tags = [...new Set(items.map(item => item.tag).filter(Boolean))].sort(), one = items.length === 1 ? items[0] : null;
  return [tags.length ? h('span.tags', null, tags.map(tagEl)) : null, symbolEl({ one, list: items, count: items.length }, { plain: true, tag: false, ...options })];
}

/** 源码位置：尖括号、蓝字、点状下划线，永远写出文件名，或换成 text。line 为 0 时是整个文件。 */
export function sourceEl(found, { line = 0, end = 0, cell = false, text = '' } = {}) {
  const item = found.one, name = text || baseOf((item || found.list[0]).file) + (line ? `:${line}${end ? '–' + end : ''}` : '');
  const mark = icon('src', true), tag = item ? tagEl(item.tag) : h('span.tag.x', null, `×${found.count}`), file = h('span.f', null, name);
  const button = h('button.src' + (cell ? '.cell' : ''), {
    type: 'button', 'data-file': item ? item.file : null, 'data-files': item ? null : name,
    'data-line': line || null, 'data-end': end || null, 'data-tag': item?.tag || null, 'data-many': item ? null : found.count,
  }, !cell ? [mark, tag, file] : tag ? [h('span.ibk', null, mark, tag), h('span.ibk', null, file)] : h('span.ibk', null, mark, file));
  button.ref = found;
  labelRef(button);
  return button;
}

export const webLink = (text, url) =>
  h('a', { href: url, target: '_blank', rel: 'noreferrer noopener', title: url }, text, icon('ext', true));

/** 名称和提示。切换语言、画布变化后重写，不动元素本身。 */
function labelRef(button) {
  const { file, line, end, many, aiSym } = button.dataset;
  let label, title;
  if (aiSym) {
    label = describeSymbol(button);
    title = many ? label : aiSym.replace(/^var::/, '');
  } else if (many) {
    label = title = t('ai.ref.manyFiles', { name: button.dataset.files, n: many });
  } else {
    label = line ? t('ai.ref.source', { file, line }) : t('ai.ref.file', { file });
    title = file + (line ? `:${line}${end ? '-' + end : ''}` : '');
  }
  button.title = title;
  button.setAttribute('aria-label', label);
}

/** 画布内容变了：方块跟着变。 */
export function markCanvas(root) {
  for (const button of root.querySelectorAll('.sym:not([data-many])')) {
    const mark = button.querySelector('.mk'), on = onCanvas(button.dataset.aiSym);
    if (!mark || mark.classList.contains('on') === on) continue;
    mark.classList.toggle('on', on);
    labelRef(button);
  }
}
/** 画布上标着的换了一处。 */
export function markLive(root) {
  for (const button of root.querySelectorAll('.sym.live')) if (!isMarked(button.dataset.aiSym)) button.classList.remove('live');
  if (state.aiOverlay?.kind !== 'one') return;
  for (const button of root.querySelectorAll(`.sym[data-ai-sym="${CSS.escape(state.aiOverlay.nodeIds[0])}"]`)) button.classList.add('live');
}
export function relabelRefs(root) {
  for (const button of root.querySelectorAll('.sym, .src')) labelRef(button);
}

/** 复制出去的文字用完整编号和完整路径，缩短的写法只在页面上用；临时展开的源码不算回答的内容。 */
export function copyFullNames(event, root) {
  const selection = getSelection();
  if (!selection.rangeCount || selection.isCollapsed || !root.contains(selection.anchorNode)) return;
  const copy = h('div.copying', null, selection.getRangeAt(0).cloneContents());
  if (!copy.querySelector('.sym, .src, .ex')) return;
  for (const el of copy.querySelectorAll('.ex, .exr, .cp, .tx, .sr, svg')) el.remove();
  for (const el of copy.querySelectorAll('.sym')) el.replaceWith(el.dataset.many ? el.dataset.name : el.dataset.aiSym);
  for (const el of copy.querySelectorAll('.src')) el.replaceWith(el.dataset.many ? el.dataset.files : el.title);
  root.append(copy);
  event.clipboardData.setData('text/plain', copy.innerText);
  event.clipboardData.setData('text/html', copy.innerHTML);
  copy.remove();
  event.preventDefault();
}
