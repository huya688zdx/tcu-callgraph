/**
 * 随机生成多车型工程，并按「每个车型单独链接一次」算出标准答案。
 * 生成器自己知道每次构建包含哪些文件、宏取什么值，答案不经过被测代码。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function random(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: n => Math.floor(next() * n),
    pick: list => list[Math.floor(next() * list.length)],
    chance: p => next() < p,
    shuffle: list => list.map(item => [next(), item]).sort((a, b) => a[0] - b[0]).map(([, item]) => item),
  };
}

const NAMES = ['Z144', 'Z155', 'A88T', 'B12D', 'C301', 'D7X', 'E22', 'F9S', 'Falcon', 'Otter', 'Heron', 'Lynx'];
export const LAYOUTS = ['top', 'root', 'nested', 'deep', 'affixed'];
const SLOTS = [
  { module: 'shift', dir: 'calib', file: 'cal_shift.c', fns: ['Cal_GetShiftPoint', 'Cal_GetUpshift', 'Cal_GetDownshift', 'Cal_Interp'] },
  { module: 'clutch', dir: 'calib', file: 'cal_clutch.c', fns: ['Cal_GetFillTime', 'Cal_GetKissPoint', 'Cal_ClutchTemp'] },
  { module: 'control', dir: 'app', file: 'veh_ctrl.c', fns: ['Veh_Init', 'Veh_Main', 'Veh_ModeJudge', 'Veh_Limit'] },
];
const BOARD_FNS = ['Hw_ReadAdc', 'Hw_WritePwm', 'Hw_Reset'];

class SourceFile {
  constructor(rel) { this.rel = rel; this.lines = []; }
  add(...text) { this.lines.push(...text); return this.lines.length; }
  get text() { return this.lines.join('\n') + '\n'; }
}

/**
 * @param {{seed:number, vehicles?:number, layout?:string, boards?:number, missing?:number}} options
 * boards 大于 0 时再加一个与车型无关的硬件维度；missing 是某车型缺某个函数的概率；
 * typedefTables 决定函数指针数组用 typedef 还是直接声明；compiled 按真实编译器求条件。
 */
