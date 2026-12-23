/**
 * 车型目录放在各模块里面的工程：FS/X3-6/ctrl.c 整份顶替 FS/ctrl.c，只有 X3-6 用它，没有自己那一份的车型照用公共文件。
 *
 * 工程由一份状态描述：哪些公共文件、哪个车型在哪个模块里有哪几份自己的文件。标准答案不在这里算，
 * 而是由 separate() 给出「只为一个车型构建」时参与的文件，由测试单独解析，见 layered-vehicles.test.js。
 */
import { random } from './variant-project.js';

/** 每组是一个工程里会同时出现的写法；X3-6 与 x3_6 是同一个名字，X3-6 与 X3-8 不是。 */
const NAMES = [
  ['X3-6', 'X2-8-1', 'X5-1', 'X3-8', 'X7', 'X12-4B', 'X3-6-2'],
  ['363', '281', '281A', '555', '1044'],
  ['A88T_2', 'A88T_4', 'Z144', 'B12D', 'C301'],
  ['MEB.3-1', 'MEB.3-2', 'MQB.7-2', 'MQB.3-1'],
];
/** 模块可以套在任意深度，车型目录在模块目录里，也可以再往下隔一层。 */
const MODULES = ['src/FS', 'src/BSW/can', 'src/BSW/adc_10ms', 'src/ASW/shift/calc', 'lib/v2', 'drv'];
const LIBS = ['Lib_Mul', 'Lib_Rate', 'Lib_Look', 'Lib_Filter'];
const CALLS = ['call', 'call', 'call', 'macro', 'macroFn', 'ownMacro', 'slot', 'enumSlot', 'exact', 'ops', 'hook', 'inline', 'global', 'global', 'static', 'branch', 'common', 'field'];

