/**
 * 点回答里的源码位置，就在那句话下面展开源码：读到哪里不变，Esc 收起后焦点和滚动位置都回到原处。
 * 可以同时展开几处，每次只收最后一处。同名的文件和函数在同一个框里先选是哪一个，不替读者猜。
 */
import { t } from '../i18n.js';
import { h, iconButton, put } from './ai-dom.js';
import { settleNames } from './ai-names.js';
import { codeLine } from './ai-prose.js';
import { onCanvas, symbolEl } from './ai-refs.js';

const AROUND = 4, STEP = 10;
const baseOf = path => path.split('/').pop();

/** 一行源码：行号跟着横向滚动停在左边。kind：on 引用的那一行，r 引用的范围，del / ins 未提交的旧行和新行。 */
export const codeRow = (number, text, kind = '') =>
  h('div.cl', { class: kind || null }, h('i', null, number ?? ''), h('span', null, codeLine(text)));

/** 要显示的各行。changes 是还没提交的改动：从 line 起的 count 行是新的，old 是它们换掉的旧行。 */
export function codeRows({ from, lines, changes = [] }, line = 0, end = 0) {
  const before = new Map(), added = new Set();
  for (const change of changes) {
    before.set(Math.max(change.line, from), change.old.map((text, i) => codeRow(change.oldLine + i, text, 'del')));
    for (let i = 0; i < change.count; i++) added.add(change.line + i);
  }
  const rows = lines.flatMap((text, i) => {
    const number = from + i, cited = end ? number >= line && number <= end && 'r' : number === line && 'on';
    return [...before.get(number) || [], codeRow(number, text, [added.has(number) && 'ins', cited].filter(Boolean).join(' '))];
  });
  return [...rows, ...before.get(from + lines.length) || []];
}

/**
 * thread：滚动的容器。
 * read({ file, from, to }) 取源码，返回 { ok, from, lines, total, changes, enclosing, excerpt, error }。
 * wasRead(button, line)：回答时读过这一行没有，说不准时返回 null。
 * openSymbol(id, 点的位置)：选定了是哪一个函数。openWindow：另有大窗口时给出按钮。
 * onResize()：展开、收起或读到源码后内容高度变了。
 */
