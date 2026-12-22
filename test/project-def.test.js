import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildIndex, decodeSource, listSourceFiles, rebuildIndex, scanSources } from '../src/core/index.js';
import { compareProjects } from '../src/core/compare.js';
import { detectClang } from '../src/core/parsers/clang-config.js';
import { parseProjectDef, plainName, tableCandidates } from '../src/core/project-def.js';
import { listProjectDefs } from '../src/core/source-files.js';
import { cacheKey } from '../src/core/store.js';
import { describeVariants, detectVariants, outlineSource, projectModel, variantIndex } from '../src/core/variants.js';
import { randomTable, vehicleTree } from './fixtures/project-def.js';
import { LAYOUTS, modularProject, random, variantProject, writeProject } from './fixtures/variant-project.js';

const detect = (files, def, options = {}) => detectVariants([...files.keys()].map(rel => ({ rel, isHeader: rel.endsWith('.h') })), ({ rel }) => outlineSource(files.get(rel)),
  { ...options, ...(def === undefined ? {} : { defs: [{ rel: 'cfg/Project.def', sections: parseProjectDef(def) }] }) });
const project = entries => new Map(Object.entries(entries));
const valuesOf = variants => variants?.dimensions.map(d => d.values) ?? null;
const callsOf = model => new Set(model.edges.filter(e => e.kind !== 'var' && !e.to.startsWith('ext::')).map(e => `${e.from}->${e.to}:${e.line}`));

// 用户给出的写法：节名、#soft、空行，然后一个车型一行。
const quoted = '[general data]\r\n#soft\r\n\r\n\r\n    X222      F21_555       222   AB      \r\n    x333      F21_556       333   AC      16M\r\n';
// 两个车型没有任何同名文件和函数，只看源码无从知道它们互斥。
const alone = (a = 'x222', b = 'X333') => ({
  [`vehicle/${a}/map.c`]: 'int Map222(int x) { return x; }\n', [`vehicle/${b}/ctrl.c`]: 'int Ctrl333(int x) { Lib_Log(); return x; }\n',
  'vehicle/common/base.c': 'int Base(void) { return 0; }\n', 'lib/log.c': 'void Lib_Log(void) {}\n',
  'app/main.c': 'int main(void) { Lib_Log(); return Map222(1) + Ctrl333(2) + Base(); }\n',
});

test('按节、注释和空白拆行；制表符、全角空格、CRLF、BOM 和行尾注释都不影响', () => {
  assert.deepEqual(parseProjectDef(quoted), [{ name: 'general data', rows: [
    { line: 5, cells: ['X222', 'F21_555', '222', 'AB'] }, { line: 6, cells: ['x333', 'F21_556', '333', 'AC', '16M'] }] }]);
  const messy = '\ufefforphan 1\n[ a ]\n\tX222\t\tF21#5　222  // 备注\r\n"X333", F21 ;X444\n; X555\n # X666\r\n[b]\rhttp://x/y  1\n[a] \nX777\n[';
  assert.deepEqual(parseProjectDef(messy).map(({ name, rows }) => [name, rows.map(row => row.cells)]), [
    ['', [['orphan', '1']]], ['a', [['X222', 'F21#5', '222'], ['X333', 'F21'], ['X777']]], ['b', [['http://x/y', '1']]]]);
  assert.deepEqual(parseProjectDef(''), []);
  assert.equal(plainName(' Ｘ-222_a '), 'x222a');
});

