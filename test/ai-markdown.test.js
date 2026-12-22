import test from 'node:test';
import assert from 'node:assert/strict';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { inlineParts, markOpening, parseBlocks, refsIn, stablePrefix } from '../web/lib/ai-markdown.js';
import { ANSWERS, DEFINITIONS } from './fixtures/ai-answers.js';

// 在 Node 和浏览器里都要用同一套随机文档，写成可序列化的函数。
function randomDocument(seed) {
  const next = n => { seed = (seed + 0x6d2b79f5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) % n; };
  const words = ['函数', '`Shift_CtrlMain`', 'Task_10ms()', ' → ', '**10ms**', '**加`粗`**', 'a|b', '|', '---', '- ', '1. ', '> ', '# ', '###### ', '```', '``', '<b>', '&amp;', '*', '*斜*', '日本語', 'x < y && z', "it's", '"q"', '\\|', ' ', '\t', '[x](https://a.b/c)', '[ ] ', 'app/a.c:12', '。', '，'];
  const line = () => Array.from({ length: next(6) }, () => words[next(words.length)]).join(['', ' '][next(2)]);
  const blocks = [
    () => line(), () => '', () => '## 标题 ' + line(), () => '> ' + line() + '\n> ' + line(),
    () => Array.from({ length: 1 + next(4) }, () => ['- ', '* ', '1. ', '2. ', '  - '][next(5)] + line()).join('\n'),
    () => '| 甲 | 乙 |\n|---|:-:|\n' + Array.from({ length: next(4) }, () => '| ' + line() + ' | ' + line() + ' |').join('\n'),
    () => '```c\n' + Array.from({ length: next(5) }, () => next(4) ? '  int x = ' + line() + ';' : '').join('\n') + (next(4) ? '\n```' : ''),
    () => 'a | b\n--|--\nc | d\n尾行', () => '   ' + line(),
  ];
  const text = Array.from({ length: 1 + next(9) }, () => blocks[next(blocks.length)]()).join(['\n', '\n\n', '\r\n'][next(3)]);
  const chunks = [];
  for (let i = 0; i < text.length;) { const size = 1 + next([2, 9, 60][next(3)]); chunks.push(text.slice(i, i + size)); i += size; }
  return { text, chunks };
}

/** 读者看到的文字，块之间用换行分开。 */
const seen = (block) => {
  const line = parts => parts.map(part => part.parts ? line(part.parts) : part.type === 'br' ? '\n' : part.fallback ?? part.text).join('');
  switch (block.type) {
    case 'p': return block.lines.map(text => line(inlineParts(text))).join('\n');
    case 'heading': return line(inlineParts(block.text));
    case 'code': return block.lines.join('\n');
    case 'rule': return '';
    case 'table': return [block.head, ...block.rows].map(row => row.map(cell => line(inlineParts(cell))).join('\t')).join('\n');
    case 'quote': return block.blocks.map(seen).join('\n');
    default: return block.items.map(item => item.blocks.map(seen).join('\n')).join('\n');
  }
};
const read = text => parseBlocks(text).map(seen).join('\n');

test('回答在任何一个字符处切断，已经显示的文字都是完整回答的开头，也不会缩回去', () => {
  for (const answer of ANSWERS) {
    const whole = read(answer);
    let before = 0, held = 0;
    for (let k = 1; k <= answer.length; k++) {
      const received = answer.slice(0, k), { end, close } = stablePrefix(received);
      const blocks = parseBlocks(received.slice(0, end).trimEnd() + close);
      // 还没写完的表格只占一行，不显示内容。
      if (blocks.at(-1)?.type === 'table') blocks.pop();
      const shown = blocks.map(seen).join('\n');
      assert.ok(whole.startsWith(shown), `${JSON.stringify(received.slice(-40))}\n显示：${JSON.stringify(shown.slice(-60))}`);
      assert.ok(end >= before, `${JSON.stringify(received.slice(-40))} 缩回 ${before - end} 个字符`);
      before = end;
      held = Math.max(held, k - end);
    }
    assert.ok(held < 140, `最多扣住 ${held} 个字符`);
  }
});