export function variantProject({ seed, vehicles = 3, layout = 'top', boards = 0, missing = 0.15, typedefTables = seed % 2 === 0, compiled = false } = {}) {
  const rnd = random(seed);
  const names = rnd.shuffle(NAMES).slice(0, vehicles);
  const hardware = ['hw1', 'hw2', 'hw3', 'hw4'].slice(0, boards);
  const place = (slot, name) => ({
    top: `vehicle/${name}/${slot.dir}/${slot.file}`,
    root: `${name}/${slot.dir}/${slot.file}`,
    nested: `${slot.module}/${name.toLowerCase()}/${slot.file}`,
    deep: `src/app/product/${name}/${slot.dir}/${slot.file}`,
    affixed: `${slot.module}/cal_${name.toLowerCase()}/${slot.file}`,
  })[layout];
  const headerOf = name => ({ top: `vehicle/${name}/inc/veh_cfg.h`, root: `${name}/inc/veh_cfg.h`, nested: `config/${name.toLowerCase()}/veh_cfg.h`,
    deep: `src/app/product/${name}/inc/veh_cfg.h`, affixed: `config/${name}/veh_cfg.h` })[layout];

  const arrayOf = name => (typedefTables ? `const VehFn ${name}[2]` : `int (* const ${name}[2])(int)`);
  const files = new Map(), tags = new Map(), definitions = [], calls = [], accesses = [];
  const open = (rel, tag = {}) => { const file = new SourceFile(rel); files.set(rel, file); tags.set(rel, tag); return file; };
  const worlds = names.flatMap(vehicle => (boards ? hardware : [null]).map(board => ({ vehicle, board, label: [vehicle, board].filter(Boolean).join('/') })));
  const inWorld = (rel, world) => { const tag = tags.get(rel); return (!tag.vehicle || tag.vehicle === world.vehicle) && (!tag.board || tag.board === world.board); };

  // 每个车型：宏取值、特性开关、缺少哪些函数。
  const looked = rnd.shuffle(['Lib_Lookup', 'Lib_Mul', 'Lib_Filter', 'Lib_Rate']);
  const config = new Map(names.map((name, i) => [name, {
    id: i + 1, lookup: looked[rnd.int(looked.length)], step: rnd.pick(['Lib_Mul', 'Lib_Rate']), fast: rnd.chance(0.5), hook: rnd.pick(['Veh_Main', 'Veh_ModeJudge']),
    slot: rnd.int(2),
  }]));
  // 没有一个车型定义的开关可能来自编译参数，解析器照旧保留条件里的调用。
  const fastKnown = compiled || [...config.values()].some(item => item.fast);
  const has = new Map(names.map(name => [name, new Set(SLOTS.flatMap(slot => slot.fns).filter((fn) => ['Veh_Main', 'Veh_ModeJudge'].includes(fn) || !rnd.chance(missing)))]));
  // 所有车型都没有的函数只剩测试桩，那是另一条规则。
  for (const fn of SLOTS.flatMap(slot => slot.fns)) if (![...has.values()].some(set => set.has(fn))) has.get(names[0]).add(fn);

  const lib = open('common/lib/lib.c');
  lib.add('#include "lib.h"');
  const define = (file, name, { isStatic = false, params = 'int x', body }) => {
    const line = file.add('', `${isStatic ? 'static ' : ''}int ${name}(${params})`, '{');
    definitions.push({ file: file.rel, name, isStatic, line: line - 1 });
    body?.(`${file.rel}::${name}`);
    file.add('    return 0;', '}');
  };
  const call = (file, from, text, name, when = () => true, resolveIn = file.rel) => {
    const line = file.add(text);
    calls.push({ from, file: file.rel, line, name, when, resolveIn });
    return line;
  };
  for (const name of looked) define(lib, name, { params: 'int x, int y' });
  define(lib, 'Common_Idle', {});

  const shared = [...new Set(SLOTS.flatMap(slot => slot.fns))];
  const modules = Array.from({ length: 4 + rnd.int(3) }, (_, i) => `mod${i}`);
  const prototypes = ['Common_Idle', ...shared, ...BOARD_FNS, ...modules.flatMap(module => [0, 1, 2].map(i => `${module}_f${i}`))];
  open('common/lib/lib.h').add('#ifndef LIB_H', '#define LIB_H', ...looked.map(n => `int ${n}(int x, int y);`), ...prototypes.map(n => `int ${n}(int x);`),
    'typedef int (*VehFn)(int);', 'typedef struct { int (*init)(int); int (*run)(int); } VehOps;', 'extern const VehOps g_VehOps;', `extern ${arrayOf('g_VehTable')};`,
    'extern int (*g_Hook)(int);', 'extern int g_VehMode;', '#endif');
  // 公共头文件里的包装宏与随车型选择的别名，条件取决于排在后面的车型头文件。
  open('common/app/select.h').add('#ifndef SELECT_H', '#define SELECT_H', '#include "veh_cfg.h"', '#define DO_LOOKUP(x) VEH_LOOKUP(x)',
    '#if VEH_ID == 1', '#define SELECTED_STEP Lib_Mul', '#else', '#define SELECTED_STEP Lib_Rate', '#endif', '#endif');

  for (const name of names) {
    const { id, lookup, step, fast, hook, slot: tableSlot } = config.get(name);
    open(headerOf(name), { vehicle: name }).add('#ifndef VEH_CFG_H', '#define VEH_CFG_H', '#include "lib.h"', `#define VEH_ID ${id}`, `#define VEH_GEARS ${5 + id}`,
      `#define VEH_LOOKUP(x) ${lookup}((x), VEH_GEARS)`, `#define VEH_STEP ${step}`, `#define VEH_SLOT ${tableSlot}`,
      ...(fast ? ['#define VEH_FAST'] : []), ...shared.map(fn => `int ${fn}(int x);`), '#endif');
    for (const slot of SLOTS) {
      const file = open(place(slot, name), { vehicle: name });
      file.add('#include "veh_cfg.h"', '', 'static int s_state;');
      if (slot.file === 'veh_ctrl.c') file.add(`int g_VehMode = ${id};`);
      define(file, 'local_step', { isStatic: true });
      const mine = slot.fns.filter(fn => has.get(name).has(fn));
      const available = [...has.get(name)];
      for (const fn of mine) define(file, fn, { body: (from) => {
        file.add(`    s_state = x + ${id};`);
        call(file, from, '    local_step(x);', 'local_step');
        const line = file.add('    g_VehMode = x;');
        accesses.push({ from, line, file: file.rel });
        for (let k = rnd.int(3); k > 0; k--) { const other = rnd.pick(available); call(file, from, `    ${other}(x);`, other); }
        if (rnd.chance(0.5)) call(file, from, '    VEH_LOOKUP(x);', lookup);
        if (rnd.chance(0.3)) {
          file.add(`#if VEH_ID == ${id}`);
          call(file, from, '    Lib_Filter(x, 1);', 'Lib_Filter');
          file.add('#else');
          call(file, from, '    Lib_Lookup(x, 2);', 'Lib_Lookup', () => false);
          file.add('#endif');
        }
      } });
      const own = `Only_${name}_${slot.module}`;
      define(file, own, { body: from => call(file, from, `    ${mine[0] || 'local_step'}(x);`, mine[0] || 'local_step') });
      if (slot.file === 'veh_ctrl.c') {
        const ops = [mine[0], 'Veh_Main'], table = ['Veh_ModeJudge', own];
        file.add('', `const VehOps g_VehOps = { ${ops.join(', ')} };`, `${arrayOf('g_VehTable')} = { ${table.join(', ')} };`);
        config.get(name).ops = ops;
        config.get(name).table = table;
        define(file, 'Veh_Install', { params: 'void', body: () => { file.add(`    g_Hook = ${hook};`); } });
      }
    }
  }
  for (const hw of hardware) {
    const file = open(`board/${hw}/drv/hw.c`, { board: hw });
    file.add('#include "lib.h"');
    for (const fn of BOARD_FNS) define(file, fn, { body: (from) => { if (rnd.chance(0.5)) call(file, from, '    Common_Idle(x);', 'Common_Idle'); } });
  }

  const hookFile = open('common/app/hook.c');
  hookFile.add('#include "lib.h"', 'int (*g_Hook)(int);');
  const commonTable = [rnd.pick(['Veh_Main', 'Veh_ModeJudge']), 'Common_Idle'];
  hookFile.add(`${arrayOf('g_CommonTable')} = { ${commonTable.join(', ')} };`);
  for (const [m, module] of modules.entries()) {
    const file = open(`common/app/${module}/${module}_main.c`);
    file.add('#include "select.h"', `extern ${arrayOf('g_CommonTable')};`);
    for (let i = 0; i < 3; i++) define(file, `${module}_f${i}`, { body: (from) => {
      for (let k = 2 + rnd.int(4); k > 0; k--) {
        const kind = rnd.int(12), tick = names[rnd.int(names.length)];
        if (kind < 3) { const fn = rnd.pick(shared); call(file, from, `    ${fn}(x);`, fn, world => has.get(world.vehicle).has(fn)); }
        else if (kind === 3) { const peer = `${rnd.pick(modules)}_f${rnd.int(3)}`; call(file, from, `    ${peer}(x);`, peer); }
        else if (kind === 4) { const line = file.add('    VEH_LOOKUP(x);'); for (const v of names) calls.push({ from, file: file.rel, line, name: config.get(v).lookup, when: w => w.vehicle === v, resolveIn: file.rel }); }
        else if (kind === 5) { const line = file.add('    DO_LOOKUP(x + 1);'); for (const v of names) calls.push({ from, file: file.rel, line, name: config.get(v).lookup, when: w => w.vehicle === v, resolveIn: file.rel }); }
        else if (kind === 6) {
          file.add(`#if VEH_ID == ${config.get(tick).id}`);
          call(file, from, '    Lib_Filter(x, 3);', 'Lib_Filter', w => w.vehicle === tick);
          file.add('#else');
          call(file, from, '    Lib_Rate(x, 4);', 'Lib_Rate', w => w.vehicle !== tick);
          file.add('#endif');
        } else if (kind === 7) {
          file.add('#ifdef VEH_FAST');
          call(file, from, '    Veh_Main(x);', 'Veh_Main', w => !fastKnown || config.get(w.vehicle).fast);
          file.add('#endif');
        } else if (kind === 8) { const line = file.add('    g_VehOps.run(x);'); for (const v of names) calls.push({ from, file: file.rel, line, name: config.get(v).ops[1], when: w => w.vehicle === v, resolveIn: place(SLOTS[2], v) }); }
        else if (kind === 9) { const line = file.add('    g_VehTable[VEH_SLOT](x);'); for (const v of names) calls.push({ from, file: file.rel, line, name: config.get(v).table[config.get(v).slot], when: w => w.vehicle === v, resolveIn: place(SLOTS[2], v) }); }
        else if (kind === 10) { const line = file.add('    g_Hook(x);'); for (const v of names) calls.push({ from, file: file.rel, line, name: config.get(v).hook, when: w => w.vehicle === v, resolveIn: place(SLOTS[2], v) }); }
        else {
          const line = file.add('    SELECTED_STEP(x, 5);');
          for (const v of names) calls.push({ from, file: file.rel, line, name: config.get(v).id === 1 ? 'Lib_Mul' : 'Lib_Rate', when: w => w.vehicle === v, resolveIn: file.rel });
          call(file, from, '    g_CommonTable[0](x);', commonTable[0], undefined, 'common/app/hook.c');
        }
      }
      if (boards && rnd.chance(0.6)) { const fn = rnd.pick(BOARD_FNS); call(file, from, `    ${fn}(x);`, fn); }
      if (rnd.chance(0.5)) accesses.push({ from, line: file.add('    x = g_VehMode;'), file: file.rel });
    } });
  }
  // 不参与任何车型构建的桩与仿真副本。
  open('test/stubs/cal_shift.c').add('int Cal_GetShiftPoint(int x) { return 0; }', 'int Cal_GetUpshift(int x) { return 0; }', 'int Cal_Interp(int x) { return 0; }');
  open('sim/cal_clutch.c').add('int Cal_GetFillTime(int x) { return 0; }', 'int Cal_GetKissPoint(int x) { return 0; }');
  open('test/test_shift.c').add('int Cal_GetShiftPoint(int x);', 'int main(void) { return Cal_GetShiftPoint(1); }');

  const auxiliary = rel => /^(test|sim)\//.test(rel);
  return {
    names, worlds, files: new Map([...files].map(([rel, file]) => [rel, file.text])), tags, auxiliary,
    inWorld,
    /** 单独构建一个车型时的全部调用："调用者->被调者:行号"。 */
    truth(world) {
      const symbols = new Map();
      for (const def of definitions) if (!def.isStatic && inWorld(def.file, world)) {
        if (symbols.has(def.name)) throw new Error(`生成器给出了重复定义：${def.name}`);
        symbols.set(def.name, def);
      }
      const edges = new Set();
      for (const { from, file, line, name, when, resolveIn } of calls) {
        if (!inWorld(file, world) || !when(world)) continue;
        const target = definitions.find(def => def.name === name && def.file === resolveIn) || symbols.get(name);
        if (target) edges.add(`${from}->${target.file}::${name}:${line}`);
      }
      return edges;
    },
    /** 这次构建里读写 g_VehMode 的函数，它们共用一个变量，且只与本车型的定义相连。 */
    readers: world => new Set(accesses.filter(({ file }) => inWorld(file, world)).map(({ from }) => from)),
    variableFile: world => place(SLOTS[2], world.vehicle),
  };
}