test('Shift-JIS、GBK 和 UTF-8 的说明文字不影响 ASCII 列', () => {
  const sjis = Buffer.from([0x8b, 0x40, 0x8e, 0xed]), gbk = Buffer.from([0xb3, 0xb5, 0xd0, 0xcd]), gbkBox = Buffer.from([0xb1, 0xe4, 0xcb, 0xd9, 0xcf, 0xe4]);
  const file = (word, head = word) => Buffer.concat([Buffer.from('['), head, Buffer.from(']\n#'), word, Buffer.from('\nX222\tF21_555\t222\tAB\t'), word, Buffer.from(' ; '), word, Buffer.from('\n')]);
  for (const bytes of [file(sjis), file(gbk), file(gbk, gbkBox), file(Buffer.from('機種')), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), file(Buffer.from('车型'))])]) {
    const [section, ...rest] = parseProjectDef(decodeSource(bytes));
    assert.equal(rest.length, 0);
    assert.deepEqual(section.rows.map(row => row.cells.slice(0, 4)), [['X222', 'F21_555', '222', 'AB']]);
  }
});

test('主键列由数据决定：与目录名对上的不同名字最多的那一列', () => {
  const defs = [{ rel: 'Project.def', sections: parseProjectDef('[modules]\napp 1\nlib 2\ncommon 3\n[general data]\nF1 app X-222 lib\nF2 app x_333 lib\nF3 lib X444 app\n') }];
  const directories = new Set(['app', 'lib', 'common', 'x222', 'x333']);
  const [first, ...rest] = tableCandidates(defs, key => directories.has(key));
  assert.deepEqual([first.section, first.column, [...first.keys]], ['general data', 2, ['x222', 'x333']]);
  assert.deepEqual(rest, [], '通用目录名不参与对照');
});

test('用户给出的写法：X222 与 x222 大小写不一致时照样对上，没有重复文件的车型也互斥', async (t) => {
  for (const [a, b] of [['x222', 'X333'], ['X222', 'x333'], ['X-222', 'x_333']]) {
    const files = project(alone(a, b)), model = await buildIndex(writeProject(files, t));
    assert.equal(model.variants, undefined, '没有 Project.def 时看不出来');
    files.set('cfg/Project.def', quoted);
    const listed = await buildIndex(writeProject(files, t)), space = variantIndex(listed.variants);
    assert.deepEqual(new Set(valuesOf(listed.variants)[0]), new Set([a, b]));
    assert.equal(space.mask(`vehicle/${a}/map.c`) & space.mask(`vehicle/${b}/ctrl.c`), 0n);
    for (const file of ['vehicle/common/base.c', 'app/main.c', 'lib/log.c']) assert.equal(space.tag(file), '', file);
    const called = value => projectModel(listed, space.select({ vehicle: value }), rebuildIndex).edges.filter(e => e.from === 'app/main.c::main').map(e => e.callee);
    assert.deepEqual([called(null), called(a), called(b)], [['Lib_Log', 'Map222', 'Ctrl333', 'Base'], ['Lib_Log', 'Map222', 'Base'], ['Lib_Log', 'Ctrl333', 'Base']]);
    const { table } = listed.variants;
    assert.deepEqual([table.file, table.section, table.column, table.rows.map(row => [row.name, row.directory])],
      ['cfg/Project.def', 'general data', 0, [['X222', `vehicle/${a}`], ['x333', `vehicle/${b}`]]]);
    assert.ok(!listed.files.some(file => /\.def$/i.test(file.rel)), '它不是源码，不进文件清单');
  }
});

