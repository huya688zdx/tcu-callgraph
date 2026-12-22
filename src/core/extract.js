/**
 * 调用关系提取
 * 1) 识别函数定义（含 static / 返回类型 / 参数）
 * 2) 识别函数指针初始化表（静态可解析的间接调用）
 * 3) 扫描函数体，把宏展开后的调用算进图里
 */

import { ANNOTATIONS, annotationStartAt, declaresParams, functionHeader, macroLike, matchOpenBack, qualifierBefore } from './function-header.js';
import { isUnlikelyBody } from './branches.js';
import { evaluationRanks } from './call-sequence.js';
import { collectArgs, lex, makeToken } from './lexer.js';
import { expandSeq } from './preproc.js';
import { HDR_EXT } from './source-files.js';

// 语法关键字和编译期运算符，后面跟括号也不是函数调用。
const KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'return',
  'break', 'continue', 'goto', 'sizeof', 'typedef', 'struct', 'union', 'enum',
  'static', 'extern', 'const', 'volatile', 'register', 'inline', 'void', 'char',
  'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', 'auto',
  'restrict', '_Bool', '_Complex', '_Atomic', '_Generic', '_Static_assert', 'static_assert', '_Alignof', 'alignof',
  '__alignof__', '__alignof', '_Alignas', 'alignas', 'typeof', '__typeof__', '__typeof', 'offsetof', '__builtin_offsetof',
  '__extension__', '__inline', '__inline__', '__volatile__', '__restrict', '__restrict__', '__const', '_Noreturn', '_Thread_local',
  '_Pragma', '__pragma', 'asm', '__asm', '__asm__', '_asm',
]);

const TYPE_WORDS = new Set([
  'void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed',
  'unsigned', 'const', 'volatile', 'struct', 'union', 'enum', 'static',
  'extern', 'register', 'inline', 'auto', 'restrict', '_Bool',
]);

const CONTROL = new Set(['if', 'for', 'while', 'switch', 'do', 'return', 'sizeof', 'else']);

