import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, dataflowOf, findPaths, rebuildIndex, search, stats, subgraph } from '../src/core/index.js';
import { callNumbers, callSequence } from '../src/core/call-sequence.js';
import { taskPeriods, withTaskPeriods } from '../src/core/task-periods.js';
import { traceToTasks } from '../src/core/task-trace.js';
import { dataflowFor, listGlobals, sharedVariables } from '../src/core/dataflow.js';
import { pairDataflow } from '../src/core/pair-dataflow.js';
import { compareProjects } from '../src/core/compare.js';
import { buildFlowchart } from '../src/core/flowchart.js';
import { detectVariants, distinguish, outlineSource, projectModel, variantIndex } from '../src/core/variants.js';
import { LAYOUTS, modularProject, random, variantProject, writeProject } from './fixtures/variant-project.js';

const detect = files => detectVariants([...files.keys()].map(rel => ({ rel, isHeader: rel.endsWith('.h') })), ({ rel }) => outlineSource(files.get(rel)));
const callsOf = model => new Set(model.edges.filter(e => e.kind !== 'var' && !e.to.startsWith('ext::')).map(e => `${e.from}->${e.to}:${e.line}`));
/** 生成器里的车型名对应到识别出的维度取值。 */
function select(model, world) {
  const active = {};
  for (const wanted of [world.vehicle, world.board].filter(Boolean)) {
    const dimension = model.variants.dimensions.find(d => d.values.some(v => v.toLowerCase().split('_').includes(wanted.toLowerCase())));
    assert.ok(dimension, `识别出 ${wanted}`);
    active[dimension.id] = dimension.values.find(v => v.toLowerCase().split('_').includes(wanted.toLowerCase()));
  }
  return variantIndex(model.variants).select(active);
}
const describe = (label, actual, expected) => {
  const extra = [...actual].filter(e => !expected.has(e)), lost = [...expected].filter(e => !actual.has(e));
  return extra.length || lost.length ? `${label}\n多出：${extra.slice(0, 5).join('\n      ')}\n缺少：${lost.slice(0, 5).join('\n      ')}` : '';
};

test('随机多车型工程：每个车型看到的调用与单独构建该车型时逐条一致', async (t) => {
  let checked = 0;
  for (let seed = 1; seed <= Number(process.env.SEEDS || 60); seed++) {
    const layout = LAYOUTS[seed % LAYOUTS.length], vehicles = 2 + seed % 7, boards = seed % 4 === 0 ? 2 + seed % 3 : 0;
    const project = variantProject({ seed, layout, vehicles, boards });
    const model = await buildIndex(writeProject(project.files, t));
    const label = `seed=${seed} layout=${layout} vehicles=${vehicles} boards=${boards}`;
    assert.equal(model.variants?.dimensions.length, boards ? 2 : 1, label);
    const union = new Set();
    for (const world of project.worlds) {
      const expected = project.truth(world), projected = projectModel(model, select(model, world), rebuildIndex);
      const actual = new Set([...callsOf(projected)].filter(e => !project.auxiliary(e)));
      assert.equal(describe(`${label} world=${world.label}`, actual, expected), '');
      for (const edge of expected) union.add(edge);
      checked += expected.size;
    }
    const all = new Set([...callsOf(model)].filter(e => !project.auxiliary(e)));
    assert.equal(describe(`${label} 全部车型`, all, union), '');
  }
  assert.ok(checked > 5000, `检查了 ${checked} 条调用`);
});

const project = (entries) => new Map(Object.entries(entries));
const values = variants => variants?.dimensions.map(d => d.values) ?? null;

test('模块目录同名文件、测试桩、主机仿真和独立小程序不算变体', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const files = modularProject(seed);
    assert.equal(detect(files), null, `seed=${seed}: ${[...files.keys()].join(' ')}`);
  }
});

test('识别结果与文件顺序无关', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const { files } = variantProject({ seed, layout: LAYOUTS[seed % LAYOUTS.length], vehicles: 4, boards: seed % 2 ? 2 : 0 });
    const rnd = random(seed), expected = detect(files);
    for (let i = 0; i < 3; i++) assert.deepEqual(detect(new Map(rnd.shuffle([...files]))), expected);
  }
});

test('同一车型出现在各模块下属于一个维度，目录名可带共同前后缀', () => {
  const variants = detect(project({
    'shift/z144/map.c': 'int Shift_Map(void) { return 1; }', 'shift/z155/map.c': 'int Shift_Map(void) { return 2; }',
    'clutch/cal_z144/fill.c': 'int Fill(void) { return 1; }', 'clutch/cal_z155/fill.c': 'int Fill(void) { return 2; }',
    // 只有一个车型才有的目录靠名字归入同一取值。
    'torque/z155/extra.c': 'int Torque_Extra(void) { return 0; }', 'torque/drv_z144/own.c': 'int Drv_Own(void) { return 0; }', 'app/main.c': 'int main(void) { return 0; }',
  }));
  assert.deepEqual(values(variants), [['z144', 'z155']]);
  const space = variantIndex(variants);
  assert.equal(space.tag('clutch/cal_z144/fill.c'), 'z144');
  assert.equal(space.tag('torque/z155/extra.c'), 'z155');
  assert.equal(space.tag('torque/drv_z144/own.c'), 'z144');
  assert.equal(space.tag('app/main.c'), '');
  assert.equal(space.mask('shift/z144/map.c') & space.mask('clutch/cal_z155/fill.c'), 0n);
});

test('车型套硬件：两个维度各自独立，组合标签可还原', () => {
  const files = {};
  for (const v of ['a1', 'b2']) for (const hw of ['ecu', 'proto']) files[`product/${v}/${hw}/drv.c`] = `int Drv_Read(void) { return ${v.length}; }`;
  const variants = detect(project(files)), space = variantIndex(variants);
  assert.deepEqual(values(variants).sort(), [['a1', 'b2'], ['ecu', 'proto']]);
  const tag = space.tag('product/a1/proto/drv.c');
  assert.deepEqual(tag.split('/').sort(), ['a1', 'proto']);
  assert.equal(space.maskOf([tag]), space.mask('product/a1/proto/drv.c'));
  const product = variants.dimensions.find(d => d.values.includes('a1'));
  assert.deepEqual(space.keys(space.select({ [product.id]: 'a1' })), ['a1']);
  assert.deepEqual(space.keys(space.all), []);
});

