/**
 * 单文件提取：源码 → 事实（facts）。
 *
 * 链接阶段只认事实，不再碰源码和 token，所以事实可以来自本次解析、别的线程或磁盘缓存。
 * 约定：
 * - 事实是普通数据，能经 pack 往返。同一份事实内的作用域、声明 token 靠引用相等判断，不能拆开序列化；
 * - 链接会改写事实里的对象，每次链接都要用新的一份；
 * - 提取只能通过参数里的 macros 和 imports 得知别的文件，不得再读其他全局状态。
 *   增量解析据此判断事实是否仍然有效，绕过它会留下过期结果。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { collectTaskEvidence } from '../task-periods.js';
import { staticSchedule } from '../tcu-schedule.js';
import { assignCallGroups } from '../call-sequence.js';
import { taskDeclarations } from '../task-declarations.js';
import { lex } from '../lexer.js';
import { collectDispatchDeclarations, collectEnumValues, findDispatchWrites, findFunctions, findFnPtrTables, findTypedefs, matchBrace, scanCalls, statementEnd } from '../extract.js';
import { expandSeq } from '../preproc.js';
import { callNestingTokens, hasNestedCall } from '../detect-tasks.js';
import { decodeSource } from '../source-files.js';
import { content } from './builtin-variants.js';

const MAX_FILE_BYTES = 8 * 1024 * 1024;

export const sourceHash = buf => createHash('sha1').update(buf).digest('base64');

/** 读取并解码一个文件。读不了、过大或疑似二进制时返回 { warning }，不让整次索引失败。 */
export function readSource({ rel, abs, bytes, isHeader }) {
  const tooLarge = size => ({ warning: { file: rel, error: `文件过大（${(size / 1048576).toFixed(1)} MB），已跳过` } });
  let buf, externalPath;
  try {
    const size = bytes ?? fs.statSync(abs).size;
    if (size > MAX_FILE_BYTES) return tooLarge(size);
    if (isHeader && (rel.startsWith('../') || path.isAbsolute(rel))) externalPath = fs.realpathSync(abs);
    buf = fs.readFileSync(externalPath || abs);
    if (buf.length > MAX_FILE_BYTES) return tooLarge(buf.length);
  } catch (err) {
    // 权限不足、被占用、扫描期间被删
    return { warning: { file: rel, error: `读取失败：${err.message}` } };
  }
  // UTF-16 源码（带 BOM）里 ASCII 字符后面就是 0x00，不能按二进制跳过
  const isUtf16 = buf.length >= 2 &&
    ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
  if (!isUtf16 && buf.includes(0)) return { warning: { file: rel, error: '疑似二进制文件（含 \\0），已跳过' } };
  return { text: decodeSource(buf), hash: sourceHash(buf), externalPath };
}

export function lexSource(text, rel) {
  const original = lex(text, rel);
  const taskDefs = taskDeclarations(text, original);
  return { tokens: taskDefs.names.size ? lex(taskDefs.source, rel) : original, taskDefs, bytes: text.length };
}

function outerLoopRanges(tokens) {
  const ranges = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!['for', 'while', 'do'].includes(tokens[i].v)) continue;
    const start = tokens[i];
    i = statementEnd(tokens, i) - 1;
    const at = ({ line, col }) => ({ line, col });
    ranges.push({ start: at(start), end: at(tokens[i]) });
  }
  return ranges;
}

// ---------------- 全局 / 静态变量 ----------------

const TYPE_KW = new Set([
  'void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned',
  'const', 'volatile', 'static', 'extern', 'register', 'auto', 'struct', 'union',
  'enum', 'inline', 'typedef', '_Bool', 'bool', 'size_t',
  'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'int8_t', 'int16_t', 'int32_t', 'int64_t',
]);

