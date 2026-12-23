/**
 * 选中回答里的一段文字，旁边出现「引用这段提问」：引用写进输入框，接着写要问的就行。
 * 引用用完整编号和完整路径，和复制出去的一样，换个地方看也知道说的是哪一个。
 */
import { t } from '../i18n.js';
import { h } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { fullText } from './ai-refs.js';

const BUTTON = 26, GAP = 6;

/** root：消息区。wrap：它外面的一层，按钮放在这里。onQuote(文字)。 */
export function createQuote({ root, wrap, onQuote }) {
  const label = h('span'), button = h('button.b.sml.quote', { type: 'button', hidden: true, onpointerdown: event => event.preventDefault(), onclick: () => {
    const text = fullText(root);
    hide();
    if (text) { getSelection().removeAllRanges(); onQuote(text); }
  } }, icon('bubble', true), label);
  const hide = () => { button.hidden = true; };
  wrap.append(button);

  /** 选中的在一条回答的正文里才给按钮。 */
  function place() {
    const selection = getSelection(), range = selection.rangeCount && !selection.isCollapsed && selection.getRangeAt(0), at = range && range.commonAncestorContainer, el = at && (at.nodeType === 1 ? at : at.parentElement);
    const box = el && root.contains(el) && el.closest('.ai-msg.assistant .ai-msg-text');
    if (!box || !selection.toString().trim()) { hide(); return; }
    const rect = [...range.getClientRects()].filter(item => item.width).at(-1), view = wrap.getBoundingClientRect();
    if (!rect || rect.bottom < view.top || rect.top > view.bottom) { hide(); return; }
    label.textContent = t('ai.quote.ask');
    button.hidden = false;
    const below = rect.bottom + GAP + BUTTON < view.bottom;
    button.style.top = `${(below ? rect.bottom + GAP : Math.max(view.top + GAP, rect.top - BUTTON - GAP)) - view.top}px`;
    button.style.left = `${Math.max(8, Math.min(rect.right - view.left - button.offsetWidth / 2, view.width - button.offsetWidth - 16))}px`;
  }
  // 拖着选的时候不跟着跑，松手才出现。
  root.addEventListener('pointerup', () => setTimeout(place));
  root.addEventListener('keyup', (event) => { if (event.shiftKey || event.key === 'Shift') place(); });
  root.addEventListener('scroll', () => { if (!button.hidden) place(); }, { passive: true });
  document.addEventListener('selectionchange', () => { if (!button.hidden && getSelection().isCollapsed) hide(); });
  return { hide };
}