test('车型旁的公共目录是缺省实现，不是又一个车型', async (t) => {
  const dir = writeProject(project({
    'vehicle/common/cal.c': 'int Cal(void) { return 0; }\nint Shared(void) { return 0; }',
    'vehicle/Z144/cal.c': 'int Cal(void) { return 1; }\nint Own(void) { return Cal(); }', 'vehicle/Z155/cal.c': 'int Cal(void) { return 2; }\nint Own(void) { return Cal(); }',
    'vehicle/A88T/ctrl.c': 'int Ctrl(void) { return Cal(); }', 'vehicle/Z144/ctrl.c': 'int Ctrl(void) { return Cal() + Shared(); }',
    'app/main.c': 'int main(void) { return Cal(); }',
  }), t);
  const model = await buildIndex(dir);
  assert.deepEqual(values(model.variants), [['A88T', 'Z144', 'Z155']]);
  const targets = from => model.edges.filter(e => e.from === from).map(e => [e.to, ...e.variants || []]);
  assert.deepEqual(targets('vehicle/A88T/ctrl.c::Ctrl'), [['vehicle/common/cal.c::Cal']]);
  assert.deepEqual(targets('vehicle/Z144/ctrl.c::Ctrl'), [['vehicle/Z144/cal.c::Cal'], ['vehicle/common/cal.c::Shared']]);
  assert.deepEqual(targets('app/main.c::main'), [['vehicle/common/cal.c::Cal', 'A88T', '其余车型'], ['vehicle/Z144/cal.c::Cal', 'Z144'], ['vehicle/Z155/cal.c::Cal', 'Z155']]);
});

test('车型套硬件时，各层调用者只展开自己没有确定的那个维度', async (t) => {
  const files = { 'app/main.c': 'int main(void) { return Drv_Read() + Ctrl(); }' };
  for (const v of ['a1', 'b2']) {
    files[`product/${v}/ctrl.c`] = 'int Ctrl(void) { return Drv_Read(); }';
    for (const hw of ['ecu', 'proto']) files[`product/${v}/${hw}/drv.c`] = 'int Drv_Read(void) { return Drv_Raw(); }\nint Drv_Raw(void) { return 0; }';
  }
  const model = await buildIndex(writeProject(project(files), t));
  const targets = from => model.edges.filter(e => e.from === from && !e.absent).map(e => [e.to.split('::')[0], ...e.variants || []]).sort();
  assert.deepEqual(targets('product/a1/ctrl.c::Ctrl'), [['product/a1/ecu/drv.c', 'a1/ecu'], ['product/a1/proto/drv.c', 'a1/proto']]);
  assert.deepEqual(targets('product/b2/ecu/drv.c::Drv_Read'), [['product/b2/ecu/drv.c']]);
  assert.equal(targets('app/main.c::main').length, 4 + 2);
  // 车型选定、硬件不是这两种时没有定义，如实注明。
  assert.deepEqual(model.edges.filter(e => e.from === 'product/a1/ctrl.c::Ctrl' && e.absent).map(e => [e.to, e.variants]), [['ext::Drv_Read', ['a1/其余车型:variant']]]);
  assert.deepEqual(targets('app/main.c::main').filter(([file]) => file.endsWith('ctrl.c')), [['product/a1/ctrl.c', 'a1'], ['product/b2/ctrl.c', 'b2']]);
  // 只选车型时硬件仍保留两种，两个都选才唯一。
  const space = model._index.variants, count = active => subgraph(model, 'app/main.c::main', { down: 1, worlds: space.select(active) }).nodes.filter(n => n.name === 'Drv_Read').length;
  const [product, board] = ['a1', 'ecu'].map(value => model.variants.dimensions.find(d => d.values.includes(value)).id);
  assert.deepEqual([count({}), count({ [product]: 'a1' }), count({ [product]: 'a1', [board]: 'ecu' })], [4, 2, 1]);
});

test('车型头文件里的枚举下标、内联函数和写入分派表都按本车型求值', async (t) => {
  const files = {
    'inc/ops.h': 'typedef void (*Fn)(void);\ntypedef struct { Fn run; } Ops;\nextern Ops g_ops;\nextern const Fn g_table[2];',
    'app/run.c': '#include "ops.h"\n#include "veh.h"\nOps g_ops;\nvoid Run(void) { g_ops.run(); Veh_Inline(); g_table[VEH_SLOT](); }',
  };
  for (const [v, slot] of [['Z144', 0], ['Z155', 1]]) {
    files[`vehicle/${v}/inc/veh.h`] = `#ifndef VEH_H\n#define VEH_H\nenum { VEH_SLOT = ${slot} };\nstatic inline void Veh_Inline(void) { Step_${slot ? 'B' : 'A'}(); }\n#endif`;
    files[`vehicle/${v}/ctrl.c`] = '#include "ops.h"\n#include "veh.h"\nvoid Step_A(void) {}\nvoid Step_B(void) {}\nvoid Handler(void) {}\nconst Fn g_table[2] = { Step_A, Step_B };\nvoid Install(void) { g_ops.run = Handler; }\nvoid Local(void) { g_table[VEH_SLOT](); Veh_Inline(); }';
  }
  const model = await buildIndex(writeProject(project(files), t));
  const targets = (from, kind) => model.edges.filter(e => e.from === from && e.kind === kind && !e.absent).map(e => [e.to, ...e.variants || []]).sort();
  assert.deepEqual(targets('vehicle/Z144/ctrl.c::Local', 'fnptr'), [['vehicle/Z144/ctrl.c::Step_A']]);
  assert.deepEqual(targets('vehicle/Z155/ctrl.c::Local', 'fnptr'), [['vehicle/Z155/ctrl.c::Step_B']]);
  assert.deepEqual(targets('vehicle/Z144/ctrl.c::Local', 'direct'), [['vehicle/Z144/inc/veh.h::Veh_Inline']]);
  assert.deepEqual(targets('vehicle/Z155/inc/veh.h::Veh_Inline', 'direct'), [['vehicle/Z155/ctrl.c::Step_B']]);
  assert.deepEqual(targets('app/run.c::Run', 'direct'), [['vehicle/Z144/inc/veh.h::Veh_Inline', 'Z144'], ['vehicle/Z155/inc/veh.h::Veh_Inline', 'Z155']]);
  const dispatched = targets('app/run.c::Run', 'fnptr');
  assert.deepEqual(dispatched.filter(([to]) => to.endsWith('Handler')), [['vehicle/Z144/ctrl.c::Handler', 'Z144'], ['vehicle/Z155/ctrl.c::Handler', 'Z155']]);
  // 公共代码里的下标因车型而异，每个车型各按自己的下标取自己的表。
  assert.deepEqual(dispatched.filter(([to]) => !to.endsWith('Handler')), [['vehicle/Z144/ctrl.c::Step_A', 'Z144'], ['vehicle/Z155/ctrl.c::Step_B', 'Z155']]);
});

