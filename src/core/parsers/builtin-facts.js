/**
 * 收集整个工程的事实：头文件宏表、枚举导入、逐文件提取。
 *
 * 普通扫描没有构建配置，头文件的宏合成一张表：头文件只看得到扫描顺序在它之前的定义，源文件看得到全部。
 * 先只读一遍预处理指令建表，之后每个文件都可以独立提取，次序和线程不影响结果。
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { collectEnumValues, findFunctions, scanCalls } from '../extract.js';
import { lex } from '../lexer.js';
import { expandSeq, fileMacroScope, preprocess } from '../preproc.js';
import { dependencyStamp } from './clang-config.js';
import { preprocessProfile } from './builtin-includes.js';
import { annotateCalls, extractFile, lexSource, readSource } from './builtin-extract.js';

export function headerResolver(paths) {
  const suffixes = new Map();
  for (const rel of paths) {
    for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) {
      const suffix = rel.slice(slash + 1);
      suffixes.set(suffix, suffixes.has(suffix) ? null : rel);
    }
  }
  return ({ file, target, resolved }) => {
    const normalized = path.posix.normalize(target.replace(/\\/g, '/'));
    const relative = path.posix.join(path.posix.dirname(file), normalized);
    return resolved !== undefined ? resolved : paths.has(relative) ? relative : paths.has(normalized) ? normalized : suffixes.get(normalized);
  };
}

/** 头文件宏表。按扫描顺序登记，同名宏后定义的覆盖先定义的，null 表示 #undef。 */
export class HeaderMacros {
  #names = new Map();

  /** 须按 order 从小到大登记。 */
  add(order, changes) {
    for (const [name, def] of changes) {
      const entries = this.#names.get(name);
      if (entries) entries.push({ order, def: def || null });
      else this.#names.set(name, [{ order, def: def || null }]);
    }
  }

  /** 某个次序的头文件（或全部头文件之后的源文件）看到的定义。 */
  lookup(name, order = Infinity) {
    const entries = this.#names.get(name);
    if (!entries) return undefined;
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].order < order) return entries[i].def ?? undefined;
    return undefined;
  }
}

/**
 * 头文件的轮廓：只有预处理指令，其余代码每一段压成一个占位 token（包含保护的判断要知道那里有没有代码）。
 * 条件编译选哪条分支可能取决于排在前面的头文件，宏定义由 evaluateHeader 按次序求出。
 */
export function outlineHeader(file) {
  const { text, hash, warning } = readSource(file);
  if (warning) return { rel: file.rel, skeleton: [], hasEnum: false };
  const skeleton = [];
  let code = false, hasEnum = false;
  for (const { t, v, line } of lex(text, file.rel)) {
    if (t === 'preproc') skeleton.push(v, line);
    else {
      if (!code) skeleton.push(null, line);
      if (v === 'enum') hasEnum = true;
    }
    code = t !== 'preproc';
  }
  return { rel: file.rel, hash, skeleton, hasEnum };
}

/** 在给定的外部宏环境下执行轮廓，得出这个头文件自己的宏改动和 include。 */
function evaluateHeader({ rel, hash, skeleton, hasEnum }, lookup) {
  const tokens = [];
  for (let i = 0; i < skeleton.length; i += 2) {
    const v = skeleton[i], line = skeleton[i + 1];
    tokens.push(v === null ? { t: 'punct', v: ';', line, col: 1, s: 0, e: 0 } : { t: 'preproc', v, line, col: 1, s: 0, e: 0 });
  }
  const scope = fileMacroScope({ get: lookup }, new Map(), { trackPositions: true });
  const { includes } = preprocess(tokens, scope, rel);
  return { rel, hash, includes, macros: [...scope.changes], hasEnum };
}

/**
 * 按「被包含者在前」排列头文件，互相包含的归为一组。
 * waits 是必须先完成的组：它们可能导出本组用到的枚举值，没有枚举的头文件不必等。level 是相应的轮次。
 */
