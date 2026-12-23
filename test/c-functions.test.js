import test from 'node:test';
import assert from 'node:assert/strict';
import { findFunctions, scanCalls } from '../src/core/extract.js';
import { lex } from '../src/core/lexer.js';
import { fileMacroScope, preprocess } from '../src/core/preproc.js';

/** 单文件提取：函数名 → { 行号范围, 直接写出的调用 } */
function parse(source, file = 'a.c') {
  const macros = fileMacroScope(new Map(), new Map(), { trackPositions: true });
  const { tokens } = preprocess(lex(source, file), macros, file);
  return findFunctions(tokens, file).map(fn => {
    const calls = [];
    scanCalls(tokens.slice(fn.bodyStart + 1, fn.bodyEnd), { macros }, calls);
    return { ...fn, lines: [fn.line, fn.endLine], calls: calls.map(c => c.callee ?? c.via) };
  });
}
const names = (source, file) => parse(source, file).map(f => f.name);
const summary = (source, file) => Object.fromEntries(parse(source, file).map(f => [f.name, f.calls]));

test('#if / #else 各开一次花括号时，函数不吞掉文件剩余部分', () => {
  const source = `void a(void) {
#if A
  if (x()) {
#else
  if (y()) {
#endif
    work();
  }
}
void b(void) { next(); }`;
  assert.deepEqual(summary(source), { a: ['x', 'y', 'work'], b: ['next'] });
  assert.deepEqual(parse(source).map(f => f.lines), [[1, 9], [10, 10]]);
});

test('三条以上分支、嵌套分支和 } else { 跨分支时括号仍配平', () => {
  assert.deepEqual(summary(`void a(void) {
  if (q) {
    one();
#if A
  } else if (x()) {
#elif B
# if C
  } else if (z()) {
# else
  } else {
# endif
#else
  }
  {
#endif
    two();
  }
}
void b(void) { next(); }`), { a: ['one', 'x', 'z', 'two'], b: ['next'] });
});

test('相同条件前后取同一条分支：#ifdef A 打开的括号由 #ifdef A 关闭', () => {
  assert.deepEqual(summary(`void a(void) {
#ifdef A
  if (x) {
#endif
    one();
#if defined(A)
  }
#endif
#ifndef A
  if (y) {
#endif
    two();
#if !defined(A)
  }
#endif
  three();
}
void b(void) { next(); }`), { a: ['one', 'two', 'three'], b: ['next'] });
});

test('两条分支各写一个函数头、共用函数体时，两个名字都可见', () => {
  for (const [open, shared] of [['', '{\n'], [' {', '']]) {
    const source = `#ifdef STANDALONE\nstatic int first(int a)${open}\n#else\nint second(char *b)${open}\n#endif\n${shared}  work();\n}\nvoid b(void) { next(); }`;
    assert.deepEqual(summary(source), { first: ['work'], second: ['work'], b: ['next'] });
    const [first, second] = parse(source);
    assert.deepEqual([first.isStatic, first.params, first.cond], [true, ['a'], 'STANDALONE']);
    assert.deepEqual([second.isStatic, second.params, second.cond], [false, ['b'], '!(STANDALONE)']);
  }
});

test('恒假分支里的代码不产生函数和调用', () => {
  assert.deepEqual(summary(`#if 0 /* disabled */
void dead(void) { gone(); }
#elif 1
void live(void) { run(); }
#else
void never(void) { gone(); }
#endif
void c(void) {
#if (0)
  gone();
#endif
#if 0 && FEATURE
  gone();
#endif
#if 1 || FEATURE
  kept();
#else
  gone();
#endif
}`), { live: ['run'], c: ['kept'] });
});

test('#else 的条件是整个表达式取反', () => {
  const [fn] = parse('#if !A && B\n#else\nvoid f(void) { }\n#endif');
  assert.equal(fn.cond, '!(!A && B)');
});

test('少一个右花括号只影响当前函数', () => {
  const source = `void a(void)
{
  if (x) {
    one();
}

void b(void)
{
  two();
}

static int c(void) { return three(); }`;
  assert.deepEqual(summary(source), { a: ['one'], b: ['two'], c: ['three'] });
  assert.deepEqual(parse(source).map(f => f.lines), [[1, 5], [7, 10], [12, 12]]);
});

test('多余的右花括号和未闭合的圆括号不影响后面的函数', () => {
  assert.deepEqual(summary('void a(void) { one(); } }\nvoid b(void) { two(; }\nvoid c(void) { three(); }'),
    { a: ['one'], b: ['two'], c: ['three'] });
});

test('extern "C" 与命名空间不改变文件作用域', () => {
  const macros = new Map();
  const { tokens } = preprocess(lex('#ifdef __cplusplus\nextern "C" {\n#endif\nint speed;\nvoid a(void) { }\n#ifdef __cplusplus\n}\n#endif'), macros, 'a.h');
  let depth = 0, seen;
  for (const t of tokens) { if (t.v === '{') depth++; if (t.v === '}') depth--; if (t.v === 'speed') seen = depth; }
  assert.equal(seen, 0);
  assert.deepEqual(names('namespace hal { namespace can { void a() { } } }\nvoid b() { }', 'a.cpp'), ['a', 'b']);
});