/** 从 openIdx 处的 '{' 找到匹配的 '}' */
export function matchBrace(tokens, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    if (tokens[i].v === '{') depth++;
    else if (tokens[i].v === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

/** openIdx 处圆括号的闭合位置之后一位；未闭合时为末尾。 */
function afterParens(tokens, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const { v } = tokens[i];
    if (v === '(' || v === '[' || v === '{') depth++;
    else if ((v === ')' || v === ']' || v === '}') && --depth === 0) return i + 1;
  }
  return tokens.length;
}

/** 返回一条完整 C 语句后的下标，包括复合语句、else 分支和 do-while 尾部。用显式栈，嵌套层数不受调用栈限制。 */
export function statementEnd(tokens, i, end = tokens.length) {
  const outer = [];
  for (;;) {
    const op = tokens[i]?.v;
    if (['if', 'for', 'while', 'switch'].includes(op) && tokens[i + 1]?.v === '(') {
      outer.push(op);
      i = afterParens(tokens, i + 1);
      continue;
    }
    if (op === 'do') { outer.push(op); i++; continue; }
    if (op === '{') i = matchBrace(tokens, i) + 1;
    else {
      while (i < end && tokens[i].v !== ';') i++;
      i = Math.min(i + 1, end);
    }
    let open = false;
    while (outer.length && !open) {
      const kind = outer.pop();
      if (kind === 'if' && tokens[i]?.v === 'else') { i++; outer.push('else'); open = true; }
      else if (kind === 'do' && tokens[i]?.v === 'while' && tokens[i + 1]?.v === '(') i = Math.min(end, afterParens(tokens, i + 1) + 1);
    }
    if (!open) return i;
  }
}

/** 从一段参数 token 里取参数名，追加进 names（重名只留一个） */
function pushParamName(names, toks) {
  if (!toks.length) return;
  const name = declarationName(toks)?.v;
  if (!name) {
    names.push('_');
    return;
  }
  if (!names.includes(name)) names.push(name);
}

/** 形参名。老式定义的类型写在右括号后面，只补形参表里没有的名字。 */
function parameterNames(tokens, header, brace) {
  const params = [];
  const inner = tokens.slice(header.open + 1, header.close);
  if (inner.length && !(inner.length === 1 && inner[0].v === 'void')) {
    for (const part of splitAtTopLevel(inner)) pushParamName(params, part);
  }
  if (header.knr) for (const part of splitAtTopLevel(tokens.slice(header.close + 1, brace), ';')) pushParamName(params, part);
  return params;
}

// 工程没有带上编译器抽象头文件时，仍要认出 STATIC / LOCAL_INLINE 这类内部链接宏。
const STATIC_WORD = /^(?:static|_*(?:STATIC|LOCAL|PRIVATE)(?:_?(?:FORCE)?_?INLINE)?_*)$/;
const INTERRUPT_WORD = /^(?:_*interrupt_*|_*irq_*|_*isr_*|INTERRUPT|IRQ|OSAL_IRQ_HANDLER|CH_IRQ_HANDLER|INTERRUPT_HANDLER(?:_TRAP)?)$/;

/** 返回宏包住的定义名：INTERRUPT_HANDLER(TIM4_IRQHandler, 23) {、TEST(Suite, Case) {。 */
function wrappedName(tokens, { open, close, nameTok }) {
  const args = splitAtTopLevel(tokens.slice(open + 1, close));
  if (!args.length || args[0].length !== 1 || args[0][0].t !== 'id' || declaresParams(tokens, open, close)) return null;
  if (!/^_*[A-Z][A-Z0-9_]*$/.test(nameTok.v)) return null;
  const [first, second] = args;
  if (/^(?:TYPED_)?TEST(?:_[FPG])?$/.test(nameTok.v) && second?.length === 1) {
    return { token: first[0], name: `${first[0].v}_${second[0].v}` };
  }
  return { token: first[0], name: first[0].v };
}

/**
 * 识别函数定义
 * 支持：普通定义、注解、K&R 老式定义、返回函数指针、AUTOSAR FUNC、宏包装的定义、C++ 成员函数，
 * 以及 #if / #else 各写一个函数头、共用同一个函数体。
 * @returns {Array<{name,line,endLine,params,isStatic,cond,bodyStart,bodyEnd}>}
 */
export function findFunctions(tokens, file) {
  const fns = [];
  // 类和命名空间之外的花括号（初始化列表、枚举）里没有函数；类体内的函数要带上类名。
  const classes = [];
  const isHeader = HDR_EXT.test(file);
  for (let i = 0; i < tokens.length; i++) {
    while (classes.length && classes.at(-1).end < i) classes.pop();
    if (tokens[i].v !== '{') continue;
    if (['=', ',', '(', '[', 'return'].includes(tokens[i - 1]?.v)) {
      i = matchBrace(tokens, i);
      continue;
    }
    const header = i > 0 ? functionHeader(tokens, i) : null;
    const definitions = [];
    for (let h = header; h; h = h.alt) {
      const owner = [...classes.map(c => c.name).filter(Boolean), ...(h.scope ? [h.scope] : [])].join('::');
      let token = h.nameTok, name = h.name;
      // } END_TEST START_TEST(next) {：前一个定义的收尾宏不是返回类型。
      const types = tokens.slice(h.start, tokens.indexOf(token, h.start));
      if (!h.typed || (types.every(t => t.t === 'id' && macroLike(t.v)) && wrappedName(tokens, h))) {
        const constructor = owner.split('::').at(-1) === name.replace('~', '') || h.scope || name.startsWith('operator');
        const wrapped = constructor ? null : wrappedName(tokens, h);
        // 类体里的无类型函数头只可能是构造函数；块注释宏、标签一类写法不算定义。
        if (wrapped) ({ token, name } = wrapped);
        else if (!constructor && classes.length && !h.macroTyped) continue;
      }
      definitions.unshift({ header: h, token, name: owner ? owner + '::' + name : name });
    }
    if (!definitions.length) {
      const owner = recordName(tokens, i);
      if (owner !== null) classes.push({ name: owner, end: matchBrace(tokens, i) });
      continue;
    }

    const close = matchBrace(tokens, i);
    const seen = new Set();
    for (const { header: h, token, name } of definitions) {
      if (seen.has(name)) continue;
      seen.add(name);
      const words = tokens.slice(h.start, tokens.indexOf(token, h.start)).map(t => t.v);
      const interrupt = words.some(v => INTERRUPT_WORD.test(v)) ||
        tokens.slice(h.close + 1, i).some(t => t.t === 'id' && INTERRUPT_WORD.test(t.v));
      fns.push({
        name,
        file,
        line: token.line,
        endLine: tokens[close] ? tokens[close].line : token.line,
        params: token === h.nameTok ? parameterNames(tokens, h, i) : [],
        // 头文件里的内联宏不改变可见性判断，头文件函数本来就要经包含关系才可见。
        isStatic: words.includes('static') || (!isHeader && words.some(v => STATIC_WORD.test(v))),
        cond: token.cond,
        bodyStart: i,
        bodyEnd: close,
        ...(interrupt && { isrDeclaration: true }),
      });
    }
    i = close;
  }
  return preferCompiled(fns, tokens);
}

/** 同名函数按 #if 分支写了几份时，把看起来会编译的那份排在前面，调用方只取第一份。 */
function preferCompiled(fns, tokens) {
  const first = new Map();
  fns.forEach((fn, i) => {
    if (!first.has(fn.name)) { first.set(fn.name, i); return; }
    const at = first.get(fn.name);
    if (isUnlikelyBody(tokens[fns[at].bodyStart]) && !isUnlikelyBody(tokens[fn.bodyStart])) [fns[at], fns[i]] = [fn, fns[at]];
  });
  return fns;
}

/** '{' 若开始 C++ 类或带函数的结构体，返回其名字（匿名为 ''），否则返回 null。 */
function recordName(tokens, brace) {
  for (let k = brace - 1; k >= 0 && k > brace - 60; k--) {
    const { v, t } = tokens[k];
    if (['class', 'struct', 'union'].includes(v)) {
      let name = '';
      for (let j = k + 1; j < brace && tokens[j].v !== ':'; j++) {
        if (tokens[j].v === '<') break;
        if (tokens[j].t === 'id' && tokens[j].v !== 'final' && tokens[j + 1]?.v !== '(') name = tokens[j].v;
      }
      if (name) return name;
      const after = tokens[matchBrace(tokens, brace) + 1];
      return after?.t === 'id' ? after.v : '';
    }
    if (v === ';' || v === '{' || v === '}' || v === '=' || v === 'enum' || (t === 'str')) return null;
  }
  return null;
}

const NON_FN_IDENTS = new Set(['NULL', 'nullptr', 'true', 'false', 'TRUE', 'FALSE', 'STD_ON', 'STD_OFF', 'E_OK', 'E_NOT_OK']);

/** 仅移除包住整个表达式的括号，保留强制转换、实参列表等内部结构。 */
function stripOuterParens(tokens) {
  let start = 0, end = tokens.length - 1;
  if (tokens[0]?.v !== '(' || tokens[end]?.v !== ')') return tokens;
  const closeOf = matchParens(tokens);
  while (start < end && closeOf[start] === end) { start++; end--; }
  return start ? tokens.slice(start, end + 1) : tokens;
}

/** 剥除取址、解引用和类型转换，复杂表达式返回 null。 */
function simpleInitializerOperand(tokens) {
  let value = stripOuterParens(tokens);
  while (value.length > 1) {
    if (value[0].v === '&' || value[0].v === '*') {
      value = stripOuterParens(value.slice(1));
      continue;
    }
    if (value[0].v !== '(') return null;
    const [args, next] = collectArgs(value, 0);
    const type = args?.[0];
    if (args?.length !== 1 || type[0]?.t !== 'id' || next >= value.length) return null;
    // (factory)(arg) 也可能是实际调用；仅对能辨明的类型跳过这种前缀。
    if (value[next].v === '(' && !TYPE_WORDS.has(type[0].v) && !type.some(t => t.v === '*')) return null;
    value = stripOuterParens(value.slice(next));
  }
  return value[0] ?? null;
}

/** 切分顶层初始化项或成员声明，保留内部括号中的分隔符。 */
function splitAtTopLevel(tokens, separator = ',') {
  const items = [];
  let cur = [];
  let depth = 0;
  for (const tk of tokens) {
    if (tk.v === '(' || tk.v === '{' || tk.v === '[') depth++;
    else if (tk.v === ')' || tk.v === '}' || tk.v === ']') depth--;
    if (tk.v === separator && depth === 0) {
      if (cur.length) items.push(cur);
      cur = [];
      continue;
    }
    cur.push(tk);
  }
  if (cur.length) items.push(cur);
  return items;
}

const standardTypeNames = new Set([
  'bool', 'size_t', 'ptrdiff_t', 'max_align_t', 'wchar_t', 'wint_t', 'char8_t', 'char16_t', 'char32_t',
  'intptr_t', 'uintptr_t', 'intmax_t', 'uintmax_t', 'time_t', 'clock_t', 'sig_atomic_t', 'va_list',
]);

function isStandardTypeName(name) {
  return standardTypeNames.has(name) || /^u?int(?:_least|_fast)?(?:8|16|32|64)_t$/.test(name);
}

/** 记录函数原型，以及分派表初始化、对象声明、函数指针声明和局部对象绑定。 */
export function collectDispatchDeclarations(tokens, dispatchScopes, record, macros, enumValues = null) {
  const scopes = [{ end: null, trackObjects: false }];
  const extractDeclaratorMeta = (declarator, eqPart, scope, fileScope, prefixEndTokens) => {
    const name = declarationName(declarator);
    if (!name) return null;
    const nameIdx = declarator.indexOf(name);
    const isFunctionDecl = declarator[nameIdx + 1]?.v === '(' && !pointerBefore(declarator, nameIdx);
    const isFnPtr = !isFunctionDecl && declarator[nameIdx - 1]?.v === '*' &&
      declarator.slice(0, nameIdx).some((t, idx) => t.v === '(' && declarator[idx + 1]?.v === '*');
    const prefixLimit = isFnPtr ? declarator.findIndex((t, idx) => t.v === '(' && declarator[idx + 1]?.v === '*') : nameIdx;
    const prefix = declarator.slice(0, Math.max(0, prefixLimit));
    const recordType = declarationType(prefix);
    let j = nameIdx + 1;
    const extents = [];
    while (declarator[j]?.v === '[') {
      const s = j + 1;
      let d = 1;
      for (j++; j < declarator.length && d; j++) {
        if (declarator[j].v === '[') d++;
        if (declarator[j].v === ']') d--;
      }
      extents.push(parseConstIndex(declarator.slice(s, j - 1), macros, enumValues));
    }
    const isPointer = pointerBefore(declarator, nameIdx);
    const isStatic = (prefixEndTokens || declarator).some(t => t.v === 'static' || t.v === 'STATIC');
    const isConst = (prefixEndTokens || declarator).some(t => t.v === 'const' || t.v === 'CONST');
    const isExtern = (prefixEndTokens || declarator).some(t => t.v === 'extern');
    return {
      name,
      isFunction: isFunctionDecl,
      isFnPtr,
      pointer: isPointer,
      recordType,
      extents,
      isStatic,
      isConst,
      isExtern,
      scope,
      fileScope,
    };
  };
  const recordStatement = (statement, scope, fileScope) => {
    const [first, second] = statement;
    const typePrefix = first?.t === 'id' && (TYPE_WORDS.has(first.v) || (!KEYWORDS.has(first.v) &&
      (second?.t === 'id' || second?.v === '*')));
    if (!typePrefix) return;
    // 在块内，T *obj 同时也可能是乘法，等包含的头文件收齐后再确认 T 是否为类型。
    const typeToCheck = !fileScope && second?.v === '*' && !TYPE_WORDS.has(first.v) && !isStandardTypeName(first.v) ? first : null;
    const parts = splitAtTopLevel(statement);
    const firstDecl = parts[0] || [];
    const firstEq = firstDecl.findIndex(t => t.v === '=');
    const firstHead = firstEq < 0 ? firstDecl : firstDecl.slice(0, firstEq);
    const sharedPrefix = firstHead.slice(0, Math.max(0, firstHead.indexOf(declarationName(firstHead))));
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi];
      const eq = part.findIndex(t => t.v === '=');
      const declarator = eq < 0 ? part : part.slice(0, eq);
      const fullDeclarator = pi === 0 ? declarator : [...sharedPrefix, ...declarator];
      const meta = extractDeclaratorMeta(fullDeclarator, part, scope, fileScope, firstHead);
      if (!meta || meta.name === first) continue;
      if (meta.isFunction || scope.trackObjects || fileScope) {
        const rhsSlice = eq >= 0 ? part.slice(eq + 1) : null;
        const braceInit = rhsSlice?.[0]?.v === '{';
        const alias = (scope.trackObjects || fileScope) && !braceInit && rhsSlice && meta.pointer
          ? aliasReference(rhsSlice, macros, enumValues) : null;
        const rhsInit = (scope.trackObjects || fileScope) && !braceInit && rhsSlice && !meta.isFunction
          ? extractWriteRhs(rhsSlice, macros, enumValues) : null;
        record({
          declaration: meta.name,
          scope,
          fileScope,
          isFunction: meta.isFunction,
          isFnPtr: meta.isFnPtr,
          pointer: meta.pointer,
          recordType: meta.recordType,
          extents: meta.extents,
          isStatic: meta.isStatic,
          isConst: meta.isConst,
          typeToCheck,
          isExtern: meta.isExtern,
          hasBraceInit: braceInit,
          alias,
          ...(rhsInit ? { rhsTargets: rhsInit.rhsTargets, rhsUnknown: rhsInit.rhsUnknown } : {}),
        });
      }
    }
  };
  const recordFuncParams = (headerEndIdx, childScope) => {
    let p = headerEndIdx - 1;
    for (let s; (s = annotationStartAt(tokens, p)) >= 0;) p = s - 1;
    if (tokens[p]?.v !== ')') return;
    const open = matchOpenBack(tokens, p);
    if (open <= 0) return;
    for (const paramTokens of splitAtTopLevel(tokens.slice(open + 1, p))) {
      if (!paramTokens.length || (paramTokens.length === 1 && paramTokens[0].v === 'void')) continue;
      const meta = extractDeclaratorMeta(paramTokens, null, childScope, false, paramTokens);
      if (!meta || meta.isFunction) continue;
      record({
        declaration: meta.name,
        scope: childScope,
        fileScope: false,
        isFunction: false,
        isParam: true,
        isFnPtr: meta.isFnPtr,
        pointer: meta.pointer,
        recordType: meta.recordType,
        extents: meta.extents,
        isStatic: false,
        isConst: meta.isConst,
        typeToCheck: null,
        isExtern: false,
        hasBraceInit: false,
        alias: null,
      });
    }
  };
  let start = 0, hasParen = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.v === 'for' && scopes.at(-1).trackObjects && tokens[i + 1]?.v === '(') {
      const body = collectArgs(tokens, i + 1)[1];
      if (tokens[i + 2]?.t === 'id') {
        const [initializer] = splitAtTopLevel(tokens.slice(i + 2, body - 1), ';');
        if (initializer) recordStatement(initializer, { trackObjects: true, end: tokens[statementEnd(tokens, body) - 1] }, false);
      }
      start = body;
      i = body - 1;
      hasParen = false;
      continue;
    }
    if (token.v === '(') hasParen = true;
    if (![';', '{', '}'].includes(token.v)) continue;
    const scope = scopes.at(-1);
    const fileScope = scopes.length === 1;
    // 左花括号也可能开始初始化，此时声明名已经可见。文件作用域未初始化表/对象也需要捕获。
    if ((token.v === ';' || (token.v === '{' && tokens[i - 1]?.v === '=')) && (hasParen || scope.trackObjects || fileScope)) {
      recordStatement(tokens.slice(start, i), scope, fileScope);
    }
    if (token.v === '{') {
      const childScope = { end: null, trackObjects: scope.trackObjects || dispatchScopes.has(token) };
      if (fileScope && hasParen && childScope.trackObjects) recordFuncParams(i, childScope);
      scopes.push(childScope);
    }
    if (token.v === '}' && !fileScope) scopes.pop().end = token;
    start = i + 1;
    hasParen = false;
  }
}

