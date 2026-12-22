/**
 * 生成接近真实结构的合成 TCU 工程：周期任务、模块树、少数被到处调用的库函数、共享信号，
 * 以及按车型重复相同文件名和函数名的目录。同一组参数每次生成的内容相同。
 *
 *   node scripts/gen-tcu.mjs <输出目录> [--modules 12] [--files 4] [--fns 8] [--vehicles 3] [--vehicle-files 0] [--project-def] [--seed 1]
 *
 * --vehicle-files 让每个车型再各有这么多个源文件，分属各模块，公共代码按车型的宏和条件调用它们。
 * --project-def 另写一份列出全部车型的机种一览表。
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const out = args[0];
const opt = (name, fallback) => { const i = args.indexOf('--' + name); return i < 0 ? fallback : Number(args[i + 1]); };
const MODULES = opt('modules', 12), FILES = opt('files', 4), FNS = opt('fns', 8), VEHICLES = opt('vehicles', 3), VEHICLE_FILES = opt('vehicle-files', 0);
let seed = opt('seed', 1) >>> 0;
const rnd = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = list => list[Math.floor(rnd() * list.length)];
const AREAS = ['app/shift', 'app/clutch', 'app/torque', 'app/launch', 'bsw/can', 'bsw/nvm', 'bsw/diag', 'hal/adc', 'hal/pwm', 'app/adapt', 'app/limp', 'bsw/wdg'];
const VERB = ['Update', 'Calc', 'Get', 'Set', 'Check', 'Init', 'Filter', 'Limit', 'Judge', 'Request', 'Apply', 'Monitor'];
const NOUN = ['TargetGear', 'LinePress', 'ClutchTq', 'SlipSpeed', 'OilTemp', 'EngTq', 'ShiftMap', 'FillTime', 'RampRate', 'SolCurrent', 'InputSpd', 'OutputSpd', 'FaultFlag', 'Timer'];
const cap = s => s[0].toUpperCase() + s.slice(1);
const write = (rel, text) => { const f = path.join(out, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

const LIB = [];
for (const f of ['fixmath', 'filter', 'table', 'bitops']) {
  const names = Array.from({ length: 6 }, (_, i) => `Lib_${cap(f)}_${['Mul', 'Div', 'Sat', 'Lookup', 'LowPass', 'Rate'][i]}`);
  LIB.push(...names);
  write(`common/lib/${f}.c`, `#include "lib.h"\n` + names.map((n, i) => `s32 ${n}(s32 a, s32 b)\n{\n    ${i > 2 ? `a = ${names[i - 3]}(a, b);\n    ` : ''}return a + b;\n}\n`).join('\n'));
}
write('common/lib/lib.h', `#ifndef LIB_H\n#define LIB_H\ntypedef int s32;\ntypedef unsigned char u8;\n${LIB.map(n => `s32 ${n}(s32 a, s32 b);`).join('\n')}\n#endif\n`);
const libAt = () => LIB[Math.min(LIB.length - 1, Math.floor(LIB.length * rnd() ** 2.4))];

const modules = [];
for (let m = 0; m < MODULES; m++) {
  const area = AREAS[m % AREAS.length], suffix = m >= AREAS.length ? String(Math.floor(m / AREAS.length) + 1) : '';
  const tag = cap(area.split('/')[1]) + suffix, dir = `common/${area}${suffix}`;
  const files = [];
  for (let f = 0; f < FILES; f++) {
    const base = `${tag.toLowerCase()}_${['main', 'ctrl', 'calc', 'diag', 'io', 'state', 'map', 'mon'][f % 8]}${f >= 8 ? f : ''}`;
    const fns = Array.from({ length: FNS }, (_, i) => i === 0 && f === 0 ? `${tag}_Main` : `${tag}_${VERB[(i + f * 3) % VERB.length]}${NOUN[(i * 5 + f * 2 + m) % NOUN.length]}${f * FNS + i >= 12 ? f * FNS + i : ''}`);
    files.push({ rel: `${dir}/${base}.c`, fns });
  }
  modules.push({ tag, dir, files, vars: Array.from({ length: 4 }, (_, i) => `g_${tag}_${NOUN[(i * 3 + m) % NOUN.length]}`) });
}
const VEH = ['Z144', 'Z155', 'A88T', 'B12D', 'C301', 'D7X', 'E22', 'F9S'];
const vehicles = Array.from({ length: VEHICLES }, (_, i) => VEH[i % VEH.length] + (i >= VEH.length ? i : ''));
const VEH_FILES = { 'calib/cal_shift.c': ['Cal_GetShiftPoint', 'Cal_GetUpshiftSpd', 'Cal_GetDownshiftSpd', 'Cal_Interp'], 'calib/cal_clutch.c': ['Cal_GetFillTime', 'Cal_GetKissPoint', 'Cal_ClutchTemp'], 'app/veh_ctrl.c': ['Veh_Init', 'Veh_Main', 'Veh_ModeJudge', 'Veh_LimitTorque'] };
const signals = modules.flatMap(m => m.vars);
// 各车型都有的模块文件：文件名和函数名相同，内容随车型不同。
const vehicleFiles = Array.from({ length: VEHICLE_FILES }, (_, i) => {
  const { tag } = modules[i % MODULES], nth = Math.floor(i / MODULES);
  const base = `${tag.toLowerCase()}_veh${nth || ''}`;
  return { tag, module: i % MODULES, rel: `app/${base}.c`, fns: Array.from({ length: FNS }, (_, k) => `${tag}_Veh${nth || ''}${VERB[k % VERB.length]}${NOUN[(k * 5 + i) % NOUN.length]}`) };
});
write('common/app/signals.h', `#ifndef SIGNALS_H\n#define SIGNALS_H\n#include "lib.h"\n${signals.map(v => `extern s32 ${v};`).join('\n')}\n${modules.map(m => `void ${m.tag}_Main(void);`).join('\n')}\n#endif\n`);

for (const m of modules) for (const [f, file] of m.files.entries()) {
  const lines = ['#include "lib.h"', '#include "signals.h"', ...(f === 1 || (f === 2 && VEHICLE_FILES) ? ['#include "veh_cfg.h"'] : []), ''];
  if (f === 0) lines.push(...m.vars.map(v => `s32 ${v} = 0;`), '');
  lines.push(...m.files.flatMap(x => x.fns.map(n => `void ${n}(void);`)), '');
  for (const [i, fn] of file.fns.entries()) {
    lines.push(`void ${fn}(void)`, '{', '    s32 r = 0;');
    const calls = new Set();
    // 文件内成树，模块入口调用下一个文件的入口，偶尔跨模块调用
    for (const c of [2 * i + 1, 2 * i + 2]) if (c < file.fns.length) calls.add(file.fns[c]);
    if (f === 0 && i < FILES - 1) calls.add(m.files[i + 1].fns[0]);
    if (rnd() < 0.12) calls.add(pick(pick(modules).files).fns[0]);
    if (rnd() < 0.10) calls.add(pick(pick(m.files).fns));
    calls.delete(fn);
    for (const c of calls) lines.push(rnd() < 0.3 ? `    if (r > ${Math.floor(rnd() * 9)}) { ${c}(); }` : `    ${c}();`);
    for (let k = rnd() < 0.55 ? 1 : 2; k > 0; k--) lines.push(`    r = ${libAt()}(r, ${i});`);
    if (f === 1 && i < 3) lines.push(`    r += ${['Cal_GetShiftPoint', 'Cal_GetFillTime', 'Cal_GetKissPoint'][i]}(r);`);
    if (rnd() < 0.5) lines.push(`    ${pick(m.vars)} = r;`);
    if (rnd() < 0.5) lines.push(`    r += ${rnd() < 0.7 ? pick(m.vars) : pick(signals)};`);
    if (f === 2) {
      const own = vehicleFiles.filter(({ module }) => modules[module] === m);
      if (own.length) lines.push(`    r += ${own[i % own.length].fns[i]}(r);`);
      if (own.length && i === 0) lines.push('    r = SHIFT_LOOKUP(r);');
      if (own.length && i === 1) lines.push('#if VEH_GEAR_MAX > 7', `    ${file.fns[2]}();`, '#else', `    ${file.fns[3]}();`, '#endif');
    }
    lines.push('}', '');
  }
  write(file.rel, lines.join('\n'));
}
const periods = [1, 5, 10, 20, 100];
write('common/os/os_task.c', `#include "signals.h"\nvoid Veh_Init(void);\nvoid Veh_Main(void);\n` + periods.map((p, i) =>
  `/* ${p}ms task */\nvoid Task_${p}ms(void)\n{\n${modules.filter((_, m) => m % periods.length === i).map(m => `    ${m.tag}_Main();`).join('\n')}\n${p === 10 ? '    Veh_Main();\n' : ''}}\n`).join('\n') +
  `\nint main(void)\n{\n    Veh_Init();\n${periods.map(p => `    Task_${p}ms();`).join('\n')}\n    return 0;\n}\n`);
for (const [vi, v] of vehicles.entries()) {
  write(`vehicle/${v}/inc/veh_cfg.h`, `#ifndef VEH_CFG_H\n#define VEH_CFG_H\n#include "lib.h"\n#define VEH_GEAR_MAX ${6 + vi}\n#define VEH_${v}\n#define SHIFT_LOOKUP(x) ${['Lib_Table_Lookup', 'Lib_Fixmath_Mul', 'Lib_Filter_LowPass'][vi % 3]}((x), VEH_GEAR_MAX)\n${[...Object.values(VEH_FILES), ...vehicleFiles.map(file => file.fns)].flat().map(n => `s32 ${n}(s32 x);`).join('\n')}\n#endif\n`);
  for (const [rel, fns] of Object.entries(VEH_FILES)) {
    write(`vehicle/${v}/${rel}`, `#include "veh_cfg.h"\n#include "signals.h"\nstatic s32 s_state;\ns32 g_VehMode;\n\n` + fns.map((n, i) =>
      `s32 ${n}(s32 x)\n{\n    s_state = x + ${vi * 10 + i};\n${i + 1 < fns.length ? `    x = ${fns[i + 1]}(x);\n` : ''}${n === 'Cal_GetShiftPoint' ? '    x = SHIFT_LOOKUP(x);\n' : ''}${n === 'Veh_Main' ? `    x += Cal_GetShiftPoint(x);\n    x += Cal_GetFillTime(x);\n${'    x = Lib_Fixmath_Sat(x, 1);\n'.repeat(vi)}` : ''}    g_VehMode = x;\n    return x;\n}\n`).join('\n'));
  }
}
for (const [vi, v] of vehicles.entries()) for (const { tag, rel, fns } of vehicleFiles) {
  write(`vehicle/${v}/${rel}`, `#include "veh_cfg.h"\n#include "signals.h"\nstatic s32 s_state;\ns32 g_${path.basename(rel, '.c')}_Cal = ${vi};\n\n` + fns.map((n, i) => {
    const body = [`    s_state = x + ${vi * 10 + i};`, ...(i + 1 < fns.length ? [`    x = ${fns[i + 1]}(x);`] : []),
      ...(i % 3 === vi % 3 ? [`    x = ${LIB[(i * 7 + vi * 5) % LIB.length]}(x, ${i});`] : []), ...(i === 2 ? ['    x = SHIFT_LOOKUP(x);'] : []),
      ...(i === 4 ? ['#if VEH_GEAR_MAX > 8', '    x += Cal_GetShiftPoint(x);', '#endif'] : []), ...(i === 5 ? [`    ${tag}_Main();`] : [])];
    return `s32 ${n}(s32 x)\n{\n${body.join('\n')}\n    g_${path.basename(rel, '.c')}_Cal = x;\n    return x;\n}\n`;
  }).join('\n'));
}
if (args.includes('--project-def')) {
  write('cfg/Project.def', `[general data]\n#soft\n\n${vehicles.map((v, i) => `    ${v}      F21_${555 + i}       ${222 + i}   A${cap(String.fromCharCode(97 + i % 26))}`).join('\n')}\n`);
}
const files = 2 + 4 + 1 + MODULES * FILES + VEHICLES * (4 + VEHICLE_FILES);
console.log(JSON.stringify({ out, files, functions: LIB.length + MODULES * FILES * FNS + 6 + VEHICLES * (11 + VEHICLE_FILES * FNS), vehicles }));
