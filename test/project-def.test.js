import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildIndex, decodeSource, listSourceFiles, rebuildIndex, scanSources } from '../src/core/index.js';
import { compareProjects } from '../src/core/compare.js';
import { detectClang } from '../src/core/parsers/clang-config.js';
import { parseProjectDef, plainName, tableCandidates } from '../src/core/project-def.js';
import { listProjectDefs } from '../src/core/source-files.js';
import { cacheKey } from '../src/core/store.js';
import { describeVariants, detectProjectVariants, detectVariants, outlineSource, projectModel, variantIndex } from '../src/core/variants.js';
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
  assert.deepEqual(parseProjectDef('X222,F21_555,222,AB\nX333, F21_556 333 a,b').map(({ rows }) => rows.map(row => row.cells)), [[['X222', 'F21_555', '222', 'AB'], ['X333', 'F21_556', '333', 'a', 'b']]], '逗号分隔');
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
    const called = value => projectModel(listed, space.select({ vehicle: value }), rebuildIndex).edges.filter(e => e.from === 'app/main.c::main' && !e.absent).map(e => e.callee);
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
    // 没有表时只认得出源码自己证明的，以及与它们同级、写法相近的；没有这样的就一个也认不出，生成的车型确实只能靠表。
    const plain = detect(tree.files)?.dimensions[0].values ?? [];
    assert.ok(tree.unlisted.every(value => plain.includes(value)) && plain.every(value => tree.unlisted.length && [...tree.unlisted, ...tree.dirs].includes(value)), `${label}\n${plain}`);
    rowsSeen += table.rows.length;
    unlistedSeen += tree.unlisted.length;
  }
  assert.ok(rowsSeen > 1000 && unlistedSeen > 50, `${rowsSeen} ${unlistedSeen}`);
});

test('打开工程时按缓存的轮廓识别，与直接读源码识别的结果相同', async (t) => {
  for (let seed = 1; seed <= 60; seed++) {
    const tree = vehicleTree(seed), [first, second] = tree.own, table = randomTable(tree);
    // 自己的静态函数和宏与别的车型的函数同名，不算调用它。
    tree.files.set(`${[...tree.files.keys()].find(rel => rel.endsWith(`/${second}_map.c`)).slice(0, -6)}_near.c`, `static int ${first}_Map(int x) { return x; }\nint ${second}_Near(int x) { return ${first}_Map(x); }\n`);
    tree.files.set('common/near.c', `#define ${second}_Map(x) (x)\nint Common_Near(int x) { return ${second}_Map(x); }\n`);
    const dir = writeProject(new Map([...tree.files, ['cfg/Project.def', table.text]]), t), defs = [], files = scanSources(dir, [], defs);
    const { variants, warnings } = await buildIndex(dir);
    assert.deepEqual(warnings, []);
    assert.equal(variants.table.file, 'cfg/Project.def');
    assert.deepEqual(variants, detectProjectVariants(files, { defs }), `seed=${seed}`);
    assert.deepEqual([...variants.dimensions[0].values].sort(), [...tree.dirs, ...tree.unlisted].sort(), `seed=${seed}`);
  }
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
  // 旁边的 X222_old 是旧的一份，不是又一个车型。
  const old = detect(project({ 'v/X222/m.c': 'int M(void) { return 1; }', 'v/X222_old/m.c': 'int M(void) { return 1; }', 'v/X333/m.c': 'int M(void) { return 1; }' }), quoted);
  assert.deepEqual(valuesOf(old), [['X222', 'X333']]);
  assert.deepEqual(old.table.rows.map(row => row.directory), ['v/X222', 'v/X333']);
  // 目录名还带着别的编号，每个车型各不相同；两者有没有重复的函数都一样。
  for (const body of ['Same', 'Own']) {
    const tree = project({ 'v/X222_F21555/m.c': `int ${body}(void) { return 1; }`, 'v/x333-F21556/m.c': `int ${body === 'Own' ? 'Other' : body}(void) { return 1; }`, 'v/x222_old/n.h': '#define N 1' });
    const { dimensions, table } = detect(tree, quoted);
    assert.deepEqual(dimensions.map(d => d.values.filter(value => /F21/.test(value))), [['X222_F21555', 'x333-F21556']], body);
    assert.deepEqual(table.rows.map(row => row.directory), ['v/X222_F21555', 'v/x333-F21556'], body);
  }
});

