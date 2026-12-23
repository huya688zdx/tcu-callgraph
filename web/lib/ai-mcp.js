/** 设置里的「外部程序」：别的程序通过 /mcp 能看多少、能不能改，怎样接上。和助手自己用的模型无关，选了就生效。 */
import { t } from '../i18n.js';
import { h, iconButton, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { api } from './api.js';

const LEVELS = ['off', 'readonly', 'readwrite'];
const PROMPTS = ['chain', 'labels', 'flow'];
/** 复制成功的钩显示这么久。 */
const SHOWN = 1500;

export function createMcp({ pane }) {
  let level = 'readonly', locked = false, words = null;
  const status = h('p.ai-status', { role: 'status' });
  const tell = (key, bad = false, params) => { words = key; status.classList.toggle('err', bad); status.textContent = key ? t(key, params) : ''; };

  /** 一行内容加复制按钮。text：显示的，取值的函数。 */
  function copyRow(name, shown, value, mono) {
    const button = iconButton('copy', `${t('ai.mcp.copy')} ${shown}`, async () => {
      const copied = await navigator.clipboard.writeText(value()).then(() => true, () => false);
      tell(copied ? 'ai.copied.text' : 'ai.clipboardError', !copied);
      if (!copied) return;
      button.replaceChildren(icon('check'));
      setTimeout(() => button.replaceChildren(icon('copy')), SHOWN);
    }, { 'data-ai-copy': name });
    return h('div.cprow', null, h('span.grow' + (mono ? '.mono' : ''), null, shown), button);
  }
  async function choose(next) {
    const answer = await api.setMcpConfig(next).catch(error => ({ ok: false, error: error.message || String(error) }));
    if (answer?.ok) { level = next; tell('ai.mcp.applied'); } else { status.textContent = answer?.error || t('ai.locked'); status.classList.add('err'); }
    paint();
    pane.querySelector(`input[value=${level}]`)?.focus();
  }
  function paint() {
    const endpoint = `${location.origin}/mcp`;
    put(pane, h('div.ai-scroll', null, h('div.form', null, h('p', null, t('ai.mcp.intro')),
      locked ? h('div.stt', { id: 'aiLocked' }, icon('lock'), h('span', null, t('ai.locked'))) : null,
      h('div.rads', { role: 'radiogroup', id: 'aiLevels', 'aria-label': t('ai.access') }, LEVELS.map(name => h('label.rad', null, h('input', { type: 'radio', name: 'aiLevel', value: name, checked: name === level, disabled: locked, onchange: () => void choose(name) }), h('span', null, h('b', null, t('ai.mcp.level.' + name)), h('span.hp', null, t('ai.mcp.desc.' + name)))))),
      status, h('h3', null, t('ai.mcp.connect')), h('div', null, copyRow('url', endpoint, () => endpoint, true), copyRow('cc', t('ai.mcp.command'), () => `claude mcp add --transport http tcu-callgraph ${endpoint}`), copyRow('config', t('ai.mcp.config'), () => JSON.stringify({ mcpServers: { 'tcu-callgraph': { type: 'http', url: endpoint } } }, null, 2))),
      h('h3', null, t('ai.mcp.prompts')), h('div', null, PROMPTS.map(name => copyRow(name, t(`ai.mcp.prompt.${name}`), () => t(`ai.prompt.${name}.text`)))))));
  }
  document.addEventListener('callgraph:langchange', () => { paint(); if (words) tell(words, status.classList.contains('err')); });
  paint();
  return {
    async load() {
      const now = await api.mcpConfig().catch(() => null);
      if (now) { ({ level } = now); locked = now.source === 'env'; }
      paint();
    },
  };
}
