/**
 * 输入区。输入框和底部的按钮只在页面里建一次，之后只改状态：输入法组字、光标和撤销历史从不被打断。
 *
 * 从上到下：一个放「需要决定的事」和反馈的位置；一行「接下来可以做什么」（画布上选中了东西就是对它的常用问题，
 * 否则是上一条回答建议的问题，两者不同时出现）；带入的对象和附件；输入框；权限、模型、用量、发送。
 * 画布上选中的只是提议，点「带入」才会随问题发送。会改画布的入口都先问一次，只对那一次有效。
 */
import { t } from '../i18n.js';
import { createAttachments, MAX_FILES, MAX_IMAGES, boxesOnCanvas, captureBox, captureView } from './ai-attachments.js';
import { chipLabels, chipName, createChip, describeChip, fitChips, groupChips, MAX_TAGS } from './ai-chips.js';
import { DEF } from './ai-defaults.js';
import { h, iconButton, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { createMenus } from './ai-menus.js';
import { roughWidth, settleNames } from './ai-names.js';
import { menuItem } from './ai-popover.js';
import { onCanvas } from './ai-refs.js';
import { captionOf, fromSaved, jobsFor, selectionKey, sentForm, shortSubject } from './ai-scope.js';
import { state } from './state.js';

const MAX_ATTACHED = 16;
/** 引用最多带这么多字。 */
const QUOTE_MAX = 600;
/** 反馈显示这么久就走；报错和要决定的留着。 */
const STAY = 8000;
const NARROW = 380, LOW = 480;
/** 附加项之间的关系，决定助手从哪个角度分析。 */
const INTENTS = { compare: 'ai.rel.compare', path: 'ai.rel.path', dataflow: 'ai.rel.dataflow', common_callers: 'ai.rel.common' };
const FOLLOW = '/bookmark';

const button = (label, onclick, { ic, kind = '', ...attrs } = {}) => h('button.b.sml' + (kind && '.' + kind), { type: 'button', onclick, ...attrs }, ic ? icon(ic, true) : null, h('span', null, label));

/**
 * panel：整个助手。popovers：弹层。answers：名字、车型标记和同名个数。commands()：/ 菜单里的命令。
 * host：
 *   running() 这个对话正在回答 | compacting() | ready() 工程和对话对得上 | configured() | listed(选中的) 空白页上已经写着它，这里不重复
 *   config() models() pickModel(id) pickEffort(level) efforts() settings()
 *   usage() usageBody() | restored() dropRestored() 出错后放回来的问题 | lastQuestion()
 *   followups() 上一条回答建议的问题 | send(文字, 选项) stop() | command(命令)
 *   search(文字, 每类几个) | locate(项) highlight(项, 是否) | openImage(图) | still(画) 输入区重画时正文停在原处 | attached() 带入的变了
 */
export function createComposer({ panel, popovers, answers, commands, host }) {
  const $ = id => document.getElementById(id);
  const input = $('aiPromptInput'), box = $('aiInputShell'), dock = box.parentElement;
  const noticeEl = $('aiNotice'), offerEl = $('aiSelectionRow'), nextEl = $('aiFollowups'), chipsEl = $('aiPinnedList'), menuEl = $('aiSlashMenu');
  const clipBtn = $('aiAttachShot'), readBtn = $('aiReadMode'), editBtn = $('aiAccessMode'), modelBtn = $('aiQuickModel'), useBtn = $('aiContextBadge'), stopBtn = $('aiStopChat'), sendBtn = $('aiSendChat');
  const imageInput = $('aiImageFileInput'), textInput = $('aiTextFileInput');

  const pinned = []; // 带入的对象，_pinned 的以后每一问都带
  const dismissed = new Set(); // 「不用提示这个」
  let candidate = null; // 画布上选中的
  let intent = '', mode = 'read', readDraft = null;
  let completion = null;
  const editLabel = job => job.edit ? job.label + ' · ' + t('ai.menu.edits') : job.label;
  const editMark = job => job.edit ? h('span.write', { 'aria-hidden': 'true' }, icon('edit', true)) : null;
  let message = null, timer = 0, queued = null; // 当前的提示；queued：等眼前这件事决定以后再说的
  const width = () => panel.clientWidth, low = () => panel.clientHeight < LOW;
  const attachments = createAttachments({ report: (text, bad) => notice(text, { bad, topic: 'files' }), onChange: () => { if (message?.topic === 'files' && !message.bad && !attachments.size) notice(null); renderChips(); renderFoot(); } });

  /* ---------- 名字和标记 ---------- */

  const idsOf = item => (item.kind === 'file' ? [item.containerKind === 'dir' ? '' : item.path] : describeChip(item).ids || []).filter(Boolean);
  const twins = items => Object.fromEntries(items.flatMap(idsOf).map((id) => { const { tag, name, file } = answers.about(id); return [id, { tag, count: answers.twins(id.includes('::') ? name : file || id) }]; }));
  const labelsOf = items => chipLabels(items, twins(items));
  const jobs = item => jobsFor(item, { twins: item.kind === 'node' ? answers.twins(item.name || describeChip(item).name) : 0 });
  const has = key => pinned.some(item => selectionKey(item) === key);
  const has2 = key => pinned.some(item => (item.kind === 'file' ? item.path : item.id) === key);

  /* ---------- 要决定的事和反馈，只有一个位置 ---------- */

  /**
   * text 是取文字的函数时，换语言会跟着变。acts：[{ label, run, kind }]，有按钮的留到读者决定。
   * after：眼前有事等着决定时排在它后面；和它是同一件事（topic 相同）时直接换掉。still()：轮到它时还要不要说。
   */
  function notice(text, { bad = false, ic = '', acts = null, kind = '', keep = false, topic = '', after = false, still = () => true } = {}) {
    if (after && message?.acts && message.topic !== topic) { queued = [text, { bad, ic, acts, kind, keep, topic, still }]; return; }
    clearTimeout(timer);
    if (!text && queued) { const next = queued; queued = message = null; if (next[1].still()) { notice(...next); return; } }
    message = text ? { text, bad, ic, acts, kind, topic } : null;
    renderNotice();
    if (message && !acts && !bad && !keep) { const mine = message; timer = setTimeout(() => { if (message === mine) notice(null); }, STAY); }
  }
  const say = value => (typeof value === 'function' ? value() : value);
  const renderNotice = () => host.still(paintNotice);
  function paintNotice() {
    const usage = host.usage(), typed = input.value.trim(), full = !message && usage.percent >= 90 && typed && !host.running() && !/^[/@]\S*$/.test(typed);
    const restored = !message && !full && host.restored()?.accessMode === 'read' ? { text: () => t('ai.recovery.readDraft'), ic: 'lock' } : null, now = message || restored, had = noticeEl.contains(document.activeElement);
    noticeEl.hidden = !now && !full;
    if (noticeEl.hidden) { put(noticeEl); if (had) input.focus({ preventScroll: true }); renderNext(); return; }
    const bad = full || now.bad, acts = full ? low() ? [{ label: t('ai.usage.options'), run: () => openUsage(useBtn) }] : [{ label: t('ai.usage.carry'), run: host.carry }, { label: t('ai.usage.compact'), run: host.compact }] : now.acts;
    noticeEl.className = 'notice' + (bad ? ' bad' : '') + (now?.kind ? ' ' + now.kind : '') + (full && low() ? ' low' : '');
    noticeEl.setAttribute('role', bad ? 'alert' : 'status');
    put(noticeEl, icon(full ? 'warn' : now.ic || (now.kind === 'edit' ? 'lock' : bad ? 'warn' : 'check'), true), h('span.grow', null, full ? t(low() ? 'ai.usage.nearLow' : 'ai.usage.near', { pct: usage.percent }) : say(now.text)),
      acts?.length ? h('span.na', null, acts.map(({ label, run, kind }) => button(say(label), () => { if (!full) notice(null); run?.(); }, { kind }))) : null,
      message && !message.acts ? iconButton('remove', t('ai.dismiss'), () => { notice(null); input.focus({ preventScroll: true }); }) : null);
    renderNext();
  }
  /** 会改画布的入口走同一道确认，只对这一次有效；已经允许改画布时直接做。 */
  function needEdit(what, go) {
    if (mode === 'edit' && !host.restored()) { go(); return; }
    if (host.restored()?.accessMode === 'read') {
      notice(() => t('ai.recovery.readDraft'));
      return;
    }
    // 确认只对点击时的画布、会话、上一条消息和草稿有效。
    const canvas = state.canvas, project = state.view?.projectId, thread = host.thread();
    const latest = thread.messages.at(-1), draft = input.value;
    const allow = () => {
      if (canvas !== state.canvas || project !== state.view?.projectId || thread !== host.thread() ||
          latest !== thread.messages.at(-1) || draft !== input.value || host.restored()?.accessMode === 'read') return;
      go();
    };
    notice(() => t('ai.once.ask', { what }), { kind: 'edit', acts: [{ label: () => t('ai.once.allow'), run: allow, kind: 'edit' }, { label: () => t('ai.once.no'), run: () => input.focus({ preventScroll: true }) }] });
    noticeEl.querySelector('.b')?.focus({ preventScroll: true });
  }

  /* ---------- 画布上选中的 ---------- */

  function runJob(job, item) {
    const go = () => {
      const clean = sentForm(item);
      void host.send(job.prompt, { context: { ...clean, items: [clean] }, show: `${job.label}${t('ai.prose.colon')}${shortSubject(item)}`, ...(job.edit ? { accessMode: 'edit' } : { readOnly: true }) });
    };
    if (job.edit) needEdit(job.label, go); else go();
  }
  const renderOffer = () => host.still(paintOffer);
  function paintOffer() {
    // 带入以后不再写名字，只留对它的常用问题；带入了几个就不替读者猜是问哪一个。
    const key = selectionKey(candidate), mine = has(key), on = key && !dismissed.has(key) && !(mine && pinned.length > 1) && !host.running() && !(low() && input.value);
    offerEl.hidden = !on || host.listed(candidate);
    if (!on) { put(offerEl); renderNext(); return; }
    const [label] = labelsOf([candidate]), list = jobs(candidate), w = width(), shown = list.slice(0, (w >= 600 ? 2 : w >= 400 ? 1 : 0) + (mine ? 1 : 0)), add = t('ai.offer.attach'), more = t(shown.length ? 'ai.offer.more' : 'ai.offer.ask');
    const used = 96 + roughWidth(more) + (w < NARROW ? 0 : roughWidth(add) + 5) + (label.tag ? roughWidth(label.tag) + 5 : 0) + shown.reduce((sum, job) => sum + roughWidth(job.label) + 12, 0);
    const name = chipName(label, Math.max(10, Math.floor((w - 30 - used) / 6.6) - 3));
    name.id = 'aiSelectionText';
    put(offerEl, mine ? null : h('button.sj', { type: 'button', id: 'aiPinSelection', title: `${captionOf(candidate)}\n${t(pinned.length >= MAX_ATTACHED ? 'ai.pin.limit' : 'ai.offer.hint', { n: MAX_ATTACHED })}`, 'aria-label': `${add} ${[label.tag, label.name].filter(Boolean).join(' ')}`, disabled: pinned.length >= MAX_ATTACHED, onclick: () => { attach(candidate); input.focus({ preventScroll: true }); } },
      h('span.add', null, add), label.tag ? h('span.tag', null, label.tag) : null, name), mine ? null : h('span.grow'),
    shown.map(job => h('button.tx', { type: 'button', title: editLabel(job), 'aria-label': editLabel(job), 'data-job': '', onclick: () => runJob(job, candidate) }, editMark(job), job.label)),
    h('button.tx', { type: 'button', id: 'aiSelectionQuestions', 'aria-haspopup': 'menu', onclick: (event) => {
      const item = candidate;
      popovers.open(event.currentTarget, h('div.menu', null, list.map(job => menuItem(job.icon, job.label, () => { popovers.close(); runJob(job, item); }, { edit: job.edit && t('ai.menu.edits'), desc: job.desc, 'data-job': '' }))), { menu: true, above: true, label: t('ai.offer.label') });
    } }, more, icon('up', true)), mine ? h('span.grow') : null,
    iconButton('remove', t('ai.offer.dismiss'), () => { dismissed.add(key); renderOffer(); input.focus({ preventScroll: true }); }, { id: 'aiClearSelection' }));
    settleNames(offerEl);
    renderNext();
  }

  /* ---------- 接着问 ---------- */

  function follow(option) {
    if (option.draft) {
      fill(option.draft);
      if (option.draft.startsWith(FOLLOW)) notice(() => t('ai.bookmarkEnter'));
      return;
    }
    const go = () => void host.send(option.prompt, { show: option.label, ...(option.edit ? { accessMode: 'edit' } : {}), ...(option.readOnly ? { readOnly: true } : {}) });
    if (option.edit) needEdit(option.label, go); else go();
  }
  /** 放得下几条写几条，其余收进「另 n 个」。有事等着决定、正在回答、正在提示别的时不出现。 */
  const renderNext = () => host.still(paintNext);
  function paintNext() {
    const list = host.running() || !noticeEl.hidden || !offerEl.hidden || (low() && input.value) ? [] : host.followups().slice(0, DEF.next);
    nextEl.hidden = !list.length;
    if (!list.length) { put(nextEl); return; }
    const links = list.map((option, i) => {
      const tab = !i && !input.value && !host.restored();
      return h('button.tx', { type: 'button', title: editLabel(option), 'aria-label': editLabel(option),
        'aria-keyshortcuts': tab ? 'Tab' : null, 'data-ai-dynamic': option.dynamic ? 'true' : null,
        onclick: () => follow(option) }, editMark(option), h('span.el', null, option.label),
        tab ? h('kbd', { 'aria-hidden': 'true' }) : null);
    });
    const count = h('span'), rest = h('button.tx.quiet', { type: 'button', 'aria-haspopup': 'menu', onclick: event => popovers.open(event.currentTarget, h('div.menu', null, list.slice(shown).map(option => menuItem('', option.label, () => { popovers.close(); follow(option); }, { edit: option.edit && t('ai.menu.edits') }))), { menu: true, above: true, label: t('ai.next.label') }) }, count, icon('up', true));
    const label = width() < 400 ? null : h('span.mut', null, t('ai.next.label'));
    put(nextEl, label, links, rest);
    count.textContent = t('ai.next.more', { n: list.length });
    // flex 已把几个问题一起压窄，测量时把标题被省略的那一段也算回去。
    const room = nextEl.clientWidth, gap = 14, more = rest.offsetWidth + gap;
    const wide = links.map(el => {
      const caption = el.querySelector('.el');
      return el.scrollWidth + Math.max(0, caption.scrollWidth - caption.clientWidth) + gap;
    });
    let shown = 0, used = label ? label.offsetWidth + gap : 0;
    while (shown < links.length && used + wide[shown] + (shown + 1 < links.length ? more : 0) <= room) used += wide[shown++];
    shown ||= 1;
    for (const el of links.slice(shown)) el.remove();
    rest.hidden = shown >= links.length;
    count.textContent = t('ai.next.more', { n: links.length - shown });
  }

  /* ---------- 带入的对象和附件 ---------- */

  const chips = new Map(); // 键 → createChip 的返回值
  function drop(items, { focus = false } = {}) {
    const at = allChips().indexOf(document.activeElement);
    for (const item of items) {
      const place = pinned.indexOf(item);
      if (place >= 0) { host.highlight(item, false); pinned.splice(place, 1); }
    }
    for (const item of items.filter(item => !pinned.includes(item) && (attachments.images.includes(item) || attachments.files.includes(item)))) attachments.remove(item);
    if (pinned.length < 2) intent = '';
    renderChips();
    renderOffer();
    renderFoot();
    // 焦点留在旁边那一格。
    if (focus) focusChip(Math.min(Math.max(at, 0), allChips().length - 1));
  }
  const allChips = () => [...chipsEl.querySelectorAll('.ai-pinned-chip .ai-chip-main')];
  function focusChip(index) {
    const button = allChips()[index];
    if (button?.closest('[hidden]')) host.still(() => paintChips(index));
    (button || input).focus({ preventScroll: true });
    syncFocus();
  }
  /** 整组只占一个 Tab 停靠点，左右键在格子之间移动。 */
  function syncFocus() {
    const buttons = allChips(), list = buttons.filter(main => !main.closest('[hidden]'));
    const current = list.find(main => main === document.activeElement) || list.find(main => main.tabIndex === 0) || list[0];
    for (const main of buttons) main.tabIndex = main === current ? 0 : -1;
  }
  const toggle = h('button.tx.all', { type: 'button', id: 'aiContextToggle', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', onclick: () => openList() });

  const renderChips = () => { host.still(paintChips); host.attached(); };
  function paintChips(reveal = allChips().indexOf(document.activeElement)) {
    const n = pinned.length + attachments.size;
    chipsEl.hidden = !n;
    if (!n) { for (const { element } of chips.values()) element.remove(); chips.clear(); put(chipsEl); return; }
    const narrow = width() < NARROW, room = Math.floor((chipsEl.clientWidth - 150 - (intent && !narrow ? 60 : 0)) / 6.6);
    // 标记先占位置，名字用剩下的：最前面一格再长，也要给「+n」留出地方。
    const maxOf = labels => Math.max(12, Math.min(44, room - labels.slice(0, MAX_TAGS).reduce((sum, label) => sum + (label.tag ? label.tag.length + 1 : 0), 0)));
    const cells = [
      ...groupChips(pinned, labelsOf(pinned), selectionKey).map(group => ({ ...group, pinned: group.items.every(item => item._pinned),
        title: [...group.items.map((item, i) => [captionOf(item), item.kind === 'node' && group.labels[i].name !== item.id ? item.id.replace(/^var::/, '') : ''].filter(Boolean).join('\n')), t(group.items.every(item => item._pinned) ? 'ai.chip.pinned' : 'ai.chip.once'), t('ai.chip.keys')].join('\n') })),
      ...attachments.images.map(image => ({ key: image.id, items: [image], labels: [{ icon: 'image', name: image.label }], image: image.dataUrl, title: `${image.label} (${image.width}×${image.height})` })),
      ...attachments.files.map(file => ({ key: file.id, items: [file], labels: [{ icon: 'text', name: file.name }], note: file.startLine === 1 && file.endLine >= file.lines.length ? '' : t('ai.res.lines', { a: file.startLine, b: file.endLine }), title: t('ai.fileLines', { name: file.name, n: file.lines.length }) })),
    ];
    const keys = new Set(cells.map(cell => cell.key));
    for (const [key, chip] of chips) if (!keys.has(key)) { chip.element.remove(); chips.delete(key); }
    const views = cells.map((cell) => {
      const now = () => chips.get(cell.key).cell;
      if (!chips.has(cell.key)) {
        chips.set(cell.key, createChip({
          onOpen: () => { const { items, image } = now(); if (image) host.openImage(items[0]); else if (items.length > 1 || items[0].lines) openList(); else void host.locate(items[0]); },
          onHover: on => { if (now().items[0].kind) for (const item of now().items) host.highlight(item, on); },
          onPin: () => { const { items } = now(), keep = !items.every(item => item._pinned); if (items[0].kind) { for (const item of items) item._pinned = keep; renderChips(); } },
          onRemove: () => drop(now().items, { focus: chips.get(cell.key).element.contains(document.activeElement) }),
        }));
      }
      const chip = chips.get(cell.key);
      chip.cell = cell;
      chip.update({ ...cell, max: maxOf(cell.labels), removeLabel: t('ai.pin.remove', { caption: cell.labels.map(label => [label.tag, label.name].filter(Boolean).join(' ')).join(t('ai.prose.comma')) }) });
      chip.element.hidden = false;
      return chip.element;
    });
    const want = intent && !narrow ? h('span.want', null, t(INTENTS[intent])) : null;
    views.forEach((el, i) => { if (chipsEl.children[i] !== el) chipsEl.insertBefore(el, chipsEl.children[i] || null); });
    while (chipsEl.children.length > views.length) chipsEl.lastChild.remove();
    chipsEl.append(...[want, toggle].filter(Boolean));
    settleNames(chipsEl);
    // 一次测量清单文字、数字和图标。固定或删除一项后，按新宽度重新判定能否全部显示。
    const list = h('span', null, t('ai.attached.list')), count = h('span', null, '+' + n), arrow = icon('up', true);
    toggle.hidden = n < 2 && !attachments.files.length;
    put(toggle, list, count, arrow);
    const style = getComputedStyle(chipsEl), gap = parseFloat(style.columnGap) || 0;
    const availableWidth = chipsEl.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const measure = el => el.getBoundingClientRect().width;
    const widths = views.map(measure);
    const buttonGap = parseFloat(getComputedStyle(toggle).columnGap) || 0;
    const tail = measure(toggle) + (want ? measure(want) + gap : 0);
    const more = tail - measure(list) - buttonGap;
    const labelled = tail - measure(count) - buttonGap;
    const iconOnly = more - measure(count) - buttonGap;
    const options = { width: availableWidth, gap, rows: narrow ? 2 : 1, more };
    // 能用清单图标容纳所有项就不折叠。只有确实有隐藏项时才给 +n 留位置。
    const fit = toggle.hidden ? widths.length : fitChips([...widths, iconOnly], options);
    let first = 0, end = Math.max(1, Math.min(views.length, fit));
    // 方向键按全部带入项的顺序移动。窄屏放不下时，移动可见范围，保持目标在屏幕上。
    while (reveal >= end && first < views.length - 1) {
      first++;
      const rest = [...widths.slice(first), more];
      end = Math.min(views.length, first + Math.max(1, fitChips(rest, options)));
    }
    let hidden = 0;
    views.forEach((el, i) => {
      el.hidden = i < first || i >= end;
      if (el.hidden) hidden += cells[i].items.length;
    });
    const compact = !toggle.hidden && !hidden && fitChips([...widths, labelled], options) <= widths.length;
    put(toggle, hidden ? '+' + hidden : compact ? null : list, arrow);
    toggle.title = t('ai.attached.all', { n });
    toggle.setAttribute('aria-label', toggle.title);
    syncFocus();
  }
  chipsEl.addEventListener('keydown', (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key], list = allChips(), at = list.indexOf(document.activeElement);
    if (!step || at < 0) return;
    event.preventDefault();
    focusChip((at + step + list.length) % list.length);
  });

  /** 带入一项。quiet：不提示；已经带入的不重复。 */
  function attach(selection, { keep = false, quiet = false } = {}) {
    const key = selectionKey(selection);
    if (!key) return false;
    if (has(key)) return true;
    if (pinned.length >= MAX_ATTACHED) { if (!quiet) notice(() => t('ai.pin.kept', { n: MAX_ATTACHED }), { bad: true }); return false; }
    // 共用一条线的几个分支留着，清单里可以换。
    pinned.push({ ...sentForm(selection), ...(selection.trunkBranches?.length > 1 ? { trunkBranches: selection.trunkBranches } : {}), ...(keep ? { _pinned: true } : {}) });
    renderChips();
    renderOffer();
    renderFoot();
    return true;
  }

  /* ---------- 带入的全部内容 ---------- */

  function openList() {
    const again = () => { popovers.close(); renderChips(); renderFoot(); if (toggle.isConnected && !toggle.hidden && !chipsEl.hidden) openList(); else input.focus({ preventScroll: true }); };
    const labels = labelsOf(pinned), room = Math.floor((Math.min(560, width() - 16) - 170) / 6.6), n = pinned.length + attachments.size;
    const row = (mark, name, detail, ...tools) => h('div.arow', null, mark, h('div.grow', null, h('div.an', null, name), detail), tools);
    const remove = item => iconButton('remove', t('ai.attached.remove'), () => { drop([item]); again(); });
    const objects = pinned.map((item, i) => {
      const label = labels[i], symbol = item.kind === 'node', place = symbol ? answers.about(item.id) : null, branches = item.trunkBranches;
      const name = branch => `${branch.fromName || branch.from?.split('::').pop() || ''} → ${branch.toName || branch.to?.split('::').pop() || ''}${branch.line ? ` :${branch.line}` : ''}`;
      const detail = branches ? h('label.dsc', null, t('ai.attached.shared'), ' ', h('select', { onchange: (event) => { const branch = branches[event.target.value]; Object.assign(item, sentForm(branch), { trunkBranches: branches }); renderChips(); } }, branches.map((branch, j) => h('option', { value: j, selected: branch.edgeKey === item.edgeKey }, name(branch)))))
        : h('div.dsc.el', { title: symbol ? item.id : null }, symbol ? (place.file ? place.file + (place.line ? `:${place.line}` : '') : t('ai.menu.global')) : item.kind === 'file' ? item.path : captionOf(item));
      return row(symbol ? h('i.mk' + (item.nodeKind === 'var' ? '.var' : '') + (onCanvas(item.id) ? '.on' : '')) : icon(label.icon, true), [label.tag ? h('span.tag', null, label.tag) : null, chipName(label, room)], detail,
        iconButton('pin', t(item._pinned ? 'ai.pin.lockedHint' : 'ai.pin.hint'), () => { item._pinned = !item._pinned; again(); }, { 'aria-pressed': String(Boolean(item._pinned)) }), remove(item));
    });
    const images = attachments.images.map(image => row(icon('image', true), h('span.el', null, image.label), h('div.dsc', null, `${image.width}×${image.height}`), remove(image)));
    const files = attachments.files.map((file) => {
      const field = (key, label) => h('input', { type: 'number', value: file[key], min: 1, max: file.lines.length, 'aria-label': t(label), onchange: () => {
        attachments.setRange(file, { startLine: from.value, endLine: to.value });
        from.value = file.startLine;
        to.value = file.endLine;
        renderChips();
        renderFoot();
      } }), from = field('startLine', 'ai.startLine'), to = field('endLine', 'ai.endLine');
      return row(icon('text', true), h('span.el', { title: file.name }, file.name), h('div.dsc.ai-att-range', null, file.saved ? t('ai.res.lines', { a: file.startLine, b: file.endLine }) : [t('ai.attached.lines'), ' ', from, ' – ', to, ' ', t('ai.linesTotal', { n: file.lines.length })]), remove(file));
    });
    popovers.open(toggle, h('div.alist', null, h('div.ah', null, h('b.grow', null, t('ai.attached.title', { n })), h('button.tx', { type: 'button', id: 'aiClearContext', onclick: () => { popovers.close(); clear(); input.focus({ preventScroll: true }); } }, t('ai.attached.clear'))),
      h('div.ab', null, objects, images, files),
      pinned.length > 1 || pinned.some(item => ['pair', 'dataflow'].includes(item.kind)) ? h('div.ar', { role: 'group', id: 'aiRelationBar', 'aria-label': t('ai.relationHint') }, h('span.mut', null, t('ai.attached.relation')), Object.entries(INTENTS).map(([key, label]) => h('button.pill', { type: 'button', 'data-relation': key, 'aria-pressed': String(intent === key), onclick: () => { intent = intent === key ? '' : key; again(); } }, t(label)))) : null,
      pinned.length ? h('p.dsc', null, t('ai.attached.pinHint')) : null), { above: true, wide: true, label: t('ai.attached.label') });
    settleNames(popovers.el);
  }
  function clear() {
    pinned.length = 0;
    intent = '';
    attachments.clear();
    renderChips();
    renderOffer();
    renderFoot();
  }

  /* ---------- 附加菜单 ---------- */

  function openAttach() {
    const boxes = boxesOnCanvas(candidate?.kind === 'file' ? candidate.path : '').slice(0, 8), chosen = new Set(), file = kind => () => { popovers.close(); kind.click(); };
    const go = button('', () => { popovers.close(); attachments.addImages(boxes.filter(entry => chosen.has(entry)).map(captureBox).map(shot => shot || {})); input.focus({ preventScroll: true }); }, { kind: 'pri', disabled: true });
    const count = () => { go.lastChild.textContent = t('ai.attach.boxes', { n: chosen.size }); go.disabled = !chosen.size; };
    count();
    const shot = () => { popovers.close(); const view = captureView(); if (view) attachments.addImages([view]); else notice(() => t('ai.captureEmpty'), { bad: true }); input.focus({ preventScroll: true }); };
    popovers.open(clipBtn, h('div.menu', null, menuItem('image', t('ai.attach.canvas'), shot, { disabled: !state.view?.nodes?.length }), menuItem('image', t('ai.importImage'), file(imageInput)), menuItem('text', t('ai.importFile'), file(textInput), { desc: t('ai.importRange') }),
      boxes.length ? [h('div.hd', null, t('ai.attach.pickBoxes', { n: MAX_IMAGES })), boxes.map(entry => h('button.mi', { type: 'button', role: 'menuitemcheckbox', 'aria-checked': 'false', title: entry.id, onclick: (event) => {
        if (chosen.has(entry)) chosen.delete(entry); else if (chosen.size < MAX_IMAGES) chosen.add(entry);
        event.currentTarget.setAttribute('aria-checked', String(chosen.has(entry)));
        count();
      } }, h('i.ckb', null, icon('check', true)), icon(entry.kind, true), h('span.grow.mono', null, entry.name))), h('div.mrow', null, go)] : null,
      h('div.hd', null, t('ai.attach.limits', { images: MAX_IMAGES, files: MAX_FILES }))), { menu: true, above: true, id: 'aiAttachMenu', label: t('ai.attach.label') });
  }

  /* ---------- 模型和用量 ---------- */

  function openModel() {
    const { model, reasoningEffort = 'default' } = host.config(), models = [...new Set([model, ...host.models()].filter(Boolean))], usage = host.usage();
    const pick = run => () => { popovers.close(true); run(); };
    popovers.open(modelBtn, h('div.menu', null, h('div.hd', null, t('ai.model')), models.map(id => menuItem('', id, pick(() => host.pickModel(id)), { on: id === model, 'data-model': id })), h('hr'),
      h('div.hd', null, t('ai.reasoning')), host.efforts().map(([level, label]) => menuItem('', label, pick(() => host.pickEffort(level)), { on: level === reasoningEffort, 'data-effort': level })), h('hr'),
      usage.used ? menuItem('', t('ai.usage.used', { pct: usage.percent }), () => { popovers.close(); openUsage(useBtn.hidden ? modelBtn : useBtn); }, { 'data-model': 'usage' }) : null,
      menuItem('', t('ai.configureModels'), () => { popovers.close(); host.settings(); }, { 'data-model': 'settings' })), { menu: true, above: true, label: t('ai.switchModel') });
  }
  const openUsage = at => popovers.open(at, host.usageBody(), { above: true, id: 'aiContextPopover', label: t('ai.usage.details') });

  /* ---------- 底部一行 ---------- */

  const renderFoot = () => host.still(paintFoot);
  function paintFoot() {
    const running = host.running(), typed = Boolean(input.value.trim()), usage = host.usage(), w = width(), narrow = w < NARROW, { model } = host.config(), configured = host.configured();
    const locked = host.restored()?.accessMode === 'read', edit = !locked && mode === 'edit', set = (el, text) => { if (el.textContent !== text) el.textContent = text; };
    dock.classList.toggle('editing', edit);
    input.placeholder = t(running ? 'ai.input.running' : narrow ? 'ai.input.short' : 'ai.input.hint');
    set(readBtn, t(narrow ? 'ai.mode.readShort' : 'ai.mode.read'));
    set(editBtn, t(narrow ? 'ai.mode.editShort' : 'ai.mode.edit'));
    readBtn.setAttribute('aria-pressed', String(!edit));
    editBtn.setAttribute('aria-pressed', String(edit));
    readBtn.disabled = !host.ready();
    editBtn.disabled = locked || !host.ready();
    readBtn.title = t('ai.mode.readHint');
    editBtn.title = t(locked ? 'ai.recovery.readDraft' : 'ai.mode.editHint');
    set(modelBtn.firstElementChild, configured ? model : t('ai.noModel'));
    modelBtn.title = configured ? t('ai.model.now', { name: model, effort: host.effort() }) : t('ai.modelMissingHint');
    modelBtn.setAttribute('aria-label', `${t('ai.model')} ${modelBtn.title}`);
    modelBtn.classList.toggle('bad', !configured);
    modelBtn.hidden = running && w < 560;
    const hot = usage.percent >= 90;
    useBtn.hidden = usage.percent < DEF.usage || (running && narrow);
    useBtn.className = 'use' + (hot ? ' hot' : ' warn');
    useBtn.style.setProperty('--u', `${Math.min(100, usage.percent)}%`);
    set(useBtn.lastElementChild, t(hot ? 'ai.usage.hot' : 'ai.usage.warm', { pct: usage.percent }));
    useBtn.title = t(hot ? 'ai.usage.hotHint' : 'ai.usage.warmHint');
    useBtn.setAttribute('aria-label', t('ai.usage.used', { pct: usage.percent }));
    stopBtn.hidden = !running;
    sendBtn.disabled = host.compacting();
    sendBtn.classList.toggle('empty', !typed);
    sendBtn.hidden = running && !typed;
    sendBtn.classList.toggle('steering', running);
    set(sendBtn.lastElementChild, running ? t('ai.steer') : '');
    sendBtn.title = t(running ? 'ai.steerHint' : 'ai.send.hint');
    sendBtn.setAttribute('aria-label', sendBtn.title);
  }
  function setMode(next) {
    if (mode === next) return;
    if (message?.kind === 'edit') notice(null);
    mode = next;
    renderFoot();
    host.say(t(mode === 'edit' ? 'ai.mode.edit' : 'ai.mode.read'));
  }

  /* ---------- 文字 ---------- */

  /** 把回答里的一段引用到问题前面，已经写好的字留着。 */
  function quote(text) {
    const cut = [...text.replace(/\n\s*\n/g, '\n')], lines = (cut.length > QUOTE_MAX ? cut.slice(0, QUOTE_MAX).join('') + '…' : cut.join('')).split('\n').map(line => `> ${line}`).join('\n');
    const [, before = '', rest = ''] = /^((?:>[^\n]*\n)*)\s*([^]*)$/.exec(input.value) || [];
    fill(`${before}${lines}\n\n${rest}`);
  }
  /** 放进输入框，光标在末尾。readOnly：原样发送时只读，改过就不算。 */
  function fill(text, { readOnly = false } = {}) {
    completion = null;
    input.value = text;
    readDraft = readOnly ? text : null;
    menus.close();
    input.focus({ preventScroll: true });
    input.setSelectionRange(text.length, text.length);
    changed();
  }
  function changed() { renderFoot(); renderNotice(); if (low()) renderOffer(); }

  // 仅接受当前可见的第一条建议。按 Tab 只填字，发送仍走与按钮完全相同的确认。
  function complete(event) {
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || input.value || nextEl.hidden ||
        !nextEl.querySelector('[aria-keyshortcuts="Tab"]') || host.running() || host.restored()) return;
    const option = host.followups()[0];
    if (!option) return;
    event.preventDefault();
    if (option.draft) return follow(option);
    fill(option.dynamic ? option.prompt : option.label, { readOnly: option.readOnly });
    completion = { option, value: input.value, thread: host.thread(), last: host.thread().messages.at(-1), canvas: state.canvas };
  }
  function submit() {
    if (completion && completion.value === input.value) {
      if (completion.thread !== host.thread() || completion.last !== host.thread().messages.at(-1) ||
          completion.canvas !== state.canvas || host.restored()) {
        completion = null;
        return;
      }
      return follow(completion.option);
    }
    void host.send();
  }

  const menus = createMenus({
    input, menu: menuEl, commands, search: host.search, about: answers.about, attached: has2,
    attach: item => attach(['fn', 'var'].includes(item.kind) ? { kind: 'node', id: item.id, name: item.name, nodeKind: item.kind, file: item.file, line: item.line } : { kind: 'file', path: item.file, label: item.name, containerKind: item.kind }),
    onCommand: host.command, onChange: changed,
  });
  input.addEventListener('input', () => {
    completion = null;
    if (message?.kind === 'edit') notice(null);
    readDraft = null;
    host.edited();
    menus.update();
    changed();
  });
  input.addEventListener('click', () => { if (menus.open) menus.update(); });
  input.addEventListener('keydown', (event) => {
    if (menus.key(event)) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab') return complete(event);
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit(); } else if (event.key === 'ArrowUp' && !input.value && host.lastQuestion()) { event.preventDefault(); fill(host.lastQuestion()); }
  });
  document.addEventListener('pointerdown', (event) => { if (menus.open && !dock.contains(event.target)) menus.close(); });

  const filesOf = data => [...data?.items || []].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
  panel.addEventListener('paste', (event) => {
    const images = filesOf(event.clipboardData).filter(file => file.type.startsWith('image/'));
    if (!images.length) return;
    event.preventDefault();
    void attachments.addFiles(images, t('ai.pastedImage'));
  });
  box.addEventListener('dragover', (event) => { if (event.dataTransfer?.types?.includes('Files')) { event.preventDefault(); box.classList.add('drop'); } });
  box.addEventListener('dragleave', () => box.classList.remove('drop'));
  box.addEventListener('drop', (event) => {
    box.classList.remove('drop');
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    void attachments.addFiles(event.dataTransfer.files);
  });
  // 点到边上也算点在输入框里。
  box.addEventListener('pointerdown', (event) => { if (event.target === box || event.target.matches('.foot, .grow')) { event.preventDefault(); input.focus(); } });
  for (const el of [imageInput, textInput]) el.addEventListener('change', () => { const list = [...el.files || []]; el.value = ''; void attachments.addFiles(list); });

  clipBtn.addEventListener('click', openAttach);
  readBtn.addEventListener('click', () => setMode('read'));
  editBtn.addEventListener('click', () => setMode(mode === 'edit' ? 'read' : 'edit'));
  modelBtn.addEventListener('click', () => { if (host.configured()) openModel(); else host.settings(); });
  useBtn.addEventListener('click', () => openUsage(useBtn));
  stopBtn.addEventListener('click', () => { host.stop(); input.focus({ preventScroll: true }); });
  sendBtn.addEventListener('click', () => { if (input.value.trim()) submit(); else input.focus({ preventScroll: true }); });

  function refresh() { renderFoot(); renderChips(); renderOffer(); renderNotice(); }
  let wide = 0;
  new ResizeObserver(() => { if (panel.clientWidth && panel.clientWidth !== wide) { wide = panel.clientWidth; refresh(); } }).observe(panel);
  answers.onNames(() => { if (pinned.length) renderChips(); if (candidate) renderOffer(); });
  document.addEventListener('callgraph:langchange', refresh);

  return {
    input, attachments, notice, needEdit, fill, quote, attach, clear, refresh, runJob, jobs,
    foot: renderFoot, next: renderNext,
    get mode() { return mode; },
    setMode, closeMenus: () => menus.close(),
    /** 逐字原样发送时要按只读发的草稿。 */
    get readDraft() { return readDraft; },
    get candidate() { return candidate; },
    /** 画布上选中的变了。explicit：读者明确要问它，之前关掉过也重新提示。paint：抽屉隐藏时可跳过渲染。 */
    select(selection, explicit = false, { paint = true } = {}) {
      const key = selectionKey(selection);
      if (explicit) dismissed.delete(key);
      const next = key ? selection : null;
      if (candidate === next) return;
      candidate = next;
      if (paint) renderOffer();
    },
    attachCandidate: () => candidate && attach(candidate),
    /** 随问题发送的对象；没有带入的返回 undefined，画布上选中的从不自动发送。 */
    context() {
      const items = pinned.map(sentForm);
      return items.length ? { ...items[0], items, ...(intent ? { relationIntent: intent } : {}) } : undefined;
    },
    labelsOf,
    /** 发出去以后：没有固定的拿掉。 */
    sent(context) {
      const keys = new Set((context?.items || []).map(selectionKey));
      if (!keys.size) return;
      drop(pinned.filter(item => !item._pinned && keys.has(selectionKey(item))));
    },
    /** 放回一次提问带的内容。 */
    bring(context) {
      for (const item of context?.items || []) attach(item, { quiet: true });
      intent = INTENTS[context?.relationIntent] ? context.relationIntent : '';
      renderChips();
    },
    bringSaved(items) { for (const item of items.map(fromSaved).filter(Boolean)) attach(item, { quiet: true }); },
    get pinned() { return pinned; },
    /** 换了工程：什么都不留。 */
    forget() { completion = null; dismissed.clear(); candidate = null; message = queued = null; readDraft = null; clear(); renderNotice(); },
  };
}