test('随机机种表和目录树：车型恰好是表里的目录加上源码能认出的目录，模块永远不是', () => {
  let rowsSeen = 0, unlistedSeen = 0;
  for (let seed = 1; seed <= Number(process.env.SEEDS || 400); seed++) {
    const tree = vehicleTree(seed), table = randomTable(tree), label = `seed=${seed} layout=${tree.layout}\n${table.text}`;
    const parsed = parseProjectDef(table.text).find(section => plainName(section.name) === 'generaldata');
    assert.deepEqual(parsed.rows.slice(table.versions).map(row => row.cells), table.rows.map(row => row.cells), label);
    const variants = detect(tree.files, table.text), space = variantIndex(variants);
    assert.equal(variants?.dimensions.length, 1, label);
    assert.deepEqual([...variants.dimensions[0].values].sort(), [...tree.dirs, ...tree.unlisted].sort(), label);
    for (const rel of tree.files.keys()) {
      const name = [...tree.dirs, ...tree.unlisted].find(value => rel.split('/').includes(value)) || '';
      assert.equal(space.tag(rel), name, `${label}\n${rel}`);
    }
    // 表里的行一行不少、次序照旧，没有目录的车型也在内；其他节的行不混进来。
    assert.equal(variants.table.column, table.column, label);
    assert.deepEqual(variants.table.rows.map(row => [row.name, row.directory !== null]),
      table.rows.map(row => [row.name, tree.own.some(name => plainName(name) === plainName(row.name))]), label);
    const plain = detect(tree.files);
    assert.deepEqual([...plain?.dimensions[0].values ?? []].sort(), [...tree.unlisted].sort(), '生成的车型确实只能靠表认出');
    rowsSeen += table.rows.length;
    unlistedSeen += tree.unlisted.length;
  }
  assert.ok(rowsSeen > 1000 && unlistedSeen > 50, `${rowsSeen} ${unlistedSeen}`);
});

test('其他节里恰好等于目录名的词不会把模块变成车型', () => {
  const modules = '[modules]\napp 1 x\nlib 2 x\ncommon 3 x\nshift 4 x\nclutch 5 x\nuart0 6 x\nuart1 7 x\n';
  const files = project({ 'app/shift/shift.c': 'void Shift(void) { Uart0(); }', 'app/clutch/clutch.c': 'void Clutch(void) {}', 'lib/log.c': 'void Log(void) {}', 'common/c.c': 'void Common(void) {}',
    'drv/uart0/u.c': 'void Uart0(void) {}', 'drv/uart1/v.c': 'void Uart1(void) {}', 'app/main.c': 'int main(void) { Shift(); Clutch(); Uart1(); return 0; }' });
  assert.equal(detect(files, modules), null);
  // 写进 general data 的模块名也不算：它们会一起进程序。
  assert.equal(detect(files, modules.replace(/uart.*\n/g, '').replace('modules', 'general data')), null);
  for (let seed = 1; seed <= 300; seed++) {
    const tree = modularProject(seed), names = [...new Set([...tree.keys()].flatMap(rel => rel.split('/').slice(0, -1)))];
    assert.equal(detect(tree, `[parts]\n${names.map((name, i) => `${name} ${i} R${i}`).join('\n')}\n`), null, `seed=${seed}: ${names}`);
  }
  // 车型用普通单词命名时，同级并列又没有这种反证才算。
  const birds = project({ 'v/falcon/a.c': 'int A(void) { return 1; }', 'v/Otter/b.c': 'int B(void) { return 2; }', 'app/main.c': 'int main(void) {\n#ifdef OTTER\n return B();\n#else\n return A();\n#endif\n}' });
  assert.deepEqual(valuesOf(detect(birds, '[general data]\nname code\nFalcon F1 1\nOTTER F2 2\nHeron F3 3\n')), [['Otter', 'falcon']]);
  assert.equal(detect(birds, '[birds]\nFalcon F1 1\nOtter F2 2\n'), null);
  // 与真正的机种表同时存在时，后者照常生效。
  const both = new Map([...files, ...project(alone())]);
  assert.deepEqual(valuesOf(detect(both, modules + quoted)), [['X333', 'x222']]);
});