/** 解析一条文件作用域的声明，判断它是不是变量定义 */
function parseVarDecl(stmt, file) {
  if (!stmt.length) return null;
  if (stmt.some((t) => t.v === '(')) return null; // 函数声明 / 宏
  if (stmt.some((t) => t.v === 'typedef')) return null; // 类型别名

  let nameTok = null;
  let hasType = false;
  for (let i = 0; i < stmt.length; i++) {
    const t = stmt[i];
    if (t.t !== 'id') continue;
    if (TYPE_KW.has(t.v)) {
      hasType = true;
      continue;
    }
    const next = stmt[i + 1];
    if (!next || [';', '=', '[', ','].includes(next.v)) {
      nameTok = t;
      break;
    }
  }
  if (!hasType || !nameTok) return null;

  const words = stmt.filter((t) => t.t === 'id').map((t) => t.v);
  return {
    name: nameTok.v,
    file,
    line: nameTok.line,
    isStatic: words.includes('static'),
    isExtern: words.includes('extern'),
    isConst: words.includes('const'),
    typeText: words.filter((w) => TYPE_KW.has(w) && w !== 'static' && w !== 'extern').join(' '),
    tentative: nameTok === stmt.at(-1),
  };
}

/** 提取文件作用域（花括号深度 0）的变量声明 */
function findGlobalVars(tokens, file) {
  const out = [];
  let depth = 0;
  let stmt = [];
  const flush = () => {
    const d = parseVarDecl(stmt, file);
    if (d) out.push(d);
    stmt = [];
  };
  for (const tk of tokens) {
    if (tk.t === 'preproc') continue;
    if (tk.v === '{') {
      if (depth === 0) stmt = []; // 进入函数体 / 结构体，丢掉声明头
      depth++;
      continue;
    }
    if (tk.v === '}') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    if (tk.v === ';') {
      flush();
      continue;
    }
    stmt.push(tk);
  }
  return out;
}

const WRITE_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);

/**
 * 判断 tokens[i] 处的变量引用是「纯写」「读写」还是「读」。
 * 需要穿过成员链（a.b.c）和数组下标（a[i][j]），再看紧跟的运算符。
 * 注意 lexer 把 `==` 识别为单独的 token，所以 `=` 一定是赋值。
 */
function writeKind(tokens, i) {
  let j = i + 1;
  while (j < tokens.length) {
    const v = tokens[j].v;
    if (v === '.' || v === '->') {
      j += 2;
      continue;
    }
    if (v === '[') {
      let d = 0;
      for (; j < tokens.length; j++) {
        if (tokens[j].v === '[') d++;
        else if (tokens[j].v === ']') {
          d--;
          if (d === 0) {
            j++;
            break;
          }
        }
      }
      continue;
    }
    break;
  }
  const op = tokens[j];
  if (!op) return null;
  if (op.v === '=') return 'write';
  if (WRITE_OPS.has(op.v)) return 'readwrite'; // += 之类，先读旧值再写
  if (op.v === '++' || op.v === '--') return 'readwrite';
  return null;
}

/** 先按名字归并引用与首次出现的行号，等全局定义收齐后再解析变量身份。 */
function variableMentions(bodyTokens) {
  const hits = new Map();
  for (let i = 0; i < bodyTokens.length; i++) {
    const t = bodyTokens[i];
    if (t.t !== 'id') continue;
    const name = t.v;
    let rec = hits.get(name);
    if (rec?.read && rec.write) continue;
    const prev = bodyTokens[i - 1];
    if (prev && (prev.v === '.' || prev.v === '->')) continue; // 成员名
    const next = bodyTokens[i + 1];
    if (next && next.v === '(') continue; // 函数调用

    if (!rec) {
      rec = { name, line: t.line, read: false, write: false };
      hits.set(name, rec);
    }
    const kind = writeKind(bodyTokens, i);
    if (kind === 'write') rec.write = true;
    else if (kind === 'readwrite') {
      rec.write = true;
      rec.read = true;
    } else if (prev && (prev.v === '++' || prev.v === '--')) {
      rec.write = true;
      rec.read = true;
    } else if (prev && prev.v === '&') {
      // 取地址交给别的函数写，保守算作写
      rec.write = true;
    } else {
      rec.read = true;
    }
  }
  return [...hits.values()];
}

// ---------------- 函数体 ----------------

const INDIRECT = new Set(['unknown', 'fnptr_indexed', 'fnptr_ptr']);
const typeDependent = call => call.parenthesized || call.requiresTypes || call.ifDeclared || call.unlessDeclared;

const sourcesOf = (macros, name, line) => (macros.sources ? macros.sources(name, line) : [macros.get(name, line)].filter(Boolean));

