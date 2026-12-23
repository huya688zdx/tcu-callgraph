/**
 * C 词法分析器
 * 单遍扫描，保留行号/列号/字节偏移，丢弃注释但保留位置连续性。
 * 预处理指令整行识别为 preproc token（支持 \ 续行，其中的注释折成一个空格，续行折成 SOFT_BREAK）。
 */

const OPS2 = {
  '-': { '>': '->', '-': '--', '=': '-=' },
  '+': { '+': '++', '=': '+=' },
  '<': { '<': '<<', '=': '<=' },
  '>': { '>': '>>', '=': '>=' },
  '&': { '&': '&&', '=': '&=' },
  '|': { '|': '||', '=': '|=' },
  '=': { '=': '==' }, '!': { '=': '!=' }, '*': { '=': '*=' }, '/': { '=': '/=' },
  '%': { '=': '%=' }, '^': { '=': '^=' }, '#': { '#': '##' }, ':': { ':': '::' },
};
// 双字符标点（digraph）与原符号等价，长度仍按源码计算。
const DIGRAPHS = { '<': { '%': '{', ':': '[' }, '%': { '>': '}', ':': '#' }, ':': { '>': ']' } };

const ID_START = 1, DIGIT = 2, SPACE = 4;
const CLASS = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
  const ch = String.fromCharCode(c);
  if (/[A-Za-z_$]/.test(ch)) CLASS[c] = ID_START;
  else if (/[0-9]/.test(ch)) CLASS[c] = DIGIT;
  else if (' \t\f\v'.includes(ch)) CLASS[c] = SPACE;
}
// 指令里的续行折成 VT：对 C 语法只是空白，但能让宏体里落单的引号（汇编注释 don't）停在原来的行尾。
export const SOFT_BREAK = '\v';
const LF = 10, VT = 11, CR = 13, BACKSLASH = 92, STAR = 42, SLASH = 47, DQUOTE = 34, SQUOTE = 39, DOT = 46,
  HASH = 35, PERCENT = 37, COLON = 58;
// 工程里可能有日文、中文标识符；全角空格、不换行空格和文件中间的 BOM 只是空白，U+FFFD 是解码残渣。
const isWideSpace = c => c === 0xa0 || c === 0x3000 || c === 0xfeff || c === 0x2028 || c === 0x2029 || (c >= 0x2000 && c <= 0x200b);
const isWideId = c => c >= 0xaa && c !== 0xfffd && !isWideSpace(c);
const isIdChar = c => c < 128 ? (CLASS[c] & (ID_START | DIGIT)) !== 0 : isWideId(c);
const RAW_STRING = /(?:u8|[LuU])?R$/;

/**
 * 所有 token 都在这里创建，字段和次序完全一致。后续各步要遍历 token 上百次，
 * 形状不一会让引擎退回慢速属性查找，整条链路慢一半以上。
 */
export const makeToken = (t, v, s, e, line, col, cond, macroOrigins) => ({ t, v, s, e, line, col, cond, macroOrigins });

/**
 * lex 既处理整个文件，也处理宏体等小片段，这些字符串在引擎内部有七八种表示。写成 src.charCodeAt(i)
 * 每个字符都要重新查找方法，用时翻倍；先取出方法再 call 就没有这次查找。
 */
const { charCodeAt, slice } = String.prototype;
/** 向前看的字符，越界时返回 -1。 */
const codeAt = (src, i) => i < src.length ? charCodeAt.call(src, i) : -1;

/** 换行长度：LF、CRLF 或单独的 CR 都算一行，和按行取源码的代码保持一致。 */
function newlineAt(src, i) {
  const c = codeAt(src, i);
  if (c === LF) return 1;
  return c === CR ? (codeAt(src, i + 1) === LF ? 2 : 1) : 0;
}

/** i 处的反斜杠若构成续行（允许行尾空白，主流嵌入式编译器都接受），返回续行后的位置，否则返回 0。 */
function spliceEnd(src, i) {
  let j = i + 1;
  while (codeAt(src, j) === 32 || codeAt(src, j) === 9) j++;
  const nl = newlineAt(src, j);
  return nl ? j + nl : 0;
}

/** 块注释之后的位置，at 指向开头的斜杠。 */
function blockCommentEnd(src, at) {
  const close = src.indexOf('*/', at + 2);
  return close < 0 ? src.length : close + 2;
}

