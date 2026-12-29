import test from 'node:test';
import assert from 'node:assert/strict';
import { toolBench } from './fixtures/ai-tool-bench.mjs';
import { multiTargetDispatchKeys } from '../src/core/detect-tasks.js';
import { displayEdgeLabels } from '../src/core/labels.js';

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

// 在完整函数里 Left、Right 排第 21、22，画布只保留末尾调用和另一个调用者。
const earlier = Array.from({ length: 20 }, (_, i) => 'Hidden' + i);
const partialSource = [
  ...earlier.map(name => 'void ' + name + '(void) {}'),
  'void Left(void) {}', 'void Right(void) {}',
  'void Outer(void) {', ...earlier.map(name => '  ' + name + '();'),
  '  Left();', '  Right();', '  Left();', '}',
  'void Other(void) { Right(); Left(); }',
].join('\n');
const fn = name => 'main.c::' + name;
const show = (bench, names) => bench.post('/api/page', { roots: names.map(fn), up: 0, down: 0,
  expansions: names.map(name => ({ root: fn(name), up: 0, down: 0 })) });
const visible = async bench => (await (await bench.post('/api/view?up=0&down=0', (await bench.get('/api/page')).page)).json()).edges;
const orders = edges => Object.fromEntries(edges.map(e => [e.from.split('::')[1] + '>' + e.to.split('::')[1],
  e.labels?.find(l => l.preset === 'call')?.text]));
const subset = ['Outer', 'Other', 'Left', 'Right'];
const expected = { 'Outer>Left': 'コール順1', 'Outer>Right': 'コール順2', 'Other>Right': 'コール順1', 'Other>Left': 'コール順2' };

test('AI 只给当前画布可见调用编号，两个调用者共享目标时各自按源码从 1 开始', async t => {
  const bench = await toolBench(t, { 'main.c': partialSource });
  await show(bench, subset);
  const ctx = await bench.one('find_symbols', {}, request);
  const suggested = ctx.suggestedLabels.filter(s => s.preset === 'call');
  assert.deepEqual(orders(suggested.map(s => ({ ...s, labels: [s] }))), expected);
  const result = await bench.one('apply_labels', { autoDetect: true }, request);
  assert.equal(result.applied, 4, JSON.stringify(result));
  assert.deepEqual(orders(await visible(bench)), expected);
});

test('切换画布时重算旧 AI 顺序，原来的整图和人工输入保留，隐藏的边不再占号', async t => {
  const bench = await toolBench(t, { 'main.c': partialSource });
  const full = [...subset, ...earlier];
  await show(bench, full);
  const apply = async () => {
    const { outputs, events } = await bench.run([['apply_labels', { autoDetect: true }]], request);
    assert.ok(outputs[0], JSON.stringify(events).slice(-1400));
    return outputs[0];
  };
  assert.equal((await apply()).ok, true);
  assert.equal(orders(await visible(bench))['Outer>Right'], 'コール順22');
  await show(bench, subset);
  const compact = await visible(bench);
  assert.deepEqual(orders(compact), expected);
  const ctx = await bench.one('find_symbols', {}, request);
  assert.deepEqual(orders(ctx.canvasEdges), expected);
  assert.equal((await apply()).applied, 0);
  const left = compact.find(e => e.from === fn('Outer') && e.to === fn('Left'));
  const edgeKey = left.from + '->' + left.to + ':' + left.line;
  await bench.post('/api/overlay', { edgeKey, data: { labels: [{ preset: 'call', text: 'コール順7' }] } });
  assert.equal(orders(await visible(bench))['Outer>Left'], 'コール順7');
  await show(bench, full);
  const restored = orders(await visible(bench));
  assert.equal(restored['Outer>Left'], 'コール順7');
  assert.equal(restored['Outer>Right'], 'コール順22');
});

