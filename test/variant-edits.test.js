/**
 * 多车型工程的增量解析。
 * 核心性质：无论怎么改，增量得到的模型与从头解析逐字段相同，每个车型看到的调用与单独构建它时逐条一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadModel, rebuildIndex, scanSources } from '../src/core/index.js';
import { builtinParser } from '../src/core/parsers/builtin-parser.js';
import { FactsCache } from '../src/core/parsers/facts-cache.js';
import { projectModel, variantIndex } from '../src/core/variants.js';
import { random } from './fixtures/variant-project.js';
import { tempDir } from './fixtures/temp-dir.js';
import { editableProject } from './fixtures/vehicle-edits.js';

const comparable = ({ _index, generatedAt, elapsedMs, parserId, parserName, ...model }) => model;
const assertSame = (actual, expected, message) => assert.deepEqual(comparable(actual), comparable(expected), message);

/** 临时工程目录和它的增量缓存。sync 只写内容变过的文件，像编辑器保存那样。 */
function workspace(t) {
  const { dir: base, opened } = tempDir(t, 'cg-vehicles-'), root = path.join(base, 'src');
  fs.mkdirSync(root);
  const cache = new FactsCache(path.join(base, 'x.parse.db'));
  opened(() => cache.close());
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
  if (!built.certain) return 0;
  if (built.rows !== undefined) assert.deepEqual(model.variants?.table?.rows.map(row => row.name) ?? null, built.rows, `${label} 机种表的行`);
  // 只剩一个车型、又没有顶替公共文件时，源码看不出它是车型，按普通工程解析。
  if (built.vehicles.length < 2) { assert.deepEqual(built.rows === null ? model.variants : model.variants?.dimensions ?? [], built.rows === null ? undefined : [], label); return 0; }
  assert.equal(model.variants?.dimensions.length, 1, `${label} 识别出一个维度`);
  const [{ id, values }] = model.variants.dimensions, space = variantIndex(model.variants);
  assert.equal(values.length, built.vehicles.length + built.recognised.length, `${label} ${values}`);
  let checked = 0;
  // 它们没有公共代码要用的宏和函数，只核对自己发出的调用。
  for (const name of built.recognised) {
    const value = values.find(v => v.toLowerCase().split('_').includes(name.toLowerCase())), expected = built.truth(name, { strict, own: true });
    assert.ok(value, `${label} 识别出 ${name}`);
    const { edges } = projectModel(model, space.select({ [id]: value }), rebuildIndex), tagOf = end => space.tag(end.split('::')[0]);
    assert.equal(difference(`${label} ${name}`, callsOf({ edges: edges.filter(e => tagOf(e.from) === value) }), expected), '');
    // 只有别的车型才有的函数在这里没有定义，一条也不得连过去。
    assert.ok(edges.every(e => e.kind === 'var' || e.absent || tagOf(e.from) || ['', value].includes(tagOf(e.to))), `${label} ${name} 的公共代码连到了别的车型`);
    checked += expected.size;
  }
  for (const name of built.vehicles) {
    const value = values.find(v => v.toLowerCase().split('_').includes(name.toLowerCase()));
    assert.ok(value, `${label} 识别出 ${name}`);
    const projected = projectModel(model, space.select({ [id]: value }), rebuildIndex), expected = built.truth(name, { strict });
    assert.equal(difference(`${label} ${name}`, new Set([...callsOf(projected)].filter(e => !built.auxiliary(e))), expected), '');
    for (const { variable, file, writers } of built.globals(name)) {
      const own = projected.variables.find(v => v.name === variable && v.file === file);
      const writing = new Set(projected.edges.filter(e => e.kind === 'var' && e.to === own.id).map(e => e.from));
      assert.equal(difference(`${label} ${name} ${variable}`, writing, writers), '');
    }
    const symbol = `header::${built.headerFile(name)}::VEH_LOOKUP`;
    const expanding = new Set(projected.headerEdges.filter(e => e.to === symbol && !e.from.startsWith('header::')).map(e => `${e.from}:${e.line}`));
    assert.equal(difference(`${label} ${name} 的 VEH_LOOKUP`, expanding, built.lookups(name)), '');
    checked += expected.size;
  }
  return checked;
}

