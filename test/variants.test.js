import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, rebuildIndex } from '../src/core/index.js';
import { detectVariants, outlineSource, projectModel, variantIndex } from '../src/core/variants.js';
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
    'torque/z155/extra.c': 'int Torque_Extra(void) { return 0; }', 'app/main.c': 'int main(void) { return 0; }',
  }));
  assert.deepEqual(values(variants), [['z144', 'z155']]);
  const space = variantIndex(variants);
  assert.equal(space.tag('clutch/cal_z144/fill.c'), 'z144');
  assert.equal(space.tag('torque/z155/extra.c'), 'z155');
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
  assert.deepEqual(targets('app/main.c::main'), [['vehicle/common/cal.c::Cal', 'A88T'], ['vehicle/Z144/cal.c::Cal', 'Z144'], ['vehicle/Z155/cal.c::Cal', 'Z155']]);
});

test('静态库里个别重名函数、彼此直接调用的目录仍是普通模块', () => {
  const shift = Array.from({ length: 30 }, (_, i) => `int Shift_${i}(void) { return Clutch_${i}(); }`).join('\n');
  const clutch = Array.from({ length: 30 }, (_, i) => `int Clutch_${i}(void) { return 0; }`).join('\n');
  const util = 'int Util_Clamp(int v) { return v; }';
  assert.equal(detect(project({ 'shift/a.c': shift, 'clutch/b.c': clutch, 'shift/util.c': util, 'clutch/util.c': util })), null);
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
