/**
 * 函数定义头识别
 * 从 '{' 往回看，找到函数名和真正的形参列表。预处理阶段用它给条件分支配平、给坏函数断尾，
 * 提取阶段用它生成函数清单，两边必须是同一套规则。
 */

/** 函数声明/定义前后的注解关键字：void f(void) __attribute__((noreturn)) { } */
export const ANNOTATIONS = new Set([
  '__attribute__', '__attribute', '_attribute', '__declspec', '__asm', '__asm__', 'asm', '_Pragma', '__pragma',
  'alignas', '_Alignas', 'noexcept', 'throw', 'requires', '__section', '__align',
]);

/** 后面跟括号也不是函数名的词。 */
const NOT_NAME = new Set([
  'if', 'for', 'while', 'switch', 'do', 'return', 'sizeof', 'else', 'case', 'default', 'goto', 'break', 'continue',
  'catch', 'typeof', '__typeof__', '__typeof', 'decltype', '_Generic', '_Static_assert', 'static_assert', 'defined',
  'void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', 'const', 'volatile', '_Bool',
  'struct', 'union', 'enum', 'class', 'typedef', 'static', 'extern', 'inline', 'register', 'auto', ...ANNOTATIONS,
]);

/** 紧贴在函数名前就说明不是定义：else FOREACH(i) {、struct PACKED(4) S {。 */
const NOT_TYPE = new Set([
  'else', 'do', 'return', 'case', 'goto', 'default', 'new', 'delete', 'throw', 'sizeof', 'if', 'while', 'for', 'switch',
  'struct', 'union', 'enum', 'class', 'namespace', 'co_return', 'co_await', 'co_yield',
]);
const NOT_TRAILING = new Set([...NOT_TYPE, 'typedef', 'extern', 'static', 'template', 'operator']);
const STORAGE = /^(?:static|extern|inline|register|_*(?:STATIC|EXTERN|LOCAL|PRIVATE|INLINE|FORCEINLINE|forceinline|inline)(?:_?(?:FORCE)?_?INLINE)?_*)$/;
const TYPE_KEYWORDS = new Set(['void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', '_Bool', 'bool']);

/** AUTOSAR 编译器抽象层：FUNC(void, CODE) Name(void)。工程里常缺 Compiler.h，不能依赖宏定义。 */
const TYPE_MACROS = new Set(['FUNC', 'FUNC_P2CONST', 'FUNC_P2VAR', 'P2FUNC', 'P2VAR', 'P2CONST', 'CONSTP2VAR', 'CONSTP2CONST',
  'CONSTP2FUNC', 'VAR', 'CONST', 'AUTOSAR_FUNC', 'TASK_FUNC', 'interrupt', '__interrupt', 'typeof', '__typeof__', 'decltype', 'TSRAM', 'TROM']);
export const macroLike = name => /^_*[A-Z][A-Z0-9_]*$/.test(name) || name.startsWith('__');
const boundary = t => !t || t.v === ';' || t.v === '{' || t.v === '}' || t.v === ':';

/** 从右括号反向找到成对的左括号。残缺代码里可能根本没有左括号，回溯长度必须有上限。 */
export function matchOpenBack(tokens, closeIdx) {
  const close = tokens[closeIdx].v;
  const open = close === ']' ? '[' : close === '}' ? '{' : '(';
  let depth = 0;
  for (let i = closeIdx, stop = Math.max(0, closeIdx - 50000); i >= stop; i--) {
    if (tokens[i].v === close) depth++;
    else if (tokens[i].v === open && --depth === 0) return i;
  }
  return -1;
}

/** 若 idx 处的 ')' 是 __attribute__((..)) / __declspec(..) 这类注解块的右括号，返回注解关键字下标 */
export function annotationStartAt(tokens, idx) {
  if (idx < 0 || tokens[idx]?.v !== ')') return -1;
  const open = matchOpenBack(tokens, idx);
  if (open < 1) return -1;
  const kw = tokens[open - 1];
  return kw.t === 'id' && ANNOTATIONS.has(kw.v) ? open - 1 : -1;
}

