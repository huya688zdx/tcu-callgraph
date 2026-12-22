/**
 * 可以逐处编辑的多车型工程，并随时给出「每个车型单独构建」的标准答案。
 *
 * 工程由一份状态描述，编辑只改状态，文件和答案都重新生成，所以答案不经过被测代码，
 * 也不会和文件内容脱节。状态以外的一切都由种子决定。
 */
import { random } from './variant-project.js';

const NAMES = ['Z144', 'Z155', 'A88T', 'B12D', 'C301', 'D7X', 'E22', 'F9S', 'Falcon', 'Otter', 'Heron', 'Lynx', 'G71', 'H05'];
const LAYOUTS = {
  top: name => ({ inc: `vehicle/${name}/inc/veh_cfg.h`, src: (_, file) => `vehicle/${name}/src/${file}` }),
  root: name => ({ inc: `${name}/veh_cfg.h`, src: (_, file) => `${name}/${file}` }),
  nested: name => ({ inc: `config/${name.toLowerCase()}/veh_cfg.h`, src: (module, file) => `${module}/${name.toLowerCase()}/${file}` }),
  affixed: name => ({ inc: `config/cfg_${name}/veh_cfg.h`, src: (module, file) => `${module}/cal_${name.toLowerCase()}/${file}` }),
};
const LIBS = ['Lib_Mul', 'Lib_Rate', 'Lib_Lookup', 'Lib_Filter'];
// 前两个每个车型都有，其余可以缺。
const SHARED = { ctrl: ['Veh_Main', 'Veh_Mode', 'Veh_Limit'], cal: ['Cal_Point', 'Cal_Fill', 'Cal_Interp'] };
const FUNCTIONS = Object.values(SHARED).flat();
const STUB_FILE = 'test/stubs/veh_cal.c', STUBS = ['Cal_Point', 'Cal_Fill'];
const REQUIRED = new Set(['Veh_Main', 'Veh_Mode', 'Cal_Point']);

