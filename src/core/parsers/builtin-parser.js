import { dependencyStamp } from './clang-config.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { preprocessProfile } from './builtin-includes.js';
import { collectTaskEvidence, applyTaskEvidence } from '../task-periods.js';
import { applyStaticSchedule, staticSchedule } from '../tcu-schedule.js';
import { assignCallGroups } from '../call-sequence.js';
import { taskDeclarations } from '../task-declarations.js';
import { lex } from '../lexer.js';
import { expandSeq, fileMacroScope, preprocess } from '../preproc.js';
import { collectDispatchDeclarations, collectEnumValues, findDispatchWrites, findFunctions, findFnPtrTables, findTypedefs, matchBrace, scanCalls, statementEnd } from '../extract.js';
import { headerSymbols } from '../header-symbols.js';
import { callNestingTokens, hasNestedCall } from '../detect-tasks.js';

import { HDR_EXT, listSourceFiles, decodeSource } from '../source-files.js';
import { buildBuiltinDataflow } from './builtin-dataflow.js';
import { definitionsOf, fingerprint, macroDiff } from './builtin-comparison.js';
import { macroContexts } from './builtin-variants.js';
import { detectProjectVariants, exclusive, isHostSimFile, isTestFile, linkVariables, nodeWorlds, splitWorlds, variableId, variantIndex } from '../variants.js';

function outerLoopRanges(tokens) {
  const ranges = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!['for', 'while', 'do'].includes(tokens[i].v)) continue;
    const start = tokens[i];
    i = statementEnd(tokens, i) - 1;
    ranges.push({ start, end: tokens[i] });
  }
  return ranges;
}

function sharedDirectoryDepth(directory, file) {
  const parts = file.split('/');
  let depth = 0;
  while (depth < directory.length && depth < parts.length - 1 && directory[depth] === parts[depth]) depth++;
  return depth;
}

/** include 目标 → 工程内头文件。后缀匹配到多份时，互斥变体按世界各取一份，其余歧义不猜。 */
function headerResolver(paths, space) {
  const suffixes = new Map();
  for (const rel of paths) {
    for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) {
      const suffix = rel.slice(slash + 1);
      if (suffixes.has(suffix)) suffixes.get(suffix).push(rel);
      else suffixes.set(suffix, [rel]);
    }
  }
  const found = new Map();
  return ({ file, target, resolved }, worlds = space.mask(file)) => {
    if (resolved !== undefined) return resolved ? [resolved] : [];
    const normalized = path.posix.normalize(target.replace(/\\/g, '/'));
    const relative = path.posix.join(path.posix.dirname(file), normalized);
    if (paths.has(relative)) return [relative];
    if (paths.has(normalized)) return [normalized];
    const matches = suffixes.get(normalized) || [];
    if (matches.length < 2 || space.none) return matches.length === 1 ? matches : [];
    const key = `${worlds}\0${normalized}`;
    if (!found.has(key)) {
      const fit = matches.filter(rel => space.mask(rel) & worlds);
      found.set(key, exclusive(space, fit.map(rel => ({ file: rel }))) ? fit : []);
    }
    return found.get(key);
  };
}

