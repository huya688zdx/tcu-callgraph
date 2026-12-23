/**
 * 收集整个工程的事实：车型划分、头文件宏表、枚举导入、逐文件提取。
 *
 * 普通扫描没有构建配置，头文件的宏合成一张表：头文件只看得到扫描顺序在它之前的定义，源文件看得到全部。
 * 工程里有互斥的车型目录时改用按车型分层的表（见 builtin-variants.js），随车型变化的文件分组提取。
 * 先只取指令建表，之后每个文件都可以独立提取，次序和线程不影响结果。
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { collectEnumValues, findFunctions, scanCalls } from '../extract.js';
import { lex, makeToken } from '../lexer.js';
import { expandSeq, fileMacroScope, preprocess } from '../preproc.js';
import { detectWithTables, outlineSource, readProjectDefs, settleDivision, splitWorlds, variantIndex } from '../variants.js';
import { dependencyStamp } from './clang-config.js';
import { preprocessProfile } from './builtin-includes.js';
import { addVariantParts, annotateCalls, extractFile, extractPart, lexSource, readSource } from './builtin-extract.js';
import { decodeMacros, encodeMacros } from './builtin-facts-codec.js';
import { VariantMacros, definesMacros, directivesOf, settleMacros, usageOf, watchView } from './builtin-variants.js';

/**
 * include 目标 → 工程内头文件。每个世界只看它自己的文件：同目录的那一份被车型顶替时，那个车型改取自己的；后缀匹配到多份时不猜。
 * 结果只有名字；parts 另给出各在哪些世界里取用，互不相交。
 * sources 给出结果所依据的全部头文件：取不取用还要看其余几份，它们变了结果也可能变。
 */
export function headerResolver(paths, space) {
  const suffixes = new Map(), known = new Map();
  for (const rel of paths) {
    for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) {
      const suffix = rel.slice(slash + 1);
      if (suffixes.has(suffix)) suffixes.get(suffix).push(rel);
      else suffixes.set(suffix, [rel]);
    }
  }
  /** 依次可能取用的几组：同目录、工程根目录、后缀相同；前一组有就不看后一组。 */
  const candidates = ({ file, target }) => {
    const directory = path.posix.dirname(file), key = `${directory}\0${target}`;
    let groups = known.get(key);
    if (!groups) {
      const normalized = path.posix.normalize(target.replace(/\\/g, '/'));
      const exact = [path.posix.join(directory, normalized), normalized].filter(rel => paths.has(rel));
      known.set(key, groups = [...new Set(exact)].map(rel => [rel]).concat([suffixes.get(normalized) || []]));
    }
    return groups;
  };
  const parts = (entry, worlds = space.mask(entry.file)) => {
    if (entry.resolved !== undefined) return entry.resolved ? [{ rel: entry.resolved, worlds }] : [];
    const found = [];
    let open = worlds;
    for (const group of candidates(entry)) {
      if (!open) break;
      if (group.length === 1) {
        const at = space.mask(group[0]) & open;
        if (at) { found.push({ rel: group[0], worlds: at }); open &= ~at; }
        continue;
      }
      const masks = group.map(rel => space.mask(rel) & open);
      let once = 0n, twice = 0n;
      for (const mask of masks) { twice |= once & mask; once |= mask; }
      group.forEach((rel, i) => { if (masks[i] & ~twice) found.push({ rel, worlds: masks[i] & ~twice }); });
      open &= ~once;
    }
    return found;
  };
  const resolve = (entry, worlds) => parts(entry, worlds).map(({ rel }) => rel);
  resolve.parts = parts;
  resolve.sources = (entry) => {
    if (space.none || entry.resolved !== undefined) return resolve(entry);
    const worlds = space.mask(entry.file);
    return candidates(entry).flat().filter((rel, i, all) => space.mask(rel) & worlds && all.indexOf(rel) === i);
  };
  return resolve;
}

/** 头文件宏表。按扫描次序登记，同名宏后定义的覆盖先定义的，null 表示 #undef。 */
export class HeaderMacros {
  #names = new Map();
  #order;

