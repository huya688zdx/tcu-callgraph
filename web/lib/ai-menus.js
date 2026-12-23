/**
 * 输入框里的 / 命令和 @ 查找。焦点始终留在输入框，上下键移动，回车或 Tab 选中，Esc 收起。
 *
 * @ 先列画布上的，再列工程里的其他函数和变量，最后是文件和目录；同名的都写出车型和路径，由读者选。
 * 已经带入的标出来，默认选中的跳过它。工程里的结果由服务端给出，画布上的先显示，不用等。
 */
import { t } from '../i18n.js';
import { h, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { nameEl } from './ai-names.js';
import { onCanvas } from './ai-refs.js';
import { state } from './state.js';

/** 每组最多列几个；更多的写明还有几个，多输几个字就缩小范围。 */
const HERE = 6, ALL = 10, PATHS = 4, PER_KIND = 20;
const PAUSE = 120;
const AT = /(?:^|[^\w.@/])@([\w./:~-]*)$/;

/**
 * input：输入框，menu：菜单元素。commands()：[{ icon, cmd, label, edit, run }]。
 * search(文字)：工程里的匹配。about(id)：名字和车型。attached(key)：带入了没有。attach(item)：带入一项。
 * onCommand(command)：选了一条命令。onChange()：输入框的文字被改过。
 */
export function createMenus({ input, menu, commands, search, about, attached, attach, onCommand, onChange }) {
  let mode = '', rows = [], at = 0, start = 0, asked = '', timer = 0, found = null;

  function close() {
    clearTimeout(timer);
    mode = asked = '';
    found = null;
    rows = [];
    menu.hidden = true;
    put(menu);
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
  function select(i, scroll = true) {
    at = i;
    rows.forEach(({ el }, n) => el.setAttribute('aria-selected', String(n === at)));
    const { el } = rows[at] || {};
    if (el) input.setAttribute('aria-activedescendant', el.id); else input.removeAttribute('aria-activedescendant');
    if (scroll) el?.scrollIntoView({ block: 'nearest' });
  }
  function show(content, label) {
    put(menu, content);
    menu.hidden = false;
    menu.setAttribute('aria-label', label);
    input.setAttribute('aria-expanded', 'true');
    select(Math.max(0, rows.findIndex(row => !row.off)), false);
  }
  /** 一行。按下时不让输入框失去焦点。 */
  function row(pick, attrs, ...content) {
    const el = h('button.mi', { type: 'button', role: 'option', tabindex: -1, id: `aiMenu${rows.length}`, onpointerdown: event => event.preventDefault(), onclick: () => pick(), ...attrs }, content);
    rows.push({ el, pick, off: attrs?.['aria-disabled'] === 'true' });
    return el;
  }

  /* ---------- / 命令 ---------- */

  function slash(prefix) {
    const list = commands().filter(command => command.cmd.startsWith(prefix.toLowerCase()));
    if (!list.length) { close(); return; }
    rows = [];
    show(list.map(command => row(() => { close(); onCommand(command); }, { 'data-cmd': command.cmd }, icon(command.icon), h('span.grow', null, command.label),
      command.edit ? h('span.e1', { title: t('ai.menu.edits') }, icon('edit', true), h('span.sr', null, t('ai.menu.edits'))) : null, h('span.cmd1', null, command.cmd))), t('ai.menu.commands'));
  }

  /* ---------- @ 查找 ---------- */

  const local = q => (state.view?.nodes || []).filter(node => !q || node.name?.toLowerCase().includes(q) || (q.includes('/') && node.file?.toLowerCase().includes(q)))
    .map(node => ({ kind: node.kind === 'var' ? 'var' : 'fn', id: node.id, name: node.name, file: node.file || '', line: node.line || 0, tag: about(node.id).tag }));
  /** 找到的那几个字标黄；名字太长要缩写时不标。 */
  const named = (item, q) => {
    const i = q ? item.name.toLowerCase().indexOf(q) : -1, call = item.kind === 'fn' ? '()' : '';
    return i >= 0 && item.name.length < 34 ? h('span.mono.el', null, item.name.slice(0, i), h('mark', null, item.name.slice(i, i + q.length)), item.name.slice(i + q.length), call) : h('span.mono.el', null, nameEl(item.name, { call: Boolean(call), used: 60 }));
  };
  const keyOf = item => (['fn', 'var'].includes(item.kind) ? item.id : item.file);
  function pick(item) {
    const text = input.value, end = input.selectionStart ?? text.length, used = attached(keyOf(item));
    // 句子里留下名字，读得通；是哪一个由带入的那一项说明。
    const words = [item.tag, item.name].filter(Boolean).join(' ') + ' ';
    input.value = text.slice(0, start) + words + text.slice(end);
    input.setSelectionRange(start + words.length, start + words.length);
    close();
    if (!used) attach(item);
    onChange();
    input.focus({ preventScroll: true });
  }
  function itemRow(item, q) {
    const used = attached(keyOf(item)), symbol = ['fn', 'var'].includes(item.kind);
    return row(() => pick(item), { 'aria-disabled': used ? 'true' : null, title: symbol ? item.id.replace(/^var::/, '') : item.file },
      symbol ? h('i.mk' + (item.kind === 'var' ? '.var' : '') + (onCanvas(item.id) ? '.on' : '')) : icon(item.kind, true),
      h('span.grow.stack2', null, h('span.an', null, item.tag ? h('span.tag', null, item.tag) : null, named(item, q)), h('span.dsc.el', null, item.file ? item.file + (item.line ? `:${item.line}` : '') : t('ai.menu.global'))),
      used ? h('span.dn', null, icon('check', true), t('ai.menu.attached')) : null);
  }
  function paint(q) {
    const server = found?.items || [], byId = new Map(server.map(item => [keyOf(item), item]));
    const mine = local(q).map(item => ({ ...item, ...byId.get(item.id) })), ids = new Set(mine.map(item => item.id)), shown = mine.slice(0, HERE);
    const others = server.filter(item => ['fn', 'var'].includes(item.kind) && !ids.has(item.id)), rest = others.slice(0, ALL - shown.length);
    const paths = q ? server.filter(item => ['file', 'dir'].includes(item.kind)).slice(0, PATHS) : [];
    const more = Math.max(0, (found ? (found.totals.fn || 0) + (found.totals.var || 0) : mine.length) - shown.length - rest.length);
    const group = (label, list) => (list.length ? [h('div.hd', { role: 'presentation' }, t(label)), list.map(item => itemRow(item, q))] : null);
    rows = [];
    const body = [group('ai.menu.here', shown), group('ai.menu.project', rest), group('ai.menu.paths', paths),
      more ? h('div.hd', { role: 'presentation' }, t('ai.menu.more', { n: more })) : null, !shown.length && !rest.length && !paths.length ? h('div.hd', { role: 'presentation' }, t(found ? 'ai.menu.none' : 'ai.menu.looking')) : null];
    show(body, t('ai.menu.references'));
  }
  function mention(q) {
    paint(q);
    if (asked === q && found) return;
    asked = q;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const answer = await search(q, PER_KIND).catch(() => null);
      if (mode !== 'at' || asked !== q || !answer?.ok) return;
      found = answer;
      paint(q);
    }, found ? PAUSE : 0);
  }

  return {
    close,
    get open() { return Boolean(mode); },
    /** 文字或光标变了：看看该不该出菜单。 */
    update() {
      const before = input.value.slice(0, input.selectionStart ?? input.value.length);
      if (/^\/\w*$/.test(before)) { mode = 'slash'; slash(before); return; }
      const match = AT.exec(before);
      if (!match) { if (mode) close(); return; }
      if (mode !== 'at') found = null;
      mode = 'at';
      start = before.length - match[1].length - 1;
      mention(match[1].toLowerCase());
    },
    /** 菜单开着时先问它要不要这个键。 */
    key(event) {
      if (!mode || event.isComposing) return false;
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (step && rows.length) select((at + step + rows.length) % rows.length);
      else if (event.key === 'Escape') close();
      else if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') { if (!rows[at]) return false; rows[at].pick(); } else return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
  };
}
