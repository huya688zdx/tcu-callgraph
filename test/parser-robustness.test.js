import test from 'node:test';
import assert from 'node:assert/strict';
import { assignCallGroups } from '../src/core/call-sequence.js';
import { collectDispatchDeclarations, collectEnumValues, findDispatchWrites, findFnPtrTables, findFunctions, findTypedefs, scanCalls } from '../src/core/extract.js';
import { lex } from '../src/core/lexer.js';
import { fileMacroScope, preprocess } from '../src/core/preproc.js';
import { taskDeclarations } from '../src/core/task-declarations.js';
import { collectTaskEvidence } from '../src/core/task-periods.js';
import { staticSchedule } from '../src/core/tcu-schedule.js';

/** 可复现的随机数：失败时按种子重放。 */
function random(seed) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)] };
}

/** 走完单文件的全部提取步骤，返回函数及其调用。 */
function parse(source, file = 'a.c') {
  const raw = lex(source, file);
  taskDeclarations(source, raw);
  const macros = fileMacroScope(new Map(), new Map(), { trackPositions: true });
  const { tokens } = preprocess(raw, macros, file);
  const { enumValues } = collectEnumValues(tokens, macros, []);
  findTypedefs(tokens, macros, enumValues);
  staticSchedule(tokens, file, macros);
  const scopes = new Set();
  const functions = findFunctions(tokens, file).map(fn => {
    const body = tokens.slice(fn.bodyStart + 1, fn.bodyEnd), calls = [];
    findFnPtrTables(body, file, { functionId: fn.name, macros, enumValues });
    scanCalls(body, { macros, enumValues, params: fn.params }, calls);
    findDispatchWrites(body, macros, [], enumValues);
    assignCallGroups(calls);
    collectTaskEvidence(fn, body, macros, calls);
    scopes.add(tokens[fn.bodyStart]);
    return { name: fn.name, calls: calls.map(call => `${call.orderGroup}:${call.callee ?? call.via}`) };
  });
  findFnPtrTables(tokens, file, { macros, enumValues });
  collectDispatchDeclarations(tokens, scopes, () => {}, macros, enumValues);
  return { tokens, functions };
}

function balanced(tokens) {
  const stack = [];
  for (const { t, v } of tokens) {
    if (t !== 'punct') continue;
    if ('([{'.includes(v)) stack.push(v);
    else if (')]}'.includes(v) && stack.pop() !== { ')': '(', ']': '[', '}': '{' }[v]) return false;
  }
  return !stack.length;
}

const ATOMS = ['{', '}', '(', ')', '[', ']', ';', ',', '#if A\n', '#else\n', '#endif\n', '#elif B\n', '#ifdef X\n', '#ifndef X\n',
  '#define X(a, b) a##b(\n', '#define Y {\n', '#define Z }\n', '\n', '\\\n', '/*', '*/', '//', '"', "'", 'int ', 'void ', 'f', '(void) {',
  'if (', 'for (;;) ', 'while (', 'else ', 'do ', 'return ', 'g(', 'x->y(', '(*p)(', '::', '<', '>', '=', '*', '&', '0x', '1e', '\0', '\ufffd',
  'enum {', 'struct S {', 'typedef ', 'static ', '__attribute__((', 'extern "C" {', 'namespace n {', 'case 1:', '?', ':', 'X(', 'Y ', 'Z ',
  '_Generic(', 'sizeof(', 'TASK(a) {', 'asm {', '#asm\n', '#endasm\n', '.a = ', 'operator', '~', 'R"('];

test('随机拼接的残缺源码不会让解析器崩溃，配平后的括号总是成对', () => {
  const rnd = random(20261222);
  for (let round = 0; round < 1500; round++) {
    const source = Array.from({ length: 1 + rnd.int(1 + rnd.int(400)) }, () => rnd.pick(ATOMS)).join('');
    let result;
    assert.doesNotThrow(() => { result = parse(source); }, `第 ${round} 组：${JSON.stringify(source)}`);
    assert.ok(balanced(result.tokens), `第 ${round} 组：${JSON.stringify(source)}`);
  }
});

/** 随机生成的函数体：语句、嵌套块和条件编译。 */
function statements(rnd, depth = 0) {
  return Array.from({ length: 1 + rnd.int(4) }, () => {
    const call = () => `call_${rnd.int(40)}(${rnd.int(2) ? `arg_${rnd.int(20)}(x)` : rnd.int(9)})`;
    const kind = rnd.int(depth > 2 ? 3 : 8);
    const indent = '  '.repeat(depth + 1);
    if (kind < 3) return `${indent}${rnd.pick(['', 'x = ', 'return ', '(void)'])}${call()};\n`;
    if (kind === 3) return `${indent}if (${call()}) {\n${statements(rnd, depth + 1)}${indent}} else {\n${statements(rnd, depth + 1)}${indent}}\n`;
    if (kind === 4) return `${indent}for (i = 0; i < ${call()}; i++) {\n${statements(rnd, depth + 1)}${indent}}\n`;
    if (kind === 5) return `#if OPTION_${rnd.int(3)}\n${indent}if (${call()}) {\n#else\n${indent}while (${call()}) {\n#endif\n${statements(rnd, depth + 1)}${indent}}\n`;
    if (kind === 6) return `#ifdef FLAG\n${statements(rnd, depth + 1)}#endif\n`;
    return `${indent}switch (x) {\n${indent}case 1:\n${statements(rnd, depth + 1)}${indent}  break;\n${indent}}\n`;
  }).join('');
}
const program = (rnd, count) => Array.from({ length: count }, (_, i) =>
  `${rnd.pick(['void', 'static int', 'uint16_t *', 'struct Row'])} fn_${i}(int x, char *p)\n{\n${statements(rnd)}}\n`);

