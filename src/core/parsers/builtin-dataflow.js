import fs from 'node:fs';
import path from 'node:path';
import { preprocessProfile } from './builtin-includes.js';
import { addPointerTargets } from './pointer-targets.js';
import { familyEvidence } from './variable-families.js';
import { recordAccessSite } from './access-diff.js';
import { parseFile, pointerReferences, declaratorName, collectGlobals, collectFunctions, collectParameters, collectAccesses } from '../cparse.js';
import { decodeSource } from '../source-files.js';
import { taskDeclarations } from '../task-declarations.js';
import { lex } from '../lexer.js';
import { fileMacroScope, preprocess } from '../preproc.js';
import { macroContexts } from './builtin-variants.js';
import { isSpareFile, linkVariables, nodeWorlds, variableId, variantsOf } from '../variants.js';


// 联合体成员共享存储。保守识别含联合体的聚合类型；对无法解析的类型，工程中
// 存在联合体时不按字段排除，以免把真实依赖误报为不存在。
function typeResolver() {
  const pointerTypes = new Set();
  const types = new Map();
  let hasUnion = false;
  const register = (name, type) => {
    if (!types.has(name)) types.set(name, []);
    types.get(name).push(type);
  };
  // 布尔值表示已确定是否含联合体，类型名和成员数组延迟解析，null 表示未知。
  const describe = (node) => {
    if (!node) return null;
    if (node.type === 'union_specifier') return true;
    if (node.type === 'type_identifier') return node.text;
    if (node.type !== 'struct_specifier') return false;
    const body = node.childForFieldName('body');
    if (!body) return `struct ${node.childForFieldName('name')?.text}`;
    return body.namedChildren.filter((field) => field.type === 'field_declaration')
      .map((field) => describe(field.childForFieldName('type')));
  };
  const collect = (node) => {
    if (node.type === 'union_specifier') hasUnion = true;
    if (node.type === 'struct_specifier') {
      const name = node.childForFieldName('name')?.text;
      if (name && node.childForFieldName('body')) register(`struct ${name}`, describe(node));
    }
    if (node.type === 'type_definition') {
      for (const decl of node.childrenForFieldName('declarator')) {
        const alias = declaratorName(decl);
        if (!alias) continue;
        if (decl.type === 'pointer_declarator') pointerTypes.add(alias);
        register(alias, describe(node.childForFieldName('type')));
      }
    }
    for (const child of node.namedChildren) collect(child);
  };
  const contains = (type, seen) => {
    if (type === null) return hasUnion;
    if (typeof type === 'string') return resolve(type, seen);
    if (Array.isArray(type)) return type.some((member) => contains(member, seen));
    return type;
  };
  const resolve = (name, seen = new Set()) => {
    if (name.startsWith('union ')) return true;
    if (seen.has(name)) return false;
    const next = new Set(seen); next.add(name);
    return types.has(name) ? types.get(name).some((type) => contains(type, next)) : hasUnion;
  };
  const containsUnion = (typeText) => {
    const name = typeText.replace(/\b(const|volatile)\b/g, '').trim();
    if (/^union\b/.test(name)) return true;
    const match = name.match(/^struct\s+([A-Za-z_]\w*)|^([A-Za-z_]\w*)$/);
    return match ? resolve(match[1] ? `struct ${match[1]}` : match[2]) : hasUnion;
  };
  return { collect, containsUnion, pointerTypes };
}