// 两行机种表，以及只含一个外部函数的文件；main 无条件调用列出的函数。
const pair = ['X222  F21_555  222  AB  16M', 'X333  F21_556  333  AC  16M'];
const tableOf = (...rows) => `[general data]\n#soft\n\n${rows.join('\n')}\n`;
const fn = (name, ...calls) => `int ${name}(int x) { ${calls.map(call => `${call}(x);`).join(' ')} return x; }\n`;
const treeOf = (files, ...calls) => project({ ...files, 'app/main.c': `int main(void) { ${calls.map(call => `${call}(1);`).join(' ')} return 0; }\n` });
const rowsOf = variants => variants.table.rows.map(row => [row.name, row.directory]);
/** 目录 → 所属取值 */
const placesOf = variants => Object.fromEntries((variants?.dimensions ?? []).flatMap(({ values, entries }) => entries.map(([dir, i]) => [dir, values[i]])));

test('车型名后面带模块名的同级目录：每个车型仍拥有自己的全部模块', () => {
  const repeated = treeOf({ 'src/x222_shift/shift.c': fn('Sh'), 'src/x333_shift/shift.c': fn('Sh'), 'src/x222_clutch/clutch.c': fn('Cl'), 'src/x333_clutch/clutch.c': fn('Cl') }, 'Sh', 'Cl');
  const plain = detect(repeated), { table, ...listed } = detect(repeated, tableOf(...pair));
  assert.deepEqual(listed, plain, '与没有表时一致');
  assert.deepEqual(valuesOf(listed), [['x222_clutch', 'x333_clutch']]);
  const own = treeOf({ 'src/x222_shift/a.c': fn('Sh2'), 'src/x333_shift/b.c': fn('Sh3'), 'src/x222_clutch/c.c': fn('Cl2'), 'src/x333_clutch/d.c': fn('Cl3') }, 'Sh2', 'Cl2', 'Sh3', 'Cl3');
  assert.deepEqual(placesOf(detect(own, tableOf(...pair))), { 'src/x222_clutch': 'x222_clutch', 'src/x222_shift': 'x222_clutch', 'src/x333_clutch': 'x333_clutch', 'src/x333_shift': 'x333_clutch' });
});

test('会一起链接的模块写成代号也不是车型', () => {
  const drivers = { 'drv/can1/c.c': fn('Can1_Send', 'Adc0_Read'), 'drv/adc0/d.c': fn('Adc0_Read') };
  for (const [body, name] of [['车型之间有重复的函数', ['Cal', 'Cal']], ['没有重复', ['A2', 'B3']]]) {
    const files = treeOf({ 'v/X222/a.c': fn(name[0], 'Can1_Send'), 'v/X333/a.c': fn(name[1], 'Can1_Send'), ...drivers }, ...new Set(name), 'Can1_Send');
    const found = detect(files, tableOf('CAN1 500 1', 'ADC0 10 2', ...pair));
    assert.deepEqual([valuesOf(found), rowsOf(found)], [[['X222', 'X333']], [['X222', 'v/X222'], ['X333', 'v/X333']]], body);
  }
  // 另一列写着各车型的硬件，对上的目录比车型还多。
  const units = { 'drv/tm1/a.c': fn('T1', 'T2'), 'drv/tm2/b.c': fn('T2'), 'drv/tm3/c.c': fn('T3') };
  const three = tableOf('X222 F21_555 222 TM1', 'X333 F21_556 333 TM2', 'X444 F21_557 444 TM3');
  const one = detect(treeOf({ 'v/X222/a.c': fn('A2'), ...units }, 'A2', 'T1', 'T3'), three);
  assert.deepEqual([valuesOf(one), rowsOf(one)], [[['X222']], [['X222', 'v/X222'], ['X333', null], ['X444', null]]]);
  assert.deepEqual(valuesOf(detect(treeOf({ 'v/X222/a.c': fn('A2'), 'v/X333/b.c': fn('B3'), ...units }, 'A2', 'B3', 'T1', 'T3'), three)), [['X222', 'X333']]);
  assert.equal(detect(treeOf({ 'src/m1/a.c': fn('M1_Run', 'M2_Run'), 'src/m2/b.c': fn('M2_Run') }, 'M1_Run'), '[general data]\nm1 on\nm2 on\n'), null);
  // 静态函数只在本文件里调用，与别的车型的同名外部函数无关。
  const local = treeOf({ 'v/X222/a.c': 'static int Step(int x) { return x; }\n' + fn('A2', 'Step'), 'v/X333/b.c': fn('Step') + fn('B3', 'Step') }, 'A2', 'B3');
  assert.deepEqual(valuesOf(detect(local, tableOf(...pair))), [['X222', 'X333']]);
  // 许多车型里只有一处借用另一个车型的函数，仍然全是车型。
  const names = Array.from({ length: 12 }, (_, i) => `X${200 + i}`);
  const many = treeOf(Object.fromEntries(names.map((name, i) => [`v/${name}/${name}.c`, fn(`${name}_Run`, ...(i === 3 ? ['X200_Run'] : []))])));
  assert.deepEqual(valuesOf(detect(many, tableOf(...names.map((name, i) => `${name} F${i} ${i} AB`)))), [names]);
});