test('画布中两个节点都在，仅移出它们之间的一条线时，隐藏线不占号也不冲突', async t => {
  const bench = await toolBench(t, { 'main.c': partialSource });
  await show(bench, subset);
  const first = (await visible(bench)).find(e => e.from === fn('Outer') && e.to === fn('Left'));
  const key = first.from + '->' + first.to + ':' + first.line;
  const saved = await bench.one('apply_labels', { items: [{ from: first.from, to: first.to, line: first.line, preset: 'call', order: 1 }] }, request);
  assert.equal(saved.ok, true);
  const page = (await bench.get('/api/page')).page;
  const response = await bench.post('/api/page', { ...page, omitted: ['e:' + key] });
  assert.equal(response.ok, true);
  const ctx = await bench.one('find_symbols', {}, request);
  const outer = ctx.suggestedLabels.filter(s => s.from === first.from);
  assert.deepEqual(outer, [], '只剩一次调用时不再给该调用方推荐编号');
  const result = await bench.one('apply_labels', { autoDetect: true }, request);
  assert.equal(result.ok, true, JSON.stringify(result));
  const after = orders(await visible(bench));
  assert.equal(after['Outer>Right'], undefined);
  assert.equal(after['Other>Right'], 'コール順1');
  assert.equal(after['Other>Left'], 'コール順2');
});

test('单一调用不显示旧 AI 编号，手工文字和 TASK 保留，恢复第二条调用后原编号仍在', async t => {
  const bench = await toolBench(t, { 'main.c': partialSource });
  await show(bench, subset);
  const apply = () => bench.one('apply_labels', { autoDetect: true }, request);
  assert.equal((await apply()).applied, 4);
  const full = await visible(bench);
  const right = full.find(e => e.from === fn('Outer') && e.to === fn('Right'));
  const edgeKey = right.from + '->' + right.to + ':' + right.line;
  const extras = [{ preset: 'free', text: '保持手写说明' }, { preset: 'task', text: 'TASK:5ms' }];
  const write = labels => bench.post('/api/overlay', { edgeKey, data: { labels } });
  await write([...right.labels, ...extras]);
  const single = ['Outer', 'Right'];
  await show(bench, single);
  const [edge] = await visible(bench);
  assert.equal(edge.to, right.to);
  assert.deepEqual(displayEdgeLabels(edge, edge.labels, { edges: [edge] }).map(l => l.text), extras.map(l => l.text));
  assert.equal((await apply()).applied, 0);
  assert.deepEqual((await bench.get('/api/detect-tasks?canvas=1')).suggestions.filter(s => s.kind === 'call'), []);
  await show(bench, subset);
  assert.deepEqual(orders(await visible(bench)), expected);
  await write([{ preset: 'call', text: 'コール順7' }, ...extras]);
  await show(bench, single);
  assert.equal(orders(await visible(bench))['Outer>Right'], 'コール順7');
});

test('同一行两处真实调用保留首次编号，单点分派和单次调用均不产生顺序', async t => {
  const bench = await toolBench(t, { 'main.c': source + 'void Twice(void) { A(); A(); }\nvoid Once(void) { A(); }\n' });
  await show(bench, ['Run', 'Twice', 'Once', 'A', 'B']);
  const edges = await visible(bench);
  const labels = edges.flatMap(e => displayEdgeLabels(e, [], { edges }).map(l => [e.from, l.text]));
  assert.deepEqual(labels, [[fn('Twice'), 'コール順1']]);
  const { suggestions } = await bench.get('/api/detect-tasks?canvas=1');
  assert.deepEqual(suggestions.filter(s => s.kind === 'call').map(s => [s.from, s.text]), labels);
  assert.equal((await bench.one('apply_labels', { autoDetect: true }, request)).applied, 1);
  assert.equal(orders(await visible(bench))['Twice>A'], 'コール順1');
});

test('画布范围的 MCP 建议与本地 AI 一致，模型误传源码长序号时写入实际可见顺序', async t => {
  const bench = await toolBench(t, { 'main.c': partialSource });
  await show(bench, subset);
  const { suggestions } = await bench.get('/api/detect-tasks?canvas=1');
  assert.deepEqual(orders(suggestions.map(s => ({ ...s, labels: [s] }))), expected);
  const items = ['Left', 'Right'].map((to, i) => ({ from: 'Outer', to, preset: 'call', order: i + 21 }));
  const result = await bench.one('apply_labels', { items }, request);
  assert.equal(result.applied, 2, JSON.stringify(result));
  const { events } = await bench.get('/api/events?detail=1');
  assert.deepEqual(events.filter(e => e.op === 'edge.annotate').map(e => e.brief.labels[0]).sort(), ['コール順1', 'コール順2']);
});