/** 模块目录同名文件很多、但都会链接进同一个程序的工程；不应识别出任何变体。 */
export function modularProject(seed) {
  const rnd = random(seed);
  const files = new Map();
  const modules = rnd.shuffle(['shift', 'clutch', 'torque', 'can', 'nvm', 'diag', 'adc', 'uart0', 'uart1', 'spi']).slice(0, 4 + rnd.int(5));
  const names = rnd.shuffle(['main.c', 'init.c', 'cfg.c', 'util.c', 'state.c']).slice(0, 3 + rnd.int(3));
  const root = rnd.pick(['', 'src/', 'components/app/']);
  for (const module of modules) for (const name of names) {
    if (rnd.chance(0.15)) continue;
    const stem = `${module}_${name.replace('.c', '')}`;
    const lines = [`#include "${module}.h"`, 'static int s_count;', 'static void step(void) { s_count++; }', 'static int clamp(int v) { return v; }'];
    for (let i = 1 + rnd.int(4); i > 0; i--) lines.push(`void ${stem}_${i}(void) { step(); clamp(1); ${rnd.pick(modules)}_${names[0].replace('.c', '')}_1(); }`);
    files.set(`${root}${module}/${rnd.chance(0.3) ? 'src/' : ''}${name}`, lines.join('\n') + '\n');
  }
  for (const module of modules) files.set(`${root}${module}/${module}.h`, `#define ${module.toUpperCase()}_SIZE ${rnd.int(9)}\n#define QUEUE_LEN ${rnd.int(9)}\n`);
  // 每个模块各带同名配置头和一次性工具函数，仍是普通模块。
  if (rnd.chance(0.5)) for (const module of modules) files.set(`${root}${module}/cfg.h`, `#ifndef CFG_H\n#define CFG_H\n#define QUEUE_LEN ${rnd.int(9)}\n#define STACK ${rnd.int(9)}\n#endif\n`);
  for (const [rel, text] of [...files]) {
    if (!rel.endsWith('.c') || !rnd.chance(0.4)) continue;
    const mirror = rnd.pick(['test/', 'stubs/', 'mock/', 'host/', 'sim/', 'unit/']);
    files.set(mirror + rel, text);
  }
  // 几个独立小程序各有自己的 main。
  if (rnd.chance(0.5)) for (const tool of ['dump', 'flash']) files.set(`tools/${tool}/main.c`, `static void run(void) {}\nint main(void) { run(); return 0; }\n`);
  return files;
}

export function writeProject(files, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-variants-'));
  t?.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const [rel, text] of files) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  return dir;
}
