/**
 * 助手回答用到的 Markdown：只做解析，不碰页面，浏览器和测试共用。
 *
 * 三件事：把全文分成块（parseBlocks），把一行分成片段（inlineParts），
 * 以及边接收边显示时，判断收到的文字里哪一段的样子已经定下来（stablePrefix）。
 * 行内标记都不跨行，所以没写完的只可能在最后一行；块级只有最后一块还会变。
 */

const FENCE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(\S.*)$/;
const RULE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,3}[.)])(\s+)(\S.*)$/;
/** 只有模型明确写了这三种标记的引用才画成提醒，其余引用就是引用。 */
const NOTICE = /^\[!(WARNING|CAUTION|IMPORTANT|NOTE|TIP)\]\s*/i;
/** 嵌套再深就按普通段落显示，层数由外来文字决定时也不会越陷越深。 */
const MAX_DEPTH = 6;

const closes = (line, mark) => {
  const text = line.trim();
  return text.length >= mark.length && text === mark[0].repeat(text.length);
};
const indentOf = line => /^\s*/.exec(line)[0].replace(/\t/g, '    ').length;
/** 去掉最多 n 列缩进，制表符按 4 列算。 */
function dedent(line, n) {
  let i = 0;
  for (let column = 0; i < line.length && column < n && /\s/.test(line[i]); i++) column += line[i] === '\t' ? 4 : 1;
  return line.slice(i);
}

/* ---------- 表格 ---------- */

/** byCode：反引号里的竖线不当成分隔。 */
function splitRow(line, byCode = false) {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells = [];
  let cell = '', inCode = false;
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '\\' && row[i + 1] === '|') { cell += '|'; i++; continue; }
    if (byCode && row[i] === '`') inCode = !inCode;
    if (row[i] === '|' && !inCode) { cells.push(cell.trim()); cell = ''; } else cell += row[i];
  }
  return [...cells, cell.trim()];
}
/** 模型常把 `a|b` 直接写进单元格：多出来的列如果是这样来的，就合回去。 */
function rowCells(line, columns) {
  const cells = splitRow(line);
  const joined = cells.length > columns ? splitRow(line, true) : cells;
  const row = joined.length <= columns ? joined : cells;
  return Array.from({ length: columns }, (_, i) => row[i] || '');
}
function alignments(line) {
  if (!line?.includes('|')) return null;
  const cells = splitRow(line);
  if (!cells.every(cell => /^:?-+:?$/.test(cell))) return null;
  return cells.map(cell => (cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : 'left'));
}
/** 表头下面必须紧跟分隔行；只有一列时表头要用竖线开头，否则和普通句子分不开。 */
function tableHead(line, next) {
  if (!line.includes('|')) return null;
  const align = alignments(next);
  if (!align) return null;
  const head = splitRow(line);
  return head.length > 1 || /^\s*\|/.test(line) ? { head, align } : null;
}

/* ---------- 分块 ---------- */

const isMarked = line => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line);
const opensBlock = (line, next) => isMarked(line) || Boolean(tableHead(line, next));
/** 表格到空行、没有竖线的行或另一种块的开头为止。 */
const isTableRow = line => /^\s*\|/.test(line) || (line.includes('|') && !isMarked(line));

const paragraph = lines => ({ type: 'p', lines: lines.map(line => line.trim()).filter(Boolean) });
const nested = (lines, depth) => (depth < MAX_DEPTH ? parseLines(lines, depth + 1) : [paragraph(lines)]);