test('分块：嵌套列表、任务、列表里的代码、只有明确标记的引用才是提醒', () => {
  const shape = block => (block.items ? [block.ordered ? 'ol' + block.start : 'ul', ...block.items.map(item => [item.task === null ? '' : item.task ? 'x' : 'o', ...item.blocks.map(shape)])]
    : block.blocks ? [block.warn ? 'warn' : 'quote', ...block.blocks.map(shape)] : block.lines ? [block.type, ...block.lines] : [block.type, block.text].filter(Boolean));
  const shapes = text => parseBlocks(text).map(shape);
  assert.deepEqual(shapes('# 标题 #\n正文 <b>\n第二行\n\n- 一\n- 二\n1. 甲'),
    [['heading', '标题'], ['p', '正文 <b>', '第二行'], ['ul', ['', ['p', '一']], ['', ['p', '二']]], ['ol1', ['', ['p', '甲']]]]);
  assert.deepEqual(shapes('- 一\n  - 二\n\n    ```c\nint a;\n\n    ```\n\n  尾\n- [x] 三\n- [ ] 四'),
    [['ul', ['', ['p', '一'], ['ul', ['', ['p', '二'], ['code', 'int a;', '']]], ['p', '尾']], ['x', ['p', '三']], ['o', ['p', '四']]]]);
  assert.deepEqual(shapes('1. 一\n\n2. 二\n\n段落\n\n3. 三'), [['ol1', ['', ['p', '一']], ['', ['p', '二']]], ['p', '段落'], ['ol3', ['', ['p', '三']]]]);
  assert.deepEqual(shapes('> 引用\n> - 项\n\n> [!CAUTION]\n> 小心\n\n> [!NOTE] 说明'),
    [['quote', ['p', '引用'], ['ul', ['', ['p', '项']]]], ['warn', ['p', '小心']], ['quote', ['p', '说明']]]);
  assert.deepEqual(shapes('```c\nif (a < b) {\n\n\n}\n```\n---\n***'), [['code', 'if (a < b) {', '', '', '}'], ['rule'], ['rule']]);
  assert.deepEqual(parseBlocks(' \n\n'), []);
  const [table] = parseBlocks('甲 | 乙\n--|--:\n`a|b` | 2\n只有一格 |');
  assert.deepEqual([table.head, table.align, table.rows], [['甲', '乙'], ['left', 'right'], [['`a|b`', '2'], ['只有一格', '']]]);
  assert.deepEqual(shapes('a | b\n没有分隔行'), [['p', 'a | b', '没有分隔行']]);
});

test('行内：代码优先于加粗，乘号和指针不是标记，位置和名字单独认出来', () => {
  const line = text => inlineParts(text).map(part => (part.parts ? { [part.type]: part.parts.map(inner => inner.text ?? inner.type) } : part.type === 'text' ? part.text : [part.type, part.text ?? '', ...(part.url ? [part.url] : [])]));
  assert.deepEqual(line('**加`粗**`后** *斜* ***都*** ~~删~~'), [{ strong: ['加', '粗**', '后'] }, ' ', { em: ['斜'] }, ' ', { strong: ['em'] }, ' ', { del: ['删'] }]);
  assert.deepEqual(line('2*3*4，2**3**4，char **argv，*ptr 和 a_b'), ['2*3*4，2**3**4，char **argv，*ptr 和 ', ['ref', 'a_b']]);
  assert.deepEqual(line('见vehicle/x223/a.c:21。os_task.c:9-12、Init()、f_x(3)、1.5 版'),
    ['见', ['ref', 'vehicle/x223/a.c:21'], '。', ['ref', 'os_task.c:9-12'], '、', ['ref', 'Init()'], '、f_x(3)、1.5 版']);
  assert.deepEqual(line('[文](https://a.b/c_(d)) <https://x.y/z>。[行](../x/a.c#L3)，[a](javascript:alert(1)) buf[3]'),
    [['link', '文', 'https://a.b/c_(d)'], ' ', ['link', 'https://x.y/z', 'https://x.y/z'], '。', ['ref', 'x/a.c#L3'], '，[a](javascript:alert(1)) buf[3]']);
  assert.deepEqual(refsIn('`a`\n```c\n`b` c_d\n```\n> `e`').map(item => [item.text, item.at]), [['a', 0], ['e', 23]]);
});