export function headerGroups(outlines, resolve) {
  const byRel = new Map(outlines.map(outline => [outline.rel, outline]));
  const targets = new Map(outlines.map(({ rel, includes }) =>
    [rel, [...new Set(includes.map(resolve))].filter(target => target !== rel && byRel.has(target))]));
  const index = new Map(), low = new Map(), open = new Set(), stack = [], groups = [], groupOf = new Map();
  for (const root of byRel.keys()) {
    if (index.has(root)) continue;
    const work = [{ rel: root, next: 0 }];
    while (work.length) {
      const frame = work.at(-1), { rel } = frame;
      if (!frame.next) {
        index.set(rel, index.size);
        low.set(rel, index.get(rel));
        stack.push(rel);
        open.add(rel);
      }
      const target = targets.get(rel)[frame.next++];
      if (target !== undefined) {
        if (!index.has(target)) work.push({ rel: target, next: 0 });
        else if (open.has(target)) low.set(rel, Math.min(low.get(rel), index.get(target)));
        continue;
      }
      work.pop();
      if (work.length) low.set(work.at(-1).rel, Math.min(low.get(work.at(-1).rel), low.get(rel)));
      if (low.get(rel) !== index.get(rel)) continue;
      const members = [];
      do {
        members.push(stack.pop());
        open.delete(members.at(-1));
      } while (members.at(-1) !== rel);
      members.sort();
      const needs = new Set(members.flatMap(member => targets.get(member)).map(target => groupOf.get(target)).filter(Boolean));
      const waits = [...needs].filter(need => need.enums);
      const group = {
        members, waits, enums: waits.length > 0 || members.some(member => byRel.get(member).hasEnum),
        level: Math.max(0, ...waits.map(need => need.level + 1)),
      };
      for (const member of members) groupOf.set(member, group);
      groups.push(group);
    }
  }
  return groups;
}

/** 各 include 带入的枚举值，空的不传。 */
const enumImports = (includes, resolve, exportsOf) => includes.flatMap((entry) => {
  const values = exportsOf(resolve(entry));
  return values?.size ? [{ line: entry.line, values }] : [];
});

const sameValues = (a, b) => a.size === b.size && [...a].every(([name, value]) => b.has(name) && b.get(name) === value);

/** 记下提取过程向头文件宏表问过的每个名字，包括没有定义的。 */
function watchMacros(lookup) {
  const seen = new Map();
  return {
    seen,
    get(name) {
      let def = seen.get(name);
      if (def === undefined && !seen.has(name)) seen.set(name, def = lookup(name));
      return def;
    },
  };
}

/**
 * 提取一组互相包含的头文件，或单独一个文件。
 * 每项结果除事实外带有 uses：提取时用到的全部外部条件。条件不变，事实就不变。
 */
export function extractGroup(files, { macroAt, resolve, exportsOf, options }) {
  const opened = files.map((file) => {
    const { text, hash, warning } = readSource(file);
    if (warning) return { file, warning };
    const input = lexSource(text, file.rel);
    const macros = watchMacros(name => macroAt(file.rel, name));
    const scope = fileMacroScope(macros, new Map(), { trackPositions: true });
    return { file, hash, input, macros, scope, result: preprocess(input.tokens, scope, file.rel) };
  });
  const inside = new Map();
  if (files.length > 1) {
    // 互相包含的头文件各取对方已知的值再算一遍，直到不再变化。结果与从哪个文件开始无关。
    const members = opened.filter(item => !item.warning);
    for (const { file } of members) inside.set(file.rel, new Map());
    for (let round = 0; round <= members.length; round++) {
      const next = members.map(({ file, result, scope }) => [file.rel, collectEnumValues(result.tokens, scope,
        enumImports(result.includes, resolve, rel => (inside.has(rel) ? inside.get(rel) : exportsOf(rel)))).fileValues]);
      const stable = next.every(([rel, values]) => sameValues(values, inside.get(rel)));
      for (const [rel, values] of next) inside.set(rel, values);
      if (stable) break;
    }
  }
  return opened.map(({ file, hash, input, macros, scope, result, warning }) => {
    if (warning) return { rel: file.rel, facts: { rel: file.rel, isHeader: file.isHeader, warning } };
    const valuesOf = rel => (rel === file.rel ? null : inside.get(rel) ?? exportsOf(rel));
    const facts = extractFile(file, input, result, scope, enumImports(result.includes, resolve, valuesOf), options);
    if (file.isHeader) facts.hasEnum = input.tokens.some(token => token.v === 'enum');
    const missing = [], defined = [];
    for (const [name, def] of macros.seen) {
      if (def) defined.push(name, def.file);
      else missing.push(name);
    }
    return { rel: file.rel, hash, facts, uses: { missing: `\n${missing.join('\n')}\n`, defined, enums: enumSources(facts.includes, resolve, valuesOf) } };
  });
}

