/**
 * 长函数名怎样写短，以及写短以后怎样适应宽度。
 *
 * 按单词断开（Shift_|Calc|Downshift|…|Ratio），保留开头的若干完整单词和最后一个词，只省略一次：
 * 开头说明属于哪个模块，结尾说明算的是什么，中间最不影响辨认。工程里两个不同的名字
 * 绝不写成同一个样子。文本节点里是短写法，data-n 里是全名，宽度变化时只改这些文本节点。
 */
import { h } from './ai-dom.js';

/** 每个词带着它后面的下划线；拼回去一定等于原名。 */
export const words = name => String(name).match(/[A-Z]+(?![a-z])\d*_*|[A-Z]?[a-z\d]+_*|\d+_*|_+|[^]/gu) || [''];

/** 结尾留 tail 个词时的各种写法，从长到短。 */
function forms(parts, tail) {
  const end = parts.slice(-tail).join(''), out = [];
  for (let head = parts.length - tail - 1; head > 0; head--) out.push(parts.slice(0, head).join('') + '…' + end);
  return out;
}

/** 依次考虑的写法：留最后一个词的最长一种，再是留最后两个词的几种。 */
function candidates(name, limit) {
  const parts = words(name), one = forms(parts, 1);
  if (!one.length) return [];
  const fits = form => form.length <= limit;
  return [one.find(fits) || one.at(-1), ...forms(parts, 2).filter(fits)];
}

/**
 * 不超过 limit 个字符的写法。others 是开头和结尾的词相同的其他名字；
 * 凡是它们也可能写成的样子都不用，实在避不开就写全名。
 */
export function shorten(name, limit, others = []) {
  if (name.length <= limit) return name;
  const taken = new Set(others.flatMap(other => (other === name || other.length <= limit ? [other] : candidates(other, limit))));
  return candidates(name, limit).find(form => !taken.has(form)) || name;
}

const known = new Map(); // 首尾的词 → 工程里这样开头和结尾的名字
const written = new Map(); // 算过的短写法
const edges = (name) => { const parts = words(name); return parts[0] + '…' + parts.at(-1); };
let waiting = [];

/** 登记工程里的名字，短写法据此避免重复。names 可以是函数：第一次真的要缩短时才取。 */
export function learnNames(names) {
  waiting.push(names);
}
export function forgetNames() {
  known.clear();
  written.clear();
  waiting = [];
}
export function shortName(name, limit) {
  if (name.length <= limit) return name;
  if (waiting.length) {
    for (const names of waiting) for (const other of typeof names === 'function' ? names() : names) {
      const key = edges(other);
      if (known.has(key)) known.get(key).add(other); else known.set(key, new Set([other]));
    }
    waiting = [];
    written.clear();
  }
  const key = limit + '\n' + name;
  if (!written.has(key)) written.set(key, shorten(name, limit, [...known.get(edges(name)) || []]));
  return written.get(key);
}

/* ---------- 页面上的名字 ---------- */

/** 等宽字体一个字符的宽度，按字号。换了字体由 measureNames 重新量，不用改数字。 */
const advance = { 12: 6.6, 13: 7.15, 14: 7.7 };
/** 正文一行有多宽。助手宽度变化时由宿主更新。 */
let room = 379;
/** 元素 → 它在哪里、旁边占了多少、量过之后最多几个字符 */
const fits = new WeakMap();

/** 界面文字大致多宽：汉字假名占一格，其余按半格多一点。只用来提前留地方。 */
export const roughWidth = (text, px = 12) => [...String(text ?? '')].reduce((sum, c) => sum + (c.codePointAt(0) > 0x2e7f ? px : px * .56), 0);

export function measureNames(root) {
  for (const px of Object.keys(advance)) {
    const probe = h('span.probe', { style: `font-size:${px}px` }, 'x'.repeat(100));
    root.append(probe);
    advance[px] = probe.getBoundingClientRect().width / 100 || advance[px];
    probe.remove();
  }
}

function limitOf({ inText, used, px, max, tight, call }, length) {
  if (tight) return tight;
  if (max) return max;
  const chars = (room - used) / advance[px];
  // 正文里占不到一行的七成就写全名，否则最多用六成，留出地方给后面的话。
  if (inText) return length + call <= chars * 0.72 ? Infinity : Math.max(26, Math.floor(chars * 0.6));
  return Math.max(18, Math.floor(chars)) - call;
}

function write(el, fit) {
  const name = el.dataset.n, text = shortName(name, limitOf(fit, name.length));
  const shown = text + (fit.call ? '()' : '');
  if (el.textContent !== shown) el.textContent = shown;
}

/**
 * 名字元素。inText：在正文句子里；used：同一行里图形、车型标记占掉的宽度；max：固定的字符上限。
 * 函数名后面带括号，和变量区分开。
 */
export function nameEl(name, { call = false, inText = false, used = 0, px = 13, max = 0 } = {}) {
  const el = h('span.nm', { 'data-n': name });
  const fit = { inText, used, px, max, tight: 0, call: call ? 2 : 0, settled: false };
  fits.set(el, fit);
  write(el, fit);
  return el;
}

/**
 * 按字符数估算之后再按实际宽度量一次，真的放不下的才重取写法。
 * 先全部读，再全部写，几百个名字也只排版一次。每个字的宽度是量样品得来的，和这一处可能差一点，还放不下的再收几个字。
 */
export function settleNames(root) {
  let tight = [];
  for (const el of root.querySelectorAll('.nm[data-n]')) {
    const fit = fits.get(el);
    if (!fit || fit.settled) continue;
    const width = el.clientWidth;
    if (!width) continue; // 还没有显示出来，等显示时再量
    fit.settled = true;
    if (el.scrollWidth > width + 1) tight.push([el, fit, width]);
  }
  for (const [el, fit, width] of tight) {
    fit.tight = Math.max(8, Math.floor(width / advance[fit.px]) - fit.call);
    write(el, fit);
  }
  for (let round = 0; round < 3 && tight.length; round++) {
    tight = tight.filter(([el]) => el.scrollWidth > el.clientWidth + 1);
    for (const [el, fit] of tight) { fit.tight = Math.max(8, Math.min(fit.tight, el.textContent.length - fit.call) - 2); write(el, fit); }
  }
}

/** 忘掉按实际宽度量过的结果，回到按一行宽度取的写法。旁边的内容变了、要重新量时先调用。 */
export function loosenNames(root) {
  for (const el of root.querySelectorAll('.nm[data-n]')) {
    const fit = fits.get(el);
    if (!fit) continue;
    fit.settled = false;
    fit.tight = 0;
    write(el, fit);
  }
}

/** 正文宽度变了：只改名字的文本节点，其余原样。 */
export function fitNames(root, width = room) {
  room = width;
  loosenNames(root);
  settleNames(root);
}

/** 表格里不省略，在单词之间换行。 */
export const breakable = name => words(name).flatMap((part, i) => (i ? [h('wbr'), part] : [part]));
