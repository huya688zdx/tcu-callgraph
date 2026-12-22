/**
 * 随机生成带 Project.def 的工程。真实文件保密，已知的只有大致写法，所以列数、主键列、空白、大小写、
 * 其他节和零散行全部随机；标准答案由生成器给出，不经过被测代码。
 */
import { random } from './variant-project.js';

const MODULES = ['shift', 'clutch', 'torque', 'launch', 'adapt', 'limp', 'uart0', 'uart1', 'spi2'];
const GENERIC = ['app', 'lib', 'common', 'src', 'os'];
const cased = (rnd, name) => rnd.pick([name, name.toLowerCase(), name.toUpperCase()]);
const codes = (rnd, n) => {
  const found = new Set();
  while (found.size < n) found.add(`${rnd.pick('XZABKQ')}${100 + rnd.int(900)}${rnd.chance(0.25) ? rnd.pick('TDP') : ''}`);
  return [...found];
};
const GAPS = [' ', '   ', '\t', '\t\t', '　', ' 　 ', ' \t '];

/**
 * 模块之间互相调用、公共代码调用模块；车型目录彼此不调用。
 * 车型分三种：listed 写在表里（与别的车型可能毫无重复），repeated 与别的车型重复同样的函数，absent 只写在表里。
 */
export function vehicleTree(seed) {
  const rnd = random(seed), files = new Map();
  const names = codes(rnd, 10).map(name => cased(rnd, name));
  const own = names.slice(0, 2 + rnd.int(4)), absent = names.slice(6, 6 + rnd.int(4));
  // 不在表里、只能靠重复的函数识别的车型；它们至少要有两个。
  const unlisted = rnd.chance(0.3) ? names.slice(own.length, own.length + 2).filter(name => !absent.includes(name)) : [];
  const layout = rnd.pick(['top', 'deep', 'nested']);
  // 表里的名字 → 目录名；目录名可以带共同的前缀，或每个车型各自的编号。
  const affix = rnd.pick(['', '', 'cal_', 'code']);
  const dirs = new Map(own.map(name => [name, affix === 'code' ? `${name}_F${10 + rnd.int(90)}${100 + rnd.int(900)}` : affix + name]));
  const modules = rnd.shuffle(MODULES).slice(0, 4 + rnd.int(5));
  const place = (name, part) => {
    const dir = dirs.get(name) || name;
    return { top: `vehicle/${dir}/${part ? 'ctrl' : 'cal'}`, deep: `src/product/${dir}/${part ? 'ctrl' : 'cal'}`, nested: `app/${modules[part]}/${dir}` }[layout];
  };
  modules.forEach((module, i) => files.set(`app/${module}/${module}_main.c`,
    `void ${module}_Main(void) { ${modules[(i + 1) % modules.length]}_Step(); Lib_Log(); }\nvoid ${module}_Step(void) {}\n`));
  files.set('lib/log.c', 'void Lib_Log(void) {}\n').set('common/idle.c', 'void Common_Idle(void) { Lib_Log(); }\n');
  files.set('os/task.c', `void Task_10ms(void) {\n${modules.map(module => `  ${module}_Main();`).join('\n')}\n#if defined(${own[0]})\n  ${own[0]}_Main();\n#endif\n}\n`);
  for (const name of own) {
    // 每个车型的文件名和函数名都不同，现有的重复规则看不出它们互斥。
    files.set(`${place(name, 0)}/${name}_map.c`, `int ${name}_Map(int x) { Lib_Log(); return x; }\n`);
    if (rnd.chance(0.5)) files.set(`${place(name, 1)}/${name}_ctrl.c`, `int ${name}_Main(int x) { return ${name}_Map(x); }\n`);
  }
  if (unlisted.length === 2) for (const name of unlisted) files.set(`${place(name, 0)}/same_map.c`, 'int Same_Map(int x) { return x; }\n');
  return { rnd, files, own, dirs: [...dirs.values()], absent, unlisted: unlisted.length === 2 ? unlisted : [], modules, layout };
}

/** 按随机写法写出机种表。返回文本和生成时就知道的各行。 */
export function randomTable({ rnd, own, absent, modules }) {
  const column = rnd.int(4), width = column + 2 + rnd.int(4), moduleColumn = rnd.chance(0.4) ? (column + 1) % width : -1;
  const expected = [], lines = [];
  const gap = () => rnd.pick(GAPS);
  const row = (name) => {
    const cells = Array.from({ length: width + rnd.int(3) }, (_, i) => (i === column ? name
      : i === moduleColumn ? rnd.pick([...modules, ...GENERIC])
        : rnd.pick([`F${10 + rnd.int(90)}_${100 + rnd.int(900)}`, String(rnd.int(999)), `R${rnd.int(9)}`, `P-${rnd.int(99)}`])));
    lines.push(`${rnd.chance(0.5) ? gap() : ''}${cells.join(gap())}${rnd.chance(0.3) ? gap() : ''}${rnd.pick(['', '', ' # 备注 app lib', ' // 備考 common', '; note'])}`);
    expected.push({ name, cells });
  };
  const noise = () => rnd.pick(['', '   ', '#soft', '# X000 F00 app', '// 機種', '; lib', '\t']);
  for (const name of rnd.shuffle([...own, ...absent])) {
    for (let k = rnd.int(3); k > 0; k--) lines.push(noise());
    row(rnd.chance(0.3) ? name.replace(/^(.)/, '$1-') : cased(rnd, name));
    if (rnd.chance(0.25)) row(cased(rnd, name));
  }
  // 同一节开头可能先列各模块的版本，与车型同在一列。
  const versions = column === 0 && rnd.chance(0.4) ? [...modules.filter(name => !/\d/.test(name)).slice(0, 2), ...GENERIC.slice(0, 2)].map(name => `${name}${gap()}1.${rnd.int(9)}`) : [];
  const general = [rnd.pick(['[general data]', '[General Data]', '[ general data ] ; x']), '#soft', '', ...versions, ...lines];
  // 其他节列着比车型还多的目录名。
  const others = [['[modules]', ...rnd.shuffle([...modules, ...GENERIC]).map((name, i) => `${name}${gap()}${i}`)], ['[path]', 'root = app', 'x']];
  const parts = rnd.chance(0.5) ? [others[0], general, others[1]] : [general, ...others];
  return { text: (rnd.chance(0.2) ? '\ufeff' : '') + parts.map(part => part.join('\n')).join('\n').replaceAll('\n', rnd.pick(['\n', '\r\n'])) + '\n', column, rows: expected, versions: versions.length };
}
