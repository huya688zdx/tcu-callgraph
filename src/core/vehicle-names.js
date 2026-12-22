/**
 * 目录名和文件名里的车型叫法。这里只看文字；能不能算车型由 variants.js 结合定义决定。
 *
 * X3-6、X2-8-1、363、A88T_2 各是一个完整的名字，不从分隔符处拆成几个编号；
 * 10ms、v2、can1 这类周期、版本和序号到处都有，两条路径碰巧都有也不说明什么。
 */

/** 同一条路径在识别和链接时要问很多遍，答案只看文字，记下来。 */
export function remembered(decide) {
  const known = new Map();
  return (text) => {
    let answer = known.get(text);
    if (answer === undefined) {
      if (known.size > 200_000) known.clear();
      known.set(text, answer = decide(text));
    }
    return answer;
  };
}

// 绝大多数名字是 ASCII，不必归一化。
const folded = text => (/^[\x20-\x7e]*$/.test(text) ? text : String(text).normalize('NFKC')).toLowerCase();
const wordsOf = text => folded(text).split(/[\s_\-.]+/).filter(Boolean);
/** 同一个名字的不同写法：不分大小写和全半角，X3-6 与 x3_6 相同，与 X36 不同。 */
export const nameKey = text => wordsOf(text).join('_');

const digitsOf = key => key.replace(/\D/g, '').length;
const lettersOf = key => /^\p{L}*/u.exec(key)[0];
const patternOf = key => key.replace(/\d+/g, '#');

// 281A 是名字，12V、8k 才是单位。
const UNIT = /^(?:\d+(?:ns|us|ms|sec|min|hz|khz|mhz|ghz|kb|mb|kbps|bits?|mv|ma|nm|mm|rpm)|\d{1,2}[skvah])$/;
const VERSION = /^(?:v|ver|version|rev|r|rel|release)\d{1,2}$/;
const DATE = /^(?:19|20)\d\d(?:_?(?:0[1-9]|1[0-2])(?:_?(?:0[1-9]|[12]\d|3[01]))?)?$/;

const plainWord = word => !/\d/.test(word) || UNIT.test(word) || VERSION.test(word);
/** 代号从第几个词到第几个词（不含），没有时为 null。 */
function codeSpan(words) {
  let first = words.findIndex(word => !plainWord(word));
  if (first < 0) return null;
  const end = words.findLastIndex(word => !plainWord(word)) + 1, bare = words.slice(first, end);
  // MEB.3-1：前面的单词与后面的一串短数字合起来才是名字。只有一个短数字的（hw_1、task_10）是序号。
  if (bare.every(word => /^\d{1,2}$/.test(word))) {
    if (bare.length < 2 || !first) return null;
    first--;
  }
  const code = words.slice(first, end).join('_');
  return (digitsOf(code) < 2 && !/^\p{L}\d\p{L}?$/u.test(code)) || DATE.test(code) ? null : { first, end, code };
}

/**
 * 去掉两端普通词以后的代号：cal_X3-6 → x3_6，shift_363 → 363，VT3_363_FDC → vt3_363。
 * 周期、版本、日期、can1 这样只带一位序号的单词，以及不足三位的纯数字都不是代号，返回空串；X7、F9S 是。
 */
export const codeOf = text => codeSpan(wordsOf(text))?.code ?? '';

/** 文件名或目录名里的代号，连同它在原文中的写法和去掉它以后的名字：ctrl_X3-6 → { code: x3_6, text: X3-6, rest: ctrl }。 */
export const codeIn = remembered((name) => {
  const words = [...name.matchAll(/[^\s_\-.]+/g)], span = codeSpan(words.map(([word]) => folded(word)));
  if (!span) return null;
  const last = words[span.end - 1], start = words[span.first].index, end = last.index + last[0].length;
  return { code: span.code, text: name.slice(start, end), rest: nameKey(`${name.slice(0, start)} ${name.slice(end)}`) };
});

/** 写法相近，像是同一套命名：X3-6 与 X2-8-1、Z144 与 A88T 相近，与 tja1043、can1 不同。 */
export function similarCodes(a, b) {
  const [x, y] = [lettersOf(a), lettersOf(b)];
  if (x === y) return x !== '' || digitsOf(a) === digitsOf(b);
  // k2、b1 这样的短名到处都有，字母不同就不作数。
  return x.length === y.length && digitsOf(a) > 1 && digitsOf(b) > 1 && (digitsOf(a) === digitsOf(b) || (digitsOf(a) < 4 && digitsOf(b) < 4));
}
/** 开头的字母一样多，像同一类东西的编号；芯片型号 tja1043 与车型 X3-6 不是。 */
export const sameClass = (a, b) => lettersOf(a).length === lettersOf(b).length;
/** 与已确认的车型同级时，字母相同就算同一套：X3-6 旁边的 X5。 */
export const sameLetters = (name, code) => { const key = nameKey(name); return /\d/.test(key) && !plainWord(key) && lettersOf(code) !== '' && lettersOf(key) === lettersOf(code); };
/** 只有名字可以作证时要求写法完全一致：X7-2 与 X3-6。 */
export const sameStyle = (a, b) => lettersOf(a) !== '' && lettersOf(a) === lettersOf(b) && patternOf(a) === patternOf(b);

const BACKUP = /^(?:old|bak|backup|bkup|copy|orig|original|archived?|obsolete|deprecated|unused|trash|prev|previous)\d*$/;
const BACKUP_TEXT = /备份|副本|旧版|拷贝|废弃|コピー|バックアップ|旧$/;
const isBackupName = name => BACKUP_TEXT.test(name) || wordsOf(name).some(word => BACKUP.test(word));
/** 放在 ctrl_old/、backup/ 这样的目录里。 */
const isBackupPath = remembered(directory => directory.split('/').some(isBackupName));
export const isBackupDir = file => file.includes('/') && isBackupPath(file.slice(0, file.lastIndexOf('/')));
/** 旧版本、备份和另存的一份。文件名只看两头：ctrl_old.c、old_ctrl.c 是，mem_copy_fast.c 不是。 */
export const isBackupFile = (file) => {
  if (isBackupDir(file)) return true;
  const stem = file.slice(file.lastIndexOf('/') + 1).replace(/\.[^.]*$/, ''), words = wordsOf(stem);
  return words.length > 1 && [words[0], words.at(-1)].some(word => BACKUP.test(word)) || BACKUP_TEXT.test(stem);
};

const PASSING = /^(?:new|tmp|temp|test|gen|generated|autogen|codegen|out|output|build|dist|debug|release|obj|bin)\d*$/;
/** 备份、临时和生成的目录不是车型。 */
export const isCopyName = name => isBackupName(name) || PASSING.test(nameKey(name)) || /^cmake_build/.test(nameKey(name));