/** 标出调用的宏定义来源、求值次序分组和周期证据。类型未定的调用等链接时定案。 */
export function annotateCalls(record, body, macros, { settled = false } = {}) {
  const { fn, calls } = record;
  for (const call of calls) {
    call.macroDefinitions = (call.macroChain || []).flatMap(name =>
      sourcesOf(macros, name, call.line).map(def => `header::${def.file}::${name}`));
  }
  record.taskEvidence = collectTaskEvidence(fn, body, macros, calls);
  // 嵌套判断只看括号和它前面的名字，不必留下整个函数体。
  const nesting = calls.length > 1 ? callNestingTokens(body).map(({ v }) => ({ v })) : [];
  record.nesting = null;
  if (!settled && calls.some(typeDependent)) record.unsettled = { nesting };
  else groupRecord(record, nesting);
}

function groupRecord(record, nesting) {
  const { fn, calls } = record;
  // 成员调用要等函数指针表齐全后匹配。
  const deferred = calls.length > 1 && calls.some(call => INDIRECT.has(call.kind));
  if (!deferred && calls.length > 1 && hasNestedCall(nesting, calls)) fn.hasNestedCalls = true;
  record.nesting = deferred ? nesting : null;
  assignCallGroups(calls);
  // 求值编号只用来分组，留着会让每个调用的缓存大一倍。
  if (calls.some(call => call.steps)) record.calls = calls.map(({ steps, ...call }) => call);
}

/** 类型别名收齐后去掉其实是类型转换的调用。 */
export function settleCalls(record, isCast) {
  const { unsettled } = record;
  if (!unsettled) return;
  delete record.unsettled;
  const kept = record.calls.map(call => !isCast(call));
  const evidence = record.taskEvidence;
  if (kept.includes(false)) {
    record.calls = record.calls.filter((_, i) => kept[i]);
    if (evidence) {
      const at = new Set(record.calls.map(call => `${call.line}:${call.col}`));
      evidence.callDividers = evidence.callDividers.filter(site => at.has(`${site.line}:${site.col}`));
      if (!evidence.registrations.length && !evidence.intervals.length && !evidence.counterIncrements.length &&
          !evidence.callDividers.length && !evidence.criticalAccess?.length) record.taskEvidence = null;
    }
  }
  groupRecord(record, unsettled.nesting);
}

/**
 * 随变体变化的文件，同一函数在各组世界里的调用分别提取，记在 record.parts 上；类型定案后合并成一份。
 * 合并后的调用带 worlds，不带的在函数存在的所有世界里都成立。
 */
export function mergeParts(record, space) {
  const { fn, parts } = record;
  delete record.parts;
  // 主记录含全部条件分支，用它的求值次序给各组调用统一编号，同一处调用在各车型下的写法共用一个次序。
  const siteOf = call => `${call.line}:${call.col}`, groupAt = new Map();
  for (const call of record.calls) groupAt.set(siteOf(call), Math.min(call.orderGroup, groupAt.get(siteOf(call)) ?? Infinity));
  const merged = new Map();
  let present = 0n;
  for (const { worlds, calls } of parts) {
    present |= worlds;
    const ordered = [...calls].sort((a, b) => a.orderGroup - b.orderGroup), rankAt = new Map(), seen = new Map();
    let before = 0;
    for (const call of ordered) {
      // 只在某个车型的宏体里才有的调用，主记录里没有位置，排在同组的前一个调用之后。
      const site = siteOf(call), place = groupAt.get(site) ?? before + 0.5;
      before = groupAt.get(site) ?? before;
      if (!rankAt.has(site)) rankAt.set(site, new Map());
      const ranks = rankAt.get(site);
      if (!ranks.has(call.orderGroup)) ranks.set(call.orderGroup, ranks.size);
      const { macroDefinitions, orderGroup, ...identity } = call;
      const text = JSON.stringify(identity), nth = seen.get(text) ?? 0, key = `${nth}\0${text}`;
      seen.set(text, nth + 1);
      const prior = merged.get(key);
      if (prior) {
        prior.worlds |= worlds;
        if (macroDefinitions.some(id => !prior.macroDefinitions.includes(id))) prior.macroDefinitions = [...new Set([...prior.macroDefinitions, ...macroDefinitions])];
      } else merged.set(key, { ...call, worlds, orderGroup: place + ranks.get(orderGroup) / 4096 });
    }
  }
  // 整个定义处在车型条件编译里的公共函数只存在于这些变体。
  if (present && present !== space.mask(fn.file)) fn.variants = space.keys(present);
  const places = [...new Set([...merged.values()].map(call => call.orderGroup))].sort((a, b) => a - b);
  const groups = new Map(places.map((place, i) => [place, i + 1]));
  record.calls = [...merged.values()].sort((a, b) => a.orderGroup - b.orderGroup).map(({ worlds, ...call }) =>
    ({ ...call, orderGroup: groups.get(call.orderGroup), ...(worlds !== present && { worlds }) }));
}

