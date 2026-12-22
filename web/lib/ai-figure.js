/**
 * 回答下面的调用路径和读写关系。
 *
 * 一处一个标题行，先列几条关键的，旁边总有「查看全部」；要核对调用位置时逐层画开。
 * 图里的每个名字、每个调用位置都能点，整张图或其中一条可以标在画布上，再点一次取消。
 * 怎样把服务端送来的一条条链路合成图见 ai-chains.js，默认列多少见 ai-defaults.js。
 */
import { t } from '../i18n.js';
import { drawingsOf, isVar } from './ai-chains.js';
import { DEF } from './ai-defaults.js';
import { h, iconButton, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { nameEl, settleNames, shortName } from './ai-names.js';
import { isMarked, overlayKey, tourKey } from './ai-overlay.js';
import { periodWords } from './ai-list-view.js';
import { onCanvas, sourceEl, symbolEl } from './ai-refs.js';
import { titled } from './ai-relations.js';
import { state } from './state.js';

const bare = id => id.replace(/^var::/, '');
const unique = list => [...new Set(list)];

/**
 * about(id)：名字、种类、车型标记、所在周期。link：画布联动。originOf(元素)：在对话的哪里。
 * readPaths(id)：现在的工程里通向 id 的全部任务路径。openList(清单, 元素)：在下方窗口里列出全部。relations：见 ai-relations.js。onResize()：内容高度变了。
 */
export function createFigures({ thread, about, onNames, link, originOf, readPaths, openList, relations, onResize }) {
  const modes = new Map(); // 第几问、哪张图 → 'closed' | 'list' | 'tree'，重画对话后保持
  const cards = new WeakMap(); // 元素 → { figure, paint, sync }

  /* ---------- 名字 ---------- */

  /** 旧对话里的函数可能已经不在工程里，名字从当时的记录取。 */
  function itemOf(figure, id) {
    const item = about(id), then = figure.steps.get(id);
    return item.missing && then ? { ...item, name: then.name || item.name, file: then.file || item.file, line: then.line || 0 } : item;
  }
  const oneTag = (figure, ids) => { const tags = unique(ids.map(id => itemOf(figure, id).tag).filter(Boolean)); return tags.length === 1 ? tags[0] : ''; };
  const tagsOf = (figure, ids) => unique(ids.map(id => itemOf(figure, id).tag).filter(Boolean)).sort();
  /** 几款车里同一个名字写一次，点开先选；只有一个就直接是它。 */
  function nameButton(figure, ids, options) {
    const items = unique(ids).map(id => itemOf(figure, id)), one = items.length === 1 ? items[0] : null;
    const button = symbolEl({ one, list: items, count: items.length }, { plain: true, ...options });
    button.classList.add('ai-chain-node');
    return button;
  }
  const plainName = (figure, id) => { const item = itemOf(figure, id); return shortName(item.name, 34) + (item.kind === 'var' ? '' : '()'); };
  /** 标题里的名字，宽度变化时自己重取写法。used：同一行里别的字占掉的宽度。 */
  const nameIn = (figure, id, options) => { const item = itemOf(figure, id); return h('span.mono', null, nameEl(item.name, { call: item.kind !== 'var', px: 12, ...options })); };
  const titleWith = (key, figure, id) => { const item = itemOf(figure, id); return titled(key, item.name, { call: item.kind !== 'var', px: 13, used: 150 }); };
  const periodsOf = ids => { const all = ids.flatMap(id => about(id).periods || []); return periodWords(all, { full: true }); };

  /* ---------- 先列哪几条 ---------- */

  /** 函数名都一样的几条（几款车各一条）算一条。画布上的、和问题同一款车的、周期短的在前。 */
  function keyPaths(figure) {
    const groups = Map.groupBy(figure.paths, path => path.ids.map(id => itemOf(figure, id).name).join('\n'));
    const home = oneTag(figure, figure.scope);
    const value = ([first, ...rest]) => first.ids.filter(onCanvas).length / first.ids.length * 4 + (home && [first, ...rest].some(path => oneTag(figure, path.ids) === home) ? 2 : 0) +
      5000 / Math.min(...(about(first.ids[0]).periods || []).map(period => period.us || Infinity), 1e8);
    const ranked = [...groups.values()].map(group => ({ group, value: value(group) })).sort((a, b) => b.value - a.value || a.group[0].ids.length - b.group[0].ids.length).map(item => item.group);
    // 同一个起点已经列过一条时，先让别的起点。
    const starts = new Set(), head = ranked.filter(([path]) => { const name = itemOf(figure, path.ids[0]).name, fresh = !starts.has(name); starts.add(name); return fresh; });
    return [...head, ...ranked.filter(group => !head.includes(group))];
  }
  /** 写入在前；读取里先列和写入不在同一个周期的，跨周期才有风险。 */
  function keyAccess(figure) {
    const group = ids => [...Map.groupBy(ids, id => itemOf(figure, id).name).values()];
    const periods = ids => unique(ids.flatMap(id => (about(id).periods || []).map(period => period.us)));
    const writes = new Set(periods(figure.writers)), apart = ids => (periods(ids).some(us => !writes.has(us)) ? 0 : 1);
    return { writers: group(figure.writers), readers: group(figure.readers).sort((a, b) => apart(a) - apart(b) || b.length - a.length) };
  }

  /* ---------- 行 ---------- */

  const arrow = () => h('span.arw', { 'aria-hidden': 'true' }, '→');
  const tagEls = tags => (tags.length ? h('span.tags', null, tags.map(tag => h('span.tag', null, tag))) : null);

  /** 一条路径一行。whole：每一层都写；否则只写两端，中间有几层点开看。几款车合写时 group 有多条。tagged：别处已经写明车型时不写。 */
  function pathRow(figure, group, whole, { tagged = true, more = null } = {}) {
    const [{ ids }] = group, at = i => group.map(path => path.ids[i]), all = group.flatMap(path => path.ids), tag = tagsOf(figure, all);
    // 都通向同一个函数时标题里已经有它，这里写到直接调用它的那一个。
    const end = figure.kind === 'call' && figure.sink && figure.paths.length > 1 && ids.length > 2 ? ids.length - 2 : ids.length - 1;
    // 整条属于一款车时标记写在行首一次；一条路径跨了两款车，才逐个写。
    const line = h('span.flow'), apart = group.length === 1 && tag.length > 1;
    const name = i => nameButton(figure, at(i), { max: 32, tag: apart });
    const write = (full) => {
      // 只隔着一层时写「1 层」省不下地方，直接写出来。
      const hops = full ? ids.map((_, i) => i) : end < 3 ? Array.from({ length: end + 1 }, (_, i) => i) : [0, end];
      put(line, apart || !tagged ? null : tagEls(tag), hops.map((i, n) => h('span.hop', null, n ? arrow() : null,
        n && i - hops[n - 1] > 1 ? [h('button.tx.mid', { type: 'button', title: t('ai.fig.betweenHint', { names: ids.slice(1, end).map(id => plainName(figure, id)).join(' → ') }),
          onclick: () => { write(true); settleNames(line); line.querySelectorAll('.sym')[1]?.focus({ preventScroll: true }); onResize(); } }, t('ai.fig.between', { n: end - 1 })), arrow()] : null,
        name(i))));
    };
    write(whole);
    const maybe = group.some(path => path.possible);
    const mark = { action: 'highlight', kind: figure.kind === 'flow' ? 'data' : 'path', nodeIds: unique(all), edgeKeys: unique(group.flatMap(path => path.edgeKeys)), from: ids[0], to: ids.at(-1) };
    const row = h('div.kr', null, line, maybe ? maybeEl('ai.fig.maybeHint') : null, h('span.grow'), more, figure.paths.length > 1 ? markButton(mark) : null);
    row.querySelectorAll('.mark').forEach(syncMark);
    return row;
  }
  const maybeEl = hint => h('span.maybe', { title: t(hint) }, icon('help', true), t('ai.fig.maybe'));

  function accessRow(figure, role, ids) {
    const [id] = ids, line = figure.sites.get([id, figure.variable, role].join('\n')), item = itemOf(figure, id);
    return h('div.kr.acc', null, h('span.role', null, t(role === 'writers' ? 'ai.fig.write' : 'ai.fig.read')),
      h('span.flow', null, tagEls(tagsOf(figure, ids)), nameButton(figure, ids, { max: 30, tag: false })), h('span.grow'),
      ids.length === 1 && line ? siteEl(item, line) : null, h('span.pd', null, periodsOf(ids)));
  }

  /** 调用或读写的位置：写出文件名和行号，点了就地展开源码。 */
  const siteEl = (item, line) => {
    const el = sourceEl({ one: { file: item.file, tag: '' } }, { line });
    el.classList.add('site');
    return el;
  };
  function sites(figure, edge) {
    const caller = itemOf(figure, edge.from);
    if (!edge.lines.length || !caller.file) return h('span.mut', null, t('ai.fig.noSite'));
    const more = edge.lines.slice(3);
    return [edge.lines.slice(0, 3).map(line => siteEl(caller, line)), more.length ? h('span.mut', { title: more.join(', ') }, `+${more.length}`) : null,
      edge.possible === true ? maybeEl('ai.fig.maybeSite') : null];
  }

  /** 第 i 行左边第 depth 层还有没有后面的兄弟，决定竖线要不要往下延伸。 */
  function continues(rows, i, depth) {
    for (const row of rows.slice(i + 1)) {
      if (row.depth < depth) return false;
      if (row.depth === depth && rows[row.parent]?.depth < depth) return true;
    }
    return false;
  }
  /** 逐层画开：函数一行，两个函数之间是调用位置。被几处调用的只展开一次，别处写「见上」。 */
  function treeRows(figure) {
    const { rows } = figure, tag = oneTag(figure, figure.nodes);
    const guide = kind => h('i.g' + kind), before = (i, n) => Array.from({ length: n }, (_, d) => guide(continues(rows, i, d + 1) ? '.v' : ''));
    return rows.flatMap((row, i) => {
      const { depth, edge } = row, branch = edge && rows[row.parent].depth < depth, cycle = row.again && t(row.loop ? 'ai.fig.loop' : 'ai.fig.again');
      const item = itemOf(figure, row.id);
      return [edge ? h('div.lk', { 'data-from': edge.from, 'data-to': edge.to }, branch ? [before(i, depth - 1), guide('.v')] : [before(i, depth), guide('.v.dn')], sites(figure, edge)) : null,
        h('div.fr', { 'data-row': row.id }, branch ? [before(i, depth - 1), guide('.t' + (continues(rows, i, depth) ? '.v' : '.end'))] : before(i, depth),
          nameButton(figure, [row.id], { tag: !tag, state: true, used: depth * 14 + 62 }), h('span.inf', null, cycle || (edge ? '' : periodWords(item.periods, { full: true }))))];
    });
  }

  /* ---------- 标在画布上 ---------- */

  function markButton(overlay) {
    const key = overlayKey(overlay.nodeIds, overlay.edgeKeys);
    const button = iconButton('target', t('ai.mark.mark'), () => link.toggle({ ...overlay, key, origin: originOf(button) }), { class: 'mark', 'data-overlay-key': key });
    syncMark(button);
    return button;
  }
  /** 单独一条标着没有。图里和清单窗口里的都一样。 */
  function syncMark(button) {
    const pressed = isMarked(button.dataset.overlayKey);
    button.setAttribute('aria-pressed', String(pressed));
    button.title = button.ariaLabel = t(pressed ? 'ai.mark.unmark' : 'ai.mark.mark');
    button.closest('.kr')?.classList.toggle('live', pressed);
  }
  const overlayOf = figure => ({
    action: 'highlight', kind: figure.kind === 'call' ? 'path' : 'data', key: figure.key, nodeIds: figure.nodes, edgeKeys: figure.edgeKeys, variable: figure.variable,
    ...(figure.kind === 'call' && figure.source && figure.sink && { from: figure.source, to: figure.sink }),
    ...(figure.kind === 'call' && !(figure.source && figure.sink) && { label: figure.name() }),
    ...(figure.kind === 'flow' && { label: `${plainName(figure, figure.source)} → ${plainName(figure, figure.sink)}` }),
  });

  /* ---------- 一张图 ---------- */

  function titleOf(figure) {
    const { kind, scope, sink, source, paths } = figure, only = scope.length === 1 ? bare(scope[0]) : null, asked = id => id && bare(id) === only;
    if (kind === 'tour') return t('ai.mark.tour');
    if (kind === 'set') return t('ai.list.changes');
    if (kind === 'data') return asked(figure.variable) ? t('ai.fig.access') : titleWith('ai.fig.accessOf', figure, figure.variable);
    if (kind === 'flow') return t('ai.fig.flow');
    if (paths.length > 1 && sink) return asked(sink) ? t('ai.fig.callers') : titleWith('ai.fig.callersOf', figure, sink);
    if (paths.length > 1 && source) return asked(source) ? t('ai.fig.callees') : titleWith('ai.fig.calleesOf', figure, source);
    return t(paths.length > 1 ? 'ai.fig.calls' : 'ai.fig.path');
  }
  const countOf = ({ kind, writers, readers, paths, cut, tour, total }) => (kind === 'set' ? t('ai.list.n.fn', { n: total }) : kind === 'data' ? t('ai.fig.rw', { w: writers.length, r: readers.length })
    : kind === 'tour' ? t('ai.fig.steps', { n: tour.steps.length })
      : paths.length > 1 ? t(cut ? 'ai.fig.pathsCut' : 'ai.fig.paths', { n: paths.length }) : '');

  /* ---------- 查看全部：下方的清单窗口，和这里同样的行 ---------- */

  const PATHS = { unit: 'path', groups: ['tag', 'period', 'file', 'none'], sorts: ['period', 'name'] };
  /** 这张图里的每条路径。一条可以在原处逐层画开，看每个调用位置。 */
  function pathItems(figure) {
    return figure.paths.map((path) => {
      const last = itemOf(figure, path.ids.at(figure.sink && path.ids.length > 2 ? -2 : -1)), names = path.ids.map(id => itemOf(figure, id).name), tag = oneTag(figure, path.ids);
      return { figure, path, name: last.name, tag, file: last.file, periods: about(path.ids[0]).periods || [], cert: path.possible ? 'maybe' : 'sure', text: [...names, tag, last.file].join(' ') };
    });
  }
  const pathRowIn = (item, { group, opened, redraw }) => {
    const { figure, path } = item, key = path.ids.join(), open = opened.has(key), steps = figure.kind === 'call' && path.ids.length > 2;
    const toggle = steps ? h('button.tx.quiet', { type: 'button', 'aria-expanded': String(open), onclick: () => { if (open) opened.delete(key); else opened.add(key); redraw(); } }, t(open ? 'ai.fig.less' : 'ai.list.steps')) : null;
    const one = open && drawingsOf({ chains: [{ kind: 'call', possible: path.possible, edgeKeys: path.edgeKeys, steps: path.ids.map(id => ({ id })) }], whole: true }).drawings[0];
    return h('div.lp', null, pathRow(figure, [path], false, { tagged: group !== 'tag' || !item.tag || item.cert === 'maybe', more: toggle }), one ? h('div.figb', null, treeRows({ ...figure, rows: one.rows, nodes: one.nodes })) : null);
  };
  const pathList = figure => ({ ...PATHS, title: titleOf(figure), row: pathRowIn, notes: figure.current ? [{ kind: '', nodes: () => t('ai.fig.current') }] : [], items: pathItems(figure) });
  /** 工程里通向它的任务比回答带来的多：向工程要全部。 */
  const taskList = figure => ({ ...PATHS, title: titleOf(figure), row: pathRowIn, notes: [{ kind: '', nodes: () => t('ai.fig.current') }],
    async load() {
      const paths = await readPaths(figure.sink);
      return { items: pathItems({ ...figure, paths, source: null, steps: new Map() }) };
    } });
  const accessList = figure => ({ title: titleOf(figure), unit: 'place', groups: ['role', 'tag', 'period', 'file', 'none'], sorts: ['period', 'name', 'place'],
    items: ['writers', 'readers'].flatMap(role => figure[role].map((id) => { const item = itemOf(figure, id), line = figure.sites.get([id, figure.variable, role].join('\n')); return { ...item, lines: line ? [line] : [], write: role === 'writers', cert: 'sure', periods: item.periods || [] }; })) });

  /** 只有一条路径、又收着时，写明是从哪到哪、哪款车。 */
  const endsOf = (figure) => {
    const { ids } = figure.paths[0], tag = oneTag(figure, ids);
    return [tag ? h('span.tag', null, tag) : null, nameIn(figure, ids[0], { max: 22 }), ' → ', nameIn(figure, ids.at(-1), { used: 170 + Math.min(24, itemOf(figure, ids[0]).name.length) * 6.6 })];
  };

  function cardEl(figure, turn) {
    const el = h('section.ai-chain-card', { 'data-fig': figure.key });
    let mode, live, tour; // 画出来的样子
    const place = `${turn} ${figure.key}`, now = () => modes.get(place) || (figure.first ? 'list' : 'closed');
    const set = (next) => { modes.set(place, next); paint(); onResize(); };

    function body() {
      if (['tour', 'set'].includes(figure.kind)) return null;
      if (figure.rows && (tour || mode === 'tree')) return h('div.figb', null, treeRows(figure));
      if (figure.kind === 'data') {
        const { writers, readers } = keyAccess(figure), n = figure.writers.length + figure.readers.length, cut = n >= DEF.access.from;
        return h('div.figk', null, (cut ? writers.slice(0, DEF.access.w) : writers).map(ids => accessRow(figure, 'writers', ids)),
          (cut ? readers.slice(0, DEF.access.r) : readers).map(ids => accessRow(figure, 'readers', ids)));
      }
      const groups = keyPaths(figure), cut = groups.length >= DEF.paths.from;
      return h('div.figk', null, (cut ? groups.slice(0, DEF.paths.keep) : groups).map(group => pathRow(figure, group, figure.paths.length === 1)));
    }
    /** 没有全部列出来时，旁边写明总数，点开是下方的清单。 */
    function whole() {
      if (figure.kind === 'set') return [t('ai.fig.viewSet', { n: figure.total }), relations.changes];
      if (figure.kind === 'data') { const n = figure.writers.length + figure.readers.length; return n >= DEF.access.from ? [t('ai.fig.viewAccess', { n }), () => accessList(figure)] : null; }
      if (figure.kind === 'tour') return null;
      if (figure.tasks) return [t('ai.fig.viewTasks', { n: figure.tasks }), () => taskList(figure)];
      const groups = keyPaths(figure);
      return groups.length >= DEF.paths.from || groups.length < figure.paths.length ? [t('ai.fig.viewPaths', { n: figure.paths.length }), () => pathList(figure)] : null;
    }

    function actions(on) {
      const out = [], act = (key, label, onclick, attrs = {}) => out.push(h('button.tx', { type: 'button', 'data-fb': key, onclick, ...attrs }, h('span', null, label)));
      const all = figure.nodes.length, more = whole();
      if (more) act('l', more[0], event => openList(more[1](), event.currentTarget), { class: 'all', 'aria-haspopup': 'dialog' });
      // 直接调用它的函数比路径上看得到的多：给出全部，候选单独成组。
      if (figure.kind === 'call' && figure.callers > new Set(figure.paths.map(path => path.ids.at(-2))).size) act('c', t('ai.fig.viewCallers', { n: figure.callers }), event => openList(relations.of('callers', itemOf(figure, figure.sink), { later: true }), event.currentTarget), { class: 'all', 'aria-haspopup': 'dialog' });
      if (figure.rows && figure.nodes.length <= DEF.tree && !tour) act('s', t(mode === 'tree' ? 'ai.fig.sitesOff' : 'ai.fig.sites'), () => set(mode === 'tree' ? 'list' : 'tree'), { 'aria-pressed': String(mode === 'tree') });
      if (on) act('h', live ? t('ai.mark.unmark') : on === all ? t('ai.mark.mark') : t('ai.fig.markSome', { n: on }), () => link.toggle({ ...overlayOf(figure), origin: originOf(el) }),
        { class: 'can', 'data-overlay-key': figure.key, 'aria-pressed': String(live), title: on < all ? t('ai.mark.absentHere', { n: all - on }) : null });
      else if (all && all <= DEF.addable) act('a', t('ai.fig.add'), () => void link.addAndMark({ ...overlayOf(figure), origin: originOf(el) }), { title: t('ai.fig.addHint') });
      if (live) {
        const playing = state.aiOverlay.action === 'play_flow';
        act('p', t(playing ? 'ai.fig.stop' : figure.kind === 'call' ? 'ai.fig.play' : 'ai.fig.playData'),
          () => link.toggle({ ...state.aiOverlay, action: playing ? 'highlight' : 'play_flow' }), { class: 'play', 'aria-pressed': String(playing) });
      }
      if (figure.tour) act('tour', tour ? t('ai.fig.tourEnd') : t('ai.fig.tour', { n: figure.tour.steps.length }), () => (tour ? link.clear() : link.startTour(figure.tour, originOf(el))),
        { class: 'tour1', title: figure.tour.steps.map((step, i) => `${i + 1}. ${step.title}`).join('\n') });
      return out.length ? h('div.ai-chain-actions', null, out) : null;
    }

    /** 内容不变时只换状态：哪些在画布上、标着没有、导览到第几步。 */
    function sync() {
      const on = figure.nodes.filter(onCanvas).length, wasTour = tour;
      live = isMarked(figure.key);
      tour = Boolean(figure.tour) && state.aiOverlay?.kind === 'tour' && isMarked(tourKey(figure.tour));
      if (tour !== wasTour) { paint(); return; }
      const step = tour ? new Set(state.aiOverlay.nodeIds) : null;
      el.classList.toggle('live', live);
      el.classList.toggle('tour', tour);
      for (const row of el.querySelectorAll('.fr')) {
        row.classList.toggle('off', !onCanvas(row.dataset.row));
        row.classList.toggle('cur', Boolean(step?.has(row.dataset.row)));
      }
      for (const row of el.querySelectorAll('.lk')) row.classList.toggle('on', (live || Boolean(step?.has(row.dataset.from) && step.has(row.dataset.to))) && onCanvas(row.dataset.from) && onCanvas(row.dataset.to));
      el.querySelectorAll('.mark').forEach(syncMark);
      const old = el.querySelector(':scope > .ai-chain-actions'), focus = old?.contains(document.activeElement) && document.activeElement.dataset.fb;
      const next = mode === 'closed' ? null : actions(on);
      if (old && next) old.replaceWith(next); else if (next) el.append(next); else old?.remove();
      if (focus) (next?.querySelector(`[data-fb="${focus}"]`) || next?.querySelector('button'))?.focus({ preventScroll: true });
    }
    function paint() {
      const focus = el.contains(document.activeElement) && (document.activeElement.dataset.fb || 'row');
      mode = now();
      tour = Boolean(figure.tour) && state.aiOverlay?.kind === 'tour' && isMarked(tourKey(figure.tour));
      const count = countOf(figure) || (mode === 'closed' && figure.paths ? endsOf(figure) : ''), title = h('span.ti', null, figure.version ? h('span.tag', null, t('ai.fig.' + figure.version)) : null, h('b', null, titleOf(figure)), count ? h('span.mut', null, count) : null);
      const fixed = ['tour', 'set'].includes(figure.kind);
      put(el, fixed ? h('div.ai-chain-title', null, title) : h('button.ai-chain-title', { type: 'button', 'data-fb': 't', 'aria-expanded': String(mode !== 'closed'), onclick: () => set(mode === 'closed' ? 'list' : 'closed') }, title, icon('chevron', true)));
      if (mode !== 'closed') {
        el.append(...[figure.same ? h('p.mut', null, t('ai.fig.same')) : null, body()].filter(Boolean));
      }
      sync();
      if (focus) (el.querySelector(`[data-fb="${focus}"]`) || el.querySelector('.ai-chain-title')).focus({ preventScroll: true });
      if (el.isConnected) settleNames(el);
    }
    cards.set(el, { figure, paint, sync, open: () => { if (mode === 'closed') set('list'); } });
    paint();
    return el;
  }

  /* ---------- 一条回答的全部图 ---------- */

  /** 默认列出内容的那一张：问的对象所在的，其次是在画布上最多的。 */
  function choose(figures, scope) {
    const about = new Set(scope.map(bare)), value = figure => (figure.kind === 'call' ? 4 : 0) + (figure.nodes.some(id => about.has(bare(id))) ? 8 : 0) + figure.nodes.filter(onCanvas).length / (figure.nodes.length || 1);
    return [...figures].sort((a, b) => value(b) - value(a)).slice(0, DEF.figs);
  }
  /** 追踪这个函数时工程里一共有多少个任务会到它；比图里的多时返回总数。 */
  function moreTasks(drawing, tools = []) {
    if (drawing.kind !== 'call' || !drawing.sink) return 0;
    const step = tools.findLast(tool => (tool.op || tool.name) === 'trace_upstream' && tool.ids?.length === 1 && tool.ids[0] === drawing.sink && tool.total);
    return step?.total > new Set(drawing.paths.map(path => path.ids[0])).size ? step.total : 0;
  }

  /** 直接调用它的一共几个，追踪它的那一步数过。 */
  const callersOf = (drawing, tools = []) => (drawing.kind === 'call' && drawing.sink ? tools.findLast(tool => (tool.op || tool.name) === 'trace_upstream' && tool.ids?.length === 1 && tool.ids[0] === drawing.sink && tool.callers)?.callers || 0 : 0);

  /** 把 message 的图画进 box，已有的换掉。scope 是这一问的对象，turn 用来记住展开状态。 */
  function render(box, message, { scope = [], turn = 0 } = {}) {
    const { drawings, steps } = drawingsOf(message), presentation = message.presentation?.steps?.length ? message.presentation : null;
    /** 读写在函数的哪一行：函数、变量、读还是写 → 行号。 */
    const lines = new Map((message.chains || []).flatMap(chain => (chain?.steps || []).slice(1).flatMap((step, i) => {
      const { id } = chain.steps[i];
      return step.at ? [[(isVar(step.id) ? [id, step.id, 'writers'] : [step.id, id, 'readers']).join('\n'), step.at]] : [];
    })));
    const figures = drawings.map(drawing => ({ ...drawing, scope, steps, sites: lines, tasks: moreTasks(drawing, message.tools), callers: callersOf(drawing, message.tools), key: overlayKey(drawing.nodes, drawing.edgeKeys) }));
    if (!figures.length && presentation) figures.push({ kind: 'tour', nodes: [], edgeKeys: [], scope, steps, key: 'tour' });
    // 查过还没提交的改动：结果是一组函数，没有可画的路径。指定了提交区间的不给，现在列出来的会是别的。
    const git = (message.tools || []).findLast(tool => tool.name === 'get_git_changes' && tool.count > 0 && !tool.query);
    if (git) figures.push({ kind: 'set', total: git.count, nodes: [], edgeKeys: [], scope, steps, key: 'changes' });
    box.querySelector(':scope > .figs')?.remove();
    if (!figures.length) return null;
    // 导览挂在经过它最多的那张图上；那张图先展开，「逐步看」才看得见。
    const stops = new Set((presentation?.steps || []).flatMap(step => step.nodeIds || [])), passed = figure => figure.nodes.filter(id => stops.has(id)).length;
    const host = presentation && [...figures].sort((a, b) => passed(b) - passed(a))[0];
    if (host) host.tour = presentation;
    const first = [...host ? [host] : choose(figures.filter(figure => figure.kind !== 'set'), scope), ...figures.filter(figure => figure.kind === 'set')];
    for (const figure of figures) {
      figure.first = first.includes(figure);
      figure.name = () => `${[titleOf(figure)].flat().map(part => part.textContent ?? part).join('')} ${countOf(figure)}`.trim();
    }
    return h('div.figs.ax', null, figures.map(figure => cardEl(figure, turn)));
  }

  const each = (run) => { for (const el of thread.querySelectorAll('.ai-chain-card')) { const card = cards.get(el); if (card) run(card); } };
  document.addEventListener('cg:ai-overlay-changed', () => { each(card => card.sync()); document.querySelectorAll('.low-win .mark').forEach(syncMark); });
  document.addEventListener('callgraph:langchange', () => each(card => card.paint()));
  onNames(keys => each(({ figure, paint }) => { if (figure.nodes.some(id => keys.has(id))) paint(); }));

  return {
    render,
    /** box 里和这一步查的是同一处的那张图。 */
    find(box, step) {
      const ids = step.ids || [], op = step.op || step.name;
      return [...box.querySelectorAll('.figs .ai-chain-card')].find((el) => {
        const { kind, nodes, tour } = cards.get(el).figure;
        if (op === 'present_logic') return Boolean(tour);
        if (op === 'get_git_changes') return kind === 'set';
        return (op === 'inspect_dataflow' ? kind !== 'call' : kind === 'call') && nodes.some(id => ids.includes(id));
      });
    },
    /** 收着就展开。 */
    open: el => cards.get(el).open(),
    /** 画布内容变了：哪些在画布上要重算。 */
    syncCanvas: () => each(card => card.sync()),
    /** 这条回答的图里全部编号，打开对话前一起问清名字。 */
    idsIn: message => unique((message.chains || []).flatMap(chain => (chain?.steps || []).map(step => step?.id)).filter(Boolean)),
  };
}
