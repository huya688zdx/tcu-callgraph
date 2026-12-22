/**
 * 多车型工程的增量解析。
 * 核心性质：无论怎么改，增量得到的模型与从头解析逐字段相同，每个车型看到的调用与单独构建它时逐条一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadModel, rebuildIndex, scanSources } from '../src/core/index.js';
import { builtinParser } from '../src/core/parsers/builtin-parser.js';
import { FactsCache } from '../src/core/parsers/facts-cache.js';
import { projectModel, variantIndex } from '../src/core/variants.js';
import { random } from './fixtures/variant-project.js';
import { editableProject } from './fixtures/vehicle-edits.js';

const comparable = ({ _index, generatedAt, elapsedMs, parserId, parserName, ...model }) => model;
const assertSame = (actual, expected, message) => assert.deepEqual(comparable(actual), comparable(expected), message);

/** 临时工程目录和它的增量缓存。sync 只写内容变过的文件，像编辑器保存那样。 */
function workspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-vehicles-')), root = path.join(base, 'src');
  fs.mkdirSync(root);
  const cache = new FactsCache(path.join(base, 'x.parse.db'));
  t.after(() => { cache.close(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  let files = new Map(), clock = 1_700_000_000;
  return {
    root,
    sync(next) {
      for (const rel of files.keys()) if (!next.has(rel)) fs.rmSync(path.join(root, rel));
      for (const [rel, text] of next) if (files.get(rel) !== text) {
        const file = path.join(root, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        clock++;
        fs.utimesSync(file, clock, clock);
      }
      files = new Map(next);
    },
    async load({ save = true, threads = 1, parserOptions } = {}) {
      const result = await builtinParser.load(root, { scan: { files: scanSources(root), warnings: [] }, cache, threads, parserOptions });
      if (save) result.save();
      return result;
    },
  };
}

const callsOf = model => new Set(model.edges.filter(e => e.kind !== 'var' && !e.to.startsWith('ext::')).map(e => `${e.from}->${e.to}:${e.line}`));
const difference = (label, actual, expected) => {
  const extra = [...actual].filter(e => !expected.has(e)), lost = [...expected].filter(e => !actual.has(e));
  return extra.length || lost.length ? `${label}\n多出：${extra.slice(0, 5).join('\n      ')}\n缺少：${lost.slice(0, 5).join('\n      ')}` : '';
};

/** 每个车型看到的调用、变量写入和宏的使用者与单独构建它时一致，返回核对的条数。 */
function checkTruth(built, model, label, strict) {
  // 只剩一个车型时没有可以互斥的对象，按普通工程解析。
  if (built.vehicles.length < 2) { assert.equal(model.variants, undefined, label); return 0; }
  assert.equal(model.variants?.dimensions.length, 1, `${label} 识别出一个维度`);
  const [{ id, values }] = model.variants.dimensions, space = variantIndex(model.variants);
  assert.equal(values.length, built.vehicles.length, `${label} ${values}`);
  let checked = 0;
  for (const name of built.vehicles) {
    const value = values.find(v => v.toLowerCase().split('_').includes(name.toLowerCase()));
    assert.ok(value, `${label} 识别出 ${name}`);
    const projected = projectModel(model, space.select({ [id]: value }), rebuildIndex), expected = built.truth(name, { strict });
    assert.equal(difference(`${label} ${name}`, new Set([...callsOf(projected)].filter(e => !built.auxiliary(e))), expected), '');
    const own = model.variables.find(v => v.name === 'g_VehMode' && v.file === built.variableFile(name));
    const writing = new Set(model.edges.filter(e => e.kind === 'var' && e.to === own.id).map(e => e.from));
    assert.equal(difference(`${label} ${name} 变量`, writing, built.writers(name)), '');
    const symbol = `header::${built.headerFile(name)}::VEH_LOOKUP`;
    const expanding = new Set(projected.headerEdges.filter(e => e.to === symbol && !e.from.startsWith('header::')).map(e => `${e.from}:${e.line}`));
    assert.equal(difference(`${label} ${name} 的 VEH_LOOKUP`, expanding, built.lookups(name)), '');
    checked += expected.size;
  }
  return checked;
}

async function editAndCompare(t, seed, { steps, threads, parserOptions }) {
  const project = editableProject(seed, { vehicles: 2 + seed % 7 }), { random: r, edits } = project, space = workspace(t);
  const label = `种子 ${seed}（${project.layout}）`, names = Object.keys(edits);
  let checked = 0;
  space.sync(project.build().files);
  for (let step = 0; step <= steps; step++) {
    const applied = step ? Array.from({ length: 1 + r.int(3) }, () => r.pick(names)) : ['首次'];
    if (step) for (const name of applied) edits[name]();
    const built = project.build(), at = `${label} 第 ${step} 步：${applied.join('、')}`;
    space.sync(built.files);
    const { model } = await space.load({ threads, parserOptions, save: step === 0 || r.chance(0.8) }), fresh = loadModel(space.root, null, { parserOptions });
    checked += checkTruth(built, fresh, `${at}（从头解析）`, parserOptions?.dispatchPolicy === 'strict');
    assertSame(rebuildIndex(model), fresh, at);
  }
  return checked;
}

test('任意编辑序列之后，增量模型与从头解析逐字段相同，每个车型的调用与单独构建一致', async (t) => {
  let checked = 0;
  for (let seed = 1; seed <= Number(process.env.SEEDS || 21); seed++) {
    checked += await editAndCompare(t, seed, { steps: 9, threads: 1, parserOptions: seed % 5 === 0 ? { dispatchPolicy: 'strict' } : undefined });
  }
  assert.ok(checked > 5000, `核对了 ${checked} 条调用`);
});

test('多线程提取与单线程结果相同', async (t) => {
  for (const seed of [101, 102, 103]) await editAndCompare(t, seed, { steps: 4, threads: 3 });
});