test('节名不是 general data 时，要由源码确认或没有任何反证才采信', () => {
  const table = quoted.replace('general data', 'vehicle list');
  const files = project(alone());
  assert.equal(detect(files, table), null, 'main 无条件调用两者独有的函数，它们在同一个程序里');
  files.set('app/main.c', 'int main(void) { Lib_Log();\n#ifdef X222\n Map222(1);\n#else\n Ctrl333(1);\n#endif\n return Base(); }');
  assert.deepEqual(valuesOf(detect(files, table)), [['X333', 'x222']]);
  // 两个车型已由重复的函数确认，表里的第三个随之加入。
  const confirmed = project({ ...alone(), 'vehicle/x222/same.c': 'int Same(void) { return 1; }', 'vehicle/X333/same.c': 'int Same(void) { return 2; }', 'vehicle/x444/own.c': 'int Own(void) { return Map222(1); }' });
  assert.deepEqual(valuesOf(detect(confirmed)), [['X333', 'x222']]);
  assert.deepEqual(valuesOf(detect(confirmed, table + 'X444 F21_557 444 AD\r\n')), [['X333', 'x222', 'x444']]);
});

test('源码认出而表里没有的目录保留；散在各模块下的车型归入同一维度', () => {
  const same = { 'vehicle/K1/same.c': 'int Same(void) { return 1; }', 'vehicle/K2/same.c': 'int Same(void) { return 2; }' };
  assert.deepEqual(valuesOf(detect(project({ ...alone(), ...same }), quoted)), [['K1', 'K2', 'X333', 'x222']]);
  // 硬件目录与车型目录互相独立，不因为有表而并在一起。
  const boards = { 'board/hw1/adc.c': 'int Adc(void) { return 1; }', 'board/hw2/adc.c': 'int Adc(void) { return 2; }' };
  assert.deepEqual(valuesOf(detect(project({ ...alone(), ...boards }), quoted)), [['hw1', 'hw2'], ['X333', 'x222']]);
  // 同一节里先列出模块版本，车型目录套在这些模块下面。
  const nested = detect(project({ 'shift/x222/a.c': 'int A(void) { return 1; }', 'shift/X333/b.c': 'int B(void) { return 1; }', 'shift/s.c': 'int S(void) { return C(); }', 'clutch/c.c': 'int C(void) { return 0; }' }),
    quoted.replace('#soft', 'shift 1.0\nclutch 1.1'));
  assert.deepEqual([valuesOf(nested), nested.table.rows.map(row => row.name)], [[['X333', 'x222']], ['X222', 'x333']]);
  const spread = detect(project({ 'shift/x222/a.c': 'int A(void) { return 1; }', 'clutch/X333/b.c': 'int B(void) { return 1; }', 'torque/cal_x222/c.c': 'int C(void) { return 1; }', 'torque/cal_x333/d.c': 'int D(void) { return 1; }' }), quoted);
  assert.deepEqual(valuesOf(spread), [['X333', 'x222']]);
  assert.equal(variantIndex(spread).tag('torque/cal_x222/c.c'), 'x222');
  // 旁边的 X222_old 不是 X222，源码认为它是另一份就仍是另一份。
  const old = detect(project({ 'v/X222/m.c': 'int M(void) { return 1; }', 'v/X222_old/m.c': 'int M(void) { return 1; }', 'v/X333/m.c': 'int M(void) { return 1; }' }), quoted);
  assert.deepEqual(valuesOf(old), [['X222', 'X222_old', 'X333']]);
  assert.deepEqual(old.table.rows.map(row => row.directory), ['v/X222', 'v/X333']);
  // 目录名还带着别的编号，每个车型各不相同；两者有没有重复的函数都一样。
  for (const body of ['Same', 'Own']) {
    const tree = project({ 'v/X222_F21555/m.c': `int ${body}(void) { return 1; }`, 'v/x333-F21556/m.c': `int ${body === 'Own' ? 'Other' : body}(void) { return 1; }`, 'v/x222_old/n.h': '#define N 1' });
    const { dimensions, table } = detect(tree, quoted);
    assert.deepEqual(dimensions.map(d => d.values.filter(value => /F21/.test(value))), [['X222_F21555', 'x333-F21556']], body);
    assert.deepEqual(table.rows.map(row => row.directory), ['v/X222_F21555', 'v/x333-F21556'], body);
  }
});

