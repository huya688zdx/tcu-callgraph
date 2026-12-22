/**
 * 下方窗口里的源码：一个文件从头到尾都能看，先取要看的那一段，往两头滚时接着取。
 * 可以跳到回答引用过的别的行、换成同名函数的另一款车、看改动前后；两款车逐行对照也在这里。都不经过模型。
 */
import { t } from '../i18n.js';
import { h, iconButton } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { shortName } from './ai-names.js';
import { menuItem } from './ai-popover.js';
import { codeLine } from './ai-prose.js';
import { codeRows } from './ai-source.js';

/** 一次取多少行；离两头这么近（像素）就接着取。 */
const PART = 300, NEAR = 500;
/** 相同的行连着这么多就收起来，两头各留几行。 */
const SAME = 8, EDGE = 3;
/** 两款车并排要这么宽。 */
const WIDE = 560;
const baseOf = path => path.split('/').pop();
const segment = (label, list, current, pick) => h('span.seg', { role: 'group', 'aria-label': label }, list.map(([key, text, hint]) => h('button', { type: 'button', 'aria-pressed': String(key === current), title: hint, 'data-seg': key, onclick: () => pick(key) }, text)));
const note = (kind, ic, ...content) => h('p.swn' + (kind && '.' + kind), { role: 'note' }, ic ? icon(ic, true) : null, h('span', null, content));

/** 逐行比较两小段文字，返回新的一段里和旧的不同的行号（从 0 数）。行数都不多，用最长公共子序列。 */
export function changedLines(before, after) {
  const n = before.length, m = after.length, len = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) len[i][j] = before[i] === after[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
  const out = [];
  for (let i = 0, j = 0; i < n || j < m;) {
    if (i < n && j < m && before[i] === after[j]) { i++; j++; } else if (i < n && (j >= m || len[i + 1][j] >= len[i][j + 1])) { i++; out.push(Math.min(j, m - 1)); } else out.push(j++);
  }
  return [...new Set(out)].filter(line => line >= 0);
}

/**
 * win：窗口。read(body)：取源码，见 api.aiSource。
 * twins(name)：工程里同名的函数。tagOf(文件)：车型标记，要问过才知道。excerpts(元素)：那条回答读过的源码；cited(元素, 文件)：那条回答引用的行号；wasRead(文件, 行)：这个对话读过没有，说不准时 null。
 * copy(文字)、popovers。
 */