async function editAndCompare(t, seed, { steps, threads, parserOptions, listed = false }) {
  const project = editableProject(seed, { vehicles: 2 + seed % 7, listed }), { random: r, tableEdits } = project, space = workspace(t);
  const label = `种子 ${seed}（${project.layout}）`, names = Object.keys(project.edits), tables = Object.keys(tableEdits), edits = { ...project.edits, ...tableEdits };
  let checked = 0;
  space.sync(project.build().files);
  for (let step = 0; step <= steps; step++) {
    const applied = step ? Array.from({ length: 1 + r.int(3) }, () => r.pick(listed && r.chance(0.5) ? tables : names)) : ['首次'];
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

test('编辑序列也改 Project.def 时同样成立：增删改行、换列、挪动和删除文件，车型随之出现或消失', async (t) => {
  let checked = 0;
  for (let seed = 1; seed <= Number(process.env.SEEDS || 21); seed++) {
    checked += await editAndCompare(t, seed, { steps: 9, threads: 1, listed: true, parserOptions: seed % 5 === 0 ? { dispatchPolicy: 'strict' } : undefined });
  }
  assert.ok(checked > 5000, `核对了 ${checked} 条调用`);
});

test('多线程提取与单线程结果相同', async (t) => {
  for (const seed of [101, 102, 103]) await editAndCompare(t, seed, { steps: 4, threads: 3, listed: seed === 102 });
});

/** 从头写一个工程，逐步改动；每一步增量结果都要与从头解析相同，返回增量得到的模型。 */
async function steps(t, files) {
  const space = workspace(t);
  let current = {};
  const next = async (changes) => {
    current = Object.fromEntries(Object.entries({ ...current, ...changes }).filter(([, text]) => text !== null));
    space.sync(new Map(Object.entries(current)));
    const { model, extracted } = await space.load(), rebuilt = rebuildIndex(model);
    assertSame(rebuilt, loadModel(space.root));
    return { model: rebuilt, extracted };
  };
  return { ...await next(files), next };
}

test('车型目录改名后，写法相同的宏跟着指向新的头文件', async (t) => {
  const header = '#define VEH_STEP(x) Lib_A(x)\n#define VEH_GEARS 6\n', source = '#include "veh.h"\nint Veh_Main(int x) { return x; }\n';
  const files = { 'common/lib.c': 'int Lib_A(int x) { return x; }\n', 'common/app.c': '#include "veh.h"\nint App(int x) { return VEH_STEP(x); }\n' };
  for (const v of ['Z144', 'Z155', 'Z166']) Object.assign(files, { [`vehicle/${v}/veh.h`]: header, [`vehicle/${v}/ctrl.c`]: source });
  const { next } = await steps(t, files);
  const { model } = await next({ 'vehicle/Z155/veh.h': null, 'vehicle/Z155/ctrl.c': null, 'vehicle/Z177/veh.h': header, 'vehicle/Z177/ctrl.c': source });
  assert.deepEqual(model.headerEdges.filter(e => e.from === 'common/app.c::App').map(e => e.to).sort(),
    ['Z144', 'Z166', 'Z177'].map(v => `header::vehicle/${v}/veh.h::VEH_STEP`));
});

test('只改文件内容也会让几个目录变成或不再是互斥的车型', async (t) => {
  const module = (tag, call) => `#include "cfg.h"\nint ${tag}_Init(int x) { return x; }\nint ${tag}_Run(int x) { return ${call}(x); }\n`;
  const files = {
    'lib/lib.c': 'int Lib_A(int x) { return x; }\nint Lib_B(int x) { return x; }\n',
    'app/main.c': '#include "cfg.h"\nint App(int x) { return STEP(x) + Unit_Run(x); }\n',
    'units/north/cfg.h': '#define STEP Lib_A\n', 'units/south/cfg.h': '#define STEP Lib_B\n',
    'units/north/ctrl.c': module('North', 'STEP'), 'units/south/ctrl.c': module('South', 'STEP'),
  };
  const { model, next } = await steps(t, files);
  assert.equal(model.variants, undefined, '函数名各不相同，是两个模块');
  const same = await next({ 'units/north/ctrl.c': module('Unit', 'STEP'), 'units/south/ctrl.c': module('Unit', 'STEP') });
  assert.deepEqual(same.model.variants?.dimensions.map(d => d.values), [['north', 'south']]);
  assert.deepEqual(same.model.edges.filter(e => e.from === 'app/main.c::App' && e.callee.startsWith('Lib_')).map(e => [e.callee, ...e.variants]).sort(),
    [['Lib_A', 'north'], ['Lib_B', 'south']], '没有改过的公共文件也要按车型重新展开');
  assert.equal((await next({ 'units/south/ctrl.c': files['units/south/ctrl.c'] })).model.variants, undefined);
});

test('别的车型改了宏，自己的取值没变，结果也可能要变', async (t) => {
  const header = (id, mode, gears) => `#define VEH_ID ${id}\n#define VEH_MODE ${mode}\n#define VEH_GEARS ${gears}\n`;
  const own = '#include "veh.h"\nint Veh_Main(int x)\n{\n#if VEH_ID == 1\n    Lib_A(x);\n#endif\n#if VEH_MODE == 2\n    Lib_B(x);\n#endif\n    return x;\n}\n';
  const { model, next } = await steps(t, {
    'common/lib.c': 'int Lib_A(int x) { return x; }\nint Lib_B(int x) { return x; }\nint Lib_Gears(void) { return 6; }\n',
    'common/app.c': '#include "veh.h"\nint App(int x) { return Veh_Main(x + VEH_GEARS); }\n',
    'vehicle/Z144/veh.h': header(1, 1, '6'), 'vehicle/Z144/ctrl.c': own, 'vehicle/Z155/veh.h': header(2, 1, 'Lib_Gears()'), 'vehicle/Z155/ctrl.c': own,
  });
  const calls = (built, from) => built.edges.filter(e => e.from === from && e.callee.startsWith('Lib_')).map(e => [e.callee, ...e.variants || []]);
  assert.deepEqual(calls(model, 'vehicle/Z144/ctrl.c::Veh_Main'), [['Lib_A'], ['Lib_B']], 'VEH_MODE 在各车型都一样，条件与车型无关，两边都保留');
  assert.deepEqual(calls(model, 'common/app.c::App'), [['Lib_Gears', 'Z155']]);
  const differs = await next({ 'vehicle/Z155/veh.h': header(2, 2, 'Lib_Gears()') });
  assert.deepEqual(calls(differs.model, 'vehicle/Z144/ctrl.c::Veh_Main'), [['Lib_A']], 'VEH_MODE 开始因车型而异，按 Z144 的取值裁决');
  const literal = await next({ 'vehicle/Z155/veh.h': header(2, 2, '7') });
  assert.deepEqual(calls(literal.model, 'common/app.c::App'), [], '取值仍各不相同，但都只是数');
});

test('公共头文件的条件用到排在后面的车型头文件，各车型取值相同时也要算对', async (t) => {
  const files = {
    'common/lib.c': 'int Lib_A(int x) { return x; }\nint Lib_B(int x) { return x; }\n',
    'common/app.c': '#include "sel.h"\nint App(int x) { return STEP(x) + Veh_Main(x); }\n',
    'common/sel.h': '#include "veh.h"\n#if VEH_ID == 2\n#define PICK 1\n#endif\n',
    'common/top.h': '#if PICK\n#define STEP Lib_A\n#else\n#define STEP Lib_B\n#endif\n',
  };
  for (const v of ['Z144', 'Z155']) Object.assign(files, { [`vehicle/${v}/veh.h`]: '#define VEH_ID 2\n', [`vehicle/${v}/ctrl.c`]: '#include "veh.h"\nint Veh_Main(int x) { return x; }\n' });
  const step = built => built.edges.filter(e => e.from === 'common/app.c::App' && e.callee.startsWith('Lib_')).map(e => [e.callee, ...e.variants || []]).sort();
  const { model, next } = await steps(t, files);
  assert.deepEqual(step(model), [['Lib_A']]);
  assert.deepEqual(step((await next({ 'vehicle/Z155/veh.h': '#define VEH_ID 3\n' })).model), [['Lib_A', 'Z144'], ['Lib_B', 'Z155', '其余车型']]);
  assert.deepEqual(step((await next({ 'vehicle/Z144/veh.h': '#define VEH_ID 3\n' })).model), [['Lib_B']]);
});

test('车型的叫法随新目录改变时，没有改过的公共文件不留下旧标签', async (t) => {
  const files = { 'common/app.c': '#include "veh.h"\n#if VEH_ID == 1\nint Only(int x) { return x; }\n#endif\nint App(int x) { return Veh_Main(x); }\n' };
  for (const [i, v] of ['a1', 'b2'].entries()) {
    files[`config/cfg_${v}/veh.h`] = `#define VEH_ID ${i + 1}\n`;
    files[`ctrl/cal_${v}/ctrl.c`] = '#include "veh.h"\nint Veh_Main(int x) { return x; }\n';
  }
  const { model, next } = await steps(t, files), only = built => built.functions.find(fn => fn.name === 'Only').variants;
  assert.match(only(model)[0], /^c(fg|al)_a1$/);
  const plain = await next({ 'zone/a1/zone.c': 'int Zone(int x) { return x; }\n', 'zone/b2/zone.c': 'int Zone(int x) { return x; }\n' });
  assert.deepEqual(only(plain.model), ['a1', '其余车型'], '其余车型没有 VEH_ID，说不准编不编译');
});

test('改一个车型只重新提取受影响的文件', async (t) => {
  const files = {
    'common/lib.c': 'int Lib_A(int x) { return x; }\nint Lib_B(int x) { return x; }\n',
    'common/uses.c': '#include "veh.h"\nint Uses(int x) { return VEH_LOOKUP(x); }\n',
    'common/switch.c': '#include "veh.h"\nint Switch(int x)\n{\n#if VEH_ID == 1\n    return Lib_A(x);\n#else\n    return Lib_B(x);\n#endif\n}\n',
    'common/plain.c': '#include "veh.h"\nint Plain(int x) { return Veh_Main(x); }\n',
  };
  const header = (id, lib, extra = '') => `#define VEH_ID ${id}\n#define VEH_LOOKUP(x) ${lib}(x)\n${extra}`;
  for (const [i, v] of ['Z144', 'Z155', 'Z166'].entries()) {
    files[`vehicle/${v}/veh.h`] = header(i + 1, 'Lib_A');
    files[`vehicle/${v}/ctrl.c`] = '#include "veh.h"\nint Veh_Main(int x) { return VEH_LOOKUP(x); }\n';
  }
  const { next } = await steps(t, files);
  const extracted = async (changes, message, expected) => assert.equal((await next(changes)).extracted, expected, message);
  await extracted({ 'vehicle/Z155/ctrl.c': files['vehicle/Z155/ctrl.c'] + 'int Veh_More(int x) { return x; }\n' }, '车型的源文件只影响自己', 1);
  await extracted({ 'vehicle/Z155/veh.h': header(2, 'Lib_A', '#define VEH_UNUSED 1\n') }, '没有人用到的宏', 1);
  await extracted({ 'vehicle/Z155/veh.h': header(2, 'Lib_B') }, '头文件、用到它的车型文件和公共文件，不含另外两个车型', 3);
  await extracted({ 'vehicle/Z155/veh.h': header(7, 'Lib_B') }, '头文件和按编号分支的公共文件', 2);
});

test('机种表只改说明或没有目录的行时不重新提取；车型增减才重做受影响的文件', async (t) => {
  const table = (...rows) => `[general data]\n#soft\n\n${rows.join('\n')}\n`, z144 = 'Z144  F21_144  144  AB', z155 = 'Z155  F21_155  155  AC', otter = 'Otter  F21_222  222  AD';
  const files = {
    'common/lib.c': 'int Lib_A(int x) { return x; }\nint Lib_B(int x) { return x; }\n',
    'common/switch.c': '#include "veh.h"\nint Switch(int x)\n{\n#if VEH_ID == 1\n    return Lib_A(x);\n#else\n    return Lib_B(x);\n#endif\n}\n',
    'common/plain.c': 'int Plain(int x) { return Lib_A(x); }\n',
    'common/run.c': '#ifdef OTTER\nint Run(int x) { return Otter_Main(x); }\n#endif\n',
    'vehicle/Otter/otter_main.c': 'static int g_otter;\nint Otter_Main(int x) { g_otter = x; return Lib_B(x); }\n',
    'cfg/Project.def': table(z144, z155),
  };
  for (const [i, v] of ['Z144', 'Z155'].entries()) {
    files[`vehicle/${v}/veh.h`] = `#define VEH_ID ${i + 1}\n`;
    files[`vehicle/${v}/ctrl.c`] = '#include "veh.h"\nint Veh_Main(int x) { return Switch(x); }\n';
  }
  const { model, next } = await steps(t, files), valuesOf = ({ model: { variants } }) => variants.dimensions.map(d => d.values);
  assert.deepEqual(valuesOf({ model }), [['Z144', 'Z155']]);
  const extracted = async (changes, message, expected) => { const result = await next(changes); assert.equal(result.extracted, expected, message); return result; };
  const relabelled = await extracted({ 'cfg/Project.def': table(z155, z144.replace('AB', 'NEW'), 'Y901  F21_901  901  AD') }, '次序、说明和没有目录的行', 0);
  assert.deepEqual(relabelled.model.variants.table.rows.map(row => [row.name, row.cells[3], row.directory]), [['Z155', 'AC', 'vehicle/Z155'], ['Z144', 'NEW', 'vehicle/Z144'], ['Y901', 'AD', null]]);
  assert.deepEqual(valuesOf(relabelled), [['Z144', 'Z155']]);
  const third = await extracted({ 'cfg/Project.def': table(z144, z155, otter) }, '只有按车型分支的公共文件记着世界的编号', 1);
  assert.deepEqual(valuesOf(third), [['Otter', 'Z144', 'Z155']]);
  const seen = value => projectModel(third.model, variantIndex(third.model.variants).select({ vehicle: value }), rebuildIndex).edges.filter(e => e.from === 'common/run.c::Run').map(e => e.to);
  assert.deepEqual([seen('Otter'), seen('Z144')], [['vehicle/Otter/otter_main.c::Otter_Main'], ['ext::Otter_Main']]);
  await extracted({ 'cfg/Project.def': table(z144, z155, otter), 'doc/Project.def': table('Y901', 'Y902') }, '另有一份对不上的副本', 0);
  assert.deepEqual(valuesOf(await extracted({ 'cfg/Project.def': null, 'doc/Project.def': null }, '删掉以后恢复原样', 1)), [['Z144', 'Z155']]);
});

test('机种表处理不了时的提示不会因为沿用上次的划分而消失', async (t) => {
  const space = workspace(t), def = '[general data]\nX222 F21_222\nX333 F21_333\n';
  const files = { 'v/X222/a.c': 'int A2(void) { return 1; }\n', 'v/X333/b.c': 'int B3(void) { return 1; }\n', 'app/m.c': 'int main(void) { return 0; }\n', 'Project.def': def };
  const warned = async (changes) => {
    space.sync(new Map(Object.entries(Object.assign(files, changes))));
    const { model } = await space.load();
    return [model.variants?.dimensions.length ?? 0, model.warnings.map(({ file, error }) => [file, /boom/.test(error)])];
  };
  t.mock.method(String.prototype, 'normalize', () => { throw new Error('boom'); });
  const failed = [0, [['Project.def', true]]];
  assert.deepEqual(await warned({}), failed);
  assert.deepEqual(await warned({}), failed, '什么都没改');
  assert.deepEqual(await warned({ 'app/m.c': 'int main(void) { return 1; }\n' }), failed, '只改了源文件');
  t.mock.restoreAll();
  assert.deepEqual(await warned({ 'Project.def': def + '\n' }), [1, []]);
});