test('只有一个车型有目录时不成维度，但表仍可读', () => {
  const { dimensions, table } = detect(project({ 'vehicle/x222/a.c': 'int A(void) { return 1; }', 'app/m.c': 'int main(void) { return A(); }' }), quoted);
  assert.deepEqual(dimensions, []);
  assert.deepEqual(table.rows.map(row => row.directory), ['vehicle/x222', null]);
  assert.equal(detect(project({ 'app/m.c': 'int main(void) { return 0; }' }), quoted), null, '一个都对不上');
});

test('选定构建配置时只看有源文件的车型目录', () => {
  const files = project({ 'v/x222/a.c': 'int A(void) { return 1; }', 'v/x333/veh.h': '#define VEH 3\n' });
  assert.deepEqual(valuesOf(detect(files, quoted)), [['x222', 'x333']]);
  assert.deepEqual(valuesOf(detect(files, quoted, { headerOnly: false })), []);
});

// 解析耗时、生成时刻和临时目录之外逐项比较。
const comparable = ({ _index, generatedAt, elapsedMs, root, externalDeps, ...model }) => ({ ...model,
  externalDeps: externalDeps.map(({ file, size }) => [path.relative(root, file), size]) });

test('没有 Project.def、或表里没有一个目录名时，模型逐项不变', async (t) => {
  const samples = fileURLToPath(new URL('../samples/tcu', import.meta.url));
  const unrelated = '[general data]\n#soft\nY901 F21_001 901 AB\nY902 F21_002 902 AC\n[modules]\napp 1\nlib 2\ncommon 3\n';
  const trees = [new Map(listSourceFiles(samples).map(abs => [path.relative(samples, abs).split(path.sep).join('/'), fs.readFileSync(abs)])),
    ...[1, 2, 3, 4, 5, 6].map(seed => variantProject({ seed, layout: LAYOUTS[seed % LAYOUTS.length], vehicles: 2 + seed, boards: seed % 3 === 0 ? 2 : 0 }).files),
    ...[1, 2, 3].map(seed => modularProject(seed))];
  for (const [i, files] of trees.entries()) {
    const plain = comparable(await buildIndex(writeProject(files, t)));
    assert.deepEqual(comparable(await buildIndex(writeProject(new Map([...files, ['tools/Project.def', unrelated]]), t))), plain, `工程 ${i}`);
  }
});

test('表与源码识别一致时只多出这张表，每个车型看到的调用仍与单独构建一致', async (t) => {
  for (let seed = 1; seed <= 25; seed++) {
    const layout = LAYOUTS[seed % LAYOUTS.length], generated = variantProject({ seed, layout, vehicles: 2 + seed % 6, boards: seed % 5 === 0 ? 2 : 0 });
    const rnd = random(seed), label = `seed=${seed} layout=${layout}`;
    const rows = rnd.shuffle(generated.names).map((name, i) => `${rnd.pick([name, name.toLowerCase(), name.toUpperCase()])}\tF21_${100 + i}\t${i}\tA${i}`);
    const files = new Map([...generated.files, ['doc/PROJECT.DEF', `[general data]\n#soft\n\n${rows.join('\n')}\nY901 F21_900 901 A9\n`]]);
    const plain = await buildIndex(writeProject(generated.files, t)), model = await buildIndex(writeProject(files, t));
    const { table, ...variants } = model.variants;
    assert.deepEqual({ ...comparable(model), variants }, comparable(plain), label);
    assert.deepEqual(table.rows.map(row => row.directory !== null), [...rows.map(() => true), false], label);
    for (const world of generated.worlds) {
      const active = Object.fromEntries(variants.dimensions.flatMap(({ id, values }) => values
        .filter(value => [world.vehicle, world.board].some(name => name && value.toLowerCase().split('_').includes(name.toLowerCase()))).map(value => [id, value])));
      const projected = projectModel(model, variantIndex(model.variants).select(active), rebuildIndex);
      assert.deepEqual([...callsOf(projected)].filter(e => !generated.auxiliary(e)).sort(), [...generated.truth(world)].sort(), `${label} ${world.label}`);
    }
  }
});

