/** 对已经收到的内容分层展示，保留原始 DOM、事件与顺序，不修改发给模型的消息。 */
import { t } from '../i18n.js';

const attention = /未确认|未解析|待确认|无法|失败|未知|未完成|不确定|未解決|未確認|不明|失敗|要確認|未完了|保留|blocked|unknown|unresolved|unconfirmed|uncertain|incomplete|fail(?:ed|ure)|cannot|not verified/i;

export function organizeResults(box) {
  if (box.matches('.error,.partial')) return;
  const text = box.querySelector('.ai-msg-text');
  if (!text || text.dataset.organized) return;
  text.dataset.organized = '1';
  for (const list of text.querySelectorAll('ul,ol,tbody')) {
    const items = [...list.children];
    // 普通文字、步骤说明和代码保持原样，只有结构化清单才折叠。
    if (items.length <= 6 || (list.tagName !== 'TBODY' && items.filter(row => row.querySelector('.ai-sym-link')).length < 4)) continue;
    const anchor = list.closest('.ai-table-wrap') || list;
    foldResults(anchor, items);
  }
  const cards = [...box.querySelectorAll(':scope > .ai-chain-card')];
  if (cards.length > 3) foldResults(cards[0], cards);
}

function foldResults(anchor, items) {
  const head = document.createElement('div');
  head.className = 'ai-results-controls';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ai-results-toggle';
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'ai-results-filter';
  search.placeholder = t('ai.results.filter');
  search.setAttribute('aria-label', search.placeholder);
  const count = document.createElement('span');
  count.setAttribute('role','status');
  head.append(button, search, count);
  anchor.before(head);
  const labels = items.map(item => item.textContent.toLowerCase());
  let expanded = false;
  const update = () => {
    const query = search.value.trim().toLowerCase();
    let shown = 0;
    items.forEach((item, i) => {
      item.hidden = expanded ? !labels[i].includes(query) : i >= 3 && !attention.test(labels[i]);
      if (!item.hidden) shown++;
    });
    search.hidden = !expanded;
    button.textContent = expanded ? t('ai.results.less') : t('ai.results.all', { n: items.length });
    button.setAttribute('aria-expanded', String(expanded));
    count.textContent = shown + ' / ' + items.length;
  };
  button.addEventListener('click', () => { expanded = !expanded; search.value = ''; update(); });
  search.addEventListener('input', update);
  search.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    event.preventDefault();
    if (search.value) search.value = '';
    else { expanded = false; button.focus(); }
    update();
  });
  update();
}

// 只查当前工程已加载的历史。点击时再核对会话，防止切工程后点到旧结果。
export function installChatSearch(threads, titleOf, open) {
  const toggle = document.getElementById('aiFindChat');
  const input = document.getElementById('aiFindInput');
  const panel = document.getElementById('aiFindPanel');
  const list = document.getElementById('aiFindList');
  const hide = () => {
    toggle.setAttribute('aria-expanded', 'false');
    panel.hidden = true;
    input.value = '';
    list.replaceChildren();
  };
  const render = () => {
    list.replaceChildren();
    const query = input.value.trim().toLowerCase();
    for (const thread of threads()) {
      const title = titleOf(thread);
      const index = query ? thread.messages.findIndex(m => (m.text || '').toLowerCase().includes(query)) : -1;
      if (index < 0 && !title.toLowerCase().includes(query)) continue;
      const row = document.createElement('button');
      row.type = 'button';
      row.textContent = title;
      if (index >= 0) {
        const match = thread.messages[index].text;
        const start = Math.max(0, match.toLowerCase().indexOf(query) - 24);
        const excerpt = document.createElement('small');
        excerpt.textContent = (start ? '…' : '') + match.slice(start, start + 98);
        row.append(excerpt);
      }
      row.addEventListener('click', () => {
        if (!threads().includes(thread)) { hide(); return; }
        hide();
        open(thread, index);
      });
      list.append(row);
    }
    if (!list.childElementCount) list.textContent = t('empty.noMatch');
  };
  toggle.addEventListener('click', () => {
    if (!panel.hidden) { hide(); return; }
    toggle.setAttribute('aria-expanded','true');
    panel.hidden = false;
    render();
    input.focus();
  });
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      hide();
      toggle.focus();
    } else if (event.key === 'Enter' && event.target === input) {
      event.preventDefault();
      list.querySelector('button')?.click();
    }
  });
  input.addEventListener('input', render);
  return hide;
}