/** 比较与数据流复用同一份逐文件宏展开口径和原始行号。 */
export function analysisSources(model, { keepOriginal = true } = {}) {
  const cached = model._analysisSources;
  if (cached && (!keepOriginal || cached.sources.every(f => typeof f.src === 'string'))) return cached;
  const sources = [];
  let failedFiles = 0;
  for (const f of model.files) {
    if (f.manual) continue;
    try {
      sources.push({ ...f, src: decodeSource(model._sourceBuffers?.get(f.rel) ??
        fs.readFileSync(model._sourceFiles?.get(f.rel) || path.join(model.root, f.rel))) });
    } catch (err) {
      failedFiles++;
      console.warn(`[数据流] 读取失败，已跳过 ${f.rel}：`, err.message);
    }
  }
  const loadInput = f => {
    const original = lex(f.src, f.rel);
    const taskDefs = taskDeclarations(f.src, original);
    return { tokens: taskDefs.names.size ? lex(taskDefs.source, f.rel) : original, src: taskDefs.source };
  };
  const rawSources = new Map();
  const renderTokens = (tokens, file) => {
    const parts = [];
    let line = 1;
    for (const tk of tokens) {
      // #if 等的条件在转成 C 文本后会丢失。只在主展开记录可能影响编号变量的证据。
      if (file && tk.t === 'id' && /\d$/.test(tk.v)) {
        const uses = file.numberedUses ??= new Map();
        uses.set(tk.v, tk.cond ? NaN : (uses.get(tk.v) ?? 0) + 1);
      }
      if (tk.line > line) parts.push('\n'.repeat(tk.line - line));
      line = Math.max(line, tk.line);
      parts.push(tk.v, ' ');
      line += (tk.v.match(/\n/g) || []).length;
    }
    return parts.join('');
  };
  const saveExpanded = (f, input, { tokens }) => {
    f.src = rawSources.get(f.rel) ?? input.src;
    f.expanded = renderTokens(tokens, f);
    if (!keepOriginal) delete f.src;
  };
  if (model.pruneInactive) {
    const profile = {
      compilationUnits: model.compilationUnits, defines: model.buildDefines,
      includeDirs: model.includeDirs, includeOptions: model.includeOptions, forcedIncludes: model.forcedIncludes,
      macroArgs: model.macroArgs, macroIncludes: model.macroIncludes, languageStandard: model.languageStandard,
      workingDirectory: model.workingDirectory,
    };
    if (keepOriginal) preprocessProfile(model.root, sources, profile, loadInput,
      (f, input, result) => rawSources.set(f.rel, renderTokens(result.tokens)));
    preprocessProfile(model.root, sources, profile, loadInput, saveExpanded, true);
  } else {
    const macros = new Map(), space = variantsOf(model), headers = sources.filter(f => f.isHeader);
    for (const f of headers) preprocess(lex(f.src, f.rel), macros, f.rel);
    const contexts = space.none ? null : macroContexts(space, headers, loadInput);
    for (const f of sources) {
      const input = (f.isHeader && contexts?.take(f)) || loadInput(f);
      const [first, ...others] = (contexts?.basesFor?.(f, input) || [macros])
        .map(base => preprocess(input.tokens, fileMacroScope(base), f.rel, { expand: true }));
      // 公共文件里的宏在各车型下展开成不同代码时，其余展开结果另存，读写取并集。
      if (others.length) f.alternatives = others.map(({ tokens }) => renderTokens(tokens));
      saveExpanded(f, input, first);
    }
  }
  return { sources, failedFiles };
}

