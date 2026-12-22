/**
 * 顶栏和对话列表：现在是哪个对话、改过画布几次；按标题、内容和函数名搜索，改名、删除（10 秒内可以恢复）。
 * 命中内容的那条点开就到那一问，滚到那个词，见 ai-find.js。
 */
import { getLang, t } from '../i18n.js';
import { h, iconButton, put } from './ai-dom.js';
import { findIn, threadFacts } from './ai-history.js';
import { icon } from './ai-icons.js';

const DAY = 864e5, UNDO = 10_000, MAX_NAME = 80;
const startOfDay = ms => new Date(ms).setHours(0, 0, 0, 0);
const daysAgo = ms => Math.round((startOfDay(Date.now()) - startOfDay(ms)) / DAY);

const FILTERS = { all: () => true, book: facts => facts.book, edit: facts => facts.edit, open: facts => facts.bad || facts.ask };

/**
 * panel：整个助手。host：
 *   threads() 全部对话 | active() 正在看的 | title(thread) | running(thread) | unseen(thread) 在后台答完、还没看 | project() 工程名 | ready() 工程和对话对得上
 *   open(id, { n, query }) 打开，n 和 query 是搜索命中的那一问和词 | create() | rename(thread, 名称) | remove(thread) | restore(thread, 原来的位置)
 *   changes() 这个对话的画布改动 [{ n, words, state, undo }] | go(n) 到第 n 问的改动 | stop() | tagOf(编号)
 */
