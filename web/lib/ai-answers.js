/**
 * 对话里全部回答的正文，以及正文里能点的东西。
 *
 * 名册、短写法、就地展开的源码、在不在画布上都对整个对话生效，所以放在一处；
 * 一段正文怎样画见 ai-prose.js。这里不发消息、不改对话，也不移动画布以外的焦点。
 */
import { getLang, t } from '../i18n.js';
import { fitNames, forgetNames, learnNames, measureNames, settleNames } from './ai-names.js';
import { icon } from './ai-icons.js';
import { codeOf, createProse, keysIn } from './ai-prose.js';
import { copyFullNames, markCanvas, markLive, onCanvas, relabelRefs } from './ai-refs.js';
import { createSourcePeek } from './ai-source.js';
import { createSymbolBook, readRef } from './ai-symbols.js';
import { isMarked } from './ai-overlay.js';
import { api } from './api.js';
import { draw } from './render.js';
import { state } from './state.js';

/** 这一问的对象在哪些文件里。旧对话没有逐项记录，从当时的说明文字里取完整路径。 */
export function questionScope(question) {
  const ids = (question?.sentContext || []).map(item => item.id);
  const parts = [...ids, question?.selectionSummary].filter(Boolean).join('\n').split(/\s+|↔|->|→|[，、；：（）「」()"'`]/);
  return [...new Set(parts.filter(part => part.includes('/') || part.includes('::')))];
}

/** 服务端一次最多说明这么多。 */
const NAMES_PER_CALL = 60;
const covers = (part, file, line) => part.file === file && (line || part.startLine) >= part.startLine && (line || part.startLine) <= part.endLine;

/**
 * thread：消息的滚动容器，panel：整个助手。
 * messages()：正在看的对话的全部消息。
 * markSymbol(id, 点的位置)、markPath(overlay, 点的位置)：标在画布上，再点一次取消。
 * steady(做的事)：会改变高度的事放在里面做，眼前的文字留在原处。
 * report(取文字, 是否出错)：给读者的一句话。onGrow()：正文自己变高了。onPeek()：读者展开或收起了源码。onCanvasChange()：画布上的内容换了。onWidth()：正文宽度变了。
 */
export function createAnswers({ thread, panel, messages, markSymbol, markPath, report, steady = run => run(), onGrow, onPeek, onCanvasChange, onWidth }) {
  const proses = new WeakMap(); // 正文元素 → createProse
  const owners = new WeakMap(); // 正文元素 → 这条回答的消息，读过的源码记在上面

  /** 问服务端这些名字各有哪些定义。变量要等工程的变量分析，第一次先不等。 */
  async function describe(keys, waitVariables = false) {
    const projectId = state.view?.projectId, calls = [];
    for (let i = 0; i < keys.length; i += NAMES_PER_CALL) {
      const part = keys.slice(i, i + NAMES_PER_CALL);
      // 写了路径的文件只有一个，它和别的车型同名的标记在 labels 里。
      calls.push(api.aiDescribe(part.filter(key => key.includes('/') && !key.includes('::')), part, waitVariables));
    }
    const results = await Promise.all(calls), bad = results.find(result => !result?.ok || result.projectId !== projectId);
    if (bad !== undefined || projectId !== state.view?.projectId) throw new Error(bad?.error || 'project changed');
    const found = {};
    for (const { names = {}, labels = {} } of results) for (const [key, { count, candidates }] of Object.entries(names)) {
      found[key] = { count, list: candidates.map(item => ({ ...item, tag: item.tag || labels[item.id]?.tag || '' })) };
      learnNames(candidates.map(item => item.name));
    }
    return { found, rest: results.some(result => result.variablesPending) ? async open => (await describe(open, true)).found : null };
  }
  const book = createSymbolBook(keys => describe(keys));
  book.onAnswer((keys) => {
    steady(() => { for (const root of thread.querySelectorAll('.ai-msg-text')) proses.get(root)?.refresh(keys); });
    onGrow();
  });
  // 文件树里有全部函数名：短写法不会和没提到的函数写成一样。
  document.addEventListener('cg:tree-loaded', ({ detail: tree }) => {
    forgetNames();
    learnNames(() => {
      const names = [];
      const visit = (node) => { for (const fn of node.functions || []) names.push(fn.name); (node.children || []).forEach(visit); };
      visit(tree);
      return names;
    });
  });

  /* ---------- 源码 ---------- */

  const ownerOf = el => owners.get(el.closest('.ai-msg')?.querySelector('.ai-msg-text'));
  const peek = createSourcePeek({
    thread,
    /** 现在的源码；读不到时退回回答当时读到的那一段。 */
    async read({ file, from, to, line, at }) {
      const now = await api.aiSource({ file, from, to, line, language: getLang() });
      const then = now?.ok ? null : ownerOf(at)?.evidence?.find(part => covers(part, file, line));
      return then ? { ok: true, from: then.startLine, lines: then.source.split('\n'), total: then.endLine, excerpt: true } : now;
    },
    // 旧对话只留下部分摘录，不能断言没有读过。
    wasRead: (at, file, line) => (ownerOf(at)?.readComplete ? messages().some(message => message.evidence?.some(part => covers(part, file, line))) : null),
    openSymbol: markSymbol,
    onResize: onPeek,
  });

  /* ---------- 名字的宽度 ---------- */

  let width = 0;
  /** 面板打开、宽度变化或换了一批消息之后，名字按现在的宽度重取写法。 */
  function layout() {
    // 正文还是空的时候看执行记录，两者一样宽。
    const sample = thread.querySelector('.ai-msg.assistant:not(.error) > :is(.ai-msg-text:not(:empty), .ai-log)') || thread.querySelector('.ai-msg-text');
    const now = sample?.clientWidth;
    if (!now) return;
    if (!width) measureNames(sample);
    if (now === width) { settleNames(thread); return; }
    width = now;
    fitNames(thread, now);
    peek.fit();
    onWidth?.();
  }
  new ResizeObserver(() => { layout(); onGrow(); }).observe(thread);

  /* ---------- 点、指、复制 ---------- */

  /** 正文里写成 A → B → C 的路径，整条标在画布上。 */
  function toggleWay(button) {
    const key = button.dataset.overlayKey, [nodeIds, edgeKeys] = JSON.parse(key);
    markPath({ action: 'highlight', kind: 'path', key, nodeIds, edgeKeys, from: nodeIds[0], to: nodeIds.at(-1) }, button);
  }
  function syncWays() {
    for (const button of thread.querySelectorAll('.go')) {
      const on = isMarked(button.dataset.overlayKey);
      button.setAttribute('aria-pressed', String(on));
      button.closest('.way').classList.toggle('live', on);
      button.lastChild.textContent = t(on ? 'ai.mark.unmark' : 'ai.mark.mark');
      keepInside(button.closest('.way'));
    }
  }
  document.addEventListener('cg:ai-overlay-changed', () => { markLive(thread); syncWays(); });
  async function copyCode(button) {
    const copied = await navigator.clipboard.writeText(codeOf(button)).then(() => true, () => false);
    report(() => t(copied ? 'ai.prose.copied' : 'ai.prose.copyFailed'), !copied);
    if (!copied) return;
    button.replaceChildren(icon('check'));
    button.classList.add('done');
    setTimeout(() => { button.replaceChildren(icon('copy')); button.classList.remove('done'); }, 1500);
  }
  thread.addEventListener('click', (event) => {
    const button = event.target.closest?.('button');
    if (!button) return;
    if (button.matches('.src, .sym[data-many]')) peek.toggle(button);
    else if (button.matches('.sym')) markSymbol(button.dataset.aiSym, button);
    else if (button.matches('.go')) toggleWay(button);
    else if (button.matches('.cp')) void copyCode(button);
  });
  thread.addEventListener('copy', event => copyFullNames(event, panel));

  /** 指到正文里的函数时，画布上对应的节点描一圈，不移动镜头。 */
  function ring(id) {
    const now = state.aiHover?.fromText ? state.aiHover.nodeId : null;
    if (now === id) return;
    state.aiHover = id && { nodeId: id, fromText: true };
    draw({ geometryUnchanged: true });
  }
  /** 路径旁边浮着的按钮不出右边界；挤不下就放到这一行下面。 */
  function keepInside(way) {
    const go = way?.querySelector('.go');
    if (!go) return;
    go.style.translate = '';
    const over = go.getBoundingClientRect().right + 12 - thread.getBoundingClientRect().right;
    if (over > 0) go.style.translate = `${-Math.ceil(over)}px 22px`;
  }
  for (const [enter, leave] of [['mouseover', 'mouseout'], ['focusin', 'focusout']]) {
    thread.addEventListener(enter, (event) => {
      keepInside(event.target.closest?.('.way'));
      const id = event.target.closest?.('.sym')?.dataset.aiSym;
      if (id && onCanvas(id)) ring(id);
    });
    thread.addEventListener(leave, () => ring(null));
  }

  // 画布每次重绘都会通知；内容真的换了才更新方块。
  let nodes = null, count = 0;
  document.addEventListener('cg:canvas-selection', () => {
    if (state.view?.nodes === nodes && nodes?.length === count) return;
    nodes = state.view?.nodes;
    count = nodes?.length;
    markCanvas(thread);
    onCanvasChange?.();
  });
  document.addEventListener('callgraph:langchange', () => { relabelRefs(thread); syncWays(); });

  /** 完整编号 → { id, name, kind, tag, file, line }。还没问到的先按编号拆开；工程里没有这个函数时带 missing。 */
  function about(id) {
    const ref = readRef(id), asks = ref?.type === 'symbol' || (ref?.type === 'file' && id.includes('/')), found = asks ? book.find(ref) : null, isVar = id.startsWith('var::');
    if (asks) book.want([id]);
    if (found?.one) return found.one;
    const [file, name = file] = id.replace(/^(?:var|header)::/, '').split(/::(.*)/s);
    return { id, name, kind: isVar ? 'var' : 'fn', tag: '', file: /[/.]/.test(file) ? file : '', line: 0, missing: ref?.type === 'symbol' && found === null && !isVar };
  }

  return {
    /** 指着的名字要从页面上消失了。 */
    unring: () => ring(null),
    about,
    /** 工程里叫这个名字的有几个，还没问到时是 0。 */
    twins(name) {
      const ref = readRef(name);
      if (!ref) return 0;
      book.want([ref.keys.at(-1)]);
      return book.find({ type: 'name', keys: [ref.keys.at(-1)] })?.count || 0;
    },
    /** 等到这些编号都问清楚。 */
    known: ids => book.want(ids.flatMap(id => readRef(id)?.keys || [])),
    onNames: listener => book.onAnswer(keys => steady(() => listener(keys))),
    /** 在 root 里写一条回答。question 是它回答的那条消息，决定同名的函数指哪一个。 */
    write(root, question, message) {
      const prose = createProse(root, { book, scope: questionScope(question), onGrow });
      proses.set(root, prose);
      if (message) owners.set(root, message);
      return prose;
    },
    /** 回答写完、有了保存下来的消息。 */
    own: (root, message) => owners.set(root, message),
    /** 打开对话前先问清名字，第一眼看到的就是最终样子；问得太久就先画。ids：正文以外用到的编号。ahead：别的对话里的，只是提前打听。 */
    prepare: (texts, { ids = [], ahead = false, patience = 250 } = {}) =>
      Promise.race([book.want([...texts.flatMap(keysIn), ...ids.flatMap(id => readRef(id)?.keys || [])], { ahead }), new Promise(resolve => setTimeout(resolve, patience))]),
    layout,
    /** 收起最后展开的一处源码；没有时返回 false。 */
    closeSource: () => peek.close(),
    /** 消息元素要整批换掉。 */
    reset: () => peek.reset(),
    /** 换了工程，名字的答案全部作废。 */
    forget: () => book.clear(),
  };
}
