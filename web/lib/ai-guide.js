/** 设置里的「标记和快捷键」：回答里能点的东西各是什么、颜色的意思、常用做法、按键。样子用真的元素画，不会和正文里的不一样。 */
import { applyI18n, t } from '../i18n.js';
import { h, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { sourceEl, symbolEl, webLink } from './ai-refs.js';

const SAMPLE = { fn: { id: 'vehicle/x223/app/shift_ctrl.c::Shift_CtrlMain', name: 'Shift_CtrlMain', kind: 'fn', tag: 'x223', file: 'shift_ctrl.c' }, var: { id: 'var::g_OilTemp', name: 'g_OilTemp', kind: 'var', tag: '', file: '' } };
const COLOURS = ['act', 'live', 'edit', 'bad', 'spot'];
const HOW = ['select', 'pair', 'find', 'quote', 'pin', 'edit', 'tour', 'bookmark'];
const KEYS = [['Ctrl+I', 'open'], ['Enter', 'send'], ['Shift+Enter', 'line'], ['↑', 'last'], ['Ctrl+.', 'stop'], ['Alt+A', 'attach'], ['Alt+↑ Alt+↓', 'turn'], ['Alt+K', 'threads'], ['Alt+N', 'new'], ['F2', 'rename'], ['Esc', 'esc']];

export function paintGuide(pane) {
  const row = (look, words) => [h('span.k', null, look), h('span', null, words)], one = (item, count = 1) => ({ one: count === 1 ? item : null, list: [item], count });
  // 样品只是样子，点不了。
  const sample = el => h('span', { inert: true }, el);
  put(pane, h('div.ai-scroll', null, h('div.form', null,
    h('h3', null, t('ai.guide.refs')), h('div.keys.ref', null,
      row(sample(symbolEl(one(SAMPLE.fn), { max: 18 })), t('ai.guide.ref.fn')), row(sample(symbolEl(one(SAMPLE.fn, 3), { max: 18 })), t('ai.guide.ref.many')), row(sample(symbolEl(one(SAMPLE.var), { max: 18 })), t('ai.guide.ref.var')),
      row(sample(sourceEl({ one: { file: 'shift_ctrl.c', tag: '' } }, { line: 21 })), t('ai.guide.ref.src')), row(sample(h('span.way', null, ['A', 'B', 'C'].map((name, i) => h('span.hop', null, i ? h('span.arw', null, '→') : null, name)))), t('ai.guide.ref.way')), row(sample(webLink('example.org', 'https://example.org')), t('ai.guide.ref.web')),
      row([h('i.mk.on'), ' ', h('i.mk')], t('ai.guide.ref.mark'))),
    h('h3', null, t('ai.guide.colours')), h('div.keys', null, COLOURS.map(key => row(h('b.c-' + key, null, t('ai.guide.colour.' + key)), t(`ai.guide.colour.${key}.is`)))),
    h('h3', null, t('ai.guide.howTo')), h('ul.how', null, HOW.map(key => h('li', { 'data-i18n-rich': `ai.guide.how.${key}` }))),
    h('h3', null, t('ai.guide.keys')), h('div.keys', null, KEYS.map(([keys, name]) => row(keys.split(' ').map((key, i) => [i ? ' ' : null, h('kbd', null, key)]), t('ai.guide.key.' + name)))),
    h('p.mut', null, icon('list', true), ' ', t('ai.guide.commands')))));
  applyI18n(pane);
}
