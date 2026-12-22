import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeSource } from '../src/core/index.js';
import { parseProjectDef, plainName, tableCandidates } from '../src/core/project-def.js';

// 用户给出的写法：节名、#soft、空行，然后一个车型一行。
const quoted = '[general data]\r\n#soft\r\n\r\n\r\n    X222      F21_555       222   AB      \r\n    x333      F21_556       333   AC      16M\r\n';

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