const withoutTable = variants => { const { table, ...rest } = variants ?? {}; return variants && rest; };

test('源码已认出车型时，同一列里的硬件和模块不并进去，取值也不改名', () => {
  const cars = { 'v/X222/a.c': fn('Cal'), 'v/X333/a.c': fn('Cal') };
  const unchanged = (label, files, ...rows) => assert.deepEqual(withoutTable(detect(files, tableOf(...rows))), detect(files), label);
  unchanged('公共代码无条件调用', treeOf({ ...cars, 'can1/c.c': fn('Can1'), 'can2/d.c': fn('Can2') }, 'Cal', 'Can1', 'Can2'), ...pair, 'CAN1  ver1.0  10  x  y', 'CAN2  ver1.1  10  x  y');
  unchanged('并列在车型旁边、互相调用', treeOf({ ...cars, 'v/k1/k1.c': fn('K1', 'K2'), 'v/k2/k2.c': fn('K2', 'B1'), 'v/b1/b1.c': fn('B1', 'K1'), 'v/b2/b2.c': fn('B2', 'K1') }, 'Cal', 'K1'), 'K1 1 2 3 4', 'K2 1 2 3 4', 'B1 1 2 3 4', 'B2 1 2 3 4', ...pair);
  const chips = { 'drv/drv8871/a.c': fn('Drv'), 'drv/tja1043/b.c': fn('Tja') };
  unchanged('每个车型写一种芯片，公共代码两种都调用', treeOf({ ...cars, ...chips }, 'Cal', 'Drv', 'Tja'), `${pair[0]}  DRV8871`, `${pair[1]}  TJA1043`);
  // R1、R2 是版本，不是 gear1、gear2；v/222_soft 与表里的 222 也不会让它们变成车型。
  const numbers = treeOf({ 'v/222_soft/a.c': fn('Cal'), 'v/333_soft/a.c': fn('Cal'), 'app/gear1/a.c': fn('G1'), 'app/gear2/b.c': fn('G2') }, 'Cal', 'G1', 'G2');
  unchanged('版本号', numbers, '222  F21_555  R1  AB', '333  F21_556  R2  AC');
  unchanged('芯片列', new Map([...numbers, ...project(chips)]), '222  F21_555  DRV8871', '333  F21_556  TJA1043');
  // 工程放在车型目录里，名字是数字或单词。
  for (const [a, b] of [['691', '948'], ['falcon', 'otter']]) {
    const inner = { [`${a}/cal/${a}/s.c`]: fn('Cal'), [`${a}/cal/${b}/s.c`]: fn('Cal'), [`${a}/ctrl/${a}/x.c`]: fn('Xa'), [`${a}/ctrl/${b}/y.c`]: fn('Yb'), [`${a}/app/line/${b}/z.c`]: fn('Zb') };
    unchanged(`${a} 工程`, project({ ...inner, [`${a}/app/main.c`]: 'int main(void) { return Cal(1); }' }), `${a}  F21_500  200`, `${b}  F21_501  203`);
  }
  // 表另外认出 X222_clutch 时，取值仍叫源码里的 X222_shift。
  unchanged('取值名', treeOf({ 'app/X222_shift/s.c': fn('Sh'), 'app/X333_shift/s.c': fn('Sh'), 'app/X222_clutch/a.c': fn('Cl2'), 'app/X333_clutch/b.c': fn('Cl3') }, 'Sh'), ...pair);
});