function readList(lines, from, depth) {
  const first = ITEM.exec(lines[from]), indent = indentOf(first[1]), ordered = /\d/.test(first[2]);
  const list = { type: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items: [] };
  let i = from;
  while (i < lines.length) {
    const mark = ITEM.exec(lines[i]);
    if (!mark || RULE.test(lines[i]) || /\d/.test(mark[2]) !== ordered || Math.abs(indentOf(mark[1]) - indent) > 1) break;
    const offset = indent + mark[2].length + Math.min(mark[3].length, 4);
    const content = [mark[4]];
    let fence = FENCE.exec(mark[4])?.[2], blanks = 0;
    for (i++; i < lines.length; i++) {
      const line = lines[i];
      if (fence) { // 代码里的缩进和空行不表示列表结束
        if (closes(line, fence)) fence = null;
      } else if (!line.trim()) { blanks++; continue; } else {
        if (indentOf(line) < indent + 2) break;
        fence = FENCE.exec(line)?.[2];
      }
      for (; blanks; blanks--) content.push('');
      content.push(dedent(line, offset));
    }
    const task = /^\[([ xX])\]\s+(?=\S)/.exec(content[0]);
    if (task) content[0] = content[0].slice(task[0].length);
    list.items.push({ raw: content.join('\n'), task: task ? task[1] !== ' ' : null, blocks: nested(content, depth) });
  }
  return { block: list, next: i };
}