/** 反向跳过模板实参 <...>；遇到语句边界说明只是大于号。 */
function templateStart(tokens, idx) {
  let depth = 0;
  for (let i = idx; i >= 0 && i > idx - 200; i--) {
    const v = tokens[i].v;
    if (v === '>') depth++;
    else if (v === '>>') depth += 2;
    else if (v === '<') { if (--depth === 0) return i; }
    else if (v === '<<') depth -= 2;
    else if (v === ')') i = matchOpenBack(tokens, i);
    else if (v === ';' || v === '{' || v === '}' || v === '(') return -1;
  }
  return -1;
}

/** 名字左侧的 A::B<T>:: 限定，返回 { from, scope }。 */
export function qualifierBefore(tokens, idx) {
  const parts = [];
  let from = idx;
  while (tokens[from - 1]?.v === '::') {
    let k = from - 2;
    if (['>', '>>'].includes(tokens[k]?.v)) k = templateStart(tokens, k) - 1;
    if (tokens[k]?.t !== 'id' || NOT_TYPE.has(tokens[k].v)) { from--; break; }
    parts.unshift(tokens[k].v);
    from = k;
  }
  return { from, scope: parts.join('::') };
}

/** C++ 构造函数的成员初始化列表 : a(1), b{2}，返回冒号前一位；不是初始化列表返回 -1。 */
function initListStart(tokens, idx) {
  for (let p = idx; p > 1;) {
    if (tokens[p].v === '...') p--;
    if (tokens[p]?.v !== ')' && tokens[p]?.v !== '}') return -1;
    let k = matchOpenBack(tokens, p) - 1;
    if (['>', '>>'].includes(tokens[k]?.v)) k = templateStart(tokens, k) - 1;
    if (tokens[k]?.t !== 'id') return -1;
    k = qualifierBefore(tokens, k).from - 1;
    // public: X(int) {} 的冒号前是访问说明符，不是构造函数的形参表。
    if (tokens[k]?.v === ':') return tokens[k - 1]?.v === ')' || tokens[k - 1]?.v === 'noexcept' ? k - 1 : -1;
    if (tokens[k]?.v !== ',') return -1;
    p = k - 1;
  }
  return -1;
}

/**
 * 声明符 [lo, hi] 里的函数名和它自己的形参列表。
 * (name)、*name(args)、(*name(args))(ret-args) 都算函数；(*name) 是函数指针变量。
 */
function declaratorFunction(tokens, lo, hi, params = null) {
  let pointer = false;
  while (lo <= hi && (tokens[lo].v === '*' || (tokens[lo].t === 'id' && lo < hi && tokens[lo + 1].v !== '('))) {
    if (tokens[lo].v === '*') pointer = true;
    lo++;
  }
  if (lo > hi) return null;
  if (tokens[hi].t === 'id') return lo === hi && !pointer && params ? { name: hi, ...params } : null;
  if (tokens[hi].v !== ')') return null;
  const open = matchOpenBack(tokens, hi);
  if (open < lo) return null;
  const own = { open, close: hi };
  if (open === lo) return declaratorFunction(tokens, lo + 1, hi - 1, params);
  if (tokens[open - 1].t === 'id') return open - 1 === lo ? { name: lo, ...own } : null;
  return tokens[open - 1].v === ')' ? declaratorFunction(tokens, lo, open - 1, own) : null;
}

/** operator+ / operator[] / operator() / operator bool：返回 operator 的下标，否则 -1。 */
function operatorBefore(tokens, open) {
  for (let k = open - 2; k >= 0 && k > open - 6; k--) {
    if (tokens[k].v !== 'operator') continue;
    const symbol = tokens.slice(k + 1, open);
    const text = symbol.map(t => t.v).join('');
    return /^(?:\[\]|\(\)|(?:new|delete)(?:\[\])?|[^\s\w()[\]{};]+)$/.test(text) ||
      symbol.every(t => t.t === 'id' || t.v === '*' || t.v === '&' || t.v === '::') ? k : -1;
  }
  return -1;
}

