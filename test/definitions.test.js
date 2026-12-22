// 同名不同文件就是不同的函数：从解析、索引到接口，任何一步都不能按名字合并或替用户挑一份。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, stats, subgraph } from '../src/core/index.js';
import { callNumbers, callSequence } from '../src/core/call-sequence.js';
import { isAlternative } from '../src/core/variants.js';
import { traceToTasks } from '../src/core/task-trace.js';
import { writeProject } from './fixtures/variant-project.js';
import { namesakes } from './fixtures/namesakes.js';

const calls = (model, from) => (model._index.outAdj.get(from) || []).filter(e => e.kind !== 'var');
const targets = (model, from) => calls(model, from).map(e => e.to).filter(to => to.endsWith('::Shift_Main')).sort();

test('各车型自己的调用只链接自己的那一份，公共代码的调用两份都列出', async (t) => {
  for (const kind of ['directories', 'fileNames', 'otherNames']) {
    const project = namesakes(kind), model = await buildIndex(writeProject(project.files, t));
    for (const v of [363, 281]) assert.deepEqual(targets(model, project.task[v]), [project[v]], `${kind}：${v} 的任务`);
    assert.deepEqual(targets(model, project.run), [project[281], project[363]].sort(), `${kind}：公共代码`);
    const both = calls(model, project.run);
    assert.ok(both.every(isAlternative), kind);
    assert.equal(new Set(both.map(e => e.siteId)).size, 1, '同一处调用');
    // 每份定义的调用者里都有公共代码和自己车型的任务，没有别的车型的。
    for (const v of [363, 281]) assert.deepEqual((model._index.inAdj.get(project[v]) || []).filter(e => e.kind !== 'var').map(e => e.from).sort(),
      [project.run, project.task[v]].sort(), `${kind}：${v} 的调用者`);
  }
});

test('编号只有一个文件时不当成车型，仍凭编号链接到同一套', async (t) => {
  const model = await buildIndex(writeProject(new Map([['cal/cal_363.c', 'int Cal(void) { return 363; }'], ['cal/cal_281.c', 'int Cal(void) { return 281; }'],
    ['app/if_363.c', 'int If_363(void) { return Cal(); }'], ['app/run.c', 'int Run(void) { return Cal(); }']]), t));
  assert.equal(model.variants ?? null, null);
  assert.deepEqual(calls(model, 'app/if_363.c::If_363').map(e => [e.to, !!e.ambiguous]), [['cal/cal_363.c::Cal', false]]);
  assert.deepEqual(calls(model, 'app/run.c::Run').map(e => [e.to, !!e.ambiguous]).sort(), [['cal/cal_281.c::Cal', true], ['cal/cal_363.c::Cal', true]]);
});

test('没有任何依据时列出全部候选并标明，不按内容多少或路径先后挑一份', async (t) => {
  const project = namesakes('noHint'), model = await buildIndex(writeProject(project.files, t));
  for (const from of [project.run, project.task[363], project.task[281]]) {
    assert.deepEqual(targets(model, from), [project[363], project[281]].sort(), from);
    assert.ok(calls(model, from).filter(e => e.to.endsWith('::Shift_Main')).every(e => e.ambiguous), from);
  }
  assert.deepEqual(calls(model, project.task[363]).filter(e => e.callee === 'Gear_Set').map(e => [e.to, e.ambiguous]), [['a/one.c::Gear_Set', undefined]], '自己文件里的不受影响');
});

test('一处调用的几个候选共用序号，追到任务时注明不确定', async (t) => {
  const files = new Map([['new/a.c', 'void Step(void) { int a = 1; }\n'], ['old/b.c', 'void Step(void) { Leaf(); Leaf(); }\nvoid Leaf(void) {}\n'],
    ['os/task.c', 'void Before(void) {}\nvoid After(void) {}\nvoid Task_10ms(void) { Before(); Step(); After(); }\n']]);
  const model = await buildIndex(writeProject(files, t)), task = 'os/task.c::Task_10ms';
  assert.deepEqual(Object.fromEntries(callNumbers(callSequence(model, task))),
    { 'os/task.c::Before': ['1'], 'new/a.c::Step': ['2'], 'old/b.c::Step': ['2'], 'os/task.c::After': ['3'] });
  assert.equal(stats(model).calls, 5, 'Step 只算一处');
  const view = subgraph(model, task, { down: 1 });
  assert.deepEqual(view.edges.filter(e => e.ambiguous).map(e => e.to).sort(), ['new/a.c::Step', 'old/b.c::Step']);
  assert.ok(!view.edges.find(e => e.callee === 'Before').ambiguous);
  const [chain] = traceToTasks(model, 'new/a.c::Step').upstreamChains;
  assert.equal(chain.edges[0].ambiguous, true);
});

test('目录远近、测试桩和路径里的编号仍然是依据', async (t) => {
  const model = await buildIndex(writeProject(new Map([
    ['app/near/x.c', 'void Same(void) { int near = 1; }\nvoid Main_A(void) { Same(); }'], ['app/near/run.c', 'void Main_B(void) { Same(); }'],
    ['lib/x.c', 'void Same(void) { int a, b, c, d, e; }'], ['tests/stub.c', 'void Hw_Read(void) {}'], ['drv/hw.c', 'void Hw_Read(void) { int r = 0; }'],
    ['app/read.c', 'void Main_C(void) { Hw_Read(); }'], ['can/can1.c', 'void Can_Send(void) {}'], ['can/can2.c', 'void Can_Send(void) {}'], ['if/can2_if.c', 'void Main_D(void) { Can_Send(); }'],
  ]), t));
  const to = from => calls(model, from).map(e => [e.to, !!e.ambiguous]);
  assert.deepEqual(to('app/near/run.c::Main_B'), [['app/near/x.c::Same', false]]);
  assert.deepEqual(to('app/read.c::Main_C'), [['drv/hw.c::Hw_Read', false]]);
  assert.deepEqual(to('if/can2_if.c::Main_D'), [['can/can2.c::Can_Send', false]]);
});
