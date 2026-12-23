/**
 * 一条回答是怎样查出来的：始终一行，点开后每一步都在。执行中、刚答完和重开历史是同一套数据、同一个画法。
 *
 * 执行中这一行只换文字，高度不变，下面的内容不动。展开时只增加新行、只改变了的那几格：
 * 焦点、展开的详情和正在读的位置都留着。没成的原因写在同一组步骤的下面，等这一组都结束才出现。
 * 每一步怎样措辞见 ai-steps.js。
 */
import { t } from '../i18n.js';
import { DEF } from './ai-defaults.js';
import { h, iconButton, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { loosenNames, nameEl, settleNames } from './ai-names.js';
import { namesEl, sourceEl, symbolEl } from './ai-refs.js';
import { doubtsOf, isEdit, OUTCOME_ICONS, outcomeWord, progressOf, reasonsOf, resultOf, settledWords, stepOf, subjectOf, verbOf } from './ai-steps.js';

export const clock = seconds => (seconds < 60 ? t('ai.log.seconds', { n: seconds }) : t('ai.log.minutes', { m: Math.floor(seconds / 60), s: String(seconds % 60).padStart(2, '0') }));
/** 结果一栏至少留这么宽。执行中就按最后会写的长度分行，结束时不会突然变成两行，把下面的推走。 */
const RESULT_ROOM = { trace_upstream: 135, search_source: 140 }, RESULT_LEAST = 70;
/** 正在做什么，用几个字：顶栏放不下整句。 */
export function runWord({ tools, writing, thinkingLive }) {
  const steps = tools.filter(tool => tool.name && tool.name !== 'ask_user'), n = steps.length, busy = steps.filter(tool => tool.outcome === 'run').length;
  if (writing) return t('ai.run.writing');
  if (thinkingLive) return t('ai.log.thinking');
  return busy > 1 ? t('ai.run.atOnce', { n: busy }) : n ? t('ai.log.trackStep', { n }) : t('ai.log.waiting');
}
/** 过程里的一句话按原文显示，只去掉反引号和加粗的记号。 */
const plain = text => String(text).replace(/`+|\*\*/g, '');
const spinner = () => h('i.spin', { 'aria-hidden': 'true' });

/**
 * thread：消息的滚动容器。about(id)：名字和车型标记。keyOf(消息元素)：哪个对话的第几问，记住展开状态用。
 * hasMade(消息元素, 步骤, 去处)、showMade(...)：这一步的结果在下面有没有图或改动，点了带读者过去。
 * openCard(元素, 编号)：打开这个函数的卡片。say(文字)：读屏播报。onLine()：正在做的事换了。onResize()：内容高度变了。
 * retryStep(步骤, 说法)：只重做没查成的那一步。openCandidates(编号, 元素)：列出全部候选。topicOf(消息)：这一问和回答的文字。
 */
export function createLogs({ thread, about, onNames, keyOf, hasMade, showMade, openCard, say, onLine, onResize, retryStep, openCandidates, topicOf }) {
  const opened = new Map(); // 哪一问展开着
  const logs = new WeakMap(); // 元素 → 记录
  const itemsOf = ids => ids.map(about);

  /* ---------- 一步 ---------- */

  /** 对象：函数、文件或检索词。同名的几个写一次名字、几个标记。max：名字最多几个字符，0 为放得下就写全。 */
  function objectEls(step, max = 0) {
    const { ids = [], names = [], file, query, kinds } = step, out = [];
    if (ids.length > 4) out.push(h('span.el', { title: ids.join('\n') }, t('ai.log.many', { n: ids.length })));
    else for (const group of Map.groupBy(itemsOf(ids), item => item.name).values()) out.push(h('span.one', null, namesEl(group, { max })));
    if (file && !ids.length) out.push(sourceEl({ one: { file, tag: about(file).tag } }));
    if (query && !(ids.length === 1 && ids[0].endsWith('::' + query))) out.push(h('span.one.kwd', { title: query }, nameEl(query, { px: 12, max })));
    if (names.length > 1) out.push(h('span.mut', { title: names.join('\n') }, t('ai.log.andMore', { n: names.length })));
    if (kinds?.length) out.push(h('span.mut', null, kinds.map(kind => t('ai.kind.' + kind)).join(t('ai.prose.comma'))));
    return out;
  }
  const subsOf = (state, item) => (item.name === 'run_subagent' ? state.subagents.filter(sub => !sub.callId || sub.callId === item.callId) : []);
  /** 红色只给失败而且后面没有补上的；旧记录不知道补上没有，用中性色。 */
  const lost = step => step.outcome === 'fail' && step.fixedBy === undefined && !step.old;

  function resultEl(box, step, subs) {
    const { text, to } = resultOf(step, subs);
    if (!text || !to) return text;
    if (to === 'src') return sourceEl({ one: { file: step.file, tag: '' } }, { line: step.range[0], end: step.range[1], text });
    return hasMade(box, step, to) ? h('button.tx', { type: 'button', 'data-made': to, onclick: () => showMade(box, step, to) }, text) : text;
  }
  function details(step, subs) {
    const row = (key, ...value) => (value.flat().some(Boolean) ? [h('dt', null, t(key)), h('dd', null, value)] : []);
    const mono = list => list.map(text => h('div.mono', null, text));
    return h('div.det', null, h('dl', null,
      row('ai.det.object', mono(step.ids || [])), row('ai.det.input', mono(step.names?.length ? step.names : step.query ? [step.query] : [])),
      step.file ? row('ai.det.place', sourceEl({ one: { file: step.file, tag: about(step.file).tag } }, { line: step.range?.[0], end: step.range?.[1] })) : null,
      row('ai.det.reason', step.error), row('ai.det.result', step.summary),
      row('ai.det.told', typeof step.digest === 'string' && step.digest !== step.summary ? step.digest : ''),
      row('ai.det.tool', h('span.mono', null, step.name), step.ms === undefined ? null : h('span.mut', null, ' ' + (step.ms < 1000 ? `${step.ms} ms` : `${(step.ms / 1000).toFixed(1)} s`))),
      subs.flatMap(sub => row('ai.det.track', h('b', null, sub.title), sub.goal ? h('div', null, plain(sub.goal)) : null, sub.summary ? h('div.mut', null, plain(sub.summary)) : null))));
  }
  /** 分头调查的每一路：在查什么、第几步，结束后写完成还是失败。 */
  function trackRows(subs) {
    return subs.map((sub) => {
      const outcome = sub.running ? 'run' : sub.ok === false ? 'fail' : 'ok';
      return h('li.ai-subagent-card', { class: outcome }, h('div.row', null, h('span.ic', null, sub.running ? spinner() : icon(OUTCOME_ICONS[outcome])), h('span.vb', { title: sub.goal || null }, sub.title),
        h('span.ob.mut', null, sub.running && sub.now ? verbOf(sub.now) : ''),
        h('span.rs', null, sub.running ? t('ai.log.trackStep', { n: (sub.steps || 0) + 1 }) : sub.ok === false ? outcomeWord('fail') : t('ai.log.trackDone', { n: sub.steps || 0 }))));
    });
  }
  const reasonEl = ({ text, candidates = [], tail }) => h('p', null, text, candidates.map((id) => {
    const item = about(id);
    return h('button.vb1', { type: 'button', title: id, 'data-ai-sym': id, onclick: event => openCard(event.currentTarget, id) }, item.tag || item.file.split('/').pop() || item.name);
  }), tail);

  /* ---------- 一条回答的记录 ---------- */

  /**
   * state：{ tools（含 { note }、{ fallback }，执行中的步骤 outcome 为 run）, subagents, thinking, running, writing, status, startedAt, metrics, mode }。
   * 改了 state 就调用 update()，只画变了的。
   */
  function create(box, state) {
    const el = h('div.ai-log'), text = h('span.lt'), key = keyOf(box);
    const rows = new Map(), unfolded = new Set(); // 画出来的行，展开了详情的步骤
    let list = null, tick = 0, said = '', drawn = '', changed = false;
    const button = h('button.logh', { type: 'button', 'aria-expanded': 'false', onclick: () => toggle() }, text, icon('chevron', true));
    el.append(button);
    const isOpen = () => opened.get(key) ?? DEF.stepsOpen;
    /** 提问结束这一轮，不算一步。 */
    const tools = () => state.tools.filter(tool => tool.name !== 'ask_user');
    const elapsed = () => clock(Math.round((Date.now() - state.startedAt) / 1000));

    /** 那一行：执行中写正在做什么，做完写做了几步、多久。 */
    function line() {
      const done = tools().filter(tool => tool.name), n = done.length;
      if (!state.running) {
        const seconds = Math.round((state.metrics?.elapsedMs || 0) / 1000), edits = done.map(stepOf).some(step => isEdit(step) && step.outcome !== 'block');
        const words = n ? t(edits ? 'ai.log.did' : 'ai.log.looked', { n }) : t('ai.log.noSteps');
        drawn = '';
        // 放不下时后面的半句先省掉，展开都在。
        const after = settledWords(done.map(stepOf));
        text.classList.toggle('more1', after.length > 0);
        put(text, h('span', null, words + (seconds ? t('ai.prose.pause') + clock(seconds) : '')), after.map(part => h('span.aft', null, part)));
        return;
      }
      const active = done.filter(tool => tool.outcome === 'run'), [one] = active;
      const what = state.writing ? t(n ? 'ai.log.writing' : 'ai.log.writingOnly', { n })
        : state.thinkingLive ? t('ai.log.thinking')
          : one ? t('ai.log.step', { n, verb: verbOf(stepOf(one)) }) + (active.length > 1 ? t('ai.log.atOnce', { n: active.length }) : '')
            : state.status || (n ? t('ai.log.reading', { n }) : t('ai.log.waiting'));
      const alone = !state.writing && active.length === 1 ? one : null, split = alone?.name === 'run_subagent' ? resultOf(stepOf(one), subsOf(state, one)).text : '';
      // 思考时每秒更新几十次，字没变就不重画，转圈也不会从头开始。
      const next = JSON.stringify([what, alone?.callId, split, state.named, thread.clientWidth]);
      if (next === drawn) return;
      drawn = next;
      // 动作写全，对象按剩下的宽度取短写法。
      const object = alone && !split && objectEls(stepOf(one), Math.max(14, Math.floor((thread.clientWidth - 230) / 6.6))).slice(0, 1);
      put(text, spinner(), h('span.w', null, what), alone ? h('span.o', { inert: true }, split || object) : null,
        h('span.num.clk', { 'aria-hidden': 'true' }, elapsed()));
      settleNames(text);
      // 很窄时名字最短的写法也放不下：省掉「第几步」，对谁做更要紧。
      if (object && [...text.querySelectorAll('.o .nm')].some(name => name.scrollWidth > name.clientWidth + 1)) text.querySelector('.w').textContent = verbOf(stepOf(one));
      if (what !== said) { said = what; say(what); onLine(); }
    }

    /** 执行中、又没有展开时，那一行下面写两句：刚查到什么，哪一步没成。开始写回答就拿掉，不推动写好的文字。 */
    function nowLine(open) {
      const { found, failed } = state.running && !state.writing && !open ? progressOf(tools().map(stepOf)) : {}, value = JSON.stringify([found, failed]), old = el.querySelector(':scope > .nowl');
      if (!found && !failed) { if (old) { old.remove(); onResize(); } return; }
      if (old?.dataset.v === value) return;
      const next = h('div.nowl', { 'data-v': value }, found ? h('p', null, t('ai.log.found', { what: found })) : null, failed ? h('p', null, h('b', null, t(failed.n > 1 ? 'ai.log.missedMany' : 'ai.log.missed', { n: failed.n })), [failed.what, failed.why].filter(Boolean).join(t('ai.prose.pause'))) : null);
      if (old) old.replaceWith(next); else button.after(next);
      onResize();
    }

    function stepRow(key) {
      const li = h('li.ai-step', { 'data-call': key }, h('div.row', null, h('span.ic'), h('span.vb'), h('span.ob'), h('span.rs'),
        iconButton('chevron', t('ai.log.details'), () => { unfolded.has(key) ? unfolded.delete(key) : unfolded.add(key); update(); onResize(); }, { class: 'tog' })));
      return { li, parts: Object.fromEntries(['ic', 'vb', 'ob', 'rs'].map(name => [name, li.querySelector('.' + name)])), toggle: li.querySelector('.tog'), seen: {} };
    }
    /** 只有变了的格子才换内容。 */
    const cell = (row, name, value, build) => { if (row.seen[name] === value) return; row.seen[name] = value; changed = true; put(row.parts[name], build()); };
    function paintStep(row, item, step) {
      row.li.dataset.op = step.op || step.name;
      const subs = subsOf(state, item), { outcome } = step, open = unfolded.has(row.li.dataset.call), done = outcome !== 'run';
      row.li.className = `ai-step ${outcome}${outcome === 'block' ? ' blocked' : ''}${lost(step) ? ' lost' : ''}`;
      cell(row, 'ic', outcome, () => (done ? icon(OUTCOME_ICONS[outcome] || 'check') : spinner()));
      cell(row, 'vb', verbOf(step), () => verbOf(step));
      cell(row, 'ob', JSON.stringify([step.ids, step.query, step.file, state.named]), () => objectEls(step));
      const { text: result, to } = resultOf(step, subs);
      cell(row, 'rs', result + (to && to !== 'src' ? hasMade(box, step, to) : ''), () => resultEl(box, step, subs));
      row.toggle.style.visibility = done ? '' : 'hidden';
      row.toggle.setAttribute('aria-expanded', String(open));
      const tracks = JSON.stringify(subs);
      if (subs.length && row.seen.tracks !== tracks) {
        row.seen.tracks = tracks;
        row.li.querySelector('.sub')?.remove();
        row.li.querySelector('.row').after(h('ul.sub', null, trackRows(subs)));
      }
      if (open !== row.seen.open) {
        row.seen.open = open;
        row.li.querySelector(':scope > .det')?.remove();
        if (open) row.li.append(details(step, subs));
      }
    }
    function thinkRow(row) {
      const live = Boolean(state.thinkingLive), open = live || unfolded.has('think');
      row.li.className = 'ai-step thinking';
      cell(row, 'ic', 'think', () => icon('think'));
      cell(row, 'vb', t('ai.op.think'), () => t('ai.op.think'));
      cell(row, 'ob', open ? '' : state.thinking, () => (open ? '' : h('span.el.mut', null, state.thinking)));
      row.toggle.style.visibility = live ? 'hidden' : '';
      row.toggle.setAttribute('aria-expanded', String(open && !live));
      let whole = row.li.querySelector('.think');
      if (!open) { whole?.remove(); return; }
      if (!whole) row.li.append(whole = h('div.think'));
      whole.classList.toggle('live', live);
      // 思考内容只在末尾增长，接着写即可，不必每帧重排全文。
      const shown = whole.firstChild;
      if (shown?.nodeType === 3 && state.thinking.startsWith(shown.data)) { if (state.thinking.length > shown.length) shown.appendData(state.thinking.slice(shown.length)); } else whole.textContent = state.thinking;
      if (live) whole.scrollTop = whole.scrollHeight;
    }

    /** 展开的步骤。新行接在后面，已有的行按编号找到，只改变了的格子。 */
    function paintList() {
      const wanted = [], given = tools(), all = given.map(stepOf), groupOf = (step, i) => (step.kind === 'tool' ? `g${step.group ?? step.callId ?? i}` : `n${i}`);
      const rowFor = (key, make) => { if (!rows.has(key)) rows.set(key, make()); wanted.push(rows.get(key).li); return rows.get(key); };
      if (state.thinking) thinkRow(rowFor('think', () => stepRow('think')));
      let pending = [], group = null;
      const flush = () => {
        if (pending.length) {
          const row = rowFor('why' + group, () => ({ li: h('li.why'), seen: {} })), value = JSON.stringify([pending, state.named]);
          if (row.seen.value !== value) { row.seen.value = value; put(row.li, pending.map(reasonEl)); }
        }
        pending = [];
      };
      all.forEach((step, i) => {
        const mine = groupOf(step, i);
        if (mine !== group) { flush(); group = mine; }
        if (step.kind === 'note') { rowFor('n' + i, () => ({ li: h('li.note', null, plain(step.text)) })); return; }
        const key = step.callId || `s${i}`;
        if (step.kind === 'fallback') {
          const row = rowFor(key, () => stepRow(key));
          row.li.className = 'ai-step fallback';
          cell(row, 'ic', 'fallback', () => icon(OUTCOME_ICONS.fallback));
          cell(row, 'vb', 'fallback', () => outcomeWord('fallback'));
          cell(row, 'ob', step.text, () => h('span.said', null, step.text));
          row.toggle.style.visibility = 'hidden';
          return;
        }
        paintStep(rowFor(key, () => stepRow(key)), given[i], step);
        // 一组里还有没结束的，原因先不写，免得把下面的行往下推。
        if (!all.some((other, j) => groupOf(other, j) === mine && other.outcome === 'run')) pending.push(...reasonsOf(step, subsOf(state, given[i])));
      });
      flush();
      if (state.running && !state.writing && !state.thinkingLive && !all.some(step => step.outcome === 'run')) {
        const row = rowFor('wait', () => ({ li: h('li.ai-step.wait', null, h('div.row', null, h('span.ic', null, spinner()), h('span.mut'))) }));
        row.li.querySelector('.mut').textContent = state.status || t(all.length ? 'ai.log.sorting' : 'ai.log.waiting');
      }
      wanted.forEach((li, i) => { if (list.children[i] !== li) list.insertBefore(li, list.children[i] || null); });
      while (list.children.length > wanted.length) list.lastChild.remove();
      if (changed) fit();
    }
    /** 对象写不下时整个移到第二行用满宽度；结果始终在第一行右端，成一列。先全部量，再全部改。 */
    function fit() {
      if (!list?.isConnected || !list.clientWidth) return;
      changed = false;
      for (const row of list.querySelectorAll('.row.two')) row.classList.remove('two');
      loosenNames(list);
      const measured = [...list.querySelectorAll('.row')].map((row) => {
        const part = name => row.querySelector(':scope > .' + name), ob = part('ob');
        if (!ob?.firstChild || row.parentElement.matches('.thinking, .fallback')) return null;
        const result = Math.max(part('rs')?.offsetWidth || 0, RESULT_ROOM[row.parentElement.dataset.op] || RESULT_LEAST);
        const free = row.clientWidth - 24 - (part('vb')?.offsetWidth || 0) - 8 - result - 8 - (row.querySelector(':scope > .tog') ? 32 : 0);
        // 名字至少留出 24 个字符，车型标记不算在内；还放不下就用第二行。
        const need = [...ob.children].reduce((sum, child) => {
          const tags = child.querySelector('.tags')?.offsetWidth || 0, name = child.querySelector('.nm');
          return sum + tags + Math.min(child.offsetWidth - tags + (name ? name.scrollWidth - name.clientWidth : 0), 170) + 8;
        }, 0);
        return [row, need > free];
      });
      for (const item of measured) if (item) item[0].classList.toggle('two', item[1]);
      settleNames(list);
    }
    function foot() {
      const { metrics, mode } = state, parts = [mode ? t(mode === 'edit' ? 'ai.log.edit' : 'ai.log.read') : ''];
      if (metrics?.totalTokens) parts.push(`${metrics.estimated ? '~' : ''}${(metrics.totalTokens / 1000).toFixed(1)}k tokens`);
      if (metrics?.tokPerSec) parts.push(`${metrics.tokPerSec} tokens/s`);
      return parts.filter(Boolean).join(' · ');
    }
    function update() {
      line();
      const open = isOpen();
      button.setAttribute('aria-expanded', String(open));
      nowLine(open);
      if (!open) {
        if (list) { el.querySelector('.logf')?.remove(); list.remove(); list = null; rows.clear(); }
        return;
      }
      if (!list) el.append(list = h('ol.ai-steps', { 'aria-label': t('ai.log.title') }));
      paintList();
      const words = state.running ? '' : foot(), old = el.querySelector('.logf');
      if (words && !old) el.append(h('p.logf', null, words)); else if (words) old.textContent = words;
    }
    function toggle(open = !isOpen()) {
      opened.set(key, open);
      update();
      onResize();
    }
    function run() {
      // 每秒只换计时，由 finish 停下。
      if (state.running) tick = setInterval(() => { const at = text.querySelector('.clk'); if (at) at.textContent = elapsed(); }, 1000);
    }
    /** 换了语言：行都从头画。 */
    function redraw() {
      list?.remove();
      el.querySelector('.logf')?.remove();
      list = null;
      drawn = '';
      rows.clear();
      update();
    }
    const log = {
      el, state, update, redraw, fit, toggle,
      ids: () => [...state.tools.flatMap(tool => stepOf(tool)).flatMap(step => [...step.ids || [], ...step.candidates || [], ...(step.parts || []).flatMap(part => part.candidates || []), step.file]), ...state.subagents.flatMap(sub => sub.ids || [])].filter(Boolean),
      /** 名字问清楚了，或离开以后又放回页面。 */
      revive() { state.named = (state.named || 0) + 1; update(); fit(); },
      /** 执行结束：计时停下，图和改动都在了，结果一栏的链接这时才有去处。 */
      finish() { state.running = state.writing = state.thinkingLive = false; clearInterval(tick); update(); },
    };
    logs.set(el, log);
    run();
    update();
    return log;
  }

  /** 保存下来的一条回答的记录。没有查过、也不是新格式的回答没有这一行。 */
  function show(box, message) {
    if (message.isSummary || (!message.tools?.length && (message.questionOptions?.length || (!message.thinking && !message.metrics && !message.mode)))) return null;
    return create(box, { tools: message.tools || [], subagents: message.subagents || [], thinking: message.thinking || '', metrics: message.metrics, mode: message.mode || message.recovery?.mode || (message.readTurn ? 'read' : '') });
  }

  /** 句子里的名字和位置，和正文里一样能点。 */
  const partEl = (part) => {
    if (typeof part === 'string') return part;
    if (part.id) { const item = about(part.id); return symbolEl({ one: item, list: [item], count: 1 }, { plain: true, max: 30 }); }
    return part.file ? sourceEl({ one: { file: part.file, tag: '' } }, { line: part.line }) : h('code.pc', null, part.code);
  };
  /** 接着能做什么：只重做没查成的那一步，或看是哪几个候选。 */
  const actionEl = ({ retry, tag, list, n }) => (retry ? h('button.tx', { type: 'button', 'data-doubt': 'retry', onclick: () => retryStep(retry, tag || [verbOf(retry), subjectOf(retry)].filter(Boolean).join(' ')) }, t('ai.doubt.again', { what: tag || '' }).trim())
    : h('button.tx', { type: 'button', 'data-doubt': 'list', 'aria-haspopup': 'dialog', onclick: event => openCandidates(list, event.currentTarget) }, t('ai.doubt.see', { n })));
  /** 结论下面的一格：没有查成、没有读全、没有确认的。从不收起，也不放进过程里让读者去找。live：还在回答，先不给按钮。 */
  function doubtsEl(message, openLog, { live = false } = {}) {
    // 读者自己停下的，没查完的几路不算失败。
    const all = doubtsOf((message.tools || []).map(stepOf), (message.subagents || []).filter(sub => !message.stopped || sub.error), { receipt: Boolean(message.changeset), tagOf: id => about(id).tag, about: topicOf(message) });
    if (!all.length) return null;
    const rest = all.length - DEF.doubts;
    return h('div.ai-caveat' + (all[0].kind === 'fail' ? '.bad' : ''), { role: 'note', 'aria-label': t('ai.doubt.label') }, all.slice(0, DEF.doubts).map(({ kind, title, text, parts, action }) =>
      h('p', { class: kind }, icon({ fail: 'fail', old: 'fail', block: 'block', doubt: 'help' }[kind], true), h('span', null, h('b', null, title), ' ', parts ? parts.map(partEl) : text, action && !live ? [' ', actionEl(action)] : null))),
    rest > 0 ? h('p', null, h('button.tx', { type: 'button', onclick: openLog }, t('ai.doubt.more', { n: rest }))) : null);
  }

  const each = (run) => { for (const el of thread.querySelectorAll('.ai-log')) { const log = logs.get(el); if (log) run(log); } };
  document.addEventListener('callgraph:langchange', () => each(log => log.redraw()));
  onNames(keys => each((log) => { if (log.ids().some(id => keys.has(id))) log.revive(); }));

  return { create, show, doubtsEl, fit: () => each(log => log.fit()), idsIn: message => (message.tools || []).map(stepOf).flatMap(step => [...step.ids || [], ...step.candidates || [], step.file]).filter(Boolean) };
}