test('开头：第一段是结论，写满后从句子边界接成正文；「结论」这样的标题不重复显示', () => {
  const open = (text, least = 10) => markOpening(parseBlocks(text), text, { least }).map(b => [b.type, ...(b.hushed ? ['hushed'] : b.lead ? ['lead'] : []), ...(b.lines || [b.text]), text.slice(b.at, b.at + 2)]);
  assert.deepEqual(open('## 结论\n\n比例按油温修正，低于二十度放大。后面再说为什么。\n\n第二段'),
    [['heading', 'hushed', '结论', '##'], ['p', 'lead', '比例按油温修正，低于二十度放大。', '比例'], ['p', '后面再说为什么。', '后面'], ['p', '第二段', '第二']]);
  assert.deepEqual(open('**结论：**\n比例按油温修正。'), [['p', 'lead', '比例按油温修正。', '**']]);
  assert.deepEqual(open('短句。还是短。'), [['p', 'lead', '短句。还是短。', '短句']], '没有写满就不分开');
  assert.deepEqual(open('## 步骤\n\n正文只有这一句。'), [['heading', '步骤', '##'], ['p', 'lead', '正文只有这一句。', '正文']]);
  assert.deepEqual(open('- 一\n- 二\n\n后面的段落写得再长也不是结论。')[1].includes('lead'), false, '清单开头的回答没有大字');
  // 目录不算字数；不从加粗、代码和链接中间断开，剩下的部分也不会变成列表。
  assert.equal(open('见 `vehicle/x223/app/shift_ctrl.c:9`。后面', 20).length, 1);
  for (const text of ['**很长很长很长的一句话。加粗还没有结束**，后面。', '很长很长很长的一句话。- 不是列表', '很长很长很长很长 `a。b` 后面', '[很长很长很长的一句话。链接](https://a.b/c) 后面']) assert.equal(open(text).length, 1, text);
  assert.deepEqual(open('他说「这里有很长很长的一句话。」然后走了')[1], ['p', '然后走了', '然后']);
});

test('两万字符的畸形文字也很快解析完', () => {
  for (const unit of ['*a ', '**a ', '~~a ', '`` ` ', '[', '[a](', '![', '<br ', '> ', '- ', '1. ', '| a ', '|', '`', '\\', '!', 'a!', 'a/', 'https://', '_a', '"', '(', 'a']) {
    const text = unit.repeat(Math.floor(20000 / unit.length)), start = performance.now();
    parseBlocks(text).forEach(seen);
    refsIn(text);
    stablePrefix(text);
    assert.ok(performance.now() - start < 1500, `${JSON.stringify(unit)} 用了 ${Math.round(performance.now() - start)} ms`);
  }
});

async function prosePage(t) {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return null; }
  const srv = await launchServer();
  t.after(srv.close);
  const browser = await launchCdp({ url: srv.baseUrl });
  t.after(() => browser.close());
  await browser.waitFor('Boolean(window.__cg?.view)');
  await browser.evaluate(`aiBtn.click(); document.querySelector('[data-ai-tab="chat"]').click()`);
  await browser.waitFor('aiChatSelect.options.length > 0 && aiMessages.clientWidth > 0'); // 对话读完以后才不会再动消息区
  await browser.evaluate(`(async () => {
    const { createProse } = await import('/lib/ai-prose.js'), { createSymbolBook } = await import('/lib/ai-symbols.js');
    const definitions = ${JSON.stringify(DEFINITIONS)};
    window.host = document.getElementById('aiMessages');
    host.replaceChildren();
    for (const { list } of Object.values(definitions)) for (const item of list) definitions[item.id] ??= { count: 1, list: [item] };
    const answer = keys => ({ found: Object.fromEntries(keys.filter(key => definitions[key]).map(key => [key, definitions[key]])) });
    /** 晚 lag 毫秒回答的名册；known 里的名字一开始就有答案，也从不为没见过的名字停下来等。 */
    window.newBook = lag => createSymbolBook(keys => new Promise(resolve => { setTimeout(() => resolve(answer(keys)), lag); }));
    window.known = createSymbolBook(answer, { patience: -1 });
    await known.want(Object.keys(definitions));
    window.prose = (book = known, scope = ['vehicle/x223/app/shift_ctrl.c::Shift_CtrlMain']) => {
      const root = document.createElement('div');
      root.className = 'ai-msg-text ax';
      root.style.width = '380px';
      host.append(root);
      return { root, view: createProse(root, { book, scope }) };
    };
  })()`);
  return browser;
}

