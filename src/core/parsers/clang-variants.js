/**
 * Clang 引擎的车型处理：每组互斥变体当作一个完整的程序分别装配，再把各份结果合并。
 * AST 只解析一次；表、回调和数据流都在同一个程序内求值，不会从一个车型取到另一个车型的定义。
 */
import path from 'node:path';
import { crossings, definitionPicker } from '../link-choice.js';
import { isSpareFile, splitWorlds, variableId } from '../variants.js';

/** 头文件搜索目录：文件自己的车型在前，互斥的车型不出现；公共文件先按第一个能找到的车型编译。 */
export function variantIncludeArgs(space, root, dirs, worlds) {
  const maskOf = dir => space.mask(path.relative(root, dir).replace(/\\/g, '/') + '/_.h');
  const live = dirs.filter(dir => maskOf(dir) & worlds);
  return [...live.filter(dir => maskOf(dir) !== space.all), ...live.filter(dir => maskOf(dir) === space.all)].flatMap(dir => ['-I', dir]);
}

/**
 * 被车型顶替的公共头文件多半就在编译单元的同一目录，编译器总是先找到它；用虚拟文件系统换成这个车型自己的那一份。
 * 每组世界按最靠前的那一个编译，返回编译参数；write(名字, 内容) 写下一份配置并给出它的路径。
 */
export function overlayArgs(space, root, worlds, write) {
  const pairs = space.overlayOf(worlds);
  if (!pairs.length) return [];
  const roots = pairs.map(([common, own]) => ({ type: 'file', name: path.join(root, common), 'external-contents': path.join(root, own) }));
  return ['-ivfsoverlay', write(`overlay-${worlds & -worlds}.yaml`, JSON.stringify({ version: 0, 'use-external-names': true, roots }))];
}

/** 编译单元包含了某个车型的头文件，或者被顶替的公共头文件时，这份 AST 只对用它们的世界成立。0n 表示混进了几个车型的头文件，不能用。 */
export function worldsOfUnit(space, worlds, includes) {
  let valid = worlds;
  for (const { target } of includes) if (space.mask(target) & worlds) valid &= space.mask(target);
  return valid;
}

/**
 * 一个程序内按名字找外部函数定义，规则与内置引擎相同；说不清是哪一份时返回几个，顺序与解析先后无关。
 * @param {() => Iterable<[string,string]>} calls 工程里写了的直接调用：[调用者文件, 函数名]
 */
