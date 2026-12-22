/**
 * 把回答的正文画出来，边接收边补，写好的部分不再动。
 *
 * 每块自己记着元素：新增文字只影响最后一块，前面的元素、选区、展开的源码和焦点都原样留着。
 * 解析见 ai-markdown.js，名字指的是工程里哪一处见 ai-symbols.js。
 */
import { t } from '../i18n.js';
import { h, iconButton, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { inlineParts, parseBlocks, refsIn, stablePrefix } from './ai-markdown.js';
import { settleNames } from './ai-names.js';
import { isMarked, overlayKey } from './ai-overlay.js';
import { sourceEl, symbolEl, webLink } from './ai-refs.js';
import { readRef } from './ai-symbols.js';

/* ---------- 行内 ---------- */

/** 反引号里或正文里的一处指代。工程里没有的返回 null，由调用方按普通代码或原文显示。 */
function refEl(text, ctx, cell) {
  const ref = readRef(text), found = ref && ctx.book.find(ref, ctx.scope);
  if (!found) return null;
  if (ref.type === 'line' || ref.type === 'file') return sourceEl(found, { line: ref.line, end: ref.end, cell });
  return symbolEl(found, { cell });
}

function partNodes(part, ctx, cell) {
  switch (part.type) {
    case 'text': return part.text;
    case 'code': return refEl(part.text, ctx, cell) || h('code.pc', null, part.text);
    case 'ref': return refEl(part.text, ctx, cell) || part.fallback;
    case 'link': return webLink(part.text, part.url);
    case 'br': return h('br');
    default: return h(part.type, null, lineNodes(part.parts, ctx, cell));
  }
}

const isSymbol = node => node?.nodeType === 1 && node.matches('.sym');
const ARROW = /^\s*(?:→|->|=>|⇒)\s*/;
const PUNCTUATION = /^[，。；：、）】」』》！？,.;:)!?\]]+/;

/**
 * A → B → C 是一条调用路径：箭头跟着前一个名字走，不单独落到下一行；三个以上能整条标出。
 * 从第一个箭头起就套上同一层，路径边写边变长时只在后面追加。
 */
function ways(nodes) {
  const out = [], queue = [...nodes];
  while (queue.length) {
    const way = h('span.way'), stops = [];
    for (let arrow; isSymbol(queue[0]) && (arrow = ARROW.exec(typeof queue[1] === 'string' ? queue[1] : ''));) {
      stops.push(queue[0]);
      way.append(h('span.hop', null, queue.shift(), h('span.arw', null, '→')));
      queue[0] = queue[0].slice(arrow[0].length);
      if (!queue[0]) queue.shift();
    }
    if (!stops.length) { out.push(queue.shift()); continue; }
    out.push(way);
    if (isSymbol(queue[0])) { stops.push(queue[0]); way.append(queue.shift()); }
    else if (!queue.length) continue; // 箭头后面还没写出来
    if (stops.length < 3 || stops.some(stop => stop.dataset.many)) continue;
    const ids = stops.map(stop => stop.dataset.aiSym);
    const key = overlayKey(ids, ids.slice(1).map((to, n) => `${ids[n]}->${to}`)), on = isMarked(key);
    way.append(h('button.tx.go', { type: 'button', 'data-overlay-key': key, 'aria-pressed': String(on) }, icon('path', true), h('span', null, t(on ? 'ai.mark.unmark' : 'ai.mark.mark'))));
  }
  return out;
}

/** 标点跟着前面的指代，不单独落到下一行。 */
function glue(nodes) {
  nodes.forEach((node, i) => {
    const mark = node?.nodeType === 1 && node.matches('.sym, .src, .pc, .way') && typeof nodes[i + 1] === 'string' && PUNCTUATION.exec(nodes[i + 1]);
    if (!mark) return;
    nodes[i + 1] = nodes[i + 1].slice(mark[0].length);
    if (node.matches('.way')) node.append(h('span.nb', null, node.lastChild, mark[0]));
    else nodes[i] = h('span.nb', null, node, mark[0]);
  });
  return nodes;
}

const lineNodes = (parts, ctx, cell) => {
  const nodes = parts.flatMap(part => partNodes(part, ctx, cell));
  return cell ? nodes : glue(ways(nodes));
};
const inline = (text, ctx, cell = false) => lineNodes(inlineParts(text), ctx, cell);

/* ---------- 各种块 ---------- */

const C_LIKE = /^(?:|c|h|cc|cpp|c\+\+|cxx|hpp)$/i;
const TOKENS = /(\/\*.*?(?:\*\/|$)|\/\/.*$)|"(?:[^"\\]|\\.)*"|\b(?:if|else|for|while|do|switch|case|default|return|break|continue|static|const|extern|volatile|void|struct|enum|union|typedef|sizeof|unsigned|signed|char|short|int|long|float|double|bool|[us](?:8|16|32|64)|u?int(?:8|16|32|64)_t)\b/g;

