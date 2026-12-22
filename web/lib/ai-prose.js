/**
 * 把回答的正文画出来，边接收边补，写好的部分不再动。
 *
 * 每块自己记着元素：新增文字只影响最后一块，前面的元素、选区、展开的源码和焦点都原样留着。
 * 解析见 ai-markdown.js，名字指的是工程里哪一处见 ai-symbols.js。
 */
import { t } from '../i18n.js';
import { DEF } from './ai-defaults.js';
import { h, iconButton, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { inlineParts, markOpening, maybeTitle, parseBlocks, refsIn, stablePrefix } from './ai-markdown.js';
import { roughWidth, settleNames } from './ai-names.js';
import { isMarked, overlayKey } from './ai-overlay.js';
import { sourceEl, symbolEl, webLink } from './ai-refs.js';
import { readRef } from './ai-symbols.js';

/* ---------- 行内 ---------- */

/** 一段话、一项、一行表格各自从头说起：开头默认在说这一问的那款车。row：同一行表格里各格的文字。 */
const speak = (ctx, more) => ({ ...ctx, said: ctx.home, ...more });
/** 车型只在说出新东西时写：刚说过的、同一行里单独成格的不再写。省掉的只是重复，名字指哪一个从不靠它。 */
function tells(tag, voice) {
  if (!tag) return false;
  const fresh = tag !== voice.said && !voice.row?.has(tag);
  voice.said = tag;
  return fresh;
}

/** 反引号里或正文里的一处指代。工程里没有的返回 null，由调用方按普通代码或原文显示。 */
function refEl(text, ctx, cell) {
  const ref = readRef(text), found = ref && ctx.book.find(ref, ctx.scope);
  if (!found) return null;
  const tag = !found.one || tells(found.one.tag, ctx);
  if (ref.type === 'line' || ref.type === 'file') return sourceEl(found, { line: ref.line, end: ref.end, cell, tag });
  return symbolEl(found, { cell, tag, ...(ctx.lead && { px: 14 }) });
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
    way.classList.toggle('live', on);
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

const paragraphNodes = (block, ctx) => { const voice = speak(ctx, { lead: block.lead }); return block.lines.flatMap((line, i) => [i ? h('br') : null, ...inline(line, voice)]); };

/** 列表项里的第一段直接写在项目里，其余按块放。 */
function itemEl(item, ctx) {
  const [first, ...rest] = item.blocks, lead = first?.type === 'p';
  const box = item.task === null ? null
    : h('span.tick' + (item.task ? '.on' : ''), { role: 'img', 'aria-label': t(item.task ? 'ai.prose.taskDone' : 'ai.prose.taskOpen') }, item.task ? icon('check', true) : null);
  return h('li' + (box ? '.task' : ''), null, box, lead ? paragraphNodes(first, ctx) : null, (lead ? rest : item.blocks).map(block => blockEl(block, ctx)));
}

/** 这一格只写了一处指代时，它是哪一种。 */
function onlyRef(cell) {
  const parts = inlineParts(cell).filter(part => part.type !== 'text' || part.text.trim());
  return parts.length === 1 && ['code', 'ref'].includes(parts[0].type) ? readRef(parts[0].text)?.type : '';
}
/**
 * 每列至少多宽：数字列窄，短词列（车型）按字数，其余给够一个单词。再窄就在自己的框里横向滚动，不把列拆成一条条记录。
 * 面板很窄时，整列都是源码位置的那一列并到名字下面：看得见比列对齐要紧。
 */
function tableShape({ head, align, rows }) {
  const column = (types, from = 0) => (rows.length ? head.findIndex((_, i) => i >= from && rows.every(row => types.includes(onlyRef(row[i] || '')))) : -1);
  const loc = column(['line'], 1), name = loc < 0 ? -1 : column(['symbol', 'name']), into = name < 0 ? -1 : loc;
  const word = i => Math.max(36, Math.min(head.length < 5 ? 84 : 75, 10 + Math.max(...[head, ...rows].map(row => roughWidth(plainCell(row[i] || ''), 13)))));
  const sum = narrow => head.reduce((total, _, i) => total + (narrow && i === into ? 0 : align[i] === 'right' ? (narrow ? 36 : 46) : word(i)), 0);
  return { into, name: into < 0 ? -1 : name, style: `--mw:${Math.round(sum(false))}px;--mn:${Math.round(sum(true))}px` };
}
/** 一行表格的各格。shape：窄时位置那一列写到名字下面。 */
function rowCells({ align, shape }, cells, tag, ctx) {
  const line = new Set(cells.map(plainCell)), write = cell => inline(cell, speak(ctx, { row: line }), true);
  return cells.map((cell, i) => h(tag, { class: [{ right: 'num', center: 'mid' }[align[i]], i === shape?.into && 'locc'].filter(Boolean).join(' ') || null, scope: tag === 'th' ? 'col' : null },
    write(cell), tag === 'td' && i === shape?.name ? h('span.loc2', null, write(cells[shape.into])) : null));
}
function tableEl(block, ctx) {
  const { align, rows } = block, shape = tableShape(block);
  const row = (cells, tag) => h('tr', null, rowCells({ align, shape }, cells, tag, ctx));
  const names = block.head.map(plainCell).filter(Boolean).join(t('ai.prose.comma'));
  const wrap = h('div.ai-table-wrap', { tabindex: 0, role: 'region', 'aria-label': t('ai.prose.table', { columns: names }) },
    h('table.ai-md-table', { style: shape.style }, h('thead', null, row(block.head, 'th')), h('tbody', null, rows.map(cells => row(cells, 'td')))));
  if (rows.length < DEF.rows.from) return wrap;
  const el = h('div.part', null, wrap);
  fold(el, block, ctx);
  return el;
}

/* ---------- 长内容：先列几项，旁边写明总数 ---------- */

/** 每一项都以函数、变量或文件开头的清单是数据，可以收；论述从不收。 */
const isData = block => block.items.length > 1 && block.items.every(({ blocks: [first] }) => {
  if (first?.type !== 'p') return false;
  const [part] = inlineParts(first.lines[0]);
  return ['code', 'ref'].includes(part?.type) && Boolean(readRef(part.text));
});
const unfolded = new WeakSet();
const latest = new WeakMap(); // 元素 → 它现在的内容，边写边点「查看全部」时用
/** 上面最近的标题，当作清单的名字。 */
function headingOf(el) {
  for (let at = el.previousElementSibling; at; at = at.previousElementSibling) if (at.matches('h3, h4')) return at.textContent;
  return '';
}
/** 正文里的表格和清单原样放进清单窗口，多出搜索、分组和排序。 */
function listSpec(el, { type, head, align, rows, items }, ctx) {
  const tagIn = (text) => { const tags = new Set(refsIn(text).map(item => ctx.book.find(readRef(item.text), ctx.scope)?.one?.tag).filter(Boolean)); return tags.size === 1 ? [...tags][0] : ''; };
  const grouped = list => (new Set(list.map(item => item.tag).filter(Boolean)).size > 1 ? ['none', 'tag'] : ['none']);
  if (type === 'table') {
    const list = rows.map(cells => ({ cells, text: cells.map(plainCell).join(' '), tag: tagIn(cells.join(' ')) })), tags = new Set(list.map(item => item.tag));
    // 车型单独写成一格的行，也归到那款车。
    for (const item of list) item.tag ||= item.cells.map(plainCell).find(cell => cell && tags.has(cell)) || '';
    const shape = tableShape({ head, align, rows });
    return { title: headingOf(el) || t('ai.list.table'), unit: 'row', items: list, groups: grouped(list),
      table: { head, align, plain: plainCell, style: `min-width:${/--mw:([^;]+)/.exec(shape.style)[1]}`, cells: item => rowCells({ align }, item.cells, 'td', ctx) } };
  }
  const list = items.map(item => ({ item, name: plainCell(item.blocks[0].lines[0]), text: plainCell(item.raw || item.blocks[0].lines.join(' ')), tag: tagIn(item.raw || item.blocks[0].lines.join(' ')) }));
  return { title: headingOf(el) || t('ai.list.items'), unit: 'item', items: list, groups: grouped(list), sorts: ['none', 'name'], row: ({ item }) => h('div.lr.md', null, h('span', null, [...itemEl(item, ctx).childNodes])) };
}
const FOLDS = { table: ['ai.prose.allRows', DEF.rows], list: ['ai.prose.allItems', DEF.rows], code: ['ai.prose.allLines', DEF.code] };
const rowsOf = (el, type) => [...(type === 'list' ? el : el.querySelector(type === 'code' ? 'code' : 'tbody')).children].filter(row => !row.matches('.rest'));
/**
 * 收起多出来的几项。边写边收：第 keep 项以后的直接算进总数，写完发现不够多再接在后面，看见过的不会消失。
 * 「查看全部」打开下方的清单窗口，对话不变长；代码没有分组和搜索可言，就在原处展开。
 */
function fold(el, block, ctx, live = false) {
  const { type } = block, [label, { from, keep }] = FOLDS[type], rows = rowsOf(el, type), n = rows.length;
  const long = n > keep && (live || n >= from) && (type !== 'list' || isData(block)), cut = long && !unfolded.has(el);
  rows.forEach((row, i) => { row.hidden = cut && i >= keep; });
  latest.set(el, block);
  const old = el.querySelector(':scope > .all, :scope > .rest > .all');
  if (!long) { (old?.closest('.rest') || old)?.remove(); return; }
  const openList = type !== 'code' && ctx.openList;
  const button = old || h('button.tx.all', { type: 'button', onclick: () => {
    if (openList) { openList(listSpec(el, latest.get(el), ctx), button); return; }
    if (unfolded.has(el)) unfolded.delete(el); else unfolded.add(el);
    fold(el, block, ctx, live);
    ctx.onGrow?.();
  } });
  // 边写边数时只改数字，不换节点。
  const words = cut ? t(label, { n }) : t('ai.prose.fewer');
  if (button.firstChild) button.firstChild.data = words; else button.append(words);
  if (openList) button.setAttribute('aria-haspopup', 'dialog'); else button.setAttribute('aria-expanded', String(!cut));
  if (!old) el.append(type === 'list' ? h('li.rest', null, button) : button);
}
const plainCell = cell => inlineParts(cell).map(part => part.text ?? part.parts?.map(inner => inner.text || '').join('') ?? '').join('');

/** 每行一个元素，换行符放在下一行的开头：写新的一行时，前面的行一个字符都不变。 */
const codeRow = (block, i) => h('span', null, i ? '\n' : '', codeLine(block.lines[i], block.lang));
const codeEl = block => h('div.code', null,
  h('pre', { tabindex: 0, 'aria-label': t('ai.prose.code', { lang: block.lang }).trim() }, h('code', null, block.lines.map((_, i) => codeRow(block, i)))),
  iconButton('copy', t('ai.prose.copyCode'), null, { class: 'cp' }));
/** 代码块右上角按钮要复制的全文。 */
export const codeOf = button => button.closest('.code').querySelector('code').textContent;

const HUSHED = '.dup'; // 只写着「结论」的标题：第一段已经用大字，不重复写
function blockEl(block, ctx) {
  switch (block.type) {
    case 'p': return h('p' + (block.hushed ? HUSHED : block.lead ? '.lead' : ''), null, paragraphNodes(block, ctx));
    case 'heading': return h((block.level < 3 ? 'h3' : 'h4') + (block.hushed ? HUSHED : ''), null, inline(block.text, speak(ctx)));
    case 'rule': return h('hr');
    case 'code': return codeEl(block);
    case 'table': return tableEl(block, ctx);
    case 'quote': return h('blockquote' + (block.warn ? '.warn' : ''), null, block.warn ? icon('warn') : null, block.blocks.map(inner => blockEl(inner, ctx)));
    default: return h(block.ordered ? 'ol' : 'ul', { start: block.ordered && block.start !== 1 ? block.start : null }, block.items.map(item => itemEl(item, ctx)));
  }
}
/** 正文最外层的一块：长的收起。live：还在往下写。 */
function topEl(block, ctx, live) {
  const el = blockEl(block, ctx);
  if (block.type === 'list' || block.type === 'code') fold(el, block, ctx, live);
  return el;
}

/* ---------- 只改变了的部分 ---------- */

/** 能点的东西按它指向哪里、写没写车型比较：短写法、是否标出、是否展开都不算不同。 */
const keyOf = node => (node.nodeType !== 1 ? null : node.matches('.all') ? 'all'
  : node.dataset.aiSym !== undefined ? node.dataset.aiSym + (node.querySelector('.tag') ? '\n' : '') : node.dataset.overlayKey ?? (node.matches('.src') ? [node.dataset.file ?? node.dataset.files, node.dataset.line, node.dataset.end].join('\n') : null));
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

/** 让 view 显示 block，返回该放在页面上的元素；能接着写的不换元素。live：这一块还在往下写。 */
function update(view, block, ctx, waiting, live) {
  if (waiting) return waitingTable(view, block);
  const old = view?.block, el = view?.el;
  if (!old || view.waiting || old.type !== block.type || block.type === 'table' || old.lang !== block.lang) return topEl(block, ctx, live);
  if (block.type === 'code' || block.type === 'list') {
    // 代码按行、列表按项比较，几百行里只有最后一行在变。
    const [a, b, build] = block.type === 'code' ? [old.lines, block.lines, i => codeRow(block, i)]
      : [old.items, block.items, i => itemEl(block.items[i], ctx)];
    if (old.ordered !== block.ordered || old.start !== block.start) return topEl(block, ctx, live);
    const parent = block.type === 'code' ? el.querySelector('code') : el, rows = rowsOf(el, block.type), rest = parent.querySelector(':scope > .rest');
    let i = 0;
    while (i < a.length && i < b.length && (a[i].raw ?? a[i]) === (b[i].raw ?? b[i]) && a[i].task === b[i].task) i++;
    for (const row of rows.slice(b.length)) row.remove();
    for (; i < b.length; i++) {
      const want = build(i);
      if (!rows[i]) parent.insertBefore(want, rest);
      else if (rows[i].className === want.className) morph(rows[i], want);
      else rows[i].replaceWith(want);
    }
    fold(el, block, ctx, live);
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
export function createProse(root, given) {
  const ctx = { ...given, home: '' }; // home：这一问在说哪一款车
  const subjects = (given.scope || []).map(readRef).filter(Boolean);
  let text = '', shown = '';
  let views = []; // 每块 { block, el, at, waiting, keys }，at 是它在全文里开始的位置
  let writing = false, live = false; // live：这段文字是看着写出来的，不能画了又变
  let timer = 0, generation = 0;
  let extra = []; // 宿主放在结论后面的几格
  root.replaceChildren();
  if (subjects.length) void ctx.book.want(subjects.flatMap(ref => ref.keys));

  /** 对象都属于同一款车时就是它。边写边显示时，写出第一个字以前定下来，之后不再变。 */
  function settleHome() {
    if (live && views.length) return false;
    const tags = new Set(subjects.map(ref => ctx.book.find(ref, ctx.scope)?.one?.tag).filter(Boolean)), old = ctx.home;
    ctx.home = tags.size === 1 ? [...tags][0] : '';
    return ctx.home !== old;
  }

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
    if (!views.length && subjects.some(ref => ctx.book.waiting(ref))) {
      clearTimeout(timer);
      timer = setTimeout(paint, 120);
      return '';
    }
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
    const out = text.slice(0, stop).trimEnd() + close;
    // 只写着「结论」的开头要等后面的字，才知道显不显示它。
    return !views.length && (writing || stop < text.trimEnd().length) && maybeTitle(out) ? '' : out;
  }

  /** 新块接在最后一块和它下面展开的源码之后；再往后可能有宿主加的提示。 */
  function append(el) {
    let after = views.length ? views.at(-1).el.nextSibling : root.firstChild;
    while (views.length && after && (extra.includes(after) || after.classList?.contains('ex'))) after = after.nextSibling;
    root.insertBefore(el, after);
  }
  /** 第一段是结论，extra 紧跟在它后面。正在写的时候和下一段一起出现，写好的文字不会被它推开。 */
  function placeExtra() {
    if (!extra.length) return;
    const first = views.findIndex(view => view.block.type !== 'heading' && !view.block.hushed);
    if (first < 0 || (writing && views.length < first + 2)) return;
    let at = views[first].el;
    while (at.nextSibling?.classList?.contains('ex')) at = at.nextSibling;
    if (extra.some((el, i) => (i ? extra[i - 1] : at).nextSibling !== el)) at.after(...extra);
  }

  function paint(budget = Infinity) {
    clearTimeout(timer);
    const next = visible();
    // 写完时文字可能没变，但占位的表格要换成真的。
    if (views.length && next === shown && (writing || !views.at(-1).open)) return;
    settleHome();
    const mine = ++generation;
    const same = views.length && next.startsWith(shown.slice(0, openAt()));
    const keep = same ? views.length - 1 : 0, from = same ? openAt() : 0;
    const kept = views.slice(0, keep), partial = writing || (live && next !== text.trimEnd());
    const blocks = markOpening(parseBlocks(next.slice(from)), next.slice(from), { atStart: !keep, undecided: kept.every(({ block }) => block.type === 'heading' || block.hushed), least: DEF.lead });
    for (const view of views.splice(keep + blocks.length)) view.el.remove();
    shown = next;
    let done = 0;
    const draw = (limit) => {
      for (let size = 0; done < blocks.length && size <= limit; done++) {
        const block = blocks[done], view = views[keep + done], open = partial && done === blocks.length - 1, hold = block.type === 'table' && open;
        size += (blocks[done + 1]?.at ?? next.length) - block.at;
        const el = update(view, block, ctx, hold, open);
        if (!view) append(el);
        else if (el !== view.el) view.el.replaceWith(el);
        views[keep + done] = { block, el, at: from + block.at, waiting: hold, open };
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
      const moved = settleHome();
      views.forEach((view, i) => {
        // 每块提到的名字只找一次；对话里回答很多时，多数块和这批名字无关。
        view.keys ??= new Set(keysIn(shown.slice(view.at, views[i + 1]?.at)));
        if (view.waiting || (!moved && view.keys.isDisjointFrom(keys))) return;
        ctx.book.want(view.keys); // 提前打听时没有定论的，现在要用了
        const next = topEl(view.block, ctx, view.open);
        if (next.tagName === view.el.tagName && next.className === view.el.className) morph(view.el, next);
        else { view.el.replaceWith(next); view.el = next; }
      });
      settleNames(root);
    },
    /** 紧跟在结论后面的几格，换掉原来的；为空的跳过。 */
    aside(...els) {
      for (const el of extra) el.remove();
      extra = els.filter(Boolean);
      placeExtra();
    },
    /** 不再更新：取消还没画完的部分和等待。 */
    stop() {
      clearTimeout(timer);
      generation++;
    },
  };
}