/** 形参写成了声明（带类型），而不是宏实参或老式定义里的裸名字。 */
export function declaresParams(tokens, open, close) {
  if (close === open + 1) return false;
  if (close === open + 2 && tokens[open + 1]) return TYPE_KEYWORDS.has(tokens[open + 1].v) || tokens[open + 1].v === '...';
  let words = 0;
  for (let k = open + 1; k < close && k < tokens.length; k++) {
    const t = tokens[k];
    if (t.v === ',') words = 0;
    else if (t.v === '*' || (t.t === 'id' && ++words > 1)) return true;
    else if (t.v === '(' || t.v === '.' || t.v === '->') return false;
  }
  return false;
}

/**
 * 老式（K&R）定义：int add(a, b) int a; char *b; { }
 * 返回形参列表右括号下标。声明的名字必须都出现在形参表里，不会把普通语句当成函数头。
 */
function knrClose(tokens, end) {
  for (let k = end - 1; k > 0 && k > end - 400; k--) {
    const v = tokens[k].v;
    if (v === '{' || v === '}' || v === '=') return -1;
    if (v !== ')') continue;
    const open = matchOpenBack(tokens, k);
    if (open < 1) return -1;
    if (tokens[open - 1].t === 'id' && !NOT_NAME.has(tokens[open - 1].v) && tokens[k + 1]?.t === 'id') {
      const names = new Set();
      let plain = true;
      for (let j = open + 1; j < k && plain; j++) {
        if ((j - open) % 2) { plain = tokens[j].t === 'id'; names.add(tokens[j].v); } else plain = tokens[j].v === ',';
      }
      if (plain && names.size) {
        let last = null, depth = 0;
        for (let j = k + 1; j < end; j++) {
          const t = tokens[j];
          if (t.v === '(' || t.v === '[') depth++;
          else if (t.v === ')' || t.v === ']') depth--;
          else if (t.t === 'id' && (!depth || tokens[j - 1].v === '*')) last = t.v;
          if ((t.v === ';' || t.v === ',') && !depth) {
            if (!names.has(last)) return -1;
            last = null;
          }
        }
        return k;
      }
    }
    k = open;
  }
  return -1;
}

/**
 * 识别结束于 end（不含，通常就是 '{' 的下标）的函数头
 * @returns {null|{nameTok, name, scope, open, close, start, typed, macroTyped, knr, alt}}
 *   typed 为假表示函数名前没有真正的类型（隐式 int、构造函数或宏包装），由调用方决定是否采信；
 *   macroTyped 表示类型写成了 FUNC(void, CODE) 这样的宏；
 *   alt 是同一函数体在另一条 #if 分支里的函数头。
 */
