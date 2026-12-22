import test from 'node:test';
import assert from 'node:assert/strict';
import { rebuildIndex, search } from '../src/core/index.js';

test('搜索结果与逐条转换小写后整体排序相同，模型更新后不用旧索引', () => {
  let seed = 11;
  const int = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed % n; };
  const word = () => ['Shift', 'cal', 'GET', 'Tq', 'x', 'Main'][int(6)];
  const reference = (model, q, limit) => {
    const query = q.trim().toLowerCase();
    if (!query) return [];
    const score = (fn) => {
      const name = fn.name.toLowerCase();
      return name === query ? 100 : name.startsWith(query) ? 80 : name.includes(query) ? 60
        : (fn.targetNames || []).join(' ').toLowerCase().includes(query) ? 50 : fn.file.toLowerCase().includes(query) ? 20 : 0;
    };
    return [...model.functions, ...model.headerSymbols].map(fn => ({ fn, score: score(fn) })).filter(item => item.score)
      .sort((a, b) => b.score - a.score || a.fn.name.length - b.fn.name.length).slice(0, limit).map(item => item.fn);
  };
  for (let round = 0; round < 60; round++) {
    const make = i => ({ id: 'n' + i, name: Array.from({ length: 1 + int(3) }, word).join('_'), file: `${word()}/${word()}.c` });
    const model = rebuildIndex({ functions: Array.from({ length: 80 }, (_, i) => make(i)), edges: [],
      headerSymbols: Array.from({ length: 10 }, (_, i) => ({ ...make(100 + i), targetNames: [word(), word()] })) });
    for (const q of ['', ' ', 'shift', 'TQ', 'main_', 'x.c', 'cal/get', 'zzz', word()]) {
      for (const limit of [0, 1, 7, 40]) assert.deepEqual(search(model, q, limit), reference(model, q, limit), `${q} ${limit}`);
    }
    model.functions.push({ id: 'later', name: 'AddedLater', file: 'a.c' });
    assert.equal(search(rebuildIndex(model), 'addedlater')[0].id, 'later');
  }
});