test('一个函数写坏时，它前后的函数和调用保持不变', () => {
  const rnd = random(7);
  for (let round = 0; round < 250; round++) {
    const parts = program(rnd, 5);
    const clean = parse(parts.join('\n')).functions;
    assert.equal(clean.length, 5);
    const victim = 1 + rnd.int(3);
    const braces = [...parts[victim].matchAll(/[{}]/g)].map(m => m.index);
    const at = rnd.pick(braces.slice(1));
    const broken = [...parts];
    // 删掉一个花括号，或在同一位置多写一个。
    broken[victim] = rnd.int(2) ? parts[victim].slice(0, at) + parts[victim].slice(at + 1)
      : parts[victim].slice(0, at) + rnd.pick(['{', '}', '(']) + parts[victim].slice(at);
    const source = broken.join('\n');
    const after = new Map(parse(source).functions.map(fn => [fn.name, fn.calls]));
    for (const [i, fn] of clean.entries()) {
      if (i !== victim) assert.deepEqual(after.get(fn.name), fn.calls, `第 ${round} 组，坏函数 fn_${victim}，受影响 ${fn.name}：\n${source}`);
    }
  }
});

test('在任意 token 之间加注释、换行和续行，函数、调用与次序都不变', () => {
  const rnd = random(99);
  const noise = [' /* call_1(x); { */ ', '\n', ' \\\n ', ' // call_2( { "\n', '\t/* \' " */\t', '\n/* a\n * } b */\n', '\f', ' \r\n '];
  for (let round = 0; round < 150; round++) {
    const source = program(rnd, 3).join('\n');
    const expected = parse(source).functions;
    // 指令必须独占一行，只在普通代码行内插入。
    const noisy = source.split('\n').map(line => line.startsWith('#') ? line + rnd.pick(['', ' /* call_3(); */', ' // {', ' /* a\n { */'])
      : lex(line).map(t => t.v + (rnd.int(6) ? ' ' : rnd.pick(noise))).join('')).join('\n');
    assert.deepEqual(parse(noisy).functions, expected, `第 ${round} 组：\n${noisy}`);
  }
});

test('字符串和字符常量里的代码不产生调用或括号', () => {
  assert.deepEqual(parse(`void f(void) { log("a(); } \\" b()", '{', '"', '\\'', L"c("); done(); }\nvoid g(void) { end(); }`).functions,
    [{ name: 'f', calls: ['1:log', '2:done'] }, { name: 'g', calls: ['1:end'] }]);
});

test('病态输入的用时与长度成正比', () => {
  const rep = (text, n) => text.repeat(n);
  const cases = {
    嵌套圆括号: n => `void f(void) { x = ${rep('(', n)}g()${rep(')', n)}; }`,
    嵌套花括号: n => `void f(void) ${rep('{', n)}g();${rep('}', n)}`,
    嵌套条件编译: n => `${rep('#if A\n', n)}void f(void) { g(); }\n${rep('#endif\n', n)}`,
    连续else: n => `void f(void) { if (a) g(); ${rep('else if (b()) h(); ', n)} }`,
    单行长函数体: n => `void f(void) { ${rep('g(a, b); x = y; ', n)} }`,
    连续赋值: n => `void f(void) { ${rep('a = ', n)}b; }`,
    未闭合的函数: n => rep('void f(void) { if (x) {\n}\n', n),
    落单的括号: n => rep(') { ', n),
    宏链: n => `${Array.from({ length: n / 10 }, (_, i) => `#define A${i + 1} A${i}\n`).join('')}#define A0 g\nvoid f(void) { A${n / 10}(); }`,
  };
  for (const [name, make] of Object.entries(cases)) {
    const time = n => {
      const source = make(n);
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        parse(source);
        best = Math.min(best, performance.now() - start);
      }
      return best;
    };
    time(1000);
    const small = time(5000), large = time(20000);
    // 长度变为 4 倍：线性约 4 倍，平方约 16 倍。小用时按 10 ms 计，避开计时误差。
    assert.ok(large < Math.max(small, 10) * 11, `${name}：${small.toFixed(1)} ms → ${large.toFixed(1)} ms`);
  }
});
