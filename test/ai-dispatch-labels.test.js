import test from 'node:test';
import assert from 'node:assert/strict';
import { toolBench } from './fixtures/ai-tool-bench.mjs';
import { multiTargetDispatchKeys } from '../src/core/detect-tasks.js';

const source = `void A(void) {}
void B(void) {}
void Done(void) {}
void End(void) {}
typedef void (*Fn)(void);
static const Fn table[] = { A, B };
void Run(int i) {
  table[i]();
  Done();
  End();
}
`;
const root = 'main.c::Run';
const key = (name, line) => root + '->main.c::' + name + ':' + line;
const label = (to, order, line) => ({ from: 'Run', to, line, preset: 'call', order });
const request = { prompt: '给画布补全调用顺序和 TASK 标签' };

test('多目标分派按实际调用点识别，旧模型没有调用点时按调用者和行号判断', () => {
  const edge = (to, siteId, from = 'Caller') => ({ from, to, kind: 'fnptr', line: 7, siteId });
  assert.deepEqual([...multiTargetDispatchKeys([edge('A', 's1'), edge('B', 's2'), edge('B', 's2')])], []);
  assert.deepEqual([...multiTargetDispatchKeys([edge('A'), edge('B'), edge('C', null, 'Other'),
    { ...edge('D'), kind: 'direct' }])], ['Caller->A:7', 'Caller->B:7']);
});

test('本地 AI 自动建议和写入跳过分派目标，保留后续源码编号，不反复建议', async t => {
  const { post, run, get } = await toolBench(t, { 'main.c': source });
  await post('/api/page', { roots: [root], up: 0, down: 1 });
  const { outputs: [ctx] } = await run([['find_symbols', {}]], request);
  assert.deepEqual(ctx.canvasEdges.filter(e => e.skipCallOrder).map(e => e.to).sort(), ['main.c::A', 'main.c::B']);
  assert.deepEqual(ctx.suggestedLabels.map(s => [s.to, s.order]), [['main.c::Done', 2], ['main.c::End', 3]]);
  const apply = () => run([['apply_labels', { autoDetect: true }]], request);
  const { outputs: [first], events } = await apply();
  assert.equal(first.ok, true);
  assert.equal(first.skippedCallOrders, 2);
  assert.equal(first.remainingSuggestions, undefined);
  assert.deepEqual(first.edgeKeys, [key('Done', 9), key('End', 10)]);
  assert.match(events.find(e => e.type === 'tool_end').summary, /跳过 2/);
  const view = await get('/api/view?root=' + root + '&down=1');
  for (const e of view.edges.filter(e => e.kind === 'fnptr')) assert.ok(!e.labels?.some(l => l.preset === 'call'));
  const { outputs: [again], changeset } = await apply();
  assert.equal(again.applied, 0);
  assert.equal(changeset, undefined);
});

test('手动传入一个分派目标也跳过固定编号，同批的 TASK、普通调用可写入，普通重号仍原子拒绝', async t => {
  const { run, get } = await toolBench(t, { 'main.c': source });
  const apply = items => run([['apply_labels', { items }]], request);
  const skip = await apply([label('A', 1)]);
  assert.equal(skip.outputs[0].ok, true);
  assert.equal(skip.outputs[0].applied, 0);
  assert.equal(skip.changeset, undefined);
  const { outputs: [result], events } = await apply([
    label('A', 1, 8), label('B', 1, 8), label('Done', 2, 9),
    { from: 'Run', to: 'A', line: 8, preset: 'task', text: 'TASK:10ms' },
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.skippedEdgeKeys, [key('A', 8), key('B', 8)]);
  assert.equal(result.applied, 2);
  const step = events.find(e => e.type === 'tool_end');
  assert.equal(step.effect.labels, 2);
  assert.ok(!step.ids.includes('main.c::B'));
  const duplicate = await apply([label('A', 1), label('Done', 3), label('End', 3)]);
  assert.equal(duplicate.outputs[0].ok, false);
  const view = await get('/api/view?root=' + root + '&down=1');
  const texts = id => (view.edges.find(e => e.to === 'main.c::' + id).labels || []).map(l => l.text);
  assert.deepEqual(texts('A'), ['TASK:10ms']);
  assert.deepEqual(texts('B'), []);
  assert.deepEqual(texts('Done'), ['コール順2']);
  assert.deepEqual(texts('End'), []);
});