/** 建立全工程的变量表 + 读写索引（带缓存） */
export async function buildBuiltinDataflow(model) {
  const parsedFiles = [];
  try {
    const defs = [];
    const keepOriginal = Boolean(model._keepAnalysisSources);
    const { sources, failedFiles: readFailures } = analysisSources(model, { keepOriginal });
    let failedFiles = readFailures;
    if (keepOriginal) model._analysisSources = { sources, failedFiles };
    const releaseExpanded = !keepOriginal && sources !== model._analysisSources?.sources;
    const evidence = familyEvidence();
    const defsByName = new Map();
    const fnAccess = new Map(); // fnId -> { writes: Map, reads: Map }
    const readers = new Map(); // varId -> Set<fnId>
    const writers = new Map(); // varId -> Set<fnId>
    const addTo = (map, key, val) => {
      if (!map.has(key)) map.set(key, new Set());
      map.get(key).add(val);
    };

    const fnsByFile = new Map();
    for (const fn of model.functions) {
      if (!fnsByFile.has(fn.file)) fnsByFile.set(fn.file, []);
      fnsByFile.get(fn.file).push(fn);
    }

    const { collect: collectTypes, containsUnion, pointerTypes } = typeResolver();
    const space = variantsOf(model);
    for (const f of sources) {
      let rec;
      try {
        rec = await parseFile(path.join(model.root, f.rel), f.rel, f.expanded);
        evidence.source(f.numberedUses, rec.root.hasError || f.alternatives?.length);
        if (fnsByFile.has(f.rel)) for (const text of f.alternatives || []) {
          const { root, tree } = await parseFile(path.join(model.root, f.rel), f.rel, text);
          parsedFiles.push({ file: f.rel, root, tree });
        }
      } catch (err) {
        failedFiles += 1;
        console.warn(`[数据流] 解析失败，已跳过 ${f.rel}：`, err.message);
        continue; // 单个文件解析失败不影响整体
      } finally {
        if (releaseExpanded) { f.expanded = ''; delete f.alternatives; delete f.numberedUses; }
      }
      const initializers = [];
      try {
        collectTypes(rec.root);
        const globals = collectGlobals(rec.root, (def, value) => {
          if (value && value.type !== 'initializer_list' && value.type !== 'number_literal') {
            initializers.push({ id: variableId(space, { ...def, file: f.rel }), value });
          }
        });
        for (const g of globals) {
          evidence.declaration(g.name);
          const id = variableId(space, { ...g, file: f.rel });
          const def = { ...g, id, file: f.rel };
          const prev = defsByName.get(g.name) || [];
          const same = prev.find((d) => d.id === id);
          if (same) {
            // extern 只是声明，真实定义优先
            if ((same.isExtern && !g.isExtern) || (same.isExtern === g.isExtern && !space.none && isSpareFile(same.file) && !isSpareFile(f.rel))) Object.assign(same, def);
            continue;
          }
          defs.push(def);
          defsByName.set(g.name, [...prev, def]);
        }
      } finally {
        // 只有变量定义、没有函数的文件也可能初始化跨文件使用的指针。
        if (fnsByFile.has(f.rel) || initializers.length) parsedFiles.push({ file: f.rel, root: rec.root, tree: rec.tree, initializers });
        else rec.tree.delete();
      }
    }
    if (releaseExpanded) sources.length = 0;

    const linked = linkVariables(defs, space);
    for (const def of linked.list) {
      def.containsUnion = containsUnion(def.typeText);
      def.isPointer ||= pointerTypes.has(def.typeText.replace(/\b(const|volatile)\b/g, '').trim());
    }

    // 先收齐声明与函数，再沿明确的实参将目标绑定到指针形参。
    const defsById = new Map(linked.list.map((d) => [d.id, d]));
    const records = new Map(), globalBindings = new Map(), pointerUsers = new Map();
    for (const { file, root, initializers } of parsedFiles) {
      // 本文件的 static 优先，其次同名全局；公共文件提到的全局在各车型里各有一个
      const resolveAll = (name) => {
        const own = defsByName.get(name)?.find((d) => d.isStatic && d.file === file);
        return own ? [own] : linked.externals(name, file);
      };

      if (initializers?.length) {
        const { pointers } = pointerReferences(resolveAll);
        for (const { id, value } of initializers) {
          if (defsById.get(id)?.isPointer) addPointerTargets(globalBindings, id, pointers(value));
        }
      }
      if (!fnsByFile.has(file)) continue;
      const fns = collectFunctions(root);
      for (const fn of fnsByFile.get(file)) {
        const node = fns.get(fn.name);
        if (!node) continue;
        if (records.has(fn.id)) records.get(fn.id).nodes.push(node);
        else records.set(fn.id, { id: fn.id, file, nodes: [node], resolveAll, worlds: nodeWorlds(space, fn),
          params: collectParameters(node, pointerTypes), bindings: new Map() });
      }
    }
    // 与调用图用同一份链接结果，公共代码的一次调用可以对应各车型的实现。
    const calleesOf = (rec, name) => {
      const linkedTo = new Set((model._index.outAdj?.get(rec.id) || []).filter(e => e.callee === name && (e.kind === 'direct' || e.kind === 'macro')).map(e => e.to));
      if (linkedTo.size) return [...linkedTo].map(target => records.get(target)).filter(Boolean);
      const all = model._index.byName.get(name) || [], own = all.find((f) => f.file === rec.file);
      // 分车型时只取同一次构建里的，各车型的实现都算。
      const found = own ? [own] : space.none ? [all.find((f) => !f.isStatic)] : all.filter(f => !f.isStatic && (nodeWorlds(space, f) & rec.worlds));
      return found.flatMap(fn => (fn && records.has(fn.id) ? [records.get(fn.id)] : []));
    };
    evidence.prepare(linked.list);
    const queue = [...records.keys()];
    const queued = new Set(queue);
    const enqueue = id => {
      if (!queued.has(id)) { queued.add(id); queue.push(id); }
    };
    const visible = (targets, worlds) => targets.filter(t => nodeWorlds(space, defsById.get(t.id)) & worlds);
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      queued.delete(id);
      const rec = records.get(id);
      const familyObserver = evidence.observe(id, rec.nodes);
      // 指针绑定可能迭代多轮，只取最后收敛的结果。普通建图不保存这些临时证据。
      const sites = model._accessFiles?.has(model._index.byId.get(id)?.file) ? [] : null;
      if (sites) model._accessSites.set(id, sites);
      const accs = rec.nodes.map(node => collectAccesses(node, rec.resolveAll, {
        bindings: rec.bindings, pointerTypes,
        observeAccess: sites ? (ref, access, mode) => {
          familyObserver?.(ref, access, mode);
          recordAccessSite(sites, ref, access, mode);
        } : familyObserver,
        globalPointer(key) {
          addTo(pointerUsers, key, id);
          return visible([...(globalBindings.get(key)?.values() || [])], rec.worlds);
        },
        assignGlobal(key, targets) {
          // 初始化函数可能排在读者之后。只重算依赖此指针的函数，直到绑定不再增加。
          if (!addPointerTargets(globalBindings, key, visible(targets, nodeWorlds(space, defsById.get(key))))) return;
          for (const user of pointerUsers.get(key) || []) enqueue(user);
        },
        resolveCall: name => calleesOf(rec, name),
      }));
      const normalize = (mode) => {
        const result = new Map();
        for (const acc of accs) for (const [varId, access] of acc[mode]) {
          const prev = result.get(varId);
          result.set(varId, prev ? {
            lines: new Set([...prev.lines, ...access.lines]),
            fields: new Set([...prev.fields, ...access.fields]),
            whole: prev.whole || access.whole,
            indirect: prev.indirect || access.indirect,
          } : access);
        }
        return result;
      };
      fnAccess.set(id, { writes: normalize('writes'), reads: normalize('reads') });
      for (const call of accs.flatMap(acc => acc.calls)) {
        const callee = records.get(call.to);
        if (addPointerTargets(callee.bindings, call.param, visible(call.targets, callee.worlds))) enqueue(call.to);
      }
    }
    for (const [id, acc] of fnAccess) {
      for (const varId of acc.writes.keys()) addTo(writers, varId, id);
      for (const varId of acc.reads.keys()) addTo(readers, varId, id);
    }

    for (const { id } of linked.spare) if (!readers.has(id) && !writers.has(id)) defsById.delete(id);
    const idx = {
      failedFiles,
      defs: [...defsById.values()],
      byId: defsById,
      fnAccess,
      readers,
      writers,
    };
    if (failedFiles) {
      console.warn(`[数据流] 共跳过 ${failedFiles} 个文件，变量面板可能不完整`);
    }
    idx.variableFamilies = evidence.finish(idx);
    return idx;
  } finally {
    for (const { tree } of parsedFiles) tree.delete();
  }
}
