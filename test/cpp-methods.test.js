import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFlowchart } from '../src/core/flowchart.js';
import { loadModel } from '../src/core/index.js';

function project(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cpp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  return loadModel(root);
}
const calls = (model, id) => (model._index.outAdj.get(id) || []).filter(e => e.kind !== 'var').map(e => e.to);

test('类外定义、构造函数、析构函数、运算符和模板成员都带类名登记', t => {
  const model = project(t, { 'gearbox.cpp': `
#include "gearbox.h"
Gearbox::Gearbox(int id) : BaseUnit("gb"), id(id), limits{1, 2} { start(); }
Gearbox::~Gearbox() { stop(); }
bool Gearbox::operator<(const Gearbox &other) const { return id < other.id; }
template <typename T, int N> T Ring<T, N>::pop() noexcept { return last(); }
const char *Gearbox::name(void) const { return "x"; }
static std::vector<int> Gearbox::table(int n) { return make(n); }
namespace tcu { void init() { } }
`, 'gearbox.h': `
class Gearbox : public BaseUnit {
public:
  Gearbox(int id);
  int ratio() const override { return calc(1); }
private:
  int calc(int x) { return x; }
};
typedef struct { unsigned raw; unsigned gear() { return raw & 7; } } FRAME_218;
` });
  assert.deepEqual(model.functions.map(f => f.id).sort(), [
    'gearbox.cpp::Gearbox::Gearbox', 'gearbox.cpp::Gearbox::name', 'gearbox.cpp::Gearbox::operator<', 'gearbox.cpp::Gearbox::table',
    'gearbox.cpp::Gearbox::~Gearbox', 'gearbox.cpp::Ring::pop', 'gearbox.cpp::init',
    'gearbox.h::FRAME_218::gear', 'gearbox.h::Gearbox::calc', 'gearbox.h::Gearbox::ratio'].sort());
  assert.deepEqual(calls(model, 'gearbox.h::Gearbox::ratio'), ['gearbox.h::Gearbox::calc']);
});

test('成员调用按所在类、限定名和唯一性绑定，多个类同名时保留为间接调用', t => {
  const model = project(t, { 'a.cpp': `
void Pump::on() { apply(1); this->apply(2); Valve::reset(); helper(); }
void Pump::apply(int x) { }
void Valve::reset() { }
void Valve::open() { }
void Lamp::open() { }
void helper() { }
void run(Pump *pump, Valve &v) { pump->apply(3); v.open(); drv::Valve::reset(); std::max<int>(1, 2); }
` });
  assert.deepEqual(calls(model, 'a.cpp::Pump::on'), ['a.cpp::Pump::apply', 'a.cpp::Pump::apply', 'a.cpp::Valve::reset', 'a.cpp::helper']);
  assert.deepEqual(calls(model, 'a.cpp::run'), ['a.cpp::Pump::apply', 'a.cpp::Valve::reset', 'ext::std::max']);
  assert.deepEqual(model.indirectCalls.map(c => c.expr), ['v.open']);
});

test('C++ 成员函数可以生成流程图', async t => {
  const model = project(t, { 'a.cpp': 'int Box::step(int x) const\n{\n  if (x) {\n    return go(x);\n  }\n  return 0;\n}\n' });
  const chart = await buildFlowchart(model, model.functions[0]);
  assert.ok(chart.nodes.some(node => node.text.includes('return go(x)')));
});

test('C 文件里的比较表达式和双冒号汇编约束不受 C++ 规则影响', t => {
  const model = project(t, { 'a.c': `
void f(int a, int b) { if (a < b || g(a) > (b)) h(); __asm volatile("msr x, %0" :: "r"(value())); }` });
  assert.deepEqual(calls(model, 'a.c::f'), ['ext::g', 'ext::h', 'ext::value']);
});