/**
 * 行注释之后的位置，停在换行符上。注释末尾的反斜杠会把下一行也变成注释，但 Shift-JIS / GBK
 * 汉字的第二字节也可能是 0x5C，误解码时它前面是非 ASCII 字符，不能因此吞掉下一行代码。
 */
function lineCommentEnd(src, at) {
  for (let j = at; j < src.length; j++) {
    const c = charCodeAt.call(src, j);
    if (c === LF || c === CR) return j;
    if (c !== BACKSLASH || codeAt(src, j - 1) >= 128) continue;
    const next = spliceEnd(src, j);
    if (next) j = next - 1;
  }
  return src.length;
}

/** 引号内容之后的位置；未闭合时停在行尾。 */
function quotedEnd(src, at) {
  const quote = charCodeAt.call(src, at);
  for (let j = at + 1; j < src.length; j++) {
    const c = charCodeAt.call(src, j);
    if (c === quote) return j + 1;
    if (c === LF || c === CR || c === VT) return j;
    if (c !== BACKSLASH) continue;
    const next = spliceEnd(src, j);
    j = next ? next - 1 : j + 1;
  }
  return src.length;
}

/** C++ 原始字符串 R"x(...)x" 之后的位置，不是原始字符串返回 0。i 指向引号。 */
function rawStringEnd(src, i) {
  const open = src.indexOf('(', i);
  if (open < 0 || open - i > 17) return 0;
  const mark = ')' + slice.call(src, i + 1, open) + '"';
  const close = src.indexOf(mark, open);
  return close < 0 ? 0 : close + mark.length;
}

/** 整条预处理指令：注释折成空格，续行折成 SOFT_BREAK。返回 [文本, 结束位置]。 */
function directiveAt(src, start) {
  const n = src.length;
  let text = '#', from = start, i = start;
  const cut = (end, after, gap = ' ') => { text += slice.call(src, from, end) + gap; from = i = after; };
  while (i < n) {
    const c = charCodeAt.call(src, i);
    if (c === LF || c === CR) break;
    if (c === BACKSLASH) {
      const after = spliceEnd(src, i);
      if (after) cut(i, after, SOFT_BREAK);
      else i++;
    } else if (c === SLASH && codeAt(src, i + 1) === SLASH) cut(i, lineCommentEnd(src, i + 2));
    else if (c === SLASH && codeAt(src, i + 1) === STAR) cut(i, blockCommentEnd(src, i));
    else if (c === DQUOTE || c === SQUOTE) {
      // #error don't 一类文本没有闭引号，只有成对的引号才屏蔽里面的注释符。
      let end = i + 1;
      for (; end < n; end++) {
        const q = charCodeAt.call(src, end);
        if (q === c || q === LF || q === CR) break;
        if (q !== BACKSLASH) continue;
        if (spliceEnd(src, end)) break;
        end++;
      }
      i = codeAt(src, end) === c ? end + 1 : i + 1;
    } else i++;
  }
  return [(text + slice.call(src, from, i)).trimEnd(), i];
}

/**
 * @param {string} src
 * @param {string} file
 * @param {number} maxTokens
 * @param {boolean} directives 为假时行首的 # 只是运算符，用于宏体：#define STR(x) #x
 * @returns {Array<{t:string,v:string,s:number,e:number,line:number,col:number,cond?:string}>}
 */