/** 枚举导入的来源，形如 [行号, 头文件, ...]。值是否变过由导出它的头文件判断。 */
const enumSources = (includes, resolve, exportsOf) => includes.flatMap((entry) => {
  const rel = resolve(entry);
  return exportsOf(rel)?.size ? [entry.line, rel] : [];
});

const macroText = def => (def ? JSON.stringify([def.params, def.variadicName ?? null, def.text, def.tentative ?? null]) : '');

/** 比较新旧头文件，得出取值变过的宏和导出值变过的枚举来源。 */
class HeaderChanges {
  #macros = new Set();
  #changedDefs = new Set();
  enums = new Set();

  /** changes 为 null 表示那一侧没有这个头文件。 */
  compare(rel, before, after) {
    const old = new Map(before || []), now = new Map(after || []);
    for (const name of new Set([...old.keys(), ...now.keys()])) {
      if (old.has(name) === now.has(name) && macroText(old.get(name)) === macroText(now.get(name))) continue;
      this.#macros.add(name);
      this.#changedDefs.add(`${rel}\0${name}`);
    }
  }

  get any() { return this.#macros.size > 0; }

  /** 一个文件问过的宏，现在的答案是否还和当时一样。 */
  sameMacros(uses, lookup) {
    if (!this.#macros.size) return true;
    const defined = new Map();
    for (let i = 0; i < uses.defined.length; i += 2) defined.set(uses.defined[i], uses.defined[i + 1]);
    const same = (name) => {
      const def = lookup(name), file = defined.get(name);
      return def?.file === file && !(file !== undefined && this.#changedDefs.has(`${file}\0${name}`));
    };
    // 通常只改动几个宏，直接在名字串里找；整份头文件增删时反过来逐个核对用过的名字。
    if (this.#macros.size <= 16) {
      return [...this.#macros].every(name => (defined.has(name) || uses.missing.includes(`\n${name}\n`) ? same(name) : true));
    }
    return [...defined.keys(), ...uses.missing.split('\n')].every(name => !this.#macros.has(name) || same(name));
  }

  sameEnums(uses, sources) {
    return uses.enums.length === sources.length && sources.every((value, i) => value === uses.enums[i]) &&
      !sources.some((value, i) => i % 2 && this.enums.has(value));
  }
}

/** 建宏表之后头文件又被改写，两次读到的内容不能混用，由调用方重来。 */
export class SourceChanged extends Error {
  constructor(rel) { super(`解析期间源码发生变化：${rel}`); }
}

/**
 * 逐步得出每个文件的事实。提取由 runner 执行，可以在本线程，也可以分给多个线程，结果相同。
 *
 * @param {Array} files 先头文件后源文件
 * @param {object} runner
 * @param {(files) => Array|Promise} runner.outline 返回 outlineHeader 的结果
 * @param {(macros:HeaderMacros, resolve, orderOf, outlines) => void} runner.prepare 宏表已齐
 * @param {(groups, exportsOf, exported) => Array|Promise} runner.extract 返回 extractGroup 各项的平铺列表
 * @param {(groups, sources) => Promise} [runner.extractAll] 从头解析时一次交出全部头文件组和源文件，由它安排先后
 * @param {Map<string,{facts:object,uses:object}>} [previous] 内容没有变过的文件上次的结果
 * @param {Map<string,object>} [retired] 改动过或已删除的头文件上次的事实，用来比较宏和枚举
 */
export function* factSteps(files, runner, previous = new Map(), retired = new Map()) {
  const headers = files.filter(file => file.isHeader), sources = files.filter(file => !file.isHeader);
  const fileOf = new Map(files.map(file => [file.rel, file]));
  const drafts = new Map((yield runner.outline(headers.filter(file => !previous.has(file.rel)))).map(outline => [outline.rel, outline]));
  const macros = new HeaderMacros(), changes = new HeaderChanges();
  const orderOf = new Map(headers.map((file, order) => [file.rel, order]));
  const outlines = new Map(), fresh = new Map();
  for (const [rel, facts] of retired) if (!orderOf.has(rel)) changes.compare(rel, facts.macros, null);
  // 按次序逐个求宏。内容没变的头文件，前面的宏变了也可能走到别的条件分支，同样要重新执行一遍指令。
  for (const [rel, order] of orderOf) {
    const known = previous.get(rel), lookup = name => macros.lookup(name, order);
    let outline = known?.facts;
    if (!known || !changes.sameMacros(known.uses, lookup)) {
      if (!drafts.has(rel)) for (const draft of yield runner.outline([fileOf.get(rel)])) drafts.set(rel, draft);
      outline = evaluateHeader(drafts.get(rel), lookup);
      fresh.set(rel, outline);
      if (previous.size || retired.size) changes.compare(rel, (known?.facts ?? retired.get(rel))?.macros, outline.macros);
    }
    macros.add(order, outline.macros);
    outlines.set(rel, outline);
  }
  // 头文件一份没增、一份没改时，内容未变的文件必然有效，免去逐个核对。
  const settled = !retired.size && headers.every(file => previous.has(file.rel));
  const resolve = headerResolver(new Set(orderOf.keys()));
  runner.prepare(macros, resolve, orderOf, outlines);

  const exported = new Map(), results = new Map();
  const exportsOf = rel => exported.get(rel);
  for (const [rel, facts] of retired) if (facts.enums?.size && !orderOf.has(rel)) changes.enums.add(rel);
  const take = (items) => {
    for (const item of items) {
      if (fresh.has(item.rel) && fresh.get(item.rel).hash !== item.hash) throw new SourceChanged(item.rel);
      results.set(item.rel, item);
      const { enums, isHeader } = item.facts;
      if (!isHeader) continue;
      const before = (previous.get(item.rel)?.facts ?? retired.get(item.rel))?.enums ?? new Map();
      if (enums?.size) exported.set(item.rel, enums);
      if (!sameValues(before, enums ?? new Map())) changes.enums.add(item.rel);
    }
  };
  const reusable = (rel, group) => {
    const item = previous.get(rel);
    if (!item) return false;
    if (settled) return true;
    // 同组的头文件还没有轮到，按上次的导出值比较；其中任何一个失效，整组都会重新提取。
    const known = other => (other === rel ? null : group.includes(other) ? previous.get(other)?.facts.enums : exported.get(other));
    return changes.sameMacros(item.uses, name => macros.lookup(name, orderOf.get(rel))) &&
      changes.sameEnums(item.uses, enumSources(item.facts.includes, resolve, known));
  };
  const run = function* (groups) {
    const stale = groups.filter(group => !group.every(rel => reusable(rel, group)));
    const redo = new Set(stale);
    for (const group of groups) if (!redo.has(group)) take(group.map(rel => previous.get(rel)));
    if (stale.length) take(yield runner.extract(stale.map(group => group.map(rel => fileOf.get(rel))), exportsOf, exported));
  };
  const groups = headerGroups([...outlines.values()], resolve);
  if (!previous.size && runner.extractAll) {
    const withFiles = group => ({ ...group, key: group, files: group.members.map(rel => fileOf.get(rel)) });
    take(yield runner.extractAll(groups.map(withFiles), sources));
    return files.map(file => results.get(file.rel));
  }
  const levels = Map.groupBy(groups, group => group.level);
  for (const level of [...levels.keys()].sort((a, b) => a - b)) yield* run(levels.get(level).map(group => group.members));
  yield* run(sources.map(file => [file.rel]));
  return files.map(file => results.get(file.rel));
}

/** 在本线程执行的 runner。每处理完一批文件调用 onDone(个数)。 */
export function localRunner(options, onDone = () => {}) {
  let context;
  return {
    outline: files => files.map(outlineHeader),
    prepare(macros, resolve, orderOf) {
      context = { resolve, options, macroAt: (rel, name) => macros.lookup(name, orderOf.get(rel)) };
    },
    extract: (groups, exportsOf) => groups.flatMap((group) => {
      const items = extractGroup(group, { ...context, exportsOf });
      onDone(group.length);
      return items;
    }),
  };
}

/** 单线程逐个提取，返回与 files 同序的事实。 */
export function collectFacts(files, options) {
  const steps = factSteps(files, localRunner(options));
  let step = steps.next();
  while (!step.done) step = steps.next(step.value);
  return step.value.map(item => item.facts);
}

/** runner 可以返回 Promise。 */
export async function gatherFacts(files, runner, previous, retired) {
  const steps = factSteps(files, runner, previous, retired);
  let step = steps.next();
  while (!step.done) step = steps.next(await step.value);
  return step.value;
}

/**
 * 有构建配置时按翻译单元执行 include，头文件的宏环境由包含它的源文件决定。
 * 同一头文件的函数在不同源文件里可能展开成不同调用，另记在 headerVariants 上。
 */
export function collectProfileFacts(root, files, availableFiles, parserOptions, options) {
  const facts = [], warnings = [];
  const headerVariants = new Map(), externalDeps = new Map(), externalHeaders = new Map();
  const missingIncludes = new Set();
  const listed = new Set(availableFiles.map(file => file.rel));
  const headerEnums = new Map(); // 源文件 -> 头文件 -> 导出的枚举值

  const load = (file) => {
    // 清单里的文件已由缓存键覆盖，只有编译参数带进来的文件要单独核对是否变过。
    const stamp = listed.has(file.rel) ? null : dependencyStamp(file.abs);
    const { text, externalPath, warning } = readSource(file);
    if (stamp) externalDeps.set(file.abs, stamp);
    if (warning) { warnings.push(warning); return; }
    if (externalPath) externalHeaders.set(file.rel, externalPath);
    return lexSource(text, file.rel);
  };
  const recordHeaderContext = (file, input, tokens, macros, source, includes) => {
    if (!headerEnums.has(source)) headerEnums.set(source, new Map());
    const known = headerEnums.get(source);
    const imports = enumImports(includes, entry => entry.resolved, header => known.get(header));
    const { enumValues, fileValues } = collectEnumValues(tokens, macros, imports);
    known.set(file.rel, fileValues);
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
        scanCalls(body, { macros, enumValues, params: fn.params }, calls);
        annotateCalls({ fn, calls }, body, macros, { settled: true });
        if (!variant.callsByName.has(fn.name)) variant.callsByName.set(fn.name, calls.filter(call => call.callee));
      }
    }
    variant.sources.add(source);
  };
  const visit = (file, input, result, scope) => {
    const known = headerEnums.get(file.rel);
    const exportsOf = known ? header => known.get(header) : exportedEnums;
    headerEnums.delete(file.rel);
    const extracted = extractFile(file, input, result, scope,
      enumImports(result.includes, entry => entry.resolved, exportsOf), options);
    if (file.isHeader) {
      extracted.profileScope = scope;
      exported.set(file.rel, extracted.enums);
    }
    facts.push(extracted);
  };
  const exported = new Map();
  const exportedEnums = header => exported.get(header);
  preprocessProfile(root, files, {
    ...parserOptions, availableFiles,
    onMissingInclude: file => missingIncludes.add(file), onHeaderContext: recordHeaderContext,
  }, load, visit);
  return { facts, warnings, headerVariants, externalDeps, externalHeaders, missingIncludes };
}
