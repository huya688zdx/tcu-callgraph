/**
 * Clang 引擎的车型处理：每组互斥变体当作一个完整的程序分别装配，再把各份结果合并。
 * AST 只解析一次；表、回调和数据流都在同一个程序内求值，不会从一个车型取到另一个车型的定义。
 */
import path from 'node:path';
import { isHostSimFile, isTestFile, splitWorlds, variableId } from '../variants.js';

/** 头文件搜索目录：文件自己的车型在前，互斥的车型不出现；公共文件先按第一个能找到的车型编译。 */
export function variantIncludeArgs(space, root, dirs, worlds) {
  const maskOf = dir => space.mask(path.relative(root, dir).replace(/\\/g, '/') + '/_.h');
  const live = dirs.filter(dir => maskOf(dir) & worlds);
  return [...live.filter(dir => maskOf(dir) !== space.all), ...live.filter(dir => maskOf(dir) === space.all)].flatMap(dir => ['-I', dir]);
}

/** 公共编译单元包含了某个车型的头文件时，这份 AST 只对该车型成立。 */
export function worldsOfUnit(space, worlds, includes) {
  let valid = worlds;
  for (const { target } of includes) if (space.mask(target) & worlds) valid &= space.mask(target);
  return valid || worlds;
}

/**
 * 一个程序内按名字找外部函数定义。桩和仿真副本让位给产品代码，车型自带的实现顶替公共缺省实现；
 * 测试文件反过来优先用同目录或测试目录里的定义。
 */
export function exportedFunctions(space) {
  const byName = new Map();
  const rank = file => (isTestFile(file) ? 0 : isHostSimFile(file) ? 1 : 2 + space.size(file));
  return {
    add: ({ id, name, file }) => {
      const list = byName.get(name) || [];
      byName.set(name, [...list.filter(item => item.id !== id), { id, file, rank: rank(file) }]);
    },
    get: (name, from) => {
      const list = byName.get(name);
      if (!list) return undefined;
      if (list.length === 1) return list[0].id;
      const near = isTestFile(from) ? list.filter(item => path.posix.dirname(item.file) === path.posix.dirname(from)) : [];
      const pool = near.length ? near : isTestFile(from) && list.some(item => item.rank === 0) ? list.filter(item => item.rank === 0) : list;
      const best = Math.max(...pool.map(item => item.rank));
      return pool.findLast(item => item.rank === best).id;
    },
  };
}

const mergeAccess = (a, b) => ({
  ...a, lines: new Set([...a.lines, ...b.lines]), fields: new Set([...a.fields, ...b.fields]),
  whole: a.whole || b.whole, indirect: a.indirect || b.indirect,
  ...(a.sourceSite || b.sourceSite ? { sourceSite: [a.sourceSite, b.sourceSite].filter(Boolean).sort((x, y) => x.line - y.line)[0] } : {}),
});

function mergeDataflow(parts, renameIn) {
  const df = { failedFiles: 0, defs: [], byId: new Map(), fnAccess: new Map(), readers: new Map(), writers: new Map() };
  for (const part of parts) {
    const { _df: own } = part.model, rename = renameIn(part);
    df.failedFiles = Math.max(df.failedFiles, own.failedFiles);
    for (const def of own.defs) {
      const id = rename(def.id), prior = df.byId.get(id);
      if (!prior || (prior.isExtern && !def.isExtern)) df.byId.set(id, { ...def, id });
    }
    for (const [fn, access] of own.fnAccess) {
      if (!df.fnAccess.has(fn)) df.fnAccess.set(fn, { reads: new Map(), writes: new Map(), addresses: new Map() });
      const merged = df.fnAccess.get(fn);
      for (const mode of ['reads', 'writes', 'addresses']) for (const [variable, record] of access[mode] || []) {
        const id = rename(variable), prior = merged[mode].get(id);
        merged[mode].set(id, prior ? mergeAccess(prior, record) : record);
      }
    }
  }
  df.defs = [...df.byId.values()];
  for (const [fn, access] of df.fnAccess) for (const [index, records] of [[df.readers, access.reads], [df.writers, access.writes]]) {
    for (const id of records.keys()) index.set(id, (index.get(id) || new Set()).add(fn));
  }
  return df;
}

/**
 * @param {Array} units 解析完成的编译单元，各自带 worlds
 * @param {(units:Array, files:Array) => object} assemble 装配一个程序
 */