test('车型没有任何重复时，经函数指针表或公共代码一起链接的模块不是车型', () => {
  const cars = { 'v/X222/a.c': fn('A2'), 'v/X333/b.c': fn('B3') }, chips = { 'v/drv8871/d.c': fn('Drv'), 'v/tja1043/e.c': fn('Tja'), 'v/tja1044/f.c': fn('Tjb') };
  const rows = [...pair, 'DRV8871  1  2  3  4', 'TJA1043  1  2  3  4', 'TJA1044  1  2  3  4'];
  const table = project({ ...cars, ...chips, 'os/t.c': 'int (*const Task[])(int) = { Drv, Tja, Tjb };\nvoid Os_Run(void) { Task[0](1); }\n' });
  assert.deepEqual(valuesOf(detect(table, tableOf(...rows))), [['X222', 'X333']]);
  assert.deepEqual(valuesOf(detect(treeOf({ ...cars, ...chips }, 'Drv', 'Tja', 'Tjb'), tableOf(...rows))), [['X222', 'X333']]);
  // 车型没有目录，另一列的硬件不能顶替。
  const units = { 'drv/can1/c.c': fn('Can1'), 'drv/can2/d.c': fn('Can2'), 'drv/ic9781/e.c': fn('Ic1'), 'drv/ic9951/f.c': fn('Ic2') };
  for (const [a, b] of [['CAN1', 'CAN2'], ['IC9781', 'IC9951']]) {
    assert.equal(detect(treeOf(units, 'Can1', 'Can2', 'Ic1', 'Ic2'), tableOf(...pair.map((row, i) => `${row}  ${[a, b][i]}`), `X444  F21_557  444  AD  16M  ${a}`)), null, a);
  }
  // 单词命名的车型调用了模块，不因此成为模块。
  const words = treeOf({ 'v/falcon/a.c': fn('Fa', 'Can1'), 'v/otter/b.c': fn('Ob'), 'v/heron/c.c': fn('Hc'), ...units }, 'Can1');
  assert.deepEqual(valuesOf(detect(words, tableOf('CAN1 500k x y', 'CAN2 500k x y', 'Falcon F1 1 A', 'Otter F2 2 B', 'Heron F3 3 C'))), [['falcon', 'heron', 'otter']]);
});

test('随机：表里混写一起链接的模块时，源码得出的划分不变，模块不成为车型', () => {
  const pools = [['can1', 'can2', 'can3'], ['k1', 'k2', 'b1', 'b2'], ['uart0', 'uart1'], ['drv8871', 'tja1043', 'tle9012'], ['pwm_ch1', 'pwm_ch2']];
  for (let seed = 1; seed <= Number(process.env.SEEDS || 120); seed++) {
    const rnd = random(seed), { names, files } = variantProject({ seed, layout: LAYOUTS[seed % LAYOUTS.length], vehicles: 2 + seed % 6 });
    const pool = rnd.pick(pools), at = rnd.pick(['drv/', 'app/', 'vehicle/', '']), how = rnd.pick(['chain', 'ring', 'common', 'table']);
    const run = name => `${name}_Run`, plain = new Map(files);
    pool.forEach((name, i) => plain.set(`${at}${name}/${name}.c`, fn(run(name), ...(how === 'ring' || (how === 'chain' && i + 1 < pool.length) ? [run(pool[(i + 1) % pool.length])] : []))));
    plain.set('os/sched.c', how === 'table' ? `int (*const List[])(int) = { ${pool.map(run).join(', ')} };\n` : `void Sched(void) { ${(how === 'common' ? pool : pool.slice(0, 1)).map(name => `${run(name)}(1);`).join(' ')} }\n`);
    const column = rnd.chance(0.5), rows = names.map((name, i) => `${name}  F21_${500 + i}  ${column ? pool[i % pool.length].toUpperCase() : 'R' + i % 4}  AB${i % 3}`);
    const extra = rnd.pick([[], pool.map(name => `${name}  1.0`), pool.map((name, i) => `${name}  ver${i}  10  on`)]);
    const found = detect(plain, tableOf(...(rnd.chance(0.5) ? [...extra, ...rows] : [...rows, ...extra])));
    assert.deepEqual(withoutTable(found), detect(plain), `seed=${seed} ${how} ${at}${pool[0]}`);
  }
});

