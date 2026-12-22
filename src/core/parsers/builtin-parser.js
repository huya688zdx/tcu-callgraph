import path from 'node:path';
import { applyTaskEvidence } from '../task-periods.js';
import { applyStaticSchedule } from '../tcu-schedule.js';
import { bindMethodCalls } from '../cpp-methods.js';
import { fillTable } from '../extract.js';
import { plainMacro } from '../preproc.js';
import { headerSymbols } from '../header-symbols.js';
import { hasNestedCall } from '../detect-tasks.js';

import { HDR_EXT, compareSourcePaths, listProjectDefs, listSourceFiles } from '../source-files.js';
import { detectProjectVariants, isHostSimFile, isTestFile, linkVariables, nodeWorlds, splitWorlds, variableId, variantIndex } from '../variants.js';
import { buildBuiltinDataflow } from './builtin-dataflow.js';
import { definitionsOf, fingerprint, macroDiff } from './builtin-comparison.js';
import { mergeParts, settleCalls, tokenEnums } from './builtin-extract.js';
import { collectFacts, collectProfileFacts, headerResolver } from './builtin-facts.js';
import { loadFacts, restoreFacts } from './builtin-loader.js';
import { VariantMacros } from './builtin-variants.js';

function sharedDirectoryDepth(directory, file) {
  const parts = file.split('/');
  let depth = 0;
  while (depth < directory.length && depth < parts.length - 1 && directory[depth] === parts[depth]) depth++;
  return depth;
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

/** 参与解析的文件（先头文件后源文件）与选项。没有构建配置的普通扫描可以逐文件独立提取。 */
export function parsePlan(root, sourceFiles = null, scan = null, parserOptions = {}) {
  // 比较时仅替换文件来源，符号身份和层级仍相对于总代码目录。
  const rawFiles = scan?.files ?? (sourceFiles
    ? [...sourceFiles].map(([rel, abs]) => ({ rel, abs, isHeader: HDR_EXT.test(rel) })).sort((a, b) => compareSourcePaths(a.rel, b.rel))
    : listSourceFiles(root).map((abs) => ({ rel: path.relative(root, abs).replace(/\\/g, '/'), abs, isHeader: HDR_EXT.test(abs) })));
  const activeSet = Array.isArray(parserOptions?.activeFiles)
    ? new Set(parserOptions.activeFiles.map((rel) => (process.platform === 'win32' ? rel.toLowerCase() : rel)))
    : null;
  const files = activeSet
    ? rawFiles.filter((file) => file.isHeader || activeSet.has(process.platform === 'win32' ? file.rel.toLowerCase() : file.rel))
    : rawFiles;
  const headers = files.filter((file) => file.isHeader);
  const sources = files.filter((file) => !file.isHeader);
  const pruneInactive = Boolean(
    parserOptions?.buildProfileId ||
    (Array.isArray(parserOptions?.defines) && parserOptions.defines.length > 0),
  );

  const dispatchPolicy = parserOptions?.dispatchPolicy === 'strict' ? 'strict' : 'expand';
  const options = { dispatchPolicy, pruneInactive };
  // 构建配置选定的文件会一起编译，不再划分变体；undefined 表示从工程本身识别。
  const variants = activeSet ? null : parserOptions?.variants;
  // 只有自行识别时才用得到机种一览表。
  const defs = variants === undefined ? scan?.defs ?? listProjectDefs(root) : [];
  return { rawFiles, files: [...headers, ...sources], options, parserOptions, sourceFiles, variants, defs };
}

/** 同步收集全部事实。普通扫描的事实也可以来自别处（多线程、缓存），直接交给 linkFacts。 */
function collectAll(root, plan) {
  const { files, rawFiles, options, parserOptions, sourceFiles, variants, defs } = plan;
  if (!options.pruneInactive) return collectFacts(files, options, { variants, defs });
  // 只给了宏时仍区分同名定义，但不另猜宏的取值。
  const warnings = [], division = variants === undefined ? detectProjectVariants(files, { headerOnly: false, defs, warnings }) : variants;
  const collected = collectProfileFacts(root, files, rawFiles, { ...parserOptions, allowLocalIncludes: !sourceFiles }, options);
  return { ...collected, variants: division, warnings: [...warnings, ...collected.warnings] };
}

/**
 * 链接：把各文件的事实合成调用图。
 * @param {{facts:Array, variants:object|null, table:object}} collected facts 是与 plan.files 同序的事实，会被改写，不能重复使用；
 *   table 是提取时用的头文件宏表
 * @returns {object} model
 */
export function linkFacts(root, plan, collected, { scan = null, startedAt = Date.now() } = {}) {
  const { parserOptions, sourceFiles, options: { dispatchPolicy, pruneInactive } } = plan;
  const sources = plan.files.filter(file => !file.isHeader);
  const { facts, variants = null, table: headerMacros, warnings: readWarnings = [], headerVariants = new Map(), externalDeps = new Map(),
    externalHeaders = new Map(), missingIncludes = [] } = collected;
  const space = variantIndex(variants);

  // ---------------- 合并各文件的事实 ----------------
  const parsed = [], includes = [], warnings = [...(scan?.warnings ?? []), ...readWarnings];
  const macros = new Map();
  // 宏清单：同名后定义覆盖前定义，与「全局宏表」旧口径一致；互斥变体各留一份
  const macroDefs = new Map();
  const functions = [], functionRecords = [], fnptrTablesList = [], initializers = [], scheduleRows = [];
  const typedefsByFile = new Map(), typedefHeadersByName = new Map();
  // 局部变量名（ret、i）在上万个函数里重复出现，只按名字收集会让每次查找扫过整个工程。
  const dispatchDeclarations = new Map(); // 文件 -> 名字 -> 声明
  const filePrototypes = new Map(); // 文件 -> 文件作用域的函数原型
  const headerPrototypes = new Map(); // 名字 -> 声明过该原型的头文件
  const aliasUsesByFile = new Map();
  const tentativeCounters = new Set(), varById = new Map();
  for (const file of facts) {
    const { rel, isHeader, bytes } = file, variant = space.tag(rel);
    if (file.warning) { warnings.push(file.warning); continue; }
    includes.push(...file.includes);
    scheduleRows.push(...file.scheduleRows);
    for (const [name, def] of file.macros) {
      if (def) macroDefs.set(variant ? `${variant}\0${name}` : name, def);
      if (!isHeader || pruneInactive) continue;
      if (def) macros.set(name, def);
      else macros.delete(name);
    }
    if (file.typedefs.size) typedefsByFile.set(rel, file.typedefs);
    if (isHeader) for (const [name, entries] of file.typedefs) {
      if (!entries.some(entry => entry.fileScope)) continue;
      if (!typedefHeadersByName.has(name)) typedefHeadersByName.set(name, []);
      typedefHeadersByName.get(name).push(rel);
    }
    for (const record of file.functions) {
      functionRecords.push(record);
      functions.push(record.fn);
    }
    fnptrTablesList.push(...file.tables);
    initializers.push(...file.initializers);
    dispatchDeclarations.set(rel, file.declarations);
    filePrototypes.set(rel, file.prototypes);
    if (isHeader) for (let i = 0; i < file.prototypes.length; i += 3) {
      const name = file.prototypes[i];
      if (!headerPrototypes.has(name)) headerPrototypes.set(name, new Set());
      headerPrototypes.get(name).add(rel);
    }
    if (file.aliasUses.length) aliasUsesByFile.set(rel, file.aliasUses);
    for (const v of file.tentative) tentativeCounters.add(variableId(space, { ...v, file: rel }));
    for (const v of file.variables) {
      // static 变量按文件区分；普通全局变量跨文件同名即同一个，互斥变体各有各的
      v.id = variableId(space, v);
      const prev = varById.get(v.id);
      // extern 只是声明，真实定义优先
      if (!prev || (prev.isExtern && !v.isExtern)) varById.set(v.id, v);
    }
    // 分层时公共头文件里的包装宏在各车型下可能展开到不同函数，每组世界各用一张宏表。
    const macroScopes = isHeader && headerMacros instanceof VariantMacros ? (def) => {
      const code = def.body.filter(token => token.t === 'id').map(token => token.v);
      return headerMacros.partition(space.mask(rel), { code }).map(worlds => headerMacros.base(worlds));
    } : null;
    parsed.push({ rel, isHeader, bytes, macroChanges: isHeader ? new Map(file.macros) : null, macroScopes, profileScope: file.profileScope ?? null });
  }

  // ---------------- 链接 ----------------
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
  let declaredNames;
  /** 工程里任何地方声明或定义过的函数、对象名。 */
  const declared = (name) => {
    if (!declaredNames) {
      declaredNames = new Set(functions.map(fn => fn.name));
      for (const declarations of dispatchDeclarations.values()) for (const known of declarations.keys()) declaredNames.add(known);
      for (const list of filePrototypes.values()) for (let i = 0; i < list.length; i += 3) declaredNames.add(list[i]);
    }
    return declaredNames.has(name);
  };
  const skipTypeDependentCall = (file, call, params = []) => {
    // 同一处宏调用的两种读法：工程里声明过同名函数或对象时不展开，否则取宏展开。
    if (call.unlessDeclared ? declared(call.unlessDeclared) : call.ifDeclared && !declared(call.ifDeclared)) return true;
    // (T)(x)：工程里既没有这个函数也没有这个对象时只能是类型转换。
    if (call.parenthesized && !params.includes(call.callee) &&
        (isTypedefAt(file, call.callee, call) || !declared(call.callee))) return true;
    return call.requiresTypes?.some(type => params.includes(type.v) || !isTypedefAt(file, type.v, type));
  };
  for (const record of functionRecords) {
    const { fn, parts } = record, isCast = call => skipTypeDependentCall(fn.file, call, fn.params);
    settleCalls(record, isCast);
    if (!parts) continue;
    for (const part of parts) settleCalls(part, isCast);
    mergeParts(record, space);
  }
  bindMethodCalls(functionRecords);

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
   * foreign 是借用别的车型的定义时，调用者所在的世界。
   */
  const resolveCallees = (name, fromFile, sourceFile, worlds = space.mask(fromFile)) => {
    const all = byName.get(name);
    if (!all) return [{ id: `ext::${name}`, worlds }];
    const local = byId.get(`${fromFile}::${name}`) || (sourceFile && byId.get(`${sourceFile}::${name}`));
    if (local) return [{ id: local.id, worlds }];
    const visibleStatic = f => f.isStatic && headerPaths.has(f.file) && includesHeader(fromFile, f.file);
    if (all.length === 1) return [{ id: !all[0].isStatic || visibleStatic(all[0]) ? all[0].id : `ext::${name}`, worlds,
      ...(fnWorlds(all[0]) & worlds ? {} : { foreign: worlds }) }];
    const key = space.none || isTestFile(fromFile) || isHostSimFile(fromFile) ? null : `${worlds}\0${name}`;
    if (key && exclusiveLinks.has(key)) return exclusiveLinks.get(key);
    const linkable = all.filter(f => !f.isStatic || visibleStatic(f));
    const statics = new Set(linkable.filter(f => f.isStatic));
    if (!linkable.length) return [{ id: `ext::${name}`, worlds }];
    // 调用者所在车型没有这个定义：列出别的车型里的全部候选，不挑一个冒充。
    const foreign = !linkable.some(f => fnWorlds(f) & worlds);
    let candidates = foreign ? linkable : linkable.filter(f => fnWorlds(f) & worlds);
    // 产品代码只要在某个车型里有真实定义，就不拿测试桩去填其余车型的空缺。
    if (!space.none && !isTestFile(fromFile)) {
      const real = candidates.filter(f => !isTestFile(f.file) && (isHostSimFile(fromFile) || !isHostSimFile(f.file)));
      if (real.length) candidates = real;
    }
    let chosen = false;
    const links = perWorld(candidates, fnWorlds, foreign ? space.all : worlds, (present) => {
      chosen ||= present.length > 1;
      const visible = present.filter(f => statics.has(f));
      return pickDefinition(visible.length ? visible : present, fromFile);
    }).map(({ item, worlds: mask }) => ({ id: item.id, worlds: mask, ...(foreign ? { foreign: worlds } : {}) }));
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
  const declarationsIn = (file, name) => dispatchDeclarations.get(file)?.get(name);
  const prototypeIndex = new Map();
  const prototypesOf = (file) => {
    if (!prototypeIndex.has(file)) {
      const index = new Map(), list = filePrototypes.get(file) || [];
      for (let i = 0; i < list.length; i += 3) {
        const binding = { declaration: { v: list[i], line: list[i + 1], col: list[i + 2] }, isFunction: true, fileScope: true, scope: { end: null }, file };
        if (index.has(list[i])) index.get(list[i]).push(binding);
        else index.set(list[i], [binding]);
      }
      prototypeIndex.set(file, index);
    }
    return prototypeIndex.get(file);
  };
  /** 文件作用域原型里，位置在 location 之前的最后一个。 */
  const prototypeAt = (name, file, location) => prototypesOf(file).get(name)?.findLast(p => compareLocation(location, p.declaration) > 0);
  const declarationAt = (name, file, location) => {
    const prototype = prototypeAt(name, file, location);
    const list = declarationsIn(file, name);
    if (!list) return prototype;
    // 声明按出现先后排列。先折半找到 location 之前的位置，再向前找第一个作用域仍然有效的。
    let low = 0, high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compareLocation(location, list[middle].declaration) > 0) low = middle + 1;
      else high = middle;
    }
    for (let i = low - 1; i >= 0; i--) {
      const p = list[i];
      if (p.scope.end && compareLocation(location, p.scope.end) >= 0) continue;
      if (p.typeToCheck && !isTypedefAt(file, p.typeToCheck.v, p.typeToCheck)) continue;
      return prototype && compareLocation(prototype.declaration, p.declaration) > 0 ? prototype : p;
    }
    return prototype;
  };
  const targetKind = (name, file, location, functionId) => {
    const local = declarationAt(name, file, location);
    if (local && !local.isFunction) return 'object';
    if ((!local || local.fileScope) && byId.get(functionId)?.params.includes(name)) return 'object';
    if (local || (byName.has(name) && linksInProject(name, file))) return 'function';
    const declared = [...headerPrototypes.get(name) || []].some(header => header !== file && includesHeader(file, header));
    return declared ? 'function' : 'unknown';
  };
  // 只有会被当作调用入口的名字，或经成员写入函数的对象，才需要建表和跟踪写入。
  // 其余局部变量、标定数组占绝大多数，填表和查作用域都是白费。
  const dispatchNames = new Set();
  const mayBeFunction = (name, file) => byName.has(name) || headerPrototypes.has(name) ||
    !!prototypesOf(file).get(name) || !!declarationsIn(file, name);
  const noteCalls = (calls) => {
    for (const { callee, receiver } of calls) {
      if (callee ? !byName.has(callee) : receiver) dispatchNames.add(callee || receiver);
    }
  };
  for (const { calls, writes } of functionRecords) {
    noteCalls(calls);
    for (const { receiver, member, rhsTargets } of writes) if (member && rhsTargets?.length) dispatchNames.add(receiver);
  }
  for (const variants of headerVariants.values()) for (const { callsByName } of variants.values()) for (const calls of callsByName.values()) noteCalls(calls);
  for (const byName of dispatchDeclarations.values()) for (const list of byName.values()) for (const { alias, alternatives } of list) {
    if (alias) dispatchNames.add(alias.receiver);
    for (const { receiver } of alternatives || []) dispatchNames.add(receiver);
  }
  for (const uses of aliasUsesByFile.values()) for (const { alternative } of uses) if (alternative) dispatchNames.add(alternative.receiver);
  for (const initializer of initializers) {
    // 标定、寄存器一类的数据表里没有函数名，只有被当作调用入口时才需要知道它的形状。
    const { table, names, designated } = initializer;
    if (!designated && !dispatchNames.has(table.name) && !names.some(name => mayBeFunction(name, table.file))) { table.unused = true; continue; }
    fillTable(initializer, lookupInitializerType,
      (token, file, functionId) => targetKind(token.v, file, token, functionId) === 'function', tokenEnums);
  }
  for (const [file, uses] of aliasUsesByFile) {
    const counts = new Map();
    for (const { name } of uses) counts.set(name, (counts.get(name) || 0) + 1);
    for (const use of uses) {
      const binding = declarationAt(use.name, file, { line: use.line, col: use.col + 1 });
      if (!binding || compareLocation(use, binding.declaration) === 0) continue;
      if (!binding.alias) {
        if (use.alternative) {
          binding.alias = use.alternative;
          if (counts.get(use.name) > 1) binding.uncertain = true;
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
    // 间接调用的候选次序由全局表的登记次序决定：按名字首次出现的先后处理，同名的按文件先后。
    // 同名的几份定义按哪份会编译排过先后，两个函数头也可能共用一个函数体，所以不能假定函数按行号排列、互不重叠。
    const spans = new Map();
    const enclosingFunction = (file, line) => {
      if (!spans.has(file)) {
        const list = (byFileFunctions.get(file) || []).map((fn, order) => ({ fn, order, reach: 0 })).sort((a, b) => a.fn.line - b.fn.line);
        list.forEach((span, i) => { span.reach = Math.max(span.fn.endLine, list[i - 1]?.reach ?? 0); });
        spans.set(file, list);
      }
      const list = spans.get(file);
      let low = 0, high = list.length, found;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (list[middle].fn.line <= line) low = middle + 1;
        else high = middle;
      }
      while (low-- > 0 && list[low].reach >= line) {
        if (list[low].fn.endLine >= line && !(found?.order < list[low].order)) found = list[low];
      }
      return found?.fn;
    };
    const bindingsByName = new Map();
    for (const byName of dispatchDeclarations.values()) for (const [name, bindings] of byName) {
      if (!bindingsByName.has(name)) bindingsByName.set(name, []);
      bindingsByName.get(name).push(bindings);
    }
    for (const [name, bindings] of bindingsByName) for (const group of dispatchNames.has(name) ? bindings : []) {
      for (const binding of group) {
        if (binding.isFunction || binding.hasBraceInit || binding.isExtern || binding.isParam) continue;
        const declKey = `${binding.file}:${binding.declaration.line}:${binding.declaration.v}`;
        if (realTableLocations.has(declKey)) continue;
        const enclosingFn = !binding.fileScope
          ? enclosingFunction(binding.file, binding.declaration.line)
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
    if (raw.unused) continue;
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
      const binding = declarationsIn(entry.file, entry.name)?.find(p => p.declaration === raw.declaration);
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
      if (!dispatchNames.has(write.receiver) || !tableNames.has(write.receiver)) continue;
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
    for (const { id, worlds: at, foreign } of resolveCallees(name, file, undefined, worlds & space.mask(file) || worlds)) {
      const prior = targets.get(id + '\0' + key);
      // 有自己的定义就不算借用。
      if (!prior || (prior.foreign && !foreign)) targets.set(id + '\0' + key, { slot, name, id, worlds: at, foreign });
      else if (!foreign) prior.worlds |= at;
      else if (prior.foreign) { prior.worlds |= at; prior.foreign |= foreign; }
    }
  };

  const indirectCalls = [];
  const siteIdOf = (fn, call) => `${fn.id}@${call.line}:${call.col ?? 0}`;
  // 只在部分变体里成立的边标出 variants，并共用一个调用点，不会被当成多次调用。
  const markVariants = (edge, siteId, { worlds, foreign }, callerWorlds) => {
    if (!space.none && worlds !== callerWorlds) Object.assign(edge, { siteId, variants: space.keys(worlds) });
    if (foreign) {
      edge.foreign = true;
      if (foreign !== callerWorlds) edge.borrowedBy = space.keys(foreign);
    }
    edges.push(edge);
  };
  const linkDirect = (fn, call, targets, callerWorlds) => {
    for (const target of targets) {
      const edge = { from: fn.id, to: target.id, callee: call.callee, kind: call.kind, line: call.line, col: call.col, orderGroup: call.orderGroup,
        cond: call.cond, via: call.via, macroChain: call.macroChain, macroDefinitions: call.macroDefinitions };
      if (call.onceWhenGatesMatch) edge.onceWhenGatesMatch = true;
      markVariants(edge, siteIdOf(fn, call), target, callerWorlds);
    }
  };
  /** 一处间接调用：逐组世界收集目标，同一目标的各组合并后一起写出。 */
  const indirectSite = (fn, call, callerWorlds) => {
    const siteId = siteIdOf(fn, call), found = new Map();
    const add = (target, worlds, detail) => {
      const { foreign } = target, key = `${target.id}\0${detail.resolution}${foreign ? '\0借用' : ''}`, at = foreign ? target.worlds : target.worlds & worlds;
      const prior = found.get(key);
      if (prior) {
        prior.worlds |= at;
        if (foreign) prior.foreign |= foreign;
        return true;
      }
      if (detail.dynamicDispatch && totalExpandedFnptrEdges++ >= MAX_FNPTR_EDGES_PER_MODEL) return false;
      found.set(key, { worlds: at, foreign, edge: {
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
          const prior = unique.get(target.id);
          if (!prior || (prior.foreign && !target.foreign)) unique.set(target.id, { ...target });
          else if (!target.foreign) prior.worlds |= target.worlds;
          else if (prior.foreign) { prior.worlds |= target.worlds; prior.foreign |= target.foreign; }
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

  const accessed = linkedVariables.spare.size ? new Set(edges.map(edge => edge.to)) : null;
  const model = {
    root,
    ...(sourceFiles ? { _sourceFiles: sourceFiles } : {}),
    ...(variants ? { variants } : {}),
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    files: parsed.map((p) => ({ rel: p.rel, isHeader: p.isHeader, bytes: p.bytes })),
    functions,
    headerSymbols: symbols,
    headerEdges,
    variables: accessed ? variables.filter(v => !linkedVariables.spare.has(v) || accessed.has(v.id)) : variables,
    externals: [...externals.values()],
    edges,
    macros: [...macroDefs.values()].map(plainMacro),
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
    if (!hasProfile && !hasActive && !hasDefines && policy === 'expand') return 'builtin:34';
    return JSON.stringify([
      'builtin:34',
      policy,
      options?.buildProfileId || null,
      hasActive ? options.activeFiles : null,
      hasDefines ? options.defines : [], options.includeDirs || [], options.forcedIncludes || [], options.compilationUnits || {},
      options.includeOptions, options.macroArgs, options.macroIncludes, options.languageStandard, options.workingDirectory,
    ]);
  },
  parse(root, { sourceFiles, scan, parserOptions }) {
    const startedAt = Date.now();
    const plan = parsePlan(root, sourceFiles, scan, parserOptions);
    return linkFacts(root, plan, collectAll(root, plan), { scan, startedAt });
  },
  /**
   * 与 parse 结果相同，但复用缓存里没有失效的文件，其余按待处理的源码量决定是否分给多个线程。
   * save 把本次结果写回缓存，可以等模型交出去之后再调用。
   */
  async load(root, { scan, sourceFiles, parserOptions, cache = null, prefetched, threads, onProgress = () => {} }) {
    const startedAt = Date.now();
    const plan = parsePlan(root, sourceFiles, scan, parserOptions);
    if (plan.options.pruneInactive) return { model: linkFacts(root, plan, collectAll(root, plan), { scan, startedAt }), extracted: plan.files.length, threads: 1, save() {} };
    const { extracted, threads: used, save, ...collected } = await loadFacts(root, plan.files, plan.options,
      { cache, prefetched, variants: plan.variants, defs: plan.defs, threads, onProgress });
    onProgress({ phase: 'link' });
    return { model: linkFacts(root, plan, collected, { scan, startedAt }), extracted, threads: used, save };
  },
  /** 还不知道解析参数时，先按默认选项把上次的事实读进来，交给 load 的 prefetched。 */
  prefetch(root, scan, cache) {
    const { files, options } = parsePlan(root, null, scan);
    return restoreFacts(root, files, options, cache);
  },
  buildDataflow: buildBuiltinDataflow,
  compareDefinitions: definitionsOf,
  compareMacros: macroDiff,
  fingerprint,
};
