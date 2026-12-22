/**
 * 下方窗口里的完整清单：能搜、能分组、能排序，项数和标题旁边写的总数一致。
 *
 * 没有确认的永远单独成组、排在最前：只经函数表到达的候选，和周期没有查完的。清单里缺了什么，写在搜索框下面。
 * 清单从哪里来由调用方决定（回答带来的，或向工程要的），这里只管显示。
 */
import { t } from '../i18n.js';
import { h, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { settleNames } from './ai-names.js';
import { sourceEl, symbolEl } from './ai-refs.js';
import { formatPeriod } from './period-text.js';

/** 一次放这么多行，滚到底再接着放。 */
const PIECE = 300;
const baseOf = path => String(path || '').split('/').pop();

/** 任务周期写成几个字。null 是没有查过，[] 是查过、不在任何周期任务里，两者不能混。full：全部写出。 */
export function periodWords(periods, { full = false } = {}) {
  if (periods === null) return t('ai.list.notChecked');
  const list = (periods || []).filter(period => period.us > 0 || period.kind === 'isr'), sure = list.filter(period => !period.maybe), use = sure.length ? sure : list;
  const words = [...new Set(use.map(period => (period.us > 0 ? formatPeriod(period.us) : 'ISR')))];
  if (!words.length) return '';
  const text = full ? words.join(t('ai.prose.comma')) : words[0] + (words.length > 1 ? '+' : '');
  return sure.length ? text : t('ai.list.perhaps', { period: text });
}
const firstPeriod = ({ periods }) => { const list = (periods || []).filter(period => period.us > 0), sure = list.filter(period => !period.maybe); return Math.min(...(sure.length ? sure : list).map(period => period.us), periods === null ? 1e10 : 1e9) + (sure.length ? 0 : .5); };

/** 怎样分组：[分组的名字, 一项属于哪一组]。 */
const GROUPS = {
  tag: item => item.tag || t('ai.list.shared'), file: item => baseOf(item.file), period: item => periodWords(item.periods, { full: true }) || t('ai.list.noTask'),
  role: item => t(item.write ? 'ai.list.writes' : 'ai.list.reads'), change: item => t(`ai.list.change.${item.change}`), none: () => '',
};
const SORTS = {
  none: () => 0, name: (a, b) => a.name.localeCompare(b.name) || (a.tag || '').localeCompare(b.tag || ''),
  place: (a, b) => (a.file || '').localeCompare(b.file || '') || (a.lines?.[0] || 0) - (b.lines?.[0] || 0), period: (a, b) => firstPeriod(a) - firstPeriod(b) || a.name.localeCompare(b.name),
};
const MAYBE = '?', MISSING = '!';

/**
 * spec：
 *   title 名称（字或元素）| unit 量词：fn path row item place | items | groups sorts 可选的分组和排序，第一个是默认 | group sort 指定开始时用哪个
 *   notes 清单以外还缺什么 [{ kind: fail | doubt | '', nodes() }] | table { head, align, cells(行) } 表格 | row(item, list) 自己画一行
 *   load() 数据还没有时去取，返回要补上的字段；取不到就抛出
 * 每项：{ id name tag file lines cert via origin periods write change text }，text 是搜索用的，没有时由名字、文件和车型拼成。
 */
export function listView(win, spec) {
  const view = { id: 'aiListWin', label: () => t('ai.list.label') };
  const state = { query: '', group: spec.group || spec.groups?.[0] || 'none', sort: spec.sort || spec.sorts?.[0] || 'none', shut: new Set(), column: null, down: false, opened: new Set(), top: 0 };
  let body = null, count = null, failed = '', observer = null;
  const textOf = item => (item.text ??= [item.name, item.file, item.tag, item.via].filter(Boolean).join(' ')).toLowerCase();
  const loaded = () => Array.isArray(spec.items);

  const option = (label, keys, prefix, key) => (keys?.length > 1 ? h('select', { 'aria-label': t(label), 'data-keep': key, onchange: (event) => { state[key] = event.target.value; state.shut.clear(); state.top = 0; rows(); } }, keys.map(name => h('option', { value: name, selected: name === state[key] }, t(prefix + name)))) : null);

  function found() {
    const words = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean), hits = spec.items.filter(item => words.every(word => textOf(item).includes(word)));
    if (state.column !== null) {
      const cell = item => spec.table.plain(item.cells[state.column] || ''), sign = state.down ? -1 : 1;
      return hits.toSorted((a, b) => { const [x, y] = [cell(a), cell(b)], [m, n] = [parseFloat(x), parseFloat(y)]; return sign * (Number.isNaN(m) || Number.isNaN(n) ? x.localeCompare(y) : m - n); });
    }
    return state.sort === 'none' ? hits : hits.toSorted(SORTS[state.sort]);
  }
  const keyOf = item => (item.cert === 'maybe' ? MAYBE : state.group === 'period' && item.periods === null ? MISSING : GROUPS[state.group](item));
  const labelOf = key => (key === MAYBE ? t('ai.list.maybe') : key === MISSING ? t('ai.list.missing') : key);
  const rank = key => (key === MAYBE ? 0 : key === MISSING ? 1 : 2);

  function headEl(key, n) {
    const shut = state.shut.has(key);
    return h('button.lg', { type: 'button', 'aria-expanded': String(!shut), onclick: () => { if (shut) state.shut.delete(key); else state.shut.add(key); rows(); [...body.querySelectorAll('.lg')].find(el => el.dataset.group === key)?.focus({ preventScroll: true }); }, 'data-group': key }, icon('chevron', true), h('b', null, labelOf(key)), h('span.mut', null, n));
  }
  const place = item => (item.file ? h('span.site', null, sourceEl({ one: { file: item.file, tag: '' } }, { line: item.lines?.[0] || 0 }), item.lines?.length > 1 ? h('span.mut', { title: item.lines.join(', ') }, `+${item.lines.length - 1}`) : null) : null);
  /** 名字在前，位置和周期靠右成列；放不下时位置移到第二行，名字不切。 */
  function itemEl(item) {
    const said = state.group === 'tag' && item.cert !== 'maybe', found = { one: item, list: [item], count: 1 };
    const name = item.external ? h('span.mono.el', { title: t('ai.list.externalHint') }, item.name + '()', h('span.mut', null, ' ' + t('ai.list.external'))) : symbolEl(found, { plain: true, state: true, tag: !said, max: 60 });
    const words = periodWords(item.periods);
    return h('div.lr', null, name, item.cert === 'maybe' && item.via ? h('span.mut.via', { title: item.via }, item.via) : null, item.origin === 'added' ? h('span.mut', { title: t('ai.list.addedHint') }, t('ai.list.added')) : null,
      state.group !== 'role' && item.write !== undefined ? h('span.mut', null, t(item.write ? 'ai.list.writes' : 'ai.list.reads')) : null,
      h('span.loc', null, place(item), timed ? h('span.pd', { title: periodWords(item.periods, { full: true }) || t('ai.list.noTask') }, state.group === 'period' ? '' : words || '–') : null));
  }
  let timed = false; // 有没有周期这一列
  const lineEl = item => (spec.table ? h('tr', null, spec.table.cells(item)) : spec.row ? spec.row(item, { group: state.group, opened: state.opened, redraw: rows }) : itemEl(item));

  /** 只换下面的行：搜索框、分组和排序的控件不重建。 */
  function rows() {
    observer?.disconnect();
    if (!loaded()) return;
    timed = !spec.table && spec.items.some(item => item.periods === null || item.periods?.length) && !spec.items.every(item => item.kind === 'var');
    const hits = found(), by = Map.groupBy(hits, keyOf), order = [...by.keys()].sort((a, b) => rank(a) - rank(b) || (state.group === 'period' ? SORTS.period(by.get(a)[0], by.get(b)[0]) : state.group === 'role' ? Number(by.get(b)[0].write) - Number(by.get(a)[0].write) : ['tag', 'file'].includes(state.group) ? a.localeCompare(b) : 0));
    const unit = n => t(`ai.list.n.${spec.unit}`, { n });
    count.textContent = hits.length === spec.items.length ? unit(hits.length) : t('ai.list.of', { n: hits.length, total: unit(spec.items.length) });
    if (!hits.length) { put(body, h('p.mut', null, state.query ? t('ai.list.none', { query: state.query.trim() }) : t('ai.list.empty'))); return; }
    // 只有一组又都确认过的，组名没有信息。
    const alone = order.length === 1 && rank(order[0]) === 2;
    const wrap = head => (spec.table ? h('tr', null, h('td.lgc', { colspan: spec.table.head.length }, head)) : head);
    const plan = order.flatMap(key => [key === '' || alone ? null : () => wrap(headEl(key, by.get(key).length)), ...(state.shut.has(key) && !alone ? [] : by.get(key).map(item => () => lineEl(item)))].filter(Boolean));
    const holder = spec.table ? h('tbody') : body;
    if (spec.table) put(body, h('table.ai-md-table', { style: spec.table.style }, h('thead', null, h('tr', null, spec.table.head.map((text, i) => h('th', { class: spec.table.align[i] === 'right' ? 'num' : null, scope: 'col', 'aria-sort': state.column === i ? (state.down ? 'descending' : 'ascending') : null },
      h('button', { type: 'button', title: t('ai.list.sortBy'), onclick: () => { state.down = state.column === i && !state.down; state.column = i; rows(); body.querySelectorAll('th button')[i].focus({ preventScroll: true }); } }, spec.table.plain(text), state.column === i ? icon(state.down ? 'chevron' : 'up', true) : null))))), holder));
    else put(body);
    let at = 0;
    const end = h(spec.table ? 'tr' : 'div', { 'aria-hidden': 'true' });
    holder.append(end);
    const fill = () => { end.before(...plan.slice(at, at + PIECE).map(make => make())); at += PIECE; if (at >= plan.length) { observer?.disconnect(); end.remove(); } settleNames(holder); };
    observer = new IntersectionObserver((entries) => { if (entries.some(entry => entry.isIntersecting)) fill(); }, { root: body, rootMargin: '600px 0px' });
    fill();
    // 放回原来的滚动位置：前面的先补够。
    while (at < plan.length && body.scrollHeight < state.top + body.clientHeight) fill();
    if (at < plan.length) observer.observe(end);
    body.scrollTop = state.top;
  }

  Object.assign(view, {
    draw() {
      const search = h('input', { type: 'search', value: state.query, placeholder: t('ai.list.search'), 'aria-label': t('ai.list.search'), 'data-keep': 'search', oninput: () => { state.query = search.value; state.top = 0; rows(); } });
      count = h('span.mut.cnt', { role: 'status' });
      body = h('div.swc.lst', { tabindex: 0, 'data-keep': 'body', role: 'region', 'aria-label': view.label() }, failed ? h('p.mut', null, t('ai.list.failed', { error: failed })) : h('p.mut', null, h('i.spin'), ' ', t('ai.fig.loading')));
      body.addEventListener('scroll', () => { state.top = body.scrollTop; }, { passive: true });
      return { head: [h('b.el', null, spec.title), count], parts: [h('div.sw2', null, h('label.find', null, icon('search', true), search), option('ai.list.groups', spec.groups, 'ai.list.group.', 'group'), option('ai.list.sorts', spec.sorts, 'ai.list.sort.', 'sort')),
        (spec.notes || []).map(({ kind, nodes }) => h('p.swn' + (kind && '.' + kind), { role: 'note' }, kind ? icon(kind === 'fail' ? 'fail' : 'help', true) : null, h('span', null, nodes()))), body] };
    },
    shown: () => rows(),
  });
  if (!loaded()) void spec.load().then(more => Object.assign(spec, more), (error) => { failed = error.message || String(error); }).then(() => { if (win.current(view)) win.redraw(); });
  return view;
}
