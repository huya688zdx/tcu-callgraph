/**
 * 车型目录在模块里面、放的是整份文件：FS/X3-6/ctrl.c 只在 X3-6 里顶替 FS/ctrl.c。
 * 标准答案来自真的分开构建：每个车型取公共文件去掉被它顶替的，加上它自己的，单独解析一遍，再与合在一起解析的结果逐项比较。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildIndex, loadModel, rebuildIndex, scanSources } from '../src/core/index.js';
import { builtinParser } from '../src/core/parsers/builtin-parser.js';
import { detectClang } from '../src/core/parsers/clang-config.js';
import { FactsCache } from '../src/core/parsers/facts-cache.js';
import { periodsWithin, taskPeriods } from '../src/core/task-periods.js';
import { listGlobals } from '../src/core/dataflow.js';
import { REST, nodeWorlds, projectModel, variantIndex, variantsOf } from '../src/core/variants.js';
import { tempDir } from './fixtures/temp-dir.js';
import { layeredProject } from './fixtures/layered-vehicles.js';
import { writeProject } from './fixtures/variant-project.js';

const plainId = id => id.replace(/^var::@[^:]+::/, 'var::');
const fileOf = id => id.replace(/^header::/, '').split('::')[0];
const difference = (label, actual, expected) => {
  const extra = [...actual].filter(e => !expected.has(e)), lost = [...expected].filter(e => !actual.has(e));
  return extra.length || lost.length ? `${label}\n多出：${extra.slice(0, 6).join('\n      ')}\n缺少：${lost.slice(0, 6).join('\n      ')}` : '';
};

/** 源文件里处在 #if 之内的行。普通扫描不知道宏的取值，两边都保留，因此这些行的答案另由按条件编译的一次解析给出。 */
function conditionalLines(files) {
  const lines = new Set();
  for (const [rel, text] of files) if (rel.endsWith('.c')) {
    let inside = false;
    text.split('\n').forEach((line, i) => {
      if (/^#if/.test(line)) inside = true;
      if (inside) lines.add(`${rel}:${i + 1}`);
      if (/^#endif/.test(line)) inside = false;
    });
  }
  return lines;
}

/** 一次构建看到的全部关系，写成可以直接比较的文字。 */
function relations(model, { conditional, ignore, worlds, noise }) {
  const defined = new Set(model.variables.filter(v => !v.isExtern && !ignore(v.file)).map(v => plainId(v.id)));
  const calls = new Set(), inBranches = new Set(), variables = new Set();
  for (const e of model.edges) {
    if (ignore(fileOf(e.from)) || ignore(fileOf(e.to))) continue;
    if (e.kind === 'var') { if (defined.has(plainId(e.to))) variables.add(`${e.from} ${e.via} ${plainId(e.to)}`); continue; }
    // 备份里也有同一张表时说不清是哪一张，两张都是候选；备份不参与比较，剩下的这一份不看确定与否。
    const text = `${e.from}->${e.to}:${e.line} ${e.kind}`, certain = noise ? '' : e.resolution ?? '';
    if (conditional.has(`${fileOf(e.from)}:${e.line}`)) inBranches.add(text);
    // 表里写着的名字这个车型没有时，两边都不算一处调用。
    else if (e.kind !== 'fnptr' || !e.to.startsWith('ext::')) calls.add(`${text} ${certain}`);
  }
  const live = item => !ignore(item.file), here = item => worlds === undefined || (nodeWorlds(variantsOf(model), item) & worlds) !== 0n;
  const flows = new Set();
  for (const [mode, index] of [['读', model._df?.readers], ['写', model._df?.writers]]) for (const [id, users] of index ?? []) for (const user of users) {
    const variable = model._df.byId.get(id), fn = model._index.byId.get(user);
    if (fn && !variable.isExtern && live(variable) && live(fn) && here(variable) && here(fn)) flows.add(`${user} ${mode} ${plainId(id)} ${variable.file}`);
  }
  const periods = taskPeriods(model), space = variantsOf(model);
  return {
    调用: calls, 条件编译里的调用: inBranches, 变量读写: variables, 数据流: flows,
    函数: new Set(model.functions.filter(live).map(fn => fn.id)),
    变量: new Set(model.variables.filter(v => live(v) && !v.isExtern).map(v => `${plainId(v.id)} ${v.file}`)),
    分派表: new Set(model.fnptrTables.filter(table => live(table) && (worlds === undefined || space.maskOf(table.variants) & worlds)).map(table => `${table.file} ${table.name} ${JSON.stringify(table.map)}`)),
    宏: new Set(model.macros.filter(live).map(macro => `${macro.file} ${macro.name} ${macro.text}`)),
    周期: new Set(model.functions.filter(fn => live(fn) && !fn.name.startsWith('Lib_')).flatMap(fn => periodsWithin(model, periods.get(fn.id) || [], worlds).map(p => `${fn.id} ${p.us}`))),
  };
}

/** 逐个车型和「其余车型」与单独构建比较，返回核对的条数。 */
async function checkAgainstSeparateBuilds(t, built, model, label, { parserId, dataflow = false } = {}) {
  assert.equal(model.variants?.dimensions.length, 1, `${label} 识别出一个维度`);
  const [{ id, values }] = model.variants.dimensions, space = variantIndex(model.variants);
  assert.deepEqual([...values].sort(), [...built.names].sort(), `${label} 识别出的车型`);
  const ignore = file => built.aside.has(file) || file === '<external>', conditional = conditionalLines(built.files);
  let checked = 0;
  const union = new Set();
  for (const name of [...built.names, null]) {
    const files = built.separate(name), dir = writeProject(files, t), at = `${label} ${name ?? '其余车型'}`;
    const alone = await buildIndex(dir, null, null, { parserId });
    if (dataflow) await listGlobals(alone);
    assert.equal(alone.variants ?? null, null, `${at}：单独构建时没有车型可分`);
    const worlds = space.select({ [id]: name ?? REST });
    const seen = relations(projectModel(model, worlds, rebuildIndex), { conditional, ignore, worlds, noise: built.noise });
    const expected = relations(alone, { conditional, ignore, noise: built.noise });
    // 备份里的任务也会往下传周期，混有备份的工程不比较这一项。
    for (const kind of Object.keys(expected)) if (kind !== '条件编译里的调用' && !(kind === '周期' && built.noise)) {
      assert.equal(difference(`${at} 的${kind}`, seen[kind], expected[kind]), '');
      checked += expected[kind].size;
    }
    for (const call of expected.调用) union.add(call);
    if (parserId) continue;
    const includeDirs = [...new Set([...files.keys()].filter(rel => rel.endsWith('.h')).map(rel => path.posix.dirname(rel)))];
    const compiled = relations(await buildIndex(dir, null, null, { parserOptions: { defines: ['SEPARATE=1'], includeDirs } }), { conditional, ignore });
    // 编译到的一定要在；宏处处相同时说不出走哪一边，两边都在。
    assert.equal(difference(`${at} 按条件编译`, compiled.条件编译里的调用, new Set([...compiled.条件编译里的调用].filter(call => seen.条件编译里的调用.has(call)))), '');
    const undecided = new Set(expected.条件编译里的调用);
    assert.equal(difference(`${at} 条件编译`, seen.条件编译里的调用, new Set([...seen.条件编译里的调用].filter(call => undecided.has(call)))), '');
  }
  const whole = relations(model, { conditional, ignore, noise: built.noise });
  assert.equal(difference(`${label} 全部车型`, whole.调用, union), '');
  return checked;
}

const SEEDS = Number(process.env.SEEDS || 40), FIRST = Number(process.env.FIRST || 1);

test('随机工程：每个车型和其余车型看到的调用、宏、变量、分派表和周期，与单独构建它时完全相同', async (t) => {
  let checked = 0;
  for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
    const built = layeredProject(seed).build();
    const model = await buildIndex(writeProject(built.files, t)), dataflow = seed % 4 === 0;
    if (dataflow) await listGlobals(model);
    checked += await checkAgainstSeparateBuilds(t, built, model, `种子 ${seed}`, { dataflow });
  }
  assert.ok(checked > SEEDS * 100, `核对了 ${checked} 条`);
});

/** 逐字段比较时不看的字段 */
const comparable = ({ _index, generatedAt, elapsedMs, parserId, parserName, ...model }) => model;

test('随机编辑：车型增删自己的一份文件、改公共文件和头文件之后，增量结果与从头解析相同，仍与单独构建一致', async (t) => {
  for (let seed = FIRST; seed < FIRST + Math.ceil(SEEDS / 4); seed++) {
    const project = layeredProject(seed), { random: r, edits } = project, names = Object.keys(edits);
    const { dir, opened } = tempDir(t, 'cg-layered-'), root = path.join(dir, 'src'), cache = new FactsCache(path.join(dir, 'x.parse.db'));
    opened(() => cache.close());
    fs.mkdirSync(root);
    let files = new Map(), clock = 1_700_000_000;
    for (let step = 0; step <= 8; step++) {
      const applied = step ? Array.from({ length: 1 + r.int(3) }, () => r.pick(names)) : ['首次'];
      if (step) for (const name of applied) edits[name]();
      const built = project.build(), label = `种子 ${seed} 第 ${step} 步：${applied.join('、')}`;
      for (const rel of files.keys()) if (!built.files.has(rel)) fs.rmSync(path.join(root, rel));
      for (const [rel, text] of built.files) if (files.get(rel) !== text) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
        fs.utimesSync(path.join(root, rel), ++clock, clock);
      }
      files = built.files;
      const { model, save } = await builtinParser.load(root, { scan: { files: scanSources(root), warnings: [] }, cache, threads: 1 });
      if (r.chance(0.8)) save();
      const fresh = loadModel(root);
      assert.deepEqual(comparable(rebuildIndex(model)), comparable(fresh), label);
      if (step % 4 === 0) await checkAgainstSeparateBuilds(t, built, fresh, label);
    }
  }
});

const clang = detectClang();
test('Clang 引擎同样按车型取用整份文件', { skip: clang.ok ? false : clang.reason }, async (t) => {
  for (let seed = FIRST; seed < FIRST + Number(process.env.CLANG_SEEDS || 3); seed++) {
    const built = layeredProject(seed, { vehicles: 1 + seed % 3, compiled: true }).build();
    const model = await buildIndex(writeProject(built.files, t), null, null, { parserId: 'clang-ast' });
    await checkAgainstSeparateBuilds(t, built, model, `种子 ${seed}`, { parserId: 'clang-ast' });
  }
});