test('因车型而异的枚举值经公共头文件传给车型和公共代码，由它们算出的枚举同样按车型求值', async (t) => {
  const files = {
    'common/ops.h': '#include "veh.h"\ntypedef void (*Fn)(void);\nenum { DERIVED = 1 - VEH_SLOT };\n#if VEH_ID == 1\nenum { BY_SWITCH = 1 };\n#else\nenum { BY_SWITCH = 0 };\n#endif\n',
    'common/run.c': `#include "ops.h"
void Off(void) {}
const Fn g_own[2] = { [VEH_SLOT] = Step_A, [DERIVED] = Off };
void Run(void)
{
    g_table[DERIVED]();
    g_table[BY_SWITCH]();
    g_own[0]();
}
`,
  };
  for (const [v, slot, id] of [['Z144', 0, 1], ['Z155', 1, 2], ['Z166', 1, 1]]) {
    files[`vehicle/${v}/veh.h`] = `#define VEH_ID ${id}\nenum { VEH_SLOT = ${slot} };\n`;
    files[`vehicle/${v}/ctrl.c`] = '#include "ops.h"\nvoid Step_A(void) {}\nvoid Step_B(void) {}\nconst Fn g_table[2] = { Step_A, Step_B };\nvoid Local(void) { g_table[VEH_SLOT](); }\n';
  }
  const model = await buildIndex(writeProject(project(files), t));
  const targets = (from, line) => model.edges.filter(e => e.from === from && e.kind === 'fnptr' && (!line || e.line === line))
    .map(e => `${e.to.split('/').at(-1).split('::')[1]} ${e.resolution} ${(e.variants || []).join('/')}`).sort();
  for (const [v, step] of [['Z144', 'Step_A'], ['Z155', 'Step_B'], ['Z166', 'Step_B']]) assert.deepEqual(targets(`vehicle/${v}/ctrl.c::Local`), [`${step} exact `], v);
  assert.deepEqual(targets('common/run.c::Run', 6), ['Step_A exact Z155', 'Step_A exact Z166', 'Step_B exact Z144']);
  assert.deepEqual(targets('common/run.c::Run', 7), ['Step_A exact Z155', 'Step_B exact Z144', 'Step_B exact Z166']);
  assert.deepEqual(targets('common/run.c::Run', 8), ['Off exact Z155/Z166', 'Off possible 其余车型', 'Step_A exact Z144', 'Step_A possible 其余车型'], '其余车型没有 VEH_SLOT，说不出是哪一项');
});

test('公共头文件里的包装宏列出各车型的目标，写法相同的宏在每个车型的头文件里都有使用者', async (t) => {
  const files = {
    'common/lib.c': 'int Lib_A(int x) { return x; }\nint Lib_B(int x) { return x; }\n',
    'common/sel.h': '#include "veh.h"\n#define DO_LOOKUP(x) VEH_LOOKUP(x)\n#define UNUSED_WRAPPER(x) VEH_LOOKUP(x)\n',
    'common/app.c': '#include "sel.h"\nint App(int x) { return DO_LOOKUP(x) + VEH_STEP(x) + Veh_Main(x); }\n',
  };
  for (const [v, lib] of [['Z144', 'Lib_A'], ['Z155', 'Lib_B'], ['Z166', 'Lib_B']]) {
    files[`vehicle/${v}/veh.h`] = `#define VEH_LOOKUP(x) ${lib}(x)\n#define VEH_STEP(x) Lib_A(x)\n`;
    files[`vehicle/${v}/ctrl.c`] = '#include "veh.h"\nint Veh_Main(int x) { return x; }\n';
  }
  const model = await buildIndex(writeProject(project(files), t));
  const symbol = id => model.headerSymbols.find(s => s.id === id);
  for (const name of ['DO_LOOKUP', 'UNUSED_WRAPPER']) assert.deepEqual(symbol(`header::common/sel.h::${name}`).targetIds.toSorted(), ['common/lib.c::Lib_A', 'common/lib.c::Lib_B'], name);
  for (const v of ['Z144', 'Z155', 'Z166']) for (const name of ['VEH_LOOKUP', 'VEH_STEP']) {
    const uses = model.headerEdges.filter(e => e.to === `header::vehicle/${v}/veh.h::${name}`);
    assert.deepEqual(uses.map(e => e.from), ['common/app.c::App'], `${v} ${name}`);
    assert.ok(!uses[0].variants || uses[0].variants.includes(v), `${v} ${name} ${uses[0].variants}`);
  }
});

test('各车型只有一份头文件、里面只有一个宏时，目录名是代号就按车型取值，不悄悄取最后一份', async (t) => {
  const files = (a, b) => project({ [`${a}/veh.h`]: '#define SHIFT_MAIN Shift_A\n', [`${b}/veh.h`]: '#define SHIFT_MAIN Shift_B\n', 'common/run.c': '#include "veh.h"\nvoid Run(void) { SHIFT_MAIN(2); }\n',
    'a/a.c': 'int Shift_A(int x) { return x; }\n', 'b/b.c': 'int Shift_B(int x) { return x; }\n' });
  for (const [a, b] of [['inc_363', 'inc_281'], ['cfg/X3-6', 'cfg/X2-8-1']]) {
    const model = await buildIndex(writeProject(files(a, b), t)), name = dir => dir.replace('cfg/', '');
    assert.deepEqual(model.edges.filter(e => e.from === 'common/run.c::Run' && e.kind === 'macro').map(e => [e.callee, e.variants]).sort(), [['Shift_A', [name(a)]], ['Shift_B', [name(b)]]], a);
  }
  assert.equal(detect(files('modules/adc', 'modules/pwm')), null, '普通单词只凭一个宏不算');
});

test('静态库里个别重名函数、彼此直接调用的目录仍是普通模块', () => {
  const shift = Array.from({ length: 30 }, (_, i) => `int Shift_${i}(void) { return Clutch_${i}(); }`).join('\n');
  const clutch = Array.from({ length: 30 }, (_, i) => `int Clutch_${i}(void) { return 0; }`).join('\n');
  const util = 'int Util_Clamp(int v) { return v; }';
  assert.equal(detect(project({ 'shift/a.c': shift, 'clutch/b.c': clutch, 'shift/util.c': util, 'clutch/util.c': util })), null);
});

test('调用本文件的静态函数或宏不算调用别的车型的同名函数', () => {
  const files = own => project({ 'v/Z144/cal.c': `${own}int Cal_Get(int x) { return Cal_Near(x); }`, 'v/Z155/cal.c': 'int Cal_Near(int x) { return x; }\nint Cal_Get(int x) { return x; }' });
  assert.equal(detect(files('int Cal_Near(int x);\n')), null, '真的调用对方，会一起链接');
  for (const own of ['static int Cal_Near(int x) { return x + 1; }\n', '#define Cal_Near(x) ((x) + 1)\n']) assert.deepEqual(detect(files(own))?.dimensions.map(d => d.values), [['Z144', 'Z155']], own);
});