/** 一行 C 代码：只分出注释和关键字，其余原样。 */
export function codeLine(line, lang = '') {
  if (!C_LIKE.test(lang)) return [line];
  const out = [];
  let at = 0;
  for (const m of line.matchAll(TOKENS)) {
    if (m[0][0] === '"') continue;
    out.push(line.slice(at, m.index), h(m[1] ? 'span.cm' : 'span.kw', null, m[0]));
    at = m.index + m[0].length;
  }
  return [...out, line.slice(at)];
}

const paragraphNodes = (block, ctx) => block.lines.flatMap((line, i) => [i ? h('br') : null, ...inline(line, ctx)]);

/** 列表项里的第一段直接写在项目里，其余按块放。 */
function itemEl(item, ctx) {
  const [first, ...rest] = item.blocks, lead = first?.type === 'p';
  const box = item.task === null ? null
    : h('span.tick' + (item.task ? '.on' : ''), { role: 'img', 'aria-label': t(item.task ? 'ai.prose.taskDone' : 'ai.prose.taskOpen') }, item.task ? icon('check', true) : null);
  return h('li' + (box ? '.task' : ''), null, box, lead ? paragraphNodes(first, ctx) : null, (lead ? rest : item.blocks).map(block => blockEl(block, ctx)));
}

/** 最小宽度按列给够，再窄就在自己的框里横向滚动，不把列拆成一条条记录。 */
function tableEl(block, ctx) {
  const numeric = block.align.map(align => align === 'right');
  const least = block.head.length < 5 ? 84 : 75;
  const row = (cells, tag) => h('tr', null, cells.map((cell, i) =>
    h(tag, { class: { right: 'num', center: 'mid' }[block.align[i]] || null, scope: tag === 'th' ? 'col' : null }, inline(cell, ctx, true))));
  const names = block.head.map(plainCell).filter(Boolean).join(t('ai.prose.comma'));
  return h('div.ai-table-wrap', { tabindex: 0, role: 'region', 'aria-label': t('ai.prose.table', { columns: names }) },
    h('table.ai-md-table', { style: `min-width:${numeric.reduce((sum, is) => sum + (is ? 52 : least), 0)}px` },
      h('thead', null, row(block.head, 'th')), h('tbody', null, block.rows.map(cells => row(cells, 'td')))));
}
const plainCell = cell => inlineParts(cell).map(part => part.text ?? part.parts?.map(inner => inner.text || '').join('') ?? '').join('');

/** 每行一个元素，换行符放在下一行的开头：写新的一行时，前面的行一个字符都不变。 */
const codeRow = (block, i) => h('span', null, i ? '\n' : '', codeLine(block.lines[i], block.lang));
const codeEl = block => h('div.code', null,
  h('pre', { tabindex: 0, 'aria-label': t('ai.prose.code', { lang: block.lang }).trim() }, h('code', null, block.lines.map((_, i) => codeRow(block, i)))),
  iconButton('copy', t('ai.prose.copyCode'), null, { class: 'cp' }));
/** 代码块右上角按钮要复制的全文。 */
export const codeOf = button => button.closest('.code').querySelector('code').textContent;

function blockEl(block, ctx) {
  switch (block.type) {
    case 'p': return h('p', null, paragraphNodes(block, ctx));
    case 'heading': return h(block.level < 3 ? 'h3' : 'h4', null, inline(block.text, ctx));
    case 'rule': return h('hr');
    case 'code': return codeEl(block);
    case 'table': return tableEl(block, ctx);
    case 'quote': return h('blockquote' + (block.warn ? '.warn' : ''), null, block.warn ? icon('warn') : null, block.blocks.map(inner => blockEl(inner, ctx)));
    default: return h(block.ordered ? 'ol' : 'ul', { start: block.ordered && block.start !== 1 ? block.start : null }, block.items.map(item => itemEl(item, ctx)));
  }
}

/* ---------- 只改变了的部分 ---------- */

/** 能点的东西按它指向哪里比较：短写法、是否标出、是否展开都不算不同。 */
const keyOf = node => (node.nodeType !== 1 ? null
  : node.dataset.aiSym ?? node.dataset.overlayKey ?? (node.matches('.src') ? [node.dataset.file ?? node.dataset.files, node.dataset.line, node.dataset.end].join('\n') : null));
/** 读者自己展开的源码插在正文里，不参加比较。 */
const own = el => [...el.childNodes].filter(node => !node.matches?.('.ex, .exr'));

