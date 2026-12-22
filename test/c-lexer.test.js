import test from 'node:test';
import assert from 'node:assert/strict';
import { lex } from '../src/core/lexer.js';
import { preprocess } from '../src/core/preproc.js';

const values = src => lex(src).map(t => t.v);
const at = (src, v) => { const t = lex(src).find(t => t.v === v); return t && [t.line, t.col]; };

test('指令行上的块注释跨行时，注释剩余部分不当成代码', () => {
  const src = '#define A 1 /* first\n it\'s { not code */\nint after;';
  const macros = new Map();
  const { tokens } = preprocess(lex(src), macros, 'a.c');
  assert.deepEqual(tokens.map(t => t.v), ['int', 'after', ';']);
  assert.equal(macros.get('A').raw, '1');
  assert.deepEqual(at(src, 'after'), [3, 5]);
});

test('指令里的字符串保留 // 和 /*，落单的撇号不屏蔽后面的注释', () => {
  const macros = new Map();
  preprocess(lex('#define URL "http://x/*" // tail\n#define N 2 /* don\'t */\n#error don\'t /* open\n close */\nint x;'), macros, 'a.c');
  assert.equal(macros.get('URL').raw, '"http://x/*"');
  assert.equal(macros.get('N').raw, '2');
  assert.deepEqual(values('#error don\'t /* open\n close */\nint x;').slice(1), ['int', 'x', ';']);
});

test('行首注释之后的 # 仍是预处理指令', () => {
  assert.deepEqual(lex('/* c */ #define A 1\nint x;').map(t => t.t), ['preproc', 'id', 'id', 'punct']);
});

test('续行可带行尾空白，出现在普通代码和单行注释里时行号不变', () => {
  assert.deepEqual(values('int foo \\\n (int a);'), ['int', 'foo', '(', 'int', 'a', ')', ';']);
  const macros = new Map();
  preprocess(lex('#define RUN(x) \\  \n  go(x)\nint y;'), macros, 'a.c');
  assert.equal(macros.get('RUN').raw, 'go(x)');
  assert.deepEqual(values('// comment \\\n still comment\nint a;'), ['int', 'a', ';']);
  assert.deepEqual(at('#define R \\\r\n x\r\nint y;', 'y'), [3, 5]);
});

test('Shift-JIS 与误解码的 GBK 注释以 0x5C 结尾时不吞掉下一行', () => {
  // 「表」的 Shift-JIS 编码是 95 5C；GBK 文件被当成 CP932 解码后，0x5C 会露出成反斜杠。
  assert.deepEqual(values('// 状態表\nint a;'), ['int', 'a', ';']);
  assert.deepEqual(values('// ﾗ\\\nint a;'), ['int', 'a', ';']);
});

test('双字符标点与原符号等价，C++ 的 <:: 不是方括号', () => {
  assert.deepEqual(values('%:define A 1\nint a<:2:> = <% 1 %>;').slice(1),
    ['int', 'a', '[', '2', ']', '=', '{', '1', '}', ';']);
  assert.deepEqual(values('v<::T> x;'), ['v', '<', '::', 'T', '>', 'x', ';']);
});

test('数字包含小数点开头、指数符号和分隔符', () => {
  assert.deepEqual(values("x = .5f + 1e-3 + 0x1p+4 + 1'000 - 0xE+1;"),
    ['x', '=', '.5f', '+', '1e-3', '+', '0x1p+4', '+', "1'000", '-', '0xE', '+', '1', ';']);
});

test('标识符允许 $ 与非 ASCII 字符，全角空格、换页符和 BOM 是空白', () => {
  assert.deepEqual(values('\ufeffvoid\f$Sub$$main(int　速度);'), ['void', '$Sub$$main', '(', 'int', '速度', ')', ';']);
});

test('单独的 CR 也换行，和按行读取源码的口径一致', () => {
  assert.deepEqual(values('// a\rint b;\r#define C 1\rint d;').filter(v => !v.startsWith('#')), ['int', 'b', ';', 'int', 'd', ';']);
  assert.deepEqual(at('// a\rint b;\rint d;', 'd'), [3, 5]);
});

test('C++ 原始字符串整体是一个 token', () => {
  const tokens = lex('auto s = R"x( " } \\ \n)" )x"; int y;');
  assert.equal(tokens[3].t, 'str');
  assert.deepEqual(tokens.slice(4).map(t => t.v), [';', 'int', 'y', ';']);
  assert.equal(tokens.at(-1).line, 2);
});

test('宏体汇编注释里的撇号只影响所在物理行', () => {
  const macros = new Map();
  preprocess(lex("#define SAVE() do { \\\n ; can't move \\\n push r0 \\\n} while (0)"), macros, 'a.c');
  const braces = macros.get('SAVE').body.filter(t => '{}'.includes(t.v)).map(t => t.v);
  assert.deepEqual(braces, ['{', '}']);
});