export function createThreads({ panel, popovers, host }) {
  const $ = id => document.getElementById(id);
  const name = $('aiThreads'), field = $('aiRenameInput'), changesBtn = $('aiChanges');
  let query = '', filter = 'all', sheet = null, renaming = null;

  /* ---------- 顶栏 ---------- */

  function renderHead() {
    const thread = host.active(), title = thread ? host.title(thread) : '';
    if (renaming && renaming !== thread) stopRename(false);
    name.dataset.thread = thread?.id || '';
    name.firstElementChild.textContent = title;
    name.title = `${title}\n${t('ai.threads.hint')}`;
    name.setAttribute('aria-label', t('ai.threads.current', { name: title }));
    const list = host.changes().filter(change => change.state !== 'undone');
    changesBtn.hidden = !list.length;
    changesBtn.textContent = t(panel.clientWidth < 380 ? 'ai.changes.short' : 'ai.changes.count', { n: list.length });
    repaint();
  }
  function openChanges() {
    const change = ({ n, words, state, undo }) => h('div.mrow', null, h('button.tx.grow', { type: 'button', onclick: () => { popovers.close(); host.go(n); } }, t('ai.changes.of', { n, what: words })),
      state === 'ready' ? h('button.b.sml.edit', { type: 'button', onclick: () => { popovers.close(true); undo(); } }, icon('undo', true), t('ai.changes.undo')) : h('span.mut', null, t(state === 'undone' ? 'ai.changes.undone' : 'ai.changes.fixed')));
    popovers.open(changesBtn, h('div.menu', null, h('div.hd', null, t('ai.changes.title')), host.changes().map(change)), { label: t('ai.changes.title') });
  }

  /** 改名：回车或离开就保存，Esc 不要；输入法选字时的回车不算。 */
  function startRename() {
    const thread = host.active();
    if (renaming || !thread || !host.ready()) return;
    closeSheet();
    renaming = thread;
    field.defaultValue = field.value = host.title(thread);
    name.hidden = true;
    field.hidden = false;
    field.focus();
    field.select();
  }
  function stopRename(save) {
    const thread = renaming, title = field.value.trim().slice(0, MAX_NAME).trimEnd();
    if (!thread) return;
    renaming = null;
    field.hidden = true;
    name.hidden = false;
    if (save && title && title !== field.defaultValue && thread === host.active() && host.ready()) host.rename(thread, title);
    renderHead();
  }
  const keysOf = done => (event) => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.stopPropagation();
    if (event.isComposing) return;
    event.preventDefault();
    done(event.key === 'Enter');
  };
  field.addEventListener('blur', () => stopRename(true));
  field.addEventListener('keydown', keysOf((save) => { stopRename(save); name.focus(); }));
  name.addEventListener('click', () => (sheet ? closeSheet(true) : openSheet()));
  name.addEventListener('dblclick', startRename);
  name.addEventListener('keydown', (event) => { if (event.key === 'F2') { event.preventDefault(); startRename(); } });
  changesBtn.addEventListener('click', openChanges);

  /* ---------- 列表 ---------- */

  let body = null, search = null, chosen = null;
  const mark = (text) => { const i = query ? text.toLowerCase().indexOf(query) : -1; return i < 0 ? text : [text.slice(0, i), h('mark', null, text.slice(i, i + query.length)), text.slice(i + query.length)]; };
  function when(ms) {
    const date = new Date(ms), clock = date.toLocaleTimeString(getLang(), { hour: '2-digit', minute: '2-digit', hour12: false });
    return daysAgo(ms) < 2 ? clock : date.toLocaleDateString(getLang(), { month: 'numeric', day: 'numeric' });
  }
  const stateEl = (kind, mark, key) => h('span', { class: kind }, mark === 'spin' ? h('i.spin') : icon(mark, true), t(key));

  function rowEl(thread, facts, hit) {
    const title = host.title(thread), active = thread === host.active(), el = h('div.tr' + (active ? '.on' : ''));
    const open = h('button.op', { type: 'button', 'data-thread': thread.id, 'aria-current': active ? 'true' : null, onclick: () => { const q = query; closeSheet(); host.open(thread.id, hit?.n ? { n: hit.n, query: q } : {}); } },
      h('span.t1', null, h('span.el', { title }, mark(title)), h('span.mut.num', null, when(thread.updatedAt))),
      h('span.t2', null, facts.tags.map(tag => h('span.tag', null, tag)), host.running(thread) ? stateEl('run', 'spin', 'ai.threads.running') : facts.ask ? stateEl('ask', 'bubble', 'ai.threads.asks') : facts.bad ? stateEl('bad', 'fail', 'ai.place.bad') : host.unseen(thread) ? stateEl('run', 'check', 'ai.threads.unseen') : null,
        facts.edit ? stateEl('edit', 'edit', 'ai.place.edit') : null, facts.book ? h('span.bk', null, icon('bookmark', true), h('span.el', null, facts.book)) : null, h('span', null, facts.asked ? t('ai.threads.asked', { n: facts.asked }) : t('ai.threads.empty'))),
      hit?.text ? h('span.t3', null, mark(hit.text)) : null);
    const rename = () => {
      let over = false;
      const input = h('input', { value: title, maxlength: MAX_NAME, 'aria-label': t('ai.threads.name') });
      const done = (save) => {
        if (over) return;
        over = true;
        const next = input.value.trim();
        if (save && next && next !== title) host.rename(thread, next);
        paintRows();
        focusRow(thread.id);
      };
      input.addEventListener('keydown', keysOf(done));
      input.addEventListener('blur', () => done(true));
      put(el, input);
      input.focus();
      input.select();
    };
    const drop = () => {
      const at = host.threads().indexOf(thread);
      if (!host.remove(thread)) return;
      paintRows();
      search.focus();
      undoBar(thread, title, at);
    };
    const remove = () => {
      if (!host.running(thread)) { drop(); return; }
      put(el, h('div.ask1', null, h('span.grow', null, t('ai.threads.stillRunning')), h('button.b.sml.bad', { type: 'button', onclick: () => { host.stop(); drop(); } }, t('ai.threads.stopRemove')), h('button.b.sml', { type: 'button', onclick: () => { paintRows(); focusRow(thread.id); } }, t('ai.threads.keep'))));
      el.querySelector('.b').focus();
    };
    el.append(open, h('span.acts', null, iconButton('edit', t('ai.threads.rename', { name: title }), rename), iconButton('trash', t('ai.threads.remove', { name: title }), remove)));
    return el;
  }
  /** 列表开着时名字、状态变了：留在原来的位置和焦点上；正在改名或等着确认时不动。 */
  function repaint() {
    if (!sheet || body.querySelector('.tr > :is(input, .ask1)')) return;
    const y = body.scrollTop, held = body.contains(document.activeElement) && document.activeElement.closest('.tr')?.querySelector('.op').dataset.thread;
    paintRows();
    body.scrollTop = y;
    if (held) focusRow(held);
  }
  const focusRow = id => body?.querySelector(`.op[data-thread="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });

  /** 删掉的对话留 10 秒可以恢复。 */
  let undoTimer = 0;
  function undoBar(thread, title, at) {
    clearTimeout(undoTimer);
    sheet.querySelector('.undobar')?.remove();
    const bar = h('div.undobar', { role: 'status' }, h('span.grow.el', null, t('ai.threads.removed', { name: title })), h('button.b.sml', { type: 'button', onclick: () => { bar.remove(); host.restore(thread, at); paintRows(); focusRow(thread.id); } }, icon('undo', true), t('ai.threads.restore')));
    sheet.append(bar);
    undoTimer = setTimeout(() => bar.remove(), UNDO);
  }

  function paintRows() {
    put(chosen, Object.keys(FILTERS).map(key => h('button', { type: 'button', 'data-filter': key, 'aria-pressed': String(filter === key), onclick: () => { filter = key; paintRows(); chosen.querySelector(`[data-filter=${key}]`).focus(); } }, t('ai.threads.filter.' + key))));
    const found = host.threads().map(thread => ({ thread, facts: threadFacts(thread, { tagOf: host.tagOf }) })).filter(({ facts }) => FILTERS[filter](facts))
      .map(item => ({ ...item, hit: query ? findIn(item.thread.messages, host.title(item.thread), query) : null })).filter(({ hit }) => !query || hit).sort((a, b) => b.thread.updatedAt - a.thread.updatedAt);
    let group = '';
    const rows = found.flatMap(({ thread, facts, hit }) => {
      const days = daysAgo(thread.updatedAt), label = t(days <= 0 ? 'ai.threads.today' : days === 1 ? 'ai.threads.yesterday' : 'ai.threads.earlier'), head = label === group ? null : h('div.gh', null, label);
      group = label;
      return [head, rowEl(thread, facts, hit)];
    });
    put(body, rows, found.length ? null : h('div.none', null, h('p', null, query ? t('ai.threads.noHit', { query: search.value.trim() }) : t('ai.threads.noneHere')),
      h('button.b', { type: 'button', onclick: () => { query = search.value = ''; filter = 'all'; paintRows(); search.focus(); } }, t('ai.threads.clear'))));
  }
  function openSheet() {
    if (sheet || !host.active()) return;
    popovers.close();
    stopRename(true);
    body = h('div.sc', { id: 'aiThreadList' });
    chosen = h('div.flt', { role: 'group', 'aria-label': t('ai.threads.filters') });
    search = h('input', { type: 'search', id: 'aiThreadSearch', value: query, placeholder: t('ai.threads.search'), 'aria-label': t('ai.threads.searchLabel') });
    search.addEventListener('input', () => { query = search.value.trim().toLowerCase(); paintRows(); });
    search.addEventListener('keydown', (event) => {
      if (event.isComposing || !['ArrowDown', 'Enter'].includes(event.key)) return;
      event.preventDefault();
      const first = body.querySelector('.op');
      if (event.key === 'Enter') first?.click(); else first?.focus();
    });
    body.addEventListener('keydown', (event) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key], list = [...body.querySelectorAll('.op')], at = list.indexOf(document.activeElement);
      if (!step || at < 0) return;
      event.preventDefault();
      (list[at + step] || (step < 0 ? search : list[at])).focus();
    });
    sheet = h('section.ax.sheet.side', { id: 'aiThreadSheet', role: 'dialog', 'aria-label': t('ai.threads.title') }, h('div.sh', null, iconButton('prev', t('ai.sheet.back'), () => closeSheet(true)), h('h2', null, t('ai.threads.title'), h('span.mut', null, host.project())),
      h('button.b', { type: 'button', onclick: () => { closeSheet(); host.create(); } }, icon('add', true), t('ai.threads.new'))), h('div.find', null, icon('search'), search), chosen, body);
    panel.append(sheet);
    name.setAttribute('aria-expanded', 'true');
    paintRows();
    search.focus();
  }
  function closeSheet(back = false) {
    if (!sheet) return false;
    clearTimeout(undoTimer);
    sheet.remove();
    sheet = null;
    name.setAttribute('aria-expanded', 'false');
    if (back) name.focus({ preventScroll: true });
    return true;
  }
  document.addEventListener('pointerdown', (event) => { if (sheet && !sheet.contains(event.target) && !name.contains(event.target)) closeSheet(); });
  document.addEventListener('callgraph:langchange', () => { const open = Boolean(sheet); closeSheet(); if (open) openSheet(); });

  return { when, render: renderHead, toggle: () => (sheet ? closeSheet(true) : openSheet()), close: closeSheet, stopRename, get isOpen() { return Boolean(sheet); } };
}
