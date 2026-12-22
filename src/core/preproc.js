/**
 * 轻量预处理器
 * - 建立 #define 宏表（对象宏 / 函数式宏）
 * - 维护 #if / #ifdef / #elif / #else 嵌套栈，给每个 token 打上 condition 标签
 * - 保留各分支并标注 condition；明确恒假分支不修改宏表
 */

import { lex, collectArgs } from './lexer.js';
import { createBalancer } from './branches.js';

const DIRECTIVE = /^#\s*([A-Za-z_]+)\s*([\s\S]*)$/;
const MACRO_NAME = /^[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*/;
const CPP_FILE = /\.(?:cc|cpp|cxx|hh|hpp|hxx)$/i;

/**
 * 文件只保存自己修改的宏，null 表示屏蔽继承来的定义。定义上可带两种标记：
 * uncertain  条件无法判定：展开调用时照常使用，参与 #if 求值时视为未知
 * tentative  来自看起来不会编译的分支，又没有别的定义：只用于展开调用
 */
export function fileMacroScope(base, changes = new Map(), { trackPositions = false } = {}) {
  const history = trackPositions ? new Map() : null;
  const update = (name, value, line) => {
    changes.set(name, value);
    if (!history) return;
    if (!history.has(name)) history.set(name, []);
    history.get(name).push({ value, line });
  };
  const unknown = value => value === undefined || !!value?.uncertain;
  const inherited = name => base.isUnknown ? base.isUnknown(name) : !!base.get(name)?.uncertain;
  return {
    changes,
    get(name, line) {
      if (history && line !== undefined) {
        const entry = history.get(name)?.findLast(change => change.line < line);
        return entry ? entry.value : base.get(name);
      }
      return changes.has(name) ? changes.get(name) : base.get(name);
    },
    /** 展开所用定义的全部出处：各车型的头文件里写法相同的宏每份都算。 */
    sources(name, line) {
      const def = this.get(name, line);
      if (!def) return [];
      const found = def === base.get(name) ? base.sources?.(name) : null;
      return found?.length ? found : [def];
    },
    isUnknown(name, line) {
      if (history && line !== undefined) {
        const entry = history.get(name)?.findLast(change => change.line < line);
        return entry ? unknown(entry.value) : inherited(name);
      }
      return changes.has(name) ? unknown(changes.get(name)) : inherited(name);
    },
    set(name, def, line = def.line) { update(name, def, line); },
    delete(name, line) { update(name, null, line); },
    forget(name, line, guess) { update(name, guess?.with({ uncertain: true }), line); },
  };
}

function parseDefineParams(text) {
  // text 形如 "(a, b) body..." 或 "(fmt, ...) body..." 或 "(args...) body..."
  const params = [];
  let variadic = false;
  let variadicName = '__VA_ARGS__';
  let depth = 0;
  let i = 0;
  let cur = '';
  const pushParam = (raw) => {
    const p = raw.trim();
    if (!p) return;
    if (p === '...') {
      variadic = true;
      variadicName = '__VA_ARGS__';
    } else if (p.endsWith('...')) {
      variadic = true;
      variadicName = p.slice(0, -3).trim() || '__VA_ARGS__';
    } else {
      params.push(p);
    }
  };
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '(') {
      depth++;
      if (depth === 1) continue;
    }
    if (c === ')') {
      depth--;
      if (depth === 0) break;
    }
    if (c === ',' && depth === 1) {
      pushParam(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  pushParam(cur);
  return { params, variadic, variadicName, rest: text.slice(i + 1) };
}

/**
 * 一条宏定义。寄存器头文件动辄上万条，绝大多数从不展开，宏体在第一次用到时才做词法分析，
 * 所以保存和传输只需要 text。续行在 text 里保留为 SOFT_BREAK，raw 是折成空格后供显示的文本。
 */
export class Macro {
  #body;
  constructor({ name, params, variadic, variadicName, file, line, cond, text, tentative, uncertain }) {
    this.name = name;
    this.params = params;
    if (variadic) {
      this.variadic = true;
      this.variadicName = variadicName;
    }
    this.file = file;
    this.line = line;
    this.cond = cond;
    this.text = text;
    if (tentative !== undefined) this.tentative = tentative;
    if (uncertain) this.uncertain = true;
  }
  /** 宏体惰性求值，不能用展开运算符复制。 */
  with(changes) { return new Macro({ ...this, ...changes }); }
  get raw() { return this.text.replace(/\s*\v\s*/g, ' '); }
  get body() { return this.#body ??= lex(this.text, this.file, Infinity, false); }
}

/** 写进模型的宏只留文本。 */
export const plainMacro = ({ name, params, variadic, variadicName, file, line, cond, raw, tentative }) =>
  ({ name, params, ...(variadic ? { variadic: true, variadicName } : {}), file, line, cond, raw, ...(tentative && { tentative }) });

/** 模型里只存宏的文本，需要展开时用它取回可用的宏表。 */
export const macroTable = macros => new Map((macros || []).map(macro => [macro.name, macro.body ? macro : new Macro({ ...macro, text: macro.raw })]));

export function parseMacroDefinition(text, file, line, cond) {
  const name = MACRO_NAME.exec(text)?.[0];
  if (!name) return null;
  const after = text.slice(name.length);
  const { params = null, variadic, variadicName, rest } = after.startsWith('(')
    ? parseDefineParams(after) : { rest: after };
  return new Macro({ name, params, variadic, variadicName, file, line, cond, text: rest.trim() });
}

/** 仅用于构建配置裁剪模式的轻量 C 预处理器常量表达式求值（支持 defined、!、&&、||、==、!=、<、<=、>、>=、位/算术运算）。 */
export function evalPreprocExpr(exprText, macros, line, keepUnknown = false) {
  const tokens = lex(exprText);
  const input = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = { ...tokens[i], line };
    if (token.v === 'defined') {
      // defined 检查操作数的宏名，先于普通替换处理。
      const grouped = tokens[i + 1]?.v === '(';
      const name = tokens[i + (grouped ? 2 : 1)];
      if (name?.t !== 'id' || (grouped && tokens[i + 3]?.v !== ')')) return undefined;
      const def = macros.get(name.v, line);
      if (macros.isUnknown?.(name.v, line) || (keepUnknown && def === undefined)) return undefined;
      input.push({ ...token, t: 'num', v: def ? '1' : '0' });
      i += grouped ? 3 : 1;
    } else {
      input.push(token);
    }
  }
  // 未知的宏留在结果里，由下面的检查判定整个表达式不可求值。
  const settled = macros.isUnknown ? { get: (name, at) => macros.isUnknown(name, at) ? undefined : macros.get(name, at) } : macros;
  const expanded = expandSeq(input, settled);
  if (expanded.some((token, i) => token.t === 'id' &&
      (macros.isUnknown?.(token.v, line) || (keepUnknown && macros.get(token.v, line) === undefined)) &&
      !(/^(?:u8|[LuU])$/.test(token.v) && expanded[i + 1]?.v.startsWith("'")))) return undefined;
  const toks = expanded.map(token => token.v);
  if (!toks.length) return undefined;
  // C 预处理表达式按 intmax_t/uintmax_t 求值，避免 JS 的 32 位截断。
  const integer = (v, unsigned = false) => ({ v: unsigned ? BigInt.asUintN(64, v) : BigInt.asIntN(64, v), unsigned });
  const truth = x => x.v !== 0n;
  const bool = x => integer(x ? 1n : 0n);
  const precedence = { '||': 1, '&&': 2, '|': 3, '^': 4, '&': 5, '==': 6, '!=': 6,
    '<': 7, '<=': 7, '>': 7, '>=': 7, '<<': 8, '>>': 8, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10 };
  let pos = 0;
  const primary = () => {
    let tk = toks[pos++];
    if (/^(?:u8|[LuU])$/.test(tk) && toks[pos]?.startsWith("'")) tk += toks[pos++];
    if (tk === '(') { const v = expression(); if (toks[pos++] !== ')') throw Error(); return v; }
    if (['!', '~', '+', '-'].includes(tk)) {
      const x = primary();
      if (tk === '!') return bool(!truth(x));
      return integer(tk === '~' ? ~x.v : tk === '-' ? -x.v : x.v, x.unsigned);
    }
    if (/^(?:u8|[LuU])?'/.test(tk)) {
      const body = tk.slice(tk.indexOf("'") + 1, -1);
      const chars = body.match(/\\(?:x[0-9a-fA-F]+|[0-7]{1,3}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)|[^\\]/gu) || [];
      let value = 0n;
      const escapes = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11 };
      for (const char of chars) {
        const escaped = char.slice(1);
        const code = !char.startsWith('\\') ? char.codePointAt(0)
          : /^[xXuU]/.test(escaped) ? parseInt(escaped.slice(1), 16)
          : /^[0-7]/.test(escaped) ? parseInt(escaped, 8)
          : escapes[escaped] ?? escaped.codePointAt(0);
        value = (value << 8n) | BigInt(code);
      }
      return integer(value);
    }
    if (/^[A-Za-z_]/.test(tk)) return integer(0n);
    const raw = tk.replace(/[uUlL]+$/, '');
    const value = BigInt(/^0[0-7]+$/.test(raw) ? '0o' + raw.slice(1) : raw);
    return integer(value, /u/i.test(tk) || value > 0x7fffffffffffffffn);
  };
  const binary = (op, left, right) => {
    if (op === '&&') return bool(truth(left) && truth(right));
    if (op === '||') return bool(truth(left) || truth(right));
    if (op === '<<' || op === '>>') {
      if (right.v < 0n || right.v >= 64n) return integer(0n);
      return integer(op === '<<' ? left.v << right.v : left.v >> right.v, left.unsigned);
    }
    const unsigned = left.unsigned || right.unsigned;
    const a = integer(left.v, unsigned).v, b = integer(right.v, unsigned).v;
    switch (op) {
      case '==': return bool(a === b); case '!=': return bool(a !== b);
      case '<': return bool(a < b); case '<=': return bool(a <= b);
      case '>': return bool(a > b); case '>=': return bool(a >= b);
      case '+': return integer(a + b, unsigned); case '-': return integer(a - b, unsigned);
      case '*': return integer(a * b, unsigned); case '/': return integer(b ? a / b : 0n, unsigned);
      case '%': return integer(b ? a % b : 0n, unsigned); case '&': return integer(a & b, unsigned);
      case '|': return integer(a | b, unsigned); case '^': return integer(a ^ b, unsigned);
    }
  };
  const expression = (minimum = 0) => {
    let value = primary();
    while ((precedence[toks[pos]] || 0) > minimum) {
      const op = toks[pos++];
      value = binary(op, value, expression(precedence[op]));
    }
    if (minimum === 0 && toks[pos] === '?') {
      pos++;
      const yes = expression();
      if (toks[pos++] !== ':') throw Error();
      const no = expression();
      value = integer((truth(value) ? yes : no).v, yes.unsigned || no.unsigned);
    }
    return value;
  };
  try {
    const value = expression();
    return pos === toks.length ? Number(truth(value)) : undefined;
  } catch { return undefined; }
}

/** 不含标识符的条件（#if 0、#if (1)）和 0 && X、1 || X 可以直接判定，其余返回 undefined。 */
function literalCondition(expr) {
  if (expr === '0' || expr === '1') return expr === '1';
  if (/^(?:0|\(\s*0\s*\))\s*&&[^|?]*$/.test(expr)) return false;
  if (/^(?:1|\(\s*1\s*\))\s*\|\|[^?]*$/.test(expr)) return true;
  const plain = expr.replace(/\bfalse\b/g, '0').replace(/\btrue\b/g, '1');
  if (/[A-Za-z_$\u0080-\uffff]/.test(plain.replace(/\b\d\w*/g, ''))) return undefined;
  const value = evalPreprocExpr(plain, new Map());
  return value === undefined ? undefined : value !== 0;
}

/** 条件归一化为「key 取 value」，让 #ifdef A 与 #if !defined(A)、X >= 2 与 X < 2 互为反面。 */
function conditionKey(expr) {
  let key = expr.replace(/\s+/g, '');
  let value = true;
  for (;;) {
    const inner = key.startsWith('!') ? key.slice(1) : key;
    let depth = 0, end = 0;
    if (inner[0] === '(') do {
      if (inner[end] === '(') depth++;
      if (inner[end++] === ')') depth--;
    } while (depth && end < inner.length);
    const whole = end === inner.length || /^(?:defined)?[\w$]+$|^defined\([\w$]+\)$/.test(inner);
    if (key !== inner && whole) { key = inner; value = !value; }
    else if (key === inner && end && end === inner.length) key = inner.slice(1, -1);
    else break;
  }
  const defined = /^defined\(?([\w$]+)\)?$/.exec(key);
  if (defined) return { key: 'defined ' + defined[1], value };
  const compare = /^([^=<>!&|?]+)(==|!=|<=|>=|<|>)([^=<>!&|?]+)$/.exec(key);
  if (!compare) return { key, value };
  let [, left, op, right] = compare;
  if (['!=', '>=', '<='].includes(op)) {
    op = { '!=': '==', '>=': '<', '<=': '>' }[op];
    value = !value;
  }
  if (op === '==' && /^[01]$/.test(right)) return { key: left, value: right === '1' ? value : !value };
  return { key: left + op + right, value };
}

// 没有构建配置时，按「只有工程里的宏生效、用类 GCC 编译器」去猜哪条分支会编译。
const COMPILER_MACROS = new Map([['__GNUC__', '12'], ['__STDC__', '1'], ['__STDC_VERSION__', '201710L'], ['__cplusplus', '201703L'],
  ['LITTLE_ENDIAN', '1234'], ['BIG_ENDIAN', '4321'], ['BYTE_ORDER', '1234'],
  ['__ORDER_LITTLE_ENDIAN__', '1234'], ['__ORDER_BIG_ENDIAN__', '4321'], ['__BYTE_ORDER__', '1234']]
  .map(([name, value]) => [name, parseMacroDefinition(`${name} ${value}`, '<compiler>', 0)]));

/**
 * 识别 include guard：#ifndef X 紧跟 #define X，且一直包到文件末尾，不参与 condition 计算。
 * #ifndef OPT / #define OPT 1 / #endif 只是默认值，后面还有内容。
 */
export function includeGuard(tokens) {
  let guard = null;
  for (let k = 0, depth = 0, second = null, closed = false; k < tokens.length; k++) {
    const token = tokens[k];
    if (closed) return null;
    if (token.t !== 'preproc') { if (!guard) return null; continue; }
    const [, dir, name] = /^#\s*(\w+)\s*([\w$]*)/.exec(token.v) || [];
    if (!guard) {
      if (dir !== 'ifndef' || !name) return null;
      guard = { token, name };
    } else if (!second) {
      second = token;
      if (dir !== 'define' || name !== guard.name) return null;
    }
    if (/^if/.test(dir)) depth++;
    else if (dir === 'endif') closed = --depth === 0;
  }
  return guard;
}

const braceUse = new WeakMap();
/** 宏体（含嵌套宏）里的花括号：是否出现、净增量和过程中的最低深度。 */
function macroBraces(def, macros, line, seen = new Set()) {
  const known = braceUse.get(def);
  if (known) return known;
  const use = { any: false, delta: 0, min: 0 };
  if (!seen.has(def) && seen.size < 12) {
    seen.add(def);
    for (const { t, v } of def.body) {
      if (v === '{') { use.any = true; use.delta++; }
      else if (v === '}') { use.any = true; use.min = Math.min(use.min, --use.delta); }
      else if (t === 'id' && !def.params?.includes(v)) {
        const nested = macros.get(v, line);
        if (!nested?.body?.length) continue;
        const inner = macroBraces(nested, macros, line, seen);
        use.any ||= inner.any;
        use.min = Math.min(use.min, use.delta + inner.min);
        use.delta += inner.delta;
      }
    }
    seen.delete(def);
  }
  if (!seen.size) braceUse.set(def, use);
  return use;
}

/**
 * 处理单个文件的 token 流
 * @param {Array} tokens
 * @param {Map} macros  全局宏表（跨文件共享）
 * @param {string} file
 * @param {(directive:string, expression:string, line:number) => boolean|undefined} [options.decide]
 *   只裁决个别条件，裁决为假的分支不输出；返回 undefined 的条件照旧保留全部分支
 */
export function preprocess(tokens, macros, file, {
  expand = false, pruneInactive = false, onInclude, onPragmaOnce, hasUnresolvedIncludes, onUnresolvedInclude, decide,
} = {}) {
  const out = [];
  const balancer = createBalancer(out, expand ? {} : {
    macroAt: token => macros.get(token.v, token.line), expand: header => expandSeq(header, macros),
  });
  let pending = [];
  // 遇到指令前展开，保证 #define / #undef 只作用于后面的代码。
  const flush = () => {
    for (const tk of expandSeq(pending, macros)) balancer.push(tk);
    pending = [];
  };
  const includes = [];
  const frames = []; // {expr, inactive, definitelyTaken}

  const guard = includeGuard(tokens);
  // 各层条件合并后的结果，进入或离开分支时更新，不必每条指令重新遍历整个嵌套栈。
  const outside = { cond: undefined, inactive: false, uncertain: false, primary: true };
  let state = outside;
  const update = () => {
    const frame = frames.at(-1);
    state = frame ? frame.state : outside;
  };
  /**
   * 每组条件选一条主分支：括号配平以它为准，分支里互相矛盾的宏定义也以它为准。
   * 猜不出来（__has_include、残缺表达式）时，相同条件前后取同一个值。
   */
  const world = new Map();
  const guessed = {
    get: (name, line) => (def => def && !def.tentative ? def : null)(macros.get(name, line)) || (name === '__cplusplus' && !CPP_FILE.test(file) ? null : COMPILER_MACROS.get(name)),
  };
  const isPrimary = (frame, condition, line) => {
    if (frame.inactive || frame.chosen) return false;
    let taken = frame.definitelyTaken || condition === null;
    if (!taken) {
      const simple = /^(!?)\s*defined\s*\(?\s*([\w$]+)\s*\)?$/.exec(condition);
      const value = simple ? Number(Boolean(guessed.get(simple[2], line)) === !simple[1]) : evalPreprocExpr(condition, guessed, line);
      if (value === undefined) {
        const { key, value: wanted } = conditionKey(condition);
        if (!world.has(key)) world.set(key, wanted);
        taken = world.get(key) === wanted;
      } else taken = value !== 0;
    }
    frame.chosen = taken;
    return taken;
  };
  /** 外层已经不编译时，里面的条件怎样都不影响结果，不必再问。 */
  const verdict = (directive, expression, line, { inactive }) => (inactive ? undefined : decide?.(directive, expression, line));
  const enterBranch = (frame, condition, line, first = false) => {
    frame.primary = isPrimary(frame, condition, line);
    if (first) balancer.openGroup(frame.primary);
    else balancer.nextBranch(frame.primary);
    const { parent } = frame;
    frame.state = {
      cond: frame.expr ? (parent.cond ? parent.cond + ' && ' : '') + frame.expr : parent.cond,
      inactive: parent.inactive || Boolean(frame.inactive),
      uncertain: parent.uncertain || Boolean(frame.uncertain),
      primary: parent.primary && frame.primary,
    };
    state = frame.state;
  };
  const define = (name, def, line) => {
    let chosen = def;
    if (!state.primary) {
      // 非主分支只补充没有别的定义的宏，不能盖掉主分支的结果。只有这时才需要知道原有的定义。
      const prior = macros.get(name, line);
      chosen = prior || def?.with({ tentative: true });
      if (chosen === prior && !state.uncertain) return;
    }
    if (state.uncertain) (macros.forget || macros.delete).call(macros, name, line, chosen);
    else if (chosen) macros.set(name, chosen);
    else macros.delete(name, line);
  };
  let assembly = false;
  let spliced = false;
  const conditioned = token => state.cond ? { ...token, cond: state.cond } : token;
  /**
   * 花括号藏在宏里的写法要先展开，否则数不清括号，也看不到宏生成的函数：
   * BEGIN / END、TASK_ENTRY(x) ... TASK_EXIT，以及文件作用域的 DEFINE_ISR(x, y)。
   */
  const spliceBraceMacro = k => {
    const prev = out.at(-1)?.v;
    if (!spliced && prev !== undefined && !(prev.length === 1 && ';{}):'.includes(prev))) return 0;
    const def = macros.get(tokens[k].v, tokens[k].line);
    if (!def?.body?.length) return 0;
    const { any, delta, min } = macroBraces(def, macros, tokens[k].line);
    if (!any || (!delta && !min && balancer.inFunction())) return 0;
    let next = k + 1;
    if (def.params) {
      if (tokens[next]?.v !== '(') return 0;
      next = collectArgs(tokens, next)[1];
    }
    const use = tokens.slice(k, next);
    if (use.some(t => t.t === 'preproc')) return 0;
    for (const token of expandSeq(use.map(conditioned), macros)) balancer.push(token);
    return next;
  };

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];

    if (tk.t !== 'preproc') {
      if (state.inactive || assembly) continue;
      if (expand) { pending.push(conditioned(tk)); continue; }
      const next = tk.t === 'id' ? spliceBraceMacro(k) : 0;
      spliced = next > 0;
      if (spliced) k = next - 1;
      else balancer.push(conditioned(tk));
      continue;
    }

    if (expand) flush();

    const m = DIRECTIVE.exec(tk.v);
    if (!m) continue;
    let dir = m[1].toLowerCase();
    let rest = m[2].trim();
    // 汇编区间的文本不是 C：#asm / #endasm 与 #pragma asm / #pragma endasm
    const asm = /^(?:pragma\s+)?(end_?)?asm\b/i.exec(dir + ' ' + rest);
    if (asm && (dir !== 'pragma' || /^(?:end_?)?asm\s*$/i.test(rest))) {
      assembly = !asm[1] && tokens.some((t, i) => i > k && t.t === 'preproc' && /^#\s*(?:pragma\s+)?end_?asm\b/i.test(t.v));
      continue;
    }
    if (dir === 'elifdef' || dir === 'elifndef') {
      rest = (dir === 'elifndef' ? '!' : '') + `defined(${MACRO_NAME.exec(rest)?.[0] ?? '?'})`;
      dir = 'elif';
    }

    if ((dir === 'define' || dir === 'undef') && state.inactive) continue;

    if (dir === 'define') {
      const def = parseMacroDefinition(rest, file, tk.line, state.cond);
      if (def) define(def.name, def, tk.line);
      continue;
    }

    if (dir === 'undef') {
      const nm = MACRO_NAME.exec(rest);
      if (nm) define(nm[0], null, tk.line);
      continue;
    }

    if (dir === 'include' || (onInclude && dir === 'include_next')) {
      if (state.inactive) continue;
      const operand = onInclude && !/^[<"]/.test(rest)
        ? expandSeq(lex(rest, file).map(t => ({ ...t, line: tk.line })), macros).map(t => t.v).join('')
        : rest;
      const im = /^[<"]([^>"]+)[>"]/.exec(operand);
      if (im) {
        const entry = { file, target: im[1], line: tk.line };
        if (onInclude) entry.resolved = onInclude(entry, operand.startsWith('"'), dir === 'include_next',
          state.uncertain && (state.primary ? 'primary' : 'other')) ?? null;
        includes.push(entry);
      } else onUnresolvedInclude?.();
      continue;
    }

    if (dir === 'pragma' && rest === 'once' && !state.inactive && !state.uncertain) {
      onPragmaOnce?.();
      continue;
    }

    if (dir === 'ifdef' || dir === 'ifndef') {
      const nm = MACRO_NAME.exec(rest);
      const n = nm ? nm[0] : '?';
      const parentInactive = state.inactive;
      let condition = (dir === 'ifdef' ? '' : '!') + `defined(${n})`;
      if (tk === guard?.token) {
        const taken = !parentInactive && (!pruneInactive || !macros.get(n));
        frames.push({ parent: state, expr: null, inactive: !taken, definitelyTaken: taken });
        condition = null;
      } else if (pruneInactive) {
        const definition = nm ? macros.get(n, tk.line) : null;
        const uncertain = macros.isUnknown?.(n, tk.line) || (definition === undefined && !!hasUnresolvedIncludes?.());
        const defined = Boolean(definition);
        const taken = dir === 'ifdef' ? defined : !defined;
        frames.push({
          parent: state,
          expr: dir === 'ifdef' ? n : `!${n}`,
          inactive: parentInactive || (!uncertain && !taken),
          definitelyTaken: !parentInactive && !uncertain && taken,
          uncertain,
        });
      } else {
        const truth = verdict(dir, n, tk.line, state);
        frames.push({ parent: state, expr: dir === 'ifdef' ? n : `!${n}`, inactive: truth === false, definitelyTaken: truth === true });
      }
      enterBranch(frames.at(-1), condition, tk.line, true);
      continue;
    }
    if (dir === 'if') {
      const parentInactive = state.inactive;
      if (pruneInactive) {
        const decision = parentInactive ? 0 : evalPreprocExpr(rest, macros, tk.line, hasUnresolvedIncludes?.());
        frames.push({
          parent: state,
          expr: rest.replace(/\s+/g, ' '),
          inactive: decision === 0,
          definitelyTaken: decision !== undefined && decision !== 0,
          uncertain: decision === undefined,
        });
      } else {
        const truth = verdict(dir, rest, tk.line, state) ?? literalCondition(rest);
        frames.push({ parent: state, expr: rest.replace(/\s+/g, ' '), inactive: truth === false, definitelyTaken: truth === true });
      }
      enterBranch(frames.at(-1), rest, tk.line, true);
      continue;
    }
    if (dir === 'elif') {
      if (frames.length) {
        const frame = frames[frames.length - 1];
        const parentInactive = frame.parent.inactive;
        frame.expr = rest.replace(/\s+/g, ' ');
        if (pruneInactive) {
          if (parentInactive || frame.definitelyTaken) {
            frame.inactive = true;
          } else {
            const decision = evalPreprocExpr(rest, macros, tk.line, hasUnresolvedIncludes?.());
            frame.inactive = decision === 0;
            frame.definitelyTaken = decision !== undefined && decision !== 0;
            frame.uncertain ||= decision === undefined;
          }
        } else {
          const truth = frame.definitelyTaken ? false : verdict(dir, rest, tk.line, frame.parent) ?? literalCondition(rest);
          frame.inactive = truth === false;
          frame.definitelyTaken ||= truth === true;
        }
        enterBranch(frame, rest, tk.line);
      }
      continue;
    }
    if (dir === 'else') {
      if (frames.length) {
        const frame = frames[frames.length - 1];
        const parentInactive = frame.parent.inactive;
        const cur = frame.expr || '';
        // 只有 !X 整体取反才能去掉叹号：!A && B 的反面不是 A && B。
        frame.expr = /^![\w$]+$/.test(cur) ? cur.slice(1) : `!(${cur})`;
        frame.inactive = parentInactive || !!frame.definitelyTaken;
        enterBranch(frame, null, tk.line);
      }
      continue;
    }
    if (dir === 'endif') {
      if (frames.pop()) balancer.closeGroup();
      update();
      continue;
    }
  }

  if (expand) flush();
  return { tokens: balancer.finish(), includes };
}

function stringifyTokens(tokens) {
  return tokens.map((t) => t.v).join(' ');
}

const NO_ORIGINS = [];
const slots = new WeakMap();
/** 宏体每个 token 对应的形参下标（-1 为原文）；含 #、## 或可变参数的宏返回 null，走完整替换。 */
function parameterSlots(m) {
  let plan = slots.get(m);
  if (plan === undefined) {
    plan = m.variadic || m.body.some(t => t.v === '#' || t.v === '##') ? null
      : m.body.map(t => t.t === 'id' ? m.params.indexOf(t.v) : -1);
    slots.set(m, plan);
  }
  return plan;
}

/** args 是原始实参，只用于 # 和 ##；其余位置代入 fullArgs() 给出的已展开实参。 */
function substitute(m, args, siteTok, fullArgs = () => args) {
  const out = [];
  const body = m.body;
  const macroOrigins = [...(siteTok.macroOrigins || []), m.name];
  const { line, col, cond } = siteTok;
  const plan = parameterSlots(m);
  if (plan) {
    for (let i = 0; i < body.length; i++) {
      const tk = body[i];
      if (plan[i] < 0) {
        out.push({ t: tk.t, v: tk.v, s: tk.s, e: tk.e, line, col, cond, macroOrigins });
        continue;
      }
      const arg = fullArgs()[plan[i]] || [];
      for (let j = 0; j < arg.length; j++) {
        const t = arg[j];
        const isCallee = j === arg.length - 1 && t.t === 'id' && body[i + 1]?.v === '(' &&
          (j === 0 || arg[j - 1].v === '.' || arg[j - 1].v === '->');
        const origins = t.macroOrigins || NO_ORIGINS;
        out.push({ t: t.t, v: t.v, s: t.s, e: t.e, line, col, cond: cond ?? t.cond,
          macroOrigins: isCallee ? [...macroOrigins, ...origins] : origins });
      }
    }
    return out;
  }
  const vaTokens = (from = args) => {
    const rest = from.slice(m.params ? m.params.length : 0);
    const joined = [];
    for (let r = 0; r < rest.length; r++) {
      if (r > 0) joined.push({ t: 'op', v: ',', line: siteTok.line, col: siteTok.col, cond: siteTok.cond });
      for (const tok of rest[r]) joined.push(tok);
    }
    return joined;
  };
  const isVa = (name) => Boolean(m.variadic && name === (m.variadicName || '__VA_ARGS__'));
  let operandStart = 0;
  for (let i = 0; i < body.length; i++) {
    const tk = body[i];

    if (tk.v === '##' && body[i + 1]) {
      const right = body[i + 1];
      const variadic = isVa(right.v);
      const param = m.params.indexOf(right.v);
      let rightTokens = [right];
      if (variadic) rightTokens = vaTokens();
      else if (param >= 0) rightTokens = args[param] || [];
      let tail = 0;
      if (variadic && body[i - 1]?.v === ',') {
        // GNU 扩展仅对宏体中的字面逗号生效，显式传入空实参时保留逗号。
        if (args.length <= m.params.length) out.pop();
      } else if (rightTokens.length) {
        // 空左实参不产生 token，不能取走宏体中更早的标点。
        const left = out.length > operandStart ? out.pop() : null;
        const first = rightTokens[0];
        const value = (left?.v || '') + first.v;
        out.push({
          t: left ? (lex(value)[0]?.t || left.t) : first.t,
          v: value, line: siteTok.line, col: siteTok.col, cond: siteTok.cond, macroOrigins,
        });
        tail = 1;
      }
      for (let j = tail; j < rightTokens.length; j++) {
        const t = rightTokens[j];
        out.push({ ...t, line: siteTok.line, col: siteTok.col,
          cond: siteTok.cond ?? t.cond, macroOrigins: t.macroOrigins || [] });
      }
      i++;
      continue;
    }
    operandStart = out.length;
    if (tk.v === '#' && body[i + 1] && (m.params.includes(body[i + 1].v) || isVa(body[i + 1].v))) {
      const targetName = body[i + 1].v;
      const argToks = isVa(targetName) ? vaTokens() : (args[m.params.indexOf(targetName)] || []);
      out.push({
        t: 'str',
        v: `"${stringifyTokens(argToks)}"`,
        line: siteTok.line,
        col: siteTok.col,
        cond: siteTok.cond,
        macroOrigins,
      });
      i++;
      continue;
    }

    if (isVa(tk.v)) {
      for (const t of vaTokens(body[i + 1]?.v === '##' ? args : fullArgs())) {
        out.push({
          ...t,
          line: siteTok.line,
          col: siteTok.col,
          cond: siteTok.cond ?? t.cond,
          macroOrigins: [...macroOrigins, ...(t.macroOrigins || [])],
        });
      }
      continue;
    }

    const pidx = m.params ? m.params.indexOf(tk.v) : -1;
    if (pidx >= 0) {
      const a = (body[i + 1]?.v === '##' ? args : fullArgs())[pidx] || [];
      for (let j = 0; j < a.length; j++) {
        const t = a[j];
        const isCallee = body[i + 1]?.v === '(' && j === a.length - 1 && t.t === 'id' &&
          (a.length === 1 || ['.', '->'].includes(a[j - 1]?.v));
        out.push({ ...t, line: siteTok.line, col: siteTok.col, cond: siteTok.cond ?? t.cond,
          macroOrigins: isCallee ? [...macroOrigins, ...(t.macroOrigins || [])] : t.macroOrigins || [] });
      }
      continue;
    }
    out.push({ ...tk, line: siteTok.line, col: siteTok.col, cond: siteTok.cond ?? tk.cond, macroOrigins });
  }
  return out;
}

// 展开结果可能有几十万个 token，push(...list) 会超出调用栈。
const append = (out, list) => { for (const token of list) out.push(token); };

// 宏可以层层自我复制，十几行就能展开出上亿个 token。一次使用超出预算的宏此后不再展开。
// 按处理过的 token 数计，正常的大型宏表用不到十分之一。
// 按宏作用域（即按文件）记，否则一个文件的结果取决于同一线程先处理过哪些文件，增量解析就会与从头解析不同。
const MAX_EXPANDED = 500000;
const runaway = new WeakMap();
let expandedTokens = 0;

/**
 * 递归展开 token 序列中的所有宏调用
 * onExpand 接收实际展开的定义和本次调用的首尾 token，供调用方映射源码。
 */
export function expandSeq(tokens, macros, depth = 0, seen = new Set(), onExpand) {
  if (depth === 0) expandedTokens = 0;
  else if (depth > 12 || (expandedTokens += tokens.length) > MAX_EXPANDED) return tokens.slice();
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    const m = tk.t === 'id' ? macros.get(tk.v, tk.line) : undefined;
    if (depth === 0) expandedTokens = 0;
    // 不太可能编译的宏若会带出调用，要等知道工程里有没有同名函数或对象再决定，见 scanCalls。
    if (!m || seen.has(tk.v) || runaway.get(macros)?.has(m) || tk.macroOrigins?.includes(tk.v) || (m.params !== null && tokens[i + 1]?.v !== '(') ||
        (m.tentative && (tokens[i + 1]?.v === '(' || m.body.some(t => t.v === '(')))) {
      out.push(tk);
      continue;
    }
    let body;
    if (m.params === null) {
      onExpand?.(m, tk, tk);
      body = m.body.map(b => ({
        ...b, line: tk.line, col: tk.col, cond: tk.cond ?? b.cond,
        macroOrigins: [...(tk.macroOrigins || []), m.name],
      }));
    } else {
      const [args, next] = collectArgs(tokens, i + 1);
      onExpand?.(m, tk, tokens[next - 1]);
      // 实参先各自完整展开再代入：ALIGN(ALIGN(x)) 的内层不受外层正在展开的限制。
      let full;
      body = substitute(m, args, tk, () => full ??= args.map(arg => arg.some(t => t.t === 'id')
        ? expandSeq(arg, macros, depth + 1, seen, onExpand) : arg));
      i = next - 1;
    }
    expandedTokens += body.length;
    const nextSeen = new Set(seen).add(tk.v);
    let expanded = expandSeq(body, macros, depth + 1, nextSeen, onExpand);
    // 替换结果末尾的函数式宏可以使用原序列中紧跟的实参，例如 MAKE -> MATRIX。
    while (tokens[i + 1]?.v === '(') {
      const tail = expanded.at(-1);
      const fn = tail?.t === 'id' && macros.get(tail.v, tail.line);
      if (!fn?.params || fn.tentative || nextSeen.has(tail.v) || tail.macroOrigins?.includes(tail.v)) break;
      const [args, next] = collectArgs(tokens, i + 1);
      onExpand?.(fn, tail, tokens[next - 1]);
      append(out, expanded.slice(0, -1));
      nextSeen.add(tail.v);
      expanded = expandSeq(substitute(fn, args, tail), macros, depth + 1, nextSeen, onExpand);
      i = next - 1;
    }
    append(out, expanded);
    if (depth === 0 && expandedTokens > MAX_EXPANDED) {
      if (!runaway.has(macros)) runaway.set(macros, new WeakSet());
      runaway.get(macros).add(m);
    }
  }
  return out;
}
