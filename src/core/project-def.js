/**
 * Project.def：工程自带的机种一览表，列出全部车型，不说明当前是哪一个。
 *
 * 已知的只有大致写法：`[节名]`、`#` 开头的行、每个车型一行、空白分隔的若干列。列数、各列含义、
 * 其他节的内容和文件里的大小写都不确定，因此不按固定位置取值，只和工程里真实存在的目录名对照。
 * 这里只处理文字，不读磁盘，也不判断某个目录是不是车型；后者由 listed-vehicles.js 结合源码决定。
 */

/** 同一个名字的不同大小写和全半角写法。 */
export const exactName = text => String(text ?? '').normalize('NFKC').toLowerCase().trim();
/** 再忽略分隔符：X-222、x_222、Ｘ２２２ 通常是同一个名字。两种写法各有目录时（A1-1 与 A11）只认 exactName。 */
export const plainName = text => exactName(text).replace(/[^\p{L}\p{N}]+/gu, '');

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
    // 第一列后面紧跟逗号的是逗号分隔的写法。
    const cells = line.split(/^[^\s,]+\s*,/.test(line) ? /\s*,\s*|\s+/ : /\s+/).map(cell => cell.replace(/^["']+|["',]+$/g, '')).filter(Boolean);
    if (!cells.length) continue;
    if (!sections.has(name)) sections.set(name, { name, rows: [] });
    sections.get(name).rows.push({ line: index + 1, cells });
  }
  return [...sections.values()];
}

/** 一行在候选列上的文字；span 大于 1 时是相邻几列连写，没有这么多列时为空串。 */
export const cellOf = ({ column, span }, { cells }) => (cells.length < column + span ? '' : span === 1 ? cells[column] : cells.slice(column, column + span).join(''));

/**
 * 机种表可能是哪一节的哪一列。这里只看名字与目录名对不对得上，次序按可信程度和对上的不同名字数，最后取哪一列由 listed-vehicles.js 决定。
 * @param {Array<{rel:string, sections:ReturnType<typeof parseProjectDef>}>} defs
 * @param {(key:string)=>boolean} isDirectory 归一化后的名字是否是工程里的目录
 * @param {(key:string)=>boolean} isKnown 是否已由源码确认为互斥目录
 * @param {number} span 相邻几列连写成一个名字，如 222 和 AB 对应目录 222AB
 * @returns 按可信程度排列；trusted 表示节名就是 general data，或至少两个名字已由源码确认
 */
export function tableCandidates(defs, isDirectory, isKnown = () => false, span = 1) {
  const found = [], seen = new Map();
  const keyOf = (text) => {
    if (!seen.has(text)) {
      const key = plainName(text);
      seen.set(text, key && !isGenericName(key) && isDirectory(key) ? key : '');
    }
    return seen.get(text);
  };
  for (const { rel, sections } of defs) for (const { name, rows } of sections) {
    const columns = [];
    for (const row of rows) for (let column = 0; column + span <= row.cells.length; column++) {
      const key = keyOf(cellOf({ column, span }, row));
      if (key) (columns[column] ??= new Set()).add(key);
    }
    columns.forEach((keys, column) => {
      const known = [...keys].filter(isKnown).length;
      found.push({ file: rel, section: name, column, span, rows, keys, known, trusted: plainName(name) === 'generaldata' || known >= 2 });
    });
  }
  return found.sort((a, b) => b.trusted - a.trusted || b.keys.size - a.keys.size || b.known - a.known);
}

/**
 * 表里的车型行：主键对上车型目录的行，加上写法相近但工程里没有目录的行。
 * 车型用代号命名时，主键列上的代号都算，但列数不到车型行一半的是「ROM1 0x8000」这类设置；
 * 其他名字要列数齐全，并且在各车型都带数字的列上有数字，表头之类的零散行因此不算。
 * @param {(text:string)=>string} idOf 单元格文字归一化成名字
 * @param {(key:string)=>boolean} isVehicle 该名字有车型目录
 * @param {(key:string)=>boolean} isModule 源码表明是普通模块的名字不算
 */
export function vehicleRows(candidate, idOf, isVehicle, isModule) {
  const { rows, column, span } = candidate;
  const keyed = rows.map(row => ({ ...row, name: cellOf(candidate, row) })).filter(({ name }) => name).map(row => ({ ...row, key: idOf(row.name) }));
  const own = keyed.filter(({ key }) => isVehicle(key));
  if (!own.length) return [];
  const width = own.reduce((least, { cells }) => Math.min(least, cells.length), Infinity);
  const coded = own.some(({ key }) => isCode(key));
  const numbered = Array.from({ length: width }, (_, i) => i).filter(i => (i < column || i >= column + span) && own.every(({ cells }) => /\p{N}/u.test(cells[i])));
  const similar = ({ key, cells }) => (coded && isCode(key) && cells.length * 2 >= width) ||
    (cells.length >= width && (!numbered.length || numbered.some(i => /\p{N}/u.test(cells[i]))));
  const accepted = new Set(keyed.filter(row => isVehicle(row.key) || (row.key && !isGenericName(row.key) && !isModule(row.key) && similar(row))).map(({ key }) => key));
  return keyed.filter(({ key }) => accepted.has(key));
}