export function exportedFunctions(space, calls) {
  const byName = new Map();
  let files;
  const callers = (name) => {
    if (!files) {
      files = new Map();
      for (const [file, callee] of calls()) {
        if (!files.has(callee)) files.set(callee, new Set());
        files.get(callee).add(file);
      }
    }
    return files.get(name) ?? [];
  };
  const { pick } = definitionPicker(space, { callers, crossed: crossings(function* () {
    for (const [name, [fn, other]] of byName) if (!other) for (const file of callers(name)) yield [file, fn.file];
  }) });
  return {
    add: ({ id, name, file, isWeak }) => {
      const list = byName.get(name) || [];
      byName.set(name, [...list.filter(item => item.id !== id), { id, file, isWeak }].sort((a, b) => (a.file < b.file ? -1 : 1)));
    },
    isReplaced: (name, id) => { const list = byName.get(name); return !!list?.find(item => item.id === id)?.isWeak && list.some(item => !item.isWeak); },
    get(name, from) {
      if (!byName.has(name)) return { ids: [], aside: null };
      const { items, aside } = pick(name, byName.get(name), from);
      return { ids: items.map(item => item.id), aside };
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
  // 有的车型编译不过时沿用别的车型的编译结果，里面混有那个车型自己头文件里的定义，在这个程序里要去掉。
  const contents = new Map(units.map(unit => [unit, { functions: unit.functions, globals: unit.globals }]));
  const parts = worldsOf.map((worlds) => {
    const own = units.filter(unit => unit.worlds & worlds), lives = (unit, node) => (space.mask(unit.loc.loc(node).file) & worlds) !== 0n;
    for (const unit of own) {
      const { functions, globals } = contents.get(unit);
      Object.assign(unit, { functions: functions.filter(({ node }) => lives(unit, node)), globals: globals.filter(node => lives(unit, node)) });
    }
    return { worlds, model: assemble(own, files.filter(file => space.mask(file.rel) & worlds)) };
  });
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
  // 某个车型没有这个函数时只剩外部占位、测试桩或备份，工程里却另有产品实现：注明这里没有，不拿别的车型的来充数。
  const placeOf = edge => `${siteOf(edge)}\0${edge.callee}`, isSpare = id => functions.has(id) && isSpareFile(functions.get(id).file);
  const covered = new Map();
  for (const { item, worlds } of merged) if (functions.has(item.to) && !isSpare(item.to)) covered.set(placeOf(item), (covered.get(placeOf(item)) || 0n) | worlds);
  /** 这条边在哪些世界里其实没有定义。 */
  const absentIn = (edge, worlds) => {
    const defined = byName.get(edge.callee) || [];
    if (!functions.has(edge.to)) return edge.to === `ext::${edge.callee}` && defined.length ? worlds : 0n;
    if (!isSpare(edge.to) || isSpare(edge.from) || !defined.some(fn => !isSpareFile(fn.file))) return 0n;
    return worlds & ~(covered.get(placeOf(edge)) || 0n);
  };
  // 只有个别车型的头文件定义了这个宏时，其余车型里它只是一个名字，不能跟着沿用来的编译结果展开。
  const macroWorlds = new Map();
  for (const { model } of parts) for (const { name, file } of model.macros) macroWorlds.set(name, (macroWorlds.get(name) || 0n) | space.mask(file));
  const missing = new Map(); // 同一处调用的几份备份都不能算时，只留一条没有定义的边
  const called = merged.flatMap(({ item, worlds }) => {
    const beyond = item.kind === 'macro' ? worlds & ~(macroWorlds.get(item.via) ?? space.all) : 0n, absent = absentIn(item, worlds & ~beyond);
    const name = beyond ? item.via : item.callee, gone = beyond | absent, key = `${siteOf(item)}\0${name}`, { ambiguous: _, setAside: __, ...plain } = item;
    const parts = [{ item, worlds: worlds & ~gone }];
    if (gone && missing.has(key)) missing.get(key).worlds |= gone;
    else if (gone) { missing.set(key, { item: { ...plain, to: `ext::${name}`, callee: name, ...(beyond && { kind: 'direct' }), siteId: siteOf(item), absent: true }, worlds: gone }); parts.push(missing.get(key)); }
    return parts.filter(part => part.worlds);
  });
  const edges = called.map(({ item: edge, worlds }) => (worlds === exists.get(edge.from) ? edge : { ...edge, siteId: siteOf(edge), variants: space.keys(worlds) }));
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
  return {
    ...parts[0].model, files, functions: [...functions.values()], edges, indirectCalls,
    externals: [...new Map([...edges.filter(edge => edge.absent).map(edge => [edge.to, { id: edge.to, name: edge.callee, file: '<external>', line: 0, external: true, params: [] }]),
      ...items(model => model.externals, node => node.id).map(node => [node.id, node])]).values()].filter(node => used.has(node.id) || candidates.has(node.id)),
    macros: items(model => model.macros, macro => `${macro.file}\0${macro.name}`),
    includes: items(model => model.includes, entry => JSON.stringify(entry)),
    externalDeps: items(model => model.externalDeps, dep => dep.file),
    // 结构体的成员因车型而异时，同一张表有几种形状，注明各在哪些车型里。
    fnptrTables: [...parts.reduce((found, part) => {
      for (const own of part.model.fnptrTables) {
        const table = { ...own, id: renameIn(part)(own.id) }, key = JSON.stringify(table), prior = found.get(key);
        if (prior) prior.worlds |= part.worlds;
        else found.set(key, { table, worlds: part.worlds });
      }
      return found;
    }, new Map()).values()].map(({ table, worlds }) => (space.mask(table.file) & ~worlds ? { ...table, variants: space.keys(worlds) } : table)),
    enumConstants: [...enums.values()], enumDeclarations: items(model => model.enumDeclarations || [], item => JSON.stringify([item.file, item.hash])),
    variables: [], _df: mergeDataflow(parts, renameIn),
  };
}
