/**
 * 互斥变体（车型、硬件型号、市场等），全部从工程本身识别，不依赖任何目录命名约定。
 *
 * 判据是链接规则：同级目录重复同样的相对文件，又定义同名外部函数，它们就不可能进同一个程序。
 * 每个这样的目录是一个取值，一组取值构成一个维度；不同父目录下的同名取值（shift/z144、clutch/z144）
 * 属于同一维度。各维度各选一个值就是一个「世界」，即一次真实构建。
 * 工程带有机种一览表 Project.def 时，表里的名字补充这条规则看不到的车型目录，见 listed-vehicles.js。
 *
 * 车型目录里放的是整份文件：FS/X3-6/ctrl.c 只在 X3-6 里顶替 FS/ctrl.c，没有自己那一份的车型照用公共文件。
 * 每个维度因此另有一个「其余车型」的世界，任何车型目录都不参与，即使只有一个车型建了目录。
 *
 * 标签、调用边和路径统一用世界集合（位掩码）表示：能不能同时存在只看交集是否为空，
 * 多个维度、缺文件的车型、公共代码的默认实现都不需要特判。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { directoriesOf, listedVehicles } from './listed-vehicles.js';
import { isGenericName, parseProjectDef, plainName } from './project-def.js';
import { decodeSource } from './source-files.js';
import { codeIn, codeOf, isBackupDir, isBackupFile, isCopyName, nameKey, remembered, sameClass, sameLetters, sameStyle, similarCodes } from './vehicle-names.js';

export const isTestFile = (file) => /(^|\/)(tests?|unit|stubs?|mocks?)(\/|_|-)/i.test(file);
export const isHostSimFile = (file) => /(^|\/)(host|sim|simulator|pc|posix|win32)(\/|_|-)/i.test(file);
const auxiliary = (file) => isTestFile(file) || isHostSimFile(file);
/** 测试桩、仿真副本和备份：产品代码另有一份定义时不与它相争。 */
export const isSpareFile = remembered(file => auxiliary(file) || isBackupFile(file));
/** 目录名本身就说明不是车型：测试、仿真、备份、生成的目录和公共缺省实现。 */
const notVehicle = name => auxiliary(name + '/') || isCopyName(name) || FALLBACK_DIR.test(name);
// 车型目录旁边的公共实现是各车型的缺省值，不是又一个车型。
const FALLBACK_DIR = /^(common|cmn|com|shared|default|base|generic|std|standard)$/i;
// 各自带 main 的目录只是几个独立程序。
const ENTRY = new Set(['main', 'WinMain', '_start']);
const MAX_WORLDS = 2048;

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const push = (map, key, value) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};
const addTo = (map, key, value) => {
  let set = map.get(key);
  if (!set) map.set(key, set = new Set());
  set.add(value);
  return set;
};

// ---------------- 源码轮廓 ----------------

const OUTLINE = /\/\/(?:\\\r?\n|[^\n])*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|#(?:\\\r?\n|\/\*[\s\S]*?\*\/|[^\n])*|[A-Za-z_]\w*|[(){};=]/g;
const NOT_CALLEE = new Set(['if', 'for', 'while', 'switch', 'return', 'sizeof', 'do', 'else', 'case', 'defined',
  '__attribute__', '__attribute', '__declspec', 'asm', '__asm', '__asm__']);