test('只放头文件的车型目录靠同名宏的不同取值识别，各模块自己的配置头不算', () => {
  const header = (id, fn) => `#ifndef VEH_CFG_H\n#define VEH_CFG_H\n#define VEH_ID ${id}\n#define VEH_GEARS ${id + 5}\n#define SHIFT_FN ${fn}\n#endif`;
  const app = '#include "veh_cfg.h"\nvoid Run(void) { SHIFT_FN(); }';
  assert.deepEqual(values(detect(project({ 'cfg/z144/veh_cfg.h': header(1, 'A'), 'cfg/z155/veh_cfg.h': header(2, 'B'), 'app/run.c': app }))), [['z144', 'z155']]);
  const module = id => `#define QUEUE ${id}\n#define STACK ${id * 2}`;
  assert.equal(detect(project({ 'cfg/uart/cfg.h': module(1), 'cfg/can/cfg.h': module(2),
    'src/uart.c': '#include "uart/cfg.h"\nvoid Uart(void) {}', 'src/can.c': '#include "can/cfg.h"\nvoid Can(void) {}' })), null);
});

test('源码轮廓的外部函数清单与完整解析一致', async () => {
  const { findFunctions } = await import('../src/core/extract.js');
  const { lex } = await import('../src/core/lexer.js');
  const { decodeSource, listSourceFiles } = await import('../src/core/source-files.js');
  const fs = await import('node:fs');
  let checked = 0;
  for (const file of listSourceFiles(new URL('../samples', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
    if (!/\.c$/.test(file)) continue;
    const text = decodeSource(fs.readFileSync(file));
    const expected = findFunctions(lex(text, file).filter(t => t.t !== 'preproc'), file).filter(fn => !fn.isStatic).map(fn => fn.name);
    assert.deepEqual([...outlineSource(text).defined].sort(), [...new Set(expected)].sort(), file);
    checked += expected.length;
  }
  assert.ok(checked > 50);
  const tricky = outlineSource('extern "C" {\nFUNC(void, CODE) Can_Init(void) { Can_Reset(); }\n}\n__attribute__((used)) int A(void) { return 0; }\nint B(void) __attribute__((noinline));\nint (*tbl[2])(void) = { A, B };\nstatic int C(void) { return 0; }\n#if X\nint D(int a) {\n#else\nint D(long a) {\n#endif\n  if (a) { }\n}\nint E(void) { return "}{"[0]; }');
  assert.deepEqual([...tricky.defined], ['Can_Init', 'A', 'D', 'E']);
  assert.ok(tricky.called.has('Can_Reset'));
});

// 公共调度 → 车型实现 → 公共库 → 车型实现，专门引诱遍历从一个车型串到另一个车型。
const zigzag = {
  'os/task.c': 'void Veh_Main(void);\nvoid Idle(void);\nvoid Task_10ms(void) { Idle(); Veh_Main(); Idle2(); }\nvoid Task_5ms(void) { Z155_Fast(); }\nvoid Idle(void) {}\nvoid Idle2(void) {}',
  'lib/lib.c': 'int g_shared = 0;\nvoid Lib_Step(void) { Cal_Fill(); }\nvoid Lib_Leaf(void) { g_shared = 1; }',
  'vehicle/Z144/ctrl.c': 'int g_mode = 1;\nvoid Veh_Main(void) { Lib_Step(); g_mode = 2; }\nvoid Only_Z144(void) { Lib_Leaf(); g_shared = 2; }',
  'vehicle/Z155/ctrl.c': 'int g_mode = 1;\nvoid Veh_Main(void) { g_mode = 2; }\nvoid Z155_Fast(void) { Lib_Step(); }\nvoid Read_Z155(void) { int x = g_shared; }',
  'vehicle/Z144/cal.c': 'void Cal_Fill(void) { Lib_Leaf(); }', 'vehicle/Z155/cal.c': 'void Cal_Fill(void) { Veh_Main(); }',
};
const functionsOf = view => view.nodes.map(n => n.id).filter(id => !id.startsWith('var::')).sort();

test('展开、路径和任务追踪不会从一个车型串到另一个车型', async (t) => {
  const model = await buildIndex(writeProject(project(zigzag), t)), space = model._index.variants;
  const only = value => space.select({ vehicle: value });
  const down = (root, worlds) => functionsOf(subgraph(model, root, { down: 6, worlds, includeVariables: false }));
  // 未选车型时公共函数列出两个车型的实现，但从 Z144 出发经公共库只会回到 Z144。
  assert.deepEqual(down('lib/lib.c::Lib_Step'), ['lib/lib.c::Lib_Leaf', 'lib/lib.c::Lib_Step', 'vehicle/Z144/cal.c::Cal_Fill', 'vehicle/Z155/cal.c::Cal_Fill', 'vehicle/Z155/ctrl.c::Veh_Main']);
  assert.deepEqual(down('vehicle/Z144/ctrl.c::Veh_Main'), ['lib/lib.c::Lib_Leaf', 'lib/lib.c::Lib_Step', 'vehicle/Z144/cal.c::Cal_Fill', 'vehicle/Z144/ctrl.c::Veh_Main']);
  assert.deepEqual(down('lib/lib.c::Lib_Step', only('Z155')), ['lib/lib.c::Lib_Step', 'vehicle/Z155/cal.c::Cal_Fill', 'vehicle/Z155/ctrl.c::Veh_Main']);
  // 明确打开的函数不受所选车型限制。
  assert.deepEqual(down('vehicle/Z144/ctrl.c::Veh_Main', only('Z155')), down('vehicle/Z144/ctrl.c::Veh_Main'));

  assert.deepEqual(findPaths(model, 'os/task.c::Task_10ms', 'vehicle/Z155/cal.c::Cal_Fill'), []);
  assert.equal(findPaths(model, 'os/task.c::Task_5ms', 'vehicle/Z155/cal.c::Cal_Fill').length, 1);
  // Z155 的 Cal_Fill 只能由 5ms 任务到达；10ms 任务要经过 Z144 的 Veh_Main 才能到 Lib_Step。
  assert.deepEqual(traceToTasks(model, 'vehicle/Z155/cal.c::Cal_Fill').upstreamChains.map(c => c.path),
    [['os/task.c::Task_5ms', 'vehicle/Z155/ctrl.c::Z155_Fast', 'lib/lib.c::Lib_Step', 'vehicle/Z155/cal.c::Cal_Fill']]);
  const chains = traceToTasks(model, 'lib/lib.c::Lib_Step').upstreamChains;
  assert.deepEqual(chains.map(c => [c.taskId, c.variants]), [['os/task.c::Task_5ms', ['Z155']], ['os/task.c::Task_10ms', ['Z144']]]);
  assert.deepEqual(traceToTasks(model, 'lib/lib.c::Lib_Step', { worlds: only('Z144') }).upstreamTasks.map(task => task.name), ['Task_10ms']);

  const periods = taskPeriods(model), rates = id => (periods.get(id) || []).map(p => p.us / 1000);
  assert.deepEqual(rates('vehicle/Z155/cal.c::Cal_Fill'), [5]);
  assert.deepEqual(rates('vehicle/Z144/cal.c::Cal_Fill'), [10]);
  const [step] = withTaskPeriods([{ id: 'lib/lib.c::Lib_Step', name: 'Lib_Step', file: 'lib/lib.c' }], model);
  assert.deepEqual(step.taskPeriods.map(p => [p.us / 1000, p.variants]), [[5, ['Z155']], [10, ['Z144']]]);
  assert.equal(step.multiRate, false, '两个周期分属两个车型，不是多周期函数');
  const [active] = withTaskPeriods([{ id: 'lib/lib.c::Lib_Step', name: 'Lib_Step', file: 'lib/lib.c' }], model, null, only('Z144'));
  assert.deepEqual(active.taskPeriods.map(p => p.us / 1000), [10], '选定车型后只剩它的周期');
});

test('同一处调用在各车型的候选共用序号，扇出、调用数和环按一次构建计', async (t) => {
  const model = await buildIndex(writeProject(project({ ...zigzag,
    // Z144：Loop_A → Lib_Loop；Z155：Loop_B → Loop_A。合起来看成环，单独哪个车型都不成环。
    'lib/loop.c': 'void Lib_Loop(void) { Loop_B(); }', 'vehicle/Z144/loop.c': 'void Loop_A(void) { Lib_Loop(); }\nvoid Loop_B(void) {}',
    'vehicle/Z155/loop.c': 'void Loop_A(void) {}\nvoid Loop_B(void) { Loop_A(); }',
  }), t));
  const numbers = callNumbers(callSequence(model, 'os/task.c::Task_10ms'));
  assert.deepEqual(Object.fromEntries(numbers), { 'os/task.c::Idle': ['1'], 'vehicle/Z144/ctrl.c::Veh_Main': ['2'], 'vehicle/Z155/ctrl.c::Veh_Main': ['2'], 'ext::Veh_Main': ['2'], 'os/task.c::Idle2': ['3'] });
  assert.deepEqual([...callNumbers(callSequence(model, 'os/task.c::Task_10ms'), new Set(['vehicle/Z155/ctrl.c::Veh_Main', 'os/task.c::Idle2'])).values()], [['1'], ['2']]);
  const s = stats(model);
  assert.equal(s.maxFanOut, 3);
  assert.equal(s.maxFanOutFn, 'os/task.c::Task_10ms');
  const calls = model.edges.filter(e => e.kind !== 'var' && !e.absent);
  assert.equal(calls.length - (s.calls - model.edges.filter(e => e.kind === 'var').length), 3, 'Veh_Main、Cal_Fill、Loop_B 三处调用各有两个实现');
  assert.deepEqual(s.cycleGroups, []);
  for (const e of calls.filter(e => e.variants)) assert.match(e.siteId, /^.+::\w+@\d+:\d+$/);
});

test('标签只在同名时出现；同一车型内还重名才补路径，宏节点同样标出车型', async (t) => {
  const model = await buildIndex(writeProject(project({
    'vehicle/Z144/a/x/m.c': 'static void step(void) {}\nint Only(void) { step(); return 0; }\nint Same(void) { return 1; }', 'vehicle/Z155/a/x/m.c': 'static void step(void) {}\nint Same(void) { return 2; }',
    'vehicle/Z144/b/x/m.c': 'static void step(void) {}\nint Other(void) { step(); return 0; }', 'app/x/m.c': 'static void step(void) {}\nint App(void) { step(); return CALL(); }',
    'app/y/x/m.c': 'static void helper(void) {}\nint Y(void) { helper(); return 0; }', 'lib/y/x/m.c': 'static void helper(void) {}\nint L(void) { helper(); return 0; }',
    'vehicle/Z144/cfg.h': '#define CALL() Only()', 'vehicle/Z155/cfg.h': '#define CALL() Same()',
  }), t));
  const label = id => distinguish(model, model._index.byId.get(id));
  assert.deepEqual(label('vehicle/Z144/a/x/m.c::Only'), {});
  assert.deepEqual(label('vehicle/Z155/a/x/m.c::Same'), { variant: 'Z155' });
  assert.deepEqual(label('vehicle/Z144/a/x/m.c::step'), { variant: 'Z144', place: 'a/x/m.c' });
  assert.deepEqual(label('vehicle/Z155/a/x/m.c::step'), { variant: 'Z155' });
  assert.deepEqual(label('app/x/m.c::step'), { variant: '' }, '公共代码里的那一份');
  assert.deepEqual(label('app/y/x/m.c::helper'), { place: 'app/y/x/m.c' }, '没有车型的重名靠路径区分');
  assert.deepEqual(label('header::vehicle/Z144/cfg.h::CALL'), { variant: 'Z144' });
  assert.deepEqual(model.edges.filter(e => e.from === 'app/x/m.c::App' && e.via === 'CALL').map(e => [e.to, e.variants, e.macroDefinitions]),
    [['vehicle/Z144/a/x/m.c::Only', ['Z144'], ['header::vehicle/Z144/cfg.h::CALL']], ['vehicle/Z155/a/x/m.c::Same', ['Z155'], ['header::vehicle/Z155/cfg.h::CALL']]]);
});

test('路径写成省略形式时，唯一有差别的那一段不能被略去', async (t) => {
  const files = Object.fromEntries(['363/p', '363/q', '281/p', '281/q'].map((dir, i) => [`${dir}/m/app/s/shift.c`, `static void Shift_Main(void) {}\nvoid Own_${i}(void) { Shift_Main(); }`]));
  const model = await buildIndex(writeProject(project({ ...files, 'z/a/b/c/d/x.c': 'static void Far(void) {}\nvoid F1(void) { Far(); }', 'y/a/b/c/d/x.c': 'static void Far(void) {}\nvoid F2(void) { Far(); }' }), t));
  const places = name => model.functions.filter(fn => fn.name === name).map(fn => distinguish(model, fn).place).sort();
  assert.deepEqual(places('Shift_Main'), ['281/p/…/s/shift.c', '281/q/…/s/shift.c', '363/p/…/s/shift.c', '363/q/…/s/shift.c']);
  assert.deepEqual(places('Far'), ['y/…/d/x.c', 'z/…/d/x.c'], '两头已经分得开的照旧');
});

test('搜索把同名实现排在一起，车型再多也不挤掉别的名字', async (t) => {
  const files = { 'common/cal.c': 'int Cal_Zero(void) { return 0; }\nint Cal_Last(void) { return 0; }', 'aaa/test/cal_stub.c': 'int Cal_Aaa(void) { return 0; }' };
  const vehicles = Array.from({ length: 12 }, (_, i) => `V${i + 10}`);
  for (const v of vehicles) files[`car/${v}/cal/a.c`] = 'int Cal_Aaa(void) { return 1; }\nint Cal_Bbb(void) { return 2; }\nint Cal_Ccc(void) { return 3; }';
  const model = await buildIndex(writeProject(project(files), t)), space = model._index.variants;
  const names = list => [...new Set(list.map(fn => fn.name))];
  const found = search(model, 'Cal_', 5);
  assert.equal(names(found).length, 4, '桩另占一个名额');
  assert.equal(names(search(model, 'Cal_', 6)).length, 5);
  assert.equal(found[12].file, 'aaa/test/cal_stub.c', '测试桩排在各车型之后');
  assert.deepEqual([distinguish(model, found[12]), distinguish(model, found[0])], [{}, { variant: 'V10' }], '桩不标成公共代码');
  assert.equal(found.length, 3 * 12 + 2, '一份文件的各车型版本只占一个名额，组内全部列出');
  for (const name of ['Cal_Aaa', 'Cal_Bbb']) {
    const at = found.flatMap((fn, i) => (fn.name === name ? [i] : []));
    assert.equal(at.at(-1) - at[0] + 1, at.length, `${name} 连续排列`);
  }
  const active = search(model, 'Cal_Aaa', 5, { worlds: space.select({ car: 'V15' }) });
  assert.equal(active[0].file, 'car/V15/cal/a.c');
  assert.equal(active.length, 13);
  assert.deepEqual(search(model, 'v13 cal_b').map(fn => fn.id), ['car/V13/cal/a.c::Cal_Bbb']);
});

test('各车型的同名全局变量各是一个节点，读写不跨车型', async (t) => {
  const model = await buildIndex(writeProject(project({ ...zigzag,
    'inc/shared.h': 'extern int g_mode;\ntypedef struct { int a; } Cfg;\nextern Cfg g_cfg;',
    'lib/mode.c': '#include "shared.h"\nvoid Common_Set(void) { g_mode = 3; g_cfg.a = 1; }\nvoid Fill(int *p) { *p = 1; }\nint g_common;\nvoid Pass(void) { Store(&g_common); }',
    'vehicle/Z144/mode.c': '#include "shared.h"\nCfg g_cfg;\nint Z144_Read(void) { return g_mode + g_cfg.a; }\nvoid Store(int *p) { *p = 1; }\nvoid Chain_Write(void) { g_bus = g_mode; }',
    'vehicle/Z155/mode.c': '#include "shared.h"\nCfg g_cfg;\nint Z155_Read(void) { return g_mode + g_cfg.a; }\nint Store(int *p) { return *p; }\nvoid Chain_Read(void) { g_out = g_bus; }',
    'lib/bus.c': 'int g_bus;\nint g_out;\nint Bus_Out(void) { return g_out; }',
  }), t));
  const globals = await listGlobals(model);
  const modes = globals.filter(v => v.name === 'g_mode');
  assert.deepEqual(modes.map(v => [v.id, v.file]), [['var::@Z144::g_mode', 'vehicle/Z144/ctrl.c'], ['var::@Z155::g_mode', 'vehicle/Z155/ctrl.c']]);
  const names = list => list.map(peer => peer.id).sort();
  assert.deepEqual(names(modes[0].writers), ['lib/mode.c::Common_Set', 'vehicle/Z144/ctrl.c::Veh_Main']);
  assert.deepEqual(names(modes[0].readers), ['vehicle/Z144/mode.c::Chain_Write', 'vehicle/Z144/mode.c::Z144_Read']);
  assert.deepEqual(names(modes[1].readers), ['vehicle/Z155/mode.c::Z155_Read']);

  const peersOf = async (id, dir) => (await dataflowFor(model, id, dir)).vars.flatMap(v => v.peers.map(p => `${v.id} ${p.id}`)).sort();
  assert.deepEqual(await peersOf('vehicle/Z144/ctrl.c::Veh_Main', 'out'), ['var::@Z144::g_mode vehicle/Z144/mode.c::Chain_Write', 'var::@Z144::g_mode vehicle/Z144/mode.c::Z144_Read']);
  assert.deepEqual(await peersOf('lib/mode.c::Common_Set', 'out'), ['var::@Z144::g_cfg vehicle/Z144/mode.c::Z144_Read', 'var::@Z144::g_mode vehicle/Z144/mode.c::Chain_Write',
    'var::@Z144::g_mode vehicle/Z144/mode.c::Z144_Read', 'var::@Z155::g_cfg vehicle/Z155/mode.c::Z155_Read', 'var::@Z155::g_mode vehicle/Z155/mode.c::Z155_Read']);
  // g_shared 是公共变量，但写它的 Only_Z144 与读它的 Read_Z155 不会在同一次构建里。
  assert.deepEqual(await peersOf('vehicle/Z155/ctrl.c::Read_Z155', 'in'), ['var::g_shared lib/lib.c::Lib_Leaf']);
  assert.ok(!dataflowOf(model, 'vehicle/Z155/ctrl.c::Read_Z155').some(f => f.from.startsWith('vehicle/Z144/')));
  // 一次传址按各车型的实现分别判断：Z144 的 Store 写，Z155 的 Store 只读。
  const common = globals.find(v => v.id === 'var::g_common');
  assert.deepEqual(names(common.writers), ['vehicle/Z144/mode.c::Store']);
  assert.deepEqual(names(common.readers), ['vehicle/Z155/mode.c::Store']);
  // Z144 写 g_bus、Z155 读 g_bus 再写 g_out，拼不成一条链。
  assert.deepEqual((await pairDataflow(model, 'vehicle/Z144/mode.c::Chain_Write', 'lib/bus.c::Bus_Out')).paths, []);
  assert.equal((await pairDataflow(model, 'vehicle/Z155/mode.c::Chain_Read', 'lib/bus.c::Bus_Out')).paths.length, 1);
  assert.ok(!(await sharedVariables(model)).some(v => v.name === 'g_bus'));
});

test('随机多车型工程：变量读写只连到本车型的定义', async (t) => {
  for (let seed = 1; seed <= 12; seed++) {
    const project = variantProject({ seed, layout: LAYOUTS[seed % LAYOUTS.length], vehicles: 2 + seed % 5 });
    const model = await buildIndex(writeProject(project.files, t));
    await listGlobals(model);
    const vars = model.variables.filter(v => v.name === 'g_VehMode');
    assert.equal(vars.length, project.names.length, `seed=${seed}`);
    for (const world of project.worlds) {
      const own = vars.find(v => v.file === project.variableFile(world));
      const touching = new Set(model.edges.filter(e => e.kind === 'var' && e.to === own.id).map(e => e.from));
      assert.equal(describe(`seed=${seed} ${world.label}`, touching, project.readers(world)), '');
    }
  }
});

const cfg = (id, fn, gears = id + 5) => `#ifndef VEH_CFG_H\n#define VEH_CFG_H\n#define VEH_ID ${id}\n#define VEH_GEARS ${gears}\n#define VEH_STEP(x) ${fn}((x), VEH_GEARS)\n#endif`;
const vehicleFiles = (name, id, fn) => ({
  [`vehicle/${name}/inc/veh_cfg.h`]: cfg(id, fn),
  [`vehicle/${name}/ctrl.c`]: `#include "veh_cfg.h"\nint g_mode = ${id};\nint Veh_Main(int x) { g_mode = VEH_GEARS; return VEH_STEP(x); }`,
});
const comparable = {
  'lib/lib.c': 'int Lib_A(int x, int y) { return x; }\nint Lib_B(int x, int y) { return y; }', 'inc/shared.h': 'extern int g_mode;',
  'app/run.c': '#include "veh_cfg.h"\n#include "shared.h"\nint App_Run(int x) { return Veh_Main(x) + g_mode; }\nint App_Step(int x) { return VEH_STEP(x); }',
  ...vehicleFiles('Z144', 1, 'Lib_A'), ...vehicleFiles('Z155', 2, 'Lib_B'),
};

test('比较：只改一个车型的宏，只有这个车型和用到它的公共函数受影响', async (t) => {
  const after = { ...comparable, 'vehicle/Z144/inc/veh_cfg.h': cfg(1, 'Lib_A', 9) };
  const sides = [comparable, comparable, after].map(files => writeProject(project(files), t));
  const result = await compareProjects(...sides);
  assert.deepEqual(result.macroDetails.map(m => [m.id, m.variant, m.before, m.after]), [['macro::Z144::VEH_GEARS', 'Z144', '6', '9']]);
  const macro = result.model.functions.filter(fn => fn.macroImpact).map(fn => fn.id).sort();
  assert.deepEqual(macro, ['app/run.c::App_Step', 'vehicle/Z144/ctrl.c::Veh_Main']);
  assert.ok(result.model.functions.find(fn => fn.id === 'vehicle/Z155/ctrl.c::Veh_Main').change === 'existing');
});

test('比较：新增一个车型目录时，已有车型的变量和调用保持不变', async (t) => {
  const { 'vehicle/Z155/ctrl.c': ctrl, 'vehicle/Z155/inc/veh_cfg.h': header, ...before } = comparable;
  const sides = [comparable, before, comparable].map(files => writeProject(project(files), t));
  const result = await compareProjects(...sides);
  const by = change => [...result.model.functions, ...result.model.variables].filter(n => n.change === change).map(n => n.id).sort();
  assert.deepEqual(by('added'), ['var::@Z155::g_mode', 'vehicle/Z155/ctrl.c::Veh_Main']);
  assert.deepEqual(by('deleted'), []);
  const added = result.model.edges.filter(e => e.change === 'added' && e.kind !== 'var').map(e => `${e.from}->${e.to}`).sort();
  assert.deepEqual(added, ['app/run.c::App_Run->vehicle/Z155/ctrl.c::Veh_Main', 'app/run.c::App_Step->lib/lib.c::Lib_B', 'vehicle/Z155/ctrl.c::Veh_Main->lib/lib.c::Lib_B']);
});

test('比较：给车型新建自己的一份整文件，只有这个车型换了实现；删掉则退回公共文件', async (t) => {
  const main = 'int Main(int x) { return Ctrl(x); }', body = n => `int Ctrl(int x) { return x + ${n}; }`, own = 'FS/X3-6/ctrl.c::Ctrl', common = 'FS/ctrl.c::Ctrl';
  const before = { 'FS/main.c': main, 'FS/ctrl.c': body(1), 'GR/gear.c': 'int Gear(int x) { return x; }', 'GR/X3-6/gear.c': 'int Gear(int x) { return x * 2; }' }, after = { ...before, 'FS/X3-6/ctrl.c': body(2) };
  for (const [from, to, change] of [[before, after, 'added'], [after, before, 'deleted']]) {
    const { model } = await compareProjects(...[to, from, to].map(files => writeProject(project(files), t)));
    assert.deepEqual(model.functions.filter(fn => fn.change !== 'existing').map(fn => [fn.id, fn.change]), [[own, change]], change);
    const edges = model.edges.filter(e => e.from === 'FS/main.c::Main' && e.kind !== 'var').map(e => [e.to, e.change, e.variants]).sort();
    assert.deepEqual(edges.map(([id, state]) => [id, state]), [[own, change], [common, 'existing']], `${change}：${JSON.stringify(edges)}`);
    assert.deepEqual(edges[0][2], ['X3-6']);
  }
});

test('流程图按函数所在车型取宏，公共函数列出每个车型的被调函数', async (t) => {
  const model = await buildIndex(writeProject(project(comparable), t));
  const callees = async id => (await buildFlowchart(model, model._index.byId.get(id))).nodes.flatMap(n => n.callees.map(c => [c.id, c.variant]));
  assert.deepEqual(await callees('vehicle/Z144/ctrl.c::Veh_Main'), [['lib/lib.c::Lib_A', undefined]]);
  assert.deepEqual(await callees('vehicle/Z155/ctrl.c::Veh_Main'), [['lib/lib.c::Lib_B', undefined]]);
  assert.deepEqual(await callees('app/run.c::App_Run'), [['vehicle/Z144/ctrl.c::Veh_Main', 'Z144'], ['vehicle/Z155/ctrl.c::Veh_Main', 'Z155']]);
  assert.deepEqual((await callees('app/run.c::App_Step')).map(([id]) => id).sort(), ['lib/lib.c::Lib_A', 'lib/lib.c::Lib_B']);
});

test('流程图里各车型取值不同的头文件宏只写宏名，车型自己的函数用自己那份头文件', async (t) => {
  const limit = value => `#define LIMIT ${value}\n#define SHARED 7\n`;
  const model = await buildIndex(writeProject(project({
    'FS/cfg.h': limit(1), 'FS/X3-6/cfg.h': limit(2), 'FS/ctrl.c': '#include "cfg.h"\nint Ctrl(int x) { return x + LIMIT + SHARED; }\n', 'FS/X3-6/ctrl.c': '#include "cfg.h"\nint Ctrl(int x) { return x - LIMIT - SHARED; }\n',
    'FS/main.c': '#include "cfg.h"\nint Main(int x) { return Ctrl(x) * LIMIT * SHARED; }\n',
  }), t));
  assert.deepEqual(values(model.variants), [['X3-6']]);
  const text = async id => (await buildFlowchart(model, model._index.byId.get(id), { expandMacros: true })).nodes.map(n => n.text).find(line => line.startsWith('return'));
  assert.match(await text('FS/X3-6/ctrl.c::Ctrl'), /x - 2 - 7/);
  assert.match(await text('FS/ctrl.c::Ctrl'), /x \+ 1 \+ 7/, '这一份只有其余车型用');
  assert.match(await text('FS/main.c::Main'), /LIMIT \* 7/, '两边取值不同，不写进某一个车型的值');
});

test('Excel 导出注明被调方车型，没有车型的工程不多出这一列', async (t) => {
  const { exportXlsx } = await import('../src/core/export-xlsx.js');
  const { inflateRawSync } = await import('node:zlib');
  const fs = await import('node:fs'), path = await import('node:path');
  const textOf = async (files) => {
    const dir = writeProject(project(files), t), out = path.join(dir, 'out.xlsx');
    await exportXlsx(await buildIndex(dir), out);
    const bytes = fs.readFileSync(out);
    let text = '';
    for (let at = bytes.indexOf('PK\u0003\u0004'); at !== -1; at = bytes.indexOf('PK\u0003\u0004', at + 4)) {
      const start = at + 30 + bytes.readUInt16LE(at + 26) + bytes.readUInt16LE(at + 28), body = bytes.subarray(start, start + bytes.readUInt32LE(at + 18));
      text += bytes.readUInt16LE(at + 8) === 8 ? inflateRawSync(body).toString() : body.toString();
    }
    return text;
  };
  const vehicles = await textOf(comparable);
  assert.match(vehicles, /被调方车型/);
  assert.ok((vehicles.match(/>Z155</g) || []).length >= 2);
  assert.doesNotMatch(await textOf({ 'a.c': 'void A(void) { B(); }\nvoid B(void) {}' }), /车型|说明/);
  assert.match(await textOf({ 'run.c': 'void Run(void) { Extra(); }', 'FS/ctrl.c': 'void Ctrl(void) {}', 'FS/X3-6/ctrl.c': 'void Ctrl(void) {}', 'FS/X3-6/extra.c': 'void Extra(void) {}' }), /这些车型没有定义/);
  assert.match(await textOf({ 'run.c': 'void Run(void) { Same(); }', 'a/one.c': 'void Same(void) {}', 'b/two.c': 'void Same(void) {}' }), /不确定是哪一份/);
});

test('公共调度表和任务注册登记的函数，各车型的实现都是任务入口', async (t) => {
  const model = await buildIndex(writeProject(project({
    'os/table.c': 'typedef struct { void (*fn)(void); int period; } Row;\nconst Row scheduleTable[] = { { Veh_Slow, 100 }, { App_Fast, 5 } };\nvoid App_Fast(void) {}\nvoid Boot(void) { xTaskCreate(Veh_Bg, "bg", 128, 0, 1, 0); }',
    ...Object.fromEntries(['Z144', 'Z155'].map(v => [`vehicle/${v}/a.c`, 'void Veh_Slow(void) {}\nvoid Veh_Bg(void) {}'])),
  }), t));
  const periods = taskPeriods(model);
  for (const v of ['Z144', 'Z155']) {
    assert.deepEqual(periods.get(`vehicle/${v}/a.c::Veh_Slow`)?.map(p => p.us), [100000]);
    assert.ok(model._index.byId.get(`vehicle/${v}/a.c::Veh_Bg`).taskRegistration);
  }
});

const clang = (await import('../src/core/parsers/clang-parser.js')).detectClang();

test('Clang 引擎与内置引擎得到同样的车型划分、调用和变量读写', { skip: clang.ok ? false : clang.reason }, async (t) => {
  for (let seed = 1; seed <= Number(process.env.CLANG_SEEDS || 4); seed++) {
    const generated = variantProject({ seed, layout: LAYOUTS[seed % LAYOUTS.length], vehicles: 2 + seed % 3, boards: seed % 4 === 0 ? 2 : 0, typedefTables: true, compiled: true });
    const dir = writeProject(generated.files, t);
    const model = await buildIndex(dir, null, null, { parserId: 'clang-ast' });
    assert.deepEqual(model.warnings, [], `seed=${seed}`);
    assert.deepEqual(model.variants, (await buildIndex(dir)).variants);
    for (const world of generated.worlds) {
      const projected = projectModel(model, select(model, world), rebuildIndex);
      const actual = new Set([...callsOf(projected)].filter(e => !generated.auxiliary(e)));
      assert.equal(describe(`seed=${seed} ${world.label}`, actual, generated.truth(world)), '');
      const own = model.variables.find(v => v.name === 'g_VehMode' && v.file === generated.variableFile(world));
      const touching = new Set(model.edges.filter(e => e.kind === 'var' && e.to === own.id).map(e => e.from));
      assert.equal(describe(`seed=${seed} ${world.label} 变量`, touching, generated.readers(world)), '');
    }
  }
});

test('整个工程放在以某个车型命名的目录里：外层不是车型，里面的各车型都有函数', () => {
  for (const top of ['Z144', 'z144_soft']) {
    const files = new Map([[`${top}/vehicle/Z144/a.c`, 'int Cal(void) { return 1; }'], [`${top}/vehicle/Z155/a.c`, 'int Cal(void) { return 2; }'], [`${top}/app/m.c`, 'int main(void) { return Cal(); }']]);
    const { dimensions } = detect(files);
    assert.deepEqual(dimensions.map(({ values, entries }) => [values, entries]), [[['Z144', 'Z155'], [[`${top}/vehicle/Z144`, 0], [`${top}/vehicle/Z155`, 1]]]], top);
  }
});

test('别的车型才有的函数，在没有它的车型里没有定义，不连过去，也如实说明', async (t) => {
  const files = { 'common/app.c': '#include "veh.h"\nint App(int x)\n{\n    Veh_Main(x);\n#if VEH_ID == 3\n    Veh_Extra(x);\n    Veh_Only(x);\n#endif\n    return x;\n}\n', 'os/task.c': 'int App(int x);\nvoid Task_10ms(void) { App(1); }\n' };
  for (const [i, v] of ['Z144', 'Z155', 'A88T'].entries()) {
    files[`vehicle/${v}/veh.h`] = `#define VEH_ID ${i + 1}\nint Veh_Main(int x);\nint Veh_Extra(int x);\nint Veh_Only(int x);\n`;
    files[`vehicle/${v}/ctrl.c`] = `#include "veh.h"\nint Veh_Main(int x) { return x; }\n${i < 2 ? 'int Veh_Extra(int x) { return x; }\n' : ''}${i === 0 ? 'int Veh_Only(int x) { return x; }\n' : ''}`;
  }
  const dir = writeProject(project(files), t), ctrl = v => `vehicle/${v}/ctrl.c`;
  for (const parserId of ['builtin', ...(clang.ok ? ['clang-ast'] : [])]) {
    const model = await buildIndex(dir, null, null, { parserId }), space = variantIndex(model.variants);
    const seen = value => projectModel(model, space.select({ vehicle: value }), rebuildIndex).edges.filter(e => e.from === 'common/app.c::App').map(e => [e.to, !!e.absent]).sort();
    assert.deepEqual(seen('Z144'), [[`${ctrl('Z144')}::Veh_Main`, false]], parserId);
    assert.deepEqual(seen('Z155'), [[`${ctrl('Z155')}::Veh_Main`, false]], parserId);
    assert.deepEqual(seen('A88T'), [['ext::Veh_Extra', true], ['ext::Veh_Only', true], [`${ctrl('A88T')}::Veh_Main`, false]], parserId);
    // 没有一个车型真的走到这里，也就没有任务链。
    assert.deepEqual(traceToTasks(model, `${ctrl('Z155')}::Veh_Extra`).upstreamChains, [], parserId);
  }
});