test('车型清单照文件次序，同一目录的几行合成一项，没有目录的另列，不代为选择', async (t) => {
  const def = '[general data]\n#soft\nX333 F21_556 333 AC 16M\nX222 F21_555 222 AB\nX999 F21_999 999 AD\nx222 F21_557 222 AE\n';
  const files = project({ ...alone(), 'vehicle/K1/same.c': 'int Same(void) { return 1; }', 'vehicle/K2/same.c': 'int Same(void) { return 2; }', 'cfg/project.def': def });
  const model = await buildIndex(writeProject(files, t)), { dimensions: [vehicle] } = describeVariants(model);
  assert.equal(vehicle.active, null);
  assert.deepEqual(vehicle.source, { file: 'cfg/project.def', section: 'general data', rows: 4 });
  assert.deepEqual(vehicle.values.map(({ value, label, rows, functions }) => [value, label, rows, functions]), [
    ['X333', 'X333 · F21_556 · 333 · AC', ['X333  F21_556  333  AC  16M'], 1],
    ['x222', 'X222 · F21_555 · 222 · AB', ['X222  F21_555  222  AB', 'x222  F21_557  222  AE'], 1],
    ['K1', undefined, undefined, 1], ['K2', undefined, undefined, 1]]);
  assert.deepEqual(vehicle.absent, [{ name: 'X999', label: 'X999 · F21_999 · 999 · AD', rows: ['X999  F21_999  999  AD'] }]);
  // 名字不在第一列时仍放在最前。
  files.set('cfg/project.def', '[general data]\nF21_555 222 X222 AB\nF21_556 333 X333 AC\n');
  assert.equal(describeVariants(await buildIndex(writeProject(files, t))).dimensions[0].values[0].label, 'X222 · F21_555 · 222 · AB');
});

test('扫描单独交出 Project.def，改动它会换掉解析缓存的 key', (t) => {
  const dir = writeProject(project({ ...alone(), 'cfg/Project.def': quoted }), t), at = path.join(dir, 'cfg/Project.def');
  const key = () => {
    const defs = [], files = scanSources(dir, [], defs);
    assert.deepEqual(defs.map(def => def.rel), ['cfg/Project.def']);
    assert.ok(files.every(file => /\.[ch]$/.test(file.rel)));
    return [cacheKey([...files, ...defs]), cacheKey(files)];
  };
  assert.deepEqual(listProjectDefs(dir), [{ rel: 'cfg/Project.def', abs: at }]);
  const before = key();
  fs.writeFileSync(at, quoted.replace('X222', 'X777'));
  const after = key();
  assert.notEqual(after[0], before[0]);
  assert.equal(after[1], before[1], '没有 Project.def 的工程 key 不变');
});

test('比较和 Clang 引擎采用同一份机种表', async (t) => {
  const base = { ...alone(), 'cfg/Project.def': quoted }, after = { ...base, 'vehicle/x222/map.c': 'int Map222(int x) { return x + 1; }\n' };
  const model = await buildIndex(writeProject(project(base), t));
  const result = await compareProjects(...[base, base, after].map(files => writeProject(project(files), t)));
  assert.deepEqual(result.model.variants, model.variants);
  if (!detectClang().ok) return t.diagnostic('没有 Clang，跳过后半');
  const prototypes = 'int Map222(int x);\nint Ctrl333(int x);\nint Base(void);\nvoid Lib_Log(void);\n';
  const files = Object.fromEntries(Object.entries(base).map(([rel, text]) => [rel, rel.endsWith('.c') ? prototypes + text : text]));
  const clang = await buildIndex(writeProject(project(files), t), null, null, { parserId: 'clang-ast' });
  assert.deepEqual(clang.warnings, []);
  assert.deepEqual(clang.variants, model.variants);
});

