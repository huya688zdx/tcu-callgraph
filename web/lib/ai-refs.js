/**
 * 回答里能点的几种东西，各有各的样子：
 * 等宽字加细线是「这是谁」，带括号的是函数，不带的是变量；蓝色的「文件名:行号」点了打开源码；
 * 用箭头连着的是调用路径；网页是蓝字加外跳箭头。标在画布上时名字变紫。
 * 清单和逐层的图里另有方块，表示此刻在不在画布上；正文里只写在读屏文字里，免得一行里到处是记号。
 * 同名而定不下来的写明有几个，点开再选。
 */
import { t } from '../i18n.js';
import { h } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { breakable, nameEl } from './ai-names.js';
import { state } from './state.js';

const baseOf = path => path.split('/').pop();
/** 车型标记、方块连同间距占掉的宽度，名字按剩下的宽度取写法。 */
const MARK = 14, TAG = 32;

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
 * 函数或变量。found 来自名册；cell：表格里按单词换行，不省略；plain：清单和图里的小一号，能用满一行，或最多 max 个字符。
 * tag：写不写车型，别处已经写明时不写；state：前面加方块，说明在不在画布上。px：字号；used：同一行里旁边占掉的宽度。
 */
export function symbolEl(found, { cell = false, plain = false, tag: tagged = true, state: square = false, px = plain ? 12 : 13, max = 0, used = 0 } = {}) {
  const item = found.one || found.list[0], many = found.one ? 0 : found.count, call = item.kind !== 'var';
  const tag = many ? (tagged ? h('span.tag.x', null, `×${many}`) : null) : tagged ? tagEl(item.tag) : null;
  const button = h('button.sym.ai-sym-link' + (cell ? '.cell' : plain ? '.pl' : '') + (!many && isMarked(item.id) ? '.live' : ''), {
    type: 'button', 'data-ai-sym': many ? item.name : item.id, 'data-name': item.name, 'data-kind': item.kind,
    'data-tag': many ? null : item.tag || null, 'data-many': many || null,
  }, many || !square ? null : h('i.mk' + (call ? '' : '.var') + (onCanvas(item.id) ? '.on' : '')), tag,
  cell ? h('span.nmw', null, breakable(item.name), call ? '()' : '')
    : nameEl(item.name, { call, inText: !plain, px, max, used: used + (square ? MARK : 0) + (tag ? TAG : 0) }));
  button.ref = found;
  labelRef(button);
  return button;
}

/** 同名的几个定义写一个名字、几个标记，点开先选；只有一个就直接是它。items 的名字相同。 */
export function namesEl(items, options = {}) {
  const tags = [...new Set(items.map(item => item.tag).filter(Boolean))].sort(), one = items.length === 1 ? items[0] : null;
  return [tags.length ? h('span.tags', null, tags.map(tagEl)) : null, symbolEl({ one, list: items, count: items.length }, { plain: true, tag: false, ...options })];
}

/** 源码位置：蓝字，永远写出文件名，或换成 text。line 为 0 时是整个文件。 */
export function sourceEl(found, { line = 0, end = 0, cell = false, text = '', tag: tagged = true } = {}) {
  const item = found.one, name = text || baseOf((item || found.list[0]).file) + (line ? `:${line}${end ? '–' + end : ''}` : '');
  const tag = !item ? h('span.tag.x', null, `×${found.count}`) : tagged ? tagEl(item.tag) : null, file = h('span.f', null, name);
  const button = h('button.src' + (cell ? '.cell' : ''), {
    type: 'button', 'data-file': item ? item.file : null, 'data-files': item ? null : name,
    'data-line': line || null, 'data-end': end || null, 'data-tag': item?.tag || null, 'data-many': item ? null : found.count,
  }, cell ? [tag && h('span.ibk', null, tag), h('span.ibk', null, file)] : [tag, file]);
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

/** 画布内容变了：方块和读屏文字跟着变。 */
export function markCanvas(root) {
  for (const button of root.querySelectorAll('.sym:not([data-many])')) {
    button.querySelector('.mk')?.classList.toggle('on', onCanvas(button.dataset.aiSym));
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

/** 选中的内容，名字换成完整编号和完整路径；缩短的写法只在页面上用，临时展开的源码不算回答的内容。没有要换的时返回 null。 */
function spelledOut(root) {
  const selection = getSelection();
  if (!selection.rangeCount || selection.isCollapsed || !root.contains(selection.anchorNode)) return null;
  const copy = h('div.copying', null, selection.getRangeAt(0).cloneContents());
  if (!copy.querySelector('.sym, .src, .ex')) return null;
  for (const el of copy.querySelectorAll('.ex, .exr, .cp, .tx, .sr, .loc2, svg')) el.remove();
  for (const el of copy.querySelectorAll('.sym')) el.replaceWith(el.dataset.many ? el.dataset.name : el.dataset.aiSym);
  for (const el of copy.querySelectorAll('.src')) el.replaceWith(el.dataset.many ? el.dataset.files : el.title);
  return copy;
}
export function copyFullNames(event, root) {
  const copy = spelledOut(root);
  if (!copy) return;
  root.append(copy);
  event.clipboardData.setData('text/plain', copy.innerText);
  event.clipboardData.setData('text/html', copy.innerHTML);
  copy.remove();
  event.preventDefault();
}
/** 选中的文字，和复制出去的一样。 */
export function fullText(root) {
  const copy = spelledOut(root);
  if (!copy) return getSelection().toString().trim();
  root.append(copy);
  const text = copy.innerText.trim();
  copy.remove();
  return text;
}
