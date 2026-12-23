/**
 * 对话正文：问题是标题，回答是它下面的文字，没有气泡。#aiMessages 的直接子元素就是一条条消息，最后一个是最新的回答。
 *
 * 发送后新问题滚到顶部，之后页面不自己滚动。较早的回答只留结论、没有查成的、改过画布的和没有答完的；
 * 点「展开」或跳到那一问就看到全文，最新的一条从不收。很长的对话里离得远的回答先占位，靠近时再填。
 */
import { t } from '../i18n.js';
import { DEF } from './ai-defaults.js';
import { h, iconButton, put } from './ai-dom.js';
import { questionScope, readableQuestion } from './ai-history.js';
import { icon } from './ai-icons.js';
import { settleNames } from './ai-names.js';
import { createPlaces } from './ai-places.js';
import { splitAnswer } from './ai-post.js';
import { namesEl } from './ai-refs.js';
import { codeRows } from './ai-source.js';

/** 离视野这么近的占位就填上。 */
const NEAR = '900px 0px';
/** 占位的高度：问候一样短的回答也有一行；结论每行约这么多字、每行这么高。 */
const LINE = 26, LEAD_CHARS = 24, SPARE = 70;

/**
 * root、wrap、outline、ruler：见 ai-places.js。
 * messages()：正在看的对话；threadId()；running(message)：这一问还在回答；live()：这个对话里正在写的回答 { box, log }，没有时为空。
 * answers、logs、post：正文、执行记录、其余部分。about(id)：名字和车型。
 * undone(message)：它改的画布已经撤销。act：{ edit(message), copy(text), openImage(image) }。marked()、popovers 同上。onSummary(message)：整理过的旧对话。
 */