/** 文件里的函数定义，同名的归在一起：#if / #else 两个分支各写一遍时，会编译的那份在前。条件相同的是重载，照旧只取第一份。 */
function definitionsByName(tokens, rel) {
  const found = new Map();
  for (const fn of findFunctions(tokens, rel)) {
    const twins = found.get(fn.name);
    if (!twins) found.set(fn.name, [fn]);
    else if (twins.every(({ cond }) => cond !== fn.cond)) twins.push(fn);
  }
  return found.values();
}
/** 几份定义在图上是同一个节点，函数体依次接在一起分析，每处调用带着自己的条件。 */
function bodiesOf(tokens, fn, twins) {
  const bodyOf = ({ bodyStart, bodyEnd }) => tokens.slice(bodyStart + 1, bodyEnd);
  if (!twins.length) return { body: bodyOf(fn), params: fn.params };
  const all = [fn, ...twins];
  return { body: all.flatMap(bodyOf), params: [...new Set(all.flatMap(({ params }) => params))] };
}

/** 两次展开时看到的宏定义是否相同，连同宏体里会继续展开的名字。 */
function sameMacros(a, b) {
  const known = new Map();
  let positional;
  const same = (name, line, open) => {
    if (open.has(name)) return true;
    open.add(name);
    positional ||= a.changes.has(name) || b.changes.has(name);
    const def = a.get(name, line);
    return content(def) === content(b.get(name, line)) && !(def?.body || []).some(token => token.t === 'id' && !same(token.v, line, open));
  };
  return (name, line) => {
    if (known.has(name)) return known.get(name);
    positional = false;
    const result = same(name, line, new Set());
    // 本文件自己定义的宏与位置有关，不记住结论。
    if (!positional) known.set(name, result);
    return result;
  };
}

const sameBinding = (a = [], b = []) => a.length === b.length &&
  a.every(({ token, value }, i) => value === b[i].value && token.line === b[i].token.line && token.col === b[i].token.col);

/** 函数体、用到的宏和枚举都相同时，提取出的调用也必然相同。 */
function unchangedIn(main, scope, bindings) {
  const sameMacro = sameMacros(main.scope, scope), sameEnum = new Map();
  const unchanged = (name, line) => {
    if (!sameEnum.has(name)) sameEnum.set(name, sameBinding(main.bindings.get(name), bindings.get(name)));
    return sameEnum.get(name) && sameMacro(name, line);
  };
  return (fn, body) => {
    const known = main.records.get(fn.name)?.fn, from = known?.bodyStart + 1;
    return known?.line === fn.line && known.bodyEnd - from === body.length && known.params.join() === fn.params.join() && body.every((token, i) => {
      const { v, line, col, cond } = main.tokens[from + i];
      return token.v === v && token.line === line && token.col === col && token.cond === cond && (token.t !== 'id' || unchanged(v, line));
    });
  };
}
const SAME = Symbol('与主记录相同');

/**
 * 一组世界里展开出来的函数调用和文件作用域的分派表。没有受影响的函数不再扫描，记作 SAME。
 * @param {{tokens:Array,scope:object,enumValues:object,bindings:Map,records:Map}} main 主记录用的 token、宏作用域和枚举，以及各函数的主记录
 */