export function createSourceViews({ win, read, twins, tagOf, excerpts, cited, wasRead, copy, popovers }) {
  /* ---------- 一个文件 ---------- */

  function fileView({ file, tag = '', line = 0, end = 0, from = null }) {
    const view = { id: 'aiSourceWin', label: () => t('ai.ref.source', { file, line: line || 1 }) };
    const lines = cited(from, file), parts = (excerpts(from) || []).filter(part => part.file === file);
    /** 取到的那一段：现在的，和改动前的。 */
    let texts = {}, got = null, failed = '', mode = 'diff', seq = 0, top = null, body = null, busy = false, outdated = null;
    const keep = (next) => { got = texts[mode === 'was' ? 'was' : 'now'] = next; };

    /** 第一次取要看的行周围的一段。 */
    async function load() {
      const mine = ++seq, old = mode === 'was', middle = Math.max(1, (line || 1) - Math.floor(PART / 3));
      const [answer, vehicle] = await Promise.all([read({ file, from: middle, to: Math.max(end, middle) + PART, line: line || 1, ...(old && { old: true }) }).catch(error => ({ ok: false, error: error.message })), tag || tagOf(file)]);
      if (mine !== seq) return;
      tag = vehicle;
      failed = answer?.ok ? '' : answer?.error || ' ';
      if (answer?.ok) { keep(answer); if (!old) check(); }
      top = null;
      win.redraw();
    }
    /** 回答读过的那几段和现在一样不一样。只比有现在内容的部分。 */
    function check() {
      outdated = null;
      const part = parts.find(item => item.startLine <= (line || 1) && item.endLine >= (line || 1)) || parts[0];
      if (!part || part.startLine < got.from || part.endLine > got.to) return;
      const then = part.source.replace(/\n$/, '').split('\n'), now = got.lines.slice(part.startLine - got.from, part.endLine - got.from + 1), moved = changedLines(then, now);
      if (moved.length) outdated = { part, then, at: moved.map(i => part.startLine + i) };
    }
    const rowsOf = piece => (mode === 'diff' ? codeRows({ ...piece, changes: (piece.changes || []).map(change => (change.line < piece.from ? { ...change, old: [] } : change)) }, line, end) : codeRows({ from: piece.from, lines: piece.lines }, line, end));
    /** 往两头滚时接着取，眼前的行不动。 */
    async function more() {
      if (busy || !got || mode === 'then') return;
      const up = body.scrollTop < NEAR && got.from > 1, down = !up && body.scrollHeight - body.scrollTop - body.clientHeight < NEAR && got.to < got.total;
      if (!up && !down) return;
      busy = true;
      const mine = seq, was = body, want = up ? { from: Math.max(1, got.from - PART), to: got.from - 1 } : { from: got.to + 1, to: got.to + PART };
      const piece = await read({ file, ...want, ...(mode === 'was' && { old: true }) }).catch(() => null);
      busy = false;
      if (mine !== seq || was !== body || !piece?.ok || !piece.lines.length) return;
      const rows = rowsOf(piece), height = body.scrollHeight, y = body.scrollTop;
      if (up) { body.prepend(...rows); body.scrollTop = y + body.scrollHeight - height; } else body.append(...rows);
      keep({ ...got, from: Math.min(got.from, piece.from), to: Math.max(got.to, piece.to), lines: up ? [...piece.lines, ...got.lines] : [...got.lines, ...piece.lines],
        changes: [...got.changes || [], ...(piece.changes || []).filter(change => !(got.changes || []).some(other => other.line === change.line))], functions: [...got.functions, ...piece.functions.filter(fn => !got.functions.some(other => other.id === fn.id))] });
    }
    function go(next) {
      line = next;
      end = 0;
      top = null;
      if (mode === 'then') { mode = 'diff'; got = texts.now; }
      if (got && next >= got.from && next <= got.to) win.redraw(); else { texts = {}; void load(); }
    }
    function setMode(next) {
      // 「现在」和「差异」行数差不多，留在原处；换到别的内容时回到要看的那一行。
      top = ['now', 'diff'].includes(mode) && ['now', 'diff'].includes(next) ? body?.scrollTop ?? null : null;
      mode = next;
      if (next === 'then' || (got = texts[next === 'was' ? 'was' : 'now'])) win.redraw(); else void load();
    }

    Object.assign(view, {
      draw() {
        const head = h('span.p', { title: file + (line ? `:${line}` : '') }, tag ? h('span.tag', null, tag) : null, h('b.el', null, baseOf(file)), line ? h('span.mut', null, `:${line}${end ? '–' + end : ''}`) : null);
        const { changeTotal } = texts.now || {}, fn = got?.functions.find(item => item.line <= line && item.end >= line), kin = fn ? twins(fn.name) : [];
        const versions = [outdated && ['then', t('ai.win.then'), t('ai.win.thenHint')], changeTotal && ['was', t('ai.win.before'), t('ai.win.beforeHint')], (outdated || changeTotal) && ['now', t('ai.win.now'), t('ai.win.nowHint')], changeTotal && ['diff', t('ai.win.diff'), t('ai.win.diffHint')]].filter(Boolean);
        const current = mode === 'diff' && !changeTotal ? 'now' : mode;
        const tools = [lines.length > 1 ? segment(t('ai.win.cited'), lines.map(n => [n, String(n)]), line, n => go(Number(n))) : null,
          kin.length > 1 ? h('button.b.sml', { type: 'button', 'aria-haspopup': 'menu', onclick: event => kinMenu(event.currentTarget, fn, kin, from) }, icon('diff', true), t('ai.win.vehicles'), icon('chevron', true)) : null,
          versions.length > 1 ? segment(t('ai.win.versions'), versions, current, setMode) : null].filter(Boolean);
        const read = line && wasRead(file, line);
        const notes = outdated ? note('warn', 'warn', outdated.at.length > 4 ? t('ai.win.changedMany', { n: outdated.at.length }) : t('ai.win.changed', { lines: outdated.at.join(t('ai.prose.comma')) })) : read === false ? note('', '', t('ai.win.unread')) : null;
        body = h('div.swc', { tabindex: 0, 'data-keep': 'body', role: 'region', 'aria-label': view.label() }, failed ? h('p.mut', null, t('ai.source.failed', { error: failed })) : !got ? h('p.mut', null, t('ai.source.loading'))
          : mode === 'then' ? codeRows({ from: outdated.part.startLine, lines: outdated.then }, line, end) : rowsOf(got));
        body.addEventListener('scroll', () => { top = body.scrollTop; void more(); }, { passive: true });
        return { head, tools: [iconButton('copy', t('ai.win.copyPlace'), () => copy(file + (line ? `:${line}` : '')))], parts: [tools.length ? h('div.sw2', null, tools) : null, notes, body] };
      },
      shown() {
        if (top !== null) { body.scrollTop = top; return; }
        const hit = body.querySelector('.cl.on, .cl.r');
        if (hit) body.scrollTop = Math.max(0, hit.offsetTop - (end ? 28 : body.clientHeight / 2 - 20));
      },
    });
    void load();
    return view;
  }

  /** 同一个函数在别的车型里：换过去看，或者逐行对照。 */
  function kinMenu(at, fn, kin, from) {
    const here = kin.find(item => item.id === fn.id) || fn, others = kin.filter(item => item.id !== fn.id), name = item => item.tag || baseOf(item.file);
    popovers.open(at, h('div.menu', null, h('div.hd', null, t('ai.win.switch')), others.map(item => menuItem('src', name(item), () => { popovers.close(); win.open(fileView({ file: item.file, tag: item.tag, line: item.line, from })); })),
      h('div.hd', null, t('ai.win.compareWith', { name: name(here) })), others.map(item => menuItem('diff', `${name(here)} ↔ ${name(item)}`, () => { popovers.close(); win.open(compareView(fn.name, fn.id, item.id)); }))), { menu: true, label: t('ai.win.vehicles') });
  }

  /* ---------- 两款车对照 ---------- */

  function compareView(name, a, b) {
    const ids = [a, b], view = { id: 'aiSourceWin', label: () => t('ai.win.compare', { name }) }, unfolded = new Set();
    let got = null, failed = '', seq = 0, body = null;
    async function load() {
      const mine = ++seq, answer = await read({ a: ids[0], b: ids[1] }).catch(error => ({ ok: false, error: error.message }));
      if (mine !== seq) return;
      got = answer?.ok ? answer : null;
      failed = answer?.ok ? '' : answer?.error || ' ';
      unfolded.clear();
      win.redraw();
    }
    const cell = (side, i) => (i === null ? h('span.dc.gap') : h('span.dc', null, h('i', null, side.from + i), h('span', null, codeLine(side.lines[i]))));
    /** 相同的一段、不同的一段交替。不同的：宽时左右并排，窄时先左后右，写明是哪一款。 */
    function rows(wide) {
      const { a: left, b: right, diff } = got, out = [], same = (i, j) => h('div.dl' + (wide ? '.w' : ''), null, cell(left, i), wide ? cell(right, j) : null);
      let i = 0, j = 0;
      const equal = (to) => {
        const n = to - i, key = i;
        if (n > SAME && !unfolded.has(key)) {
          for (let k = 0; k < EDGE; k++) out.push(same(i + k, j + k));
          out.push(h('button.fold', { type: 'button', onclick: () => { unfolded.add(key); const y = body.scrollTop; win.redraw(); body.scrollTop = y; } }, t('ai.win.same', { n: n - 2 * EDGE })));
          for (let k = n - EDGE; k < n; k++) out.push(same(i + k, j + k));
        } else for (let k = 0; k < n; k++) out.push(same(i + k, j + k));
        i += n;
        j += n;
      };
      for (const { aLine, aCount, bLine, bCount } of diff) {
        equal(aLine - left.from);
        const mine = Array.from({ length: aCount }, (_, k) => i + k), theirs = Array.from({ length: bCount }, (_, k) => bLine - right.from + k);
        if (wide) for (let k = 0; k < Math.max(aCount, bCount); k++) out.push(h('div.dl.w' + (k < aCount ? '.da' : '') + (k < bCount ? '.db' : ''), null, cell(left, mine[k] ?? null), cell(right, theirs[k] ?? null)));
        else for (const [kind, side, list] of [['da', left, mine], ['db', right, theirs]]) for (const k of list) out.push(h('div.dl.' + kind, null, h('span.side', null, side.tag || baseOf(side.file)), cell(side, k)));
        i += aCount;
        j += bCount;
      }
      equal(left.lines.length);
      return out;
    }
    Object.assign(view, {
      draw() {
        const list = twins(name), nameOf = item => item.tag || baseOf(item.file), wide = win.el ? win.el.clientWidth >= WIDE : false;
        const pick = side => h('select', { 'aria-label': t(side ? 'ai.win.right' : 'ai.win.left'), 'data-keep': 'side' + side, onchange: (event) => { ids[side] = event.target.value; void load(); } }, list.map(item => h('option', { value: item.id, selected: item.id === ids[side] }, nameOf(item))));
        const count = got && (got.differing ? t('ai.win.differ', { n: got.differing }) : t('ai.win.identical')), cut = got && (got.a.truncated || got.b.truncated);
        body = h('div.swc.cmp', { tabindex: 0, 'data-keep': 'body', role: 'region', 'aria-label': view.label() }, failed ? h('p.mut', null, t('ai.source.failed', { error: failed })) : !got ? h('p.mut', null, t('ai.source.loading'))
          : [wide ? h('div.dl.w.hdr', null, [got.a, got.b].map(side => h('span.dc', null, h('i'), h('b', null, side.tag || side.file)))) : null, rows(wide)]);
        return { head: [icon('diff'), pick(0), h('span.mut', { 'aria-hidden': 'true' }, '↔'), pick(1), h('span.mono.el.cname', { title: name }, shortName(name, 30) + '()'), count ? h('span.mut.cnt', { role: 'status' }, count) : null],
          parts: [cut ? note('warn', 'warn', t('ai.win.compareCut', { n: got.a.lines.length })) : null, body] };
      },
      shown() {
        // 第一次画时还不知道有多宽。
        if (got && win.el.clientWidth >= WIDE && !body.querySelector('.dl.w')) { win.redraw(); return; }
        const first = body.querySelector('.da, .db');
        if (first) body.scrollTop = Math.max(0, first.offsetTop - 60);
      },
    });
    void load();
    return view;
  }

  /** 两款车的先后按清单里的顺序，和从哪一款点进来无关。 */
  function ordered(name, a, b) {
    const order = twins(name).map(item => item.id);
    return order.indexOf(a) <= order.indexOf(b) ? [a, b] : [b, a];
  }
  return {
    /** place：{ file, tag, line, end }。at：从哪里点开的。 */
    open: ({ tag, ...place }, at) => win.open(fileView({ ...place, ...(tag && { tag }), from: at }), at),
    /** 和另一款逐行对照；不说是哪一款时取清单里的下一个。 */
    compare(name, id, other, at) {
      const list = twins(name), [a, b] = ordered(name, id, other || (list.find(item => item.id !== id) || list[0]).id);
      win.open(compareView(name, a, b), at);
    },
  };
}
