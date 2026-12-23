/**
 * 点一个名字打开的卡片：是哪一个（同名的几款车都在，方块表示在不在画布上）、在哪个文件、什么周期、
 * 谁调用了它、它调用了谁、读写什么、源码；标在画布上、加到画布、带入提问都在下面。
 *
 * 几个同名而定不下来的，先列出来由读者选，不预先选中、也不给源码。换一款时位置、源码和画布上的标记一起换。
 */
import { t } from '../i18n.js';
import { DEF } from './ai-defaults.js';
import { h, iconButton, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { periodWords } from './ai-list-view.js';
import { breakable, settleNames } from './ai-names.js';
import { onCanvas, sourceEl, symbolEl } from './ai-refs.js';
import { codeRows } from './ai-source.js';

const baseOf = path => path.split('/').pop();
const mark = item => h('i.mk' + (item.kind === 'var' ? '.var' : '') + (onCanvas(item.id) ? '.on' : ''));
const where = item => t(onCanvas(item.id) ? 'ai.ref.onCanvas' : 'ai.ref.offCanvas');
const button = (label, onclick, { ic, kind = '', ...attrs } = {}) => h('button.b.sml' + (kind && '.' + kind), { type: 'button', onclick, ...attrs }, ic ? icon(ic, true) : null, h('span', null, label));

/**
 * popovers：弹层。twins(名字, 种类)：工程里同名的全部定义。
 * api：{ source(body), list(body) }。single()：是不是单窗。
 * act：{ mark(id, 元素) 标出或取消（单窗里换到画布上）, marked(id) 标着没有, add(id, 元素), attach(定义), attached(id), focusInput(), openList(种类, 定义, 元素), openSource(定义, 元素), compare(名字, 编号, 元素), copy(文字) }。
 */
export function createCards({ popovers, twins, api, single, act }) {
  let refresh = () => {}; // 打开着的那张重画
  const facts = new Map(); // 编号 → { source, counts, access } 正在取或取到的，换来换去不重复取；关掉就忘

  /** at：点的那个名字。found：{ one, list }，来自名册。返回打开了没有：再点一次是关。 */
  function open(at, found) {
    const host = at.closest('.ai-msg') || undefined, first = found.one || found.list[0], name = first.name, isFn = first.kind !== 'var';
    const all = () => { const list = twins(name, first.kind); return list.some(item => item.id === first.id) || !found.one ? (list.length ? list : found.list) : [found.one, ...list]; };
    const body = h('div.cbody');
    let current = found.one || null, alive = true;

    const get = (id, key, load) => {
      const entry = facts.get(id) || facts.set(id, {}).get(id);
      if (entry[key] === undefined) {
        entry[key] = null;
        load().then(value => value, error => ({ ok: false, error: error.message })).then((value) => { entry[key] = value; if (alive && current?.id === id) paint(); });
      }
      return entry[key];
    };

    function choose(item) {
      current = item;
      if (onCanvas(item.id) && !single() && !act.marked(item.id)) act.mark(item.id, at);
      paint();
      body.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
    }

    /* ---------- 关系，各带数目 ---------- */

    const RELATIONS = isFn ? [['callers', 'ai.fig.callers'], ['callees', 'ai.fig.callees'], ['uses', 'ai.card.uses']] : [['access', 'ai.fig.access']];
    function relationsEl() {
      const { id } = current, kinds = RELATIONS.map(([kind]) => kind);
      const quick = get(id, 'counts', () => api.list({ id, counts: kinds })), late = quick?.variablesPending ? get(id, 'late', () => api.list({ id, counts: kinds, waitVariables: true })) : null;
      const counts = { ...quick?.counts, ...late?.counts };
      return h('div.rel', { role: 'group', 'aria-label': t('ai.card.relations') }, RELATIONS.map(([kind, label]) => {
        const n = counts[kind], words = t(label);
        if (!n) return h('span.mut', null, words, ' ', quick && !quick.ok ? '–' : h('i.spin', { 'aria-label': t('ai.fig.loading') }));
        // 没有找到，但有几处不知道是谁：不说成没有。
        if (!n.total) return n.unknown ? h('button.tx', { type: 'button', 'data-rel': kind, onclick: () => relation(kind) }, words, h('span.mut', null, t('ai.card.unknown', { n: n.unknown }))) : h('span.mut', null, t('ai.card.none', { what: words }));
        return h('button.tx', { type: 'button', 'data-rel': kind, 'aria-haspopup': 'dialog', title: n.maybe ? t('ai.card.maybe', { n: n.maybe }) : null, onclick: () => relation(kind) }, words, h('span.mut.num', null, n.total));
      }));
    }
    function relation(kind) { const item = current; popovers.close(); act.openList(kind, item, at); }

    /* ---------- 源码；变量是谁写谁读 ---------- */

    function sourceBox() {
      const got = get(current.id, 'source', () => api.source({ id: current.id }));
      return h('div.cc', { tabindex: 0, role: 'region', 'aria-label': t('ai.source.label') }, !got ? h('p.mut', null, t('ai.source.loading')) : got.ok ? codeRows(got) : h('p.mut', null, t('ai.source.failed', { error: got.error || '' })));
    }
    function accessBox() {
      const got = get(current.id, 'access', () => api.list({ id: current.id, kind: 'access' }));
      const row = item => h('div.vr', null, h('span.role', null, t(item.write ? 'ai.fig.write' : 'ai.fig.read')), symbolEl({ one: item, list: [item] }, { plain: true, state: true, max: 22 }), h('span.wh', null, item.lines[0] ? sourceEl({ one: { file: item.file, tag: '' } }, { line: item.lines[0] }) : null));
      if (!got?.ok) return h('div.cc.acc', { tabindex: 0 }, h('p.mut', null, got ? t('ai.list.failed', { error: got.error || '' }) : t('ai.card.analysing')));
      const cut = got.total >= DEF.rows.from, { w, r } = DEF.access, items = got.items;
      return h('div.cc.acc', { tabindex: 0 }, (cut ? [...items.filter(item => item.write).slice(0, w), ...items.filter(item => !item.write).slice(0, r)] : items).map(row),
        !items.length ? h('p.mut', null, t('ai.list.empty')) : cut ? h('p.mut', null, t('ai.card.accessCut', { n: got.total })) : null);
    }

    /* ---------- 整张卡 ---------- */

    function actions() {
      if (!current) {
        return [isFn ? button(t('ai.card.compareTwo'), () => { popovers.close(); act.compare(name, all()[0].id, at); }, { ic: 'diff' }) : null,
          button(t('ai.card.attachAll'), () => { const list = all(); popovers.close(); for (const item of list) act.attach(item); act.focusInput(); }, { ic: 'bubble' })];
      }
      const item = current, live = act.marked(item.id);
      return [onCanvas(item.id) ? button(t(live ? 'ai.mark.unmark' : 'ai.mark.mark'), () => { if (single()) popovers.close(); act.mark(item.id, at); }, { ic: 'target', kind: live ? 'live' : '', 'aria-pressed': String(live), 'data-card': 'mark' })
        : button(t('ai.fig.add'), () => void act.add(item.id, at).then(() => { if (alive) paint(); }), { ic: 'add', 'data-card': 'add' }),
      button(t(act.attached(item.id) ? 'ai.menu.attached' : 'ai.card.attach'), () => { popovers.close(); act.attach(item); act.focusInput(); }, { ic: 'bubble', disabled: act.attached(item.id), 'data-card': 'attach' }),
      item.file && item.line ? h('button.tx', { type: 'button', 'data-card': 'source', onclick: () => { popovers.close(); act.openSource(item, at); } }, t('ai.card.larger')) : null,
      iconButton('copy', t('ai.card.copy'), () => act.copy(item.id.replace(/^var::/, '')))];
    }
    function paint() {
      const list = all(), kin = list.length > 1, held = body.contains(document.activeElement) && (document.activeElement.dataset.card || document.activeElement.dataset.rel || document.activeElement.dataset.id), top = body.querySelector('.cc')?.scrollTop;
      const periods = current && periodWords(current.periods, { full: true });
      put(body,
        current && kin ? h('div.vs', { role: 'group', 'aria-label': t('ai.card.sameName') }, list.map(item => h('button.vb1', { type: 'button', 'data-id': item.id, 'aria-pressed': String(item.id === current.id), title: `${item.file}${item.line ? `:${item.line}` : ''}\n${where(item)}`, onclick: () => choose(item) }, mark(item), item.tag || baseOf(item.file))), h('span.grow'),
          isFn ? button(t('ai.card.compare'), () => { const { id } = current; popovers.close(); act.compare(name, id, at); }, { ic: 'diff', title: t('ai.card.compareHint'), 'data-card': 'compare' }) : null) : null,
        h('div.ful', null, breakable(name), isFn ? '()' : ''),
        current ? h('div.cmeta', null, current.file ? h('span.mono.pth', null, `${current.file}${current.line ? `:${current.line}` : ''}`) : null, periods ? h('span', null, periods) : null, h('span', null, current.missing ? t('ai.card.missing') : where(current)))
          : h('div.cmeta', null, t(isFn ? 'ai.card.pickFn' : 'ai.card.pickVar', { n: list.length })),
        current ? null : h('div.pickl', { role: 'group' }, list.map(item => h('button.vr', { type: 'button', 'data-id': item.id, onclick: () => choose(item) }, mark(item), h('span.tag', null, item.tag || baseOf(item.file)), h('span.mono.pth', { title: item.file }, `${item.file.split('/').slice(-2).join('/')}${item.line ? `:${item.line}` : ''}`), h('span.wh', null, where(item))))),
        current && !current.missing ? [relationsEl(), isFn ? sourceBox() : accessBox()] : null,
        h('div.acts', null, actions()));
      if (top) body.querySelector('.cc')?.scrollTo(0, top);
      settleNames(body);
      if (held) (body.querySelector(`[data-card="${held}"], [data-rel="${held}"], [data-id="${CSS.escape(held)}"]`) || body.querySelector('button')).focus({ preventScroll: true });
      popovers.place();
    }

    const el = popovers.open(at, body, { host, roomy: true, label: name, onClose: () => { alive = false; refresh = () => {}; facts.clear(); } });
    if (!el) return false;
    el.classList.add('card');
    // 在画布上的顺手标出来；单窗里看不见画布，由读者点「在画布上标出」换过去。
    if (current && onCanvas(current.id) && !single() && !act.marked(current.id)) act.mark(current.id, at);
    refresh = paint;
    paint();
    (body.querySelector('[aria-pressed=true]') || body.querySelector('button'))?.focus({ preventScroll: true });
    return true;
  }
  document.addEventListener('cg:ai-overlay-changed', () => refresh());
  return { open, refresh: () => refresh() };
}
