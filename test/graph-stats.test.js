import test from 'node:test';
import assert from 'node:assert/strict';
import { rebuildIndex, stats, tarjan } from '../src/core/index.js';

const graph = (count, pairs) => rebuildIndex({
  files: [], externals: [], variables: [], macros: [],
  functions: Array.from({ length: count }, (_, i) => ({ id: 'f' + i, name: 'f' + i, file: 'a.c' })),
  edges: pairs.map(([from, to, kind = 'direct'], line) => ({ from: 'f' + from, to: 'f' + to, kind, line })),
});

test('20 万层调用链和同样长的环不会耗尽调用栈', () => {
  const n = 200_000, chain = Array.from({ length: n - 1 }, (_, i) => [i, i + 1]);
  assert.equal(tarjan(graph(n, chain)).length, n);
  const ring = stats(graph(n, [...chain, [n - 1, 0]]));
  assert.equal(ring.cycles, 1);
  assert.equal(ring.cycleGroups[0].length, n);
});

/** 递归版本只在小图上可用，结果的次序也要一致：命令行直接打印它。 */
function recursive({ functions, edges, _index: { outAdj } }) {
  const ids = new Set([...functions.map(f => f.id), ...edges.flatMap(e => [e.from, e.to])]);
  const index = new Map(), low = new Map(), open = new Set(), stack = [], result = [];
  const visit = (v) => {
    index.set(v, index.size);
    low.set(v, index.get(v));
    stack.push(v);
    open.add(v);
    for (const { to } of outAdj.get(v) || []) {
      if (!index.has(to)) { visit(to); low.set(v, Math.min(low.get(v), low.get(to))); }
      else if (open.has(to)) low.set(v, Math.min(low.get(v), index.get(to)));
    }
    if (low.get(v) !== index.get(v)) return;
    const component = [];
    do { component.push(stack.pop()); open.delete(component.at(-1)); } while (component.at(-1) !== v);
    result.push(component);
  };
  for (const id of ids) if (!index.has(id)) visit(id);
  return result;
}

test('随机图上强连通分量与统计和逐条计算相同', () => {
  let seed = 7;
  const int = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed % n; };
  for (let round = 0; round < 300; round++) {
    const n = 1 + int(14), kinds = ['direct', 'macro', 'fnptr', 'unknown', 'var'];
    const model = graph(n, Array.from({ length: int(30) }, () => [int(n), int(n), kinds[int(5)]]));
    assert.deepEqual(tarjan(model), recursive(model));
    const result = stats(model), { edges } = model;
    assert.equal(result.edges, new Set(edges.map(e => `${e.from}|${e.to}`)).size);
    assert.equal(result.calls, edges.length);
    for (const kind of ['macro', 'fnptr', 'unknown']) assert.equal(result[kind + 'Edges'], edges.filter(e => e.kind === kind).length);
    const widest = (from, to) => {
      const peers = new Map();
      for (const e of edges) peers.set(e[from], (peers.get(e[from]) || new Set()).add(e[to]));
      return [...peers].reduce((best, [id, set]) => (set.size > best[1] ? [id, set.size] : best), ['', 0]);
    };
    assert.deepEqual([result.maxFanOutFn, result.maxFanOut], widest('from', 'to'));
    assert.deepEqual([result.maxFanInFn, result.maxFanIn], widest('to', 'from'));
    assert.deepEqual(result.selfLoops.slice().sort(), result.cycleGroups.filter(group => group.length === 1).map(([id]) => id).sort());
  }
});
