/**
 * Project.def：工程自带的机种一览表，列出全部车型，不说明当前是哪一个。
 *
 * 已知的只有大致写法：`[节名]`、`#` 开头的行、每个车型一行、空白分隔的若干列。列数、各列含义、
 * 其他节的内容和文件里的大小写都不确定，因此不按固定位置取值，只和工程里真实存在的目录名对照。
 * 这里只处理文字，不读磁盘，也不判断某个目录是不是车型；后者由 variants.js 结合源码决定。
 */

/** 比较名字时不计大小写、全半角和分隔符：X-222、x_222、Ｘ２２２ 是同一个名字。 */
export const plainName = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** 车型代号通常字母数字混排；shift、clutch 这类单词不是。 */
export const isCode = key => /\p{L}/u.test(key) && /\p{N}/u.test(key);

/** 分层、公共代码和工具目录的通用名字。写在表里哪个位置都不是车型。 */
const GENERIC = new RegExp(`^(?:${[
  'common', 'cmn', 'com', 'shared', 'public', 'default', 'base', 'generic', 'std', 'standard',
  'app', 'appl', 'apps', 'application', 'asw', 'bsw', 'swc', 'hal', 'mcal', 'drv', 'driver', 'drivers', 'os', 'osal', 'rtos', 'kernel', 'core', 'main',
  'lib', 'libs', 'library', 'libraries', 'middleware', 'module', 'modules', 'component', 'components', 'system', 'sys', 'util', 'utils',
  'src', 'source', 'sources', 'inc', 'include', 'includes', 'header', 'headers', 'cfg', 'conf', 'config', 'configs', 'cal', 'calib', 'data', 'soft', 'hard',
  'test', 'tests', 'tool', 'tools', 'script', 'scripts', 'doc', 'docs', 'build', 'out', 'output', 'obj', 'bin',
  'vehicle', 'vehicles', 'product', 'products', 'project', 'projects', 'variant', 'variants', 'model', 'models',
].join('|')})$`);
export const isGenericName = key => GENERIC.test(key);

// `#` 可能出现在料号中间，只有行首或空白之后才是注释；`//` 前面是冒号时是网址。
const COMMENT = /(?:^|\s)#.*|;.*|(?<!:)\/\/.*/;

/** 解析成 [{ name, rows: [{ line, cells }] }]，同名的节合并。第一个节名之前的行归入空名节。 */
export function parseProjectDef(text) {
  const sections = new Map();
  let name = '';
  for (const [index, raw] of String(text).split(/\r\n?|\n/).entries()) {
    const line = raw.replace(COMMENT, '').trim();
    if (!line) continue;
    // GBK 按 Shift-JIS 解码时右括号可能被并进前一个汉字，缺了也认作节名。
    const heading = /^\[([^\]]*)/.exec(line);
    if (heading) { name = heading[1].trim(); continue; }
    const cells = line.split(/\s+/).map(cell => cell.replace(/^["']+|["',]+$/g, '')).filter(Boolean);
    if (!cells.length) continue;
    if (!sections.has(name)) sections.set(name, { name, rows: [] });
    sections.get(name).rows.push({ line: index + 1, cells });
  }
  return [...sections.values()];
}

/**
 * 机种表可能是哪一节的哪一列。主键列由数据决定：与目录名对上的不同名字最多的那一列，相同时取靠左的。
 * @param {Array<{rel:string, sections:ReturnType<typeof parseProjectDef>}>} defs
 * @param {(key:string)=>boolean} isDirectory 归一化后的名字是否是工程里的目录
 * @param {(key:string)=>boolean} isKnown 是否已由源码确认为互斥目录
 * @returns 按可信程度排列；trusted 表示节名就是 general data，或至少两个名字已由源码确认
 */
export function tableCandidates(defs, isDirectory, isKnown = () => false) {
  const found = [];
  for (const { rel, sections } of defs) for (const { name, rows } of sections) {
    const columns = [];
    for (const { cells } of rows) cells.forEach((cell, column) => {
      const key = plainName(cell);
      if (key && !isGenericName(key) && isDirectory(key)) (columns[column] ??= new Set()).add(key);
    });
    columns.forEach((keys, column) => {
      const known = [...keys].filter(isKnown).length;
      found.push({ file: rel, section: name, column, rows, keys, known, trusted: plainName(name) === 'generaldata' || known >= 2 });
    });
  }
  return found.sort((a, b) => b.trusted - a.trusted || b.keys.size - a.keys.size || b.known - a.known);
}

/**
 * 表里的车型行：主键对上车型目录的行，加上写法相近但工程里没有目录的行。
 * 车型用代号命名时，主键列上的代号都算；其他名字要列数齐全，并且在各车型都带数字的列上有数字，表头之类的零散行因此不算。
 * @param {(key:string)=>boolean} isVehicle 该名字有车型目录
 * @param {(key:string)=>boolean} isModule 源码表明是普通模块的名字不算
 */
export function vehicleRows({ rows, column }, isVehicle, isModule) {
  const keyed = rows.filter(({ cells }) => cells.length > column).map(row => ({ ...row, name: row.cells[column], key: plainName(row.cells[column]) }));
  const own = keyed.filter(({ key }) => isVehicle(key));
  if (!own.length) return [];
  const width = Math.min(...own.map(({ cells }) => cells.length));
  const coded = own.some(({ key }) => isCode(key));
  const numbered = Array.from({ length: width }, (_, i) => i).filter(i => i !== column && own.every(({ cells }) => /\p{N}/u.test(cells[i])));
  const similar = ({ key, cells }) => (coded && isCode(key)) ||
    (cells.length >= width && (!numbered.length || numbered.some(i => /\p{N}/u.test(cells[i]))));
  const accepted = new Set(keyed.filter(row => isVehicle(row.key) || (row.key && !isGenericName(row.key) && !isModule(row.key) && similar(row))).map(({ key }) => key));
  return keyed.filter(({ key }) => accepted.has(key));
}