test('AUTOSAR 内存类宏定义的函数在缺少 Compiler.h 时也能识别', () => {
  const source = `FUNC(void, COM_CODE) Com_MainFunctionTx(void) { Com_Send(); }
STATIC FUNC(Std_ReturnType, COM_CODE) Com_Copy(P2VAR(uint8, AUTOMATIC, COM_VAR) dest, VAR(uint8, AUTOMATIC) len) { return E_OK; }
FUNC_P2CONST(uint8, AUTOMATIC, COM_CODE) Com_Name(void) { return 0; }
static FUNC(void, COM_CODE)
Com_Split(void)
{ Com_Send(); }`;
  assert.deepEqual(parse(source).map(f => [f.name, f.isStatic, f.params]), [
    ['Com_MainFunctionTx', false, []], ['Com_Copy', true, ['dest', 'len']], ['Com_Name', false, []], ['Com_Split', true, []]]);
});

test('各家编译器的中断函数写法', () => {
  const source = `__interrupt void ti_isr(void) { a(); }
interrupt void hc12_isr(void) { a(); }
interrupt 8 void hc12_vector(void) { a(); }
@far @interrupt void cosmic_isr(void) { a(); }
void c51_isr(void) interrupt 5 using 1 { a(); }
interrupt(0x20) void c166_isr(void) { a(); }
void __attribute__((interrupt("IRQ"))) gcc_isr(void) { a(); }
void __irq keil_isr(void) { a(); }
INTERRUPT_HANDLER(stm8_isr, 23) { a(); }`;
  assert.deepEqual(parse(source).map(f => [f.name, !!f.isrDeclaration]), [
    'ti_isr', 'hc12_isr', 'hc12_vector', 'cosmic_isr', 'c51_isr', 'c166_isr', 'gcc_isr', 'keil_isr', 'stm8_isr',
  ].map(name => [name, true]));
});

test('复杂声明符：返回函数指针、返回数组指针、带括号的函数名', () => {
  const found = parse(`void (*install(int id, void (*fn)(int)))(int) { return fn; }
int (*row(void))[3] { return t; }
char *(*(*deep(int n))(void))(char) { return 0; }
int (min)(int a, int b) { return a; }
const struct Node * const *find(struct Node **list) { return list; }`);
  assert.deepEqual(found.map(f => [f.name, f.params]), [
    ['install', ['id', 'fn']], ['row', []], ['deep', ['n']], ['min', ['a', 'b']], ['find', ['list']]]);
});

test('老式定义：参数类型写在括号后面，或完全省略返回类型', () => {
  const found = parse(`int add(a, b)
  int a, b;
{ return a + b; }
main() { add(1, 2); }
apply(fn, arg) void (*fn)(); char *arg; { (*fn)(arg); }`);
  assert.deepEqual(found.map(f => [f.name, f.params, f.line]), [['add', ['a', 'b'], 1], ['main', [], 4], ['apply', ['fn', 'arg'], 5]]);
});

test('控制语句、初始化列表和结构体定义不当成函数', () => {
  assert.deepEqual(names(`struct PACKED(4) Frame { int a; };
typedef enum { A, B } Mode;
const Row table[] = { ROW(A) { 1, 2 }, { 3 } };
int x = CHECK(1) ? 2 : 3;
struct __attribute__((packed)) Raw { int b; };
void f(void) { for (;;) { } do { } while (0); switch (x) { default: ; } }`), ['f']);
});

test('宏生成的函数：整个定义、函数头、花括号藏在宏里', () => {
  const found = parse(`#define DEFINE_ISR(name, body) void name##_isr(void) { body(); }
DEFINE_ISR(can, Can_Handle)
#define TASK_FUNCTION(fn, arg) void fn(void *arg)
static TASK_FUNCTION(idle, params)
{
  spin();
}
#define BEGIN {
#define END }
void legacy(void) BEGIN
  if (x) BEGIN one(); END
END
void after(void) { two(); }`);
  assert.deepEqual(found.map(f => [f.name, f.calls, f.isStatic]), [
    ['can_isr', ['Can_Handle'], false], ['idle', ['spin'], true], ['legacy', ['one'], false], ['after', ['two'], false]]);
  assert.deepEqual(found.map(f => f.lines), [[2, 2], [4, 7], [10, 12], [13, 13]]);
});

test('测试框架一类未定义的包装宏取实参作函数名，收尾宏不当成返回类型', () => {
  assert.deepEqual(names(`START_TEST(first) { a(); }
END_TEST
START_TEST(second) { b(); }
END_TEST
TEST_F(Suite, Case) { c(); }
VOID Plain(x) int x; { }
MAIN_LOOP() { }`), ['first', 'second', 'Suite_Case', 'Plain', 'MAIN_LOOP']);
});

test('与函数式宏同名的普通定义保留原名', () => {
  assert.deepEqual(names('#define xQueueCreate(a, b) xQueueGenericCreate((a), (b), 0)\nvoid *xQueueCreate(int a, int b) { return 0; }'), ['xQueueCreate']);
});

test('汇编函数和汇编块不产生调用，也不破坏后面的解析', () => {
  assert.deepEqual(summary(`__asm void SVC_Handler(void) {
  LDR R0, =count ; don't call (this)
  STMIA R0!, {R4-R7}
}
#pragma asm
  jmp } (x)
#pragma endasm
void f(void) { __asm { mov eax, foo(1) } asm volatile("bl x" :: "r"(operand())); g(); }`),
  { SVC_Handler: [], f: ['operand', 'g'] });
});

test('NMI 一类带尾置段属性的函数名不被属性宏取代', () => {
  assert.deepEqual(names(`void Fast_Isr(void) SECTION_RAM(".fast") { }
void Boot(void) __attribute__((section(".boot"))) { }
int Checked(int a) NOEXCEPT_MACRO { }`), ['Fast_Isr', 'Boot', 'Checked']);
});