function declarationName(part) {
  let name = null, depth = 0;
  for (let j = 0; j < part.length; j++) {
    const t = part[j];
    if (!depth && t.t === 'id' && !KEYWORDS.has(t.v) && !ANNOTATIONS.has(t.v)) name = t;
    if (!depth && t.v === '(' && part[j + 1]?.v === '*') {
      let k = j + 2;
      while (part[k]?.v === '*' || TYPE_WORDS.has(part[k]?.v)) k++;
      if (part[k]?.t === 'id') name = part[k];
    }
    if (['(', '[', '{'].includes(t.v)) depth++;
    if ([')', ']', '}'].includes(t.v)) depth--;
  }
  return name;
}

function declarationType(tokens) {
  const tag = tokens.findIndex(t => t.v === 'struct' || t.v === 'union');
  if (tag >= 0) return tokens[tag + 1]?.t === 'id' ? tokens[tag].v + ' ' + tokens[tag + 1].v : null;
  return tokens.find(t => t.t === 'id' && !KEYWORDS.has(t.v) && !ANNOTATIONS.has(t.v))?.v ?? null;
}

/** 保留初始化器需要的声明形状，包括声明顺序、数组维度和指针。 */
function initializerDeclarations(statement, macros, enumValues = null) {
  const parts = splitAtTopLevel(statement);
  const first = parts[0] || [];
  const splitBitField = part => part.some(token => token.v === ':') ? splitAtTopLevel(part, ':') : [part];
  const firstParts = splitBitField(first);
  const firstDeclarator = firstParts[0] || [];
  const base = declarationType(firstDeclarator.slice(0, firstDeclarator.indexOf(declarationName(firstDeclarator))));
  const open = first.findIndex(t => t.v === '{');
  const fields = open >= 0 ? initializerMembers(first.slice(open + 1, matchBrace(first, open)), macros, enumValues) : null;
  const shapes = new Map();
  for (const part of parts) {
    const [declarator = [], bitWidth] = part === first ? firstParts : splitBitField(part);
    const token = declarationName(declarator);
    if (!token) continue;
    const name = declarator.indexOf(token);
    if (bitWidth && part === first && (['enum', 'struct', 'union'].includes(declarator[name - 1]?.v) ||
        declarator.slice(0, name).every(t => ['const', 'volatile', 'restrict'].includes(t.v) || ANNOTATIONS.has(t.v)))) continue;
    let j = name + 1;
    const extents = [];
    while (part[j]?.v === '[') {
      const start = j + 1;
      let depth = 1;
      for (j++; j < part.length && depth; j++) {
        if (part[j].v === '[') depth++;
        if (part[j].v === ']') depth--;
      }
      extents.push(parseConstIndex(part.slice(start, j - 1), macros, enumValues));
    }
    let before = name - 1;
    while (['const', 'volatile', 'restrict'].includes(part[before]?.v)) before--;
    shapes.set(token.v, { token, type: base, extents, pointer: part[before]?.v === '*', union: first.some(t => t.v === 'union') && first.findIndex(t => t.v === 'union') < open, fields });
  }
  return shapes;
}

function initializerMembers(body, macros, enumValues = null) {
  const fields = new Map();
  for (const part of splitAtTopLevel(body, ';')) {
    if (['struct', 'union'].includes(part[0]?.v) && part[1]?.v === '{' && matchBrace(part, 1) === part.length - 1) {
      fields.set('@anonymous:' + part[0].s, { anonymous: true });
      continue;
    }
    for (const [name, shape] of initializerDeclarations(part, macros, enumValues)) fields.set(name, shape);
  }
  return fields;
}

/** 收集类型声明及作用域；成员声明帮助区分标量与只初始化了一项的数组。 */
export function findTypedefs(tokens, macros, enumValues = collectEnumValues(tokens, macros).enumValues) {
  const aliases = new Map();
  const scopes = [{ end: null }];
  const record = (name, declaration, shape) => {
    if (!aliases.has(name)) aliases.set(name, []);
    aliases.get(name).push({ declaration, shape, scope: scopes.at(-1), fileScope: scopes.length === 1 });
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.v === '{') { scopes.push({ end: null }); continue; }
    if (token.v === '}' && scopes.length > 1) { scopes.pop().end = token; continue; }
    if ((token.v === 'struct' || token.v === 'union') && tokens[i + 1]?.t === 'id' && tokens[i + 2]?.v === '{') {
      const close = matchBrace(tokens, i + 2);
      record(token.v + ' ' + tokens[i + 1].v, token, {
        union: token.v === 'union', fields: initializerMembers(tokens.slice(i + 3, close), macros, enumValues),
      });
      i = close;
      continue;
    }
    if (token.v !== 'typedef') continue;
    let end = i + 1, depth = 0;
    for (; end < tokens.length; end++) {
      const value = tokens[end].v;
      if (!depth && (value === ';' || value === '}')) break;
      if (['(', '[', '{'].includes(value)) depth++;
      if ([')', ']', '}'].includes(value)) depth--;
    }
    if (tokens[end]?.v !== ';') continue;
    for (const [name, shape] of initializerDeclarations(tokens.slice(i + 1, end), macros, enumValues)) {
      record(name, shape.token, shape);
      if (shape.fields && shape.type && !aliases.get(shape.type)?.some(entry => entry.declaration === token)) {
        record(shape.type, token, { fields: shape.fields, union: shape.union });
      }
    }
    i = end;
  }
  return aliases;
}

function parseSingleIntLiteral(v) {
  if (v.startsWith("'")) {
    // 普通字符及命名转义依赖目标执行字符集。仅小数值转义可不依赖字符集求值。
    const esc = /^'\\(?:([0-7]{1,3})|x([0-9a-fA-F]+))'$/.exec(v);
    if (!esc) return null;
    const code = Number.parseInt(esc[1] || esc[2], esc[1] ? 8 : 16);
    return code <= 127 ? code : null;
  }
  const literal = /^(0[xX][0-9a-fA-F]+|0[bB][01]+|0[0-7]*|[1-9]\d*)(?:[uU](?:ll|LL|[lL])?|(?:ll|LL|[lL])[uU]?)?$/.exec(v);
  if (!literal) return null;
  const digits = literal[1];
  return Number(/^0[0-7]+$/.test(digits) ? '0o' + digits.slice(1) : digits);
}

/** 枚举成员从声明处可见，离开声明所在块后恢复外层同名绑定。 */
export function collectEnumValues(tokens, macros = null, imports = []) {
  const bindings = new Map(), fileValues = new Map();
  const scopes = [{ end: null }];
  const compare = (a, b) => a.line - b.line || a.col - b.col;
  const braces = [];
  let objects;
  const bindingAt = (name, at) => {
    const entry = bindings.get(name)?.findLast(({ token, scope }) =>
      compare(token, at) <= 0 && (!scope.end || compare(at, scope.end) < 0));
    if (!entry) return null;
    // 普通标识符和枚举成员共享命名空间。复用分派声明器识别参数和块内对象。
    if (!objects) {
      objects = new Map();
      const bodies = new Set(findFunctions(tokens, '').map(fn => tokens[fn.bodyStart]));
      collectDispatchDeclarations(tokens, bodies, b => {
        if (b.fileScope || b.isFunction) return;
        const key = b.declaration.v;
        if (!objects.has(key)) objects.set(key, []);
        objects.get(key).push(b);
      }, macros);
    }
    const masked = objects.get(name)?.some(({ declaration, scope }) => compare(entry.token, declaration) < 0 &&
      compare(declaration, at) <= 0 && (!scope.end || compare(at, scope.end) < 0));
    return masked ? null : entry;
  };
  const enumValues = {
    get: (name, at) => at ? bindingAt(name, at)?.value : fileValues.get(name),
    has: (name, at) => at ? !!bindingAt(name, at) : fileValues.has(name),
  };
  const bind = (name, value, token) => {
    if (!bindings.has(name)) bindings.set(name, []);
    bindings.get(name).push({ token, scope: scopes.at(-1), value });
    if (scopes.length === 1) fileValues.set(name, value);
  };
  if (imports instanceof Map) imports = [{ line: 0, values: imports }];
  let include = 0;
  const importBefore = line => {
    while (include < imports.length && imports[include].line < line) {
      const { line: at, values } = imports[include++];
      for (const [name, value] of values) bind(name, value, { line: at, col: 1 });
    }
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    importBefore(token.line);
    while (scopes.at(-1).stop === i) scopes.pop().end = token;
    if (token.v === 'for' && tokens[i + 1]?.v === '(') {
      // 直接嵌套的 for 共用外层的结尾，不必每层都扫到语句末尾。
      const parent = scopes.at(-1);
      scopes.push({ stop: parent.body === i ? parent.stop : statementEnd(tokens, i), body: afterParens(tokens, i + 1), end: null });
    }
    if (token.v === '{') {
      const prev = tokens[i - 1];
      const isRecord = ['struct', 'union'].includes(prev?.v) ||
        (prev?.t === 'id' && ['struct', 'union'].includes(tokens[i - 2]?.v));
      braces.push(!isRecord);
      if (!isRecord) scopes.push({ end: null });
      continue;
    }
    if (token.v === '}') {
      if (braces.pop()) scopes.pop().end = token;
      continue;
    }
    if (token.v !== 'enum') continue;
    const open = tokens[i + 1]?.v === '{' ? i + 1 : tokens[i + 2]?.v === '{' ? i + 2 : -1;
    if (open < 0) continue;
    const close = matchBrace(tokens, open);
    let next = 0;
    for (const part of splitAtTopLevel(tokens.slice(open + 1, close))) {
      const member = part[0];
      if (member?.t !== 'id') continue;
      const eq = part.findIndex(t => t.v === '=');
      const value = eq < 0 ? next : parseConstIndex(part.slice(eq + 1), macros, enumValues);
      next = Number.isSafeInteger(value) && Number.isSafeInteger(value + 1) ? value + 1 : null;
      bind(member.v, value, member);
    }
    i = close;
  }
  importBefore(Infinity);
  return { enumValues, fileValues, bindings };
}

