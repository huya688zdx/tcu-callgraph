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
const LF = 10, VT = 11, CR = 13, BACKSLASH = 92, STAR = 42, SLASH = 47, DQUOTE = 34, SQUOTE = 39, DOT = 46;
// 工程里可能有日文、中文标识符；全角空格、不换行空格和文件中间的 BOM 只是空白，U+FFFD 是解码残渣。
const isWideSpace = c => c === 0xa0 || c === 0x3000 || c === 0xfeff || c === 0x2028 || c === 0x2029 || (c >= 0x2000 && c <= 0x200b);
const isWideId = c => c >= 0xaa && c !== 0xfffd && !isWideSpace(c);
const isIdChar = c => c < 128 ? (CLASS[c] & (ID_START | DIGIT)) !== 0 : isWideId(c);
const RAW_STRING = /(?:u8|[LuU])?R$/;

/** 换行长度：LF、CRLF 或单独的 CR 都算一行，和按行取源码的代码保持一致。 */
function newlineAt(src, i) {
  const c = src.charCodeAt(i);
  if (c === LF) return 1;
  return c === CR ? (src.charCodeAt(i + 1) === LF ? 2 : 1) : 0;
}

/** i 处的反斜杠若构成续行（允许行尾空白，主流嵌入式编译器都接受），返回续行后的位置，否则返回 0。 */
function spliceEnd(src, i) {
  let j = i + 1;
  while (src.charCodeAt(j) === 32 || src.charCodeAt(j) === 9) j++;
  const nl = newlineAt(src, j);
  return nl ? j + nl : 0;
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

  const newLine = at => { line++; lineStart = at; };
  const countLines = (from, to) => {
    for (let j = from; j < to; j++) {
      const c = src.charCodeAt(j);
      if (c !== LF && c !== CR) continue;
      j += newlineAt(src, j) - 1;
      newLine(j + 1);
    }
  };
  /** 跳过块注释，返回注释后的位置。 */
  const blockComment = at => {
    const close = src.indexOf('*/', at + 2);
    const end = close < 0 ? n : close + 2;
    countLines(at + 2, end);
    return end;
  };
  /**
   * 跳过行注释，停在换行符上。注释末尾的反斜杠会把下一行也变成注释，但 Shift-JIS / GBK
   * 汉字的第二字节也可能是 0x5C，误解码时它前面是非 ASCII 字符，不能因此吞掉下一行代码。
   */
  const lineComment = at => {
    for (let j = at; j < n; j++) {
      const c = src.charCodeAt(j);
      if (c === LF || c === CR) return j;
      if (c !== BACKSLASH || src.charCodeAt(j - 1) >= 128) continue;
      const next = spliceEnd(src, j);
      if (!next) continue;
      newLine(next);
      j = next - 1;
    }
    return n;
  };
  /** 跳过引号内的内容，返回闭引号之后的位置；未闭合时停在行尾。 */
  const quoted = at => {
    const quote = src.charCodeAt(at);
    for (let j = at + 1; j < n; j++) {
      const c = src.charCodeAt(j);
      if (c === quote) return j + 1;
      if (c === LF || c === CR || c === VT) return j;
      if (c !== BACKSLASH) continue;
      const next = spliceEnd(src, j);
      if (next) {
        newLine(next);
        j = next - 1;
      } else j++;
    }
    return n;
  };

  while (i < n) {
    if (tokens.length >= maxTokens) throw new Error('词法标记超过数量上限');
    const code = src.charCodeAt(i);
    const cls = code < 128 ? CLASS[code] : isWideSpace(code) ? SPACE : isWideId(code) ? ID_START : 0;

    if (cls === SPACE) { i++; continue; }
    if (cls === ID_START) {
      const s = i++;
      while (i < n && isIdChar(src.charCodeAt(i))) i++;
      atLineStart = false;
      const v = src.slice(s, i);
      if (src.charCodeAt(i) === DQUOTE && i - s <= 3 && RAW_STRING.test(v)) {
        // C++ 原始字符串里的引号、反斜杠和花括号都不是代码。
        const open = src.indexOf('(', i);
        const close = open >= 0 && open - i <= 17 ? src.indexOf(')' + src.slice(i + 1, open) + '"', open) : -1;
        if (close >= 0) {
          const ln = line, col = s - lineStart + 1;
          const end = close + open - i + 1;
          countLines(open, close);
          tokens.push({ t: 'str', v: src.slice(s, end), s, e: end, line: ln, col });
          i = end;
          continue;
        }
      }
      tokens.push({ t: 'id', v, s, e: i, line, col: s - lineStart + 1 });
      continue;
    }
    if (code === LF || code === CR) {
      i += newlineAt(src, i);
      newLine(i);
      atLineStart = directives;
      continue;
    }

    const next = src.charCodeAt(i + 1);
    // 注释不影响「行首」判断：/* x */ #define 仍是预处理指令。
    if (code === SLASH && next === SLASH) { i = lineComment(i + 2); continue; }
    if (code === SLASH && next === STAR) { i = blockComment(i); continue; }

    // 预处理指令：允许行首缩进
    if (atLineStart && (code === 35 || (code === 37 && next === 58))) {
      const s = i, ln = line, col = s - lineStart + 1;
      let buf = '#';
      i += code === 35 ? 1 : 2;
      let from = i;
      const cut = (end, after, gap = ' ') => { buf += src.slice(from, end) + gap; from = i = after; };
      while (i < n) {
        const c = src.charCodeAt(i);
        if (c === LF || c === CR) break;
        if (c === BACKSLASH) {
          const after = spliceEnd(src, i);
          if (after) { cut(i, after, SOFT_BREAK); newLine(after); } else i++;
        } else if (c === SLASH && src.charCodeAt(i + 1) === SLASH) cut(i, lineComment(i + 2));
        else if (c === SLASH && src.charCodeAt(i + 1) === STAR) cut(i, blockComment(i));
        else if (c === DQUOTE || c === SQUOTE) {
          // #error don't 一类文本没有闭引号，只有成对的引号才屏蔽里面的注释符。
          let end = i + 1;
          for (; end < n; end++) {
            const q = src.charCodeAt(end);
            if (q === c || q === LF || q === CR) break;
            if (q === BACKSLASH) {
              if (spliceEnd(src, end)) break;
              end++;
            }
          }
          i = src.charCodeAt(end) === c ? end + 1 : i + 1;
        } else i++;
      }
      buf += src.slice(from, i);
      tokens.push({ t: 'preproc', v: buf.trimEnd(), s, e: i, line: ln, col });
      atLineStart = false;
      continue;
    }

    if (code === BACKSLASH) {
      const after = spliceEnd(src, i);
      if (after) {
        i = after;
        newLine(after);
        continue;
      }
    }
    atLineStart = false;
    const s = i, col = i - lineStart + 1;

    // 字符串 / 字符常量
    if (code === DQUOTE || code === SQUOTE) {
      const ln = line;
      i = quoted(i);
      tokens.push({ t: 'str', v: src.slice(s, i), s, e: i, line: ln, col });
      continue;
    }

    // 数字：包括 .5、指数符号 1e-3 / 0x1p+2，以及 C23 / C++14 的分隔符 1'000
    if (cls === DIGIT || (code === DOT && next < 128 && CLASS[next] === DIGIT)) {
      const hex = code === 48 && (next | 32) === 120;
      for (i++; i < n; i++) {
        const c = src.charCodeAt(i);
        if (c === DOT || isIdChar(c)) continue;
        if (c === SQUOTE && src.charCodeAt(i + 1) < 128 && isIdChar(src.charCodeAt(i + 1)) && src.charCodeAt(i + 2) !== SQUOTE) continue;
        if ((c === 43 || c === 45) && (src.charCodeAt(i - 1) | 32) === (hex ? 112 : 101)) continue;
        break;
      }
      tokens.push({ t: 'num', v: src.slice(s, i), s, e: i, line, col });
      continue;
    }

    // 普通标点不必先切出两段字符串再查多字符运算符。
    const c = src[i];
    const digraph = DIGRAPHS[c]?.[src[i + 1]];
    // C++ 的 vector<::T> 不是方括号。
    if (digraph && !(digraph === '[' && src[i + 2] === ':' && ![':', '>'].includes(src[i + 3]))) {
      tokens.push({ t: 'punct', v: digraph, s, e: i += 2, line, col });
      continue;
    }
    let op = OPS2[c]?.[src[i + 1]] || c;
    if ((op === '<<' || op === '>>') && src[i + 2] === '=') op += '=';
    i += op.length;
    tokens.push({ t: 'punct', v: op, s, e: i, line, col });
  }

  return tokens;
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