test('只差分隔符的两个名字各有目录时是两个车型；对不准的写法不猜', () => {
  const rows = tableOf('A1-1 F1 1', 'A11 F2 2', 'A20 F3 3');
  const found = detect(treeOf({ 'v/A1-1/a.c': fn('Aa'), 'v/A11/b.c': fn('Bb'), 'v/A20/c.c': fn('Cc') }, 'Aa', 'Bb', 'Cc'), rows);
  assert.deepEqual([valuesOf(found), rowsOf(found)], [[['A1-1', 'A11', 'A20']], [['A1-1', 'v/A1-1'], ['A11', 'v/A11'], ['A20', 'v/A20']]]);
  const two = detect(treeOf({ 'v/X22_2/a.c': fn('Aa'), 'v/X222/b.c': fn('Bb') }, 'Aa', 'Bb'), tableOf('X22_2 F1 1', 'X222 F2 2'));
  assert.deepEqual(rowsOf(two), [['X22_2', 'v/X22_2'], ['X222', 'v/X222']]);
  // 表里只有 A11，旁边的 A1-1 是另一个目录，不并进 A11。
  assert.deepEqual(placesOf(detect(treeOf({ 'v/A1-1/a.c': fn('Aa'), 'v/A11/b.c': fn('Bb'), 'v/A20/c.c': fn('Cc') }), tableOf('A11 F2 2', 'A20 F3 3'))), { 'v/A11': 'A11', 'v/A20': 'A20' });
});

test('同一行的其他列对上的目录跟随车型；料号目录套在车型里时，车型仍是外层', () => {
  const nested = detect(treeOf({ 'v/X222/F21_555/a.c': fn('A5'), 'v/X222/F21_557/b.c': fn('A7'), 'v/X222/x222c.c': fn('C2'), 'v/X333/F21_556/c.c': fn('B6'), 'v/X333/x333c.c': fn('C3') }, 'C2', 'C3'),
    tableOf(...pair, 'X222 F21_557 222 AD 16M'));
  assert.deepEqual(placesOf(nested), { 'v/X222': 'X222', 'v/X333': 'X333' });
  // 每个车型有好几个料号时，料号目录比车型目录多得多。
  const parts = [1, 2, 3, 4, 5, 6, 7, 8], deep = Object.fromEntries(parts.map(i => [`v/${i % 2 ? 'X222' : 'X333'}/F21_${i}/p.c`, fn(`P${i}`)]));
  assert.deepEqual(placesOf(detect(treeOf(deep), tableOf(...parts.map(i => `${i % 2 ? 'X222' : 'X333'} F21_${i} ${i} AB`)))), { 'v/X222': 'X222', 'v/X333': 'X333' });
  for (const [label, a, b, r] of [['没有重复', 'A2', 'B3', ['R5', 'R6']], ['各有重复', 'Cal', 'Cal', ['Rom', 'Rom']]]) {
    const files = treeOf({ 'v/X222/a.c': fn(a), 'v/X333/a.c': fn(b), 'rom/F21_555/r.c': fn(r[0]), 'rom/F21_556/r.c': fn(r[1]) }, ...new Set([a, b, ...r]));
    const found = detect(files, tableOf(...pair));
    assert.deepEqual(placesOf(found), { 'rom/F21_555': 'X222', 'rom/F21_556': 'X333', 'v/X222': 'X222', 'v/X333': 'X333' }, label);
    assert.deepEqual([valuesOf(found), rowsOf(found)], [[['X222', 'X333']], [['X222', 'v/X222'], ['X333', 'v/X333']]], label);
  }
  // 同一车型的两个料号彼此互斥，是另一层选择，不并进车型。
  const versions = detect(treeOf({ 'v/X222/a.c': fn('Cal'), 'v/X333/a.c': fn('Cal'), ...Object.fromEntries([5, 6, 7].map(i => [`rom/F21_55${i}/r.c`, fn('Rom')])) }, 'Cal', 'Rom'), tableOf(...pair, 'X222 F21_557 222 AD'));
  assert.deepEqual(valuesOf(versions), [['F21_555', 'F21_556', 'F21_557'], ['X222', 'X333']]);
  // 车型调用了另一行的目录：这一列说的不是归属。
  const crossed = treeOf({ 'v/X222/a.c': fn('A2', 'T2'), 'v/X333/b.c': fn('B3', 'T1'), 'drv/tm1/a.c': fn('T1'), 'drv/tm2/b.c': fn('T2') }, 'A2', 'B3');
  assert.deepEqual(placesOf(detect(crossed, tableOf('X222 F1 222 TM1', 'X333 F2 333 TM2'))), { 'v/X222': 'X222', 'v/X333': 'X333' });
});

