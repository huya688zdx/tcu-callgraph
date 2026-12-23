import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadModel } from '../src/core/index.js';
import { lex } from '../src/core/lexer.js';
import { expandSeq, fileMacroScope, preprocess } from '../src/core/preproc.js';

function project(t, files, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-macros-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  const model = loadModel(root, options);
  return (id, kinds = ['direct', 'macro']) => (model._index.outAdj.get(id) || [])
    .filter(e => kinds.includes(e.kind)).map(e => e.callee);
}
const macrosOf = (source, options) => {
  const macros = fileMacroScope(new Map(), new Map(), { trackPositions: true });
  preprocess(lex(source), macros, 'a.c', options);
  return macros;
};

test('互斥分支里的宏取会编译的那一份，不再是后写的盖掉先写的', t => {
  const calls = project(t, { 'a.c': `
#ifndef NO_ASSERT
#define CHECK(x) do { if (!(x)) Assert_Fail(); } while (0)
#else
#define CHECK(x)
#endif
#define CORES 1
#if (CORES > 1)
#define LOCK() Spin_Lock()
#else
#define LOCK() Irq_Disable()
#endif
void run(void) { CHECK(1); LOCK(); }` });
  assert.deepEqual(calls('a.c::run'), ['Assert_Fail', 'Irq_Disable']);
});

test('用户配置先定义、默认头文件后定义时，#ifndef 里的默认值不生效', t => {
  const calls = project(t, {
    'a_config.h': '#define USE_FAST 0\n',
    'b_defaults.h': '#ifndef USE_FAST\n#define USE_FAST 1\n#endif\n#if USE_FAST\n#define STEP() Step_Fast()\n#else\n#define STEP() Step_Slow()\n#endif\n',
    'c.c': '#include "a_config.h"\n#include "b_defaults.h"\nvoid run(void) { STEP(); }',
  });
  assert.deepEqual(calls('c.c::run'), ['Step_Slow']);
});

test('只在未启用分支里定义的别名宏不改变已有函数的调用', t => {
  const calls = project(t, {
    'mpu.h': '#if (USING_MPU == 1)\n#define Task_Resume MPU_Task_Resume\n#define Queue_Send(q, x) MPU_Queue_Send((q), (x))\n#define current Task_Current()\n#endif\n',
    'os.c': `#include "mpu.h"
int *current;
int Task_Resume(void) { return 0; }
int Queue_Send(int q, int x) { return q; }
#define YIELD() do { if (Task_Resume() == 0) Port_Yield(); } while (0)
void run(void) { Task_Resume(); Queue_Send(next(), 2); YIELD(); *current = 1; }`,
  });
  assert.deepEqual(calls('os.c::run'), ['Task_Resume', 'Queue_Send', 'next', 'Task_Resume', 'Port_Yield']);
});

test('只在条件分支里定义、工程里没有同名函数的宏仍然展开', t => {
  const calls = project(t, { 'a.c': `
#ifdef DEBUG
#define TRACE(x) Trace_Write(x)
#define MARK Trace_Mark()
#endif
void run(void) { TRACE(value()); MARK; }` });
  assert.deepEqual(calls('a.c::run'), ['Trace_Write', 'value', 'Trace_Mark']);
});

test('构建配置里无法判定的分支保留展开结果，但不拿来判定别的条件', t => {
  const macros = macrosOf(`#ifndef HOOK
#define HOOK(x) Hook_Run(x)
#endif
#if UNKNOWN_FLAG
#define ASSERT(x) Assert_Fail(x)
#else
#define ASSERT(x) ((void)0)
#endif`, { pruneInactive: true, hasUnresolvedIncludes: () => true });
  const expand = text => expandSeq(lex(text).map(tk => ({ ...tk, line: 99 })), macros).map(tk => tk.v).join(' ');
  assert.equal(expand('HOOK(1)'), 'Hook_Run ( 1 )');
  assert.equal(expand('ASSERT(1)'), '( ( void ) 0 )');
  assert.equal(macros.isUnknown('HOOK', 99), true);
});

test('缺少系统头文件的构建配置不把工程宏当成外部函数', t => {
  const calls = project(t, {
    'main.c': '#include <string.h>\n#ifndef COVERAGE\n#define COVERAGE()\n#endif\n#ifndef GUARD_ENTER\n#define GUARD_ENTER() Irq_Off()\n#endif\nvoid run(void) { COVERAGE(); GUARD_ENTER(); }',
  }, { parserId: 'builtin', parserOptions: { buildProfileId: 'p', defines: ['X=1'] } });
  assert.deepEqual(calls('main.c::run'), ['Irq_Off']);
});

test('实参先完整展开再代入，同名宏可以嵌套使用', () => {
  const macros = macrosOf('#define ALIGN(x) round_up(x)\n#define SIZE ALIGN(4)\n#define STR(x) #x\n#define CAT(a, b) a##b\n#define NAME foo');
  const expand = text => expandSeq(lex(text).map(tk => ({ ...tk, line: 99 })), macros).map(tk => tk.v).join(' ');
  assert.equal(expand('ALIGN(SIZE)'), 'round_up ( round_up ( 4 ) )');
  assert.equal(expand('ALIGN(ALIGN(1))'), 'round_up ( round_up ( 1 ) )');
  assert.equal(expand('STR(NAME) CAT(NAME, 1)'), '"NAME" NAME1');
});

test('自我引用和层层翻倍的宏在预算内结束', () => {
  const lines = ['#define A0 x'];
  for (let i = 1; i <= 12; i++) lines.push(`#define A${i} ${Array(10).fill(`A${i - 1}`).join(' ')}`);
  const macros = macrosOf(lines.join('\n') + '\n#define SELF(x) SELF(x) + 1');
  const at = text => lex(text).map(tk => ({ ...tk, line: 99 }));
  const started = performance.now();
  assert.ok(expandSeq(at('A12'), macros).length < 3e6);
  assert.deepEqual(expandSeq(at('SELF(2)'), macros).map(tk => tk.v), ['SELF', '(', '2', ')', '+', '1']);
  assert.ok(performance.now() - started < 5000);
});

test('(T)(x) 中的未知类型名是转换，已声明的函数和函数指针仍是调用', t => {
  const calls = project(t, { 'a.c': `
extern int run(int x);
void f(int x) {
  y = (vendor_u16)(x + 1);
  z = (UINT)(read(x));
  (run)(x);
}` });
  assert.deepEqual(calls('a.c::f'), ['read', 'run']);
});