/** 只取识别变体要用的事实：函数定义（locals 是静态的）、调用过的名字（always 是不在条件编译里的，连同函数指针表里列出的）、宏与 include。比完整词法分析快一个量级。 */
export function outlineSource(text) {
  const defined = new Set(), locals = new Set(), called = new Set(), always = new Set(), macros = new Map(), includes = new Set();
  let conditions = 0, depth = 0, parens = 0, candidate = '', previous = '', isStatic = false, assigned = false;
  const reset = () => { candidate = ''; isStatic = false; assigned = false; parens = 0; };
  OUTLINE.lastIndex = 0;
  for (let m = OUTLINE.exec(text); m; m = OUTLINE.exec(text)) {
    const token = m[0], c = token.charCodeAt(0);
    if (c === 47 || c === 39) continue; // 注释、字符
    if (c === 34) continue;
    if (c === 35) {
      const directive = /^#\s*(define|include)\s+(?:([A-Za-z_]\w*)([\s\S]*)|[<"]([^>"]+)[>"])/.exec(token);
      if (directive?.[1] === 'define' && directive[2]) macros.set(directive[2], directive[3].replace(/\s+/g, ' ').trim());
      else if (directive?.[1] === 'include' && directive[4]) includes.add(directive[4]);
      else if (/^#\s*if/.test(token)) conditions++;
      else if (/^#\s*endif/.test(token) && conditions) conditions--;
      continue;
    }
    if (token === '{') {
      if (depth === 0) {
        // extern "C" 块里的函数仍在文件作用域。
        if (previous === 'extern') { reset(); previous = ''; continue; }
        if (candidate && !assigned) (isStatic ? locals : defined).add(candidate);
      }
      depth++;
    } else if (token === '}') {
      // 条件编译可能留下多余的左括号，行首的右括号必然回到文件作用域。
      if (depth > 0) depth = m.index === 0 || text.charCodeAt(m.index - 1) === 10 ? 0 : depth - 1;
      if (depth === 0) reset();
    } else if (token === '(') {
      if (depth === 0) {
        if (parens === 0 && previous && !NOT_CALLEE.has(previous)) candidate = previous;
        parens++;
      } else if (previous && !NOT_CALLEE.has(previous)) {
        called.add(previous);
        if (!conditions) always.add(previous);
      }
    } else if (token === ')') {
      if (depth === 0 && parens > 0) parens--;
    } else if (token === ';') {
      if (depth === 0) reset();
    } else if (token === '=') {
      if (depth === 0 && parens === 0) assigned = true;
    } else {
      if (depth === 0 && parens === 0 && token === 'static') isStatic = true;
      // 文件作用域的初始化列表：任务表、分派表里的函数必然一起链接。
      if (depth > 0 && assigned && !conditions) always.add(token);
      previous = token;
      continue;
    }
    previous = '';
  }
  return { defined, locals, called, always, macros, includes };
}

const MAX_OUTLINE_BYTES = 8 * 1024 * 1024;

/**
 * 读入工程里的 Project.def，读不出的记一条警告。整个工程应当只有一份；有副本时对上的目录同样多就取层级浅的，所以浅的在前。
 * hash 供增量解析判断内容变没变；没变就用不着 sections，几十万行的表不必每次拆开。
 * @param {Array<{rel:string,abs:string}>} defs
 */
export function readProjectDefs(defs, warnings = []) {
  const depth = ({ rel }) => rel.split('/').length;
  return [...defs].sort((a, b) => depth(a) - depth(b) || byText(a.rel, b.rel)).flatMap(({ rel, abs }) => {
    try {
      const bytes = fs.readFileSync(abs);
      let sections;
      return [{ rel, hash: createHash('sha1').update(bytes).digest('base64'), get sections() { return sections ??= parseProjectDef(decodeSource(bytes)); } }];
    } catch (error) {
      warnings.push({ file: rel, error: `读取失败：${error.message}` });
      return [];
    }
  });
}

/** 识别。机种表只是补充，处理不了时记一条警告，照没有它的样子划分。tables 是 readProjectDefs 的结果。 */
export function detectWithTables(files, outline, { tables = [], warnings = [], ...options } = {}) {
  if (tables.length) {
    try { return detectVariants(files, outline, { ...options, defs: tables }); }
    catch (error) { warnings.push({ file: tables[0].rel, error: `机种表未能使用：${error.message}` }); }
  }
  return detectVariants(files, outline, options);
}

/**
 * 读磁盘识别；读不出的源文件留给解析阶段报告。
 * @param {{headerOnly?:boolean, defs?:Array<{rel:string,abs:string}>, warnings?:Array}} options defs 是工程里的 Project.def
 */
export function detectProjectVariants(files, { defs = [], warnings = [], ...options } = {}) {
  return settleDivision(detectWithTables(files, ({ abs }) => {
    try {
      const bytes = fs.readFileSync(abs);
      return bytes.length > MAX_OUTLINE_BYTES ? null : outlineSource(decodeSource(bytes));
    } catch { return null; }
  }, { ...options, tables: readProjectDefs(defs, warnings), warnings }), files);
}

/**
 * 补上哪些公共文件被车型目录里的同名文件顶替：[[公共文件, 顶替它的文件…]]。它随文件清单而变，比较两个版本时两侧各算各的。
 * 与上次一样时沿用上次的对象，世界的编号和逐文件事实随它而定；机种表只有文字变了不算。
 */
export function settleDivision(variants, files, before = null) {
  if (!variants?.dimensions.length) return variants;
  const { replaced: _, ...division } = variants, same = isDeepStrictEqual(variants.dimensions, before?.dimensions);
  if (same) division.dimensions = before.dimensions;
  const { commonsOf } = variantIndex({ dimensions: division.dimensions }), present = new Set(files.map(file => file.rel)), found = new Map();
  for (const { rel } of files) for (const common of commonsOf(rel)) if (present.has(common)) push(found, common, rel);
  if (!found.size) return division;
  const replaced = [...found].sort(([a], [b]) => byText(a, b)).map(([common, own]) => [common, ...own.sort(byText)]);
  return { ...division, replaced: same && isDeepStrictEqual(replaced, before.replaced) ? before.replaced : replaced };
}

// ---------------- 识别 ----------------

function connect(pairs) {
  const parent = new Map();
  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x);
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  for (const [a, b] of pairs) {
    const x = find(a), y = find(b);
    if (x !== y) parent.set(x < y ? y : x, x < y ? x : y);
  }
  const groups = new Map();
  for (const x of parent.keys()) push(groups, find(x), x);
  return [...groups.values()].map(items => items.sort(byText)).sort((a, b) => byText(a[0], b[0]));
}

/** 同一父目录下只差一段目录名的同名文件：父目录 → 相对路径 → 目录名 → 文件。 */
function repeatedFiles(files) {
  const byBase = Map.groupBy(files, ({ rel }) => rel.slice(rel.lastIndexOf('/') + 1));
  const parents = new Map();
  for (const group of byBase.values()) {
    if (group.length < 2) continue;
    for (const file of group) {
      const { rel } = file;
      for (let start = 0, end = rel.indexOf('/'); end !== -1; start = end + 1, end = rel.indexOf('/', start)) {
        const parent = rel.slice(0, start);
        if (!parents.has(parent)) parents.set(parent, new Map());
        const rests = parents.get(parent), rest = rel.slice(end + 1);
        if (!rests.has(rest)) rests.set(rest, new Map());
        rests.get(rest).set(rel.slice(start, end), file);
      }
    }
  }
  for (const [parent, rests] of parents) {
    for (const [rest, owners] of rests) if (owners.size < 2) rests.delete(rest);
    if (!rests.size) parents.delete(parent);
  }
  return parents;
}

/** 去掉名字两端的普通词：cal_z144 与 vehicle/Z144 是同一个取值，sport_cfg / eco_cfg 则要同级都有才去掉。 */
function valueNames(names) {
  const codes = names.map(codeOf);
  if (codes.every(Boolean) && new Set(codes).size === names.length) return codes;
  if (names.length === 1) return names.map(nameKey);
  const tokens = names.map(name => nameKey(name).split('_'));
  const shared = (at) => {
    let n = 0;
    // 带数字的一段是名字本身：X3-6 与 X3-8 共有的 X3 不是前缀。
    while (tokens.every(list => list.length - n > 1 && at(list, n) === at(tokens[0], n)) && !/\d/.test(at(tokens[0], n))) n++;
    return n;
  };
  const head = shared((list, n) => list[n]);
  for (const list of tokens) list.splice(0, head);
  const tail = shared((list, n) => list[list.length - 1 - n]);
  const cores = tokens.map(list => list.slice(0, list.length - tail).join('_'));
  // 只剩一两位数字的名字（hw_1 / hw_2）到处都有，保留原名。
  if (cores.every(core => /[^\d_]|\d{3}/.test(core)) && new Set(cores).size === names.length) return cores;
  const lower = names.map(nameKey), own = lower.map((name, i) => codes[i] || name);
  return [own, lower, names].find(list => new Set(list).size === names.length);
}

/** 一个目录里的文件与上一级同名：FS/X3-6/ctrl.c 与 FS/ctrl.c。目录 → [[目录里的文件, 上一级的文件]]，不论目录在第几层。 */
function replacingFiles(files) {
  const byRel = new Map(files.map(file => [file.rel, file])), found = new Map();
  for (const file of files) for (let start = 0, end = file.rel.indexOf('/'); end !== -1; start = end + 1, end = file.rel.indexOf('/', start)) {
    const twin = byRel.get(file.rel.slice(0, start) + file.rel.slice(end + 1));
    if (twin) push(found, file.rel.slice(0, end), [file, twin]);
  }
  return found;
}

/**
 * @param {Array<{rel:string,isHeader:boolean}>} files
 * @param {(file) => ReturnType<typeof outlineSource>|null} outline 只对可能的变体文件调用
 * @param {{headerOnly?:boolean, defs?:Array<{rel:string,sections:Array}>}} options defs 是解析过的 Project.def
 * @returns {{dimensions:Array<{id:string,name:string,values:string[],entries:Array<[string,number]>}>, table?:object}|null}
 * table 只在工程带有机种表时出现；表里只有一个车型有目录时没有维度，但仍给出这张表。
 */
export function detectVariants(files, outline, { headerOnly = true, defs = [] } = {}) {
  const memo = new Map();
  const facts = (file) => {
    if (!memo.has(file.rel)) memo.set(file.rel, outline(file));
    return memo.get(file.rel);
  };
  const usable = files.filter(({ rel }) => !auxiliary(rel) && !isBackupDir(rel) && !rel.startsWith('../')).sort((a, b) => byText(a.rel, b.rel));
  const sources = usable.filter(file => !file.isHeader), present = new Set(usable.map(({ rel }) => rel));
  const pathOf = (parent, value) => parent + value;

  // 按需建立：绝大多数工程没有冲突定义，走不到这里。
  let under, definitions;
  const callsIn = new Map(), namesIn = new Map();
  const filesUnder = (dir) => {
    if (!under) {
      under = new Map();
      for (const file of usable) {
        for (let end = file.rel.indexOf('/'); end !== -1; end = file.rel.indexOf('/', end + 1)) push(under, file.rel.slice(0, end), file);
      }
    }
    return under.get(dir) || [];
  };
  const childDirs = (parent) => {
    const names = new Set();
    for (const { rel } of parent ? filesUnder(parent.slice(0, -1)) : usable) {
      const end = rel.indexOf('/', parent.length);
      if (end !== -1) names.add(rel.slice(parent.length, end));
    }
    return [...names].sort(byText);
  };
  const definitionsOf = (name) => {
    if (!definitions) {
      definitions = new Map();
      for (const file of sources) for (const fn of facts(file)?.defined || []) push(definitions, fn, file.rel);
    }
    return definitions.get(name) || [];
  };
  const collect = (cache, dir, field) => {
    if (!cache.has(dir)) {
      const names = new Set();
      for (const file of filesUnder(dir)) {
        const own = file.isHeader ? null : facts(file);
        // 本文件的静态函数和宏不会链接到别处的同名函数。
        const local = field === 'called' ? name => own.locals.has(name) || own.macros.has(name) : () => false;
        for (const name of own?.[field] || []) if (!ENTRY.has(name) && !local(name)) names.add(name);
      }
      cache.set(dir, names);
    }
    return cache.get(dir);
  };
  const publicNames = dir => collect(namesIn, dir, 'defined');
  /** 某个目录直接调用只在另一取值里定义的函数，说明两者会链接在一起，是模块而不是变体。 */
  const crossReferences = (parent, values) => {
    const names = new Set(), members = new Set(values);
    const valueOf = rel => (rel.startsWith(parent) ? rel.slice(parent.length, rel.indexOf('/', parent.length)) : null);
    for (const value of values) for (const name of collect(callsIn, pathOf(parent, value), 'called')) {
      const owners = definitionsOf(name);
      if (owners.length && !names.has(name) && owners.every((rel) => { const owner = valueOf(rel); return owner !== value && members.has(owner); })) names.add(name);
    }
    return names.size;
  };

  /** 两组目录之间，一方调用而只在另一方定义的函数有几个。有就多半会链接进同一个程序，不是同一层选择。 */
  const linked = (some, others) => {
    const inside = (rel, dirs) => dirs.some(dir => rel.startsWith(dir + '/')), names = new Set();
    for (const [from, to] of [[some, others], [others, some]]) for (const dir of from) for (const name of collect(callsIn, dir, 'called')) {
      const owners = definitionsOf(name);
      if (owners.length && owners.every(rel => inside(rel, to))) names.add(name);
    }
    return names.size;
  };

  const sites = [];
  const accept = (parent, values) => {
    const named = values.filter(value => !FALLBACK_DIR.test(value));
    if (named.length >= 2) sites.push({ parent, values: named });
  };
  for (const [parent, shared] of [...repeatedFiles(sources)].sort(([a], [b]) => byText(a, b))) {
    const links = [], conflicts = new Map();
    for (const owners of shared.values()) {
      const byName = new Map();
      for (const [value, file] of owners) {
        if (auxiliary(value + '/') || isCopyName(value)) continue;
        for (const name of facts(file)?.defined || []) if (!ENTRY.has(name)) push(byName, name, value);
      }
      for (const [name, values] of byName) for (let i = 1; i < values.length; i++) {
        links.push([values[0], values[i]]);
        addTo(conflicts, values[0], name);
        addTo(conflicts, values[i], name);
      }
    }
    if (!links.length) continue;
    for (const values of connect(links)) {
      const names = new Set(values.flatMap(value => [...conflicts.get(value)]));
      // 静态库可以容忍个别重名函数，占比很小或彼此调用时仍按普通模块处理。
      const smallest = Math.min(...values.map(value => publicNames(pathOf(parent, value)).size));
      if (names.size * 20 < smallest || crossReferences(parent, values) >= names.size) continue;
      // 目录结构略有出入的同级车型：重复同样的文件或定义同样的函数，又与已有取值互不调用。
      const known = [...values];
      const inside = (rel, value) => rel.startsWith(pathOf(parent, value) + '/');
      const rests = new Set(values.flatMap(value => filesUnder(pathOf(parent, value)).map(({ rel }) => rel.slice(pathOf(parent, value).length))));
      for (const name of childDirs(parent)) {
        if (known.includes(name) || notVehicle(name)) continue;
        const dir = pathOf(parent, name);
        // FS/calc/lim.c 被 FS/X3-6/calc/lim.c 顶替：calc 是公共部分的子目录，不是又一个车型。
        if (filesUnder(dir).some(({ rel }) => values.some(value => present.has(`${pathOf(parent, value)}/${rel.slice(parent.length)}`)))) continue;
        const repeats = filesUnder(dir).some(({ rel }) => rests.has(rel.slice(dir.length))) ||
          [...publicNames(dir)].some(fn => definitionsOf(fn).some(rel => values.some(value => inside(rel, value))));
        if (repeats && !crossReferences(parent, [...values, name])) known.push(name);
      }
      accept(parent, known.sort(byText));
    }
  }

  // 只放头文件的车型目录没有函数可比，改看同名宏是否取不同的值。
  if (headerOnly) for (const [parent, rests] of [...repeatedFiles(usable.filter(f => f.isHeader))].sort(([a], [b]) => byText(a, b))) {
    const links = [];
    const holdsOnlyHeaders = new Map();
    const eligible = (value) => {
      if (!holdsOnlyHeaders.has(value)) holdsOnlyHeaders.set(value, !notVehicle(value) &&
        filesUnder(pathOf(parent, value)).every(f => f.isHeader));
      return holdsOnlyHeaders.get(value);
    };
    for (const owners of rests.values()) {
      const values = [...owners].filter(([value]) => eligible(value));
      for (let i = 1; i < values.length; i++) {
        const a = facts(values[0][1])?.macros, b = facts(values[i][1])?.macros;
        if (!a || !b) continue;
        const valued = [...a.keys()].filter(name => a.get(name) && b.get(name));
        const differ = valued.filter(name => a.get(name) !== b.get(name));
        // 只有一个宏时说服力不够，除非目录名本身就像一套代号（inc_363、inc_281）。
        const named = () => { const [x, y] = [values[0][0], values[i][0]].map(codeOf); return x && y && similarCodes(x, y); };
        if (differ.length && valued.length * 2 >= Math.min(a.size, b.size) && (valued.length >= 2 || named())) links.push([values[0][0], values[i][0]]);
      }
    }
    if (!links.length) continue;
    for (const values of connect(links)) {
      if (sites.some(site => site.parent === parent && site.values.some(value => values.includes(value)))) continue;
      // 各模块只包含自己那一份配置头时，这些目录会一起进程序。
      const own = values.map(value => value + '/');
      const separate = usable.some((file) => {
        const named = own.filter(value => [...facts(file)?.includes || []].some(target => ('/' + target.replace(/\\/g, '/')).includes('/' + value)));
        return named.length > 0 && named.length < own.length && !own.some(value => ('/' + file.rel).toLowerCase().includes('/' + value.toLowerCase()));
      });
      if (!separate) accept(parent, values);
    }
  }
  addReplacingSites(sites, { usable, headerOnly, facts, definitionsOf, publicNames, childDirs, linked });
  const cores = new Map(sites.flatMap(({ parent, values }) => valueNames(values).map((name, i) => [parent + values[i], plainName(name)])));
  const listed = defs.length ? listedVehicles(defs, sites, { detected: cores, usable, sourcesOnly: !headerOnly, facts, definitionsOf, crossReferences }) : null;
  const division = dimensionsOf(sites, usable, { facts, linked, numbered: rest => numberedDimensions(rest, facts), listed });
  if (!division) return listed && { dimensions: [], table: listed.table };
  return { ...division, ...(listed && { table: listed.table }) };
}

/**
 * 不必有几个车型并列也认得出的车型目录，补进 sites：
 * - 顶替：FS/X3-6/ctrl.c 与 FS/ctrl.c 定义同名外部函数，只会编译其中一份，哪怕全工程只有这一个车型目录；
 * - 文件名各不相同，但同级的 FS/X3-6、FS/X2-8-1 定义同样的外部函数；
 * - 写法与旁边已确认的车型相近、又与它们互不调用的目录，如只放了自己独有文件的 FS/X5-1。
 * 目录名像代号时一处就够；普通单词（arm、sport）和 can1 这类序号要在两个模块里都顶替公共文件才算，否则留给用户选。
 */
function addReplacingSites(sites, { usable, headerOnly, facts, definitionsOf, publicNames, childDirs, linked }) {
  const known = new Set(sites.flatMap(({ parent, values }) => values.map(value => parent + value)));
  const inKnown = dir => { for (let end = dir.length; end !== -1; end = dir.lastIndexOf('/', end - 1)) if (known.has(dir.slice(0, end))) return true; return false; };
  const baseOf = dir => dir.slice(dir.lastIndexOf('/') + 1), parentOf = dir => dir.slice(0, dir.lastIndexOf('/') + 1);
  const conflicts = ([own, common]) => {
    const a = facts(own), b = facts(common);
    if (!a || !b) return false;
    // 头文件的包含保护相同，或给同名宏另一个值，也说明只会取用一份。
    if (own.isHeader || common.isHeader) return headerOnly && [...a.macros?.keys() ?? []].some(name => b.macros?.has?.(name));
    return [...a.defined].some(name => !ENTRY.has(name) && b.defined.has(name));
  };
  const add = (dir) => {
    const parent = parentOf(dir), value = baseOf(dir), code = codeOf(value);
    const beside = sites.filter(site => site.parent === parent);
    // 同一模块里几个车型各自顶替不同的文件，仍是同一层选择。
    const site = beside.find(({ values }) => code && values.some(other => codeOf(other) && similarCodes(codeOf(other), code))) ??
      (beside.length === 1 && beside[0].lone && !!beside[0].values.some(codeOf) === !!code ? beside[0] : null);
    if (site) site.values = [...site.values, value].sort(byText);
    else sites.push({ parent, values: [value], lone: true });
    known.add(dir);
  };

  const replacing = [...replacingFiles(usable)].filter(([dir]) => !notVehicle(baseOf(dir)) && !isGenericName(nameKey(baseOf(dir))))
    .sort(([a], [b]) => a.split('/').length - b.split('/').length || byText(a, b));
  const plain = new Map(), overlays = new Set();
  for (const [dir, pairs] of replacing) {
    const inside = inKnown(dir);
    if ((inside && !known.has(dir)) || !pairs.some(conflicts)) continue;
    overlays.add(dir);
    if (inside) continue;
    if (codeOf(baseOf(dir))) add(dir);
    else push(plain, nameKey(baseOf(dir)), dir);
  }
  const confirmed = new Set([...known].map(dir => nameKey(baseOf(dir))));
  for (const [name, dirs] of plain) if (dirs.length > 1 || confirmed.has(name)) for (const dir of dirs) if (!inKnown(dir)) add(dir);

  // 同级目录定义同样的外部函数，文件名各不相同。
  const coded = new Map();
  for (const { rel } of usable) for (let start = 0, end = rel.indexOf('/'); end !== -1; start = end + 1, end = rel.indexOf('/', start)) {
    const value = rel.slice(start, end);
    if (codeOf(value) && !notVehicle(value)) addTo(coded, rel.slice(0, start), value);
  }
  for (const [parent, names] of [...coded].sort(([a], [b]) => byText(a, b))) {
    const free = [...names].sort(byText).filter(value => !inKnown(parent + value));
    if (names.size < 2 || !free.length) continue;
    const owners = new Map();
    for (const value of free) for (const name of publicNames(parent + value)) push(owners, name, value);
    const pairs = [...owners.values()].flatMap(values => values.slice(1).map(value => [values[0], value]));
    for (const values of pairs.length ? connect(pairs) : []) {
      const shared = [...owners.values()].filter(list => list.length > 1 && values.includes(list[0])).length;
      const smallest = Math.min(...values.map(value => publicNames(parent + value).size));
      if (shared * 4 < smallest || values.some((value, i) => values.slice(i + 1).some(other => linked([parent + value], [parent + other]) >= shared))) continue;
      const beside = sites.find(site => site.parent === parent && site.values.some(value => similarCodes(codeOf(value), codeOf(values[0]))));
      if (beside) beside.values = [...beside.values, ...values].sort(byText);
      else sites.push({ parent, values });
      for (const value of values) known.add(parent + value);
    }
  }

  // 写法相近的邻居，和别处写法完全一致的单个目录。
  const vehicles = () => [...known].filter(dir => codeOf(baseOf(dir)));
  for (const site of sites) {
    const codes = site.values.map(codeOf).filter(Boolean);
    for (const value of codes.length ? childDirs(site.parent) : []) {
      const dir = site.parent + value, code = codeOf(value);
      if (notVehicle(value) || inKnown(dir) || !codes.some(other => sameLetters(value, other) || (code && codes.length > 1 && similarCodes(other, code)))) continue;
      if (linked([dir], site.values.map(other => site.parent + other))) continue;
      site.values = [...site.values, value].sort(byText);
      known.add(dir);
    }
  }
  const styles = [...new Set(vehicles().map(dir => codeOf(baseOf(dir))))];
  if (styles.length) for (const [parent, names] of coded) for (const value of names) {
    const dir = parent + value, code = codeOf(value);
    if (inKnown(dir) || styles.includes(code) || !styles.some(other => sameStyle(other, code))) continue;
    if ([...known].some(other => other.startsWith(dir + '/')) || linked([dir], vehicles())) continue;
    sites.push({ parent, values: [value], lone: true });
    known.add(dir);
  }
  for (const site of sites) site.overlay = site.values.some(value => overlays.has(site.parent + value));
}

/** 路径里的代号，从外到内；at 是到这一段为止的路径，文件名不含扩展名。 */
function codesIn(rel) {
  const found = [];
  for (let start = 0, end = 0; end < rel.length; start = end + 1) {
    end = rel.indexOf('/', start);
    const segment = end === -1 ? rel.slice(start).replace(/\.[^.]*$/, '') : rel.slice(start, end);
    if (end === -1) end = rel.length;
    const hit = codeIn(segment);
    if (hit) found.push({ ...hit, at: rel.slice(0, end) });
  }
  return found;
}

/**
 * 车型号只写在文件名里（shift_363.c、shift_281.c），或者各车型的目录不在一处、文件各有各的名字：没有重复的相对文件可比，
 * 判据仍是链接规则——代号不同的文件定义同名外部函数，就不会进同一个程序。
 * 只有一个文件的代号（crc16.c、crc32.c）多半是二选一的实现，不当成车型，由链接时逐个列出。
 */
function numberedDimensions(files, facts) {
  const shapes = new Map(); // 写法（字母个数，纯数字看位数）→ 代号 → 源文件
  const codes = new Map(files.map(file => [file.rel, codesIn(file.rel)]));
  const shapeOf = code => /^\p{L}*/u.exec(code)[0].length || `#${code.length}`;
  const sources = files.filter(file => !file.isHeader && codes.get(file.rel).length);
  // 每个带代号的文件都有的代号（整个工程放在 TCU2024 里）什么也区分不了。
  const everywhere = new Set(sources.length ? codes.get(sources[0].rel).map(({ code }) => code) : []);
  for (const { rel } of sources) for (const code of everywhere) if (!codes.get(rel).some(item => item.code === code)) everywhere.delete(code);
  const codeAt = (rel, shape) => codes.get(rel).find(({ code }) => shapeOf(code) === shape && !everywhere.has(code));
  for (const file of sources) for (const shape of new Set(codes.get(file.rel).map(({ code }) => shapeOf(code)))) {
    const found = codeAt(file.rel, shape);
    if (!found) continue;
    if (!shapes.has(shape)) shapes.set(shape, new Map());
    push(shapes.get(shape), found.code, file);
  }
  const dimensions = [];
  for (const [shape, byCode] of [...shapes].sort(([a], [b]) => byText(String(a), String(b)))) {
    if ([...byCode.values()].filter(list => list.length > 1).length < 2) continue;
    const defined = new Map([...byCode].map(([code, list]) => [code, new Set(list.flatMap(file => [...facts(file)?.defined || []]).filter(name => !ENTRY.has(name)))]));
    const owners = new Map();
    for (const [code, names] of defined) for (const name of names) push(owners, name, code);
    const links = [...owners.values()].flatMap(values => values.slice(1).map(value => [values[0], value]));
    for (const values of links.length ? connect(links) : []) {
      if (values.filter(value => byCode.get(value).length > 1).length < 2) continue;
      const shared = values.flatMap(value => [...defined.get(value)]).filter((name, i, all) => owners.get(name).length > 1 && all.indexOf(name) === i);
      if (shared.length * 4 < Math.min(...values.map(value => defined.get(value).size))) continue;
      // 直接调用只在另一代号里定义的函数，说明会一起链接，是模块编号而不是车型。
      const crossing = new Set(values.flatMap(value => byCode.get(value).flatMap(file => [...facts(file)?.called || []])
        .filter(name => owners.has(name) && !owners.get(name).includes(value))));
      if (crossing.size >= shared.length) continue;
      const names = [...values].sort(byText), entries = new Map(), labels = new Map();
      for (const { rel } of files) {
        const found = codeAt(rel, shape), at = found ? names.indexOf(found.code) : -1;
        if (at < 0) continue;
        entries.set(found.at, at);
        if (!labels.has(at) || byText(found.text, labels.get(at)) < 0) labels.set(at, found.text);
      }
      dimensions.push({ name: '', values: names.map((_, at) => labels.get(at)), entries: [...entries].sort(([a], [b]) => byText(a, b)) });
    }
  }
  return dimensions;
}

/** 路径或它的某一级上层在 entries 里。 */
function within(rel, entries) {
  if (entries.has(rel)) return true;
  for (let end = rel.indexOf('/'); end !== -1; end = rel.indexOf('/', end + 1)) if (entries.has(rel.slice(0, end))) return true;
  return false;
}

function dimensionsOf(sites, files, { facts, linked, numbered, listed }) {
  for (const site of sites) {
    site.names = valueNames(site.values).map((name, i) => listed?.names.get(site.parent + site.values[i]) ?? name);
    // 表里列出的车型不论在哪里都属于同一维度，名字不必重复出现。
    site.listed = site.values.some(value => listed?.names.has(site.parent + value) || listed?.shared.has(site.parent + value));
    // 同一行其他列对上的目录（rom/F21_555）不用来给车型和维度取名。
    site.follows = site.values.some(value => listed?.followers.has(site.parent + value));
  }
  // 同名取值属于同一维度；套在某个取值目录里的同名目录是另一层选择，不合并。
  const nested = (a, b) => a.values.some(value => (b.parent).startsWith(a.parent + value + '/'));
  // 各模块里的车型可以完全不同（FS 只有 X3-6，GR 只有 363）：都用整份文件顶替公共文件，或者写法相近，又互不调用的也是同一维度。
  const dirsOf = list => list.flatMap(({ parent, values }) => values.map(value => parent + value));
  const alike = (group, site) => {
    const own = site.names.map(codeOf), others = group.flatMap(other => other.names.map(codeOf));
    if (![...own, ...others].every(Boolean)) return false;
    const overlay = site.overlay && group.some(other => other.overlay);
    if (overlay && own.every(code => others.some(other => sameClass(code, other)))) return true;
    return (overlay || own.every(code => others.some(other => similarCodes(code, other)))) && !linked(dirsOf(group), dirsOf([site]));
  };
  const groups = [];
  for (const site of sites) {
    const joined = groups.filter(group => !group.some(other => nested(other, site) || nested(site, other)) &&
      (group.some(other => (other.listed && site.listed) || other.names.some(name => site.names.includes(name))) || alike(group, site)));
    const merged = [...joined.flat(), site];
    for (const group of joined) groups.splice(groups.indexOf(group), 1);
    groups.push(merged);
  }

  const ordered = directoriesOf(files);
  const usedIds = new Set(), usedLabels = new Set();
  const dimensions = groups.map((group) => {
    const labels = new Map(); // 归一化名 → 显示名，优先没有前后缀的原目录名；源码自己认出的在先，加上机种表后取值不改名
    const bySource = (site, i) => !listed || listed.detected.has(site.parent + site.values[i]);
    for (const known of [true, false]) for (const follows of [false, true]) for (const plain of [true, false]) for (const site of group) if (site.follows === follows) site.names.forEach((name, i) => {
      if (bySource(site, i) === known && (nameKey(site.values[i]) === name) === plain && !labels.has(name)) labels.set(name, site.values[i]);
    });
    const names = [...labels.keys()].sort((a, b) => byText(labels.get(a), labels.get(b)) || byText(a, b));
    const index = new Map(names.map((name, i) => [name, i]));
    // 机种表里的写法可能与目录不同（X36 对 X3-6），目录自己的写法另记一份。
    const alias = new Map(names.map(name => [name, name]));
    for (const site of group) site.values.forEach((value, i) => { for (const key of [nameKey(value), codeOf(value)]) if (key && !alias.has(key)) alias.set(key, site.names[i]); });
    const entries = new Map();
    for (const { parent, values, names: own } of group) values.forEach((value, i) => entries.set(parent + value, index.get(own[i])));

    // 其他位置的同名目录（可带前后缀，如 cal_z144）：至少两个取值并列，或名字足够独特（出现处以变体目录为主、或带数字）。
    const elsewhere = new Map();
    for (const dir of ordered) {
      const slash = dir.lastIndexOf('/'), base = dir.slice(slash + 1), own = nameKey(base);
      if (entries.has(dir) || auxiliary(base + '/') || isCopyName(base)) continue;
      const parts = alias.has(own) ? [own] : alias.has(codeOf(base)) ? [codeOf(base)] : own.split('_').filter(part => alias.has(part));
      // 其余的词带数字时是另一个名字：X3-6-2 不是 X3-6，Z144_hw2 也不只是 Z144。
      if (parts.length !== 1 || /\d/.test(own.replace(parts[0], ''))) continue;
      push(elsewhere, dir.slice(0, slash + 1) + own.replace(parts[0], '*'), [dir, alias.get(parts[0])]);
    }
    // 整个工程放在以某个车型命名的目录里：它装着各个车型，自己不是其中之一。
    const found = [...entries], holdsSeveral = dir => new Set(found.filter(([inner]) => inner.startsWith(dir + '/')).map(([, i]) => i)).size > 1;
    const seen = Map.groupBy(group.flatMap(site => site.names), name => name);
    const lone = Map.groupBy([...elsewhere.values()].filter(list => list.length === 1).flat(), ([, name]) => name);
    // 只写在机种表里的纯数字名字在别处多半另有含义（lib/fir/333），不算独特；源码自己认出的照没有表时处理。
    const confirmed = new Set(group.flatMap(({ parent, values, names: own }) => own.filter((_, i) => bySource({ parent, values }, i))));
    const distinctive = name => (/\D/.test(name) || confirmed.has(name)) &&
      (/\d/.test(name) || lone.get(name).length <= (seen.get(name)?.length || 0));
    for (const list of elsewhere.values()) for (const [dir, name] of list) {
      if (list.length > 1 || (distinctive(name) && !holdsSeveral(dir))) entries.set(dir, index.get(name));
    }
    for (const dir of [...entries.keys()]) {
      for (let end = dir.indexOf('/'); end !== -1; end = dir.indexOf('/', end + 1)) if (entries.has(dir.slice(0, end))) { entries.delete(dir); break; }
    }
    // 公共目录里按车型分开的文件（cal.c、cal_z144.c、cal_z155.c）：彼此定义同名外部函数，或是同一份头文件的几种写法才算；
    // run_z144.c、run_z155.c 各有各的函数，会一起编译。
    const named = new Map();
    for (const file of files) {
      if (within(file.rel, entries)) continue;
      const slash = file.rel.lastIndexOf('/'), dot = file.rel.lastIndexOf('.'), stem = file.rel.slice(slash + 1, dot), hit = codeIn(stem), name = alias.get(hit?.code);
      push(named, `${file.rel.slice(0, slash + 1)}\0${name ? hit.rest : nameKey(stem)}\0${file.rel.slice(dot)}`, [file, name]);
    }
    for (const list of named.values()) if (list.length > 1 && list.some(([, name]) => name)) {
      const symbolsOf = ([file]) => { const own = facts(file); return [...(file.isHeader ? own?.macros?.keys() : own?.defined) ?? []].filter(name => !ENTRY.has(name)); };
      const owners = new Map(list.map(item => [item, new Set(symbolsOf(item))]));
      for (const [item, own] of owners) if (item[1] && [...owners].some(([other, theirs]) => other !== item && [...own].some(name => theirs.has(name)))) entries.set(item[0].rel, index.get(item[1]));
    }
    // 维度 id 是存档里的键，源码自己给得出名字时不因机种表补充的目录而改变。
    const own = group.filter(({ follows }) => !follows), known = own.filter(site => site.values.some((_, i) => bySource(site, i)));
    const parents = new Set((known.length ? known : own).map(({ parent }) => parent.slice(0, -1).split('/').at(-1)));
    const name = parents.size === 1 ? [...parents][0] : '';
    return { name, values: names.map(n => labels.get(n)), entries: [...entries].sort(([a], [b]) => byText(a, b)) };
  });
  const covered = new Set(dimensions.flatMap(({ entries }) => entries.map(([at]) => at)));
  dimensions.push(...numbered(files.filter(({ rel }) => !within(rel, covered))));
  if (!dimensions.length) return null;
  // 涉及文件最多的维度在前，多半就是车型；标签和界面都按这个次序。
  for (const dimension of dimensions) {
    const at = new Set(dimension.entries.map(([path]) => path));
    dimension.weight = files.filter(({ rel }) => within(rel, at)).length;
  }
  dimensions.sort((a, b) => b.weight - a.weight || byText(a.name, b.name) || byText(a.values.join('\0'), b.values.join('\0')));

  let worlds = 1;
  const kept = [];
  // 组合数只在识别出十几个互不相关的维度时才会超限，保留覆盖目录最多的那些。
  for (const dimension of [...dimensions].sort((a, b) => b.entries.length - a.entries.length)) {
    if (worlds * (dimension.values.length + 1) > MAX_WORLDS) continue;
    worlds *= dimension.values.length + 1;
    kept.push(dimension);
  }
  for (const dimension of kept.sort((a, b) => dimensions.indexOf(a) - dimensions.indexOf(b))) {
    const base = dimension.name || 'variant';
    let id = base;
    for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`;
    usedIds.add(id);
    dimension.id = id;
    dimension.values = dimension.values.map((value) => {
      let label = value;
      for (let n = 0; usedLabels.has(label); n++) label = `${id}:${value}${n ? '-' + n : ''}`;
      usedLabels.add(label);
      return label;
    });
  }
  return { dimensions: kept.map(({ id, name, values, entries }) => ({ id, name, values, entries })) };
}

// ---------------- 世界集合 ----------------

/** 「其余车型」：没有自己目录的车型，只由公共文件构成。界面按语言另行显示，见 web/lib/variants.js。 */
export const REST = '其余车型';
const restOf = ({ id }, i) => (i ? `${REST}:${id}` : REST);

const NONE = Object.freeze({
  none: true, dimensions: [], all: 1n, rests: [], commonsOf: () => [], replacedBy: () => [], overlayOf: () => [],
  tag: () => '', family: file => file, mask: () => 1n, keys: () => [], maskOf: () => 1n, select: () => 1n, size: () => 0,
});
const indexes = new WeakMap();

/** 把识别结果变成按文件、按标签查询世界集合的索引。没有变体时所有集合恒为 1n，调用方无须分支。 */
export function variantIndex(variants) {
  if (!variants?.dimensions?.length) return NONE;
  // 顶替关系是这份划分的一部分，有它时以它为准，见 settleDivision。
  const { replaced, dimensions: given } = variants, identity = replaced ?? given;
  if (indexes.has(identity)) return indexes.get(identity);
  // 每个维度的最后一个取值是「其余」：哪个目录都不参与。
  const dimensions = given, rests = given.map(restOf), options = given.map(({ values }, i) => [...values, rests[i]]);
  const count = options.reduce((n, { length }) => n * length, 1);
  const all = (1n << BigInt(count)) - 1n;
  const labels = new Map(), entries = new Map();
  let stride = 1;
  dimensions.forEach(({ entries: dirs }, d) => {
    const values = options[d], masks = values.map(() => 0n);
    for (let world = 0; world < count; world++) masks[Math.floor(world / stride) % values.length] |= 1n << BigInt(world);
    values.forEach((label, i) => labels.set(label, { d, mask: masks[i] }));
    for (const [dir, i] of dirs) push(entries, dir, { d, dir, label: values[i], mask: masks[i] });
    stride *= values.length;
  });

  const byFile = new Map(), byDir = new Map(), byKey = new Map(), byMask = new Map();
  const locate = (file) => {
    let place = byFile.get(file);
    // 只有车型写在文件名里的文件才逐个登记，其余看目录。
    if (!place) byFile.set(file, place = entries.has(file) ? placeOf(file) : locateDir(file.slice(0, Math.max(0, file.lastIndexOf('/')))));
    return place;
  };
  /** 文件存在于哪些世界：自己的车型，减去有另一份文件顶替它的车型。 */
  const owners = new Map((replaced ?? []).map(([common, ...own]) => [common, own])), live = new Map();
  const maskOfFile = (file) => {
    if (!owners.size || !owners.has(file)) return locate(file).mask;
    if (!live.has(file)) live.set(file, owners.get(file).reduce((mask, own) => mask & ~locate(own).mask, locate(file).mask));
    return live.get(file);
  };
  const locateDir = (dir) => {
    if (!byDir.has(dir)) byDir.set(dir, placeOf(dir));
    return byDir.get(dir);
  };
  const placeOf = (path) => {
    const found = [];
    for (let end = path.indexOf('/'); ; end = path.indexOf('/', end + 1)) {
      for (const hit of entries.get(end === -1 ? path : path.slice(0, end)) || []) found[hit.d] ??= hit;
      if (end === -1) break;
    }
    if (!found.length) return { tag: '', mask: all, size: 0, family: path, at: [] };
    const hits = found.filter(Boolean), segments = path.split('/');
    for (const hit of hits) segments[hit.dir.split('/').length - 1] = '*';
    return { tag: hits.map(hit => hit.label).join('/'), mask: hits.reduce((mask, hit) => mask & hit.mask, all), size: hits.length,
      family: segments.join('/'), at: hits.map(hit => hit.dir.split('/').length - 1) };
  };
  const maskOfKey = (key) => {
    if (!byKey.has(key)) {
      let mask = all;
      // 目录名不含斜杠，多维标签以斜杠连接。
      for (const label of String(key).split('/')) mask &= labels.get(label)?.mask ?? 0n;
      byKey.set(key, mask);
    }
    return byKey.get(key);
  };
  const keys = (mask) => {
    if (mask === all) return [];
    if (byMask.has(mask)) return byMask.get(mask);
    let rows = [];
    for (let world = 0; world < count; world++) if (mask >> BigInt(world) & 1n) {
      let rest = world;
      rows.push(options.map((values) => { const i = rest % values.length; rest = Math.floor(rest / values.length); return i; }));
    }
    // 与某个维度无关的集合不提那个维度。
    options.forEach((values, d) => {
      const others = Map.groupBy(rows, row => row.map((v, i) => (i === d ? '' : v)).join());
      if ([...others.values()].every(list => list.length === values.length)) {
        rows = [...others.values()].map(([row]) => row.map((v, i) => (i === d ? null : v)));
      }
    });
    const order = row => row.map((v, d) => (v === null ? '' : v === options[d].length - 1 ? '\uffff' : options[d][v])).join('/');
    // 「其余车型」排在具体车型之后。
    const result = [...new Set([...rows].sort((a, b) => byText(order(a), order(b))).map(row => row.map((v, d) => (v === null ? null : options[d][v])).filter(v => v !== null).join('/')))];
    byMask.set(mask, result);
    return result;
  };
  const index = {
    none: false, dimensions, all, keys,
    /** 各维度「其余」的标签，与 dimensions 同序。 */
    rests,
    /** 顶替这个公共文件的各份文件。 */
    replacedBy: file => owners.get(file) ?? [],
    /** 在给定世界里最靠前的那一个，哪些公共文件由哪一份顶替：[[公共文件, 自己的文件]]。 */
    overlayOf: worlds => [...owners].flatMap(([common, own]) => { const hit = own.find(file => maskOfFile(file) & worlds & -worlds); return hit ? [[common, hit]] : []; }),
    /** 车型目录里的文件顶替哪些公共路径：去掉车型那一级目录；套了几层时少去掉几级的也算。 */
    commonsOf: (file) => {
      const { at } = locate(file), segments = file.split('/').map((segment, i) => ({ segment, i })), found = [];
      if (entries.has(file)) return found;
      for (let pick = 1; pick < 1 << at.length; pick++) found.push(segments.filter(({ i }) => !at.some((level, n) => level === i && pick >> n & 1)).map(({ segment }) => segment).join('/'));
      return found;
    },
    /** 文件所在的变体，如 "Z144" 或 "Z144/hw1"；公共代码为空串。 */
    tag: file => locate(file || '').tag,
    /** 把车型目录换成 * 的路径，各车型的同一份文件得到同一个值。 */
    family: file => (entries.has(file) ? locate(file).family : `${locate(file || '').family}/${(file || '').slice((file || '').lastIndexOf('/') + 1)}`),
    mask: file => maskOfFile(file || ''),
    size: file => locate(file || '').size,
    maskOf: list => (list?.length ? list.reduce((mask, key) => mask | maskOfKey(key), 0n) : all),
    /** 界面选择 { 维度 id: 取值 }；过期的选择忽略。 */
    select: active => options.reduce((mask, values, d) => {
      const value = activeValue(dimensions[d], values, active);
      return value === null ? mask : mask & labels.get(value).mask;
    }, all),
  };
  indexes.set(identity, index);
  return index;
}

/** 界面在一个维度上的选择。车型目录增减会让维度改名，这时按取值找回原来的选择，不悄悄变回全部。 */
export function activeValue({ id }, values, active) {
  if (values.includes(active?.[id])) return active[id];
  return Object.values(active ?? {}).find(value => values.includes(value)) ?? null;
}

export const variantsOf = model => model?._index?.variants ?? variantIndex(model?.variants);

/** 节点存在于哪些世界。个别公共函数整体处在车型条件编译里，另记在 variants 上。 */
export const nodeWorlds = (space, node) => (space.none || !node ? space.all
  : space.mask(node.file) & space.maskOf(node.variants));

/** 沿一条边走一步后仍然可能的世界，node 是走到的那一端；0n 表示这条边在当前构建里不存在。 */
export const stepWorlds = (space, worlds, edge, node) => (space.none ? 1n : worlds & space.maskOf(edge.variants) & nodeWorlds(space, node));

/**
 * 一条标着 absent 的边值得说明哪些车型没有定义；不值得说时为 null，空数组表示调用者所在的车型都没有。
 * 几个车型各有各的实现、只差「其余车型」时，逐处说明只是噪音，正在看的就是它时才说。
 */
export function tellAbsent(space, edge, chosen = space.all) {
  const worlds = edge.absent ? space.maskOf(edge.variants) & chosen : 0n;
  if (!worlds) return null;
  if (chosen === space.all && space.dimensions.every(({ values }) => values.length > 1) && !(worlds & ~space.maskOf(space.rests))) return null;
  return space.keys(worlds);
}

/** 图遍历用的已访问记录：同一节点只为新增的世界再走一次，返回 0n 表示不必或不能前往。 */
export function variantWalk(model) {
  const space = variantsOf(model), { byId } = model._index, reached = new Map();
  const enter = (id, worlds) => {
    const fresh = worlds & ~(reached.get(id) || 0n);
    if (fresh) reached.set(id, (reached.get(id) || 0n) | fresh);
    return fresh;
  };
  return {
    start: (id, worlds) => enter(id, nodeWorlds(space, byId.get(id)) & (worlds ?? space.all)),
    step: (worlds, edge, id) => stepWorlds(space, worlds, edge, byId.get(id)),
    next: (worlds, edge, id) => enter(id, stepWorlds(space, worlds, edge, byId.get(id))),
  };
}

/** 把世界按若干集合细分，每一份对每个集合要么全在内、要么全在外。 */
export function splitWorlds(worlds, masks) {
  let parts = [worlds];
  for (const mask of masks) parts = parts.flatMap(part => [part & mask, part & ~mask].filter(Boolean));
  return parts;
}

/** 这条边是同一处调用的几个候选之一：各车型各有实现，或看不出会链接哪一份同名定义。 */
export const isAlternative = edge => Boolean(edge.variants || edge.ambiguous);

/** 导出和命令行里一条调用的说明：这里有没有定义、说不说得准是哪一份、凭什么选定。没有疑问时为空。 */
export function callNote({ absent, ambiguous, setAside }) {
  if (absent) return '这些车型没有定义';
  if (ambiguous) return '同名定义不止一份，不确定是哪一份';
  return setAside ? `${{ weak: '顶替了弱定义', code: '按编号选定，另有同名定义', near: '按目录远近选定，另有同名定义' }[setAside.by]} ${setAside.count} 份` : '';
}

/** 调用次数。同一处调用的几个候选只算一次。 */
export function countCalls(edges) {
  const sites = new Set();
  let count = 0;
  for (const edge of edges) {
    if (!isAlternative(edge)) count++;
    else if (!sites.has(edge.siteId)) { sites.add(edge.siteId); count++; }
  }
  return count;
}

/** 统计扇入扇出时的身份：各车型的同名函数，连同被它顶替的公共函数、没有定义时的外部名字，是同一个函数的几份实现。 */
export const relationKey = (space, node, id) => {
  if (space.none) return id;
  if (id.startsWith('ext::')) return `fn~${id.slice(5)}`;
  return node && (space.size(node.file) || space.mask(node.file) !== space.all) ? `${node.kind === 'var' ? 'var' : 'fn'}~${node.name}` : id;
};

/** 同名候选能否视为一个符号在不同变体里的实现。 */
export function exclusive(space, nodes) {
  let taken = 0n;
  return nodes.every((node) => {
    const worlds = nodeWorlds(space, node), free = !(taken & worlds);
    taken |= worlds;
    return free;
  });
}

/** 按名字登记（任务、调度表）时的目标：本文件优先，其次同一构建里可链接的外部定义，车型自带的先于公共缺省的；仍有歧义的车型不猜。 */
export function linkTargets(space, candidates, file) {
  const local = candidates.filter(fn => fn.file === file);
  if (local.length) return local.length === 1 ? local : [];
  let visible = candidates.filter(fn => !fn.isStatic);
  if (space.none) return visible.length < 2 ? visible : [];
  // 桩和备份不与产品代码相争。
  const product = visible.filter(fn => !isSpareFile(fn.file));
  if (product.length) visible = product;
  const chosen = new Set();
  for (const part of splitWorlds(space.mask(file), new Set(visible.map(fn => nodeWorlds(space, fn))))) {
    const present = visible.filter(fn => nodeWorlds(space, fn) & part), depth = Math.max(...present.map(fn => space.size(fn.file)));
    const best = present.filter(fn => space.size(fn.file) === depth);
    if (best.length === 1) chosen.add(best[0]);
  }
  return visible.filter(fn => chosen.has(fn));
}

// ---------------- 变量 ----------------

/** 外部变量按所在变体各算一个对象；公共代码里的保持 var::名字。 */
export const variableId = (space, { name, file, isStatic }) => {
  if (isStatic) return `var::${file}::${name}`;
  const tag = space.tag(file);
  return tag ? `var::@${tag}::${name}` : `var::${name}`;
};

/**
 * 同名声明归并后的变量表。extern 只是声明：已有定义覆盖到的变体不再单列，
 * 各车型都只有声明时仍各算各的，避免经同一个节点把两个车型的读写连起来。
 */
export function linkVariables(list, space) {
  const byName = Map.groupBy(list, v => v.name);
  // spare：别的车型有定义、个别车型只有声明。只有那个车型真的访问它时才值得占一个节点。
  const dropped = new Set(), spare = new Set();
  if (!space.none) for (const group of byName.values()) {
    const shared = group.filter(v => !v.isStatic);
    if (shared.length < 2) continue;
    const defined = shared.filter(v => !v.isExtern);
    const covering = defined.length ? defined : shared.filter(v => !space.size(v.file));
    const covered = covering.reduce((mask, v) => mask | space.mask(v.file), 0n);
    for (const v of shared) if (v.isExtern && !covering.includes(v)) (space.mask(v.file) & ~covered ? spare : dropped).add(v);
  }
  const kept = list.filter(v => !dropped.has(v));
  const cache = new Map();
  /** 某个文件里提到这个名字时可能指向的外部变量，每个变体至多一个。 */
  const externals = (name, file) => {
    const worlds = space.mask(file), key = `${worlds}\0${name}`;
    if (!cache.has(key)) {
      const shared = (byName.get(name) || []).filter(v => !v.isStatic && !dropped.has(v) && (space.mask(v.file) & worlds));
      const defined = shared.filter(v => !v.isExtern);
      const found = [];
      let open = worlds;
      for (const v of (defined.length ? defined : shared).sort((a, b) => space.size(b.file) - space.size(a.file))) {
        if (!(space.mask(v.file) & open)) continue;
        found.push(v);
        open &= ~space.mask(v.file);
      }
      cache.set(key, found);
    }
    return cache.get(key);
  };
  return { list: kept, byName, externals, spare };
}

// ---------------- 选定车型的视图 ----------------

const projections = new WeakMap();

/** 只留下所选变体里存在的函数与关系。模型本身不变，切换不需要重新解析。 */
export function projectModel(model, worlds, rebuildIndex) {
  const space = variantsOf(model);
  if (space.none || worlds === space.all) return model;
  if (!projections.has(model)) projections.set(model, new Map());
  const cache = projections.get(model);
  const cached = cache.get(worlds);
  if (cached && cached.index === model._index && cached.df === model._df) return cached.projected;
  const keep = node => (nodeWorlds(space, node) & worlds) !== 0n;
  const applies = edge => (space.maskOf(edge.variants) & worlds) !== 0n;
  const functions = model.functions.filter(keep), headerSymbols = (model.headerSymbols || []).filter(keep);
  const variables = (model.variables || []).filter(keep);
  const ids = new Set([...functions, ...headerSymbols, ...variables, ...(model.externals || [])].map(node => node.id));
  const live = edge => ids.has(edge.from) && ids.has(edge.to) && applies(edge);
  const projected = rebuildIndex({ ...model, functions, headerSymbols, variables,
    edges: model.edges.filter(live), headerEdges: (model.headerEdges || []).filter(live),
    macros: model.macros?.filter(keep), fnptrTables: model.fnptrTables?.filter(keep), indirectCalls: model.indirectCalls?.filter(keep) });
  cache.set(worlds, { index: model._index, df: model._df, projected });
  return projected;
}

// ---------------- 显示 ----------------

const tail = (file, n) => file.split('/').slice(-n).join('/');

const LABEL_COLUMNS = 3;
/** 机种表里的一行写成一句话：名字在前，再取前几列。 */
const rowLabel = ({ name, cells }, column, span) => [name, ...cells.toSpliced(column, span).slice(0, LABEL_COLUMNS)].join(' · ');

/** 把机种表并进车型清单：次序照文件，多行写同一车型时合成一项；一个车型有几个互斥目录时，每一项都带上它的行。 */
function withTable(dimension, { file, section, column, span = 1, rows }) {
  const at = new Map(dimension.values.flatMap(item => item.directories.map(dir => [dir, item])));
  // 几个互斥目录共用一行时，说明里要有目录名才分得开。
  const describe = group => ({ evidence: 'table', label: (group[0].directories ? `${group[0].item.value} · ` : '') + rowLabel(group[0], column, span), rows: group.map(({ cells }) => cells.join('  ')) });
  const own = Map.groupBy(rows.flatMap(row => [...new Set((row.directories ?? [row.directory]).map(dir => at.get(dir)))].filter(Boolean).map(item => ({ ...row, item }))), row => row.item);
  if (!own.size) return dimension;
  return { ...dimension, source: { file, section, rows: rows.length },
    values: [...[...own].map(([item, group]) => ({ ...item, ...describe(group) })), ...dimension.values.filter(item => !own.has(item))],
    absent: [...Map.groupBy(rows.filter(row => !row.directory), row => plainName(row.name)).values()].map((group) => { const { evidence: _, ...item } = describe(group); return { name: group[0].name, ...item }; }) };
}

/**
 * 界面和 AI 列出车型时用的概况。工程带有机种表时附上文件里的说明；表里没有写当前是哪个车型，因此不代为选择。
 * defs 是工程里 Project.def 的路径；有这份文件却没有用上时放在 unmatched，否则看起来与没有文件完全一样。
 */
export function describeVariants(model, active = {}, defs = []) {
  const info = listVariants(model, active);
  return defs.length && !info.dimensions.some(({ source }) => source) ? { ...info, unmatched: defs[0] } : info;
}

function listVariants(model, active) {
  const space = variantsOf(model);
  if (space.none) return { dimensions: [], common: null };
  const count = (nodes, field) => {
    const totals = new Map();
    let common = 0;
    for (const node of nodes) {
      const tag = space.tag(node[field]);
      if (!tag) common++;
      else for (const label of tag.split('/')) totals.set(label, (totals.get(label) || 0) + 1);
    }
    return { of: label => totals.get(label) || 0, common };
  };
  const functions = count(model.functions, 'file'), files = count(model.files, 'rel');
  // 每个车型用自己的文件顶替了多少公共文件。
  const replacing = Map.groupBy((model.variants.replaced ?? []).flatMap(([, ...own]) => own.flatMap(file => space.tag(file).split('/'))), label => label);
  const dimensions = space.dimensions.map(({ id, name, values, entries }, d) => ({
    id, name, active: activeValue({ id }, [...values, space.rests[d]], active),
    values: values.map((value, i) => ({ value, functions: functions.of(value), files: files.of(value), evidence: 'directory',
      ...(replacing.has(value) && { replaces: replacing.get(value).length }), directories: entries.filter(([, at]) => at === i).map(([dir]) => dir) })),
    // 没有自己目录的车型都用公共文件，也可以选。
    rest: { value: space.rests[d], functions: functions.common, files: files.common },
  }));
  const { table } = model.variants;
  return {
    dimensions: table ? dimensions.map(dimension => withTable(dimension, table)) : dimensions,
    // 公共文件 → 用自己的一份顶替它的车型。
    ...(model.variants.replaced && { replaced: model.variants.replaced.map(([common, ...own]) => [common, ...new Set(own.flatMap(file => space.tag(file)))]) }),
    common: { functions: functions.common, files: files.common },
  };
}

const labels = new WeakMap(); // 索引 → 「类别 + 名字」→ 文件 → 标签；同名静态函数可能成百上千，一次算完

function labelNames(space, files) {
  const result = new Map(), heads = new Map(), byTag = Map.groupBy(files, file => space.tag(file));
  for (const [tag, group] of byTag) {
    let open = group;
    for (let n = 2; open.length; n++) {
      const counts = Map.groupBy(open, file => tail(file, n));
      const settled = file => counts.get(tail(file, n)).length === 1 || n >= file.split('/').length;
      for (const file of open.filter(settled)) {
        const parts = tail(file, n).split('/');
        heads.set(file, file.split('/').length - n);
        result.set(file, {
          // 测试桩和仿真副本不属于任何车型，也不是公共实现，只写路径。
          ...(byTag.size > 1 && (tag || !auxiliary(file)) ? { variant: tag } : {}),
          // 车型标签已经区分开的不必再靠路径区分。
          ...(n > 2 ? { place: n > 4 ? [parts[0], '…', ...parts.slice(-2)].join('/') : parts.join('/') } : {}),
        });
      }
      open = open.filter(file => !settled(file));
    }
    // 中间略去的几段恰好是唯一的差别时，把那一段补回来。
    const parts = new Map(group.map(file => [file, file.split('/')]));
    for (const same of Map.groupBy(group.filter(file => result.get(file).place?.includes('…')), file => result.get(file).place).values()) {
      const shown = new Map(same.map(file => [file, new Set()])), key = file => [...shown.get(file)].map(i => parts.get(file)[i]).join('/');
      while (same.length > 1) {
        const clash = [...Map.groupBy(same, key).values()].find(list => list.length > 1);
        if (!clash) break;
        const [first] = clash, at = parts.get(first).findIndex((part, i) => clash.some(file => parts.get(file)[i] !== part));
        for (const file of clash) shown.get(file).add(at);
      }
      if (same.length > 1) for (const file of same) {
        const own = parts.get(file), keep = [...new Set([heads.get(file), ...shown.get(file), own.length - 2, own.length - 1])].sort((a, b) => a - b);
        result.get(file).place = keep.map((i, n) => (n && i > keep[n - 1] + 1 ? '…/' : '') + own[i]).join('/');
      }
    }
  }
  return result;
}

/**
 * 同名节点之间靠什么区分：variant 是车型标签（空串为公共代码），place 是同一车型内还需要的最短路径。
 * 名字唯一时两者都不给，界面照旧显示文件末两级。
 */
export function distinguish(model, node) {
  if (!node?.file || node.external) return {};
  const index = model._index;
  if (!labels.has(index)) labels.set(index, new Map());
  const cache = labels.get(index), kind = node.headerSymbol ? 'header' : node.kind === 'var' ? 'var' : 'fn', key = `${kind}\0${node.name}`;
  if (kind === 'header' && !cache.has('headers')) cache.set('headers', Map.groupBy(model.headerSymbols || [], symbol => symbol.name));
  if (!cache.has(key)) {
    const peers = (kind === 'header' ? cache.get('headers') : kind === 'var' ? index.varsByName : index.byName)?.get(node.name) || [];
    const files = [...new Set(peers.map(peer => peer.file).filter(Boolean))];
    cache.set(key, files.length > 1 ? labelNames(variantsOf(model), files) : null);
  }
  return cache.get(key)?.get(node.file) || {};
}