test('整个工程放在以车型命名的目录里：里面的车型照样识别，只有一个维度', () => {
  for (const top of ['X222', 'x222_soft']) for (const [b, calls] of [['Cal', ['Cal']], ['B3', ['Cal', 'B3']]]) {
    const files = project({ [`${top}/vehicle/X222/a.c`]: fn('Cal'), [`${top}/vehicle/X333/a.c`]: fn(b), [`${top}/app/main.c`]: `int main(void) { ${calls.map(call => `${call}(1);`).join(' ')} return 0; }\n` });
    const found = detect(files, tableOf(...pair)), label = `${top} ${b}`;
    assert.deepEqual(placesOf(found), { [`${top}/vehicle/X222`]: 'X222', [`${top}/vehicle/X333`]: 'X333' }, label);
    assert.deepEqual(rowsOf(found), [['X222', `${top}/vehicle/X222`], ['X333', `${top}/vehicle/X333`]], label);
  }
});

test('加一张与源码一致的表不改变划分，工程套在车型目录里、表里另写硬件时也一样', () => {
  const tags = variants => variants?.dimensions.map(({ values, entries }) => [values, entries]);
  for (const mode of ['plain', 'wrap', 'wrap-affix', 'hardware column', 'hardware rows']) for (let seed = 1; seed <= Number(process.env.SEEDS || 40); seed++) {
    const { names, files: base } = variantProject({ seed, layout: LAYOUTS[seed % LAYOUTS.length], vehicles: 2 + seed % 5 });
    const top = { wrap: names[0] + '/', 'wrap-affix': names[0] + '_soft/' }[mode] ?? '', files = new Map([...base].map(([rel, text]) => [top + rel, text]));
    if (mode.startsWith('hardware')) files.set('drv/can1/can1.c', fn('Can1_Send', 'Can2_Send')).set('drv/can2/can2.c', fn('Can2_Send')).set('drv/can.c', fn('Can_Main', 'Can1_Send'));
    const rows = names.map((name, i) => `${name}  F21_${500 + i}  ${100 + i}  A${i}${mode === 'hardware column' ? `  CAN${1 + i % 2}` : ''}`);
    if (mode === 'hardware rows') rows.unshift('CAN1 500k', 'CAN2 125k');
    const plain = tags(detect(files));
    assert.ok(plain.length, `${mode} seed=${seed}`);
    assert.deepEqual(tags(detect(files, tableOf(...rows))), plain, `${mode} seed=${seed}`);
  }
});