export function lex(src, file = '', maxTokens = Infinity, directives = true) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  let lineStart = 0; // 当前行首偏移；列号 = 偏移差 + 1
  let atLineStart = directives;

  while (i < n) {
    if (tokens.length >= maxTokens) throw new Error('词法标记超过数量上限');
    const code = charCodeAt.call(src, i);
    const cls = code < 128 ? CLASS[code] : isWideSpace(code) ? SPACE : isWideId(code) ? ID_START : 0;
    if (cls === SPACE) { i++; continue; }

    const s = i, ln = line, col = i - lineStart + 1;
    let multiline = false; // 刚跳过的内容可能跨行，需要数换行
    if (cls === ID_START) {
      i++;
      for (; i < n; i++) {
        const c = charCodeAt.call(src, i);
        if (c < 128 ? (CLASS[c] & (ID_START | DIGIT)) === 0 : !isWideId(c)) break;
      }
      atLineStart = false;
      const raw = codeAt(src, i) === DQUOTE && i - s <= 3 && RAW_STRING.test(slice.call(src, s, i)) ? rawStringEnd(src, i) : 0;
      if (raw) { i = raw; multiline = true; }
      tokens.push(makeToken(raw ? 'str' : 'id', slice.call(src, s, i), s, i, ln, col, undefined, undefined));
      if (!raw) continue;
    } else if (code === LF || code === CR) {
      i += newlineAt(src, i);
      line++;
      lineStart = i;
      atLineStart = directives;
      continue;
    } else {
      const next = codeAt(src, i + 1);
      if (code === SLASH && next === SLASH) {
        // 注释不影响「行首」判断：/* x */ #define 仍是预处理指令。
        i = lineCommentEnd(src, i + 2);
        multiline = true;
      } else if (code === SLASH && next === STAR) {
        i = blockCommentEnd(src, i);
        multiline = true;
      } else if (atLineStart && (code === HASH || (code === PERCENT && next === COLON))) {
        const [text, end] = directiveAt(src, i + (code === HASH ? 1 : 2));
        i = end;
        tokens.push(makeToken('preproc', text, s, i, ln, col, undefined, undefined));
        multiline = true;
        atLineStart = false;
      } else if (code === BACKSLASH && spliceEnd(src, i)) {
        i = spliceEnd(src, i);
        multiline = true;
      } else if (code === DQUOTE || code === SQUOTE) {
        i = quotedEnd(src, i);
        tokens.push(makeToken('str', slice.call(src, s, i), s, i, ln, col, undefined, undefined));
        multiline = true;
        atLineStart = false;
      } else {
        atLineStart = false;
        i = cls === DIGIT || (code === DOT && next < 128 && CLASS[next] === DIGIT) ? numberEnd(src, i) : 0;
        if (i) {
          tokens.push(makeToken('num', slice.call(src, s, i), s, i, ln, col, undefined, undefined));
          continue;
        }
        // 普通标点不必先切出两段字符串再查多字符运算符。
        const c = src[s], pair = src[s + 1];
        let op = DIGRAPHS[c]?.[pair];
        // C++ 的 vector<::T> 不是方括号。
        if (op && !(op === '[' && src[s + 2] === ':' && ![':', '>'].includes(src[s + 3]))) i = s + 2;
        else {
          op = OPS2[c]?.[pair] || c;
          if ((op === '<<' || op === '>>') && src[s + 2] === '=') op += '=';
          i = s + op.length;
        }
        tokens.push(makeToken('punct', op, s, i, ln, col, undefined, undefined));
        continue;
      }
    }
    if (multiline) for (let j = s; j < i; j++) {
      const c = charCodeAt.call(src, j);
      if (c !== LF && c !== CR) continue;
      if (c === CR && codeAt(src, j + 1) === LF) j++;
      line++;
      lineStart = j + 1;
    }
  }

  return tokens;
}

/** 数字之后的位置：包括 .5、指数符号 1e-3 / 0x1p+2，以及 C23 / C++14 的分隔符 1'000。 */
function numberEnd(src, start) {
  const hex = codeAt(src, start) === 48 && (codeAt(src, start + 1) | 32) === 120;
  let i = start + 1;
  for (; i < src.length; i++) {
    const c = charCodeAt.call(src, i);
    if (c === DOT || isIdChar(c)) continue;
    if (c === SQUOTE && codeAt(src, i + 1) < 128 && isIdChar(codeAt(src, i + 1)) && codeAt(src, i + 2) !== SQUOTE) continue;
    if ((c === 43 || c === 45) && (codeAt(src, i - 1) | 32) === (hex ? 112 : 101)) continue;
    break;
  }
  return i;
}

/** 拆分调用实参或花括号初始化列表，返回 [各项 token 数组, 闭合括号后一位]。 */
export function collectArgs(tokens, openIdx) {
  if (!['(', '{'].includes(tokens[openIdx]?.v)) return [null, openIdx];
  const args = [];
  let cur = [];
  let depth = 0;
  let i = openIdx;
  for (; i < tokens.length; i++) {
    const v = tokens[i].v;
    if (v === '(' || v === '[' || v === '{') {
      depth++;
      if (depth === 1) continue;
    } else if (v === ')' || v === ']' || v === '}') {
      depth--;
      if (depth === 0) break;
    } else if (v === ',' && depth === 1) {
      args.push(cur);
      cur = [];
      continue;
    }
    cur.push(tokens[i]);
  }
  if (cur.length || args.length) args.push(cur);
  return [args, i + 1];
}
