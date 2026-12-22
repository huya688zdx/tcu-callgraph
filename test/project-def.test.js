import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { decodeSource, scanSources } from '../src/core/index.js';
import { parseProjectDef, plainName, tableCandidates } from '../src/core/project-def.js';
import { listProjectDefs } from '../src/core/source-files.js';
import { cacheKey } from '../src/core/store.js';
import { writeProject } from './fixtures/variant-project.js';

const project = entries => new Map(Object.entries(entries));

// 用户给出的写法：节名、#soft、空行，然后一个车型一行。
const quoted = '[general data]\r\n#soft\r\n\r\n\r\n    X222      F21_555       222   AB      \r\n    x333      F21_556       333   AC      16M\r\n';
// 两个车型没有任何同名文件和函数，只看源码无从知道它们互斥。
const alone = (a = 'x222', b = 'X333') => ({
  [`vehicle/${a}/map.c`]: 'int Map222(int x) { return x; }\n', [`vehicle/${b}/ctrl.c`]: 'int Ctrl333(int x) { Lib_Log(); return x; }\n',
  'vehicle/common/base.c': 'int Base(void) { return 0; }\n', 'lib/log.c': 'void Lib_Log(void) {}\n',
  'app/main.c': 'int main(void) { Lib_Log(); return Map222(1) + Ctrl333(2) + Base(); }\n',
});

test('按节、注释和空白拆行；制表符、全角空格、CRLF、BOM 和行尾注释都不影响', () => {
  assert.deepEqual(parseProjectDef(quoted), [{ name: 'general data', rows: [
    { line: 5, cells: ['X222', 'F21_555', '222', 'AB'] }, { line: 6, cells: ['x333', 'F21_556', '333', 'AC', '16M'] }] }]);
  const messy = '\ufefforphan 1\n[ a ]\n\tX222\t\tF21#5　222  // 备注\r\n"X333", F21 ;X444\n; X555\n # X666\r\n[b]\rhttp://x/y  1\n[a] \nX777\n[';
  assert.deepEqual(parseProjectDef(messy).map(({ name, rows }) => [name, rows.map(row => row.cells)]), [
    ['', [['orphan', '1']]], ['a', [['X222', 'F21#5', '222'], ['X333', 'F21'], ['X777']]], ['b', [['http://x/y', '1']]]]);
  assert.deepEqual(parseProjectDef(''), []);
  assert.equal(plainName(' Ｘ-222_a '), 'x222a');
});

test('Shift-JIS、GBK 和 UTF-8 的说明文字不影响 ASCII 列', () => {
  const sjis = Buffer.from([0x8b, 0x40, 0x8e, 0xed]), gbk = Buffer.from([0xb3, 0xb5, 0xd0, 0xcd]), gbkBox = Buffer.from([0xb1, 0xe4, 0xcb, 0xd9, 0xcf, 0xe4]);
  const file = (word, head = word) => Buffer.concat([Buffer.from('['), head, Buffer.from(']\n#'), word, Buffer.from('\nX222\tF21_555\t222\tAB\t'), word, Buffer.from(' ; '), word, Buffer.from('\n')]);
  for (const bytes of [file(sjis), file(gbk), file(gbk, gbkBox), file(Buffer.from('機種')), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), file(Buffer.from('车型'))])]) {
    const [section, ...rest] = parseProjectDef(decodeSource(bytes));
    assert.equal(rest.length, 0);
    assert.deepEqual(section.rows.map(row => row.cells.slice(0, 4)), [['X222', 'F21_555', '222', 'AB']]);
  }
});

test('主键列由数据决定：与目录名对上的不同名字最多的那一列', () => {
  const defs = [{ rel: 'Project.def', sections: parseProjectDef('[modules]\napp 1\nlib 2\ncommon 3\n[general data]\nF1 app X-222 lib\nF2 app x_333 lib\nF3 lib X444 app\n') }];
  const directories = new Set(['app', 'lib', 'common', 'x222', 'x333']);
  const [first, ...rest] = tableCandidates(defs, key => directories.has(key));
  assert.deepEqual([first.section, first.column, [...first.keys]], ['general data', 2, ['x222', 'x333']]);
  assert.deepEqual(rest, [], '通用目录名不参与对照');
});

test('扫描单独交出 Project.def，改动它会换掉解析缓存的 key', (t) => {
  const dir = writeProject(project({ ...alone(), 'cfg/Project.def': quoted }), t), at = path.join(dir, 'cfg/Project.def');
  const key = () => {
    const defs = [], files = scanSources(dir, [], defs);
    assert.deepEqual(defs.map(def => def.rel), ['cfg/Project.def']);
    assert.ok(files.every(file => /\.[ch]$/.test(file.rel)));
    return [cacheKey([...files, ...defs]), cacheKey(files)];
  };
  assert.deepEqual(listProjectDefs(dir), [{ rel: 'cfg/Project.def', abs: at }]);
  const before = key();
  fs.writeFileSync(at, quoted.replace('X222', 'X777'));
  const after = key();
  assert.notEqual(after[0], before[0]);
  assert.equal(after[1], before[1], '没有 Project.def 的工程 key 不变');
});