export function extractPart({ worlds, tokens, scope }, rel, imports, main) {
  const { enumValues, bindings } = collectEnumValues(tokens, scope, imports);
  const functions = new Map(), pendingFields = [], unchanged = unchangedIn(main, scope, bindings);
  for (const [fn, ...twins] of definitionsByName(tokens, rel)) {
    const { body, params } = bodiesOf(tokens, fn, twins), record = { fn, calls: [], lines: [fn, ...twins].map(({ line }) => line) };
    if (!twins.length && !main.records.get(fn.name)?.fn.branches && unchanged(fn, body)) {
      functions.set(fn.name, SAME);
      continue;
    }
    scanCalls(body, { macros: scope, enumValues, params }, record.calls);
    annotateCalls(record, body, scope);
    functions.set(fn.name, record);
  }
  const tables = [...findFnPtrTables(tokens, rel, { macros: scope, pendingFields, enumValues })]
    .map(([name, table]) => ({ name, table, text: tableText({ tokens, scope, enumValues }, table) }));
  return { worlds, functions, tables, initializers: pendingFields.map(pending => withEnums(pending, enumValues)) };
}

/** 初始化式里的宏和用作下标的枚举也可能随变体不同，内容一致的表只保留一份。 */
function tableText({ tokens, scope, enumValues }, table) {
  let open = tokens.indexOf(table.declaration);
  while (tokens[open].v !== '{') open++;
  return expandSeq(tokens.slice(open, matchBrace(tokens, open)), scope)
    .map(token => (token.t === 'id' && enumValues.has(token.v, token) ? `${token.v}=${enumValues.get(token.v, token)}` : token.v)).join(' ');
}

/** 把各组世界的提取结果并入主记录。main 见 extractPart。 */
export function addVariantParts(facts, main, parts, space) {
  for (const record of facts.functions) {
    // 按条件各写了一遍的函数，每一份各在哪些世界里编译。
    for (const branch of record.fn.branches || []) branch.worlds = parts.reduce((mask, { worlds, functions }) => (functions.get(record.fn.name)?.lines?.includes(branch.line) ? mask | worlds : mask), 0n);
    const found = parts.map(({ worlds, functions }) => ({ worlds, part: functions.get(record.fn.name) }));
    if (found.every(({ part }) => part === SAME)) continue;
    const { fn, calls, unsettled } = record, same = { fn, calls, taskEvidence: null, ...(unsettled && { unsettled }) };
    record.parts = found.flatMap(({ worlds, part }) => (part ? [{ worlds, ...(part === SAME ? same : part) }] : []));
    if (!record.unsettled && !record.parts.some(part => part.unsettled)) mergeParts(record, space);
  }
  const versions = new Map(), kept = new Set(facts.tables);
  for (const { worlds, tables } of parts) for (const { name, table, text } of tables) {
    if (!versions.has(name)) versions.set(name, new Map());
    const byText = versions.get(name);
    if (byText.has(text)) byText.get(text).worlds |= worlds;
    else byText.set(text, Object.assign(table, { worlds }));
  }
  const extra = [];
  facts.tables = facts.tables.map((table) => {
    const found = !table.functionId && versions.get(table.name);
    if (!found || (found.size === 1 && found.has(tableText(main, table)))) return table;
    const [first, ...others] = found.values();
    kept.delete(table);
    for (const version of [first, ...others]) kept.add(version);
    extra.push(...others);
    return first;
  });
  facts.tables.push(...extra);
  facts.initializers = [...facts.initializers, ...parts.flatMap(part => part.initializers)].filter(({ table }) => kept.has(table));
}

/**
 * 初始化器里的标识符各自对应的枚举值。延后填表时不再需要整份文件的枚举作用域。
 * names 与 designated 供链接阶段判断这张表有没有可能装着函数，数据表不必逐项展开。
 */
function withEnums({ table, tokens, shape }, enumValues) {
  return {
    table, shape,
    names: [...new Set(tokens.filter(token => token.t === 'id').map(token => token.v))],
    designated: tokens.some((token, i) => token.v === '.' && tokens[i + 1]?.t === 'id'),
    tokens: tokens.map(token => ({ t: token.t, v: token.v, line: token.line, col: token.col,
      ...(token.t === 'id' && enumValues.has(token.v, token) && { enum: enumValues.get(token.v, token) }) })),
  };
}
export const tokenEnums = { has: (_, token) => 'enum' in token, get: (_, token) => token.enum };

/**
 * 提取一个文件的事实。
 * @param {{rel:string,isHeader:boolean}} file
 * @param {{taskDefs:object,bytes:number}} input lexSource 的结果
 * @param {{tokens:Array,includes:Array}} result 预处理结果
 * @param {object} macros 本文件的宏作用域，未定义的名字向外查头文件宏表
 * @param {object} known collectEnumValues 的结果，含各 include 带入的枚举值
 */