export function createThread({ root, wrap, outline, ruler, messages, threadId, running, live, answers, logs, post, about, act, marked, undone, popovers }) {
  const boxes = new Map(); // 消息 → 元素
  const owners = new WeakMap(); // 元素 → 消息
  const proses = new WeakMap(); // 回答的元素 → 正文
  const opened = new Set(); // 哪个对话的第几问点开过全文
  let near = null;

  const turnOf = message => { const list = messages(); return list.slice(0, list.indexOf(message) + 1).filter(item => item.role === 'user').length; };
  const lastAnswer = () => { const last = messages().at(-1); return last?.role === 'assistant' ? last : null; };
  const isLast = message => messages().at(-1) === message;
  const questionBefore = (message) => { const list = messages(); return list.slice(0, list.indexOf(message)).findLast(item => item.role === 'user'); };
  const place = n => `${threadId()} ${n}`;

  /* ---------- 问题 ---------- */

  /** 随问题带入的对象，同名的几款车写一次名字。 */
  function subjects(message) {
    const sent = message.sentContext || [], nodes = sent.length ? sent.filter(item => (item.kind ? item.kind === 'node' : ['fn', 'var'].includes(item.icon)) && item.id).map(item => item.id) : questionScope(message).filter(id => id.includes('::'));
    const others = sent.filter(item => !nodes.includes(item.id));
    return { key: JSON.stringify([nodes, others.map(item => item.id || item.name)]), nodes, others };
  }
  function meta(message, heading, command) {
    const list = messages(), i = list.indexOf(message), before = list.slice(0, i).findLast(item => item.role === 'user'), { key, nodes, others } = subjects(message), items = nodes.map(about);
    // 和上一问相同、或问题里已经写明名字和车型的，不再写一遍。
    const said = items.every(item => heading.includes(item.name) && (!item.tag || heading.includes(item.tag))) && others.every(item => heading.includes(item.name));
    const same = before && subjects(before).key === key;
    return [command ? h('span.mono.mut', null, command) : null,
      (items.length || others.length) && !said && !same ? h('span.about', null, h('span.mut', null, t('ai.ask.about')), [...Map.groupBy(items, item => item.name).values()].map(group => h('span.one', null, namesEl(group, { max: 34 }))),
        others.map(item => h('span.one', { title: item.id || null }, icon(item.icon || 'file', true), item.tag ? h('span.tag', null, item.tag) : null, h('span.mono', null, item.name)))) : null,
      (message.attachedFiles || []).map(file => fileEl(file)),
      (message.attachedImages || []).map(image => h('button.att', { type: 'button', title: t('ai.enlarge', { name: image.label || t('ai.image') }), onclick: () => act.openImage(image) }, h('img', { src: image.dataUrl, alt: image.label || t('ai.sentImage') }))),
      message.imageCount && !message.attachedImages?.length ? h('span.mut.att', null, icon('image', true), t('ai.ask.images', { n: message.imageCount })) : null].flat().filter(Boolean);
  }
  /** 随问题附加的文件，点开看当时发出去的那几行。 */
  function fileEl(file) {
    const from = file.startLine || 1, lines = String(file.content || '').split('\n'), range = file.endLine ? t('ai.res.lines', { a: from, b: file.endLine }) : '';
    let box = null;
    const el = h('button.tx.ai-msg-att-file', { type: 'button', title: file.name, 'aria-expanded': 'false', disabled: !file.content, onclick: () => {
      if (box) { box.remove(); box = null; } else {
        box = h('div.ex', { role: 'group', 'aria-label': file.name }, h('div.exh', null, h('span.el', null, file.name), h('span.mut.num', null, range)), h('div.exc', { tabindex: 0 }, codeRows({ from, lines })));
        el.closest('.meta').after(box);
      }
      el.setAttribute('aria-expanded', String(Boolean(box)));
      places.changed();
    } }, icon('text', true), file.name, range ? h('span.mut', null, range) : null);
    return el;
  }
  function questionEl(message) {
    const n = turnOf(message), { command, text, quote } = readableQuestion(message), extras = meta(message, text, command);
    const el = h('div.ai-msg.user', { 'data-turn': n, role: 'article', 'aria-label': t('ai.place.nth', { n }) }, h('h2.q', null, text), quote ? h('blockquote.qt', { title: quote }, quote) : null, extras.length ? h('div.meta', null, extras) : null,
      h('div.qa', null, iconButton('edit', t('ai.ask.edit'), () => act.edit(message)), iconButton('copy', t('ai.ask.copy'), () => act.copy(message.show || message.text))));
    boxes.set(message, el);
    owners.set(el, message);
    return el;
  }

  /* ---------- 回答 ---------- */

  const emptyAnswer = n => h('div.ai-msg.assistant', { 'data-turn': n, role: 'article', 'aria-label': t('ai.place.answer', { n }) }, h('div.ai-msg-text'));

  /** 结论下面的两格：没有查成的，画布改动的回执。 */
  function aside(box, message, { text, log, running: live = false }) {
    const doubts = logs.doubtsEl(message, () => { log?.toggle(true); log?.el.scrollIntoView({ block: 'nearest' }); }, { live });
    const prose = proses.get(box);
    if (prose && text) { prose.aside(doubts, post.changeEl(message, { running: live })); return; }
    box.querySelector(':scope > .ai-caveat')?.remove();
    if (doubts) (box.querySelector(':scope > .ai-log') || box.querySelector(':scope > .ai-msg-text')).after(doubts);
  }

  function fill(box, message) {
    const answer = splitAnswer(message), text = h('div.ai-msg-text'), prose = answers.write(text, questionBefore(message), message);
    box.classList.remove('lazy');
    box.style.minHeight = '';
    box.classList.toggle('error', Boolean(message.error));
    box.classList.toggle('partial', Boolean(message.partial));
    proses.set(box, prose);
    put(box, text);
    prose.set(answer.text);
    const log = logs.show(box, message);
    if (log) box.prepend(log.el);
    aside(box, message, { ...answer, log });
    post.render(box, message, answer);
    fold(box, message);
  }

  /** 结论以外还有几段：标题不算，图算。 */
  function furtherBlocks(box) {
    const blocks = [...box.querySelector('.ai-msg-text').children].filter(el => !el.matches('.dup, h3, h4, .ai-caveat, .ai-change, .ex'));
    // 收起时留下的是第一段和它前面的标题。
    for (const el of box.querySelectorAll('.ai-msg-text > [data-keep]')) el.removeAttribute('data-keep');
    for (let el = blocks[0]; el; el = el.previousElementSibling) if (!el.matches('.ai-caveat, .ai-change')) el.setAttribute('data-keep', '');
    return blocks.length - 1 + box.querySelectorAll('.figs .ai-chain-card').length;
  }
  function fold(box, message) {
    const key = place(box.dataset.turn), old = box.querySelector(':scope > .unfold'), focused = old && old === document.activeElement;
    old?.remove();
    const able = !isLast(message) && !running(message) && message.text && !message.questionOptions && furtherBlocks(box) >= DEF.older, on = able && !opened.has(key);
    const short = box.classList.contains('brief');
    box.classList.toggle('brief', Boolean(on));
    if (short && !on) settleNames(box); // 收着的部分没有宽度，名字现在才量得出
    if (!able) return;
    const button = h('button.tx.unfold', { type: 'button', 'aria-expanded': String(!on), onclick: () => {
      const y = button.getBoundingClientRect().top;
      if (on) opened.add(key); else opened.delete(key);
      fold(box, message);
      // 收起时按钮留在原处，读者不会被带到别的地方。
      if (!on) root.scrollTop += box.querySelector(':scope > .unfold').getBoundingClientRect().top - y;
      places.changed();
    } }, t(on ? 'ai.older.open' : 'ai.older.close'), icon(on ? 'chevron' : 'up', true));
    box.append(button);
    if (focused) button.focus({ preventScroll: true });
  }

  const estimate = (message) => {
    const length = Math.min(splitAnswer(message).text.length, DEF.lead * 2), per = Math.max(8, (root.clientWidth || 400) / 16 - 2);
    return Math.round(SPARE + Math.ceil(length / Math.max(per, LEAD_CHARS / 2)) * LINE);
  };
  /** 做会改变高度的事：视野上方的内容变高变矮时，眼前的文字留在原处。 */
  function hold(change) {
    const { top } = root.getBoundingClientRect(), seen = root.clientHeight && [...root.children].find(el => el.getBoundingClientRect().bottom > top), y = seen && seen.getBoundingClientRect().top;
    change();
    if (seen?.isConnected) root.scrollTop += seen.getBoundingClientRect().top - y;
  }
  function mount(box) {
    if (!box?.classList.contains('lazy')) return;
    near?.unobserve(box);
    hold(() => { fill(box, owners.get(box)); answers.layout(); });
    places.changed();
  }
  function answerEl(message, lazy) {
    const box = emptyAnswer(turnOf(message));
    boxes.set(message, box);
    owners.set(box, message);
    if (lazy) {
      box.classList.add('lazy');
      box.style.minHeight = `${estimate(message)}px`;
      near.observe(box);
    } else fill(box, message);
    return box;
  }
  function summaryEl(message) {
    const text = String(message.text || '').replace(/^\[[^\]]*\]\s*/, ''), body = h('pre', { hidden: true }, text);
    const toggle = h('button.tx', { type: 'button', 'aria-expanded': 'false', onclick: () => { body.hidden = !body.hidden; toggle.textContent = t(body.hidden ? 'ai.summary.open' : 'ai.prose.fewer'); toggle.setAttribute('aria-expanded', String(!body.hidden)); places.changed(); } }, t('ai.summary.open'));
    return h('div.ai-summary', null, h('div.r', null, icon('compact', true), h('span.grow', null, t('ai.summary.title')), toggle), body);
  }

  /* ---------- 哪一问 ---------- */

  function turns() {
    const list = messages(), out = [];
    for (const message of list) {
      if (message.role === 'user') out.push({ n: out.length + 1, text: readableQuestion(message).text.replace(/\s+/g, ' ').trim(), state: running(message) ? 'run' : '' });
      else if (out.length && out.at(-1).state !== 'run') out.at(-1).state = message.error ? 'bad' : message.changeset && !undone(message) ? 'edit' : '';
    }
    return out;
  }
  /** 把第 n 问的回答备好、展开，再滚过去或去里面找东西。 */
  function reach(n) {
    for (const box of root.querySelectorAll('.ai-msg.assistant.lazy')) if (Math.abs(Number(box.dataset.turn) - n) < 2) mount(box);
    for (const box of root.querySelectorAll(`:scope > .ai-msg.assistant.brief[data-turn="${n}"]`)) { opened.add(place(n)); fold(box, owners.get(box)); }
  }
  const places = createPlaces({
    root, wrap, outline, ruler, turns, marked, popovers, fit: size,
    waiting: () => root.lastElementChild?.querySelector(':scope > .post :is(section.box, .ai-question-opts button:not(:disabled))'),
    reach,
  });

  /** 最新一问总能滚到顶部：最后一条回答至少占满剩下的高度。 */
  function size() {
    for (const el of root.querySelectorAll(':scope > .last')) el.classList.remove('last');
    const box = root.lastElementChild;
    if (!box?.matches('.ai-msg.assistant')) return;
    const question = root.querySelector(`:scope > .ai-msg.user[data-turn="${box.dataset.turn}"]`);
    box.classList.add('last');
    root.style.setProperty('--rest', `${Math.max(0, root.clientHeight - (question?.offsetHeight || 0))}px`);
  }
  // 变宽变窄、输入区变高变矮以后，浏览器可能已经把滚动位置压到了底，放回原来读的地方。
  new ResizeObserver(() => {
    if (!root.clientWidth) return;
    size();
    places.restore(places.anchor);
  }).observe(root);

  return {
    turnOf, places, boxOf: message => boxes.get(message), messageOf: box => owners.get(box), isLast, questionBefore,
    /** 重画整个对话。keep：还是这个对话，留在原来读的地方；否则到最新一问。omitted：更早的有几条没有保存。没有消息时返回 false。 */
    show({ keep = false, omitted = 0 } = {}) {
      const list = messages(), was = keep ? places.anchor : null;
      near?.disconnect();
      near = new IntersectionObserver((entries) => { for (const { isIntersecting, target } of entries) if (isIntersecting) mount(target); }, { root, rootMargin: NEAR });
      boxes.clear();
      places.reset();
      if (!list.length) { root.replaceChildren(); return false; }
      const asked = list.filter(message => message.role === 'user').length;
      root.replaceChildren(...(omitted ? [h('p.ai-omitted', null, t('ai.omittedMessages', { n: omitted }))] : []), ...list.map(message => (message.isSummary ? summaryEl(message) : message.role === 'user' ? questionEl(message)
        : answerEl(message, turnOf(message) <= asked - DEF.mounted && !isLast(message)))));
      // 离开时没有停下的回答还是原来的元素，接着往下写。
      const run = live();
      if (run?.box) { root.append(run.box); answers.revive(run.box.querySelector('.ai-msg-text')); run.log.revive(); }
      places.refresh(); // 目录先画好，正文才是最后的宽度
      answers.layout();
      size();
      if (was) places.restore(was); else places.go(asked, { jump: true });
      return true;
    },
    /** 提了新问题：上一条回答收成结论，新问题滚到顶部。返回新回答的 { box, text }。 */
    begin(message) {
      const before = messages().findLast(item => item.role === 'assistant' && boxes.has(item));
      if (!root.querySelector(':scope > .ai-msg')) root.replaceChildren();
      const question = questionEl(message), box = emptyAnswer(turnOf(message));
      root.append(question, box);
      if (before && !boxes.get(before).classList.contains('lazy')) { post.render(boxes.get(before), before); fold(boxes.get(before), before); }
      size();
      places.refresh();
      places.go(turnOf(message), { jump: true });
      return { box, text: box.querySelector('.ai-msg-text') };
    },
    /** 读者正在看别的对话：第 n 问的回答先不放到页面上，打开那个对话时再接上。 */
    offstage(n) { const box = emptyAnswer(n); return { box, text: box.querySelector('.ai-msg-text') }; },
    /** 边答边显示时由宿主写正文，写完以后其余部分和重开历史一样画。 */
    adopt(box, message, prose) {
      if (prose) proses.set(box, prose);
      if (!message) return;
      boxes.set(message, box);
      owners.set(box, message);
    },
    aside,
    settle(box, message, answer) {
      box.classList.toggle('error', Boolean(message.error));
      box.classList.toggle('partial', Boolean(message.partial));
      post.render(box, message, answer);
      size();
      places.refresh();
    },
    /** 只有最新一条受影响的部分重画：能不能点的按钮、等不等确认。 */
    refreshLast() {
      const message = lastAnswer(), box = message && boxes.get(message);
      if (box && !box.classList.contains('lazy')) { post.render(box, message); places.changed(); }
    },
    reach, hold,
    /** 换了工程：展开过哪些不再有意义。 */
    forget() { opened.clear(); },
  };
}
