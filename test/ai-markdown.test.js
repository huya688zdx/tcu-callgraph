import test from 'node:test';
import assert from 'node:assert/strict';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { createMarkdownParser, renderMarkdown } from '../web/lib/ai-markdown.js';

// 在 Node 和浏览器里都要用同一套随机文档，写成可序列化的函数。
function randomDocument(seed) {
  const next = n => { seed = (seed + 0x6d2b79f5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) % n; };
  const words = ['函数', '`Shift_Main`', '**10ms**', '**加`粗`**', 'a|b', '|', '---', '- ', '1. ', '> ', '# ', '###### ', '```', '``', '<b>', '&amp;', '*', '日本語', 'x < y && z', "it's", '"q"', '\\|', ' ', '\t'];
  const line = () => Array.from({ length: next(6) }, () => words[next(words.length)]).join(['', ' '][next(2)]);
  const blocks = [
    () => line(), () => '', () => '## 标题 ' + line(), () => '> ' + line() + '\n> ' + line(),
    () => Array.from({ length: 1 + next(4) }, () => ['- ', '* ', '1. ', '2. '][next(4)] + line()).join('\n'),
    () => '| 甲 | 乙 |\n|---|:-:|\n' + Array.from({ length: next(4) }, () => '| ' + line() + ' | ' + line() + ' |').join('\n'),
    () => '```c\n' + Array.from({ length: next(5) }, () => next(4) ? '  int x = ' + line() + ';' : '').join('\n') + (next(4) ? '\n```' : ''),
    () => 'a | b\n--|--\nc | d\n尾行', () => '   ' + line(),
  ];
  const text = Array.from({ length: 1 + next(9) }, () => blocks[next(blocks.length)]()).join(['\n', '\n\n', '\r\n'][next(3)]);
  const chunks = [];
  for (let i = 0; i < text.length;) { const size = 1 + next([2, 9, 60][next(3)]); chunks.push(text.slice(i, i + size)); i += size; }
  return { text, chunks };
}

test('逐段接收时，任何时刻的内容都与整篇渲染一致', () => {
  for (let seed = 1; seed <= 1500; seed++) {
    const { text, chunks } = randomDocument(seed);
    const parser = createMarkdownParser();
    let received = '';
    for (const chunk of chunks) {
      parser.append(chunk);
      received += chunk;
      assert.equal(parser.html, renderMarkdown(received.replace(/\r$/, '')), `seed ${seed}: ${JSON.stringify(received)}`);
    }
    assert.equal(parser.text.replace(/\r\n?/g, '\n'), text.replace(/\r\n?/g, '\n'));
  }
});

test('Markdown 基本结构与转义', () => {
  assert.equal(renderMarkdown('# 标题\n正文 <b>\n第二行\n\n- 一\n- 二\n1. 甲'),
    '<h4 class="ai-md-h">标题</h4><p>正文 &lt;b&gt;<br>第二行</p><ul><li>一</li><li>二</li></ul><ol><li>甲</li></ol>');
  assert.equal(renderMarkdown('```c\nif (a < b) {\n\n\n}\n```\n> 引用\n> 续行'),
    '<pre class="ai-md-pre"><code>if (a &lt; b) {\n\n\n}</code></pre><blockquote class="ai-md-quote">引用<br>续行</blockquote>');
  assert.equal(renderMarkdown('甲 | 乙\n--|--:\n1 | 2'),
    '<div class="ai-table-wrap"><table class="ai-md-table"><thead><tr><th>甲</th><th style="text-align:right">乙</th></tr></thead><tbody><tr><td>1</td><td style="text-align:right">2</td></tr></tbody></table></div>');
  assert.equal(renderMarkdown(' \n\n'), '');
});

test('浏览器中逐段更新的 DOM 与整篇渲染相同，已显示的节点和选区保持不变', async t => {
  try { resolveChromePath(); } catch (error) { return t.skip(error.message); }
  const srv = await launchServer();
  t.after(srv.close);
  const browser = await launchCdp({ url: srv.baseUrl });
  t.after(() => browser.close());
  await browser.waitFor('Boolean(window.__cg?.view)');
  const failures = await browser.evaluate(`(async () => {
    const { createMarkdownView, renderMarkdown } = await import('/lib/ai-markdown.js');
    ${randomDocument}
    const inline = text => text.split(/(\`[^\`]+\`|\\*\\*[^*]+\\*\\*)/).map((part, i) => { const d = document.createElement('i'); d.textContent = i % 2 ? part.slice(1, -1) : part; return i % 2 ? '<code>' + d.innerHTML + '</code>' : d.innerHTML; }).join('');
    const failures = [];
    for (let seed = 1; seed <= 1200 && failures.length < 3; seed++) {
      const { chunks } = randomDocument(seed);
      const root = document.createElement('div'), expected = document.createElement('div');
      const view = createMarkdownView(root, inline);
      let received = '';
      for (const chunk of chunks) {
        view.append(chunk);
        received += chunk;
        expected.innerHTML = renderMarkdown(received.replace(/\\r$/, ''), inline);
        if (root.innerHTML !== expected.innerHTML) { failures.push({ seed, received, actual: root.innerHTML, expected: expected.innerHTML }); break; }
      }
    }
    return failures;
  })()`);
  assert.deepEqual(failures, []);

  const kept = await browser.evaluate(`(async () => {
    const { createMarkdownView } = await import('/lib/ai-markdown.js');
    const root = document.body.appendChild(document.createElement('div'));
    const view = createMarkdownView(root);
    view.append('第一段文字\\n\\n\`\`\`c\\nint a;\\n');
    const paragraph = root.querySelector('p'), code = root.querySelector('code');
    getSelection().setBaseAndExtent(paragraph.firstChild, 1, code.firstChild, 3);
    const before = getSelection().toString();
    let mutations = 0;
    const observer = new MutationObserver(list => { mutations += list.length; });
    observer.observe(root, { childList: true, subtree: true });
    for (let i = 0; i < 400; i++) view.append('int v' + i + ' = ' + i + ';\\n');
    view.append('\`\`\`\\n尾段');
    for (let i = 0; i < 200; i++) view.append('字');
    await new Promise(resolve => setTimeout(resolve));
    const result = { same: root.querySelector('p') === paragraph && root.querySelector('code') === code, selection: getSelection().toString() === before && before.includes('int'), mutations, text: code.textContent.length };
    root.remove();
    return result;
  })()`);
  assert.equal(kept.same, true);
  assert.equal(kept.selection, true, '更新后选中的文字应保持不变');
  assert.ok(kept.mutations < 10, `${kept.mutations} 次节点增删`);
});