  /** @param {string[]} headers 按扫描次序 */
  constructor(headers) { this.#order = new Map(headers.map((rel, i) => [rel, i])); }

  /** 须按扫描次序登记。 */
  add(rel, changes) {
    const order = this.#order.get(rel);
    for (const [name, def] of changes) {
      const entries = this.#names.get(name);
      if (entries) entries.push({ order, def: def || null });
      else this.#names.set(name, [{ order, def: def || null }]);
    }
  }

  /** 某个文件查宏的函数：头文件只看得到排在它前面的，源文件看得到全部。 */
  lookupFrom(rel) {
    const order = this.#order.get(rel) ?? Infinity;
    return (name) => {
      const entries = this.#names.get(name);
      if (!entries) return undefined;
      for (let i = entries.length - 1; i >= 0; i--) if (entries[i].order < order) return entries[i].def ?? undefined;
      return undefined;
    };
  }
}

/**
 * 头文件的轮廓：只有预处理指令，其余代码每一段压成一个占位 token（包含保护的判断要知道那里有没有代码）。
 * 条件编译选哪条分支可能取决于别的头文件，宏定义由 evaluateHeader 或 settleMacros 求出。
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

function skeletonTokens({ skeleton }) {
  const tokens = [];
  for (let i = 0; i < skeleton.length; i += 2) {
    const v = skeleton[i], line = skeleton[i + 1];
    tokens.push(makeToken(v === null ? 'punct' : 'preproc', v ?? ';', 0, 0, line, 1, undefined, undefined));
  }
  return tokens;
}

/** 在给定的外部宏环境下执行轮廓，得出这个头文件自己的宏改动和 include。 */
function evaluateHeader(draft, lookup) {
  const { rel, hash, hasEnum } = draft;
  const scope = fileMacroScope({ get: lookup }, new Map(), { trackPositions: true });
  const { includes } = preprocess(skeletonTokens(draft), scope, rel);
  return { rel, hash, includes, macros: [...scope.changes], hasEnum };
}

/** 识别车型目录要用的轮廓，只留判断时会看的几项。源文件的宏只问有没有，而且只问它调用过的名字。 */
export function outlineSymbols(file, { text, hash, warning } = readSource(file)) {
  const { defined, locals, called, always, macros, includes } = outlineSource(warning ? '' : text);
  if (file.isHeader) return { rel: file.rel, hash, macros, includes };
  return { rel: file.rel, hash, defined, locals, called, always, includes, macros: new Set([...macros.keys()].filter(name => called.has(name) || always.has(name))) };
}

/**
 * 按「被包含者在前」排列头文件，互相包含的归为一组。
 * waits 是必须先完成的组：它们可能导出本组用到的枚举值，没有枚举的头文件不必等。level 是相应的轮次。
 */
export function headerGroups(outlines, resolve) {
  const byRel = new Map(outlines.map(outline => [outline.rel, outline]));
  const targets = new Map(outlines.map(({ rel, includes }) =>
    [rel, [...new Set(includes.flatMap(resolve.sources))].filter(target => target !== rel && byRel.has(target))]));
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

/** 随变体不同的枚举值记成 { by: [[世界, 值]] }，没有列出的世界里没有这个名字。 */
const isVaried = value => typeof value === 'object' && value !== null;
const varying = new WeakMap();
/** 一份导出表里随变体不同的名字，绝大多数没有。 */
function variedNames(values) {
  if (!varying.has(values)) varying.set(values, [...values].filter(([, value]) => isVaried(value)).map(([name]) => name));
  return varying.get(values);
}
const settledValues = values => (variedNames(values).length ? new Map([...values].filter(([, value]) => !isVaried(value))) : values);

/** 若干组世界各自的枚举表合成一份：cover 里处处都有而且相等的直接给值，其余按世界列出。 */
function mergeValues(tables, cover = tables.reduce((mask, { worlds }) => mask | worlds, 0n)) {
  const byName = new Map();
  for (const { worlds, values } of tables) for (const [name, value] of values) {
    if (!byName.has(name)) byName.set(name, []);
    const parts = byName.get(name);
    for (const [mask, own] of isVaried(value) ? value.by : [[worlds, value]]) {
      if (!(mask & worlds)) continue;
      const same = parts.find(part => part[1] === own);
      if (same) same[0] |= mask & worlds;
      else parts.push([mask & worlds, own]);
    }
  }
  return new Map([...byName].filter(([, parts]) => parts.length).map(([name, parts]) =>
    [name, parts.length === 1 && parts[0][0] === cover ? parts[0][1] : { by: parts }]));
}

/**
 * 各 include 带入的枚举值，空的不传。公共文件包含到各车型的头文件时，取值不一致的按世界列出。
 * merged 记住已经合并过的，公共文件大多包含同样几个头文件；还在互相迭代的头文件组不能用它。
 */
const enumImports = (includes, { resolve, space, valuesOf, merged }, worlds) => includes.flatMap((entry) => {
  const found = resolve.parts ? resolve.parts(entry, worlds) : resolve(entry).map(rel => ({ rel, worlds }));
  let values = valuesOf(found[0]?.rel);
  // 只有个别车型才有这份头文件时，其余车型里没有这些名字。
  if (found.length > 1 || (found.length && found[0].worlds !== worlds) || (values && variedNames(values).length)) {
    const key = found.map(({ rel, worlds: at }) => `${rel}\0${at}`).join('\0'), known = found.some(({ rel }) => rel === entry.file) ? null : merged;
    if (known && !known.has(worlds)) known.set(worlds, new Map());
    values = known?.get(worlds).get(key) ?? mergeValues(found.map(({ rel, worlds: at }) => ({ worlds: at, values: valuesOf(rel) ?? new Map() })), worlds);
    known?.get(worlds).set(key, values);
  }
  return values?.size ? [{ line: entry.line, values }] : [];
});
/** 只留下在这些世界里取值确定的。 */
const settledImports = imports => imports.map(({ line, values }) => ({ line, values: settledValues(values) }));

const sameValue = (a, b) => a === b || (isVaried(a) && isVaried(b) && isDeepStrictEqual(a.by, b.by));
const sameValues = (a, b) => a.size === b.size && [...a].every(([name, value]) => b.has(name) && sameValue(b.get(name), value));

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

const joined = names => `\n${names.join('\n')}\n`;
const listed = text => text.split('\n').filter(Boolean);

/**
 * 头文件导出的枚举值。普通扫描只有一份；分层时成员的初值或所在分支随变体不同的，各组世界分别求出再合并，
 * 从别处带入的随变体不同的值原样转出。
 * @param {Map} [own] 不分组时的结果，已经算过就不必再算
 */
function headerExports({ result, scope, worlds, layers }, reader, own) {
  const imports = enumImports(result.includes, reader, worlds);
  own ??= collectEnumValues(result.tokens, scope, settledImports(imports)).fileValues;
  if (!layers) return own;
  const varied = new Map(imports.flatMap(({ values }) => variedNames(values).map(name => [name, values.get(name)])));
  const groups = layers.hasEnum ? layers.groups(layers.plan([], varied)) : null;
  const merged = !groups ? new Map(own) : mergeValues(groups.map((group) => {
    const { tokens, includes, scope: part } = layers.open(group);
    return { worlds: group.worlds, values: collectEnumValues(tokens, part, settledImports(enumImports(includes, reader, group.worlds))).fileValues };
  }));
  for (const [name, value] of varied) if (!merged.has(name)) merged.set(name, value);
  return merged;
}

/**
 * 分层宏表下一份文件怎样分组。取值随变体变化的宏或枚举会影响它时，各组世界要分别展开。
 */
function layersOf({ rel }, tokens, worlds, table, asked) {
  const usage = usageOf(tokens);
  let directives;
  return {
    usage,
    hasEnum: tokens.some(token => token.v === 'enum'),
    /**
     * 用到这些名字时的分法。split 按宏的取值细分，留作以后核对；code 只看代码里用到的，见 VariantMacros.groupsOf；
     * masks 来自带入的随变体不同的枚举（varied：名字 → { by }）。不必分开时 split 为 null、masks 为空。
     */
    plan(code, varied) {
      const { conditions, indices } = usage;
      const masks = new Set((varied.size ? [...indices, ...code] : []).flatMap(name => varied.get(name)?.by.map(([mask]) => mask) ?? []));
      return { split: table.splitOf(worlds, { conditions, indices, code }), code: table.partition(worlds, { indices, code }), masks: [...masks] };
    },
    groups({ split, code, masks }) {
      if (!split && !masks.length) return null;
      const finer = list => (masks.length ? list.flatMap(part => splitWorlds(part, masks)) : list);
      return table.groupsOf(rel, finer(split ?? [worlds]), finer(code), directives ??= directivesOf(tokens), asked);
    },
    /** 以组里的 lead 展开全文。 */
    open({ worlds, lead }) {
      const all = table.base(worlds, rel);
      const scope = fileMacroScope({ ...watchView(table.base(lead, rel), asked), sources: all.sources }, new Map(), { trackPositions: true });
      return { scope, ...preprocess(tokens, scope, rel, { decide: table.decide(scope, asked) }) };
    },
  };
}

/**
 * 提取一组互相包含的头文件，或单独一个文件。
 * 每项结果除事实外带有 uses：提取时用到的全部外部条件。条件不变，事实就不变。
 * @param {object} context { space, table, resolve, merged, exportsOf, options, read }，table 是 HeaderMacros 或 VariantMacros，merged 见 enumImports，
 *   read 缺省为 readSource
 */
export function extractGroup(files, { space, table, resolve, exportsOf, options, merged, read = readSource }) {
  const layered = table instanceof VariantMacros;
  const opened = files.map((file) => {
    const { text, hash, warning } = read(file);
    if (warning) return { file, warning };
    const input = lexSource(text, file.rel), worlds = space.mask(file.rel);
    const macros = layered ? watchView(table.base(worlds, file.rel)) : watchMacros(table.lookupFrom(file.rel));
    const scope = fileMacroScope(macros, new Map(), { trackPositions: true });
    return { file, hash, input, macros, scope, worlds, result: preprocess(input.tokens, scope, file.rel),
      layers: layered ? layersOf(file, input.tokens, worlds, table, macros.asked) : null };
  });
  const inside = new Map();
  if (files.length > 1) {
    // 互相包含的头文件各取对方已知的值再算一遍，直到不再变化。结果与从哪个文件开始无关。
    const members = opened.filter(item => !item.warning), reader = { resolve, space, valuesOf: rel => (inside.has(rel) ? inside.get(rel) : exportsOf(rel)) };
    for (const { file } of members) inside.set(file.rel, new Map());
    for (let round = 0; round <= members.length; round++) {
      const next = members.map(item => [item.file.rel, headerExports(item, reader)]);
      const stable = next.every(([rel, values]) => sameValues(values, inside.get(rel)));
      for (const [rel, values] of next) inside.set(rel, values);
      if (stable) break;
    }
  }
  return opened.map((item) => {
    const { file, hash, input, macros, scope, result, warning, worlds, layers } = item;
    if (warning) return { rel: file.rel, facts: { rel: file.rel, isHeader: file.isHeader, warning } };
    const valuesOf = rel => (rel === file.rel ? null : inside.get(rel) ?? exportsOf(rel));
    const reader = { resolve, space, valuesOf, merged: inside.size ? null : merged };
    const imports = enumImports(result.includes, reader, worlds);
    const known = collectEnumValues(result.tokens, scope, settledImports(imports));
    const facts = extractFile(file, input, result, scope, known, options);
    if (file.isHeader) {
      facts.hasEnum = input.tokens.some(token => token.v === 'enum');
      facts.defines = definesMacros(input.tokens);
      if (layered) facts.enums = headerExports(item, reader, known.fileValues);
    }
    const enums = enumSources(facts.includes, resolve, valuesOf, space);
    if (!layered) {
      const missing = [], defined = [];
      for (const [name, def] of macros.seen) {
        if (def) defined.push(name, def.file);
        else missing.push(name);
      }
      return { rel: file.rel, hash, facts, uses: { missing: joined(missing), defined, enums } };
    }
    const { asked } = macros, { usage: { conditions, indices } } = layers;
    const varied = new Map(imports.flatMap(({ values }) => variedNames(values).map(name => [name, values.get(name)])));
    const main = { tokens: result.tokens, scope, ...known, records: new Map(facts.functions.map(record => [record.fn.name, record])) };
    // 没有问过的名字不影响提取，所以只需看问过的宏里有没有随变体变化的。
    // 分开展开时可能问到新的名字（由 ## 拼成），分组随之变细，再来一遍。
    let plan = null, parts = null;
    for (let next = layers.plan(asked, varied); !isDeepStrictEqual(plan, next); next = layers.plan(asked, varied)) {
      plan = next;
      parts = layers.groups(plan)?.map((group) => {
        const { tokens, includes, scope: part } = layers.open(group);
        return extractPart({ worlds: group.worlds, tokens, scope: part }, file.rel, settledImports(enumImports(includes, reader, group.worlds)), main);
      });
    }
    if (parts) addVariantParts(facts, main, parts, space);
    // 记下了世界编号的事实，车型划分变过就不能沿用。
    facts.byWorlds = !!parts || variedNames(facts.enums ?? new Map()).length > 0;
    return { rel: file.rel, hash, facts,
      uses: { asked: joined(table.reachable([...asked, ...conditions, ...indices])), conditions, indices, split: plan.split, enums } };
  });
}

/**
 * 枚举导入的来源，每三项一组：行号、头文件（各车型都有的连在一起）、各在哪些车型里取用。
 * 值是否变过由导出它的头文件判断。
 */
const enumSources = (includes, resolve, exportsOf, space) => includes.flatMap((entry) => {
  const found = resolve.sources(entry);
  return found.some(rel => exportsOf(rel)?.size) ? [entry.line, found.join('\0'), resolve.parts(entry).map(({ rel, worlds }) => `${rel}\0${space.keys(worlds)}`).join('\0')] : [];
});

const sameEnums = (uses, sources, changed) => uses.enums.length === sources.length && sources.every((value, i) => value === uses.enums[i]) &&
  !sources.some((value, i) => i % 3 === 1 && value.split('\0').some(rel => changed.has(rel)));

const macroText = def => (def ? JSON.stringify([def.params, def.variadicName ?? null, def.text, def.tentative ?? null]) : '');
/** 通常只改动几个宏，直接在名字串里找；整份头文件增删时反过来逐个核对用过的名字。 */
const FEW = 16;

/** 比较新旧头文件，得出取值变过的宏。 */
class HeaderChanges {
  #macros = new Set();
  #changedDefs = new Set();

  /** changes 为 null 表示那一侧没有这个头文件。 */
  compare(rel, before, after) {
    const old = new Map(before || []), now = new Map(after || []);
    for (const name of new Set([...old.keys(), ...now.keys()])) {
      if (old.has(name) === now.has(name) && macroText(old.get(name)) === macroText(now.get(name))) continue;
      this.#macros.add(name);
      this.#changedDefs.add(`${rel}\0${name}`);
    }
  }

  /** 一个文件问过的宏，现在的答案是否还和当时一样。 */
  sameMacros(uses, lookup) {
    if (!this.#macros.size) return true;
    const defined = new Map();
    for (let i = 0; i < uses.defined.length; i += 2) defined.set(uses.defined[i], uses.defined[i + 1]);
    const same = (name) => {
      const def = lookup(name), file = defined.get(name);
      return def?.file === file && !(file !== undefined && this.#changedDefs.has(`${file}\0${name}`));
    };
    if (this.#macros.size <= FEW) {
      return [...this.#macros].every(name => (defined.has(name) || uses.missing.includes(`\n${name}\n`) ? same(name) : true));
    }
    return [...defined.keys(), ...listed(uses.missing)].every(name => !this.#macros.has(name) || same(name));
  }
}

/** 分层宏表的对应判断。before 是上次的表，车型划分可能与现在不同。 */
class LayerChanges {
  #before; #now; #names;
  constructor(before, now) {
    this.#before = before;
    this.#now = now;
    this.#names = before === now ? new Set() : now.changedFrom(before);
  }

  sameMacros(item) {
    const now = this.#now, before = this.#before, names = this.#names;
    if (names?.size === 0) return true;
    const { rel, facts } = item;
    // 分组用的是当时的世界编号，划分变过就不能沿用。
    if (facts.byWorlds && now.space !== before.space) return false;
    const { asked, conditions, indices, split: parts } = item.uses;
    const changed = names && names.size <= FEW ? [...names].filter(name => asked.includes(`\n${name}\n`))
      : listed(asked).filter(name => !names || names.has(name));
    if (!changed.length) return true;
    const worlds = now.space.mask(rel), split = now.splitOf(worlds, { conditions, indices, code: listed(asked) });
    if (!isDeepStrictEqual(split, parts)) return false;
    const views = [[before.space.mask(rel), worlds], ...(split || []).map(part => [part, part])];
    const gates = new Set([...before.reachable(conditions), ...now.reachable(conditions)]);
    return changed.every(name => views.every(([then, here]) =>
      before.answer(name, then, rel, gates.has(name)) === now.answer(name, here, rel, gates.has(name))));
  }
}

/** 建宏表之后头文件又被改写，两次读到的内容不能混用，由调用方重来。 */
export class SourceChanged extends Error {
  constructor(rel) { super(`解析期间源码发生变化：${rel}`); }
}

/** 除各文件的轮廓以外，划分还取决于文件清单和机种一览表的内容。 */
const divisionBasis = (files, tables) => createHash('sha1')
  .update(JSON.stringify([files.map(({ rel }) => rel), tables.map(({ rel, hash }) => [rel, hash])])).digest('base64');

/**
 * 识别互斥的车型目录。轮廓只取用得上的文件；连同内容散列留到下次，内容没变就不再读，
 * 用过的轮廓都没变则直接沿用上次的划分。tables 是 readProjectDefs 的结果，处理不了时的警告记在 failures 里。
 */
function* divide(files, runner, previous, project, tables) {
  const basis = divisionBasis(files, tables), known = new Map(), stale = [];
  const byRel = new Map(files.map(file => [file.rel, file]));
  for (const [rel, symbols] of project?.symbols ?? []) {
    if (symbols.hash && previous.get(rel)?.hash === symbols.hash) known.set(rel, symbols);
    else if (byRel.has(rel)) stale.push(byRel.get(rel));
  }
  if (project && basis === project.basis) {
    if (!stale.length) return project;
    for (const symbols of yield runner.symbols(stale)) known.set(symbols.rel, symbols);
    const same = stale.every(({ rel }) => isDeepStrictEqual({ ...project.symbols.get(rel), hash: '' }, { ...known.get(rel), hash: '' }));
    if (same) return { ...project, symbols: known };
  }
  for (;;) {
    const missing = new Map(), used = new Map(), failures = [];
    const variants = detectWithTables(files, (file) => {
      const symbols = known.get(file.rel);
      if (symbols) used.set(file.rel, symbols);
      else missing.set(file.rel, file);
      return symbols ?? null;
    }, { tables, warnings: failures });
    if (!missing.size) return { ...project, basis, symbols: used, failures, variants: settleDivision(variants, files, project?.variants) };
    for (const symbols of yield runner.symbols([...missing.values()])) known.set(symbols.rel, symbols);
  }
}

/**
 * 逐步得出每个文件的事实。提取由 runner 执行，可以在本线程，也可以分给多个线程，结果相同。
 *
 * @param {Array} files 先头文件后源文件
 * @param {object} runner
 * @param {(files) => Array|Promise} runner.outline 返回 outlineHeader 的结果
 * @param {(files) => Array|Promise} runner.symbols 返回 outlineSymbols 的结果
 * @param {(environment:object) => void} runner.prepare 宏表已齐，见 openEnvironment
 * @param {(groups, exportsOf, exported) => Array|Promise} runner.extract 返回 extractGroup 各项的平铺列表
 * @param {(groups, sources) => Promise} [runner.extractAll] 从头解析时一次交出全部头文件组和源文件，由它安排先后
 * @param {object} [settings]
 * @param {Map<string,{facts:object,uses:object}>} [settings.previous] 内容没有变过的文件上次的结果
 * @param {Map<string,object>} [settings.retired] 改动过或已删除的头文件上次的事实，用来比较宏和枚举
 * @param {object} [settings.project] 上次的 project：车型划分的依据和各头文件的求值记录
 * @param {object|null} [settings.variants] 调用方给定的车型划分，不给则自行识别
 * @param {Array<{rel:string,abs:string}>} [settings.defs] 工程里的 Project.def，自行识别时用
 * @returns {{items:Array, space:object, table:object, project:object, warnings:Array}}
 */
export function* factSteps(files, runner, { previous = new Map(), retired = new Map(), project = null, variants, defs = [] } = {}) {
  const headers = files.filter(file => file.isHeader), sources = files.filter(file => !file.isHeader);
  const fileOf = new Map(files.map(file => [file.rel, file]));
  // 多线程时轮廓先交出去做，同时在本线程识别车型。
  const started = runner.outline(headers.filter(file => !previous.has(file.rel)));
  if (typeof started.catch === 'function') started.catch(() => {});
  const unread = [];
  let next = variants === undefined ? yield* divide(files, runner, previous, project, readProjectDefs(defs, unread))
    : { variants: settleDivision(variants, files, project?.variants), headers: project?.headers };
  const drafts = new Map((yield started).map(draft => [draft.rel, draft]));
  const draftOf = rel => drafts.get(rel) ?? drafts.set(rel, outlineHeader(fileOf.get(rel))).get(rel);
  const need = function* (list) {
    const missing = list.filter(file => !drafts.has(file.rel));
    if (missing.length) for (const draft of yield runner.outline(missing)) drafts.set(draft.rel, draft);
  };
  const space = variantIndex(next.variants), sameSpace = space === variantIndex(project?.variants);
  const listing = headers.map(file => file.rel);
  // 车型自己的头文件和被它顶替的公共头文件里既没有宏也没有枚举时，不必分层。
  const givesValues = (rel) => {
    const { defines, hasEnum } = previous.get(rel)?.facts ?? draftOf(rel);
    return hasEnum || (defines ?? definesMacros(skeletonTokens(draftOf(rel))));
  };
  const layered = !space.none && listing.some(rel => (space.size(rel) || space.replacedBy(rel).length) && givesValues(rel));
  if (project && Boolean(project.headers) !== layered) {
    // 换了一种宏表，以前的结果是在另一套规则下得出的。
    previous = new Map();
    retired = new Map();
  }
  if (layered ? !sameSpace : !previous.size) yield* need(headers);
  // 头文件一份没增、一份没改时，内容未变的文件必然有效，免去逐个核对。
  const settled = !retired.size && sameSpace && headers.every(file => previous.has(file.rel));

  const resolve = headerResolver(new Set(listing), space);
  const outlines = new Map();
  let table, sameMacros;
  if (layered) {
    const before = project?.headers && tableOf(variantIndex(project.variants), project.headers);
    if (settled) table = before;
    else {
      const described = listing.map((rel) => {
        const known = previous.has(rel) ? project.headers.get(rel) : describeHeader(draftOf(rel));
        // 划分变了，世界的编号随之改变，以前的求值记录不能再用。
        return sameSpace ? known : { ...known, runs: [] };
      });
      const macros = settleMacros(space, described, rel => skeletonTokens(draftOf(rel)));
      table = macros.table;
      next = { ...next, headers: new Map(described.map((header) => {
        const runs = macros.runs.get(header.rel);
        return [header.rel, { ...header, runs, last: table.runsOf(header.rel).map(run => runs.indexOf(run)) }];
      })) };
    }
    const changes = before && new LayerChanges(before, table);
    sameMacros = item => changes.sameMacros(item);
    for (const [rel, header] of next.headers) outlines.set(rel, header);
  } else {
    if (next.headers !== null) next = { ...next, headers: null };
    const changes = new HeaderChanges(), present = new Set(listing);
    table = new HeaderMacros(listing);
    for (const [rel, facts] of retired) if (!present.has(rel)) changes.compare(rel, facts.macros, null);
    // 按次序逐个求宏。内容没变的头文件，前面的宏变了也可能走到别的条件分支，同样要重新执行一遍指令。
    for (const rel of listing) {
      const known = previous.get(rel), lookup = table.lookupFrom(rel);
      let outline = known?.facts;
      if (!known || !changes.sameMacros(known.uses, lookup)) {
        outline = evaluateHeader(draftOf(rel), lookup);
        if (previous.size || retired.size) changes.compare(rel, (known?.facts ?? retired.get(rel))?.macros, outline.macros);
      }
      table.add(rel, outline.macros);
      outlines.set(rel, outline);
    }
    sameMacros = ({ rel, uses }) => changes.sameMacros(uses, table.lookupFrom(rel));
  }
  runner.prepare({ headers: listing, variants: next.variants, space, table, resolve, outlines });

  const exported = new Map(), results = new Map(), changedEnums = new Set();
  const exportsOf = rel => exported.get(rel);
  for (const [rel, facts] of retired) if (facts.enums?.size && !outlines.has(rel)) changedEnums.add(rel);
  const take = (items) => {
    for (const item of items) {
      const { rel } = item, seen = drafts.get(rel)?.hash ?? next.symbols?.get(rel)?.hash;
      if (seen !== undefined && item.hash !== seen) throw new SourceChanged(rel);
      results.set(rel, item);
      const { enums, isHeader } = item.facts;
      if (!isHeader) continue;
      const before = (previous.get(rel)?.facts ?? retired.get(rel))?.enums ?? new Map();
      if (enums?.size) exported.set(rel, enums);
      if (!sameValues(before, enums ?? new Map())) changedEnums.add(rel);
    }
  };
  const reusable = (rel, group) => {
    const item = previous.get(rel);
    if (!item) return false;
    if (settled) return true;
    // 同组的头文件还没有轮到，按上次的导出值比较；其中任何一个失效，整组都会重新提取。
    const known = other => (other === rel ? null : group.includes(other) ? previous.get(other)?.facts.enums : exported.get(other));
    return sameMacros(item) && sameEnums(item.uses, enumSources(item.facts.includes, resolve, known, space), changedEnums);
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
  } else {
    const levels = Map.groupBy(groups, group => group.level);
    for (const level of [...levels.keys()].sort((a, b) => a - b)) yield* run(levels.get(level).map(group => group.members));
    yield* run(sources.map(file => [file.rel]));
  }
  return { items: files.map(file => results.get(file.rel)), space, table, project: next, warnings: [...unread, ...(next.failures ?? [])] };
}

/** 分层求宏要知道的头文件概况，从轮廓得出。 */
function describeHeader(draft) {
  const { rel, skeleton, hasEnum } = draft, tokens = skeletonTokens(draft), includes = [];
  for (let i = 0; i < skeleton.length; i += 2) {
    const target = /^#\s*include\s*[<"]([^>"]+)[>"]/.exec(skeleton[i])?.[1];
    if (target) includes.push({ file: rel, target, line: skeleton[i + 1] });
  }
  return { rel, conditions: usageOf(tokens).conditions, defines: definesMacros(tokens), includes, hasEnum, runs: [], last: [] };
}

/** 由保存下来的求值记录直接拼出上次的宏表。 */
function tableOf(space, headers) {
  const table = new VariantMacros(space, [...headers.values()]);
  for (const { rel, runs, last } of headers.values()) table.put(rel, last.map(i => runs[i]));
  return table;
}

/** 提取所需的环境，打包后可以交给别的线程。提取只看划分，机种表的各行不必跟着传。 */
export const packEnvironment = ({ headers, variants, table, outlines }) => ({
  headers, variants: variants && { dimensions: variants.dimensions, replaced: variants.replaced },
  ...(table instanceof VariantMacros ? { layers: table.snapshot(encodeMacros) } : { macros: headers.map(rel => encodeMacros(outlines.get(rel))) }),
});

export function openEnvironment({ headers, variants, layers, macros }) {
  const space = variantIndex(variants);
  let table;
  if (layers) table = VariantMacros.from(space, layers, decodeMacros);
  else {
    table = new HeaderMacros(headers);
    for (const header of macros) table.add(header.rel, decodeMacros(header));
  }
  return { space, table, resolve: headerResolver(new Set(headers), space), merged: new Map() };
}

/** 识别车型时读过的源码最多留这么多字符。 */
const MAX_HELD = 32 * 1024 * 1024;

/** 在本线程执行的 runner。每处理完一批文件调用 onDone(个数)。 */
export function localRunner(options, onDone = () => {}) {
  let context, held = 0;
  // 从头解析时识别车型要读遍全部源文件，内容留给随后的提取，不再读第二遍。
  const sources = new Map();
  const symbolsOf = (file) => {
    const source = readSource(file);
    held += source.text?.length ?? 0;
    if (held < MAX_HELD) sources.set(file.rel, source);
    return outlineSymbols(file, source);
  };
  const read = (file) => {
    const source = sources.get(file.rel) ?? readSource(file);
    sources.delete(file.rel);
    return source;
  };
  return {
    outline: files => files.map(outlineHeader),
    symbols: files => files.map(symbolsOf),
    prepare({ space, table, resolve }) { context = { space, table, resolve, options, merged: new Map(), read }; },
    extract: (groups, exportsOf) => groups.flatMap((group) => {
      const items = extractGroup(group, { ...context, exportsOf });
      onDone(group.length);
      return items;
    }),
  };
}

const collected = ({ items, space, table, project, warnings }) => ({ facts: items.map(item => item.facts), space, table, warnings, variants: project.variants });

/** 单线程逐个提取，facts 与 files 同序。variants 与 defs 见 factSteps。 */
export function collectFacts(files, options, { variants, defs } = {}) {
  const steps = factSteps(files, localRunner(options), { variants, defs });
  let step = steps.next();
  while (!step.done) step = steps.next(step.value);
  return collected(step.value);
}

/** runner 可以返回 Promise。 */
export async function gatherFacts(files, runner, settings) {
  const steps = factSteps(files, runner, settings);
  let step = steps.next();
  while (!step.done) step = steps.next(await step.value);
  return step.value;
}

const resolvedHeader = ({ resolved }) => (resolved ? [resolved] : []);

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
    const imports = enumImports(includes, { resolve: resolvedHeader, valuesOf: header => known.get(header) });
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
    const enums = collectEnumValues(result.tokens, scope, enumImports(result.includes, { resolve: resolvedHeader, valuesOf: exportsOf }));
    const extracted = extractFile(file, input, result, scope, enums, options);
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
