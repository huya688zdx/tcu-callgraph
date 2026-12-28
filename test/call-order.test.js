import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callNumbers, callSequence } from '../src/core/call-sequence.js';
import { detectTasks } from '../src/core/detect-tasks.js';
import { displayEdgeLabels, labelText, visibleCallOrderMap } from '../src/core/labels.js';
import { loadModel } from '../src/core/index.js';

/** 函数体里各调用按求值次序分组后的名字。 */
function order(t, body, prelude = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-order-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'a.c'), `${prelude}\nvoid f(void) {\n${body}\n}\n`);
  const model = loadModel(root);
  return { model, groups: callSequence(model, 'a.c::f').map(group => group.map(call => call.name).sort()) };
}
const groups = (t, body, prelude) => order(t, body, prelude).groups;

test('实参先于调用本身，同级实参次序未定', t => {
  assert.deepEqual(groups(t, 'send(pack(read()), size()); next();'), [['read', 'size'], ['pack'], ['send'], ['next']]);
});

test('for 的第三个表达式在循环体之后，嵌套循环同理', t => {
  assert.deepEqual(groups(t, 'for (init(); more(); step()) { for (a(); b(); c()) work(); }\nafter();'),
    [['init'], ['more'], ['a'], ['b'], ['work'], ['c'], ['step'], ['after']]);
});

test('&&、||、?: 和逗号运算符规定先后，算术运算符不规定', t => {
  assert.deepEqual(groups(t, 'if (a() && b() || c()) d();\nx = e() ? g() : h();\ni(), j();\ny = k() + l();'),
    [['a'], ['b'], ['c'], ['d'], ['e'], ['g'], ['h'], ['i'], ['j'], ['k', 'l']]);
});

test('do-while 的条件在循环体之后，if 的条件在分支之前', t => {
  assert.deepEqual(groups(t, 'do { a(); } while (b());\nif (c()) { d(); } else { e(); }\nwhile (g()) h();\nreturn i();'),
    [['a'], ['b'], ['c'], ['d'], ['e'], ['g'], ['h'], ['i']]);
});

test('宏展开出的多个调用保留展开结果里的先后', t => {
  assert.deepEqual(groups(t, 'WITH_LOCK(work(value()));\ndone();',
    '#define WITH_LOCK(x) do { lock(); x; if (!unlock(id())) fail(); } while (0)'),
  [['lock'], ['value'], ['work'], ['id'], ['unlock'], ['fail'], ['done']]);
});

test('不带括号或自带分号的宏也占一个次序', t => {
  assert.deepEqual(groups(t, 'x = STATUS;\nLOCK\nwork();\nUNLOCK\nif (STATUS == 1) done();',
    '#define STATUS (*status())\n#define LOCK irq_off();\n#define UNLOCK irq_on();'),
  [['status'], ['irq_off'], ['work'], ['irq_on'], ['status'], ['done']]);
});

test('括号调用、下标调用和间接调用的实参先求值', t => {
  assert.deepEqual(groups(t, '(send)(a());\nops.run(b());\ntable[c()](d());\nend();',
    'void one(void); void two(void); void send(int);\nstruct { void (*run)(int); } ops = { .run = one };\nvoid (*const table[])(int) = { two };'),
  [['a'], ['send'], ['b'], ['one'], ['c', 'd'], ['two'], ['end']]);
});

test('序号按求值次序连续编号', t => {
  const { model } = order(t, 'send(read());\nfor (; ; step()) send(work());', 'void read(void){} void step(void){} void work(void){} void send(void){}');
  const numbers = callNumbers(callSequence(model, 'a.c::f'));
  assert.deepEqual(Object.fromEntries([...numbers].map(([id, [n]]) => [id.split('::')[1], n])), { read: '1', send: '2', work: '3', step: '4' });
});

test('函数指针多目标只占一个序号，画布共用顺序，固定建议跳过分派目标', t => {
  const { model } = order(t, 'table[i](); done();', `
    void first(void) {} void second(void) {} void done(void) {}
    typedef void (*Fn)(void);
    static const Fn table[2] = { first, second };
    int i;
  `);
  const caller = 'a.c::f', expected = { 'a.c::first': '1', 'a.c::second': '1', 'a.c::done': '2' };
  const numbers = callNumbers(callSequence(model, caller));
  assert.deepEqual(Object.fromEntries([...numbers].map(([id, [n]]) => [id, n])), expected);
  const suggestions = detectTasks(model, caller).suggestions.filter(s => s.kind === 'call');
  const edges = model._index.outAdj.get(caller).filter(e => e.kind !== 'var');
  const view = { edges };
  assert.deepEqual(suggestions.map(s => [s.to, s.text]), [['a.c::done', 'コール順2']]);
  for (const [id, n] of Object.entries(expected)) {
    assert.equal(labelText(displayEdgeLabels(edges.find(e => e.to === id), [], view)[0]), 'コール順' + n);
  }
  const separate = edges.filter(e => e.kind === 'fnptr').map((e, i) => ({ ...e, siteId: 'site' + i }));
  assert.deepEqual([...visibleCallOrderMap({ edges: separate }, caller).values()].map(x => x.order), [1, 2]);
});