/** 解析常量整数索引（如 0, 0x02, ENUM_A + 1, A << 1），含未知运行时符号则返回 null */
export function parseConstIndex(tokens, macros, enumValues = null) {
  if (!tokens?.length) return null;
  if (macros && tokens.some(t => t.t === 'id')) tokens = expandSeq(tokens, macros);
  tokens = stripOuterParens(tokens);
  if (!tokens.length) return null;
  if (tokens.length === 1) {
    const tk = tokens[0];
    if (tk.t === 'num' || tk.t === 'str') {
      const val = parseSingleIntLiteral(tk.v);
      return Number.isSafeInteger(val) ? val : null;
    }
    if (tk.t === 'id' && enumValues?.has(tk.v, tk)) {
      const val = enumValues.get(tk.v, tk);
      return Number.isSafeInteger(val) ? val : null;
    }
    return null;
  }
  // 没有目标 ABI 时，仅在整数提升、符号转换和溢出都不影响结果时折叠。
  // 非负操作数转换至公共类型保持其值。小有符号常量组成的表达式也可安全产生负值。
  const smallSigned = tokens.every(t => t.t !== 'id' && (t.t !== 'num' ||
    (!/[uU]/.test(t.v) && (parseSingleIntLiteral(t.v) ?? Infinity) <= 32767)));
  const portable = n => n >= (smallSigned ? -32767 : 0) && n <= 32767 ? n : null;
  let pos = 0;
  const peek = () => tokens[pos];
  const parsePrimary = () => {
    const tk = tokens[pos];
    if (!tk) return null;
    if (tk.v === '(') {
      pos++;
      const v = parseTernary();
      if (v === null || tokens[pos]?.v !== ')') return null;
      pos++;
      return v;
    }
    if (tk.t === 'num' || tk.t === 'str') {
      pos++;
      const n = parseSingleIntLiteral(tk.v);
      return Number.isSafeInteger(n) ? n : null;
    }
    if (tk.t === 'id' && enumValues?.has(tk.v, tk)) {
      pos++;
      const n = enumValues.get(tk.v, tk);
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
    return null;
  };
  const parseUnary = () => {
    const v = peek()?.v;
    if (v === '+' || v === '-' || v === '~' || v === '!') {
      pos++;
      const sub = parseUnary();
      if (sub === null) return null;
      if (v === '+') return +sub;
      if (v === '-') return portable(-sub);
      if (v === '~') return null; // 取反的值依赖提升后的宽度和符号表示。
      return sub ? 0 : 1;
    }
    return parsePrimary();
  };
  const parseBin = (next, ops, calc) => {
    let left = next();
    while (left !== null && ops.includes(peek()?.v)) {
      const op = tokens[pos++].v;
      const right = next();
      if (right === null) return null;
      left = calc(left, op, right);
      if (left === null || !Number.isSafeInteger(left)) return null;
    }
    return left;
  };
  const parseMul = () => parseBin(parseUnary, ['*', '/', '%'], (a, op, b) => {
    if (op === '*') return portable(a * b);
    if (b === 0) return null;
    return Number(op === '/' ? BigInt(a) / BigInt(b) : BigInt(a) % BigInt(b));
  });
  const parseAdd = () => parseBin(parseMul, ['+', '-'], (a, op, b) => portable(op === '+' ? a + b : a - b));
  const parseShift = () => parseBin(parseAdd, ['<<', '>>'], (a, op, b) => {
    // 整数提升后至少 16 位，左值本身也给出位宽下限。其余移位计数依赖目标类型。
    if (a < 0 || b < 0 || b >= Math.max(16, a.toString(2).length)) return null;
    return op === '>>' ? Number(BigInt(a) >> BigInt(b)) : portable(Number(BigInt(a) << BigInt(b)));
  });
  const parseRel = () => parseBin(parseShift, ['<', '<=', '>', '>='], (a, op, b) =>
    (op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b) ? 1 : 0);
  const parseEq = () => parseBin(parseRel, ['==', '!='], (a, op, b) => ((op === '==' ? a === b : a !== b) ? 1 : 0));
  const parseBitAnd = () => parseBin(parseEq, ['&'], (a, _, b) => a < 0 || b < 0 ? null : Number(BigInt(a) & BigInt(b)));
  const parseBitXor = () => parseBin(parseBitAnd, ['^'], (a, _, b) => a < 0 || b < 0 ? null : Number(BigInt(a) ^ BigInt(b)));
  const parseBitOr = () => parseBin(parseBitXor, ['|'], (a, _, b) => a < 0 || b < 0 ? null : Number(BigInt(a) | BigInt(b)));
  const parseLogAnd = () => parseBin(parseBitOr, ['&&'], (a, _, b) => (a && b ? 1 : 0));
  const parseLogOr = () => parseBin(parseLogAnd, ['||'], (a, _, b) => (a || b ? 1 : 0));
  const parseTernary = () => {
    const cond = parseLogOr();
    if (cond === null) return null;
    if (peek()?.v !== '?') return cond;
    pos++;
    const a = parseTernary();
    if (a === null || peek()?.v !== ':') return null;
    pos++;
    const b = parseTernary();
    if (b === null) return null;
    return cond ? a : b;
  };
  const val = parseTernary();
  return pos === tokens.length && Number.isSafeInteger(val) ? val : null;
}

/** 提取赋值或条件初始化表达式右侧可能的直接/条件函数指针候选 */
function extractWriteRhs(rhsTokens, macros, enumValues = null) {
  const expanded = stripOuterParens(macros ? expandSeq(rhsTokens, macros) : rhsTokens);
  const targets = new Set();
  let alias = null;
  let unknown = false;
  const visit = (toks) => {
    const slice = stripOuterParens(toks);
    if (!slice.length) { unknown = true; return; }
    // 顶层条件运算符 cond ? a : b
    let depth = 0, qIdx = -1, cIdx = -1;
    for (let k = 0; k < slice.length; k++) {
      const v = slice[k].v;
      if (v === '(' || v === '[' || v === '{') depth++;
      else if (v === ')' || v === ']' || v === '}') depth--;
      else if (depth === 0) {
        if (v === '?' && qIdx < 0) qIdx = k;
        else if (v === ':' && qIdx >= 0 && cIdx < 0) { cIdx = k; break; }
      }
    }
    if (qIdx >= 0 && cIdx > qIdx) {
      visit(slice.slice(qIdx + 1, cIdx));
      visit(slice.slice(cIdx + 1));
      return;
    }
    const op = simpleInitializerOperand(slice);
    if (op?.t === 'id' && !KEYWORDS.has(op.v)) {
      if (NON_FN_IDENTS.has(op.v)) return;
      targets.add(op.v);
      return;
    }
    if (op?.t === 'num' && parseConstIndex([op], null, enumValues) === 0) return;
    const ref = aliasReference(slice, macros, enumValues);
    if (ref && !alias) { alias = ref; return; }
    unknown = true;
  };
  visit(expanded);
  return { rhsTargets: [...targets], rhsAlias: alias, rhsUnknown: unknown };
}

function formatInitIndex(index) {
  if (typeof index === 'number') return `[${index}]`;
  return `[?${index.expr}${index.offset ? '+' + index.offset : ''}]`;
}

const anonymousInitLayout = { anonymous: true };

/** 延迟展开成员类型，遇到指针就停止，递归结构体不会无限展开。 */
function initializerLayout(root, file, lookup) {
  const cache = new Map();
  const resolve = (declaration, source) => {
    if (!declaration) return null;
    if (declaration.anonymous) return anonymousInitLayout;
    if (cache.has(declaration)) return cache.get(declaration);
    const extents = [];
    const seen = new Set();
    let shape = declaration;
    while (shape && !seen.has(shape)) {
      seen.add(shape);
      extents.push(...(shape.extents || []));
      if (shape.fields || shape.pointer || !shape.type) break;
      let found = lookup(source, shape.type, shape.token);
      if (!found && /^(struct|union) /.test(shape.type)) {
        // typedef 可先引用不完整标签，等到表定义时才需要完整的字段列表。
        if (source !== file) found = lookup(source, shape.type, { s: Infinity });
        found ??= lookup(file, shape.type, root.token);
      }
      if (!found) break;
      source = found.file;
      shape = found.shape;
    }
    const fields = shape?.pointer ? null : shape?.fields;
    let layout = fields ? {
      names: [...fields.keys()], union: !!shape.union, hasAnonymous: [...fields.values()].some(field => field.anonymous),
      field: name => resolve(fields.get(name), source),
    } : { pointer: !!shape?.pointer };
    for (let i = extents.length - 1; i >= 0; i--) layout = { element: layout, length: extents[i] };
    cache.set(declaration, layout);
    return layout;
  };
  return resolve(root, file);
}

function initChild(layout, part) {
  if (layout?.anonymous) return layout;
  if (typeof part !== 'string') return layout?.element;
  return layout?.field?.(part) ?? (layout?.hasAnonymous ? anonymousInitLayout : undefined);
}

/** 消耗一个子对象，将游标进位到下一个成员或数组元素。 */
function nextInitPath(path, root) {
  const parents = [root];
  for (const part of path) parents.push(initChild(parents.at(-1), part));
  for (let depth = path.length - 1; depth >= 0; depth--) {
    const part = path[depth], parent = parents[depth];
    if (typeof part === 'string') {
      const pos = parent?.names?.indexOf(part) ?? -1;
      if (pos < 0) return null;
      if (!parent.union && pos + 1 < parent.names.length) return [...path.slice(0, depth), parent.names[pos + 1]];
    } else {
      if (depth && (typeof part !== 'number' || parent?.length == null)) return null;
      if (!depth || part + 1 < parent.length) {
        const next = typeof part === 'number' ? part + 1 : { ...part, offset: part.offset + 1 };
        return [...path.slice(0, depth), next];
      }
    }
  }
  return null;
}

function appendInitSlot(slot, part) {
  return slot + (typeof part === 'string' ? (slot ? '.' : '') + part : formatInitIndex(part));
}

function clearInitSlot(slot, table, status) {
  delete table.map[slot];
  delete table.slotLines[slot];
  table.slots.delete(slot);
  status.unresolvedSlots.delete(slot);
}

function clearAggregateSlots(slot, table, status) {
  clearInitSlot(slot, table, status);
  if (!status.initializedAggregates.delete(slot)) return;
  for (const key of table.slots.keys()) {
    if (key.startsWith(slot + '.') || key.startsWith(slot + '[')) clearInitSlot(key, table, status);
  }
}

function isStringInitializer(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    if (['L', 'u', 'U', 'u8'].includes(tokens[i].v)) i++;
    if (tokens[i]?.t !== 'str' || !tokens[i].v.startsWith('"')) return false;
  }
  return true;
}