export function editableProject(seed, { vehicles = 3, layout = Object.keys(LAYOUTS)[seed % 4] } = {}) {
  const r = random(seed), pathsOf = LAYOUTS[layout];
  const names = r.shuffle(NAMES).slice(0, vehicles);
  let serial = 0;

  // ---------------- 状态 ----------------
  const newVehicle = () => ({
    id: ++serial, lookup: r.pick(LIBS), step: r.pick(LIBS), op: r.pick(LIBS), gears: r.int(9), slot: r.int(2), enumSlot: r.int(2),
    direct: r.chance(0.5), fast: r.chance(0.5), limiter: r.chance(0.5) ? r.pick(LIBS) : null, extra: r.chance(0.4) ? r.pick(LIBS) : null, hook: r.pick(['Veh_Main', 'Veh_Mode']),
    functions: new Map(FUNCTIONS.filter(name => REQUIRED.has(name) || r.chance(0.8)).map(name => [name, vehicleBody()])), pad: {},
  });
  const VEHICLE_KINDS = ['local', 'shared', 'shared', 'lookup', 'step', 'own', 'table', 'common', 'call', 'limiter', 'mode', 'appMode', 'number', 'derived', 'slots'];
  const COMMON_KINDS = ['shared', 'shared', 'shared', 'peer', 'lookup', 'wrapped', 'switch', 'choose', 'fast', 'extra', 'limiter', 'ops', 'table', 'hook',
    'selected', 'commonTable', 'call', 'feature', 'paste', 'mode', 'appMode', 'number', 'enumTable', 'derived', 'slots'];
  const newStatement = kinds => ({ kind: r.pick(kinds), a: r.int(1000), b: r.int(1000) });
  function vehicleBody() { return Array.from({ length: 1 + r.int(4) }, () => newStatement(VEHICLE_KINDS)); }
  const commonBody = () => Array.from({ length: 2 + r.int(4) }, () => newStatement(COMMON_KINDS));

  const state = {
    vehicles: new Map(names.map(name => [name, newVehicle()])),
    modules: new Map(Array.from({ length: 3 + r.int(3) }, (_, i) => [`mod${i}`, [commonBody(), commonBody()]])),
    selectId: 1 + r.int(3), limiter: r.pick(LIBS), call: r.pick(LIBS), wrapper: 'VEH_LOOKUP', slot: r.int(2), feature: r.int(2), runFirst: r.chance(0.5), ownAppMode: r.chance(0.5),
    table: [r.pick(FUNCTIONS.slice(0, 2)), 'Common_Idle'], pad: {},
  };
  let modules = state.modules.size;

  // ---------------- 编辑 ----------------
  const someVehicle = () => r.pick([...state.vehicles.values()]);
  const mutate = (body, kinds) => {
    const at = r.int(body.length + 1), action = r.int(3);
    if (action === 0 || body.length < 2) body.splice(at, 0, newStatement(kinds));
    else if (action === 1) body.splice(Math.min(at, body.length - 1), 1);
    else body[Math.min(at, body.length - 1)] = newStatement(kinds);
  };
  const edits = {
    车型头文件的宏() { const v = someVehicle(); r.pick([() => { v.lookup = r.pick(LIBS); }, () => { v.step = r.pick(LIBS); }, () => { v.op = r.pick(LIBS); }, () => { v.slot ^= 1; },
      () => { v.limiter = v.limiter ? null : r.pick(LIBS); }, () => { v.extra = v.extra ? null : r.pick(LIBS); }])(); },
    车型头文件的数值() { someVehicle().gears = r.int(99); },
    车型头文件的枚举() { someVehicle().enumSlot ^= 1; },
    车型改为经公共头文件取得配置() { const v = someVehicle(); v.direct = !v.direct; },
    车型头文件的开关() { const v = someVehicle(); v.fast = !v.fast; },
    车型的编号() { someVehicle().id = r.chance(0.5) ? 1 + r.int(4) : ++serial; },
    公共头文件的宏() { r.pick([() => { state.call = r.pick(LIBS); }, () => { state.limiter = r.pick(LIBS); }, () => { state.wrapper = r.pick(['VEH_LOOKUP', 'VEH_STEP_OF']); }])(); },
    公共头文件的条件() { state.selectId = 1 + r.int(4); },
    公共头文件的枚举() { state.slot ^= 1; },
    公共开关() { state.feature ^= 1; },
    全局变量改由车型定义() { state.ownAppMode = !state.ownAppMode; },
    公共类型() { state.runFirst = !state.runFirst; },
    公共分派表() { state.table = [r.pick(FUNCTIONS.slice(0, 2)), 'Common_Idle']; },
    公共函数体() { mutate(r.pick(r.pick([...state.modules.values()])), COMMON_KINDS); },
    车型函数体() { mutate(r.pick([...someVehicle().functions.values()]), VEHICLE_KINDS); },
    车型增减函数() {
      const v = someVehicle(), name = r.pick(FUNCTIONS.filter(name => !REQUIRED.has(name)));
      if (!v.functions.delete(name)) v.functions.set(name, vehicleBody());
    },
    新增车型() {
      const free = NAMES.filter(name => !state.vehicles.has(name));
      if (state.vehicles.size < 8) state.vehicles.set(r.pick(free), r.chance(0.5) ? newVehicle() : { ...structuredClone(someVehicle()), id: ++serial });
    },
    删除车型() { if (state.vehicles.size > 1) state.vehicles.delete(r.pick([...state.vehicles.keys()])); },
    车型目录改名() {
      const from = r.pick([...state.vehicles.keys()]), to = r.pick(NAMES.filter(name => !state.vehicles.has(name)));
      state.vehicles = new Map([...state.vehicles].map(([name, v]) => [name === from ? to : name, v]));
    },
    增减公共文件() {
      if (state.modules.size > 2 && r.chance(0.5)) state.modules.delete(r.pick([...state.modules.keys()]));
      else state.modules.set(`mod${modules++}`, [commonBody(), commonBody()]);
    },
    挪动行号() { const pad = r.chance(0.5) ? state.pad : someVehicle().pad, key = r.pick(['header', 'source']); pad[key] = (pad[key] || 0) + 1; },
  };

  // ---------------- 生成 ----------------
  function build() {
    const files = new Map(), owner = new Map(), definitions = new Map(), calls = [], accesses = [];
    const vehicles = [...state.vehicles.keys()], of = name => state.vehicles.get(name);
    const each = pick => name => [pick(of(name), name)].flat();
    const open = (rel, vehicle = null, pad = 0) => {
      const lines = Array.from({ length: pad }, () => '/* 说明 */');
      owner.set(rel, vehicle);
      const file = { rel, vehicle, add: (...text) => lines.push(...text), define(name, body, { isStatic = false, params = 'int x' } = {}) {
        file.add('', `${isStatic ? 'static ' : ''}int ${name}(${params})`, '{');
        definitions.set(`${rel}::${name}`, { name, vehicle, isStatic });
        body?.(`${rel}::${name}`);
        file.add('    return 0;', '}');
      } };
      files.set(rel, lines);
      return file;
    };
    /** targets(车型) 给出这个车型在这里调用的函数名；at 是名字的查找起点，缺省为所在文件；assigned 表示目标由运行时赋值决定。 */
    const call = (file, from, text, targets, at = () => file.rel, assigned = false) =>
      calls.push({ from, vehicle: file.vehicle, line: file.add(text), targets, at, assigned });
    const srcOf = (name, module = 'ctrl') => pathsOf(name).src(module, module === 'ctrl' ? 'veh_ctrl.c' : 'veh_cal.c');
    // 条件里的宏在各车型都一样时与车型无关，解析器照旧保留全部分支。
    const varies = key => new Set(vehicles.map(name => of(name)[key])).size > 1, decided = varies('id');
    const modules = [...state.modules.keys()], fastKnown = vehicles.some(name => of(name).fast);
    const lookups = [];
    const runOf = v => ({ first: 'Veh_Main', second: 'Veh_Mode' })[state.runFirst ? 'first' : 'second'];
    const limiterOf = v => v.limiter ?? state.limiter;
    const wrapped = v => (state.wrapper === 'VEH_LOOKUP' ? v.lookup : v.step);

    const statement = (file, from, { kind, a, b }, mine) => {
      const own = file.vehicle && of(file.vehicle), lib = LIBS[a % LIBS.length], line = (text, targets, at) => call(file, from, text, targets, at);
      const branch = (condition, yes, no, taken) => {
        file.add(condition);
        line(`    ${yes}(x, 3);`, each(v => (!decided || taken(v) ? yes : [])));
        file.add('#else');
        line(`    ${no}(x, 4);`, each(v => (!decided || !taken(v) ? no : [])));
        file.add('#endif');
      };
      switch (kind) {
        case 'local': return line('    local_step(x);', () => ['local_step']);
        case 'shared': {
          const name = (mine || FUNCTIONS)[a % (mine || FUNCTIONS).length];
          return line(`    ${name}(x);`, () => [name]);
        }
        case 'lookup': lookups.push(calls.length); return line('    VEH_LOOKUP(x);', each(v => v.lookup));
        case 'step': return line('    VEH_STEP(x, 1);', each(v => v.step));
        case 'own': return branch(`#if VEH_ID == ${own.id}`, lib, 'Common_Idle', () => true);
        case 'table': return line(`    g_VehTable[${own ? 'VEH_ENUM_SLOT' : 'VEH_SLOT'}](x);`, each(v => ['Veh_Mode', 'Veh_Only'][own ? v.enumSlot : v.slot]), srcOf);
        // 枚举值各车型不同：公共代码直接用，或经公共头文件里由车型的宏、枚举算出的枚举用。
        case 'enumTable': return line('    g_VehTable[VEH_ENUM_SLOT](x);', each(v => ['Veh_Mode', 'Veh_Only'][v.enumSlot]), srcOf);
        case 'derived': return a % 2 ? line('    g_VehTable[MACRO_SLOT](x);', each(v => ['Veh_Mode', 'Veh_Only'][v.slot]), srcOf)
          : line('    g_VehTable[OTHER_SLOT](x);', each(v => ['Veh_Mode', 'Veh_Only'][1 - v.enumSlot]), srcOf);
        case 'slots': return line(`    g_CommonSlots[${a % 2}](x);`, each(v => (v.enumSlot === a % 2 ? 'Veh_Main' : 'Common_Idle')));
        case 'common': case 'peer': { const name = `${modules[a % modules.length]}_f${b % 2}`; return line(`    ${name}(x);`, () => [name]); }
        case 'call': return line('    COMMON_CALL(x);', () => [state.call]);
        case 'limiter': return line('    VEH_LIMITER(x);', each(limiterOf));
        case 'wrapped': if (state.wrapper === 'VEH_LOOKUP') lookups.push(calls.length); return line('    DO_LOOKUP(x + 1);', each(wrapped));
        case 'switch': return branch(`#if VEH_ID == ${1 + a % 5}`, lib, 'Common_Idle', v => v.id === 1 + a % 5);
        case 'choose': {
          const [first, second] = [1 + a % 4, 1 + b % 4], either = decided || varies('slot');
          file.add(`#if VEH_ID == ${first} && defined(VEH_SLOT)`);
          line('    Lib_Mul(x, 5);', each(v => (!either || v.id === first ? 'Lib_Mul' : [])));
          file.add(`#elif (VEH_ID == ${second}) || (VEH_ID > 6)`);
          line('    Lib_Rate(x, 6);', each(v => (!(either && v.id === first) && (!decided || v.id === second || v.id > 6) ? 'Lib_Rate' : [])));
          file.add('#endif');
          return;
        }
        // 没有一个车型定义的开关可能来自编译参数，解析器照旧保留条件里的调用。
        case 'fast': file.add('#ifdef VEH_FAST'); line('    Veh_Main(x);', each(v => (v.fast || !fastKnown ? 'Veh_Main' : []))); return file.add('#endif');
        case 'extra': file.add('#ifdef VEH_EXTRA'); line('    VEH_EXTRA(x);', each(v => v.extra ?? [])); return file.add('#endif');
        case 'ops': return line('    g_VehOps.run(x);', each(runOf), srcOf);
        case 'hook': return call(file, from, '    g_Hook(x);', each(v => v.hook), srcOf, true);
        case 'selected': return line('    SELECTED_STEP(x, 5);', each(v => (v.id === state.selectId ? 'Lib_Mul' : 'Lib_Rate')));
        case 'commonTable': return line('    g_CommonTable[COMMON_SLOT](x);', () => [state.table[state.slot]], () => 'common/app/table.c');
        case 'feature': file.add('#if COMMON_FEATURE'); line('    Lib_Filter(x, 6);', () => ['Lib_Filter']); file.add('#else'); line('    Lib_Mul(x, 7);', () => ['Lib_Mul']); return file.add('#endif');
        case 'paste': return line('    VEH_CAT(Lib_, VEH_OP)(x, 1);', each(v => v.op));
        case 'mode': case 'appMode': {
          const variable = kind === 'mode' ? 'g_VehMode' : 'g_AppMode';
          file.add(`    ${variable} = x;`);
          return accesses.push({ from, vehicle: file.vehicle, variable });
        }
        case 'number': return file.add(`    x += VEH_GEARS * ${a % 9};`);
      }
    };

    const lib = open('common/lib/lib.c', null, state.pad.source);
    lib.add('#include "lib.h"');
    for (const name of LIBS) lib.define(name, null, { params: 'int x, int y' });
    lib.define('Common_Idle');
    const members = ['int (*init)(int);', 'int (*run)(int);'];
    open('common/lib/lib.h', null, state.pad.header).add('#ifndef LIB_H', '#define LIB_H', ...LIBS.map(name => `int ${name}(int x, int y);`),
      ...['Common_Idle', ...FUNCTIONS, ...modules.flatMap(module => [`${module}_f0`, `${module}_f1`])].map(name => `int ${name}(int x);`),
      `typedef struct { ${(state.runFirst ? members.reverse() : members).join(' ')} } VehOps;`, 'typedef int (*VehFn)(int);',
      'extern const VehOps g_VehOps;', 'extern const VehFn g_VehTable[2];', 'extern const VehFn g_CommonSlots[2];', 'extern int (*g_Hook)(int);', 'extern int g_VehMode;', 'extern int g_AppMode;', '#endif');
    // 条件和包装都取决于排在后面的车型头文件；VEH_LIMITER 是可以被车型顶替的缺省值。
    open('common/app/select.h', null, state.pad.header).add('#ifndef SELECT_H', '#define SELECT_H', '#include "veh_cfg.h"', `#define COMMON_FEATURE ${state.feature}`,
      `#define DO_LOOKUP(x) ${state.wrapper}(x)`, '#define VEH_STEP_OF(x) VEH_STEP((x), 2)', `#define COMMON_CALL(x) ${state.call}((x), COMMON_SLOT)`,
      '#define VEH_CAT2(a, b) a##b', '#define VEH_CAT(a, b) VEH_CAT2(a, b)',
      '#ifndef VEH_LIMITER', `#define VEH_LIMITER(x) ${state.limiter}((x), 9)`, '#endif',
      `#if VEH_ID == ${state.selectId}`, '#define SELECTED_STEP Lib_Mul', '#else', '#define SELECTED_STEP Lib_Rate', '#endif',
      `enum { COMMON_SLOT = ${state.slot} };`, 'enum { MACRO_SLOT = VEH_SLOT, OTHER_SLOT = 1 - VEH_ENUM_SLOT };', '#endif');
    open('common/app/slots.c').add('#include "select.h"', 'const VehFn g_CommonSlots[2] = { [VEH_ENUM_SLOT] = Veh_Main, [OTHER_SLOT] = Common_Idle };');
    const table = open('common/app/table.c');
    table.add('#include "lib.h"', 'int (*g_Hook)(int);', `const VehFn g_CommonTable[2] = { ${state.table.join(', ')} };`,
      ...(state.ownAppMode ? [] : ['int g_AppMode = 0;']));

    for (const name of vehicles) {
      const v = of(name), paths = pathsOf(name);
      open(paths.inc, name, v.pad.header).add('#ifndef VEH_CFG_H', '#define VEH_CFG_H', '#include "lib.h"', `#define VEH_ID ${v.id}`, `#define VEH_GEARS ((int)${v.gears}U)`,
        `#define VEH_LOOKUP(x) ${v.lookup}((x), VEH_GEARS)`, `#define VEH_STEP ${v.step}`, `#define VEH_OP ${v.op.slice(4)}`, `#define VEH_SLOT ${v.slot}`,
        ...(v.fast ? ['#define VEH_FAST'] : []), ...(v.limiter ? [`#define VEH_LIMITER(x) ${v.limiter}((x), 8)`] : []), ...(v.extra ? [`#define VEH_EXTRA(x) ${v.extra}((x), 7)`] : []),
        `enum { VEH_ENUM_SLOT = ${v.enumSlot} };`, '#endif');
      const mine = [...v.functions.keys()];
      for (const [module, list] of Object.entries(SHARED)) {
        const file = open(srcOf(name, module), name, v.pad.source);
        file.add(...(v.direct ? ['#include "veh_cfg.h"'] : []), '#include "select.h"', 'static int s_state;');
        if (module === 'ctrl') file.add(`int g_VehMode = ${v.id};`);
        else if (state.ownAppMode) file.add(`int g_AppMode = ${v.id};`);
        file.define('local_step', null, { isStatic: true });
        if (module === 'ctrl') file.define('Veh_Only');
        for (const fn of list) if (v.functions.has(fn)) file.define(fn, from => { for (const item of v.functions.get(fn)) statement(file, from, item, mine); });
        if (module === 'ctrl') {
          file.add('', 'const VehOps g_VehOps = { Veh_Main, Veh_Mode };', 'const VehFn g_VehTable[2] = { Veh_Mode, Veh_Only };');
          file.define('Veh_Install', () => { file.add(`    g_Hook = ${v.hook};`); }, { params: 'void' });
        }
      }
    }
    for (const [module, bodies] of state.modules) {
      const file = open(`common/app/${module}.c`, null, state.pad.source);
      file.add('#include "select.h"', 'extern const VehFn g_CommonTable[2];');
      bodies.forEach((body, i) => file.define(`${module}_f${i}`, from => { for (const item of body) statement(file, from, item); }));
    }
    open(STUB_FILE).add(...STUBS.map(name => `int ${name}(int x) { return 0; }`));

    const lives = (vehicle, name) => vehicle === null || vehicle === name;
    return {
      files: new Map([...files].map(([rel, lines]) => [rel, lines.join('\n') + '\n'])), vehicles,
      auxiliary: rel => rel.startsWith('test/'),
      /** 单独构建一个车型时的全部调用："调用者->被调者:行号"。strict 策略不展开运行时赋值的函数指针。 */
      truth(name, { strict = false } = {}) {
        const symbols = new Map(), product = new Set();
        for (const [id, def] of definitions) if (!def.isStatic) {
          product.add(def.name);
          if (!lives(def.vehicle, name)) continue;
          if (symbols.has(def.name)) throw new Error(`生成器给出了重复定义：${def.name}`);
          symbols.set(def.name, id);
        }
        // 全工程没有一份产品实现时，解析器照旧指向仅有的那个测试桩。
        for (const stub of STUBS) if (!product.has(stub)) symbols.set(stub, `${STUB_FILE}::${stub}`);
        const edges = new Set();
        for (const { from, vehicle, line, targets, at, assigned } of calls) if (lives(vehicle, name) && !(strict && assigned)) for (const callee of targets(name)) {
          const local = `${at(name)}::${callee}`, target = definitions.has(local) ? local : symbols.get(callee);
          if (target) edges.add(`${from}->${target}:${line}`);
        }
        return edges;
      },
      /** 两个全局变量在这次构建里各定义在哪、由哪些函数写。 */
      globals: name => [['g_VehMode', srcOf(name)], ['g_AppMode', state.ownAppMode ? srcOf(name, 'cal') : 'common/app/table.c']].map(([variable, file]) =>
        ({ variable, file, writers: new Set(accesses.filter(access => access.variable === variable && lives(access.vehicle, name)).map(({ from }) => from)) })),
      /** 这次构建里展开 VEH_LOOKUP 的位置，以及定义它的头文件。 */
      lookups: name => new Set(lookups.map(i => calls[i]).filter(({ vehicle }) => lives(vehicle, name)).map(({ from, line }) => `${from}:${line}`)),
      headerFile: name => pathsOf(name).inc,
    };
  }
  return { random: r, edits, build, layout };
}