export function extractFile({ rel, isHeader }, { taskDefs, bytes }, { tokens, includes }, macros, known,
  { dispatchPolicy = 'expand', pruneInactive = false } = {}) {
  const { enumValues, fileValues } = known;
  const typedefs = findTypedefs(tokens, macros, enumValues);
  const facts = {
    rel, isHeader, bytes, includes,
    macros: [...macros.changes],
    enums: isHeader ? fileValues : null,
    typedefs,
    scheduleRows: staticSchedule(tokens, rel, macros),
    functions: [], tables: [], initializers: [],
    prototypes: [], declarations: new Map(), aliasUses: [],
    variables: [], tentative: [],
  };
  const { aliasUses } = facts;
  const pendingFields = [];
  const tableOptions = { macros, pendingFields, enumValues };
  const dispatchScopes = new Set();
  for (const [fn, ...twins] of definitionsByName(tokens, rel)) {
    if (taskDefs.isrs.has(fn.name)) fn.isrDeclaration = true;
    else if (taskDefs.names.has(fn.name)) fn.taskDeclaration = true;
    for (let k = fn.bodyStart - 1; k >= 0 && ![';', '{', '}'].includes(tokens[k].v); k--) {
      if (tokens[k].v === '__interrupt' || tokens[k].v === '_interrupt') fn.isrDeclaration = true;
      // __weak、WEAK 或 __attribute__((weak))：只在没有别的定义时才用。
      else if (tokens[k].t === 'id' && /^_*weak_*$/i.test(tokens[k].v)) fn.isWeak = true;
    }
    fn.id = `${fn.file}::${fn.name}`;
    // 其余几份的位置和条件记在节点上，界面据此逐份列出。
    if (twins.length) fn.branches = twins.map(({ line, endLine, cond }) => ({ line, endLine, ...(cond && { cond }) }));
    const { body, params } = bodiesOf(tokens, fn, twins);
    const localTables = findFnPtrTables(body, rel, { ...tableOptions, functionId: fn.id });
    for (const table of localTables.values()) facts.tables.push(table);
    const calls = [];
    scanCalls(body, { macros, enumValues, params }, calls);
    const writes = findDispatchWrites(body, macros, aliasUses, enumValues);
    if (localTables.size || writes.length || calls.length || params.length) for (const { bodyStart } of [fn, ...twins]) dispatchScopes.add(tokens[bodyStart]);
    const record = { fn, calls, writes, mentions: variableMentions(body) };
    if (dispatchPolicy === 'expand' && writes.some(w => !w.path.length && w.rhsTargets?.length)) {
      record.loops = outerLoopRanges(body);
    }
    annotateCalls(record, body, macros);
    facts.functions.push(record);
  }
  for (const table of findFnPtrTables(tokens, rel, tableOptions).values()) facts.tables.push(table);
  facts.initializers = pendingFields.map(pending => withEnums(pending, enumValues));
  collectDispatchDeclarations(tokens, dispatchScopes, (binding) => {
    const { declaration } = binding;
    // 文件作用域的函数原型数量最多，只需要名字和位置，按 [名字, 行, 列] 平铺。
    if (binding.isFunction && binding.fileScope) {
      facts.prototypes.push(declaration.v, declaration.line, declaration.col);
      return;
    }
    if (!facts.declarations.has(declaration.v)) facts.declarations.set(declaration.v, []);
    const declarations = facts.declarations.get(declaration.v);
    if (!pruneInactive && binding.alias && declaration.cond) {
      const previous = declarations.findLast(d => d.scope === binding.scope);
      if (previous?.alias) {
        binding.uncertain = true;
        binding.alternatives = [previous.alias, ...(previous.alternatives || [])];
      }
    }
    declarations.push({ ...binding, file: rel });
  }, macros, enumValues);
  for (const v of findGlobalVars(tokens, rel)) {
    // 变量的 id 取决于车型划分，划分可以在文件不变时改变，所以等链接时再定。
    if (v.tentative) {
      // 无初始化声明可绑定 tick；画布变量依旧等按需数据流索引确认。
      facts.tentative.push({ name: v.name, isStatic: v.isStatic });
      continue;
    }
    delete v.tentative;
    v.kind = 'var';
    v.params = [];
    facts.variables.push(v);
  }
  return facts;
}