export function functionHeader(tokens, end) {
  let p = end - 1;
  let knr = false;
  if (tokens[p]?.v === ';') {
    p = knrClose(tokens, end);
    if (p < 0) return null;
    knr = true;
  }
  for (let budget = 40; ; budget--) {
    const t = tokens[p];
    if (!t || !budget) return null;
    if (t.v === ')' || t.v === '}') {
      const init = initListStart(tokens, p);
      if (init >= 0) { p = init; continue; }
      if (t.v === '}') return null;
      const kw = annotationStartAt(tokens, p);
      if (kw < 0) break;
      p = kw - 1;
    } else if (t.v === ']') p = matchOpenBack(tokens, p) - 1;
    // void isr(void) interrupt 5 using 1 {、auto f() const -> T<int> & {
    else if (t.t === 'num' || (t.t === 'id' && !NOT_TRAILING.has(t.v)) ||
        ['->', '::', '&', '&&', '*', '<', '>'].includes(t.v)) p--;
    else return null;
  }
  let close = p, open = matchOpenBack(tokens, p);
  if (open < 1) return null;

  // X(...) Y(...) {：X 是返回类型宏还是函数名，看哪一个更像宏。
  if (tokens[open - 1].t === 'id' && tokens[open - 2]?.v === ')') {
    const before = matchOpenBack(tokens, open - 2);
    const inner = tokens[open - 1].v, outer = tokens[before - 1];
    if (before > 0 && outer.t === 'id' && !TYPE_MACROS.has(outer.v) && !NOT_NAME.has(outer.v) && macroLike(inner) &&
        (!macroLike(outer.v) || TYPE_KEYWORDS.has(tokens[before - 2]?.v) || tokens[before - 2]?.v === '*')) {
      close = open - 2;
      open = before;
    }
  }

  let nameIdx = open - 1;
  let name;
  let from;
  const operator = operatorBefore(tokens, open);
  if (operator >= 0) {
    nameIdx = operator;
  } else if (tokens[p + 1]?.v === '[' && NOT_NAME.has(tokens[nameIdx].v) && tokens[open + 1].v === '*') {
    // 返回数组指针：int (*row(void))[3] {
    const fn = declaratorFunction(tokens, open + 1, close - 1);
    if (!fn) return null;
    from = open;
    ({ name: nameIdx, open, close } = fn);
  } else if (tokens[nameIdx].v === ')') {
    const lo = matchOpenBack(tokens, nameIdx);
    const fn = lo < 0 ? null : declaratorFunction(tokens, lo + 1, nameIdx - 1, { open, close });
    if (!fn) return null;
    ({ name: nameIdx, open, close } = fn);
    from = lo;
  }
  if (operator >= 0) {
    name = tokens.slice(nameIdx, open).map(t => t.v).join(tokens[nameIdx + 1].t === 'id' ? ' ' : '');
  } else {
    if (tokens[nameIdx].t !== 'id' || NOT_NAME.has(tokens[nameIdx].v)) return null;
    name = tokens[nameIdx].v;
  }
  const nameTok = tokens[nameIdx];
  from ??= nameIdx;
  if (tokens[from - 1]?.v === '~') { from--; name = '~' + name; }
  const { from: head, scope } = qualifierBefore(tokens, from);

  // 名字前面必须像类型，排除 a = foo() { 这类；名字与类型之间可能夹着指针和注解块。
  let j = head - 1;
  for (;;) {
    if (['*', '&', '&&', 'const', 'volatile'].includes(tokens[j]?.v)) { j--; continue; }
    const kw = annotationStartAt(tokens, j);
    if (kw < 0) break;
    j = kw - 1;
  }
  // 只有 static / inline 之类的修饰词不算类型：static portTASK_FUNCTION(a, b) {。
  let k = j;
  while (tokens[k]?.t === 'id' && STORAGE.test(tokens[k].v)) k--;
  const typed = !boundary(tokens[k]) && tokens[k].v !== ')';
  const type = tokens[j];
  if (boundary(type)) { /* 隐式 int、构造函数或宏 */ }
  else if (type.v === ')') {
    const lo = matchOpenBack(tokens, j);
    const kw = tokens[lo - 1];
    if (lo < 1 || kw.t !== 'id' || (NOT_NAME.has(kw.v) && !TYPE_MACROS.has(kw.v))) return null;
  } else if (type.t === 'id' ? NOT_TYPE.has(type.v) : ![']', '>', '>>'].includes(type.v)) return null;

  // 语句起点。相邻的另一个完整函数头来自 #if / #else 的另一条分支，留作别名而不是并进来。
  let start = head, alt = null;
  for (k = head - 1; k >= 0 && k > head - 200 && !boundary(tokens[k]); k--) {
    if (tokens[k].v === ')' || tokens[k].v === ']') {
      if (tokens[k].v === ')' && tokens[k].cond !== nameTok.cond) {
        const other = functionHeader(tokens, k + 1);
        if (other?.typed || other?.macroTyped) { alt = other; break; }
      }
      k = matchOpenBack(tokens, k);
      if (k < 0) break;
    } else if (tokens[k].v === '>' || tokens[k].v === '>>') {
      k = templateStart(tokens, k);
      if (k < 0) break;
    } else if (tokens[k].t === 'punct' && !['*', '&', '&&', '::', '@'].includes(tokens[k].v)) break;
    start = k;
  }
  return { nameTok, name, scope, open, close, start, typed, macroTyped: type?.v === ')', knr, alt };
}