test('目录名的常见写法：纯数字、几列连写、直接带后缀、括号和中日文字', () => {
  const values = (a, b, rows = pair) => { const found = detect(treeOf({ [`v/${a}/a.c`]: fn('A2'), [`v/${b}/b.c`]: fn('B3') }, 'A2', 'B3'), tableOf(...rows)); return found && [valuesOf(found)[0], found.table.rows.map(row => row.directory)]; };
  for (const [a, b] of [['222', '333'], ['222AB', '333AC'], ['222_AB', '333-AC'], ['x222soft', 'x333soft'], ['calX222', 'calX333'], ['X222(JP)', 'X333(US)'], ['X222用', 'X333用'], ['機種X222', '機種X333']]) {
    assert.deepEqual(values(a, b), [[a, b], [`v/${a}`, `v/${b}`]], a);
  }
  // 后缀不同就分不清是后缀还是另一个代号；数字不能从中间断开。
  assert.equal(values('x222soft', 'x333hard'), null);
  assert.equal(values('X2221', 'X3331'), null);
  // 数字目录之间有调用、或那一列只有几个取值时不算。
  const sizes = Array.from({ length: 40 }, (_, i) => `Y${500 + i} F${i} ${i % 2 ? 128 : 256}`);
  assert.equal(values('128', '256', sizes), null);
  assert.equal(detect(treeOf({ 'v/222/a.c': fn('A2', 'B3'), 'v/333/b.c': fn('B3') }, 'A2'), tableOf(...pair)), null);
  // 别处单独一个同名的数字目录多半另有含义。
  assert.deepEqual(placesOf(detect(treeOf({ 'v/222/a.c': fn('A2'), 'v/333/b.c': fn('B3'), 'lib/fir/333/f.c': fn('Fir') }), tableOf(...pair))), { 'v/222': '222', 'v/333': '333' });
});

test('一个车型有两个互斥目录时各自保留，都带上表里的行，不算没有源码', async (t) => {
  const files = treeOf({ 'v/X222_4WD/a.c': fn('A'), 'v/X222_2WD/a.c': fn('A'), 'v/X333_2WD/a.c': fn('A') }, 'A');
  files.set('Project.def', tableOf(...pair));
  const { dimensions: [vehicle] } = describeVariants(await buildIndex(writeProject(files, t)));
  assert.deepEqual(vehicle.values.map(({ value, label }) => [value, label]), [['X222_2WD', 'X222_2WD · X222 · F21_555 · 222 · AB'], ['X222_4WD', 'X222_4WD · X222 · F21_555 · 222 · AB'], ['X333_2WD', 'X333 · F21_556 · 333 · AC']]);
  assert.deepEqual(vehicle.absent, []);
});

test('列数差得远的设置行不列为没有源码的车型', () => {
  const found = detect(treeOf({ 'v/X222/a.c': fn('A2'), 'v/X333/b.c': fn('B3') }, 'A2'), tableOf('ROM1  0x8000', 'VER2.0', 'CAN2  500k', ...pair, 'X444 F21_557 444'));
  assert.deepEqual(rowsOf(found), [['X222', 'v/X222'], ['X333', 'v/X333'], ['X444', null]]);
});

test('几十万行的表照常打开；处理不了的表只是一条提示', (t) => {
  const rows = Array.from({ length: 150000 }, (_, i) => `X${i % 2 ? 222 : 333}  F21_${i}`);
  assert.equal(detect(treeOf({ 'v/X222/a.c': fn('A2'), 'v/X333/b.c': fn('B3') }), tableOf(rows.join('\n'))).table.rows.length, rows.length);
  const dir = writeProject(new Map([...project(alone()), ['cfg/Project.def', quoted]]), t), warnings = [];
  const files = scanSources(dir), defs = listProjectDefs(dir);
  t.mock.method(String.prototype, 'normalize', () => { throw new Error('boom'); });
  assert.equal(detectProjectVariants(files, { defs, warnings }), null);
  t.mock.restoreAll();
  assert.deepEqual(warnings.map(({ file, error }) => [file, /boom/.test(error)]), [['cfg/Project.def', true]]);
  assert.deepEqual(new Set(valuesOf(detectProjectVariants(files, { defs }))[0]), new Set(['x222', 'X333']));
});

test('有 Project.def 却没有用上时说明，用上了或没有这份文件时不说', async (t) => {
  const info = async (files, defs) => describeVariants(await buildIndex(writeProject(project(files), t)), {}, defs).unmatched;
  const files = { ...alone(), 'cfg/Project.def': quoted.replaceAll('222', '777').replaceAll('333', '888') };
  assert.equal(await info(files, ['cfg/Project.def']), 'cfg/Project.def');
  assert.equal(await info(alone(), []), undefined);
  assert.equal(await info({ ...alone(), 'cfg/Project.def': quoted }, ['cfg/Project.def']), undefined);
});