function readBlock(lines, i, depth) {
  const line = lines[i], fence = FENCE.exec(line);
  if (fence) {
    let end = i + 1;
    while (end < lines.length && !closes(lines[end], fence[2])) end++;
    const body = lines.slice(i + 1, end).map(text => dedent(text, fence[1].length));
    return { block: { type: 'code', lang: fence[3], lines: body, closed: end < lines.length }, next: end + 1 };
  }
  const heading = HEADING.exec(line);
  if (heading) return { block: { type: 'heading', level: heading[1].length, text: heading[2].replace(/\s+#+\s*$/, '') }, next: i + 1 };
  if (RULE.test(line)) return { block: { type: 'rule' }, next: i + 1 };
  if (QUOTE.test(line)) {
    let end = i;
    while (end < lines.length && QUOTE.test(lines[end])) end++;
    const inner = lines.slice(i, end).map(text => text.replace(QUOTE, '')), notice = NOTICE.exec(inner[0]);
    if (notice) inner[0] = inner[0].slice(notice[0].length);
    return { block: { type: 'quote', warn: /WARNING|CAUTION|IMPORTANT/i.test(notice?.[1]), blocks: nested(inner, depth) }, next: end };
  }
  if (ITEM.test(line)) return readList(lines, i, depth);
  const table = tableHead(line, lines[i + 1]);
  if (table) {
    const columns = Math.max(table.head.length, table.align.length);
    let end = i + 2;
    while (end < lines.length && isTableRow(lines[end])) end++;
    return { block: { type: 'table', head: rowCells(line, columns), align: Array.from({ length: columns }, (_, n) => table.align[n] || 'left'),
      rows: lines.slice(i + 2, end).map(row => rowCells(row, columns)) }, next: end };
  }
  let end = i + 1;
  while (end < lines.length && lines[end].trim() && !opensBlock(lines[end], lines[end + 1])) end++;
  return { block: paragraph(lines.slice(i, end)), next: end };
}

function parseLines(lines, depth) {
  const blocks = [];
  for (let i = 0; i < lines.length;) {
    if (!lines[i].trim()) { i++; continue; }
    const { block, next } = readBlock(lines, i, depth);
    block.line = i;
    blocks.push(block);
    i = next;
  }
  return blocks;
}

/** 全文分块。每块的 at 是它在 text 里开始的位置。 */
export function parseBlocks(text) {
  const lines = text.split('\n'), starts = [0];
  for (const line of lines) starts.push(starts.at(-1) + line.length + 1);
  const blocks = parseLines(lines, 0);
  for (const block of blocks) block.at = starts[block.line];
  return blocks;
}

/* ---------- 行内 ---------- */

const SCAN = /\\[`*[\]|~<>#_]|`+|\*+|~~|!?\[|<br\s*\/?>|https?:\/\/|[\w.][\w.+\-/:#~–]*(?:\(\))?/gi;
const LINK = /!?\[([^[\]]{1,300})\]\(\s*([^()\s]{1,500}(?:\([^()\s]{0,200}\)[^()\s]{0,200})?)(?:\s+"[^"]{0,200}")?\s*\)/y;
const URL_TEXT = /https?:\/\/[^\s<>"'`，。；：、（）！？【】「」『』《》|\\^{}]+/iy;
/** 正文里直接写出来的位置和名字。工程里没有的照原样显示，所以这里宁可多认。 */
const PATH = /^(?:[\w.+-]+\/)*[\w+-][\w.+-]*\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inc|s|asm)(?:(?:::~?\w+)+(?:\(\))?|:L?\d+(?:[-–]L?\d+)?|#L\d+(?:-L?\d+)?)?$/i;
const NAME = /^(?:[A-Za-z]\w*_\w*|_+[A-Za-z]\w*|[A-Za-z]\w*(?=\(\)))(?:\(\))?$/;
/** 超过这些长度就不再当成标记，边接收边显示时也只扣住这么多。 */
const MAX_CODE = 400, MAX_EM = 120, MAX_STRONG = 800, MAX_WORD = 240;

/**
 * 一行里可以当结尾的强调标记，跳过反引号里的内容。整行只扫一遍，满是星号的文字也不会越算越慢。
 * 返回 (开始位置, 标记) => 结尾位置，没有则为 -1。
 */
function closers(text) {
  const ends = { '*': [], '**': [], '~~': [] };
  for (const { 0: run, index } of text.matchAll(/`+[^`]*`+|\*+|~{2,}/g)) {
    if (run[0] === '`' || !/\S/.test(text[index - 1] || '')) continue;
    // *** 结尾时里层的单星号先闭合；斜体里可以有加粗，两个星号不是它的结尾。
    if (run[0] === '*' && run.length !== 2) ends['*'].push(index + run.length - 1);
    if (run.length > 1) ends[run[0].repeat(2)].push(index + run.length - 2);
  }
  return (from, mark) => {
    const list = ends[mark];
    let low = 0, high = list.length;
    while (low < high) { const mid = (low + high) >> 1; if (list[mid] > from) high = mid; else low = mid + 1; }
    return list[low] - from <= (mark === '*' ? MAX_EM : MAX_STRONG) ? list[low] : -1;
  };
}

/**
 * 一行文字的片段：{ type: text | code | strong | em | del | link | ref | br, … }，at 是片段在全文里的位置。
 * 反引号里的是 code；正文里直接写出的位置和名字是 ref，工程里没有时按 fallback 原样显示。
 * open 收集还没等到结尾的标记，只在边接收边显示时传入。
 */
export function inlineParts(text, at = 0, open = null, depth = 0) {
  const parts = [];
  let plain = 0; // text 里还没有归入片段的普通文字从这里开始
  let closing = null;
  const add = (from, to, part) => {
    if (from > plain) parts.push({ type: 'text', text: text.slice(plain, from) });
    if (part) parts.push({ ...part, at: at + from });
    plain = to;
  };
  const scan = new RegExp(SCAN);
  for (let hit; (hit = scan.exec(text));) {
    const i = hit.index, mark = hit[0], before = text[i - 1] || '', rest = text.length - i;
    const jump = (to) => { scan.lastIndex = to; };
    if (mark[0] === '\\') {
      add(i, i + 1);
    } else if (mark[0] === '`') {
      const end = text.indexOf(mark, i + mark.length);
      if (mark.length > 2 || end < 0 || end - i > MAX_CODE) {
        if (end < 0 && mark.length <= 2 && rest <= MAX_CODE) open?.push({ at: at + i });
        continue;
      }
      const code = text.slice(i + mark.length, end);
      add(i, end + mark.length, { type: 'code', text: mark.length > 1 ? code.trim() : code });
      jump(end + mark.length);
    } else if (mark[0] === '*' || mark === '~~') {
      const pair = mark === '~~' ? '~~' : mark.length > 1 ? '**' : '*', start = i + pair.length, after = text[start] || '';
      // a*b、2**3、char **argv 里的星号是运算符
      if (!/\S/.test(after) || (/\w/.test(before) && /\w/.test(after)) || depth > 3) continue;
      closing ??= closers(text);
      const end = closing(start, pair);
      if (pair === '*' && (end < 0 || /\w/.test(text[end + 1] || ''))) {
        if (end < 0 && rest <= MAX_EM) open?.push({ at: at + i });
        continue;
      }
      if (end < 0) {
        // char **argv 和英文加粗的开头一样，这时等结尾；中文加粗不等。
        if (rest <= MAX_STRONG) open?.push({ at: at + i, ...(/[A-Za-z_]/.test(after) ? {} : { mark: pair }) });
        jump(start);
        continue;
      }
      add(i, end + pair.length, { type: pair === '*' ? 'em' : pair === '**' ? 'strong' : 'del',
        parts: inlineParts(text.slice(start, end), at + start, null, depth + 1) });
      jump(end + pair.length);
    } else if (mark.endsWith('[')) {
      LINK.lastIndex = i;
      const link = LINK.exec(text);
      if (!link) {
        if (rest <= 800 && /^!?\[[^[\]]{0,300}(?:\](?:\([^)]*)?)?$/.test(text.slice(i))) open?.push({ at: at + i });
        continue;
      }
      const end = i + link[0].length, label = link[1].replace(/[`*]/g, ''), path = link[2].replace(/^(?:\.{0,2}\/)+/, '');
      if (/^https?:\/\//i.test(link[2])) add(i, end, { type: 'link', text: label, url: link[2] });
      else if (PATH.test(path)) add(i, end, { type: 'ref', text: path, fallback: label });
      else continue;
      jump(end);
    } else if (/^<br/i.test(mark)) {
      add(i, i + mark.length, { type: 'br' });
    } else if (/^https?:/i.test(mark) && (URL_TEXT.lastIndex = i, URL_TEXT.test(text))) {
      let url = text.slice(i, URL_TEXT.lastIndex).replace(/[.,;:!?*_~]+$/, '');
      if (url.endsWith(')') && !url.includes('(')) url = url.slice(0, -1);
      const angled = before === '<' && text[i + url.length] === '>';
      add(angled ? i - 1 : i, i + url.length + (angled ? 1 : 0), { type: 'link', text: url, url });
      jump(i + url.length + (angled ? 1 : 0));
    } else {
      const word = mark.replace(/[.:+\-/#~–]+$/, '');
      // 后面接着实参时这是一次调用的写法，不是在指某个函数。
      if (word.length > MAX_WORD || text[i + word.length] === '(' || !(PATH.test(word) || NAME.test(word))) continue;
      add(i, i + word.length, { type: 'ref', text: word, fallback: word });
    }
  }
  add(text.length, text.length);
  return parts;
}

/** 可能指向工程里某处的片段：反引号里的内容和正文里直接写出的位置、名字。 */
function collect(parts, out) {
  for (const part of parts) {
    if (part.parts) collect(part.parts, out);
    else if (part.type === 'code' || part.type === 'ref') out.push({ at: part.at, text: part.text });
  }
}

/** 行首的容器标记：引用、列表项。 */
const CONTAINERS = /^\s*(?:(?:>|[-*+]|\d{1,3}[.)])\s+)*/;
/** 读完一行后还在哪个代码块里；不在则为空。引用里的代码块到引用结束为止，记号前面带着 >。 */
function fenceAfter(line, fence) {
  const quoted = QUOTE.test(line);
  if (fence && (fence[0] !== '>' || quoted)) return closes(line.replace(/^(?:\s*>)+/, ''), fence.replace('>', '')) ? '' : fence;
  const mark = FENCE.exec(line.replace(CONTAINERS, ''))?.[2];
  return mark ? (quoted ? '>' : '') + mark : '';
}

/** text 里全部可能的指代，按出现顺序，跳过代码块。 */
export function refsIn(text) {
  const out = [];
  let at = 0, fence = '';
  for (const line of text.split('\n')) {
    const inside = fence;
    fence = fenceAfter(line, fence);
    if (!inside && !fence) collect(inlineParts(line, at), out);
    at += line.length + 1;
  }
  return out;
}

/* ---------- 边接收边显示 ---------- */

/** 行首只写了一半的标记：还不知道这一行是标题、列表、分隔线还是普通文字。 */
const HALF_MARK = /^(?:#{1,6}|>|[-*+]|\d{1,3}[.)]?|(?:[-*_]\s*){2,}|`{1,2}|(?:`{3,}|~{3,})[^`]*|~{1,2}|\[(?:[ xX]?\]?|!\w*\]?))\s*$/;
const WORD_CHAR = /[\w.+\-/:#~@%=&?–]/;
const AFTER_REF = /^(?:\s*|[，。；：、）】」』》！？,.;:)!?\]]+)$/;

/** 结尾没写完的一段从哪里开始：再来几个字符，它就可能变成别的词、路径或标记。 */
function unfinished(line, end) {
  let start = line[end - 1] === '(' && WORD_CHAR.test(line[end - 2] || '') ? end - 1 : end;
  while (start && end - start <= MAX_WORD && WORD_CHAR.test(line[start - 1])) start--;
  if (start < end) return end - start > MAX_WORD ? end : start;
  const tail = line.slice(Math.max(0, end - 8), end);
  const half = /[*~`]{1,7}$|(?<!\\)\\$|(?<!!)!$|<\/?[a-z]{0,2}\s?\/?$/i.exec(tail);
  return half ? end - half[0].length : end;
}

/** 最后一行里样子已经定下来的长度，以及现在就显示要补上的结尾标记。 */
function stableLine(line) {
  const prefix = CONTAINERS.exec(line)[0].length;
  let end = line.length, marks;
  // 去掉半个词后，它前面的标记可能又成了没写完的，所以再看一遍；看几遍就够。
  for (let last = -1, turn = 0; last !== end && turn < 6; turn++) {
    const open = [];
    last = end;
    inlineParts(line.slice(prefix, end), prefix, open);
    end = unfinished(line, open.find(item => !item.mark)?.at ?? end);
    marks = open.filter(item => item.at < end);
  }
  const fill = () => {
    // 只写了开头的加粗还没有内容，先不算
    while (marks.length && !line.slice(marks.at(-1).at + marks.at(-1).mark.length, end).trim()) end = marks.pop().at;
    return marks.map(item => item.mark).reverse().join('');
  };
  // 指代后面跟的是标点还是箭头决定它在哪里断行，看清了再显示。
  let parts = inlineParts(line.slice(prefix, end).trimEnd() + fill(), prefix);
  while (marks.length && parts.at(-1)?.parts) parts = parts.at(-1).parts;
  const last = parts.at(-1), ref = last?.type === 'text' ? parts.at(-2) : last;
  if (['code', 'ref'].includes(ref?.type) && (last === ref || AFTER_REF.test(last.text))) end = ref.at;
  const close = fill();
  return line.slice(prefix, end).trim() ? { end, close } : { end: 0, close: '' };
}

/** 这一行去掉引用、列表标记后是不是竖线开头。 */
const isRow = line => /^\|/.test(line.replace(CONTAINERS, ''));
/** 最后几行是不是一张还能往下写的表格：往上连续有竖线，直到分隔行。 */
function inTable(lines) {
  for (let i = lines.length - 1; i > 0 && lines[i].includes('|'); i--) if (alignments(lines[i].replace(CONTAINERS, ''))) return lines[i - 1].includes('|');
  return false;
}

/**
 * 边接收边显示时，text 里可以放心显示的长度 end 和要补上的结尾标记 close。
 * 显示过的文字以后不会换样子：半个反引号、半个路径、没写完的词、还不知道是不是表头的一行都先扣住。
 * 加粗不等结尾，先按加粗显示，否则一整句话要写完才出现。
 */
export function stablePrefix(text) {
  const at = text.lastIndexOf('\n') + 1, line = text.slice(at);
  const above = at ? text.slice(0, at - 1).split('\n') : [];
  let fence = '';
  for (const earlier of above) fence = fenceAfter(earlier, fence);
  if (fence) return { end: /^[\s>]*[`~]*\s*$/.test(line) ? at : text.length, close: '' };
  const rest = line.replace(CONTAINERS, '');
  if (!rest || rest[0] === '|') {
    // 单独一行竖线要等下一行收完，才知道它是不是表头。
    const head = above.at(-1) ?? '';
    return { end: isRow(head) && !isRow(above.at(-2) ?? '') ? at - 1 - head.length : at, close: '' };
  }
  // 紧接在表格下面的一行，写完才知道是不是又一行表格。
  if (HALF_MARK.test(rest) || inTable(above)) return { end: at, close: '' };
  const { end, close } = stableLine(line);
  return { end: at + end, close };
}

/* ---------- 开头：结论 ---------- */

const TITLES = ['先说结论', '结论', '結論', '要点', '回答', '答案', 'conclusion', 'summary', 'answer', 'result'];
const bareLine = line => line.replace(/^[#\s]+|[*_\s]+/g, '').replace(/[:：]$/, '').toLowerCase();
const isTitle = line => TITLES.includes(bareLine(line));
/** 只写着「结论」的开头正在写：还看不出是不是，先不显示。 */
export const maybeTitle = text => !text.trim().includes('\n') && TITLES.some(title => title.startsWith(bareLine(text)));

/** 一句话在这里结束：句号等后面还可能跟着引号、括号；英文句点后面要有空白；换行也算。 */
const SENTENCE_END = /[。！？]|[.!?](?=[\s"'”’)\]])|\n/g;
const CLOSERS = /^(?:[」』”’）)\]】"']|\*\*|\*$)+/;
/** 读者看到的长度：目录和标记不算。 */
const seenLength = text => text.replace(/(?:[^\s/`:*?"<>|]+\/)+(?=[^\s/`:])/g, '').replace(/[`*]/g, '').length;
const odd = (text, mark) => (text.split(mark).length - 1) % 2 === 1;

/** 结论写满 least 个字以后，从哪里开始是普通正文；没有写满或后面还没有字时返回 -1。只看已经写出的部分，往后再写也不会变。 */
function leadEnd(raw, least) {
  for (const match of raw.matchAll(SENTENCE_END)) {
    let end = match.index + match[0].length;
    if (match[0] !== '\n') end += CLOSERS.exec(raw.slice(end))?.[0].length || 0;
    const said = raw.slice(0, end), rest = raw.slice(end), next = rest.trimStart();
    if (!next || seenLength(said) < least) continue;
    // 剩下的部分以后要单独解析：不能从标记的中间断开，也不能让它变成列表、引用。
    if (odd(said, '`') || odd(said, '**') || /\[[^\]]*$|\]\([^)]*$/.test(said) || /^[-*+>#|`~\d_\\=]/.test(next)) continue;
    return end + rest.length - next.length;
  }
  return -1;
}

/**
 * 标出开头：只写着「结论」的标题不再显示（hushed），第一段是结论（lead），写满 least 个字后从句子边界分开。
 * blocks 从全文的 text 里来；atStart：第一块就是全文的开头；undecided：前面还没有出现过正文。
 */
export function markOpening(blocks, text, { atStart = true, undecided = true, least }) {
  if (!undecided || !blocks.length) return blocks;
  const out = [...blocks];
  let i = 0, skip = 0;
  if (atStart) {
    const [first] = out;
    if (first.type === 'p' && first.lines.length > 1 && isTitle(first.lines[0])) skip = text.indexOf('\n', first.at) + 1;
    else if (out.length > 1 && (first.type === 'heading' ? isTitle(first.text) : first.type === 'p' && isTitle(first.lines[0]))) {
      out[0] = { ...first, hushed: true };
      i = 1;
    }
  }
  while (out[i]?.type === 'heading') i++;
  const block = out[i];
  if (block?.type !== 'p') return out;
  const from = skip || block.at, raw = text.slice(from, out[i + 1]?.at).trimEnd(), end = leadEnd(raw, least);
  const lines = part => part.split('\n').map(line => line.trim()).filter(Boolean);
  if (end < 0) out[i] = { ...block, lead: true, lines: skip ? lines(raw) : block.lines };
  else out.splice(i, 1, { ...block, lead: true, lines: lines(raw.slice(0, end)) }, { type: 'p', at: from + end, lines: lines(raw.slice(end)) });
  return out;
}