test('统计脚本只输出数字：没有任何文件、目录、函数或车型的名字，也不改动工程目录', async (t) => {
  const script = fileURLToPath(new URL('../scripts/project-stats.mjs', import.meta.url));
  const secret = { gearbox: 'Zqgearbox', a: 'Zq701', b: 'Zq702', c: 'Zq703' };
  const cal = (name, n) => `#define ZQ_LIMIT ${n}\nint Zqfill_Time(int zqarg) { return zqarg + ZQ_LIMIT; }\nint ${name}_Only(void) { return Zqfill_Time(${n}); }\n`;
  const dir = writeProject(project({
    [`${secret.gearbox}/veh/${secret.a}/zqcal.c`]: cal('Zqfirst', 1), [`${secret.gearbox}/veh/${secret.b}/zqcal.c`]: cal('Zqsecond', 2), [`${secret.gearbox}/veh/Zq709/zqcal.c`]: cal('Zqninth', 9),
    [`${secret.gearbox}/veh/${secret.c}/zqother.c`]: 'int Zqthird_Only(void) { return 3; }\n',
    [`${secret.gearbox}/zqtask.c`]: 'int Zqfill_Time(int zqarg);\nvoid Zqtask_10ms(void) { Zqfill_Time(1); Zqfill_Time(2); Zqleaf(); }\nvoid Zqleaf(void) {}\n',
    [`${secret.gearbox}/zqcfg/Project.def`]: `[general data]\n#soft\n\n  ${secret.a.toUpperCase()}  ZQF21_1  701  ZQAB\n  ${secret.b}  ZQF21_2  702  ZQAC\n  ${secret.b}  ZQF21_9  702  ZQAC\n  ${secret.c}  ZQF21_3  703  ZQAD\n  Zq799  ZQF21_4  799  ZQAE  ZQX\n[zqother]\nzqword 1\n`,
  }), t);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stats-test-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const listing = () => fs.readdirSync(dir, { recursive: true }).sort().map((rel) => { const st = fs.statSync(path.join(dir, rel)); return [rel, st.size, st.mtimeMs, st.ctimeMs]; });
  const run = target => spawnSync(process.execPath, [script, target], { encoding: 'utf8', env: { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary } });
  const before = listing(), { stdout, stderr, status } = run(dir), result = JSON.parse(stdout);
  assert.equal(status, 0, stderr);
  assert.deepEqual(listing(), before, '工程目录原样不动');
  assert.deepEqual(fs.readdirSync(temporary), [], '临时数据库已删除');

  const { openMs, ...counts } = result;
  assert.deepEqual(counts, { files: 5, functions: 9, duplicateFunctionNames: 1, unreadFiles: 0, vehicleDimensions: 1, vehiclesByDirectory: [4],
    projectDef: { files: 1, sections: 2, rowsInFile: 6, vehicleRows: 5, rowsWithDirectory: 4, keyColumn: 0, columns: 5, dimension: 0, directoriesNotListed: 1 }, callsWithTargetPerVehicle: 2 });
  assert.ok(openMs.cold > 0 && openMs.cached >= 0, '第二次命中缓存');
  const leaves = value => (value && typeof value === 'object' ? Object.values(value).flatMap(leaves) : [value]);
  assert.ok(leaves(result).every(Number.isFinite), '值全部是数字');
  for (const name of ['zq', path.basename(dir), 'soft', 'general', 'F21']) assert.ok(!(stdout + stderr).toLowerCase().includes(name.toLowerCase()), name);

  // 出错时也不能带出路径。
  const missing = run(path.join(dir, 'Zqmissing'));
  assert.equal(missing.status, 1);
  assert.deepEqual(JSON.parse(missing.stdout), { error: 1 });
  assert.ok(!(missing.stdout + missing.stderr).toLowerCase().includes('zq'));
  assert.deepEqual(JSON.parse(run('').stdout), { error: 1 });
});
