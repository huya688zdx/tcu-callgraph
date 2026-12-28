/**
 * 回答里除了正文以外的部分，顺序固定：
 * 结论下面是没有查成的（ai-log.js）和画布改动的回执；正文后面依次是没有保存的部分、等你确认的操作、
 * 画布检查、路径图、选择题、停在哪里或为什么没答完、依据。
 *
 * 有外框的只有要读者决定的三种：等确认、选择题、出错以后怎么办。已经做完的只写一行。
 * 边答边显示和重开历史走同一套数据、同一个画法。这里只画，做什么由宿主的 act 决定。
 */
import { getLang, t } from '../i18n.js';
import { DEF } from './ai-defaults.js';
import { h, iconButton, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { gitPicker } from './ai-git-picker.js';
import { namesEl, sourceEl } from './ai-refs.js';
import { isEdit, plainError, reasonsOf, stepOf, subjectOf, verbOf, waitsForYou } from './ai-steps.js';

const button = (label, onclick, { ic, kind = '', ...attrs } = {}) =>
  h('button.b.sml' + (kind && '.' + kind), { type: 'button', onclick, ...attrs }, ic ? icon(ic, true) : null, h('span', null, label));
const link = (label, onclick, attrs) => h('button.tx', { type: 'button', onclick, ...attrs }, label);
const unique = list => [...new Set(list)];

/** 几种语言里「已停止」那句固定的话。旧记录把它写在正文末尾，显示时去掉。 */
const STOPPED = /(?:^|\n\n)(?:已停止本次执行。|今回の実行を停止しました。|Stopped this turn\.)$/;
/**
 * 保存的回答分成读者看的正文和没答完的原因。出错时原因接在已经收到的正文后面，是最后一段。
 * → { text, error, stopped }
 */
export function splitAnswer(message) {
  const text = String(message.text || '');
  if (message.error) {
    const at = message.partial ? text.lastIndexOf('\n\n') : -1;
    return at < 0 ? { text: message.partial ? text : '', error: message.partial ? '' : text } : { text: text.slice(0, at), error: text.slice(at + 2) };
  }
  if (message.stopped || STOPPED.test(text)) return { text: text.replace(STOPPED, ''), stopped: true };
  return { text };
}

const EFFECTS = [['added', 'ai.res.added'], ['removed', 'ai.res.removed'], ['labels', 'ai.res.labels'], ['edges', 'ai.res.edges'], ['edgesRemoved', 'ai.res.edgesRemoved'], ['moved', 'ai.res.moved'], ['marks', 'ai.res.marks'], ['bookmarks', 'ai.res.bookmarks']];
/** 这条回答对画布改了什么：各步实际改动的合计，加入了哪些，哪些没有做成。 */
export function changesOf(message) {
  const steps = (message.tools || []).map(stepOf).filter(step => step.kind === 'tool' && isEdit(step)), total = {};
  for (const { effect = {} } of steps) for (const [key] of EFFECTS) if (effect[key]) total[key] = (total[key] || 0) + effect[key];
  return {
    total,
    // 旧记录没有逐项计数，当时的摘要就是全部依据。
    then: unique(steps.filter(step => step.old && step.outcome === 'edit').map(step => step.why)).filter(Boolean).join(t('ai.prose.comma')),
    ids: unique(steps.filter(step => step.effect?.added || step.effect?.moved || step.effect?.edges).flatMap(step => step.ids || [])),
    // 写进去时读者正在看历史画面。
    late: steps.some(step => step.reviewing),
    lost: steps.filter(step => ['fail', 'dup', 'none', 'some'].includes(step.outcome) && step.fixedBy === undefined),
  };
}
export const changeWords = total => EFFECTS.filter(([key]) => total[key]).map(([key, label]) => t(label, { n: total[key] })).join(t('ai.prose.comma'));

const waitingSteps = message => (message.tools || []).map(stepOf).filter(step => step.kind === 'tool' && waitsForYou(step));

/**
 * 各项由宿主给出：
 * about(id)：名字、车型、文件和行。view：{ isLast, question, messages, busy } 都以消息为参数。
 * undo：见 ai-undo.js。figure(box, message)：路径图。mark(ids, 元素)、isMarkedNow(ids)：标在画布上。
 * act：{ allow, fix, choose, goOn, retry, inspect, restore, again, readThese, copy, latest }。
 * history：{ at() 正在看历史画面, latest() 回到最新画面, timeline(改动编号) }。
 * popovers：弹层。onResize()：高度变了。
 */
export function createPost({ about, view, undo, figure, link: canvas, act, history, popovers, readSource, onResize }) {
  const opened = new Set(); // 展开了「是哪些」的改动
  const lists = new WeakMap(); // 一串名字 → 重画，车型标记晚到时用
  const drawn = new WeakMap(); // 回答元素 → 已经画好的路径图，重排后面的内容时留着用

  /** 一串名字：同名的写一次、前面几个车型。超出的收起来，点开全部写出。 */
  function nameList(ids) {
    const el = h('span.names');
    let whole = false;
    const paint = () => {
      const groups = [...Map.groupBy(ids.map(about), item => item.name).values()], cut = !whole && groups.length > DEF.names;
      put(el, (cut ? groups.slice(0, DEF.names - 1) : groups).map(group => h('span.one', null, namesEl(group, { max: 28 }))),
        cut ? link(t('ai.prose.allItems', { n: ids.length }), () => { whole = true; paint(); onResize(); }, { class: 'all' }) : null);
    };
    lists.set(el, paint);
    paint();
    return el;
  }

  /* ---------- 等你确认 ---------- */

  function waitingEl(message) {
    const steps = waitingSteps(message);
    if (!steps.length) return null;
    if (!view.isLast(message)) return h('p.note1', null, icon('lock', true), t('ai.wait.past'));
    const ids = unique(steps.flatMap(step => step.ids || [])), only = steps.every(step => step.name === 'add_to_canvas') && ids.length;
    const what = only ? t('ai.wait.add', { n: ids.length }) : unique(steps.map(step => [verbOf(step), step.ids?.length ? '' : subjectOf(step)].filter(Boolean).join(' '))).join(t('ai.prose.comma'));
    return h('section.box.edit', { 'data-wait': '' }, h('div.r1', null, icon('lock'), h('b.grow', null, t('ai.wait.title', { what }))),
      h('div.more', null, t('ai.wait.why'), ids.length ? [' ', nameList(ids)] : null),
      h('div.acts', null, button(only ? t('ai.wait.allowAdd', { n: ids.length }) : t('ai.wait.allow'), () => act.allow(message), { kind: 'edit', 'data-ai-redo': 'edit' }), h('span.mut', null, t('ai.wait.once'))));
  }

  /* ---------- 画布改动的回执 ---------- */

  function changeEl(message, { running = false } = {}) {
    const id = message.changeset?.id;
    if (!id) return null;
    const { state, error, reviewing } = undo.of(id), { total, then, ids, lost, late } = changesOf(message), off = state === 'undone', open = opened.has(id), past = history.at() && (off ? reviewing : late);
    const words = changeWords(total), marked = canvas.isMarked(ids), line = (kind, ...content) => h('p.more' + (kind && '.' + kind), null, content);
    const el = h('section.ai-change' + (off ? '.off' : ''), { 'aria-label': t('ai.change.label'), 'data-changeset': id, tabindex: -1 },
      h('div.r1', null, icon(off ? 'undo' : 'edit'), h('b.grow', null, off ? t('ai.change.undone') : words ? t('ai.change.title', { what: words }) : t('ai.change.plain'))),
      !words && then && !off ? line('', then) : null,
      open && !off ? h('div.more', null, nameList(ids), total.added > ids.length ? h('span.mut', null, ' ' + t('ai.change.alongside', { n: total.added - ids.length })) : null) : null,
      off ? null : lost.map(step => line('bad', icon('fail', true), h('span', null, t('ai.change.lost', { what: [verbOf(step), subjectOf(step)].filter(Boolean).join(' '), why: reasonsOf(step).map(reason => reason.text).filter(Boolean).join(' ') })))),
      state === 'asking' && !running ? line('', h('i.spin'), t('ai.change.asking')) : null,
      state === 'conflict' ? line('bad', icon('warn', true), h('span', null, t('ai.change.conflict'))) : null,
      state === 'expired' ? line('', t('ai.change.expired')) : null,
      past ? line('', t(off ? 'ai.undoWhileReviewing' : 'ai.change.past')) : null,
      state === 'ready' && error ? line('bad', icon('warn', true), h('span', null, t('ai.undoError', { error }))) : null,
      off && error ? line('bad', icon('warn', true), h('span', null, t('ai.undoRefreshError', { error }))) : null,
      off && !past ? null : h('div.acts', null,
        past ? button(t('ai.change.latest'), () => void history.latest(), { 'data-change': 'latest' }) : null, off ? null : [
        ['ready', 'busy'].includes(state) || running ? button(t(state === 'busy' ? 'ai.undoing' : 'ai.undo'), () => void undo.run(id), { kind: 'edit.ai-undo-btn', disabled: running || state === 'busy', 'data-change': 'undo' }) : null,
        ids.length ? link(t(marked ? 'ai.mark.unmark' : 'ai.mark.mark'), event => canvas.mark(ids, event.currentTarget), { 'data-change': 'mark', 'aria-pressed': String(marked) }) : null,
        ids.length ? link(t(open ? 'ai.prose.fewer' : 'ai.change.which'), () => { if (open) opened.delete(id); else opened.add(id); repaint(el); }, { 'aria-expanded': String(open), 'data-change': 'which' }) : null,
        ['expired', 'conflict'].includes(state) ? link(t('ai.change.timeline'), () => void history.timeline(id), { 'data-change': 'timeline' }) : null]));
    changes.set(el, { message, running });
    return el;
  }
  const changes = new WeakMap(); // 回执元素 → 参数，状态变了照样再画一次
  function repaint(el) {
    const { message, running } = changes.get(el), focused = el.contains(document.activeElement), focus = focused && document.activeElement.dataset.change, next = changeEl(message, { running });
    el.replaceWith(next);
    if (focused) (next.querySelector(`[data-change="${focus}"]`) || next.querySelector('button:not(:disabled)') || next).focus({ preventScroll: true });
    onResize();
  }

  /* ---------- 画布检查 ---------- */

  const healthEls = message => (message.healthReport?.issues || []).map((issue) => {
    const ids = issue.nodeIds || [], marked = ids.length > 0 && canvas.isMarked(ids);
    return h('section.done1', null, h('div.r1', null, icon('tag'), h('b.grow', null, issue.title || issue.id)), issue.detail ? h('div.more', null, issue.detail) : null, ids.length ? h('div.more', null, nameList(ids)) : null,
      h('div.acts', null, issue.fixPrompt && view.isLast(message) ? button(t('ai.fix'), () => act.fix(issue), { kind: 'edit', disabled: view.busy() }) : null,
        ids.length ? link(t(marked ? 'ai.mark.unmark' : 'ai.mark.mark'), event => canvas.mark(ids, event.currentTarget), { 'data-marks': JSON.stringify(ids), 'aria-pressed': String(marked) }) : null));
  });

  /* ---------- 选择题 ---------- */

  function optionsEl(message) {
    const options = message.questionOptions;
    if (!options) return null;
    const open = view.isLast(message) && !view.busy(), choose = (i) => { if (open && options[i]) act.choose(message, i); };
    return h('section.ai-question', null, open && message.gitRange ? gitPicker(message, act) : null,
      options.length ? h('div.ai-question-opts', { role: 'group', 'aria-label': t('ai.ask.label'), onkeydown: (event) => {
      const n = Number(event.key);
      if (!n || !options[n - 1] || event.ctrlKey || event.altKey || event.metaKey) return;
      event.preventDefault();
      choose(n - 1);
    } }, options.map((option, i) => {
      const chosen = message.questionSelected === i;
      return h('button.ai-q-opt' + (chosen ? '.chosen' : ''), { type: 'button', disabled: !open, 'aria-pressed': message.questionSelected === undefined ? null : String(chosen), onclick: () => choose(i) },
        chosen ? icon('check') : h('kbd', null, i + 1), h('span', null, h('b', null, option.label), option.description ? h('small', null, option.description) : null));
    })) : null, open && message.allowCustom !== false ? h('p.mut', null, t(options.length ? 'ai.ask.hint' : 'ai.questionCustom')) : null);
  }

  /* ---------- 停下、没答完 ---------- */

  const CAUSES = { changed: 'ai.fault.changed', unknown: 'ai.fault.unknown', safe: 'ai.fault.safe' };
  /** 能做什么取决于画布动过没有：确认没动过才能原样重试，否则先只读核对。 */
  function wayOut(message, primary) {
    const state = message.recovery?.state;
    if (!state) return [];
    const go = act.canRetry(message) ? button(t(message.recovery.mode === 'edit' ? 'ai.recovery.retryEdit' : 'ai.recovery.retry'), event => act.retry(message, event.currentTarget), { ic: 'redo', kind: primary, 'data-recovery': 'retry' })
      : button(t('ai.recovery.inspect'), event => act.inspect(message, event.currentTarget), { kind: primary, 'data-recovery': 'inspect' });
    return [go, button(t('ai.recovery.restore'), () => act.restore(message), { 'data-recovery': 'restore' })];
  }
  function stoppedEl(message, { text, stopped }) {
    if (!stopped) return null;
    return h('div.cutoff', null, icon('stop', true), h('b', null, t('ai.stop.here')),
      view.isLast(message) ? h('span.acts.ai-recovery', null, text ? button(t('ai.stop.goOn'), () => act.goOn(message)) : null, wayOut(message, '')) : null);
  }
  function errorEl(message, { text, error }) {
    if (!message.error) return null;
    const why = plainError(error, message.errorStatus) || t('ai.failed');
    if (!view.isLast(message)) return h('div.cutoff.fail', null, icon('fail', true), h('b', null, t(text ? 'ai.fault.broke' : 'ai.fault.none')), h('span', null, why));
    const state = message.recovery?.state, raw = h('pre.more.mono', { hidden: true }, error), changed = Boolean(message.changeset) || state === 'changed';
    return h('section.box.bad', { role: 'alert' }, h('div.r1', null, icon('warn'), h('div.grow', null, h('b', null, t(text ? 'ai.fault.broke' : 'ai.fault.none')), h('div', null, why),
      state || changed ? h('div.mut', null, t(CAUSES[changed ? 'changed' : state])) : null),
    error && error !== why ? link(t('ai.fault.raw'), (event) => { raw.hidden = !raw.hidden; event.currentTarget.setAttribute('aria-expanded', String(!raw.hidden)); onResize(); }, { 'aria-expanded': 'false' }) : null), raw,
    state ? h('div.acts.ai-recovery', null, wayOut(message, 'pri')) : null);
  }

  /* ---------- 依据 ---------- */

  /** 回答提到、但这个对话到这一问为止没有读过源码的函数。读过的没有存全时不下这个结论。 */
  function unread(box, message) {
    if (!message.readComplete) return [];
    const read = view.messages().slice(0, view.messages().indexOf(message) + 1).flatMap(item => item.evidence || []);
    const names = unique([...box.querySelectorAll('.ai-msg-text .sym[data-kind=fn]:not([data-many])')].filter(el => !el.closest('.ai-change, .ai-caveat, .ex')).map(el => el.dataset.aiSym));
    return names.map(about).filter(item => item.line && !read.some(part => part.file === item.file && part.startLine <= item.line && part.endLine >= item.line));
  }
  const excerpt = (item) => {
    const mark = h('span.chg1', { hidden: true }, icon('warn', true), t('ai.end.changed'));
    void readSource({ file: item.file, from: item.startLine, to: item.endLine }).then((now) => {
      mark.hidden = !now?.ok || item.traceVersion || now.lines.join('\n') === item.source.replace(/\n$/, '');
    }, () => {});
    return h('div.mrow', null, sourceEl({ one: { file: item.file, tag: about(item.file).tag } }, { line: item.startLine, end: item.endLine }), item.traceVersion ? h('span.mut', null, t('ai.fig.' + item.traceVersion)) : null, h('span.grow'), mark);
  };
  function sources(box, message, at) {
    const read = message.evidence || [], missed = unread(box, message);
    popovers.open(at, h('div.menu', null, read.length ? [h('div.hd', null, t('ai.end.read')), read.map(excerpt)] : null,
      missed.length ? [h('div.hd', null, t('ai.end.unread')), missed.slice(0, DEF.rows.keep).map(item => h('div.mrow', null, namesEl([item]))), missed.length > DEF.rows.keep ? h('div.mrow.mut', null, t('ai.end.total', { n: missed.length })) : null,
        h('div.mrow', null, button(t('ai.end.readThese'), () => { popovers.close(); act.readThese(missed); }, { disabled: view.busy() }))] : null), { host: box, label: t('ai.end.label') });
  }
  function endEl(box, message, { text }) {
    if (!text || message.questionOptions) return null;
    const words = h('button.tx.quiet', { type: 'button', 'aria-haspopup': 'dialog', 'data-end': 'sources', onclick: event => sources(box, message, event.currentTarget) });
    const el = h('div.end', null, words, h('span.acts', null, iconButton('copy', t('ai.end.copy'), () => act.copy(text)), view.isLast(message) ? iconButton('redo', t('ai.end.again'), () => act.again(message), { disabled: view.busy(), 'data-end': 'again' }) : null));
    /** 名字问清楚以后，没读过的有几个会变。 */
    el.paint = () => {
      const n = message.evidence?.length || 0, m = unread(box, message).length;
      words.hidden = !n && !m;
      const first = message.evidence?.[0];
      words.textContent = n ? t('ai.end.based', { n }) + (m ? t('ai.end.alsoUnread', { n: m }) : '') : t('ai.end.onlyUnread', { n: m });
      if (first) {
        const range = ':' + first.startLine + (first.endLine !== first.startLine ? '–' + first.endLine : '');
        words.title = message.evidence.map(item => item.file + ':' + item.startLine + '–' + item.endLine).join('\n');
        const file = first.file.split('/').at(-1);
        words.append(h('span.path', null, ' · ' + file + range));
      } else words.removeAttribute('title');
    };
    return el;
  }

  /* ---------- 一条回答 ---------- */

  const cutEl = message => (message.textOmitted ? h('p.note1', null, icon('part', true), t('ai.textOmitted', { n: message.textOmitted.toLocaleString(getLang()) })) : null);

  return {
    /** 正文后面的全部内容，重画时换掉旧的；路径图留着原来的。 */
    render(box, message, answer = splitAnswer(message)) {
      const focus = box.querySelector(':scope > .post')?.contains(document.activeElement);
      if (drawn.get(box)?.message !== message) drawn.set(box, { message, el: figure(box, message) });
      const end = endEl(box, message, answer);
      const post = h('div.post', null, cutEl(message), waitingEl(message), answer.text ? null : changeEl(message), healthEls(message), drawn.get(box).el, optionsEl(message), stoppedEl(message, answer), errorEl(message, answer), end);
      box.querySelector(':scope > .post')?.remove();
      box.append(post);
      end?.paint();
      if (focus) post.querySelector('button')?.focus({ preventScroll: true });
      return post;
    },
    changeEl,
    /** 有修改等着读者点头。 */
    waits: message => waitingSteps(message).length > 0,
    /** 某次改动的撤销状态变了，或标在画布上的变了。 */
    refresh(root, id) {
      for (const el of root.querySelectorAll('.ai-change')) if (!id || el.dataset.changeset === id) repaint(el);
      if (!id) for (const el of root.querySelectorAll('[data-marks]')) {
        const on = canvas.isMarked(JSON.parse(el.dataset.marks));
        el.setAttribute('aria-pressed', String(on));
        el.textContent = t(on ? 'ai.mark.unmark' : 'ai.mark.mark');
      }
    },
    /** 名字问清楚了：车型标记补上，没读过源码的重数。 */
    namesChanged(root) {
      for (const el of root.querySelectorAll('.names')) lists.get(el)?.();
      for (const el of root.querySelectorAll('.end')) el.paint?.();
    },
  };
}