export function assembleVariants(space, units, files, assemble) {
  const worldsOf = splitWorlds(space.all, new Set(units.map(unit => unit.worlds)));
  if (space.none || worldsOf.length === 1) return assemble(units, files);
  const parts = worldsOf.map(worlds => ({ worlds,
    model: assemble(units.filter(unit => unit.worlds & worlds), files.filter(file => space.mask(file.rel) & worlds)) }));
  const renameIn = ({ model }) => id => (model._df.byId.has(id) ? variableId(space, model._df.byId.get(id)) : id);

  const functions = new Map(), exists = new Map();
  for (const { worlds, model } of parts) for (const fn of model.functions) {
    // 任务注册、调度行等证据可能只在某个车型里出现。
    functions.set(fn.id, { ...fn, ...functions.get(fn.id) });
    exists.set(fn.id, (exists.get(fn.id) || 0n) | worlds);
  }
  const byName = Map.groupBy([...functions.values()].filter(fn => !fn.isStatic), fn => fn.name);
  const collect = (pick, key) => {
    const found = new Map();
    for (const { worlds, model } of parts) for (const item of pick(model)) {
      const id = key(item), prior = found.get(id);
      if (prior) prior.worlds |= worlds;
      else found.set(id, { item, worlds });
    }
    return [...found.values()];
  };
  const siteOf = edge => edge.siteId || `${edge.from}@${edge.line}:${edge.col ?? 0}`;
  const merged = collect(model => model.edges.filter(edge => edge.kind !== 'var'),
    edge => JSON.stringify([edge.from, edge.to, edge.line, edge.col, edge.kind, edge.via, edge.resolution]));
  // 某个车型缺少这个函数时只剩外部占位、测试桩或仿真副本，工程里却另有产品实现。
  const standIn = file => isTestFile(file) || isHostSimFile(file);
  const realDefinitions = (edge) => {
    const target = functions.get(edge.to);
    if (target ? !standIn(target.file) || standIn(functions.get(edge.from).file) : edge.to !== `ext::${edge.callee}`) return null;
    const real = (byName.get(edge.callee) || []).filter(fn => !target || !standIn(fn.file));
    return real.length ? real : null;
  };
  const available = new Map();
  for (const { item } of merged) if (functions.has(item.to) && !realDefinitions(item)) available.set(siteOf(item), true);
  const edges = merged.filter(({ item }) => !realDefinitions(item) || !available.has(siteOf(item))).map(({ item: edge, worlds }) => {
    const missing = realDefinitions(edge);
    const scoped = worlds !== exists.get(edge.from);
    const result = scoped ? { ...edge, siteId: siteOf(edge), variants: space.keys(worlds), variantBasis: 'directory', resolution: 'possible' } : edge;
    return missing ? { ...result, to: `ext::${edge.callee}`, variantBasis: 'missing', resolution: 'unresolved' } : result;
  });
  const used = new Set(edges.map(edge => edge.to));
  const describe = ({ item, worlds }, owner) => (worlds === exists.get(owner) ? item : { ...item, variants: space.keys(worlds) });
  const indirectCalls = collect(model => model.indirectCalls, item => JSON.stringify(item)).map(entry => describe(entry, entry.item.caller));
  const candidates = new Set(indirectCalls.flatMap(call => call.candidates.map(candidate => candidate.id)));
  const items = (pick, key) => collect(pick, key).map(({ item }) => item);
  const enums = new Map();
  for (const { model } of parts) for (const constant of model.enumConstants || []) {
    const key = JSON.stringify([constant.id, constant.value]), prior = enums.get(key);
    enums.set(key, prior ? { ...prior, units: [...new Set([...prior.units, ...constant.units])] } : constant);
  }
  const renameCounters = (part, fn) => {
    for (const counter of [...(fn.counterIncrements || []), ...(fn.callDividers || []).flatMap(site => site.gates)]) {
      if (counter.variable) counter.variable = renameIn(part)(counter.variable);
    }
  };
  for (const part of parts) for (const fn of part.model.functions) renameCounters(part, fn);
  const externals = new Map(items(model => model.externals, node => node.id).filter(node => used.has(node.id) || candidates.has(node.id)).map(node => [node.id, node]));
  for (const edge of edges) if (edge.variantBasis === 'missing' && !externals.has(edge.to)) {
    externals.set(edge.to, { id: edge.to, name: edge.callee, file: '<external>', line: 0, external: true, params: [] });
  }
  return {
    ...parts[0].model, files, functions: [...functions.values()], edges, indirectCalls,
    externals: [...externals.values()],
    macros: items(model => model.macros, macro => `${macro.file}\0${macro.name}`),
    includes: items(model => model.includes, entry => JSON.stringify(entry)),
    externalDeps: items(model => model.externalDeps, dep => dep.file),
    fnptrTables: parts.flatMap(part => part.model.fnptrTables.map(table => ({ ...table, id: renameIn(part)(table.id) })))
      .filter((table, i, all) => all.findIndex(other => JSON.stringify(other) === JSON.stringify(table)) === i),
    enumConstants: [...enums.values()], enumDeclarations: items(model => model.enumDeclarations || [], item => JSON.stringify([item.file, item.hash])),
    variables: [], _df: mergeDataflow(parts, renameIn),
  };
}
