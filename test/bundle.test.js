import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle, printTokens, stringsIn, tokenize } from '../web/lib/bundle.js';

const lib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web/lib');

test('打包代码：只留用到的声明，注释去掉，字符串、正则和模板原样保留', async () => {
  const files = { '/m/entry.js': `import { used, again as twice } from './a.js';\n/* 注释 */ window.result = [used(3), twice\`x\${ { a: 1 }.a }}\`, 6 / 2 / 1, /[/"]\\/x/g.test('"/x'), 'it\\'s // not a comment'];`,
    '/m/a.js': `import { deep } from './b.js';\nconst unused = () => deep.nothing;\nlet count = 0; // 尾注\nexport const used = (n) => { count += n;\n  return count\n    + deep };\nfunction again(parts, value) { return parts.join('|') + value; }\nexport function dropped() { return unused(); }\ndocument.never;\nexport { again };`.replace('document.never;\n', ''),
    '/m/b.js': `export const deep = 4, spare = 5;\nexport class Never {}` };
  const code = await bundle('/m/entry.js', async (url) => files[url]), window = {};
  new Function('window', code)(window);
  assert.deepEqual(window.result, [7, 'x|}1', 3, true, "it's // not a comment"]);
  assert.doesNotMatch(code, /unused|dropped|Never|注释|尾注/);
  assert.ok(stringsIn(code).has('|'));
  await assert.rejects(bundle('/a.js', async (url) => (url === '/a.js' ? `import { b } from './b.js'; export const a = 1; b();` : `import { a } from './a.js'; export const b = () => a;`)), /互相依赖/);
  await assert.rejects(bundle('/a.js', async (url) => (url === '/a.js' ? `import { b } from './b.js'; b;` : 'export const c = 1;')), /没有导出 b/);
});

test('应用的每个模块去掉注释和空白后仍是同一段代码', () => {
  const same = (a, b) => a.length === b.length && a.every((t, i) => t.type === b[i].type && t.text === b[i].text);
  for (const name of fs.readdirSync(lib)) {
    const source = fs.readFileSync(path.join(lib, name), 'utf8'), tokens = tokenize(source), text = printTokens(tokens);
    assert.ok(same(tokenize(text), tokens), name);
    assert.ok(text.split('\n').length <= source.split('\n').length, name);
  }
});