/** 让 el 变成 next 的样子，相同的节点留着不动。 */
function morph(el, next) {
  const old = own(el), fresh = [...next.childNodes];
  fresh.forEach((want, i) => {
    const node = old[i];
    if (!node) {
      // 展开的源码排在这一段文字的后面
      const last = own(el).at(-1);
      if (last) last.after(want); else el.prepend(want);
      return;
    }
    if (node.nodeType === 3 && want.nodeType === 3) {
      if (want.data.startsWith(node.data)) { if (want.length > node.length) node.appendData(want.data.slice(node.length)); } else node.data = want.data;
      return;
    }
    const key = keyOf(node);
    if (key !== null && key === keyOf(want) && node.dataset.many === want.dataset.many) return;
    if (key === null && node.nodeType === 1 && want.nodeType === 1 && keyOf(want) === null && node.tagName === want.tagName && node.className === want.className) morph(node, want);
    else node.replaceWith(want);
  });
  for (const node of old.slice(fresh.length)) node.remove();
}

/** 表格列宽要等整张表到齐才定得下来：先占一行写明收到几行，到齐后一次画出，不会一列列跳。 */
function waitingTable(view, block) {
  const columns = block.head.map(plainCell).filter(Boolean).slice(0, 4).join(t('ai.prose.comma'));
  const text = t('ai.prose.tableWait', { columns, n: block.rows.length });
  if (view?.el.matches('.twait')) { view.el.lastChild.textContent = text; return view.el; }
  return h('div.twait', null, h('i.spin'), h('span', null, text));
}

/** 让 view 显示 block，返回该放在页面上的元素；能接着写的不换元素。 */
function update(view, block, ctx, waiting) {
  if (waiting) return waitingTable(view, block);
  const old = view?.block, el = view?.el;
  if (!old || view.waiting || old.type !== block.type || block.type === 'table' || old.lang !== block.lang) return blockEl(block, ctx);
  if (block.type === 'code' || block.type === 'list') {
    // 代码按行、列表按项比较，几百行里只有最后一行在变。
    const [a, b, build] = block.type === 'code' ? [old.lines, block.lines, i => codeRow(block, i)]
      : [old.items, block.items, i => itemEl(block.items[i], ctx)];
    if (old.ordered !== block.ordered || old.start !== block.start) return blockEl(block, ctx);
    const parent = block.type === 'code' ? el.querySelector('code') : el, rows = [...parent.children];
    let i = 0;
    while (i < a.length && i < b.length && (a[i].raw ?? a[i]) === (b[i].raw ?? b[i]) && a[i].task === b[i].task) i++;
    for (const row of rows.slice(b.length)) row.remove();
    for (; i < b.length; i++) {
      const want = build(i);
      if (!rows[i]) parent.append(want);
      else if (rows[i].className === want.className) morph(rows[i], want);
      else rows[i].replaceWith(want);
    }
    return el;
  }
  const next = blockEl(block, ctx);
  if (next.tagName !== el.tagName || next.className !== el.className) return next;
  morph(el, next);
  return el;
}

/* ---------- 正文 ---------- */

/** 一次画这么多字，其余等浏览器空下来再画，打开很长的回答时不卡。 */
const FIRST_PAINT = 6000;
const idle = globalThis.requestIdleCallback || (run => setTimeout(() => run({ timeRemaining: () => 8 }), 1));
/** 正文里提到的全部名字，去问名册用。 */
export const keysIn = text => refsIn(text).flatMap(item => readRef(item.text)?.keys || []);

/**
 * root 里的正文。ctx.book 是名册，ctx.scope 是这一问的对象；ctx.onGrow 在晚到的内容画好后调用。
 * set(全文, { streaming })：streaming 时只显示样子已经定下来的部分。
 */