/** 每一对花括号都有独立的游标。数组按维度进位，结构体按字段声明顺序进位。 */
function collectInitSlots(inner, prefix, layout, table, status, scalarBrace = false, designatedParent = false, parentUnions = []) {
  const items = splitAtTopLevel(inner);
  let cursor = layout?.names?.length ? [layout.names[0]] : scalarBrace && items.length === 1 ? [] : [0];
  for (const item of items) {
    const designators = [];
    let k = 0;
    while (k < item.length) {
      if (item[k].v === '.' && item[k + 1]?.t === 'id') {
        designators.push(item[k + 1].v);
        k += 2;
      } else if (item[k].v === '[') {
        const start = ++k;
        let depth = 1;
        for (; k < item.length && depth; k++) {
          if (item[k].v === '[') depth++;
          if (item[k].v === ']') depth--;
        }
        const expr = item.slice(start, k - 1);
        designators.push(parseConstIndex(expr, null, status.enumValues) ?? { expr: expr.map(t => t.v).join(''), offset: 0 });
      } else break;
    }
    const designated = designators.length && item[k]?.v === '=';
    const val = designated ? item.slice(k + 1) : item;
    if (!val.length) continue;
    const braced = val[0].v === '{' && val.at(-1).v === '}';
    const path = designated ? designators : cursor?.slice();
    let unknownPosition = !path;
    const parts = path ?? [{ expr: `@${item[0].line}:${item[0].col}`, offset: 0 }];
    if (parts.some(p => typeof p === 'object')) status.incomplete = true;
    const operand = braced ? null : simpleInitializerOperand(val);
    const stringInitializer = !braced && isStringInitializer(val);
    let child = parts.reduce(initChild, layout);
    let descended;
    // 省略聚合括号时，已知标量继续下沉。未知表达式可能复制整个结构体。
    while (!braced) {
      if (child?.element) {
        // 字符串消耗整个字符数组，仍需下沉多维数组的外层。
        if (!child.element.element && !child.element.pointer && !child.element.names &&
            stringInitializer) break;
        parts.push(0);
        child = child.element;
      } else if (child?.names?.length && (operand?.t === 'num' || val[0].v === '&' ||
          (operand?.t === 'id' && (status.isFunction(operand) || status.enumValues.has(operand.v, operand))) ||
          (stringInitializer || val[0].t === 'str' || val[0].v === 'sizeof'))) {
        descended ??= new Set();
        if (descended.has(child)) { status.incomplete = true; break; }
        descended.add(child);
        const first = child.names[0];
        parts.push(first);
        child = child.field(first);
      } else break;
    }
    if (child?.anonymous) {
      // 匿名聚合会提升字段名，无法确定布局时不将值误分配给后续字段。
      status.incomplete = true;
      unknownPosition = true;
      parts.splice(0, parts.length, { expr: '@' + item[0].line + ':' + item[0].col, offset: 0 });
      child = null;
    }
    const slotPath = [...prefix, ...parts];
    let slot = '';
    let parent = layout;
    let unions = parentUnions;
    for (let i = 0; i < slotPath.length; i++) {
      const part = slotPath[i];
      if (i >= prefix.length) {
        if (parent?.union && typeof part === 'string') {
          unions = [...unions, i];
          // union 成员重叠。切换成员后，前一个成员的值不再能确定调用目标。
          clearInitSlot(slot, table, status);
          const previous = status.activeUnionMembers.get(slot);
          if (previous !== undefined && previous !== part) {
            clearAggregateSlots(appendInitSlot(slot, previous), table, status);
          }
          status.activeUnionMembers.set(slot, part);
        }
        parent = initChild(parent, part);
      }
      slot = appendInitSlot(slot, part);
      if (i < slotPath.length - 1) status.initializedAggregates.add(slot);
    }
    // 新的聚合初始化覆盖整个子对象，包括没有显式列出的成员。
    if (braced || child?.names) clearAggregateSlots(slot, table, status);
    if (braced) {
      const scalar = !child?.element && !child?.names &&
        (child?.pointer || (typeof parts.at(-1) !== 'string' && (!!layout?.element || scalarBrace)));
      collectInitSlots(val.slice(1, -1), slotPath, child, table, status, scalar, designatedParent || designated, unions);
    } else {
      // 同一槽位的后一个初始化覆盖前一个。未知的整个结构体可能提供任一成员。
      status.unresolvedSlots.delete(slot);
      if (table.candidateMap) delete table.candidateMap[slot];
      if (!child?.names && operand?.t === 'id' && !KEYWORDS.has(operand.v) && !NON_FN_IDENTS.has(operand.v)) {
        table.map[slot] = operand.v;
        table.slotLines[slot] = operand.line;
      } else {
        delete table.map[slot];
        delete table.slotLines[slot];
        if (!child?.names) {
          const rhs = extractWriteRhs(val, null, status.enumValues);
          if (rhs.rhsTargets.length) {
            table.candidateMap ??= {};
            table.candidateMap[slot] = rhs.rhsTargets;
          }
        }
        if (child?.names || !operand || (operand.t === 'num' && val.length > 1 && parseConstIndex([operand]) !== 0)) {
          status.unresolvedSlots.add(slot);
        }
      }
      if (Object.hasOwn(table.map, slot) || status.unresolvedSlots.has(slot)) {
        table.slots.set(slot, {
          parts: slotPath.map(p => typeof p === 'object' ? null : p),
          unknownPosition: slotPath.some(p => typeof p === 'object' && p.expr.startsWith('@')),
          designated: designatedParent || designated,
          ...(unions.length ? { unions } : {}),
        });
      } else table.slots.delete(slot);
    }
    // 无法判定是聚合复制还是标量时，后续位置保持不确定，避免生成错误确定边。
    cursor = unknownPosition || (!braced && child?.names) ? null : nextInitPath(parts, layout);
  }
}

/** 类型和函数名收齐后，把初始化器的各项填进表的槽位。 */
export function fillTable({ table, tokens, shape }, lookup, isFunction, enumValues) {
  const status = {
    incomplete: false,
    enumValues,
    unresolvedSlots: new Set(),
    initializedAggregates: new Set(),
    activeUnionMembers: new Map(),
    isFunction: token => isFunction(token, table.file, table.functionId),
  };
  const layout = initializerLayout(shape, table.file, lookup);
  collectInitSlots(tokens, [], layout, table, status);
  table.dims = 0;
  for (let dim = layout; dim?.element; dim = dim.element) table.dims++;
  if (status.incomplete) table.incomplete = true;
  if (status.unresolvedSlots.size) table.unresolvedSlots = [...status.unresolvedSlots];
}

/**
 * 识别函数指针初始化表（单结构体、1D/2D 函数指针数组、结构体数组）
 * 形如：
 *   const ShiftOps g_ops = { .shift_up = Gear_ShiftUp, .apply = (cast)Gear_Apply };
 *   const fn_t z[] = { fn_a, fn_b };
 *   const fn_t e[2][3] = { {vvv, ggg, jjj}, {ghh, jkk, kkk} };
 *   const Entry tbl[] = { { .enter = Enter_A, .run = Run_A }, ... };
 */
