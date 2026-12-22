/**
 * 从对话列表的搜索结果进来以后，在正文里标出每一处命中的词，可以逐处翻看。
 * 用 CSS 自定义高亮，不改正文的节点；浏览器不支持时照样能逐处滚过去。
 */
import { t } from '../i18n.js';
import { h, iconButton } from './ai-dom.js';
import { icon } from './ai-icons.js';

const ALL = 'ai-find', NOW = 'ai-hit';
const visible = node => node.parentElement.checkVisibility?.() ?? node.parentElement.offsetParent !== null;

/** 里面每一处 query（小写）。名字缩短以后词可能正好在省略处：整个名字算一处。 */
export function rangesOf(root, query) {
  const out = [];
  for (const block of root.querySelectorAll('.q, .ai-msg-text')) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      const text = node.data.toLowerCase();
      if (!text.includes(query) || !visible(node)) continue;
      for (let i = text.indexOf(query); i >= 0; i = text.indexOf(query, i + query.length)) {
        const range = new Range();
        range.setStart(node, i);
        range.setEnd(node, i + query.length);
        out.push(range);
      }
    }
    for (const name of block.querySelectorAll('.nm[data-n]')) {
      if (!name.dataset.n.toLowerCase().includes(query) || name.textContent.toLowerCase().includes(query) || !visible(name.firstChild)) continue;
      const range = new Range();
      range.selectNodeContents(name);
      out.push(range);
    }
  }
  return out.sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b));
}

/** root：滚动的容器，wrap：位置条放在哪里。reach(n)：备好并展开第 n 问。turnsWith(词)：哪几问里有。onChange()：位置条让出或放回。 */
export function createFind({ root, wrap, reach, turnsWith, onChange }) {
  let ranges = [], at = 0, bar = null, word = '';
  const paint = (name, list) => { if (!globalThis.Highlight) return; if (list.length) CSS.highlights.set(name, new Highlight(...list)); else CSS.highlights.delete(name); };

  function go(by) {
    at = (at + by + ranges.length) % ranges.length;
    const range = ranges[at], view = root.getBoundingClientRect(), box = range.getBoundingClientRect();
    if (box.top < view.top + 40 || box.bottom > view.bottom - 20) root.scrollTop += box.top - view.top - view.height / 3;
    paint(NOW, [range]);
    bar.querySelector('.num').textContent = `${at + 1}/${ranges.length}`;
  }
  function end() {
    if (!bar) return false;
    bar.remove();
    bar = null;
    ranges = [];
    paint(ALL, []);
    paint(NOW, []);
    onChange();
    return true;
  }
  return {
    end,
    get active() { return Boolean(bar); },
    /** 找 query，从第 n 问的第一处开始。 */
    start(query, n) {
      end();
      word = query.toLowerCase();
      for (const turn of turnsWith(word)) reach(turn);
      reach(n);
      ranges = rangesOf(root, word);
      if (!ranges.length) return;
      at = Math.max(0, ranges.findIndex(range => Number(range.startContainer.parentElement.closest('[data-turn]')?.dataset.turn) >= n));
      bar = h('div.here.finding', { role: 'group', 'aria-label': t('ai.find.label') }, icon('search', true), h('span.el.grow', null, h('b', null, query), ' ', h('span.num.mut')), iconButton('up', t('ai.find.prev'), () => go(-1)), iconButton('chevron', t('ai.find.next'), () => go(1)), iconButton('remove', t('ai.find.end'), end));
      wrap.append(bar);
      paint(ALL, ranges);
      onChange();
      go(0);
    },
  };
}
