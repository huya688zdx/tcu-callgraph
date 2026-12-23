/**
 * 合成的 TCU 调用图，供摆放基准和性质测试使用：周期任务、模块树、常用库函数、按车型重复的标定文件。
 * 从 main 起逐层取函数，得到用户一层层添加时看到的画面。同样的参数得到同样的图，不读写磁盘。
 */
export const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const AREAS = ['app/shift', 'app/clutch', 'app/torque', 'app/launch', 'bsw/can', 'bsw/nvm', 'bsw/diag', 'hal/adc', 'hal/pwm', 'app/adapt', 'app/limp', 'bsw/wdg'];
const VERBS = ['Update', 'Calc', 'Get', 'Set', 'Check', 'Init', 'Filter', 'Limit', 'Judge', 'Request', 'Apply', 'Monitor'];
const NOUNS = ['TargetGear', 'LinePress', 'ClutchTq', 'SlipSpeed', 'OilTemp', 'EngTq', 'ShiftMap', 'FillTime', 'RampRate', 'SolCurrent', 'InputSpd', 'OutputSpd', 'FaultFlag', 'Timer'];
const FILES = ['main', 'ctrl', 'calc', 'diag', 'io', 'state', 'map', 'mon'];
const PERIODS = [1, 5, 10, 20, 100];

export function tcuGraph({ functions = 120, modules = Math.max(12, Math.ceil(functions / 18)), files = 4, perFile = 8, variables = 0, seed = 1 } = {}) {
  const rnd = seeded(seed), pick = list => list[Math.floor(rnd() * list.length)], cap = s => s[0].toUpperCase() + s.slice(1);
  const nodes = [], calls = new Map();
  const add = (file, name, extra = {}) => { const id = `${file}::${name}`; nodes.push({ id, name, file, line: nodes.length * 7 + 5, kind: 'fn', ...extra }); calls.set(id, []); return id; };
  const call = (from, to) => { if (from !== to && !calls.get(from).includes(to)) calls.get(from).push(to); };

  const main = add('common/os/os_task.c', 'main');
  const tasks = PERIODS.map(ms => add('common/os/os_task.c', `Task_${ms}ms`, { taskEntry: true, taskPeriods: [{ task: `Task_${ms}ms`, us: ms * 1000 }] }));
  const lib = ['fixmath', 'filter', 'table', 'bitops'].flatMap((f) => {
    const list = ['Mul', 'Div', 'Sat', 'Lookup', 'LowPass', 'Rate'].map(n => add(`common/lib/${f}.c`, `Lib_${cap(f)}_${n}`));
    list.forEach((id, i) => { if (i > 2) call(id, list[i - 3]); });
    return list;
  });
  const calib = add('vehicle/Z144/calib/cal_shift.c', 'Cal_GetShiftPoint'), veh = add('vehicle/Z144/app/veh_ctrl.c', 'Veh_Main');
  call(veh, calib); call(calib, lib[3]);
  call(main, veh);
  for (const t of tasks) call(main, t);
  const heads = [];
  for (let m = 0; m < modules; m++) {
    const area = AREAS[m % AREAS.length], suffix = m >= AREAS.length ? String(Math.floor(m / AREAS.length) + 1) : '', tag = cap(area.split('/')[1]) + suffix;
    const own = Array.from({ length: files }, (_, f) => Array.from({ length: perFile }, (_, i) => add(`common/${area}${suffix}/${tag.toLowerCase()}_${FILES[f % 8]}${f > 7 ? f : ''}.c`,
      f + i === 0 ? `${tag}_Main` : `${tag}_${VERBS[(i + f * 3) % 12]}${NOUNS[(i * 5 + f * 2 + m) % 14]}${f * perFile + i > 11 ? f * perFile + i : ''}`)));
    own.forEach((list, f) => list.forEach((id, i) => {
      for (const c of [2 * i + 1, 2 * i + 2]) if (c < list.length) call(id, list[c]);
      if (!f && i < files - 1) call(id, own[i + 1][0]);
      if (heads.length && rnd() < 0.1) call(id, pick(heads));
      if (f === 1 && i < 2) call(id, calib);
      for (let k = rnd() < 0.55 ? 1 : 2; k > 0; k--) call(id, lib[Math.floor(lib.length * rnd() ** 2.4)]);
    }));
    call(tasks[m % 5], own[0][0]);
    heads.push(own[0][0]);
  }

  const byId = new Map(nodes.map(n => [n.id, n])), seen = new Set([main]), order = [main];
  for (let i = 0; i < order.length && order.length < functions; i++) for (const to of calls.get(order[i])) {
    if (seen.has(to) || order.length >= functions) continue;
    seen.add(to); order.push(to);
  }
  const shown = order.map(id => byId.get(id)), edges = [];
  for (const id of order) calls.get(id).forEach((to, i) => { if (seen.has(to)) edges.push({ from: id, to, kind: 'direct', line: byId.get(id).line + i + 1 }); });
  for (let v = 0; v < variables; v++) {
    const users = [pick(shown), pick(shown), pick(shown)].filter((f, i, all) => all.indexOf(f) === i), id = `var::g_Signal${v}`;
    shown.push({ id, name: `g_Signal${v}`, kind: 'var', file: users[0].file, line: v + 1 });
    users.forEach((f, i) => edges.push({ from: f.id, to: id, kind: 'var', line: 0, via: i ? '读' : '写' }));
  }
  return { nodes: shown, edges };
}

/** 随机层级、随机连线，带环、孤立函数、变量和多种连线类型，用来碰边角情况。 */
export function randomGraph(seed, { most = 60 } = {}) {
  const rnd = seeded(seed), int = n => Math.floor(rnd() * n), n = 1 + int(most), depth = 1 + int(4), dirs = 1 + int(5), files = 1 + int(Math.max(1, n / 2));
  const path = (f) => { let p = ''; for (let d = 0; d < (f * 7 + depth) % (depth + 1); d++) p += `d${(f + d * 3) % dirs}/`; return p + `file_${f}.c`; };
  const nodes = Array.from({ length: n }, (_, i) => ({ id: 'n' + i, name: 'Fn_' + 'x'.repeat(int(18)) + i, file: path(int(files)), kind: rnd() < 0.12 ? 'var' : 'fn',
    ...(rnd() < 0.08 && { taskEntry: true }), ...(rnd() < 0.1 && { sub: 'note' }) }));
  const edges = [], many = int(Math.max(2, n * 2.2)), seen = new Set();
  for (let i = 0; i < many; i++) {
    const a = nodes[int(n)], b = nodes[rnd() < 0.3 ? int(n) : Math.min(n - 1, int(n))], key = a.id + '>' + b.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const data = a.kind === 'var' || b.kind === 'var';
    if (data && (a.kind === b.kind)) continue;
    const [from, to] = data && a.kind === 'var' ? [b, a] : [a, b];
    edges.push({ from: from.id, to: to.id, line: i + 1, ...(data ? { kind: 'var', via: rnd() < 0.5 ? '读' : '写' } : { kind: rnd() < 0.8 ? 'direct' : rnd() < 0.5 ? 'fnptr' : 'macro' }),
      ...(rnd() < 0.06 && { change: 'added' }) });
  }
  return { nodes, edges: edges.filter((e, i, all) => all.findIndex(x => x.from === e.from && x.to === e.to) === i) };
}