test('逐段接收时，任何时刻的页面都与从头画一遍相同', async t => {
  const browser = await prosePage(t);
  if (!browser) return;
  for (let from = 1; from <= 600; from += 60) assert.deepEqual(await browser.evaluate(`(async () => {
    ${randomDocument}
    const failures = [];
    for (let seed = ${from}; seed < ${from} + 60 && failures.length < 3; seed++) {
      const { text, chunks } = randomDocument(seed), live = prose();
      let received = '';
      for (const chunk of [...chunks, null]) {
        if (chunk !== null) received += chunk;
        const streaming = chunk !== null, fresh = prose();
        live.view.set(received, { streaming });
        fresh.view.set(received, { streaming });
        const [a, b] = [live, fresh].map(({ root }) => root.innerHTML), same = a === b;
        if (!same) {
          let i = 0;
          while (a[i] === b[i]) i++;
          failures.push({ seed, streaming, received, live: a.slice(Math.max(0, i - 60), i + 200), fresh: b.slice(Math.max(0, i - 60), i + 200) });
        }
        fresh.root.remove();
        if (!same) break;
      }
      live.root.remove();
    }
    return failures;
  })()`), []);
});

test('一个字符一个字符地写，已经出现的内容不移动、不换元素，选中的文字还在', async t => {
  const browser = await prosePage(t);
  if (!browser) return;
  for (const [index, answer] of ANSWERS.entries()) for (const lag of [0, 30]) {
    const result = await browser.evaluate(`(async () => {
      const answer = ${JSON.stringify(answer)}, { root, view } = prose(${lag} ? newBook(${lag}) : known), seen = new Map(), moved = [];
      const nap = ms => new Promise(resolve => setTimeout(resolve, ms));
      const units = () => root.querySelectorAll('.sym, .src, .pc, .hop, .code span, .ai-msg-text > *, li, td, a, strong');
      const check = () => {
        const top = root.getBoundingClientRect().top;
        for (const [el, place] of seen) {
          if (!el.isConnected) { moved.push(['没了', place.text]); seen.delete(el); }
        }
        for (const el of units()) {
          if (el.closest('.twait')) continue;
          const [r] = el.getClientRects(); // 跨行的文字看它开始的地方
          if (!r) continue;
          const at = [Math.round(r.left), Math.round(r.top - top)].join();
          if (!seen.has(el)) seen.set(el, { at, text: el.textContent });
          else if (seen.get(el).at !== at) { moved.push([seen.get(el).at + ' → ' + at, el.textContent.slice(0, 40)]); seen.get(el).at = at; }
        }
      };
      for (let k = 1; k <= answer.length; k++) {
        view.set(answer.slice(0, k), { streaming: true });
        if (${lag} && k % 9 === 0) await nap(12);
        check();
      }
      await nap(${lag} * 8);
      const first = root.querySelector('p, li');
      getSelection().selectAllChildren(first);
      const chosen = getSelection().toString();
      view.set(answer);
      await nap(${lag} * 8);
      check();
      const fresh = prose();
      fresh.view.set(answer);
      const out = { moved: moved.slice(0, 5), same: root.innerHTML === fresh.root.innerHTML, selection: getSelection().toString() === chosen && chosen.length > 5 };
      if (!out.same) Object.assign(out, { live: root.innerHTML, fresh: fresh.root.innerHTML });
      root.remove();
      fresh.root.remove();
      return out;
    })()`);
    assert.deepEqual(result, { moved: [], same: true, selection: true }, `第 ${index + 1} 段回答，名字晚 ${lag} ms 到`);
  }
});