export function createSourcePeek({ thread, read, wasRead = () => null, openSymbol, openWindow, onResize = () => {} }) {
  let open = []; // { at 被点的位置, box 展开的框, el 插进正文的元素, before / after 展开前后的滚动位置 }

  /** 展开在这句话所在的块后面；列表项里排在文字之后、下一级列表之前。 */
  function insert(at, box) {
    const host = at.closest('li, tr, p, blockquote, h3, h4, .kr, .lk, .fr') || at.parentElement;
    if (host.matches('tr')) {
      const row = h('tr.exr', null, h('td', { colspan: host.children.length }, box));
      host.after(row);
      return row;
    }
    if (host.matches('li')) {
      let child = [...host.childNodes].find(node => node.contains(at));
      while (child.nextSibling && !child.nextSibling.matches?.('ul, ol, p, blockquote, .code, .ai-table-wrap')) child = child.nextSibling;
      child.after(box);
    } else host.after(box);
    return box;
  }

  /** 表格可能比页面宽，里面展开的框只占看得见的宽度。 */
  function fit() {
    for (const { el, box } of open) if (el.matches('.exr')) box.style.width = el.closest('.ai-table-wrap')?.clientWidth + 'px';
  }

  /** 展开的内容在视野下方时才滚，而且被点的那一行始终看得见。 */
  function show(item) {
    const view = thread.getBoundingClientRect(), below = item.el.getBoundingClientRect().bottom - view.bottom;
    if (below > 0) thread.scrollTop += Math.min(below + 8, item.at.getBoundingClientRect().top - view.top - 40);
    item.after = thread.scrollTop;
  }

  function close(item = open.at(-1), focus = true) {
    if (!item) return false;
    open = open.filter(other => other !== item);
    item.el.remove();
    item.at.classList.remove('open');
    item.at.removeAttribute('aria-expanded');
    if (focus && item.at.isConnected) {
      item.at.focus({ preventScroll: true });
      // 展开时替读者滚过，收起就滚回去；读者自己又滚了就不动。内容变短时浏览器会先压到底，不算读者滚的。
      if (Math.abs(thread.scrollTop - Math.min(item.after, thread.scrollHeight - thread.clientHeight)) < 2) thread.scrollTop = item.before;
    }
    onResize();
    return true;
  }

  function showSource(item, { file, tag, line, end }) {
    let from = Math.max(1, line - AROUND), to = (end || line) + AROUND, seq = 0;
    const body = h('div.exc', { tabindex: 0, role: 'region', 'aria-label': t('ai.ref.source', { file, line: line || 1 }) }, h('p', null, t('ai.source.loading')));
    const range = h('span.mut.num'), foot = h('div.exf', { hidden: true });
    const wider = (up, down) => { from = Math.max(1, from - up); to += down; void load(up ? 'top' : 'end'); };
    const less = iconButton('up', t('ai.source.up', { n: STEP }), () => wider(STEP, 0));
    const more = iconButton('chevron', t('ai.source.down', { n: STEP }), () => wider(0, STEP));
    put(item.box, h('div.exh', null, tag ? h('span.tag', null, tag) : null,
      h('span.el', { title: file }, baseOf(file)), range, h('span.grow'), less, more,
      openWindow ? iconButton('large', t('ai.source.large'), () => { close(item); openWindow(file, line, end, item.at); }) : null,
      iconButton('remove', t('ai.source.close'), () => close(item))), body, foot);

    async function load(edge) {
      const mine = ++seq, got = await read({ file, from, to, line, at: item.at }).catch(error => ({ ok: false, error: error.message }));
      if (mine !== seq || !open.includes(item)) return;
      if (!got?.ok) { put(body, h('p', null, t('ai.source.failed', { error: got?.error || '' }))); return; }
      const height = body.scrollHeight, top = body.scrollTop, last = got.from + got.lines.length - 1;
      put(body, codeRows(got, line, end));
      // 往上加行时眼前的行不动。
      if (edge === 'top') body.scrollTop = top + body.scrollHeight - height;
      from = got.from;
      to = Math.max(last, from);
      range.textContent = `${got.from}–${last}`;
      less.disabled = got.excerpt || got.from <= 1;
      more.disabled = got.excerpt || last >= got.total;
      const fn = got.enclosing && { kind: 'fn', file, tag, ...got.enclosing };
      const note = got.excerpt ? t('ai.source.excerpt') : wasRead(item.at, file, line) === false ? t('ai.source.unread') : '';
      put(foot, fn ? symbolEl({ one: fn, list: [fn], count: 1 }, { plain: true }) : null, note ? h('span.mut', null, note) : null);
      foot.hidden = !foot.childElementCount;
      settleNames(foot);
      if (!edge) show(item);
      onResize();
    }
    void load();
  }

  function choose(item, { list, count }, pick) {
    const rows = list.map(entry => h('button.pick', { type: 'button', onclick: () => pick(entry) },
      entry.tag ? h('span.tag', null, entry.tag) : null, h('span.el', { title: entry.id }, entry.file + (entry.line ? `:${entry.line}` : '')),
      entry.kind === 'file' ? null : h('span.mut', null, t(onCanvas(entry.id) ? 'ai.ref.onCanvas' : 'ai.ref.offCanvas'))));
    put(item.box, h('div.exh', null, h('span', null, t('ai.source.choose', { n: count })), h('span.grow'),
      iconButton('remove', t('ai.source.close'), () => close(item))),
    h('div.exc', { role: 'group' }, rows, count > list.length ? h('p', null, t('ai.source.moreNames', { n: count - list.length })) : null));
    rows[0]?.focus({ preventScroll: true });
    show(item);
    onResize();
  }

  return {
    /** 点同一处第二次就是收起。 */
    toggle(at) {
      const item = open.find(other => other.at === at);
      if (item) { close(item); return; }
      const box = h('div.ex', { role: 'group', 'aria-label': at.title }), fresh = { at, box, before: thread.scrollTop, after: thread.scrollTop };
      fresh.el = insert(at, box);
      open.push(fresh);
      fit();
      at.classList.add('open');
      at.setAttribute('aria-expanded', 'true');
      const place = { file: at.dataset.file, tag: at.dataset.tag, line: Number(at.dataset.line) || 0, end: Number(at.dataset.end) || 0 };
      if (place.file) { showSource(fresh, place); return; }
      choose(fresh, at.ref, (entry) => {
        if (at.dataset.aiSym) { close(fresh); openSymbol(entry.id, at); return; }
        showSource(fresh, { ...place, file: entry.file, tag: entry.tag });
        box.querySelector('.exc').focus({ preventScroll: true }); // 刚才的按钮没了，焦点留在框里，Esc 才收得起来
      });
    },
    /** 收起最后展开的一处；没有时返回 false，Esc 留给别的层。 */
    close: () => {
      open = open.filter(item => item.el.isConnected);
      return close();
    },
    fit,
    /** 换了对话：框随消息一起没了，只清记录。 */
    reset() { open = []; },
  };
}