test('只有一个车型建了目录也成立：表里的其余车型都用公共代码', () => {
  const { dimensions, table } = detect(project({ 'vehicle/x222/a.c': 'int A(void) { return 1; }', 'app/m.c': 'int main(void) { return A(); }' }), quoted);
  assert.deepEqual(dimensions.map(d => d.values), [['x222']]);
  assert.deepEqual(table.rows.map(row => row.directory), ['vehicle/x222', null]);
  // 表里没有写法相近的别的名字时，看不出这一列是车型的清单。
  assert.deepEqual(valuesOf(detect(project({ 'vehicle/x222/a.c': 'int A(void) { return 1; }', 'app/m.c': 'int main(void) { return A(); }' }), '[general data]\nX222 1\nspeed 2\n')) ?? [], []);
  assert.equal(detect(project({ 'app/m.c': 'int main(void) { return 0; }' }), quoted), null, '一个都对不上');
});

test('选定构建配置时只看有源文件的车型目录', () => {
  const files = project({ 'v/x222/a.c': 'int A(void) { return 1; }', 'v/x333/veh.h': '#define VEH 3\n' });
  assert.deepEqual(valuesOf(detect(files, quoted)), [['x222', 'x333']]);
  assert.deepEqual(valuesOf(detect(files, quoted, { headerOnly: false })), [['x222']]);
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
  // 对照目录放在工程里、又各带一份机种表时，仍用工程自己的那一份。
  const nested = { ...Object.fromEntries(Object.entries(base).filter(([rel]) => rel !== 'cfg/Project.def')), 'tools/list/Project.def': quoted.replace('AB', 'OWN') };
  const outer = writeProject(project({ ...nested, ...Object.fromEntries(['before', 'after'].flatMap(side => Object.entries(side === 'after' ? after : base).map(([rel, text]) => [`${side}/${rel}`, text]))) }), t);
  const { model: { variants: { table } } } = await compareProjects(outer, path.join(outer, 'before'), path.join(outer, 'after'));
  assert.deepEqual([table.file, table.rows[0].cells[3]], ['tools/list/Project.def', 'OWN']);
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

  const { openMs, filesReparsedAfterEdit, ...counts } = result;
  assert.deepEqual(counts, { files: 5, functions: 9, duplicateFunctionNames: 1, unreadFiles: 0, vehicleDimensions: 1, vehiclesByDirectory: [4],
    projectDef: { files: 1, sections: 2, rowsInFile: 6, vehicleRows: 5, rowsWithDirectory: 4, keyColumn: 0, columns: 5, dimension: 0, directoriesNotListed: 1 }, callsWithTargetPerVehicle: 2 });
  assert.ok(openMs.cold > 0 && openMs.cached >= 0, '第二次命中缓存');
  assert.ok(openMs.edited > 0);
  assert.equal(filesReparsedAfterEdit, 1, '改一个源文件只重新提取它自己');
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

test('统计脚本随时可以中断：立即结束，删掉临时数据库，退出码为 1', async (t) => {
  const script = fileURLToPath(new URL('../scripts/project-stats.mjs', import.meta.url));
  const body = Array.from({ length: 60 }, (_, k) => `int F_@_${k}(int x) { if (x) { return F_@_${(k + 1) % 60}(x - 1); } return x + ${k}; }`).join('\n');
  const dir = writeProject(new Map(Array.from({ length: 400 }, (_, i) => [`m${i}/f.c`, body.replaceAll('@', i)])), t);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stats-test-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const child = spawn(process.execPath, [script, dir], { env: { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary } });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  const closed = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
  // 临时数据库出现以后正在解析，这时线程不会让出。
  while (!fs.readdirSync(temporary, { recursive: true }).some(name => name.endsWith('stats.db'))) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 100));
  child.kill('SIGINT');
  // Windows 的 kill 直接结束进程，不经过信号处理。
  if (process.platform === 'win32') { await closed; return; }
  assert.deepEqual(await closed, { code: 1, signal: null });
  assert.deepEqual(Object.keys(JSON.parse(out)), ['error']);
  assert.deepEqual(fs.readdirSync(temporary), []);
});