export function findFnPtrTables(tokens, file = '', { functionId = null, macros, pendingFields, enumValues: inheritedEnums = null } = {}) {
  const tables = new Map();
  const scopes = [{ end: null }];
  const enumValues = !inheritedEnums || inheritedEnums instanceof Map
    ? collectEnumValues(tokens, macros, inheritedEnums || []).enumValues : inheritedEnums;
  let localTypes;
  let localFunctions;
  const localFunction = token => {
    localFunctions ??= new Set(findFunctions(tokens, file).map(fn => fn.name));
    return localFunctions.has(token.v);
  };
  const localLookup = (_, name, at) => {
    localTypes ??= findTypedefs(tokens, macros, enumValues);
    const entry = localTypes.get(name)?.findLast(e => e.declaration.s <= at.s && (!e.scope.end || e.scope.end.s > at.s));
    return entry && { file, shape: entry.shape };
  };
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.v === '{') { scopes.push({ end: null }); continue; }
    if (tk.v === '}' && scopes.length > 1) { scopes.pop().end = tk; continue; }
    if (tk.v !== '=' || (!functionId && scopes.length !== 1)) continue;
    if (!tokens[i + 1] || tokens[i + 1].v !== '{') continue;

    // 向前解析声明名与数组维度，兼容：
    //   name = { ... }
    //   name[N] = { ... } / name[R][C] = { ... }
    //   void (*const name[N])(void) = { ... }
    let p = i - 1;
    const extents = [];
    for (let start; (start = annotationStartAt(tokens, p)) >= 0;) p = start - 1;
    if (p >= 0 && tokens[p].v === ')') {
      // 函数指针数组声明器：跳过形参列表 (...) 再进左侧 (*name[...])
      let d = 1;
      p--;
      while (p >= 0 && d > 0) {
        if (tokens[p].v === ')') d++;
        else if (tokens[p].v === '(') d--;
        p--;
      }
      if (tokens[p]?.v !== ')') continue;
      p--;
    }
    while (tokens[p]?.v === ']') {
      const close = p--;
      let depth = 1;
      while (p >= 0 && depth > 0) {
        if (tokens[p].v === ']') depth++;
        else if (tokens[p].v === '[') depth--;
        p--;
      }
      extents.unshift(parseConstIndex(tokens.slice(p + 2, close), macros, enumValues));
    }
    const nameTok = tokens[p];
    if (nameTok?.t !== 'id' || TYPE_WORDS.has(nameTok.v)) continue;

    // 检查声明语句里的 static / const 修饰符
    let isStatic = false;
    let isConst = false;
    let beforeDeclaration = p - 1;
    for (; beforeDeclaration >= 0 && ![';', '{', '}'].includes(tokens[beforeDeclaration].v); beforeDeclaration--) {
      const word = tokens[beforeDeclaration].v;
      if (word === 'static' || word === 'STATIC') isStatic = true;
      if (word === 'const' || word === 'CONST') isConst = true;
    }

    const close = matchBrace(tokens, i + 1);
    const source = tokens.slice(i + 2, close);
    const inner = macros ? expandSeq(source, macros) : source;
    const rootShape = { type: declarationType(tokens.slice(beforeDeclaration + 1, p)), token: nameTok, extents };
    if (!rootShape.type && tokens[beforeDeclaration]?.v === '}') {
      // struct { ... } ops = { ... } 将类型定义与变量声明写在同一处。
      let open = beforeDeclaration - 1, depth = 1;
      for (; open >= 0 && depth; open--) {
        if (tokens[open].v === '}') depth++;
        if (tokens[open].v === '{') depth--;
      }
      const kind = ['struct', 'union'].includes(tokens[open]?.v) ? tokens[open].v : tokens[open - 1]?.v;
      if (['struct', 'union'].includes(kind)) {
        rootShape.fields = initializerMembers(tokens.slice(open + 2, beforeDeclaration), macros, enumValues);
        rootShape.union = kind === 'union';
        for (let j = open; j >= 0 && ![';', '{', '}'].includes(tokens[j].v); j--) {
          if (['static', 'STATIC'].includes(tokens[j].v)) isStatic = true;
          if (['const', 'CONST'].includes(tokens[j].v)) isConst = true;
        }
      }
    }
    const table = {
      name: nameTok.v,
      file,
      line: nameTok.line,
      isStatic,
      isConst,
      recordType: rootShape.type || null,
      dims: extents.length,
      map: {},
      slotLines: {},
      slots: new Map(),
      declaration: nameTok,
      ...(functionId && { functionId, scope: scopes.at(-1) }),
    };
    const pending = { table, tokens: inner, shape: rootShape };
    // 表和它的嵌套成员都可能引用头文件中定义的类型。
    if (pendingFields && (rootShape.type || rootShape.fields)) {
      pendingFields.push(pending);
    } else {
      fillTable(pending, localLookup, localFunction, enumValues);
      if (!table.unresolvedSlots && !Object.keys(table.map).length) { i = close; continue; }
    }
    tables.set(functionId ? i : nameTok.v, table);
    i = close;
  }
  return tables;
}

/** 提取去掉末尾下标的接收表达式，例如 p->table 或 rows[i].table。 */
function receiverBefore(tokens, end) {
  let start = end + 1;
  for (let i = end; i >= 0;) {
    const t = tokens[i];
    if (t.v === ')' || t.v === ']') {
      const open = matchOpenBack(tokens, i);
      if (open < 0 || (t.v === ')' && conditionKeywords.has(tokens[open - 1]?.v))) break;
      start = open;
      i = open - 1;
    } else if (t.t === 'id' && !KEYWORDS.has(t.v)) {
      start = i;
      if (!['.', '->'].includes(tokens[i - 1]?.v)) break;
      start = i - 1;
      i -= 2;
    } else break;
  }
  if (start > end) return null;
  const expr = tokens.slice(start, end + 1);
  let inner = stripOuterParens(expr);
  // 宏常把对象地址写成 (&ops)->run；它与 ops.run 绑定同一张表。
  const memberOp = tokens[end + 1]?.v;
  if ((memberOp === '->' && inner[0]?.v === '&') || (memberOp === '.' && inner[0]?.v === '*')) {
    inner = stripOuterParens(inner.slice(1));
  }
  const name = inner.length === 1 && inner[0].t === 'id' ? inner[0].v : expr.map(t => t.v).join('');
  return { name, start };
}

/** 从调用位置回溯到根对象，保留下标与成员交错出现的顺序。 */
function dispatchReference(tokens, end, macros, enumValues = null) {
  let j = end;
  const path = [];
  const indexExprs = [];
  while (j >= 0) {
    if (tokens[j].v === ']') {
      const open = matchOpenBack(tokens, j);
      if (open < 0) return null;
      const expr = tokens.slice(open + 1, j);
      path.unshift(parseConstIndex(expr, macros, enumValues));
      indexExprs.unshift(expr.map(t => t.v).join(''));
      j = open - 1;
    } else if (tokens[j].t === 'id' && ['.', '->'].includes(tokens[j - 1]?.v)) {
      path.unshift(tokens[j].v);
      j -= 2;
    } else break;
  }
  const base = receiverBefore(tokens, j);
  if (!base) return null;
  return {
    receiver: base.name, start: base.start, firstOp: tokens[j + 1]?.v, path, indexExprs,
    member: path.filter(p => typeof p === 'string').join('.') || null,
    via: tokens.slice(base.start, end + 1).map(t => t.v).join(''),
  };
}

function pointerBefore(tokens, index) {
  while (index > 0 && typeQualifiers.has(tokens[index - 1].v)) index--;
  return tokens[index - 1]?.v === '*';
}

/** 只跟踪取址和裸数组退化，调用、算术及条件表达式都没有唯一的静态来源。 */
function aliasReference(tokens, macros, enumValues = null) {
  let value = stripOuterParens(macros ? expandSeq(tokens, macros) : tokens);
  const address = value[0]?.v === '&';
  if (address) value = stripOuterParens(value.slice(1));
  if (value[0]?.t !== 'id' || (!address && value.length !== 1)) return null;
  const ref = dispatchReference(value, value.length - 1, null, enumValues);
  if (!ref || ref.start !== 0 || ref.receiver !== value[0].v) return null;
  return { receiver: ref.receiver, path: ref.path, indexExprs: ref.indexExprs, address, line: value[0].line, col: value[0].col };
}

// 一个下标或赋值右侧的合理长度。超过时按未知处理，避免超长表达式逐层重复扫描。
const MAX_OPERAND = 2000;

/** 收集可能改写分派表、结构体成员或改变局部/全局指针绑定的位置，等作用域收齐后再绑定。 */
export function findDispatchWrites(body, macros, aliasUses = [], enumValues = null) {
  const tokens = expandSeq(body, macros);
  const writes = [];
  const pointerNames = new Set();
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i - 1].t === 'id' && pointerBefore(tokens, i - 1) && (tokens[i].v === '=' || tokens[i].v === ';')) {
      pointerNames.add(tokens[i - 1].v);
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i];
    if (name.t !== 'id' || KEYWORDS.has(name.v) || ['.', '->'].includes(tokens[i - 1]?.v)) continue;
    if (pointerNames.has(name.v) && tokens[i + 1]?.v !== '->') {
      // 仅通过 -> 读取成员不会改变绑定；其余用法（包括宏里的逃逸和自增）保守降级。
      let alternative = null;
      if (tokens[i + 1]?.v === '=' && !pointerBefore(tokens, i)) {
        let end = i + 2;
        while (end < tokens.length && ![';', ',', '}'].includes(tokens[end].v)) end++;
        alternative = aliasReference(tokens.slice(i + 2, end), null, enumValues);
      }
      aliasUses.push({ name: name.v, line: name.line, col: name.col, alternative });
    }
    let start = i, end = i + 1, member = null;
    const indices = [];
    const path = [];
    for (;;) {
      if (tokens[end]?.v === '[') {
        const first = ++end;
        let depth = 1;
        while (end < tokens.length && depth && end - first < MAX_OPERAND) {
          if (tokens[end].v === '[') depth++;
          if (tokens[end].v === ']') depth--;
          end++;
        }
        const index = depth ? null : parseConstIndex(tokens.slice(first, end - 1), null, enumValues);
        indices.push(index);
        path.push(index);
      } else if (['.', '->'].includes(tokens[end]?.v) && tokens[end + 1]?.t === 'id') {
        member ??= tokens[end + 1].v;
        path.push(tokens[end + 1].v);
        end += 2;
      } else if (tokens[end]?.v === ')' && tokens[start - 1]?.v === '(' &&
          (tokens[start - 2]?.t !== 'id' || tokens[start - 2]?.v === 'return')) {
        start--;
        end++;
      } else if (tokens[end]?.v === ')' && tokens[start - 1]?.v === '*' && tokens[start - 2]?.v === '(') {
        start -= 2;
        end++;
      } else break;
    }
    const prev = tokens[start - 1]?.v, next = tokens[end]?.v;
    // 表的声明初始化不是一次运行时覆写。数组退化或取地址交给外部时也可能经别名写回。
    const assigned = next === '=' && tokens[end + 1]?.v !== '{';
    const addressed = prev === '&';
    const decayed = ['=', '(', ',', 'return'].includes(prev) && [')', ',', ';', '+'].includes(next) &&
      !(prev === '(' && CONTROL.has(tokens[start - 2]?.v));
    if (assigned || addressed || decayed) {
      let rhs = null;
      if (assigned) {
        let rhsEnd = end + 1, rhsDepth = 0;
        while (rhsEnd < tokens.length && rhsEnd - end < MAX_OPERAND) {
          const v = tokens[rhsEnd].v;
          if (v === '(' || v === '[' || v === '{') rhsDepth++;
          else if (v === ')' || v === ']' || v === '}') {
            if (rhsDepth === 0) break;
            rhsDepth--;
          } else if (rhsDepth === 0 && (v === ';' || v === ',')) break;
          rhsEnd++;
        }
        rhs = rhsEnd - end >= MAX_OPERAND ? { rhsTargets: [], rhsAlias: null, rhsUnknown: true }
          : extractWriteRhs(tokens.slice(end + 1, rhsEnd), null, enumValues);
      }
      writes.push({
        receiver: name.v, line: name.line, col: name.col, cond: name.cond,
        indices, member, path, escape: addressed ? 'address' : !assigned && decayed ? 'array' : null,
        ...(rhs ? { rhsTargets: rhs.rhsTargets, rhsAlias: rhs.rhsAlias, rhsUnknown: rhs.rhsUnknown } : {}),
      });
    }
  }
  return writes;
}