export function createProse(root, ctx) {
  let text = '', shown = '';
  let views = []; // 每块 { block, el, at, waiting, keys }，at 是它在全文里开始的位置
  let writing = false, live = false; // live：这段文字是看着写出来的，不能画了又变
  let timer = 0, generation = 0;
  let extra = null; // 宿主放在结论后面的一格
  root.replaceChildren();

  /** 页面上最后一块从这里开始；前面的都不会再变。 */
  const openAt = () => views.at(-1)?.at ?? 0;
  /** 收到的文字里还没定下来的最后一块从哪里开始。紧接在表格下面的一行可能还是表格的一行，和表格一起算。 */
  function tailAt() {
    const from = openAt(), blocks = parseBlocks(text.slice(from)), last = blocks.at(-1), table = blocks.at(-2);
    if (!last) return from;
    const joined = table?.type === 'table' && last.type === 'p' && !/\n\s*\n$/.test(text.slice(from + table.at, from + last.at));
    return from + (joined ? table : last).at;
  }
  /** 要显示的文字。名字还没问到结果时也先扣住，不会先是代码、过一会儿变成链接。 */
  function visible() {
    if (!live) return text.trimEnd();
    const from = openAt();
    let stop = text.length, close = '';
    /** 只留到 limit 为止、样子已经定下来的部分。 */
    const cut = (start, limit) => {
      const stable = stablePrefix(text.slice(start, limit));
      stop = start + stable.end;
      close = stable.close;
    };
    if (writing) cut(tailAt(), text.length);
    for (const item of refsIn(text.slice(from, stop))) {
      const ref = readRef(item.text);
      if (!ref) continue;
      ctx.book.want(ref.keys);
      if (from + item.at < shown.length - 4 || !ctx.book.waiting(ref)) continue; // 末尾可能有补上的结尾标记
      cut(from, from + item.at);
      clearTimeout(timer);
      timer = setTimeout(paint, 120);
      break;
    }
    return text.slice(0, stop).trimEnd() + close;
  }

  /** 新块接在最后一块和它下面展开的源码之后；再往后可能有宿主加的提示。 */
  function append(el) {
    let after = views.length ? views.at(-1).el.nextSibling : root.firstChild;
    while (views.length && after && (after === extra || after.classList?.contains('ex'))) after = after.nextSibling;
    root.insertBefore(el, after);
  }
  /** 第一段是结论，extra 紧跟在它后面。正在写的时候和下一段一起出现，写好的文字不会被它推开。 */
  function placeExtra() {
    if (!extra) return;
    const first = views.findIndex(view => view.block.type !== 'heading');
    if (first < 0 || (writing && views.length < first + 2)) return;
    let at = views[first].el;
    while (at.nextSibling?.classList?.contains('ex')) at = at.nextSibling;
    if (at.nextSibling !== extra) at.after(extra);
  }

  function paint(budget = Infinity) {
    clearTimeout(timer);
    const next = visible();
    // 写完时文字可能没变，但占位的表格要换成真的。
    if (views.length && next === shown && (writing || !views.at(-1).waiting)) return;
    const mine = ++generation;
    const same = views.length && next.startsWith(shown.slice(0, openAt()));
    const keep = same ? views.length - 1 : 0, from = same ? openAt() : 0;
    const blocks = parseBlocks(next.slice(from)), partial = writing || (live && next !== text.trimEnd());
    for (const view of views.splice(keep + blocks.length)) view.el.remove();
    shown = next;
    let done = 0;
    const draw = (limit) => {
      for (let size = 0; done < blocks.length && size <= limit; done++) {
        const block = blocks[done], view = views[keep + done], hold = block.type === 'table' && partial && done === blocks.length - 1;
        size += (blocks[done + 1]?.at ?? next.length) - block.at;
        const el = update(view, block, ctx, hold);
        if (!view) append(el);
        else if (el !== view.el) view.el.replaceWith(el);
        views[keep + done] = { block, el, at: from + block.at, waiting: hold };
      }
      placeExtra();
      settleNames(root);
    };
    const rest = (deadline) => {
      if (mine !== generation) return;
      do draw(1000); while (done < blocks.length && deadline.timeRemaining() > 4);
      if (done < blocks.length) idle(rest);
      ctx.onGrow?.();
    };
    draw(budget);
    if (done < blocks.length) idle(rest);
  }

  return {
    get text() { return text; },
    set(value, { streaming = false } = {}) {
      text = String(value ?? '').replace(/\r\n?/g, '\n');
      writing = streaming;
      live ||= streaming;
      if (!live) ctx.book.want(keysIn(text));
      paint(live || views.length ? Infinity : FIRST_PAINT);
    },
    /** 名册有了答案：提到这些名字的块重画，没变的节点仍然不动。 */
    refresh(keys) {
      if (live) paint();
      views.forEach((view, i) => {
        // 每块提到的名字只找一次；对话里回答很多时，多数块和这批名字无关。
        view.keys ??= new Set(keysIn(shown.slice(view.at, views[i + 1]?.at)));
        if (view.waiting || view.keys.isDisjointFrom(keys)) return;
        ctx.book.want(view.keys); // 提前打听时没有定论的，现在要用了
        const next = blockEl(view.block, ctx);
        if (next.tagName === view.el.tagName && next.className === view.el.className) morph(view.el, next);
        else { view.el.replaceWith(next); view.el = next; }
      });
      settleNames(root);
    },
    /** 紧跟在结论后面的一格，换掉原来的；为空时去掉。 */
    aside(el) {
      extra?.remove();
      extra = el;
      placeExtra();
    },
    /** 不再更新：取消还没画完的部分和等待。 */
    stop() {
      clearTimeout(timer);
      generation++;
    },
  };
}