function includedHeaders(paths, includes, space) {
  const resolve = headerResolver(paths, space);
  const direct = new Map();
  for (const entry of includes) for (const header of resolve(entry)) {
    if (!direct.has(entry.file)) direct.set(entry.file, new Set());
    direct.get(entry.file).add(header);
  }
  const closure = new Map();
  const byIncludes = new Map();
  return (file, header) => {
    if (!direct.has(file)) return false;
    if (!closure.has(file)) {
      const entries = direct.get(file), worlds = space.mask(file);
      const key = JSON.stringify([space.tag(file), ...[...entries].sort()]);
      if (!byIncludes.has(key)) {
        const reachable = new Set(entries);
        for (const included of reachable) {
          for (const nested of direct.get(included) || []) if (space.mask(nested) & worlds) reachable.add(nested);
        }
        byIncludes.set(key, reachable);
      }
      closure.set(file, byIncludes.get(key));
    }
    return closure.get(file).has(header);
  };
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

/**
 * @param {string} root 工程根目录
 * @returns {object} model
 */
function buildBuiltinIndex(root, sourceFiles = null, scan = null, parserOptions = {}) {
  const t0 = Date.now();
  // 比较时仅替换文件来源，符号身份和层级仍相对于总代码目录。
  const rawFiles = scan?.files ?? (sourceFiles
    ? [...sourceFiles].map(([rel, abs]) => ({ rel, abs, isHeader: HDR_EXT.test(rel) }))
    : listSourceFiles(root).map((abs) => ({ rel: path.relative(root, abs).replace(/\\/g, '/'), abs, isHeader: HDR_EXT.test(abs) })));
  const pathKey = rel => {
    const normalized = path.posix.normalize(rel.replace(/\\/g, '/'));
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const activeSet = Array.isArray(parserOptions?.activeFiles) ? new Set(parserOptions.activeFiles.map(pathKey)) : null;
  const files = activeSet
    ? rawFiles.filter(file => file.isHeader || activeSet.has(pathKey(file.rel)))
    : rawFiles;
  const headers = files.filter((file) => file.isHeader);
  const sources = files.filter((file) => !file.isHeader);
  const pruneInactive = Boolean(
    parserOptions?.buildProfileId ||
    (Array.isArray(parserOptions?.defines) && parserOptions.defines.length > 0),
  );

  // 构建配置选定的文件会一起编译，不再划分变体；只给了宏时仍区分同名定义，但不另猜宏的取值。
  const variants = activeSet ? null : parserOptions?.variants !== undefined ? parserOptions.variants
    : detectProjectVariants(files, { headerOnly: !pruneInactive });
  const space = variantIndex(variants);

  const parsed = [];
  const includes = [];
  const warnings = [...(scan?.warnings ?? [])];
  const externalDeps = new Map();
  const externalHeaders = new Map();
  const missingIncludes = new Set();
  const macros = new Map();
  // 宏清单：同名后定义覆盖前定义，与「全局宏表」旧口径一致；互斥变体各留一份
  const macroDefs = new Map();
  const MAX_FILE_BYTES = 8 * 1024 * 1024;

  const functions = [];
  const functionRecords = [];
  const deferredTypedefCalls = [];
  const headerVariants = new Map();
  const typedefsByFile = new Map();
  const typedefHeadersByName = new Map();
  const fnptrTablesList = [];
  const pendingFieldInitializers = [];
  const dispatchDeclarations = new Map();
  const aliasUsesByFile = new Map();
  const enumHeaderSources = new Map(), enumHeaderExports = new Map();
  const configuredEnums = new Map();
  const scheduleRows = [];
  const tentativeCounters = new Set();
  const seenFnId = new Set();
  const varById = new Map();
  const dispatchPolicy = parserOptions?.dispatchPolicy === 'strict' ? 'strict' : 'expand';

  const resolveEnumHeader = headerResolver(new Set(headers.map(header => header.rel)), space);
  const enumImports = (inc, lookup, worlds) => inc.flatMap(entry => {
    const [first, ...others] = resolveEnumHeader(entry, worlds).map(lookup);
    // 公共文件包含到的各车型头文件只采用取值一致的枚举。
    const values = others.length && first ? new Map([...first].filter(([name, value]) => others.every(other => other?.get(name) === value))) : first;
    return values?.size ? [{ line: entry.line, values }] : [];
  });
  // 普通扫描按文件顺序读头文件。首次使用时再按 include 关系求导出值，打断循环引用。
  const exportedEnums = file => {
    if (enumHeaderExports.has(file)) return enumHeaderExports.get(file);
    const source = enumHeaderSources.get(file);
    if (!source) return null;
    enumHeaderExports.set(file, null);
    const { fileValues } = collectEnumValues(source.tokens, source.macros, enumImports(source.includes, exportedEnums));
    enumHeaderExports.set(file, fileValues);
    return fileValues;
  };

  const recordFunctionCalls = (record, body, fileMacros) => {
    const { fn, calls } = record;
    for (const call of calls) {
      call.macroDefinitions = (call.macroChain || []).map((name) => {
        const def = fileMacros.get(name, call.line);
        return def ? `header::${def.file}::${name}` : null;
      }).filter(Boolean);
    }
    const deferred = calls.length > 1 && calls.some((c) => ['unknown', 'fnptr_indexed', 'fnptr_ptr'].includes(c.kind));
    if (!deferred && calls.length > 1 && hasNestedCall(body, calls)) fn.hasNestedCalls = true;
    record.nesting = deferred ? callNestingTokens(body) : null;
    assignCallGroups(body, calls);
    record.taskEvidence = collectTaskEvidence(fn, body, fileMacros, calls);
  };

  const recordHeaderContext = (file, input, tokens, macros, source, inc) => {
    if (!configuredEnums.has(source)) configuredEnums.set(source, new Map());
    const headers = configuredEnums.get(source);
    const { enumValues, fileValues } = collectEnumValues(tokens, macros, enumImports(inc, header => headers.get(header)));
    headers.set(file.rel, fileValues);
    // 大多数头文件只声明符号；只有包含函数定义的头才需要比对宏展开后的调用。
    input.hasHeaderFunctions ??= findFunctions(input.tokens.filter(token => token.t !== 'preproc'), file.rel).length > 0;
    if (!input.hasHeaderFunctions) return;
    const expanded = expandSeq(tokens, macros);
    const key = createHash('sha256')
      .update(JSON.stringify(expanded.map(token => [token.v, token.line, token.col]))).digest('hex');
    if (!headerVariants.has(file.rel)) headerVariants.set(file.rel, new Map());
    const variants = headerVariants.get(file.rel);
    let variant = variants.get(key);
    if (!variant) {
      variant = { callsByName: new Map(), sources: new Set(), functionLines: new Set() };
      variants.set(key, variant);
      for (const fn of findFunctions(tokens, file.rel)) {
        const body = tokens.slice(fn.bodyStart + 1, fn.bodyEnd);
        for (const token of body) variant.functionLines.add(token.line);
        const calls = [];
        scanCalls(body, { macros, enumValues }, calls);
        recordFunctionCalls({ fn, calls }, body, macros);
        if (!variant.callsByName.has(fn.name)) variant.callsByName.set(fn.name, calls.filter(call => call.callee));
      }
    }
    variant.sources.add(source);
  };

  const loadInput = ({ rel, abs, bytes, isHeader }) => {
    let buf;
    let externalHeader;
    try {
      const size = bytes ?? fs.statSync(abs).size;
      if (size > MAX_FILE_BYTES) {
        warnings.push({ file: rel, error: `文件过大（${(size / 1048576).toFixed(1)} MB），已跳过` });
        return;
      }
      const stamp = dependencyStamp(abs);
      if (isHeader && (rel.startsWith('../') || path.isAbsolute(rel))) externalHeader = fs.realpathSync(abs);
      buf = fs.readFileSync(externalHeader || abs);
      if (stamp) externalDeps.set(abs, stamp);
      if (buf.length > MAX_FILE_BYTES) {
        warnings.push({ file: rel, error: `文件过大（${(buf.length / 1048576).toFixed(1)} MB），已跳过` });
        return;
      }
    } catch (err) {
      // 单个文件读失败（权限 / 被占用 / 扫描期间被删）不应让整次索引失败
      warnings.push({ file: rel, error: `读取失败：${err.message}` });
      return;
    }
    // UTF-16 源码（带 BOM）里 ASCII 字符后面就是 0x00，不能按二进制跳过
    const isUtf16 =
      buf.length >= 2 &&
      ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
    if (!isUtf16 && buf.includes(0)) {
      warnings.push({ file: rel, error: '疑似二进制文件（含 \\0），已跳过' });
      return;
    }
    if (externalHeader) externalHeaders.set(rel, externalHeader);
    const src = decodeSource(buf);
    const original = lex(src, rel);
    const taskDefs = taskDeclarations(src, original);
    const input = taskDefs.names.size ? lex(taskDefs.source, rel) : original;
    return { tokens: input, taskDefs, bytes: src.length };
  };
  const recordFile = ({ rel, isHeader }, { taskDefs, bytes }, { tokens, includes: inc }, fileMacros) => {
    if (isHeader && (inc.length || tokens.some(t => t.v === 'enum'))) {
      enumHeaderSources.set(rel, { tokens, macros: fileMacros, includes: inc });
      enumHeaderExports.clear();
    }
    const configured = configuredEnums.get(rel);
    const imports = enumImports(inc, configured ? file => configured.get(file) : exportedEnums);
    const { enumValues: visibleEnums } = collectEnumValues(tokens, fileMacros, imports);
    configuredEnums.delete(rel);
    const typedefs = findTypedefs(tokens, fileMacros, visibleEnums);
    if (typedefs.size) typedefsByFile.set(rel, typedefs);
    if (isHeader) for (const [name, entries] of typedefs) {
      if (!entries.some(entry => entry.fileScope)) continue;
      if (!typedefHeadersByName.has(name)) typedefHeadersByName.set(name, []);
      typedefHeadersByName.get(name).push(rel);
    }
    const dispatchScopes = new Set();
    const aliasUses = [];
    scheduleRows.push(...staticSchedule(tokens, rel, fileMacros));
    const variant = space.tag(rel);
    for (const def of fileMacros.changes.values()) if (def) macroDefs.set(variant ? `${variant}\0${def.name}` : def.name, def);
    includes.push(...inc);
    for (const fn of findFunctions(tokens, rel)) {
      if (taskDefs.isrs.has(fn.name)) fn.isrDeclaration = true;
      else if (taskDefs.names.has(fn.name)) fn.taskDeclaration = true;
      for (let k = fn.bodyStart - 1; k >= 0 && ![';', '{', '}'].includes(tokens[k].v); k--) {
        if (tokens[k].v === '__interrupt' || tokens[k].v === '_interrupt') fn.isrDeclaration = true;
      }
      fn.id = `${fn.file}::${fn.name}`;
      // #if/#else 两个分支各定义一次同名函数时 id 相同：只保留首个，避免重复节点
      if (seenFnId.has(fn.id)) continue;
      seenFnId.add(fn.id);
      const body = tokens.slice(fn.bodyStart + 1, fn.bodyEnd);
      const localTables = findFnPtrTables(body, rel, { functionId: fn.id, macros: fileMacros, pendingFields: pendingFieldInitializers, enumValues: visibleEnums });
      for (const table of localTables.values()) fnptrTablesList.push(table);
      const calls = [];
      scanCalls(body, { macros: fileMacros, enumValues: visibleEnums }, calls);
      const writes = findDispatchWrites(body, fileMacros, aliasUses, visibleEnums);
      if (localTables.size || writes.length || calls.length || fn.params.length) dispatchScopes.add(tokens[fn.bodyStart]);
      const record = { fn, calls, writes, mentions: variableMentions(body) };
      if (dispatchPolicy === 'expand' && writes.some(w => !w.path.length && w.rhsTargets?.length)) {
        record.loops = outerLoopRanges(body);
      }
      functionRecords.push(record);
      // 只延后有歧义的调用，等待头文件类型别名和包含关系收齐。
      if (calls.some(call => call.parenthesized || call.requiresTypes)) deferredTypedefCalls.push({ record, body, fileMacros });
      else recordFunctionCalls(record, body, fileMacros);
      functions.push(fn);
    }
    for (const table of findFnPtrTables(tokens, rel, { macros: fileMacros, pendingFields: pendingFieldInitializers, enumValues: visibleEnums }).values()) {
      fnptrTablesList.push(table);
    }
    collectDispatchDeclarations(tokens, dispatchScopes, binding => {
      const { declaration } = binding;
      if (!dispatchDeclarations.has(declaration.v)) dispatchDeclarations.set(declaration.v, []);
      const declarations = dispatchDeclarations.get(declaration.v);
      if (!pruneInactive && binding.alias && declaration.cond) {
        const previous = declarations.findLast(d => d.scope === binding.scope);
        if (previous?.alias) {
          binding.uncertain = true;
          binding.alternatives = [previous.alias, ...(previous.alternatives || [])];
        }
      }
      declarations.push({ ...binding, file: rel, isHeader });
    }, fileMacros, visibleEnums);
    if (aliasUses.length) aliasUsesByFile.set(rel, aliasUses);
    for (const v of findGlobalVars(tokens, rel)) {
      // static 变量按文件区分；普通全局变量跨文件同名即同一个，互斥变体各有各的
      v.id = variableId(space, v);
      if (v.tentative) {
        // 无初始化声明可绑定 tick；画布变量依旧等按需数据流索引确认。
        tentativeCounters.add(v.id);
        continue;
      }
      delete v.tentative;
      v.kind = 'var';
      v.params = [];
      const prev = varById.get(v.id);
      // extern 只是声明，真实定义优先
      if (!prev || (prev.isExtern && !v.isExtern)) varById.set(v.id, v);
    }
    if (isHeader && !pruneInactive) for (const [name, def] of fileMacros.changes) {
      if (def) macros.set(name, def);
      else macros.delete(name);
    }
    parsed.push({ rel, isHeader, bytes, macroChanges: isHeader ? fileMacros.changes : null, profileScope: isHeader && pruneInactive ? fileMacros : null });
  };
  /** 随变体变化的宏和条件：同一函数在各组世界里的调用分别记录，链接前再合并。 */
  const recordVariants = (rel, main, parts, records, firstTable) => {
    const recordOf = new Map(records.map(record => [record.fn.name, record]));
    for (const record of records) record.parts = [];
    // 初始化式里的宏也可能随变体指向不同函数，内容一致的表仍只保留一份。
    const content = ({ tokens, scope }, table) => {
      const open = tokens.findIndex((token, i) => i > tokens.indexOf(table.declaration) && token.v === '{');
      return expandSeq(tokens.slice(open, matchBrace(tokens, open)), scope).map(token => token.v).join(' ');
    };
    const versions = new Map();
    for (const { worlds, tokens, scope, includes: inc } of parts) {
      const { enumValues } = collectEnumValues(tokens, scope, enumImports(inc, exportedEnums, worlds));
      for (const fn of findFunctions(tokens, rel)) {
        const body = tokens.slice(fn.bodyStart + 1, fn.bodyEnd), calls = [];
        scanCalls(body, { macros: scope, enumValues }, calls);
        recordOf.get(fn.name)?.parts.push({ worlds, calls, body, scope });
      }
      for (const [name, table] of findFnPtrTables(tokens, rel, { macros: scope, pendingFields: pendingFieldInitializers, enumValues })) {
        const text = content({ tokens, scope }, table);
        if (!versions.has(name)) versions.set(name, new Map());
        if (versions.get(name).has(text)) versions.get(name).get(text).worlds |= worlds;
        else versions.get(name).set(text, Object.assign(table, { worlds }));
      }
    }
    for (let i = firstTable, end = fnptrTablesList.length; i < end; i++) {
      const table = fnptrTablesList[i], found = !table.functionId && versions.get(table.name);
      if (!found || (found.size === 1 && found.has(content(main, table)))) continue;
      const [first, ...others] = found.values();
      fnptrTablesList[i] = first;
      fnptrTablesList.push(...others);
    }
  };

  // 构建配置按翻译单元处理 include，普通扫描沿用先头文件后源文件的顺序。
  if (pruneInactive) {
    preprocessProfile(root, files, {
      ...parserOptions, availableFiles: rawFiles, allowLocalIncludes: !sourceFiles,
      onMissingInclude: file => missingIncludes.add(file),
      onHeaderContext: recordHeaderContext,
    }, loadInput, recordFile);
  } else {
    const contexts = space.none ? null : macroContexts(space, headers, loadInput);
    for (const file of [...headers, ...sources]) {
      const input = contexts && file.isHeader ? contexts.take(file) : loadInput(file);
      if (!input) continue;
      const scope = fileMacroScope(contexts?.baseFor?.(file) ?? macros, new Map(), { trackPositions: true });
      const firstRecord = functionRecords.length, firstTable = fnptrTablesList.length;
      const processed = preprocess(input.tokens, scope, file.rel);
      recordFile(file, input, processed, scope);
      const parts = contexts?.variantsOf?.(file, input);
      if (parts) recordVariants(file.rel, { tokens: processed.tokens, scope }, parts, functionRecords.slice(firstRecord), firstTable);
      if (file.isHeader && contexts?.baseFor) parsed.at(-1).macroScopes = parts?.map(part => part.scope) ?? [contexts.baseFor(file)];
    }
  }
  enumHeaderSources.clear();
  enumHeaderExports.clear();
  const headerPaths = new Set(parsed.filter(file => file.isHeader).map(file => file.rel));
  for (const { resolved } of includes) if (resolved) headerPaths.add(resolved);
  const includesHeader = includedHeaders(headerPaths, includes, space);
  const lookupInitializerType = (file, name, at, fileScopeOnly = false) => {
    const local = typedefsByFile.get(file)?.get(name)?.findLast(e => (!fileScopeOnly || e.fileScope) &&
      e.declaration.s <= at.s && (!e.scope.end || e.scope.end.s > at.s));
    if (local) return { file, shape: local.shape, scope: local.scope };
    const visible = typedefHeadersByName.get(name)?.filter(header => header !== file && includesHeader(file, header));
    if (visible?.length === 1) {
      const entry = typedefsByFile.get(visible[0]).get(name).findLast(e => e.fileScope);
      return { file: visible[0], shape: entry.shape, scope: entry.scope };
    }
  };
  const compareLocation = (a, b) => a.line - b.line || (a.col ?? 0) - (b.col ?? 0);
  const isTypedefAt = (file, name, location) =>
    typedefsByFile.get(file)?.get(name)?.some(({ declaration, scope }) =>
      compareLocation(location, declaration) > 0 && (!scope.end || compareLocation(location, scope.end) < 0)) ||
    typedefHeadersByName.get(name)?.some(header => header !== file && includesHeader(file, header));
  const skipTypeDependentCall = (file, call, params = []) => {
    if (call.parenthesized && !params.includes(call.callee) && isTypedefAt(file, call.callee, call)) return true;
    return call.requiresTypes?.some(type => params.includes(type.v) || !isTypedefAt(file, type.v, type));
  };
  for (const { record, body, fileMacros } of deferredTypedefCalls) {
    const { fn } = record;
    record.calls = record.calls.filter(call => !skipTypeDependentCall(fn.file, call, fn.params));
    recordFunctionCalls(record, body, fileMacros);
  }
  deferredTypedefCalls.length = 0;
  for (const record of functionRecords) if (record.parts) {
    const { fn, parts } = record;
    // 主记录含全部条件分支，用它的语句次序给各组调用统一编号。
    const order = new Map(record.calls.map(call => [`${call.line}:${call.col}`, call.orderGroup]));
    const merged = new Map();
    let present = 0n;
    for (const { worlds, calls, body, scope } of parts) {
      present |= worlds;
      const part = { fn: { ...fn }, calls: calls.filter(call => !skipTypeDependentCall(fn.file, call, fn.params)) };
      recordFunctionCalls(part, body, scope);
      for (const call of part.calls) {
        const { macroDefinitions, orderGroup, ...identity } = call;
        const key = JSON.stringify(identity), prior = merged.get(key);
        if (prior) {
          prior.worlds |= worlds;
          prior.macroDefinitions = [...new Set([...prior.macroDefinitions, ...macroDefinitions])];
        } else merged.set(key, { ...call, worlds, orderGroup: order.get(`${call.line}:${call.col}`) ?? orderGroup });
      }
    }
    // 整个定义处在车型条件编译里的公共函数只存在于这些变体。
    if (present && present !== space.mask(fn.file)) fn.variants = space.keys(present);
    record.calls = [...merged.values()].sort((a, b) => a.orderGroup - b.orderGroup);
    delete record.parts;
  }

  const byId = new Map();
  const byName = new Map();
  for (const fn of functions) {
    byId.set(fn.id, fn);
    if (!byName.has(fn.name)) byName.set(fn.name, []);
    byName.get(fn.name).push(fn);
  }
  applyStaticSchedule(scheduleRows, byName, space);
  const linkedVariables = linkVariables([...varById.values()], space);
  const variables = linkedVariables.list;
  for (const v of variables) byId.set(v.id, v);

  const callCounts = new Map(functionRecords.filter(({ fn }) => byName.get(fn.name).length > 1)
    .map(({ fn, calls }) => [fn.id, calls.length]));
  const fnWorlds = fn => nodeWorlds(space, fn);
  /** 一次构建里仍有多份外部定义时的取舍：测试与主机仿真、车型自带、目录远近，最后按内容和路径定序。 */
  const pickDefinition = (candidates, fromFile) => {
    if (candidates.length === 1) return candidates[0];
    const prefer = (predicate) => {
      const preferred = candidates.filter(predicate);
      if (preferred.length) candidates = preferred;
    };
    if (isTestFile(fromFile)) {
      const directory = path.posix.dirname(fromFile);
      const siblings = candidates.filter((f) => path.posix.dirname(f.file) === directory);
      if (siblings.length) candidates = siblings;
      else prefer((f) => isTestFile(f.file));
    } else {
      prefer((f) => !isTestFile(f.file));
      if (candidates.length > 1 && !isHostSimFile(fromFile)) prefer((f) => !isHostSimFile(f.file));
    }
    if (!space.none) {
      const depth = Math.max(...candidates.map(f => space.size(f.file)));
      prefer(f => space.size(f.file) === depth);
    }
    const directory = fromFile.split('/').slice(0, -1);
    return [...candidates].sort((a, b) => sharedDirectoryDepth(directory, b.file) - sharedDirectoryDepth(directory, a.file) ||
      callCounts.get(b.id) - callCounts.get(a.id) || (b.bodyEnd - b.bodyStart) - (a.bodyEnd - a.bodyStart) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))[0];
  };
  /** 把世界按「哪些候选同时存在」分组，每组各选一个；候选都与变体无关时恰为一组。 */
  const perWorld = (candidates, worldsOf, worlds, choose) => {
    if (space.none) return [{ item: choose(candidates), worlds }];
    const masks = candidates.map(item => worldsOf(item) & worlds);
    const groups = new Map();
    let taken = 0n, open = 0n, disjoint = true;
    for (const mask of masks) { if (taken & mask) disjoint = false; taken |= mask; }
    // 各车型一份、互不重叠是最常见的情形，不必逐组求交。
    if (disjoint) return candidates.flatMap((item, i) => (masks[i] ? [{ item: choose([item]), worlds: masks[i] }] : []));
    for (open = taken; open;) {
      const world = open & -open;
      const present = candidates.filter((item, i) => masks[i] & world);
      const same = masks.reduce((mask, own) => mask & (own & world ? own : ~own), open);
      const item = choose(present);
      groups.set(item, (groups.get(item) || 0n) | same);
      open &= ~same;
    }
    return [...groups].map(([item, mask]) => ({ item, worlds: mask }));
  };
  // 各车型互斥的外部定义对任何产品文件都给出同一结果，按名字和世界记住。
  const exclusiveLinks = new Map();
  /**
   * 一个名字在调用者可能处于的各个世界里链接到哪个定义。
   * 通常只有一个；公共代码调用各车型都有的函数时每个车型一个，没有构建配置就不替用户挑。
   */
  const resolveCallees = (name, fromFile, sourceFile, worlds = space.mask(fromFile)) => {
    const all = byName.get(name);
    if (!all) return [{ id: `ext::${name}`, worlds }];
    const local = byId.get(`${fromFile}::${name}`) || (sourceFile && byId.get(`${sourceFile}::${name}`));
    if (local) return [{ id: local.id, worlds }];
    const visibleStatic = f => f.isStatic && headerPaths.has(f.file) && includesHeader(fromFile, f.file);
    // 仅某一车型有定义时，其余车型保留未解析调用点，绝不借用另一个车型的代码。
    const complete = links => {
      const missing = links.reduce((mask, link) => mask & ~link.worlds, worlds);
      if (!links.length && missing) links.push({ id: `ext::${name}`, worlds: missing, unavailable: true });
      else if (missing) for (const link of links) link.missingVariants = space.keys(missing);
      return links;
    };
    if (all.length === 1) {
      const fn = all[0], mask = fnWorlds(fn) & worlds;
      if (fn.isStatic && !visibleStatic(fn)) return [{ id: `ext::${name}`, worlds }];
      return complete(mask ? [{ id: fn.id, worlds: mask }] : []);
    }
    const key = space.none || isTestFile(fromFile) || isHostSimFile(fromFile) ? null : `${worlds}\0${name}`;
    if (key && exclusiveLinks.has(key)) return exclusiveLinks.get(key);
    const linkable = all.filter(f => !f.isStatic || visibleStatic(f));
    const statics = new Set(linkable.filter(f => f.isStatic));
    if (!linkable.length) return [{ id: `ext::${name}`, worlds }];
    let candidates = linkable.filter(f => fnWorlds(f) & worlds);
    if (!candidates.length) return complete([]);
    // 产品代码只要在某个车型里有真实定义，就不拿测试桩去填其余车型的空缺。
    if (!space.none && !isTestFile(fromFile)) {
      const real = candidates.filter(f => !isTestFile(f.file) && (isHostSimFile(fromFile) || !isHostSimFile(f.file)));
      if (real.length) candidates = real;
    }
    let chosen = false;
    // 构建清单仍然包含多份同名文件时，顺序、目录距离、函数长度都不能证明选中哪份。
    const links = complete(perWorld(candidates, fnWorlds, worlds, present => {
      chosen ||= present.length > 1;
      const visible = present.filter(f => statics.has(f));
      const pool = visible.length ? visible : present;
      const first = pickDefinition(pool, fromFile);
      const peers = pool.filter(f => !f.isStatic && !isTestFile(f.file) && !isHostSimFile(f.file) &&
        pathKey(path.posix.basename(f.file)) === pathKey(path.posix.basename(first.file)) && space.size(f.file) === space.size(first.file));
      return peers.length > 1 ? peers : [first];
    }).flatMap(({ item, worlds: mask }) => item.map(fn => ({ id: fn.id, worlds: mask, ambiguous: item.length > 1 }))));
    if (key && !chosen && !all.some(f => f.isStatic)) exclusiveLinks.set(key, links);
    return links;
  };
  const linksInProject = (name, file) => resolveCallees(name, file).some(({ id }) => !id.startsWith('ext::'));

  const edges = [];

  // 变量名 → 节点：优先本文件的 static，其次同名全局；公共代码访问的全局在各车型里各是一个对象
  const lookupVars = (fn, name) => {
    const list = linkedVariables.byName.get(name);
    if (!list) return [];
    const local = list.find((v) => v.file === fn.file && v.isStatic);
    if (local) return [local.id];
    const shared = linkedVariables.externals(name, fn.file);
    if (shared.length) return shared.map(v => v.id);
    const visible = list.find(v => v.isStatic && (space.mask(v.file) & space.mask(fn.file)));
    return visible ? [visible.id] : [];
  };

  // 过滤并按文件/作用域索引函数指针分派表：
  // - 单结构体 `.field = fn` 保持原有兼容；
  // - 数组/嵌套表只保留可见的函数定义或原型，避免把普通常量数据表误认成函数指针表；
  // - static 表只在本文件和包含其定义的翻译单元可见。
  const cleanedTables = [];
  const staticTablesByFile = new Map();
  const headerTablesByName = new Map();
  const globalTablesByName = new Map();
  const localTablesByFunction = new Map();
  const tablesWithFilteredTargets = new Set();
  const parsedSlots = new WeakMap();
  const declarationAt = (name, file, location) => dispatchDeclarations.get(name)?.findLast(p =>
    p.file === file && compareLocation(location, p.declaration) > 0 && (!p.scope.end || compareLocation(location, p.scope.end) < 0) &&
    (!p.typeToCheck || isTypedefAt(file, p.typeToCheck.v, p.typeToCheck)));
  const targetKind = (name, file, location, functionId) => {
    const local = declarationAt(name, file, location);
    if (local && !local.isFunction) return 'object';
    if ((!local || local.fileScope) && byId.get(functionId)?.params.includes(name)) return 'object';
    if (local || (byName.has(name) && linksInProject(name, file))) return 'function';
    const declared = dispatchDeclarations.get(name)?.some(p => p.isFunction && p.isHeader && p.fileScope &&
      p.file !== file && includesHeader(file, p.file));
    return declared ? 'function' : 'unknown';
  };
  for (const fill of pendingFieldInitializers) {
    fill(lookupInitializerType, (token, file, functionId) => targetKind(token.v, file, token, functionId) === 'function');
  }
  pendingFieldInitializers.length = 0;
  for (const [file, uses] of aliasUsesByFile) {
    for (const use of uses) {
      const binding = declarationAt(use.name, file, { line: use.line, col: use.col + 1 });
      if (!binding || compareLocation(use, binding.declaration) === 0) continue;
      if (!binding.alias) {
        if (use.alternative) {
          binding.alias = use.alternative;
          if (!use.alternative || uses.filter(u => u.name === use.name).length > 1) binding.uncertain = true;
        }
        continue;
      }
      binding.uncertain = true;
      if (use.alternative) (binding.alternatives ??= []).push(use.alternative);
    }
  }
  const byFileFunctions = new Map();
  for (const fn of functions) {
    if (!byFileFunctions.has(fn.file)) byFileFunctions.set(fn.file, []);
    byFileFunctions.get(fn.file).push(fn);
  }
  const realTableLocations = new Set(fnptrTablesList.map(t => `${t.file}:${t.line}:${t.name}`));
  if (dispatchPolicy === 'expand') {
    for (const bindings of dispatchDeclarations.values()) {
      for (const binding of bindings) {
        if (binding.isFunction || binding.hasBraceInit || binding.isExtern || binding.isParam) continue;
        const declKey = `${binding.file}:${binding.declaration.line}:${binding.declaration.v}`;
        if (realTableLocations.has(declKey)) continue;
        const enclosingFn = !binding.fileScope
          ? byFileFunctions.get(binding.file)?.find(f => f.line <= binding.declaration.line && binding.declaration.line <= f.endLine)
          : null;
        if (!binding.fileScope && !enclosingFn) continue;
        if (binding.pointer && !binding.isFnPtr && !binding.extents?.length) {
          const fnRhs = (binding.rhsTargets || []).some(t =>
            targetKind(t, binding.file, binding.declaration, enclosingFn?.id) === 'function');
          if (!fnRhs) continue;
        }
        fnptrTablesList.push({
          name: binding.declaration.v,
          file: binding.file,
          line: binding.declaration.line,
          isStatic: !!binding.isStatic,
          isConst: !!binding.isConst,
          recordType: binding.recordType || null,
          dims: binding.extents?.length || 0,
          map: {},
          ...(binding.rhsTargets?.length ? { candidateMap: { '': binding.rhsTargets } } : {}),
          slotLines: {},
          slots: new Map(),
          synthetic: true,
          declaration: binding.declaration,
          ...(enclosingFn ? { functionId: enclosingFn.id, scope: binding.scope } : {}),
        });
      }
    }
  }
  const tableDeclarations = new WeakMap(), tableWorlds = new Map();
  const worldsOfTable = table => tableWorlds.get(table);
  // 同一份构建里重名的表后者覆盖前者，互斥变体的表并存。
  const putTable = (tables, entry) => {
    const list = tables.get(entry.name) || [];
    tables.set(entry.name, [...list.filter(other => worldsOfTable(other) !== worldsOfTable(entry)), entry]);
  };
  for (const raw of fnptrTablesList) {
    const filteredMap = {};
    const filteredCandidates = {};
    const location = raw.declaration ?? { line: raw.line, col: Infinity };
    for (const [slot, target] of Object.entries(raw.map)) {
      const kind = targetKind(target, raw.file, location, raw.functionId);
      const isStructField = !slot.startsWith('[') && raw.slots.get(slot)?.designated;
      if (kind === 'function' || (kind === 'unknown' && isStructField)) {
        filteredMap[slot] = target;
      }
    }
    if (raw.candidateMap) {
      for (const [slot, cands] of Object.entries(raw.candidateMap)) {
        const valid = cands.filter(t => targetKind(t, raw.file, location, raw.functionId) === 'function');
        if (valid.length) filteredCandidates[slot] = valid;
      }
    }
    const matchedSlots = Object.keys(filteredMap).length;
    const candidateSlots = Object.keys(filteredCandidates).length;
    if (!raw.synthetic && !matchedSlots && !candidateSlots && !raw.functionId && !raw.unresolvedSlots) continue;
    const entry = {
      name: raw.name,
      file: raw.file,
      line: raw.line,
      isStatic: raw.isStatic,
      isConst: raw.isConst,
      ...(raw.recordType ? { recordType: raw.recordType } : {}),
      dims: raw.dims,
      map: filteredMap,
      ...(candidateSlots ? { candidateMap: filteredCandidates } : {}),
      ...(raw.synthetic ? { synthetic: true } : {}),
      ...(raw.incomplete && { incomplete: true }),
      ...(raw.unresolvedSlots && { unresolvedSlots: raw.unresolvedSlots }),
      ...(raw.functionId && { functionId: raw.functionId }),
      ...(raw.worlds && raw.worlds !== space.mask(raw.file) && { variants: space.keys(raw.worlds) }),
    };
    tableWorlds.set(entry, raw.worlds ?? space.mask(raw.file));
    const slotSet = new Map();
    for (const [slot, target] of Object.entries(filteredMap)) slotSet.set(slot, { slot, target, ...raw.slots.get(slot) });
    for (const slot of (raw.unresolvedSlots || [])) if (!slotSet.has(slot)) slotSet.set(slot, { slot, target: null, ...raw.slots.get(slot) });
    for (const [slot] of Object.entries(filteredCandidates)) {
      if (!slotSet.has(slot)) slotSet.set(slot, { slot, target: null, ...(raw.slots.get(slot) || { parts: slot ? [slot] : [] }) });
    }
    tableDeclarations.set(entry, raw.declaration);
    parsedSlots.set(entry, [...slotSet.values()]);
    if (matchedSlots < Object.keys(raw.map).length) tablesWithFilteredTargets.add(entry);
    if (matchedSlots) cleanedTables.push(entry);
    if (entry.functionId) {
      if (!localTablesByFunction.has(entry.functionId)) localTablesByFunction.set(entry.functionId, new Map());
      const byFnName = localTablesByFunction.get(entry.functionId);
      if (!byFnName.has(entry.name)) byFnName.set(entry.name, []);
      // 同名局部数组即便全由运行时回调初始化，也会遮蔽外层表。
      const binding = dispatchDeclarations.get(entry.name)?.find(p => p.declaration === raw.declaration);
      byFnName.get(entry.name).push({ entry: (matchedSlots || candidateSlots || entry.synthetic) ? entry : null, declaration: raw.declaration, end: (binding?.scope || raw.scope).end });
    } else if (entry.isStatic) {
      if (!staticTablesByFile.has(entry.file)) staticTablesByFile.set(entry.file, new Map());
      putTable(staticTablesByFile.get(entry.file), entry);
      if (headerPaths.has(entry.file)) {
        if (!headerTablesByName.has(entry.name)) headerTablesByName.set(entry.name, []);
        headerTablesByName.get(entry.name).push(entry);
      }
    } else {
      putTable(globalTablesByName, entry);
    }
  }
  /** 接收表达式指向的表，按世界各取一份；没有表的世界给 null。 */
  const lookupTables = (fn, call, worlds) => {
    const only = table => [{ table, worlds }];
    const name = call.receiver;
    if (!name) return only(null);
    const local = localTablesByFunction.get(fn.id)?.get(name)?.findLast(table =>
      compareLocation(call, table.declaration) >= 0 && (!table.end || compareLocation(call, table.end) < 0));
    const binding = declarationAt(name, fn.file, call);
    if (binding && !binding.fileScope && (!local || compareLocation(binding.declaration, local.declaration) > 0)) {
      if (!binding.isExtern) return only(null);
    } else {
      if (local) return only(local.entry);
      if (fn.params.includes(name)) return only(null);
    }
    const own = staticTablesByFile.get(fn.file)?.get(name) || [];
    const visible = headerTablesByName.get(name)?.filter(table => includesHeader(fn.file, table.file)) || [];
    const shared = globalTablesByName.get(name) || [];
    const tables = [...own, ...visible, ...shared];
    if (!tables.length) return only(null);
    const found = perWorld(tables, worldsOfTable, worlds, (present) => {
      const mine = present.filter(table => own.includes(table));
      if (mine.length) return mine.at(-1);
      const seen = present.filter(table => visible.includes(table));
      if (seen.length) return seen.length === 1 ? seen[0] : null;
      const depth = Math.max(...present.map(table => space.size(table.file)));
      return present.findLast(table => space.size(table.file) === depth);
    }).map(({ item, worlds: mask }) => ({ table: item, worlds: mask }));
    const missing = found.reduce((mask, entry) => mask & ~entry.worlds, worlds);
    return missing ? [...found, { table: null, worlds: missing }] : found;
  };
  const lookupTable = (fn, call, worlds) => lookupTables(fn, call, worlds)[0].table;
  // null 仅匹配数组下标。成员与下标交错时，每个分量仍在原来的位置。
  const compatiblePaths = (a, b) => a.slice(0, b.length).every((part, i) =>
    part === b[i] || (typeof part !== 'string' && typeof b[i] !== 'string' && (part === null || b[i] === null)));
  const writtenSlots = new Map();
  const tableNames = new Set([
    ...cleanedTables.map(table => table.name),
    ...globalTablesByName.keys(),
    ...[...staticTablesByFile.values()].flatMap(m => [...m.keys()]),
    ...[...localTablesByFunction.values()].flatMap(m => [...m.keys()]),
  ]);
  for (const { fn, writes } of functionRecords) {
    for (const write of writes) {
      if (!tableNames.has(write.receiver)) continue;
      // 声明名本身已进入其局部作用域，不能把局部指针的初始化算到外层同名表。
      for (const { table, worlds } of lookupTables(fn, { ...write, col: write.col + 1 }, fnWorlds(fn))) {
        if (!table || (write.escape && table.isConst)) continue;
        if (write.escape === 'array' && !parsedSlots.get(table).some(({ parts }) =>
          parts.length > write.path.length && typeof parts[write.path.length] !== 'string' &&
          compatiblePaths(parts, write.path))) continue;
        if (!writtenSlots.has(table)) writtenSlots.set(table, []);
        writtenSlots.get(table).push({ ...write, file: fn.file, fnId: fn.id, worlds });
      }
    }
  }
  // 头文件 static 对象在每个翻译单元有独立实例。头函数的一个图节点可以代表多个实例。
  const unitsByHeader = new Map();
  const writesForCall = (table, file, call, worlds) => {
    const all = writtenSlots.get(table);
    const writes = space.none ? all : all?.filter(w => w.worlds & worlds);
    if (!writes?.length || !table.isStatic || !headerPaths.has(table.file)) return writes;
    let units = [file];
    if (headerPaths.has(file)) {
      const variants = headerVariants.get(file);
      if (call.sourceFiles) units = [...call.sourceFiles];
      else if (variants) units = [...variants.values()].filter(v => v.functionLines.has(call.line)).flatMap(v => [...v.sources]);
      else {
        if (!unitsByHeader.has(file)) unitsByHeader.set(file, sources.filter(s => includesHeader(s.rel, file)).map(s => s.rel));
        units = unitsByHeader.get(file);
        if (!units.length) return writes; // 独立头文件缺少包含者，保留可能的写入。
      }
    }
    return writes.filter(w => {
      const variants = headerVariants.get(w.file);
      if (variants) return [...variants.values()].some(v => v.functionLines.has(w.line) && units.some(unit => v.sources.has(unit)));
      return units.some(unit => unit === w.file || includesHeader(unit, w.file));
    });
  };
  // 成员声明对象在同一头文件的使用者之间共享。别名和嵌套成员按各自声明位置解析。
  function recordFieldAt(type, file, declaration, path) {
    const origin = file;
    let shape = { type, token: declaration }, scope, field;
    for (const member of path) {
      if (typeof member !== 'string') continue;
      const seen = new Set();
      while (!shape.fields && shape.type && !seen.has(shape)) {
        seen.add(shape);
        let found = lookupInitializerType(file, shape.type, shape.token);
        if (!found && /^(struct|union) /.test(shape.type)) {
          // typedef 可先引用同一作用域中尚未定义的标签。
          const later = typedefsByFile.get(file)?.get(shape.type)?.find(e => scope && e.scope === scope);
          if (later) found = { file, shape: later.shape, scope };
          else if (file !== origin && scope && !scope.end) found = lookupInitializerType(origin, shape.type, declaration, true);
        }
        if (!found) return null;
        ({ shape, file, scope } = found);
      }
      field = shape.fields?.get(member);
      if (!field) return null;
      shape = field;
    }
    return field;
  }
  const byRecordField = new Map();
  const indexRecordFieldTarget = (table, path, targetName, targetFile) => {
    if (!table.recordType || !targetName || !path) return;
    const field = recordFieldAt(table.recordType, table.file, tableDeclarations.get(table), path);
    if (!field || targetKind(targetName, targetFile, { line: Infinity, col: Infinity }, table.functionId) !== 'function') return;
    if (!byRecordField.has(field)) byRecordField.set(field, new Map());
    for (const { id, worlds } of resolveCallees(targetName, targetFile)) {
      byRecordField.get(field).set(id + '\0' + table.file, { id, name: targetName, sourceFile: table.file, isStatic: table.isStatic,
        worlds: worlds & worldsOfTable(table) });
    }
  };
  if (dispatchPolicy === 'expand') {
    const allTables = new Set([
      ...cleanedTables,
      ...[...globalTablesByName.values()].flat(),
      ...[...staticTablesByFile.values()].flatMap(m => [...m.values()].flat()),
      ...[...headerTablesByName.values()].flat(),
      ...[...localTablesByFunction.values()].flatMap(m => [...m.values()].flat().map(v => v.entry).filter(Boolean)),
    ]);
    for (const table of allTables) {
      for (const slot of (parsedSlots.get(table) || [])) {
        if (slot.target) indexRecordFieldTarget(table, slot.parts, slot.target, table.file);
        for (const cand of (table.candidateMap?.[slot.slot] || [])) indexRecordFieldTarget(table, slot.parts, cand, table.file);
      }
      for (const w of (writtenSlots.get(table) || [])) {
        if (w.member) for (const cand of w.rhsTargets || []) indexRecordFieldTarget(table, w.path, cand, w.file);
      }
    }
  }
  const resolveRecordFieldCandidates = (binding, call, fn, worlds) => {
    if (!binding?.recordType || !call.member || (call.firstOp !== '->' && !binding.pointer)) return [];
    if (binding.typeToCheck && !isTypedefAt(binding.file, binding.typeToCheck.v, binding.typeToCheck)) return [];
    const field = recordFieldAt(binding.recordType, binding.file, binding.declaration, call.path);
    const slot = [binding.recordType, ...call.path.filter(p => typeof p === 'string')].join('.');
    const out = new Map();
    for (const cv of byRecordField.get(field)?.values() || []) {
      if (cv.isStatic && HDR_EXT.test(cv.sourceFile) && cv.sourceFile !== fn.file && !includesHeader(fn.file, cv.sourceFile)) continue;
      if (!(cv.worlds & worlds)) continue;
      out.set(cv.id, { slot, name: cv.name, id: cv.id, worlds: (out.get(cv.id)?.worlds || 0n) | (cv.worlds & worlds) });
    }
    return [...out.values()];
  };
  // null 仅匹配数组下标。成员与下标交错时，每个分量仍在原来的位置。
  const possiblyWritten = (writes, path, unions = []) => writes?.some(w =>
    w.escape === 'address' || compatiblePaths(w.path, path) || unions.some(depth =>
      typeof w.path[depth] === 'string' && w.path[depth] !== path[depth] &&
      compatiblePaths(w.path.slice(0, depth), path.slice(0, depth))));
  const matchTableSlots = (table, path, writes) => {
    const matched = [];
    for (const { slot, target, parts, unknownPosition, unions } of parsedSlots.get(table)) {
      // 整个聚合值未知时，其后续成员也未知。省略括号且维度未知时可能跨行。
      const prefix = parts.length < path.length && (target === null || unknownPosition);
      if ((parts.length === path.length || prefix) && compatiblePaths(parts, path)) {
        const candidateTargets = table.candidateMap?.[slot] || [];
        matched.push({
          slot,
          rawTarget: target,
          candidateTargets,
          target: possiblyWritten(writes, parts, unions) ? null : target,
        });
      }
    }
    return matched;
  };

  const dispatchSources = (fn, call, binding, worlds) => {
    if (!binding?.alias) return [{ table: lookupTable(fn, call, worlds), path: call.path, indexExprs: call.indexExprs }];
    const sources = [];
    for (const ref of [binding.alias, ...(binding.alternatives || [])]) {
      // 捕获声明位置可见的表，调用位置可能已被另一个同名局部表遮蔽。
      const table = lookupTable(fn, ref, worlds);
      if (!table || (!ref.address && !table.dims)) continue;
      let prefix = ref.address ? ref.path : [0];
      if (binding.uncertain) prefix = prefix.map(part => typeof part === 'string' ? part : null);
      sources.push({ table, path: [...prefix, ...call.path],
        indexExprs: [...(ref.address ? ref.indexExprs : ['0']), ...call.indexExprs] });
    }
    return sources;
  };

  const MAX_FNPTR_EDGES_PER_SITE = 32;
  const MAX_FNPTR_EDGES_PER_MODEL = 50000;
  let totalExpandedFnptrEdges = 0;
  const headerCalls = (fn, calls) => {
    const variants = headerVariants.get(fn.file);
    if (!variants) return calls;
    const direct = new Map();
    let found = false;
    for (const { callsByName, sources } of variants.values()) {
      const fromVariant = callsByName.get(fn.name);
      if (!fromVariant) continue;
      found = true;
      for (const call of fromVariant) {
        if (skipTypeDependentCall(fn.file, call, fn.params)) continue;
        for (const source of sources) for (const target of resolveCallees(call.callee, fn.file, source, space.mask(source) & fnWorlds(fn))) {
          const key = JSON.stringify([call.line, call.col, call.kind, target.id]);
          if (!direct.has(key)) direct.set(key, { ...call, resolvedTarget: target.id, sourceFiles: new Set(), worlds: 0n });
          const entry = direct.get(key);
          entry.sourceFiles.add(source);
          entry.worlds |= target.worlds;
        }
      }
    }
    // 各包含者都得到同一个目标时，这次调用与变体无关。
    for (const sites of Map.groupBy(direct.values(), call => `${call.line}:${call.col}:${call.kind}`).values()) {
      if (sites.length === 1) delete sites[0].worlds;
    }
    return found ? [...calls.filter(call => !call.callee), ...direct.values()] : calls;
  };
  /** 按接收表达式涉及的表和写入者所在变体细分世界，每一份里分派表唯一、写入者可以同时存在。 */
  const dispatchParts = (fn, refs, worlds) => {
    if (space.none) return [worlds];
    const masks = new Set();
    let missing = 0n;
    for (const ref of refs) for (const { table, worlds: at } of lookupTables(fn, ref, worlds)) {
      masks.add(at);
      if (!table) missing |= at;
      for (const write of writtenSlots.get(table) || []) masks.add(write.worlds);
    }
    const parts = splitWorlds(worlds, masks);
    // 个别车型没有这张表时只看有表的车型；都没有则照常保留未解析的调用点。
    const present = parts.filter(part => !(part & missing));
    return present.length ? present : parts;
  };
  const addTargets = (targets, name, file, slot, worlds, key = slot) => {
    for (const { id, worlds: at } of resolveCallees(name, file, undefined, worlds & space.mask(file) || worlds)) {
      const prior = targets.get(id + '\0' + key);
      if (prior) prior.worlds |= at;
      else targets.set(id + '\0' + key, { slot, name, id, worlds: at });
    }
  };

  const indirectCalls = [];
  const siteIdOf = (fn, call) => `${fn.id}@${call.line}:${call.col ?? 0}`;
  // 只在部分变体里成立的边标出 variants，并共用一个调用点，不会被当成多次调用。
  const markVariants = (edge, siteId, { worlds, unavailable, ambiguous }, callerWorlds) => {
    if (!space.none && worlds !== callerWorlds) Object.assign(edge, { siteId, variants: space.keys(worlds) });
    if (unavailable) Object.assign(edge, { resolution: 'unresolved', variantBasis: 'missing' });
    else if (ambiguous || edge.variants) {
      edge.siteId = siteId;
      edge.variantBasis = ambiguous ? 'ambiguous' : 'directory';
      edge.resolution = 'possible';
    } else if (activeSet && edge.kind === 'direct' && !edge.to.startsWith('ext::')) edge.variantBasis = 'build';
    edges.push(edge);
  };
  const linkDirect = (fn, call, targets, callerWorlds) => {
    for (const target of targets) {
      const edge = { from: fn.id, to: target.id, callee: call.callee, kind: call.kind, line: call.line, col: call.col, orderGroup: call.orderGroup,
        cond: call.cond, via: call.via, macroChain: call.macroChain, macroDefinitions: call.macroDefinitions };
      if (call.onceWhenGatesMatch) edge.onceWhenGatesMatch = true;
      if (target.missingVariants) edge.missingVariants = target.missingVariants;
      markVariants(edge, siteIdOf(fn, call), target, callerWorlds);
    }
  };
  /** 一处间接调用：逐组世界收集目标，同一目标的各组合并后一起写出。 */
  const indirectSite = (fn, call, callerWorlds) => {
    const siteId = siteIdOf(fn, call), found = new Map();
    const add = (target, worlds, detail) => {
      const key = `${target.id}\0${detail.resolution}`, at = target.worlds & worlds;
      if (found.has(key)) { found.get(key).worlds |= at; return true; }
      if (detail.dynamicDispatch && totalExpandedFnptrEdges++ >= MAX_FNPTR_EDGES_PER_MODEL) return false;
      found.set(key, { worlds: at, edge: {
        from: fn.id, to: target.id, callee: target.name, kind: 'fnptr', line: call.line, col: call.col, orderGroup: call.orderGroup,
        ...(call.onceWhenGatesMatch && { onceWhenGatesMatch: true }), cond: call.cond, siteId, ...detail,
        macroChain: call.macroChain, macroDefinitions: call.macroDefinitions } });
      return true;
    };
    return {
      add,
      /** 展开全部静态候选。上限按被调函数计，同一函数的各车型实现只占一个名额。 */
      expand(targets, worlds, via) {
        const unique = new Map();
        for (const target of targets) {
          if (unique.has(target.id)) unique.get(target.id).worlds |= target.worlds;
          else unique.set(target.id, { ...target });
        }
        const slotOf = target => ((target.worlds & worlds) === worlds ? target.id : target.name);
        const names = new Set([...unique.values()].map(slotOf)), allowed = new Set([...names].slice(0, MAX_FNPTR_EDGES_PER_SITE));
        for (const target of unique.values()) {
          if (allowed.has(slotOf(target)) && !add(target, worlds, { via, resolution: 'possible', dynamicDispatch: true })) break;
        }
        return names.size > allowed.size;
      },
      note(worlds, table, detail, targets) {
        indirectCalls.push({
          caller: fn.id, callerName: fn.name, file: fn.file, line: call.line, col: call.col, siteId, ...detail, matchedSlots: targets.length,
          table: table ? { name: table.name, file: table.file, line: table.line, isStatic: table.isStatic } : null,
          ...(space.none || worlds === callerWorlds ? {} : { variants: space.keys(worlds) }),
          candidates: targets.map(({ slot, name, id, worlds: at }) => ({ slot, name, id,
            ...(space.none || (at & worlds) === worlds ? {} : { variants: space.keys(at) }) })),
        });
      },
      flush() {
        for (const { edge, ...at } of found.values()) markVariants(edge, siteId, at, callerWorlds);
        return found.size > 0;
      },
    };
  };
  /** 直接调用形式的函数指针变量：fp()。没有任何候选时返回 false，按外部函数处理。 */
  const linkScalarPointer = (fn, call, loops, callWorlds, callerWorlds) => {
    const scalarRef = { callee: null, receiver: call.callee, path: [], indexExprs: [], member: null, firstOp: null, via: call.callee, line: call.line, col: call.col };
    const binding = declarationAt(call.callee, fn.file, call);
    let site;
    for (const worlds of dispatchParts(fn, [scalarRef], callWorlds)) {
      const tbl = lookupTable(fn, scalarRef, worlds);
      if (!tbl && (!binding || binding.isFunction)) continue;
      const cands = new Map();
      if (tbl) {
        for (const slot of matchTableSlots(tbl, [], null)) {
          for (const target of [slot.rawTarget, ...slot.candidateTargets || []]) {
            if (target) addTargets(cands, target, tbl.file, slot.slot || call.callee, worlds, slot.slot);
          }
        }
        const loop = loops?.find(({ start, end }) => compareLocation(start, call) <= 0 && compareLocation(call, end) <= 0);
        for (const w of (writesForCall(tbl, fn.file, call, worlds) || [])) {
          if (w.path.length) continue;
          // 同一循环内靠后的写入可能经回边到达下一轮调用。
          if (w.fnId === fn.id && compareLocation(w, call) >= 0 && (!loop || compareLocation(w, loop.end) > 0)) continue;
          for (const rhsT of (w.rhsTargets || [])) {
            if (targetKind(rhsT, w.file, { line: w.line, col: w.col }, w.fnId) !== 'function') continue;
            addTargets(cands, rhsT, w.file, `write:${w.line}`, worlds);
          }
        }
      }
      for (const rhsT of (binding?.rhsTargets || [])) {
        if (targetKind(rhsT, binding.file, binding.declaration, tbl?.functionId) !== 'function') continue;
        addTargets(cands, rhsT, binding.file, 'decl', worlds, 'decl:' + binding.declaration.line);
      }
      if (!cands.size) continue;
      const targets = [...cands.values()], via = call.via || call.callee;
      site ??= indirectSite(fn, call, callerWorlds);
      const truncated = site.expand(targets, worlds, via);
      site.note(worlds, tbl, { expr: via, receiver: call.callee, member: null, indices: [], resolution: 'possible', truncated }, targets);
    }
    return site?.flush() || false;
  };

  for (const { fn, calls, nesting, mentions, taskEvidence, loops } of functionRecords) {
    const edgeStart = edges.length;
    const callerWorlds = fnWorlds(fn);
    for (const call of headerCalls(fn, calls)) {
      const callWorlds = call.worlds ? call.worlds & callerWorlds : callerWorlds;
      if (call.callee) {
        if (dispatchPolicy === 'expand' && !byName.has(call.callee) && linkScalarPointer(fn, call, loops, callWorlds, callerWorlds)) continue;
        linkDirect(fn, call, call.resolvedTarget ? [{ id: call.resolvedTarget, worlds: callWorlds }]
          : resolveCallees(call.callee, fn.file, undefined, callWorlds), callerWorlds);
        continue;
      }
      const site = indirectSite(fn, call, callerWorlds);
      const binding = (call.firstOp === '->' || dispatchPolicy === 'expand') ? declarationAt(call.receiver, fn.file, call) : null;
      const aliasBinding = call.firstOp === '->' ? binding : null;
      const refs = aliasBinding?.alias ? [aliasBinding.alias, ...(aliasBinding.alternatives || [])] : [call];
      for (const worlds of dispatchParts(fn, refs, callWorlds)) {
        const sources = dispatchSources(fn, call, aliasBinding, worlds);
        const tables = new Set(sources.map(source => source.table).filter(Boolean));
        const table = tables.size === 1 ? [...tables][0] : null;
        const matched = [];
        const expanded = new Map();
        let uncertain = aliasBinding?.uncertain || (aliasBinding?.alias && !pruneInactive &&
          aliasBinding.declaration.cond && aliasBinding.declaration.cond !== call.cond);
        for (const source of sources) {
          if (!source.table) continue;
          const writes = writesForCall(source.table, fn.file, call, worlds);
          if (possiblyWritten(writes, source.path) || (aliasBinding?.alias && source.path.includes(null))) uncertain = true;
          for (const slot of matchTableSlots(source.table, source.path, writes)) {
            matched.push({ ...slot, file: source.table.file });
            if (dispatchPolicy === 'expand') for (const target of [slot.rawTarget, ...slot.candidateTargets || []]) {
              if (target) addTargets(expanded, target, source.table.file, slot.slot, worlds);
            }
          }
          if (dispatchPolicy === 'expand' && writes) {
            for (const w of writes) {
              if (!w.escape && !compatiblePaths(w.path, source.path) && !compatiblePaths(source.path, w.path)) continue;
              for (const rhsT of (w.rhsTargets || [])) {
                if (targetKind(rhsT, w.file, { line: w.line, col: w.col }, w.fnId) !== 'function') continue;
                const wSlot = w.member ? `.${w.member}` : w.indices.length ? `[${w.indices.map(i => i ?? '?').join('][')}]` : 'write';
                addTargets(expanded, rhsT, w.file, wSlot, worlds, wSlot + '@' + w.line);
              }
            }
          }
        }
        if (dispatchPolicy === 'expand' && expanded.size === 0 && call.member && binding?.recordType) {
          for (const rc of resolveRecordFieldCandidates(binding, call, fn, worlds)) expanded.set(rc.id + '\0' + rc.slot, rc);
        }
        const uniqueTargets = [...new Set(matched.map((s) => s.target))];
        const allConstIndices = sources.every(source => !source.path.includes(null));
        const strictSingle = Boolean(table && !table.synthetic && !table.incomplete && !uncertain &&
          uniqueTargets.length === 1 && uniqueTargets[0] !== null &&
          (allConstIndices || (matched.length === 1 && !tablesWithFilteredTargets.has(table))));
        const detail = { expr: call.via || '', receiver: call.receiver || null, member: call.member || null,
          indices: sources.length === 1 ? sources[0].indexExprs : call.indexExprs };
        if (strictSingle) {
          const exact = new Map();
          addTargets(exact, uniqueTargets[0], table.file, '', worlds);
          for (const target of exact.values()) site.add(target, worlds, { via: call.via, resolution: 'exact' });
        } else if (dispatchPolicy === 'expand' && expanded.size > 0) {
          const targets = [...expanded.values()];
          const truncated = site.expand(targets, worlds, call.via);
          site.note(worlds, table, { ...detail, resolution: 'possible', truncated }, targets);
        } else {
          // strict 模式或静态零候选的未解析函数指针：保留调用点供检查/诊断
          const candidates = new Map();
          for (const { slot, target, file } of matched) if (target !== null) addTargets(candidates, target, file, slot, worlds);
          site.note(worlds, table, { ...detail, resolution: 'unresolved', truncated: false }, [...candidates.values()]);
        }
      }
      site.flush();
    }
    const resolvedCalls = edges.slice(edgeStart);
    if (nesting && resolvedCalls.length > 1 && hasNestedCall(nesting, resolvedCalls)) fn.hasNestedCalls = true;
    // 未绑定的成员调用不会形成边，清除其占用的序号，同时保留嵌套实参的先后次序。
    const groups = [...new Set(resolvedCalls.map(e => e.orderGroup))].sort((a, b) => a - b);
    const ordinal = new Map(groups.map((group, index) => [group, index + 1]));
    for (const edge of resolvedCalls) edge.orderGroup = ordinal.get(edge.orderGroup);
    applyTaskEvidence(fn, taskEvidence, byName, space);
    for (const counter of [...(fn.counterIncrements || []), ...(fn.callDividers || []).flatMap(site => site.gates)]) {
      if (counter.local) continue;
      const name = counter.counter;
      counter.variable = [`var::${fn.file}::${name}`, variableId(space, { name, file: fn.file }), `var::${name}`]
        .find(id => byId.has(id) || tentativeCounters.has(id));
      if (!counter.variable) delete counter.variable;
    }
    fn.varAccess = [];
    for (const mention of mentions) {
      const { name, line, read, write } = mention;
      for (const id of lookupVars(fn, name)) {
        fn.varAccess.push({ id, name, line, read, write });
        edges.push({
          from: fn.id,
          to: id,
          callee: name,
          kind: 'var',
          line,
          via: write ? (read ? '读写' : '写') : '读',
        });
      }
    }
  }
  functionRecords.length = 0;

  // 外部符号虚拟节点
  const externals = new Map();
  const noteExternal = id => {
    if (id.startsWith('ext::') && !externals.has(id)) {
      externals.set(id, { id, name: id.slice(5), file: '<external>', line: 0, isStatic: false, external: true, params: [] });
    }
  };
  for (const edge of edges) noteExternal(edge.to);
  for (const call of indirectCalls) for (const candidate of call.candidates) noteExternal(candidate.id);

  // 邻接表
  const allNodes = new Map([...byId, ...externals]);
  const callsByMacro = new Map();
  for (const e of edges.filter((edge) => edge.kind !== 'var')) for (const id of e.macroDefinitions || []) {
    if (!callsByMacro.has(id)) callsByMacro.set(id, []);
    callsByMacro.get(id).push(e);
  }
  const symbols = headerSymbols(parsed, (name, file) => resolveCallees(name, file).map(target => target.id),
    new Set([...byName.keys(), ...edges.filter(e => e.kind !== 'var').map(e => e.callee)]), macros, callsByMacro, skipTypeDependentCall);
  for (const symbol of symbols) for (let i = 0; i < symbol.targetIds.length; i++) {
    const id = symbol.targetIds[i];
    if (!allNodes.has(id) && id.startsWith('ext::')) {
      const node = { id, name: id.slice(5), file: '<external>', line: 0, external: true, params: [] };
      externals.set(id, node);
      allNodes.set(id, node);
    }
  }
  for (const symbol of symbols) allNodes.set(symbol.id, symbol);
  const headerEdges = symbols.flatMap((symbol) => [
    ...symbol.targetIds.map((to) => ({ from: symbol.id, to, callee: allNodes.get(to)?.name || to,
      kind: 'macro', line: symbol.line, via: symbol.name, headerReference: true })),
    ...(callsByMacro.get(symbol.id) || []).map((e) => ({ ...e, to: symbol.id, callee: symbol.name, headerReference: true })),
  ]);

  const model = {
    root,
    ...(sourceFiles ? { _sourceFiles: sourceFiles } : {}),
    ...(variants ? { variants } : {}),
    ...(activeSet ? { sourceSelection: { profile: parserOptions.buildProfileId || null, excluded: rawFiles.length - files.length } } : {}),
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
    files: parsed.map((p) => ({ rel: p.rel, isHeader: p.isHeader, bytes: p.bytes })),
    functions,
    headerSymbols: symbols,
    headerEdges,
    variables: linkedVariables.spare.size ? variables.filter(v => !linkedVariables.spare.has(v) || edges.some(e => e.to === v.id)) : variables,
    externals: [...externals.values()],
    edges,
    macros: [...macroDefs.values()],
    fnptrTables: cleanedTables,
    indirectCalls,
    includes,
    warnings,
    externalDeps: [...externalDeps.values()],
    ...(externalHeaders.size ? { externalHeaders } : {}),
    missingIncludes: [...missingIncludes],
    compilationUnits: parserOptions?.compilationUnits || {},
    ...(Array.isArray(parserOptions?.defines) && parserOptions.defines.length ? { buildDefines: [...parserOptions.defines] } : {}),
    ...(pruneInactive ? {
      pruneInactive: true, includeDirs: parserOptions.includeDirs || [], includeOptions: parserOptions.includeOptions,
      forcedIncludes: parserOptions.forcedIncludes || [], macroIncludes: parserOptions.macroIncludes,
      macroArgs: parserOptions.macroArgs, languageStandard: parserOptions.languageStandard,
      workingDirectory: parserOptions.workingDirectory,
    } : {}),
  };

  return model;
}

export const builtinParser = {
  id: 'builtin',
  name: '内置快速解析 (Lexer + Tree-sitter)',
  available: () => ({ ok: true }),
  cacheKey: (root, options = {}) => {
    const policy = options?.dispatchPolicy === 'strict' ? 'strict' : 'expand';
    const hasProfile = Boolean(options?.buildProfileId);
    const hasActive = Array.isArray(options?.activeFiles);
    const hasDefines = Array.isArray(options?.defines) && options.defines.length > 0;
    if (!hasProfile && !hasActive && !hasDefines && policy === 'expand') return 'builtin:32';
    return JSON.stringify([
      'builtin:32',
      policy,
      options?.buildProfileId || null,
      hasActive ? options.activeFiles : null,
      hasDefines ? options.defines : [], options.includeDirs || [], options.forcedIncludes || [], options.compilationUnits || {},
      options.includeOptions, options.macroArgs, options.macroIncludes, options.languageStandard, options.workingDirectory,
    ]);
  },
  parse: (root, { sourceFiles, scan, parserOptions }) => buildBuiltinIndex(root, sourceFiles, scan, parserOptions),
  buildDataflow: buildBuiltinDataflow,
  compareDefinitions: definitionsOf,
  compareMacros: macroDiff,
  fingerprint,
};