// 这些词后面紧跟的 name( 仍是调用，其余「标识符 name(」只能是声明。
const EXPRESSION_WORDS = new Set(['and', 'or', 'not', 'xor', 'new', 'throw', 'co_await', 'co_return', 'co_yield', 'nullptr']);
const isTypeWord = t => TYPE_WORDS.has(t.v) || t.v === '*' || (t.t === 'id' && !KEYWORDS.has(t.v));
const statementStart = (tokens, i) => {
  while (i > 0 && ![';', '{', '}'].includes(tokens[i - 1].v)) i--;
  return i;
};

/** 块内声明：`void proto(void);` / `extern int foo(int x);` / `uint8 Foo(uint8 x);` / C++ `Timer t(10);` */
function isLocalDeclaration(tokens, idIdx, macros) {
  const prev = tokens[idIdx - 1];
  if (!prev || !(TYPE_WORDS.has(prev.v) || prev.v === '*' || prev.t === 'id')) return false;
  if (prev.t === 'id' && !TYPE_WORDS.has(prev.v)) {
    if (KEYWORDS.has(prev.v) || EXPRESSION_WORDS.has(prev.v)) return false;
    // UNUSED foo(x)：前面是宏时要看展开结果，这里只排除真正的类型名。
    return !macros.get(prev.v, prev.line) && (!macroLike(prev.v) ||
      declaresParams(tokens, idIdx + 1, collectArgs(tokens, idIdx + 1)[1] - 1));
  }
  const [args, next] = collectArgs(tokens, idIdx + 1);
  if (!args || tokens[next]?.v !== ';') return false;
  // 初始化表达式中也可能出现 `*f()`，声明前缀只能包含类型、标签和指针修饰。
  const prefix = tokens.slice(statementStart(tokens, idIdx - 1), idIdx);
  if (!prefix.every(isTypeWord)) return false;
  if (args.length === 1 && args[0].length === 1 && args[0][0].v === 'void') return true;
  return TYPE_WORDS.has(prefix[0].v) &&
    args.every(arg => !arg.length || arg.some(t => TYPE_WORDS.has(t.v) || t.v === '*'));
}

/** 语句 `void (*cb)(int) = f;` 声明了函数指针，返回形参表之后的位置；不是这种声明返回 start。 */
function skipPointerDeclarator(tokens, start, closeOf) {
  let i = start;
  while (i < tokens.length && isTypeWord(tokens[i])) i++;
  if (i === start || tokens[i]?.v !== '(' || tokens[i + 1]?.v !== '*') return start;
  const params = closeOf[i] + 1;
  if (!params || tokens[params]?.v !== '(' || closeOf[params] < 0) return start;
  const next = tokens[closeOf[params] + 1]?.v;
  const declared = next === '=' || ([';', ','].includes(next) &&
    (closeOf[params] === params + 1 || declaresParams(tokens, params, closeOf[params])));
  return declared ? closeOf[params] + 1 : start;
}

/**
 * 只可能指向别处的局部函数指针：声明在函数体里，且从未直接赋为某个名字。
 * fp = foo 一类仍按名字记录，由链接阶段列出候选。
 */
function opaquePointers(tokens, closeOf) {
  const names = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].t !== 'id' || (i && ![';', '{', '}'].includes(tokens[i - 1].v))) continue;
    const end = skipPointerDeclarator(tokens, i, closeOf);
    if (end > i) {
      let open = i;
      while (tokens[open].v !== '(') open++;
      const name = tokens.slice(open, closeOf[open]).findLast(t => t.t === 'id' && !KEYWORDS.has(t.v));
      if (name) names.add(name.v);
      continue;
    }
    let k = i;
    while (tokens[k]?.t === 'id' && (typeQualifiers.has(tokens[k].v) || taggedTypes.has(tokens[k].v) || tokens[k].v === 'static')) k++;
    if (tokens[k]?.t !== 'id' || KEYWORDS.has(tokens[k].v)) continue;
    while (typeQualifiers.has(tokens[k + 1]?.v)) k++;
    if (tokens[k + 1]?.t === 'id' && !KEYWORDS.has(tokens[k + 1].v) && ['=', ';'].includes(tokens[k + 2]?.v)) names.add(tokens[k + 1].v);
  }
  if (!names.size) return names;
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i].v !== '=' ) continue;
    let k = i - 1;
    if (tokens[k].v === ')') for (k = matchOpenBack(tokens, k) - 1; tokens[k]?.v === ')'; k--) { /* (*cb)(int) = */ }
    if (!names.has(tokens[k]?.v)) continue;
    for (let j = i + 1; j < tokens.length && tokens[j].v !== ';'; j++) {
      const t = tokens[j];
      if (t.t === 'id' && !KEYWORDS.has(t.v) && !NON_FN_IDENTS.has(t.v) && !['.', '->'].includes(tokens[j - 1].v) &&
          !['.', '->', '(', '['].includes(tokens[j + 1]?.v)) { names.delete(tokens[k].v); break; }
    }
  }
  return names;
}

/** 每个左圆括号对应的右括号下标，未闭合为 -1。一次算好，深层嵌套不会反复扫描。 */
function matchParens(tokens) {
  const closeOf = new Int32Array(tokens.length).fill(-1);
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].v === '(') stack.push(i);
    else if (tokens[i].v === ')' && stack.length) closeOf[stack.pop()] = i;
  }
  return closeOf;
}

/** 模板调用 max<int>(a, b)：返回实参左括号的下标。C 里的 a < b > (c) 没有实际意义，不会误伤比较表达式。 */
function templateArguments(tokens, open) {
  if (/_cast$/.test(tokens[open - 1].v)) return -1;
  let depth = 0;
  for (let i = open; i < tokens.length && i < open + 40; i++) {
    const { t, v } = tokens[i];
    if (v === '<') depth++;
    else if (v === '>' || v === '>>') { depth -= v.length; if (depth <= 0) return i + 1; }
    else if (t !== 'id' && t !== 'num' && v !== '::' && v !== ',' && v !== '*' && v !== '&') return -1;
  }
  return -1;
}

// 操作数只取类型或在编译期求值，里面的调用不会执行。
const UNEVALUATED = new Set(['typeof', '__typeof__', '__typeof', '_Alignof', 'alignof', '__alignof__', '__alignof',
  '_Alignas', 'alignas', 'offsetof', '__builtin_offsetof', '_Static_assert', 'static_assert', 'decltype', 'typeid', 'noexcept',
  '__attribute__', '__attribute', '_attribute', '__declspec', '__builtin_types_compatible_p']);

const typeQualifiers = new Set(['const', 'volatile', 'restrict']);
const taggedTypes = new Set(['struct', 'union', 'enum']);
const conditionKeywords = new Set(['if', 'for', 'while', 'switch']);

/** sizeof 的数组类型名可以求值维度，普通表达式和指向 VLA 的指针类型不求值。 */
function scanSizeofBounds(tokens, ctx, out, macroChain) {
  const operand = expandSeq(tokens, ctx.macros);
  let index = operand.findIndex(t => t.v === '[');
  if (index < 1) return;
  let type = null;
  for (let i = 0; i < index; i++) {
    const token = operand[i];
    if (token.v === '*' || typeQualifiers.has(token.v)) continue;
    if (taggedTypes.has(token.v) && operand[i + 1]?.t === 'id') {
      type ??= token;
      i++;
    } else if (TYPE_WORDS.has(token.v) || (!type && token.t === 'id' && !KEYWORDS.has(token.v))) {
      type ??= token;
    } else return;
  }
  if (!type) return;
  const bounds = [];
  while (operand[index]?.v === '[') {
    let depth = 1, end = index + 1;
    for (; end < operand.length && depth; end++) {
      if (operand[end].v === '[') depth++;
      if (operand[end].v === ']') depth--;
    }
    if (depth) return;
    bounds.push(operand.slice(index + 1, end - 1));
    index = end;
  }
  if (index !== operand.length) return;
  const start = out.length;
  for (const bound of bounds) scanCalls(bound, ctx, out, macroChain);
  if (!TYPE_WORDS.has(type.v) && !isStandardTypeName(type.v)) {
    for (let i = start; i < out.length; i++) out[i].requiresTypes = [...(out[i].requiresTypes || []), type];
  }
}

/**
 * 扫描一段 token 中的调用
 * @param {Array} tokens
 * @param {object} ctx { macros, enumValues, params }，params 是所在函数的形参名
 * @param {Array} out 输出
 * @param {Array<string>} macroChain 正在展开的宏，防止同名宏无限递归；调用自身的来源记在 token 上
 */
