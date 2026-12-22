/**
 * 助手回复的 Markdown 渲染，支持边接收边显示。
 *
 * 文本被切成按顺序排列的小段（一个列表项、一行代码、一行表格……）。新增内容只可能影响最后两行：
 * 末行还没写完，倒数第二行可能随下一行变成表头。所以每次只重新解析最后两行，
 * 其余 DOM 原样保留，长回答的开销与新增长度成正比，已选中的文字也不会丢失。
 */
const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function splitTableCells(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (s[i] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignRow(line) {
  if (!line || !line.includes('|')) return null;
  const cells = splitTableCells(line);
  if (cells.length < 2) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{2,}:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) aligns.push('center');
    else if (cell.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

const SHELLS = {
  p: ['<p>', '</p>'], ul: ['<ul>', '</ul>'], ol: ['<ol>', '</ol>'],
  code: ['<pre class="ai-md-pre"><code>', '</code></pre>'],
  quote: ['<blockquote class="ai-md-quote">', '</blockquote>'],
  heading: ['<h4 class="ai-md-h">', '</h4>'],
  table: ['<div class="ai-table-wrap"><table class="ai-md-table">', '</tbody></table></div>'],
};

function tableRow(cells, { aligns, columns }, tag, inline) {
  let html = '<tr>';
  for (let c = 0; c < columns; c++) {
    const align = aligns[c] && aligns[c] !== 'left' ? ` style="text-align:${aligns[c]}"` : '';
    html += `<${tag}${align}>${inline(cells[c] || '')}</${tag}>`;
  }
  return html + '</tr>';
}

/**
 * 从 open（前一段留下的未结束块）开始解析 lines。每段记录：
 * type 所属块、opens 是否为块的第一段、body 本段内容、next 之后仍可延续的块、lines 占用的行数。
 */
function parseLines(lines, open, inline) {
  const parts = [];
  const push = (type, opens, body, next, count = 1) => parts.push({ type, opens, body, next, lines: count });
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (open?.type === 'code') {
      if (/^\s*```/.test(line)) { push('code', false, null, null); open = null; } else push('code', false, line, open);
      i++;
      continue;
    }
    if (/^\s*```/.test(line)) {
      open = { type: 'code' };
      push('code', true, null, open);
      i++;
      continue;
    }
    if (open?.type === 'table') {
      if (line.trim() && line.includes('|')) {
        push('table', false, tableRow(splitTableCells(line), open, 'td', inline), open);
        i++;
        continue;
      }
      open = null;
    }
    const aligns = line.includes('|') && i + 1 < lines.length ? parseTableAlignRow(lines[i + 1]) : null;
    const headers = aligns ? splitTableCells(line) : [];
    if (headers.length >= 2) {
      open = { type: 'table', aligns, columns: Math.max(headers.length, aligns.length) };
      push('table', true, `<thead>${tableRow(headers, open, 'th', inline)}</thead><tbody>`, open, 2);
      i += 2;
      continue;
    }
    const heading = /^\s*#{1,4}\s+(\S.*)$/.exec(line);
    if (heading) {
      push('heading', true, inline(heading[1]), null);
      open = null;
      i++;
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    const item = quote ? null : /^\s*([-*+]|\d+\.)\s+(\S.*)$/.exec(line);
    const type = quote ? 'quote' : item ? (/^\d/.test(item[1]) ? 'ol' : 'ul') : line.trim() ? 'p' : '';
    if (!type) {
      push('', false, null, null);
      open = null;
    } else {
      const opens = open?.type !== type;
      if (opens) open = { type };
      push(type, opens, quote ? inline(quote[1]) : inline(item ? item[2] : line), open);
    }
    i++;
  }
  return parts;
}

/** 列表的每段是一项；段落和引用的各行以 <br> 相连。 */
const joined = part => (part.type === 'ul' || part.type === 'ol' ? `<li>${part.body}</li>`
  : (!part.opens && (part.type === 'p' || part.type === 'quote') ? '<br>' : '') + part.body);

function toHtml(parts) {
  let html = '', type = '', codeLines = null;
  const close = () => {
    if (codeLines) html += escapeHtml(codeLines.join('\n'));
    if (type) html += SHELLS[type][1];
    type = '';
    codeLines = null;
  };
  for (const part of parts) {
    if (!part.type) continue;
    if (part.opens) {
      close();
      type = part.type;
      html += SHELLS[type][0];
      if (type === 'code') codeLines = [];
    }
    if (part.body === null) continue;
    if (codeLines) codeLines.push(part.body);
    else html += joined(part);
  }
  close();
  return html;
}

const normalize = text => String(text ?? '').replace(/\r\n?/g, '\n');
/** 开头和结尾的空行不渲染；末尾的空行等到后面有内容时再算。 */
function visibleRange(text) {
  let start = 0;
  for (let end; (end = text.indexOf('\n', start)) >= 0 && !text.slice(start, end).trim();) start = end + 1;
  const last = text.trimEnd().length;
  const lineEnd = text.indexOf('\n', last);
  return [start, last <= start ? start : lineEnd < 0 ? text.length : lineEnd];
}

export function renderMarkdown(text, inline = escapeHtml) {
  const value = normalize(text);
  const [start, end] = visibleRange(value);
  return end > start ? toHtml(parseLines(value.slice(start, end).split('\n'), null, inline)) : '';
}

/** 只在尾部生长的解析器。update 返回保留的段数和随后的新段，供 DOM 按段更新。 */
export function createMarkdownParser(inline = escapeHtml) {
  let text = '', carry = '', parts = [];
  return {
    get html() { return toHtml(parts); },
    get text() { return text + carry; },
    append(delta) {
      const previous = text;
      let next = carry + String(delta ?? '');
      carry = '';
      // 行尾的 \r 可能属于尚未到达的 \r\n。
      if (next.endsWith('\r')) { carry = '\r'; next = next.slice(0, -1); }
      text += normalize(next);
      const lastLine = previous.lastIndexOf('\n') + 1;
      const stable = lastLine ? previous.lastIndexOf('\n', lastLine - 2) + 1 : 0;
      let keep = parts.length;
      while (keep && parts[keep - 1].start >= stable) keep--;
      const [first, end] = visibleRange(text);
      const from = keep ? parts[keep - 1].end : first;
      const added = end > from ? parseLines(text.slice(from, end).split('\n'), keep ? parts[keep - 1].next : null, inline) : [];
      let at = from;
      for (const part of added) {
        part.start = at;
        for (let n = 0; n < part.lines; n++) {
          const lineEnd = text.indexOf('\n', at);
          at = lineEnd < 0 ? text.length : lineEnd + 1;
        }
        part.end = at;
      }
      const removed = parts.splice(keep);
      parts.push(...added);
      return { keep, removed, added };
    },
  };
}

/** 把解析结果逐段写进 root。同一段内容没有变化时不碰它的节点。 */
export function createMarkdownView(root, inline) {
  const parser = createMarkdownParser(inline);
  const doc = root.ownerDocument;
  let views = [];
  root.replaceChildren();

  const build = (html) => {
    const template = doc.createElement('template');
    template.innerHTML = html;
    return template.content;
  };
  const openBlock = (part) => {
    const el = build(SHELLS[part.type].join(part.type === 'table' ? part.body : '')).firstElementChild;
    root.append(el);
    const body = part.type === 'code' ? el.firstElementChild.appendChild(doc.createTextNode(''))
      : part.type === 'table' ? el.querySelector('tbody') : el;
    return { el, body, codeLines: 0 };
  };
  const create = (part, block) => {
    if (!part.type) return { part, block: null, nodes: [] };
    if (part.opens) block = openBlock(part);
    const view = { part, block, nodes: [], length: 0 };
    if (part.type === 'code') {
      if (part.body !== null) {
        const text = (block.codeLines++ ? '\n' : '') + part.body;
        view.length = text.length;
        block.body.appendData(text);
      }
    } else if (!(part.type === 'table' && part.opens)) {
      const content = build(joined(part));
      view.nodes = [...content.childNodes];
      block.body.append(content);
    }
    return view;
  };
  const drop = (view) => {
    const { part, block } = view;
    if (!part.type) return;
    if (part.opens) { block.el.remove(); return; }
    for (const node of view.nodes) node.remove();
    if (part.type === 'code' && part.body !== null) {
      block.codeLines--;
      block.body.deleteData(block.body.length - view.length, view.length);
    }
  };
  /** 正在书写的一行只是变长时接着写，不重建节点。 */
  const extend = (view, part) => {
    const old = view.part;
    if (old.type !== part.type || old.opens !== part.opens || old.body === null || part.body === null) return false;
    if (old.body === part.body) { view.part = part; return true; }
    if (part.type === 'table' && part.opens) return false;
    if (!part.body.startsWith(old.body)) return false;
    const rest = part.body.slice(old.body.length);
    if (part.type === 'code') {
      view.block.body.appendData(rest);
      view.length += rest.length;
    } else {
      const tail = view.nodes.at(-1);
      const last = part.type === 'ul' || part.type === 'ol' ? tail.lastChild : tail;
      if (last?.nodeType !== 3 || /[<&]/.test(rest)) return false;
      last.appendData(rest);
    }
    view.part = part;
    return true;
  };

  return {
    get text() { return parser.text; },
    get html() { return parser.html; },
    append(delta) {
      const { keep, removed, added } = parser.append(delta);
      let same = 0;
      while (same < removed.length && same < added.length) {
        const view = views[keep + same];
        const unchanged = removed[same].type === added[same].type && removed[same].opens === added[same].opens && removed[same].body === added[same].body;
        // 只有旧内容的最后一段可以接着写，否则会插到后面的内容之后。
        if (unchanged) view.part = added[same];
        else if (same !== removed.length - 1 || !extend(view, added[same])) break;
        same++;
      }
      for (let i = views.length - 1; i >= keep + same; i--) drop(views[i]);
      views.length = keep + same;
      for (const part of added.slice(same)) views.push(create(part, views.at(-1)?.block));
    },
  };
}