test('长代码边写边补，写完的行不重建；晚到的名字只换掉提到它的地方', async t => {
  const browser = await prosePage(t);
  if (!browser) return;
  const result = await browser.evaluate(`(async () => {
    const { root, view } = prose(newBook(40));
    let text = '第一段文字\\n\\n\`\`\`c\\nint a;\\n', removed = 0;
    view.set(text, { streaming: true });
    await new Promise(resolve => setTimeout(resolve, 200)); // 先问清这一问说的是哪款车，才写第一个字
    const paragraph = root.querySelector('p'), line = root.querySelector('code').firstElementChild;
    getSelection().setBaseAndExtent(paragraph.firstChild, 1, line.querySelector('.kw').firstChild, 3);
    const before = getSelection().toString();
    const observer = new MutationObserver(list => { for (const item of list) removed += item.removedNodes.length; });
    observer.observe(root, { childList: true, subtree: true });
    for (let i = 0; i < 400; i++) view.set(text += 'static u16 v' + i + ' = ' + i + '; /* 注释 */\\n', { streaming: true });
    view.set(text += '\`\`\`\\n尾段', { streaming: true });
    for (let i = 0; i < 200; i++) view.set(text += '字', { streaming: true });
    await new Promise(resolve => setTimeout(resolve));
    const out = { same: root.querySelector('p') === paragraph && line.isConnected, selection: getSelection().toString() === before && before.includes('int'), removed, lines: root.querySelectorAll('code > span').length, code: root.querySelector('code').textContent.split('\\n').length };

    const old = prose(newBook(40));
    old.view.set('前一段\\n\\n调用 \`Shift_CtrlMain\` 和 \`kickdown\`');
    const [head, body] = old.root.children, plain = old.root.querySelectorAll('.pc').length;
    const { refresh } = old.view;
    await new Promise(resolve => setTimeout(resolve, 80));
    refresh(new Set(['Shift_CtrlMain', 'kickdown']));
    Object.assign(out, { plain, kept: old.root.children[0] === head && old.root.children[1] === body, sym: old.root.querySelector('.sym')?.dataset.aiSym, code2: old.root.querySelector('.pc')?.textContent });
    root.remove();
    old.root.remove();
    return out;
  })()`);
  assert.deepEqual(result, { same: true, selection: true, removed: 0, lines: 401, code: 401, plain: 2, kept: true, sym: 'vehicle/x223/app/shift_ctrl.c::Shift_CtrlMain', code2: 'kickdown' });
});