export function scanCalls(tokens, ctx, out, macroChain = []) {
  const chainedArgs = new Map();
  const closeOf = matchParens(tokens);
  /** 扫描实参、下标一类内层表达式：它们在同一处产生的外层调用之前求值。 */
  const scanInner = inner => {
    const from = out.length;
    scanCalls(inner, ctx, out, macroChain);
    for (let k = from; k < out.length; k++) out[k].steps = [0, ...(out[k].steps || [])];
  };
  // 形参和局部函数指针在整个函数体内有效，宏展开后的递归扫描沿用同一份。
  if (!ctx.pointers) ctx = { ...ctx, pointers: new Set([...(ctx.params || []), ...opaquePointers(tokens, closeOf)]) };
  const recordPointer = (name, token) => out.push({
    callee: null, receiver: name, member: null, path: [], indexExprs: [], kind: 'fnptr_ptr',
    line: token.line, col: token.col, cond: token.cond, via: name, macroChain: (token.macroOrigins || []).slice(),
  });
  /** 宏来自不太可能编译的分支：同时记下展开和不展开两种读法，由链接阶段按有无同名声明取舍。 */
  const scanUndecided = (name, start, end, expanded) => {
    const from = out.length;
    scanCalls(expanded, ctx, out, [...macroChain, name]);
    for (let k = from; k < out.length; k++) out[k].unlessDeclared ??= name;
    if (end === start + 1) return;
    const plain = out.length, tk = tokens[start], origins = tk.macroOrigins || [];
    out.push({ callee: name, kind: origins.length ? 'macro' : 'direct', line: tk.line, col: tk.col, cond: tk.cond,
      via: origins.length ? origins.join(' > ') : undefined, macroChain: origins.slice() });
    scanInner(tokens.slice(start + 2, end - 1));
    for (let k = plain; k < out.length; k++) out[k].ifDeclared ??= name;
  };
  const recordDispatch = (ref, token, requirements) => {
    const { receiver, member, path, indexExprs, via, firstOp } = ref;
    const table = ctx.fnptr?.get(receiver);
    const map = table?.map || table;
    const target = path.length === 1 && member && map && Object.hasOwn(map, member) ? map[member] : null;
    out.push({
      callee: target, receiver, member, path, indexExprs, firstOp,
      kind: target ? 'fnptr' : indexExprs.length ? 'fnptr_indexed' : member ? 'unknown' : 'fnptr_ptr',
      ...requirements, line: token.line, col: token.col, cond: token.cond,
      via: path.length ? via : `(*${receiver})`,
      macroChain: (token.macroOrigins || []).slice(),
    });
  };
  // 记住每个调用由哪个 token 产生，最后统一换成求值编号。
  const start = out.length, placed = [], breaks = new Set();
  let emitted = start, at = 0;
  const place = () => {
    if (out.length > emitted) placed.push([emitted, out.length, at]);
    emitted = out.length;
  };
  for (let i = 0; i < tokens.length; i++) {
    place();
    at = i;
    if (!macroChain.length && (i === 0 || [';', '{', '}'].includes(tokens[i - 1].v))) {
      i = skipPointerDeclarator(tokens, i, closeOf);
      if (i >= tokens.length) break;
    }
    const tk = tokens[i];

    if (UNEVALUATED.has(tk.v) && tokens[i + 1]?.v === '(') {
      i = collectArgs(tokens, i + 1)[1] - 1;
      continue;
    }
    // _Generic 按类型选一个分支。类型未知，各分支都是可能的目标；控制表达式不求值。
    if (tk.v === '_Generic' && tokens[i + 1]?.v === '(') {
      const [args, next] = collectArgs(tokens, i + 1);
      for (const arg of args.slice(1)) {
        const value = arg.slice(arg.findIndex(t => t.v === ':') + 1);
        if (tokens[next]?.v !== '(' || value.length !== 1) { scanCalls(value, ctx, out, macroChain); continue; }
        // 选中的函数名和后面的实参拼成调用；实参只在下面统一扫描一次。
        const { t, v, s, e, cond, macroOrigins } = value[0];
        const call = [makeToken(t, v, s, e, tk.line, tk.col, cond, macroOrigins),
          ...['(', ')'].map(paren => makeToken('punct', paren, e, e, tk.line, tk.col, cond, undefined))];
        scanCalls(call, ctx, out, macroChain);
      }
      if (tokens[next]?.v === '(') chainedArgs.set(next, null);
      i = next - 1;
      continue;
    }
    // sizeof 普通操作数不求值，变长数组类型的维度除外。
    if (tk.t === 'id' && tk.v === 'sizeof' && tokens[i + 1]?.v === '(') {
      const [args, next] = collectArgs(tokens, i + 1);
      if (next > i + 1) {
        if (args?.length === 1) scanSizeofBounds(args[0], ctx, out, macroChain);
        i = next - 1;
        continue;
      }
    }

    // 括号包裹调用：(fn)()、(*fp)()、(*z[idx])()、(*e[r][c])()
    if (tk.v === '(') {
      const close = closeOf[i] + 1;
      if (close && tokens[close]?.v === '(') {
        const prev = tokens[i - 1];
        const castType = chainedArgs.get(i);
        if (prev?.t === 'id' && conditionKeywords.has(prev.v)) continue;
        if (castType === null || prev?.v === ']' || (prev?.t === 'id' && !KEYWORDS.has(prev.v))) {
          chainedArgs.set(close, null);
          continue;
        }
        const requiresType = castType ? { requiresTypes: [castType] } : {};
        let inner = stripOuterParens(tokens.slice(i + 1, close - 1));
        const name = inner.length === 1 ? inner[0] : null;
        // (FN)() 中 FN 可为对象宏，多层别名按调用行展开；括号隔开了函数式宏与实参。
        if (name?.t === 'id' && ctx.macros.get(name.v, name.line)?.params === null) {
          inner = stripOuterParens(expandSeq(inner, ctx.macros));
        }
        if (inner.length === 1 && inner[0].t === 'id' && !KEYWORDS.has(inner[0].v) && !isStandardTypeName(inner[0].v)) {
          const calleeTok = inner[0];
          if (ctx.pointers.has(calleeTok.v)) {
            recordPointer(calleeTok.v, calleeTok);
            chainedArgs.set(close, null);
            i = close - 1;
            continue;
          }
          const origins = calleeTok.macroOrigins || [];
          out.push({
            callee: calleeTok.v,
            parenthesized: true,
            ...requiresType,
            kind: origins.length ? 'macro' : 'direct',
            line: calleeTok.line, col: calleeTok.col,
            cond: calleeTok.cond,
            via: origins.length ? origins.join(' > ') : undefined,
            macroChain: origins.slice(),
          });
          chainedArgs.set(close, calleeTok);
          i = close - 1;
          continue;
        }
        if (inner.length >= 2 && inner[0].v === '*') {
          const deref = stripOuterParens(inner.slice(1));
          const ref = dispatchReference(deref, deref.length - 1, ctx.macros, ctx.enumValues);
          if (ref?.start === 0 && (ref.path.length || deref.length === 1)) {
            // 下标和复杂接收表达式本身也可能包含调用。
            scanInner(deref);
            recordDispatch(ref, tk, requiresType);
            chainedArgs.set(close, null);
            i = close - 1;
            continue;
          }
        }
      }
    }

    // 同一种路径表示覆盖 rows[i].sub.fn()、ops.slots[i]() 与纯数组调用。
    if (tokens[i + 1]?.v === '(' &&
        (tk.v === ']' || (tk.t === 'id' && ['.', '->'].includes(tokens[i - 1]?.v)))) {
      const ref = dispatchReference(tokens, i, ctx.macros, ctx.enumValues);
      if (ref) recordDispatch(ref, tk);
      continue;
    }

    if (tk.t !== 'id') continue;
    if (KEYWORDS.has(tk.v)) continue;

    // 宏调用：按当前行号查定义（修复同文件 #undef / 重定义宏错连）
    const m = ctx.macros.get(tk.v, tk.line);
    if (m && macroChain.length < 64 && !macroChain.includes(tk.v)) {
      if (m.params === null) {
        // 对象宏也可能是函数别名：展开时必须带上调用括号和实参，
        // 否则只剩一个裸函数名，递归扫描无法识别调用。
        const call = tokens[i + 1]?.v === '(' ? collectArgs(tokens, i + 1) : null;
        const next = call?.[0] ? call[1] : i + 1;
        if (m.tentative) {
          const origins = [...(tk.macroOrigins || []), tk.v];
          const body = m.body.map(t => makeToken(t.t, t.v, t.s, t.e, tk.line, tk.col, tk.cond, origins));
          scanUndecided(tk.v, i, next, [...body, ...tokens.slice(i + 1, next)]);
          i = next - 1;
          continue;
        }
        const expanded = expandSeq(tokens.slice(i, next), ctx.macros);
        scanCalls(expanded, ctx, out, [...macroChain, tk.v]);
        // TX_RESTORE 这类宏自带分号，用的时候后面不再写。
        if (expanded.at(-1)?.v === ';' || expanded.at(-1)?.v === '}') breaks.add(next - 1);
        i = next - 1;
        continue;
      }
      if (tokens[i + 1] && tokens[i + 1].v === '(') {
        const [args, next] = collectArgs(tokens, i + 1);
        if (args && m.tentative) {
          const settled = { get: (name, line) => name === tk.v ? m.with({ tentative: false }) : ctx.macros.get(name, line) };
          scanUndecided(tk.v, i, next, expandSeq(tokens.slice(i, next), settled));
          i = next - 1;
          continue;
        }
        if (args) {
          let expanded = expandSeq(tokens.slice(i, next), ctx.macros);
          let endIdx = next;
          // 函数式宏返回函数名后外层紧跟 ()（如 ID(A)() 或 CAT(P, X)()）：拼入后续调用括号一起扫描。
          if (expanded.length && expanded[expanded.length - 1].t === 'id' && tokens[next]?.v === '(') {
            const [outerArgs, outerNext] = collectArgs(tokens, next);
            if (outerArgs) {
              expanded = [...expanded, ...tokens.slice(next, outerNext)];
              endIdx = outerNext;
            }
          }
          scanCalls(expanded, ctx, out, [...macroChain, tk.v]);
          if (expanded.at(-1)?.v === ';' || expanded.at(-1)?.v === '}') breaks.add(endIdx - 1);
          i = endIdx - 1;
          continue;
        }
      }
    }

    // 普通调用
    const open = tokens[i + 1]?.v === '<' ? templateArguments(tokens, i + 1) : i + 1;
    if (tokens[open]?.v === '(') {
      const prev = tokens[i - 1];
      if (prev && (prev.v === '.' || prev.v === '->')) continue;
      if (isStandardTypeName(tk.v) || isLocalDeclaration(tokens, i, ctx.macros)) continue;
      if (ctx.pointers.has(tk.v)) { recordPointer(tk.v, tk); continue; }
      const origins = tk.macroOrigins || [];
      const { scope } = prev?.v === '::' ? qualifierBefore(tokens, i) : { scope: '' };
      out.push({
        callee: scope ? scope + '::' + tk.v : tk.v,
        kind: origins.length ? 'macro' : 'direct',
        line: tk.line, col: tk.col,
        cond: tk.cond,
        via: origins.length ? origins.join(' > ') : undefined,
        macroChain: origins.slice(),
      });
    }
  }
  place();
  if (out.length - start > 1) {
    const ranks = evaluationRanks(tokens, closeOf, statementEnd, new Set(placed.map(([, , i]) => i)), breaks);
    for (const [from, to, i] of placed) for (let k = from; k < to; k++) out[k].steps = [ranks[i], ...(out[k].steps || [])];
  }
  return out;
}