/** compiled：给真正的编译器看的工程，没有定义的宏和没有声明的函数都要避开。 */
export function layeredProject(seed, { vehicles = 1 + seed % 5, listed = seed % 3 === 0, compiled = false } = {}) {
  const r = random(seed), names = r.shuffle(NAMES[seed % NAMES.length]).slice(0, vehicles);
  const paths = r.shuffle(MODULES).slice(0, 2 + r.int(3));
  let serial = 0;
  const body = () => Array.from({ length: 1 + r.int(4) }, () => ({ kind: r.pick(CALLS), a: r.int(1000), b: r.int(1000) }));
  /** 一份源文件：a 必有，其余函数可以没有；own 是只有这一份才有的函数。 */
  const source = () => ({ id: ++serial, a: body(), b: r.chance(0.75) ? body() : null, c: r.chance(0.5) ? body() : null, own: r.chance(0.3), hook: r.int(3), flip: r.chance(0.5), period: r.pick([5, 10, 20, 100]) });
  const header = () => ({ id: ++serial, lib: r.pick(LIBS), other: r.pick(LIBS), slot: r.int(2), enumSlot: r.int(2), extra: r.chance(0.4) ? r.pick(LIBS) : null, runFirst: r.chance(0.5), inline: r.pick(LIBS) });

  /** 模块 → { files: 相对路径 → { common, own: Map<车型, 内容> }, header: 同样的形状 } */
  const modules = new Map(paths.map((dir, m) => {
    const files = new Map(Array.from({ length: 2 + r.int(2) }, (_, i) => [`${r.chance(0.3) ? 'sub/' : ''}m${m}_f${i}.c`, { key: `M${m}F${i}`, common: source(), own: new Map() }]));
    return [dir, { m, files, header: { common: header(), own: new Map() } }];
  }));
  const someModule = () => r.pick([...modules.values()]);
  const sources = () => [...modules].flatMap(([dir, module]) => [...module.files].map(([rel, file]) => ({ dir, module, rel, file })));
  /** 单凭源码认得出的车型：至少有一份自己的源文件顶替公共文件。 */
  const proves = name => sources().filter(({ file }) => file.common && file.own.has(name)).length;
  for (const name of names) {
    const all = r.shuffle(sources());
    for (const { file } of all.slice(0, 1 + r.int(all.length))) file.own.set(name, source());
    if (r.chance(0.6)) someModule().header.own.set(name, header());
  }
  // 只有个别车型才有的文件，没有公共的那一份。
  let extras = 0;
  const addExtra = () => { const module = someModule(), own = new Map(r.shuffle(names).slice(0, 1 + r.int(2)).map(name => [name, source()])); module.files.set(`m${module.m}_x${extras}.c`, { key: `M${module.m}X${extras++}`, common: null, own }); };
  for (let i = r.int(3); i > 0; i--) addExtra();

  const state = { modules, names, noise: r.chance(0.5), listed: listed ? { order: r.shuffle(names), file: 'cfg/Project.def', spell: r.int(3) } : null, table: [r.int(9), r.int(9)] };

  // ---------------- 编辑 ----------------
  const someSource = () => r.pick(sources());
  const rewrite = (copy) => { const at = r.pick(['a', 'b', 'c'].filter(key => copy[key])); r.pick([() => copy[at].push(...body().slice(0, 1)), () => { copy[at] = body(); }, () => { copy.own = !copy.own; }, () => { copy.hook = r.int(3); }, () => { copy.flip = !copy.flip; }])(); };
  const edits = {
    改公共文件() { const { file } = someSource(); if (file.common) rewrite(file.common); },
    改车型自己的文件() { const { file } = someSource(), [own] = r.shuffle([...file.own.values()]); if (own) rewrite(own); },
    车型新建自己的一份() { const { file } = someSource(), name = r.pick(names); if (!file.own.has(name)) file.own.set(name, file.common && r.chance(0.5) ? { ...structuredClone(file.common), id: ++serial } : source()); },
    车型删掉自己的一份() { const { file } = someSource(), name = r.pick(names); if (file.own.has(name) && (!file.common || proves(name) > 1) && (file.common || file.own.size > 1)) file.own.delete(name); },
    车型新建自己的头文件() { const { header: own } = someModule(), name = r.pick(names); own.own.set(name, header()); },
    车型删掉自己的头文件() { someModule().header.own.delete(r.pick(names)); },
    改公共头文件() { someModule().header.common = header(); },
    改车型头文件() { const own = someModule().header.own, [name] = r.shuffle([...own.keys()]); if (name) own.set(name, header()); },
    只有个别车型的文件() { addExtra(); },
    补上公共的一份() { const lone = sources().filter(({ file }) => !file.common); if (lone.length) r.pick(lone).file.common = source(); },
    杂物() { state.noise = !state.noise; },
    ...(listed ? { 机种表() { state.listed.spell = r.int(3); state.listed.order = r.shuffle(names); } } : {}),
  };

  // ---------------- 生成 ----------------
  const functionsOf = key => [`${key}_a`, `${key}_b`, `${key}_c`];
  function texts() {
    const files = new Map(), owner = new Map();
    const pool = sources().flatMap(({ file }) => functionsOf(file.key)), all = [...modules.values()];
    const put = (rel, vehicle, lines) => { files.set(rel, lines.join('\n') + '\n'); owner.set(rel, vehicle); };
    const globals = sources().map(({ file }) => `g_${file.key}`);

    const write = (module, key, { id, a, b, c, own, hook, flip, period }, vehicle) => {
      const M = `M${module.m}`, lines = ['#include "lib.h"', `#include "${M.toLowerCase()}_cfg.h"`, `int g_${key} = ${id};`, `static int step(int x) { return x + ${id}; }`];
      const statement = ({ kind, a: p, b: q }) => {
        const other = all[p % all.length], O = `M${other.m}`, lib = LIBS[p % LIBS.length];
        switch (kind) {
          case 'call': return [`    ${pool[p % pool.length]}(x);`];
          case 'common': return [`    ${lib}(x, 1);`];
          case 'static': return ['    step(x);'];
          case 'macro': return [`    ${M}_LIB(x, 2);`];
          case 'macroFn': return [`    ${M}_CALL(x);`];
          case 'ownMacro': return compiled ? [`#ifdef ${M}_EXTRA`, `    ${M}_EXTRA(x, 3);`, '#endif'] : [`    ${M}_EXTRA(x, 3);`];
          case 'slot': return [`    g_${M}_tab[${M}_SLOT](x);`];
          case 'enumSlot': return [`    g_${M}_tab[${M}_ENUM](x);`];
          case 'exact': return [`    g_${O}_tab[${q % 2}](x);`];
          case 'ops': return [`    g_${compiled ? M : O}_ops.run(x);`];
          case 'field': return [`    const ${M}_Ops *p${p}_${q} = Pick_Ops(x);`, `    p${p}_${q}->init(x);`];
          case 'hook': return [`    g_${O}_hook(x);`];
          case 'inline': return [`    ${M}_inline(x);`];
          case 'global': { const g = globals[p % globals.length]; return [q % 2 ? `    ${g} = x;` : `    x += ${g};`]; }
          // 两边都只调用公共库，答案由按条件编译的那次解析给出。
          case 'branch': return [`#if ${M}_ID ${q % 2 ? '>' : '<'} ${id % 40}`, `    ${lib}(x, 4);`, '#else', `    ${LIBS[(p + 1) % LIBS.length]}(x, 5);`, '#endif'];
        }
      };
      const define = (name, list) => lines.push('', `int ${name}(int x)`, '{', ...list.flatMap(statement), '    return x;', '}');
      define(`${key}_a`, a);
      if (b) define(`${key}_b`, b);
      if (c) define(`${key}_c`, c);
      if (own) define(`${key}_only${id}`, a.slice(0, 1));
      lines.push('', `void Task_${key}_${period}ms(void) { ${key}_a(1); }`);
      // 每个模块的第一份源文件定义模块的分派表、结构体和函数指针。
      if (key === [...module.files.values()][0].key) {
        const two = [`${key}_a`, `${M}_stop`];
        lines.push(`int ${M}_stop(int x) { return x; }`, `const Fn g_${M}_tab[2] = { ${(flip ? two.toReversed() : two).join(', ')} };`,
          `const ${M}_Ops g_${M}_ops = { ${(flip ? two.toReversed() : two).join(', ')} };`, `int (*g_${M}_hook)(int);`,
          `void ${M}_install(void) { g_${M}_hook = ${functionsOf(pool[hook % pool.length].slice(0, -2))[0]}; }`);
      }
      return lines;
    };
    const headerText = ({ m }, { id, lib, other, slot, enumSlot, extra, runFirst, inline }) => {
      const M = `M${m}`, members = ['int (*init)(int);', 'int (*run)(int);'];
      return [`#ifndef ${M}_CFG_H`, `#define ${M}_CFG_H`, '#include "lib.h"', `#define ${M}_ID ${id}`, `#define ${M}_LIB ${lib}`, `#define ${M}_CALL(x) ${other}((x), ${M}_ID)`,
        `#define ${M}_SLOT ${slot}`, `enum { ${M}_ENUM = ${enumSlot} };`, ...(extra ? [`#define ${M}_EXTRA(x, y) ${extra}((x), (y))`] : []),
        `typedef struct { ${(runFirst ? members.toReversed() : members).join(' ')} } ${M}_Ops;`, `extern const Fn g_${M}_tab[2];`, `extern const ${M}_Ops g_${M}_ops;`, `extern int (*g_${M}_hook)(int);`,
        `static inline int ${M}_inline(int x) { return ${inline}(x, ${id}); }`, '#endif'];
    };

    put('src/common/lib.h', null, ['#ifndef LIB_H', '#define LIB_H', 'typedef int (*Fn)(int);', ...LIBS.map(name => `int ${name}(int x, int y);`), ...pool.map(name => `int ${name}(int x);`),
      ...globals.map(name => `extern int ${name};`), ...all.flatMap(({ m }) => [`int M${m}_stop(int x);`, `extern const Fn g_M${m}_tab[2];`, `extern int (*g_M${m}_hook)(int);`]),
      'const void *Pick_Ops(int x);', 'int xTaskCreate(Fn task, const char *name, int stack, void *argument, int priority, void *handle);', '#endif']);
    put('src/common/lib.c', null, ['#include "lib.h"', ...LIBS.map(name => `int ${name}(int x, int y) { return x + y; }`)]);
    put('src/os/tasks.c', null, ['#include "lib.h"', 'typedef struct { int (*fn)(int); int period; } Row;',
      `const Row scheduleTable[] = { ${state.table.map((n, i) => `{ ${pool[n % pool.length]}, ${50 * (i + 1)} }`).join(', ')} };`,
      `void Boot(void) { xTaskCreate(${pool[(state.table[0] + 1) % pool.length]}, "bg", 128, 0, 1, 0); }`]);
    for (const [dir, module] of modules) {
      const cfg = `m${module.m}_cfg.h`;
      const each = (rel, { common, own }, text) => {
        if (common) put(`${dir}/${rel}`, null, text(common, null));
        for (const [name, copy] of own) put(`${dir}/${name}/${rel}`, name, text(copy, name));
      };
      each(cfg, module.header, copy => headerText(module, copy));
      for (const [rel, file] of module.files) each(rel, file, (copy, name) => write(module, file.key, copy, name));
      // 测试桩、备份和另存的副本不是车型，也不参与任何一次构建。
      if (state.noise) {
        const [rel, file] = [...module.files][0], copy = file.common ?? [...file.own.values()][0];
        for (const place of [`${dir}/ctrl_old/${rel}`, `test/stubs/m${module.m}.c`, `${dir}/${names[0]}_bak/${rel}`]) put(place, undefined, write(module, file.key, copy));
      }
    }
    if (state.listed) {
      const spelled = name => [name, name.toLowerCase(), name.replaceAll('-', '_')][state.listed.spell];
      put(state.listed.file, null, ['[general data]', '#soft', '', ...state.listed.order.map((name, i) => `  ${spelled(name)}   F21_${500 + i}   ${i + 1}  AB`), '  Q901   F21_901  90  AC']);
    }
    return { files, owner };
  }

  return {
    random: r, names, edits,
    build() {
      const { files, owner } = texts();
      return {
        files, names, noise: state.noise,
        /** 不参与任何构建的文件：测试桩和备份。 */
        aside: new Set([...owner].filter(([, vehicle]) => vehicle === undefined).map(([rel]) => rel)),
        /** 只为一个车型构建时的文件；name 为 null 时是没有自己目录的其余车型。文件留在原来的位置，函数的 id 因此可以直接比较。 */
        separate(name) {
          const own = new Set([...owner].filter(([, vehicle]) => vehicle === name && name !== null).map(([rel]) => rel));
          const replaced = new Set([...own].map(rel => rel.replace(`/${name}/`, '/')));
          return new Map([...files].filter(([rel]) => own.has(rel) || (owner.get(rel) === null && !replaced.has(rel) && !/\.def$/.test(rel))));
        },
      };
    },
  };
}