test('回答里的标记代码按文字显示，危险的地址不成为链接，名字也不经过 HTML', async t => {
  const browser = await prosePage(t);
  if (!browser) return;
  const bad = '<img src=x onerror="window.hit=1"><script>window.hit=1</script>';
  const text = [bad, '# ' + bad, '- ' + bad, '> ' + bad, '**' + bad + '**', '`' + bad + '`', '```' + bad + '\n' + bad + '\n```', `| ${bad} | b |\n|---|---|\n| ${bad} | \`${bad}\` |`,
    '[点我](javascript:window.hit=1) [图](data:text/html,<b>) ![](https://a.b/x.png"onerror=1)', '`Evil<b>_x`', '[<b>粗</b>](https://a.b/"><script>)'].join('\n\n');
  const result = await browser.evaluate(`(async () => {
    const { root, view } = prose();
    const text = ${JSON.stringify(text)};
    for (let k = 1; k <= text.length; k += 3) view.set(text.slice(0, k), { streaming: true });
    view.set(text);
    await new Promise(resolve => setTimeout(resolve, 200));
    const allowed = new Set('p h3 h4 ul ol li blockquote strong em del code pre div span table thead tbody tr th td br button svg path a i hr wbr'.split(' '));
    const out = { hit: window.hit, odd: [...root.querySelectorAll('*')].map(el => el.localName).filter(name => !allowed.has(name)),
      handlers: [...root.querySelectorAll('*')].flatMap(el => [...el.attributes].map(a => a.name)).filter(name => /^on/.test(name)),
      links: [...root.querySelectorAll('a')].map(a => a.getAttribute('href')), shown: root.textContent.split('<img src=x onerror="window.hit=1">').length - 1 };
    root.remove();
    return out;
  })()`);
  assert.deepEqual([result.hit, result.odd, result.handlers], [undefined, [], []]);
  assert.ok(result.links.every(href => /^https:\/\//.test(href)), result.links.join());
  assert.ok(result.shown >= 9, String(result.shown));
});


test('长表格、长清单和长代码先列几项，旁边写明总数；边写边收时看见过的不消失', async t => {
  const browser = await prosePage(t);
  if (!browser) return;
  const rows = n => Array.from({ length: n }, (_, i) => `| f${i} | ${i} |`).join('\n'), items = n => Array.from({ length: n }, (_, i) => `- \`Shift_F${i}\` 第 ${i} 个`).join('\n');
  const look = text => browser.evaluate(`(() => {
    const { root, view } = prose();
    view.set(${JSON.stringify(text)});
    const seen = () => [root.querySelectorAll('tbody tr:not([hidden]), li:not([hidden], .rest), code > span:not([hidden])').length, root.querySelector('.all')?.textContent || ''];
    const out = [seen()];
    if (root.querySelector('.all')) { root.querySelector('.all').click(); out.push(seen()); }
    root.remove();
    return out;
  })()`);
  const table = n => '开头\n\n| 甲 | 乙 |\n|---|--:|\n' + rows(n);
  assert.deepEqual(await look(table(8)), [[8, '']]);
  assert.deepEqual(await look(table(9)), [[5, '查看全部 9 行'], [9, '收起']]);
  assert.deepEqual(await look('开头\n\n' + items(8)), [[8, '']]);
  assert.deepEqual(await look('开头\n\n' + items(21)), [[5, '查看全部 21 项'], [21, '收起']]);
  assert.deepEqual(await look('开头\n\n' + items(12) + '\n- 这一项是论述'), [[13, '']], '不全是函数的清单从不收');
  const code = n => '开头\n\n```c\n' + Array.from({ length: n }, (_, i) => `int v${i};`).join('\n') + '\n```';
  assert.deepEqual(await look(code(14)), [[14, '']]);
  assert.deepEqual(await look(code(48)), [[10, '展开全部 48 行'], [48, '收起']]);

  const live = await browser.evaluate(`(() => {
    const out = [];
    for (const [text, end] of ${JSON.stringify([['开头\n\n' + items(7), 7], ['开头\n\n' + items(12), 5], [code(12), 12], [code(20), 10]])}) {
      const { root, view } = prose(), seen = new Set(), lost = [];
      const rows = () => root.querySelectorAll('li:not([hidden], .rest), code > span:not([hidden])');
      for (let k = 1; k <= text.length; k++) {
        view.set(text.slice(0, k), { streaming: true });
        for (const row of seen) if (!row.isConnected || row.hidden) { lost.push(row.textContent); seen.delete(row); }
        for (const row of rows()) seen.add(row);
      }
      view.set(text);
      for (const row of seen) if (!row.isConnected || row.hidden) lost.push(row.textContent);
      out.push([lost, rows().length === end, Boolean(root.querySelector('.all'))]);
      root.remove();
    }
    return out;
  })()`);
  assert.deepEqual(live, [[[], true, false], [[], true, true], [[], true, false], [[], true, true]]);
});

test('很窄时整列都是源码位置的一列并到名字下面，数字列和车型列不占多余的宽度', async t => {
  const browser = await prosePage(t);
  if (!browser) return;
  const text = '开头\n\n| 车型 | 函数 | 周期 | 位置 |\n|---|---|--:|---|\n| x223 | `Shift_CtrlMain` | 10 | `vehicle/x223/app/shift_ctrl.c:21` |\n| x222 | `Shift_CtrlMain` | 10 | `vehicle/x222/app/shift_ctrl.c:9` |';
  const shape = await browser.evaluate(`(() => {
    const { root, view } = prose();
    view.set(${JSON.stringify(text)});
    const table = root.querySelector('table'), out = { widths: ['--mw', '--mn'].map(name => parseInt(table.style.getPropertyValue(name))), locc: root.querySelectorAll('.locc').length, loc2: [...root.querySelectorAll('.loc2')].map(el => el.textContent) };
    root.remove();
    return out;
  })()`);
  assert.ok(shape.widths[1] < shape.widths[0] && shape.widths[1] < 220, JSON.stringify(shape));
  assert.deepEqual([shape.locc, shape.loc2], [3, ['shift_ctrl.c:21', 'shift_ctrl.c:9']], '车型已经单独成格，位置前面不再写');
});
