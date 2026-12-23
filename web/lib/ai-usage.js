/**
 * 上下文用量：显示成几个字，点开写明用在哪里、快满时怎么办。
 * 用量只有一个算法（ai-context-usage.js）：下一问会带上的全部，除以「窗口减去给回答预留的」；输入区、模型菜单和提醒都用它。
 */
import { t } from '../i18n.js';
import { h } from './ai-dom.js';
import { icon } from './ai-icons.js';

export function formatTokens(value) {
  const n = Math.max(0, Math.round(Number(value) || 0));
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  return n >= 1000 ? `${Number((n / 1000).toFixed(1))}k` : String(n);
}
export function formatWindow(limit) {
  const n = Math.max(1, Math.round(Number(limit) || 1));
  if (n >= 4096 && n % 1024 === 0) return `${n / 1024}k`;
  return n >= 1000 && n % 1000 === 0 ? `${n / 1000}k` : formatTokens(n);
}

/**
 * 弹层的内容。usage：describeUsage 的结果，另有 live（正在回答）、historyKept（会发送的历史条数）。
 * total：这个对话一共几条消息；measured：上一问模型实际收到和写出的。
 * act：{ compact, carry, settings }，busy 时整理和另开都不能点。
 */
export function usageBody(usage, { total, measured, busy, act }) {
  const numbers = { used: formatTokens(usage.used), available: formatTokens(usage.available), pct: usage.percent }, parts = [];
  const row = (kind, label, tokens) => parts.push(h('div', null, h('i', { class: kind }), h('dt', null, label), h('dd', null, formatTokens(tokens), h('small', null, ` ${(tokens / usage.window * 100).toFixed(tokens / usage.window < 0.1 ? 1 : 0)}%`))));
  for (const { key, tokens } of usage.segments) row('u-' + key, key === 'history' && usage.historyKept < total ? t('ai.usage.historyKept', { kept: usage.historyKept, total }) : t('ai.usage.' + key), tokens);
  if (usage.reserved) row('u-reserved', t('ai.usage.reserved'), usage.reserved);
  row('u-free', t('ai.usage.free'), Math.max(0, usage.available - usage.used));
  const advice = usage.level !== 'normal' && usage.advice ? [usage.level === 'critical' ? t('ai.usage.full') : '', t('ai.usage.next.' + usage.advice)].filter(Boolean).join(' ') : '';
  const button = (name, label, onclick, attrs = {}) => h('button.b.sml', { type: 'button', onclick, ...attrs }, icon(name, true), h('span', null, label));
  return h('div.usep', null, h('b', null, t(usage.live ? 'ai.usage.titleLive' : 'ai.usage.title', numbers)),
    h('div.ubar', { 'aria-hidden': 'true' }, usage.segments.map(({ key, share }) => h('i', { class: 'u-' + key, style: `width:${(share * 100).toFixed(2)}%` })), h('i.u-free.rest'), h('i.u-reserved', { style: `width:${(usage.reserved / usage.scale * 100).toFixed(2)}%` })),
    h('dl', null, parts),
    h('p.mut', null, measured && !usage.live ? t('ai.usage.measured', { window: formatWindow(usage.window), input: formatTokens(measured.promptTokens), output: formatTokens(measured.completionTokens) }) : t('ai.usage.estimated', { window: formatWindow(usage.window) })),
    advice ? h('p.ai-ctx-next', null, advice) : null,
    h('div.acts', null, button('compact', t('ai.usage.compact'), act.compact, { id: 'aiCompactChat', class: usage.level !== 'normal' && usage.advice === 'history' ? 'pri' : null, disabled: busy || !total, title: t('ai.compactHint') }),
      button('add', t('ai.usage.carry'), act.carry, { 'data-usage': 'carry', disabled: busy || !total, title: t('ai.usage.carryHint') }),
      usage.advice === 'window' ? h('button.tx', { type: 'button', onclick: act.settings }, t('ai.usage.openSettings')) : null));
}
