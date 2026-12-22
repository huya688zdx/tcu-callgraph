/**
 * 互斥变体（车型、硬件型号、市场等），全部从工程本身识别，不依赖任何目录命名约定。
 *
 * 判据是链接规则：同级目录重复同样的相对文件，又定义同名外部函数，它们就不可能进同一个程序。
 * 每个这样的目录是一个取值，一组取值构成一个维度；不同父目录下的同名取值（shift/z144、clutch/z144）
 * 属于同一维度。各维度各选一个值就是一个「世界」，即一次真实构建。
 * 工程带有机种一览表 Project.def 时，表里的名字补充这条规则看不到的车型目录，见 listed-vehicles.js。
 *
 * 标签、调用边和路径统一用世界集合（位掩码）表示：能不能同时存在只看交集是否为空，
 * 多个维度、缺文件的车型、公共代码的默认实现都不需要特判。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { directoriesOf, listedVehicles } from './listed-vehicles.js';
import { parseProjectDef, plainName } from './project-def.js';
import { decodeSource } from './source-files.js';

export const isTestFile = (file) => /(^|\/)(tests?|unit|stubs?|mocks?)(\/|_|-)/i.test(file);
export const isHostSimFile = (file) => /(^|\/)(host|sim|simulator|pc|posix|win32)(\/|_|-)/i.test(file);
const auxiliary = (file) => isTestFile(file) || isHostSimFile(file);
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
  return detectWithTables(files, ({ abs }) => {
    try {
      const bytes = fs.readFileSync(abs);
      return bytes.length > MAX_OUTLINE_BYTES ? null : outlineSource(decodeSource(bytes));
    } catch { return null; }
  }, { ...options, tables: readProjectDefs(defs, warnings), warnings });
}

/** 与上次划分一样时沿用上次的 dimensions，世界的编号和逐文件事实随它而定；机种表只有文字变了不算。 */
export const reuseDivision = (variants, before) =>
  (variants && before && isDeepStrictEqual(variants.dimensions, before.dimensions) ? { ...variants, dimensions: before.dimensions } : variants);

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

/** 去掉同级名字共有的前后缀：cal_z144 / cal_z155 与 vehicle/Z144 / vehicle/Z155 是同一组取值。 */
function valueNames(names) {
  const tokens = names.map(name => name.toLowerCase().split(/[_\-. ]+/).filter(Boolean));
  const shared = (at) => {
    let n = 0;
    while (tokens.every(list => list.length - n > 1 && at(list, n) === at(tokens[0], n))) n++;
    return n;
  };
  const head = shared((list, n) => list[n]);
  for (const list of tokens) list.splice(0, head);
  const tail = shared((list, n) => list[list.length - 1 - n]);
  const cores = tokens.map(list => list.slice(0, list.length - tail).join('_'));
  // 只剩数字的名字（hw_1 / hw_2）到处都有，保留原名。
  if (cores.every(core => /[^\d_]/.test(core)) && new Set(cores).size === names.length) return cores;
  const lower = names.map(name => name.toLowerCase());
  return new Set(lower).size === names.length ? lower : names;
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
  const usable = files.filter(({ rel }) => !auxiliary(rel) && !rel.startsWith('../')).sort((a, b) => byText(a.rel, b.rel));
  const sources = usable.filter(file => !file.isHeader);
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
        if (auxiliary(value + '/')) continue;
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
        if (known.includes(name) || FALLBACK_DIR.test(name) || auxiliary(name + '/')) continue;
        const dir = pathOf(parent, name);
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
      if (!holdsOnlyHeaders.has(value)) holdsOnlyHeaders.set(value, !auxiliary(value + '/') && !FALLBACK_DIR.test(value) &&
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
        if (valued.length >= 2 && differ.length && valued.length * 2 >= Math.min(a.size, b.size)) links.push([values[0][0], values[i][0]]);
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
  const cores = new Map(sites.flatMap(({ parent, values }) => valueNames(values).map((name, i) => [parent + values[i], plainName(name)])));
  const listed = defs.length ? listedVehicles(defs, sites, { detected: cores, usable, sourcesOnly: !headerOnly, facts, definitionsOf, crossReferences }) : null;
  const division = dimensionsOf(sites, usable, rest => numberedDimensions(rest, facts), listed);
  if (!division) return listed && { dimensions: [], table: listed.table };
  return { ...division, ...(listed && { table: listed.table }) };
}

/** 路径里带数字的词，从外到内。两位以上的数字单独取出（shift_363.c → 363），其余保留整个词（can1）；at 是到这一段为止的路径。 */
function numberedWords(rel) {
  const words = [];
  for (let start = 0, end = 0; end < rel.length; start = end + 1) {
    end = rel.indexOf('/', start);
    if (end === -1) end = rel.length;
    for (const word of rel.slice(start, end).toLowerCase().split(/[_\-. ]+/)) {
      if (/\d/.test(word)) words.push({ value: word.match(/\d{2,}/g)?.at(-1) ?? word, at: rel.slice(0, end) });
    }
  }
  return words;
}

/**
 * 车型号只写在文件名里（shift_363.c、shift_281.c），或者各车型目录里的文件各有各的名字：没有重复的相对文件可比，
 * 判据仍是链接规则——编号不同的文件定义同名外部函数，就不会进同一个程序。
 * 只有一个文件的编号（crc16.c、crc32.c）多半是二选一的实现，不当成车型，由链接时逐个列出。
 */
function numberedDimensions(files, facts) {
  const shapes = new Map(); // 去掉数字后的写法 → 编号 → 源文件
  const words = new Map(files.map(file => [file.rel, numberedWords(file.rel)]));
  const shapeOf = value => value.replace(/\d+/g, '#');
  const sources = files.filter(file => !file.isHeader && words.get(file.rel).length);
  // 每个带编号的文件都有的编号（整个工程放在 TCU2024 里）什么也区分不了。
  const everywhere = new Set(sources.length ? words.get(sources[0].rel).map(({ value }) => value) : []);
  for (const { rel } of sources) for (const value of everywhere) if (!words.get(rel).some(word => word.value === value)) everywhere.delete(value);
  const wordOf = (rel, shape) => words.get(rel).find(({ value }) => shapeOf(value) === shape && !everywhere.has(value));
  for (const file of sources) for (const shape of new Set(words.get(file.rel).map(({ value }) => shapeOf(value)))) {
    const word = wordOf(file.rel, shape);
    if (!word) continue;
    if (!shapes.has(shape)) shapes.set(shape, new Map());
    push(shapes.get(shape), word.value, file);
  }
  const dimensions = [];
  for (const [shape, byValue] of [...shapes].sort(([a], [b]) => byText(a, b))) {
    if ([...byValue.values()].filter(list => list.length > 1).length < 2) continue;
    const defined = new Map([...byValue].map(([value, list]) => [value, new Set(list.flatMap(file => [...facts(file)?.defined || []]).filter(name => !ENTRY.has(name)))]));
    const owners = new Map();
    for (const [value, names] of defined) for (const name of names) push(owners, name, value);
    const links = [...owners.values()].flatMap(values => values.slice(1).map(value => [values[0], value]));
    for (const values of links.length ? connect(links) : []) {
      if (values.filter(value => byValue.get(value).length > 1).length < 2) continue;
      const shared = values.flatMap(value => [...defined.get(value)]).filter((name, i, all) => owners.get(name).length > 1 && all.indexOf(name) === i);
      if (shared.length * 4 < Math.min(...values.map(value => defined.get(value).size))) continue;
      // 直接调用只在另一编号里定义的函数，说明会一起链接，是模块编号而不是车型。
      const crossing = new Set(values.flatMap(value => byValue.get(value).flatMap(file => [...facts(file)?.called || []])
        .filter(name => owners.has(name) && !owners.get(name).includes(value))));
      if (crossing.size >= shared.length) continue;
      const names = [...values].sort(byText), entries = new Map();
      for (const { rel } of files) {
        const word = wordOf(rel, shape), at = word ? names.indexOf(word.value) : -1;
        if (at >= 0) entries.set(word.at, at);
      }
      dimensions.push({ name: '', values: names, entries: [...entries].sort(([a], [b]) => byText(a, b)) });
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

function dimensionsOf(sites, files, numbered, listed = null) {
  for (const site of sites) {
    site.names = valueNames(site.values).map((name, i) => listed?.names.get(site.parent + site.values[i]) ?? name);
    // 表里列出的车型不论在哪里都属于同一维度，名字不必重复出现。
    site.listed = site.values.some(value => listed?.names.has(site.parent + value) || listed?.shared.has(site.parent + value));
    // 同一行其他列对上的目录（rom/F21_555）不用来给车型和维度取名。
    site.follows = site.values.some(value => listed?.followers.has(site.parent + value));
  }
  // 同名取值属于同一维度；套在某个取值目录里的同名目录是另一层选择，不合并。
  const nested = (a, b) => a.values.some(value => (b.parent).startsWith(a.parent + value + '/'));
  const groups = [];
  for (const site of sites) {
    const joined = groups.filter(group => group.some(other => ((other.listed && site.listed) || other.names.some(name => site.names.includes(name))) &&
      !nested(other, site) && !nested(site, other)) && !group.some(other => nested(other, site) || nested(site, other)));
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
      if (bySource(site, i) === known && (site.values[i].toLowerCase() === name) === plain && !labels.has(name)) labels.set(name, site.values[i]);
    });
    const names = [...labels.keys()].sort((a, b) => byText(labels.get(a), labels.get(b)) || byText(a, b));
    const index = new Map(names.map((name, i) => [name, i]));
    const entries = new Map();
    for (const { parent, values, names: own } of group) values.forEach((value, i) => entries.set(parent + value, index.get(own[i])));

    // 其他位置的同名目录（可带前后缀，如 cal_z144）：至少两个取值并列，或名字足够独特（出现处以变体目录为主、或带数字）。
    const elsewhere = new Map();
    for (const dir of ordered) {
      const slash = dir.lastIndexOf('/'), own = dir.slice(slash + 1).toLowerCase();
      if (entries.has(dir) || auxiliary(own + '/')) continue;
      const parts = index.has(own) ? [own] : own.split(/[_\-. ]+/).filter(part => index.has(part));
      if (parts.length !== 1) continue;
      push(elsewhere, dir.slice(0, slash + 1) + own.replace(parts[0], '*'), [dir, parts[0]]);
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
    // 公共目录里按车型分开的文件（cal_z144.c、cal_z155.c）：同一写法至少有两个取值才算。
    const named = new Map();
    for (const { rel } of files) {
      if (within(rel, entries)) continue;
      const slash = rel.lastIndexOf('/'), own = rel.slice(slash + 1).toLowerCase();
      const parts = own.split(/[_\-. ]+/).filter(part => /\d/.test(part) && index.has(part));
      if (parts.length === 1) push(named, rel.slice(0, slash + 1) + own.replace(parts[0], '*'), [rel, parts[0]]);
    }
    for (const list of named.values()) if (list.length > 1) for (const [rel, name] of list) entries.set(rel, index.get(name));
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
    if (worlds * dimension.values.length > MAX_WORLDS) continue;
    worlds *= dimension.values.length;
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

const NONE = Object.freeze({
  none: true, dimensions: [], all: 1n,
  tag: () => '', family: file => file, mask: () => 1n, keys: () => [], maskOf: () => 1n, select: () => 1n, size: () => 0,
});
const indexes = new WeakMap();

/** 把识别结果变成按文件、按标签查询世界集合的索引。没有变体时所有集合恒为 1n，调用方无须分支。 */
export function variantIndex(variants) {
  if (!variants?.dimensions?.length) return NONE;
  const { dimensions } = variants;
  if (indexes.has(dimensions)) return indexes.get(dimensions);
  const count = dimensions.reduce((n, { values }) => n * values.length, 1);
  const all = (1n << BigInt(count)) - 1n;
  const labels = new Map(), entries = new Map();
  let stride = 1;
  dimensions.forEach(({ values, entries: dirs }, d) => {
    const masks = values.map(() => 0n);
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
    const hits = found.filter(Boolean);
    const segments = path.split('/');
    for (const hit of hits) segments[hit.dir.split('/').length - 1] = '*';
    return { tag: hits.map(hit => hit.label).join('/'), mask: hits.reduce((mask, hit) => mask & hit.mask, all), size: hits.length,
      family: segments.join('/') };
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
      rows.push(dimensions.map(({ values }) => { const i = rest % values.length; rest = Math.floor(rest / values.length); return i; }));
    }
    // 与某个维度无关的集合不提那个维度。
    dimensions.forEach(({ values }, d) => {
      const others = Map.groupBy(rows, row => row.map((v, i) => (i === d ? '' : v)).join());
      if ([...others.values()].every(list => list.length === values.length)) {
        rows = [...others.values()].map(([row]) => row.map((v, i) => (i === d ? null : v)));
      }
    });
    const result = [...new Set(rows.map(row => row.map((v, d) => (v === null ? null : dimensions[d].values[v])).filter(v => v !== null).join('/')))].sort(byText);
    byMask.set(mask, result);
    return result;
  };
  const index = {
    none: false, dimensions, all, keys,
    /** 文件所在的变体，如 "Z144" 或 "Z144/hw1"；公共代码为空串。 */
    tag: file => locate(file || '').tag,
    /** 把车型目录换成 * 的路径，各车型的同一份文件得到同一个值。 */
    family: file => (entries.has(file) ? locate(file).family : `${locate(file || '').family}/${(file || '').slice((file || '').lastIndexOf('/') + 1)}`),
    mask: file => locate(file || '').mask,
    size: file => locate(file || '').size,
    maskOf: list => (list?.length ? list.reduce((mask, key) => mask | maskOfKey(key), 0n) : all),
    /** 界面选择 { 维度 id: 取值 }；过期的选择忽略。 */
    select: active => dimensions.reduce((mask, { id, values }) =>
      values.includes(active?.[id]) ? mask & labels.get(active[id]).mask : mask, all),
  };
  indexes.set(dimensions, index);
  return index;
}

export const variantsOf = model => model?._index?.variants ?? variantIndex(model?.variants);

/** 节点存在于哪些世界。个别公共函数整体处在车型条件编译里，另记在 variants 上。 */
export const nodeWorlds = (space, node) => (space.none || !node ? space.all
  : space.mask(node.file) & space.maskOf(node.variants));

/**
 * 沿一条边走一步后仍然可能的世界，node 是走到的那一端；0n 表示这条边在当前构建里不存在。
 * foreign 边的调用者所在车型没有这个定义，工程里只有别的车型有，多半是构建时借用了那份文件，按目标车型继续。
 * 公共代码里的调用可能只在个别车型借用，borrowedBy 是这些车型；其余车型的构建里没有这条边。
 */
export function stepWorlds(space, worlds, edge, node) {
  if (space.none) return 1n;
  const there = nodeWorlds(space, node);
  if (!edge.foreign) return worlds & space.maskOf(edge.variants) & there;
  const borrowers = space.maskOf(edge.borrowedBy);
  // 往上走到调用者时，剩下的是借用它的车型。
  if (node?.id === edge.from) return there & borrowers;
  return worlds & borrowers ? there : 0n;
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

/** 统计扇入扇出时的身份：各车型的同名函数是同一个函数的几份实现。 */
export const relationKey = (space, node, id) => (!space.none && node && space.size(node.file) ? `${node.kind === 'var' ? 'var' : 'fn'}~${node.name}` : id);

/** 同名候选能否视为一个符号在不同变体里的实现。 */
export function exclusive(space, nodes) {
  let taken = 0n;
  return nodes.every((node) => {
    const worlds = nodeWorlds(space, node), free = !(taken & worlds);
    taken |= worlds;
    return free;
  });
}

/** 按名字登记（任务、调度表）时的目标：本文件优先，其次同一构建里可链接的外部定义；仍有歧义则不猜。 */
export function linkTargets(space, candidates, file) {
  const local = candidates.filter(fn => fn.file === file);
  if (local.length) return local.length === 1 ? local : [];
  const worlds = space.mask(file);
  const visible = candidates.filter(fn => !fn.isStatic);
  const linkable = visible.filter(fn => nodeWorlds(space, fn) & worlds);
  const targets = linkable.length ? linkable : visible;
  if (targets.length < 2) return targets;
  // 车型自带的实现顶替公共缺省实现。
  const own = targets.filter(fn => space.size(fn.file));
  return exclusive(space, own) && own.length >= targets.length - 1 ? targets : [];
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
  const inside = node => (nodeWorlds(space, node) & worlds) !== 0n;
  const applies = edge => (space.maskOf(edge.foreign ? edge.borrowedBy : edge.variants) & worlds) !== 0n;
  const borrowed = new Set();
  for (const edge of model.edges) if (edge.foreign && applies(edge) && inside(model._index.byId.get(edge.from))) borrowed.add(edge.to);
  const keep = node => inside(node) || borrowed.has(node.id);
  const functions = model.functions.filter(keep), headerSymbols = (model.headerSymbols || []).filter(keep);
  const variables = (model.variables || []).filter(keep);
  const ids = new Set([...functions, ...headerSymbols, ...variables, ...(model.externals || [])].map(node => node.id));
  const live = edge => ids.has(edge.from) && ids.has(edge.to) && applies(edge);
  const projected = rebuildIndex({ ...model, functions, headerSymbols, variables,
    edges: model.edges.filter(live), headerEdges: (model.headerEdges || []).filter(live) });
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
  const describe = group => ({ label: (group[0].directories ? `${group[0].item.value} · ` : '') + rowLabel(group[0], column, span), rows: group.map(({ cells }) => cells.join('  ')) });
  const own = Map.groupBy(rows.flatMap(row => [...new Set((row.directories ?? [row.directory]).map(dir => at.get(dir)))].filter(Boolean).map(item => ({ ...row, item }))), row => row.item);
  if (!own.size) return dimension;
  return { ...dimension, source: { file, section, rows: rows.length },
    values: [...[...own].map(([item, group]) => ({ ...item, ...describe(group) })), ...dimension.values.filter(item => !own.has(item))],
    absent: [...Map.groupBy(rows.filter(row => !row.directory), row => plainName(row.name)).values()].map(group => ({ name: group[0].name, ...describe(group) })) };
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
  const dimensions = space.dimensions.map(({ id, name, values, entries }) => ({
    id, name, active: values.includes(active?.[id]) ? active[id] : null,
    values: values.map((value, i) => ({ value, functions: functions.of(value), files: files.of(value),
      directories: entries.filter(([, at]) => at === i).map(([dir]) => dir) })),
  }));
  const { table } = model.variants;
  return {
    dimensions: table ? dimensions.map(dimension => withTable(dimension, table)) : dimensions,
    common: { functions: functions.common, files: files.common },
  };
}

const labels = new WeakMap(); // 索引 → 「类别 + 名字」→ 文件 → 标签；同名静态函数可能成百上千，一次算完

function labelNames(space, files) {
  const result = new Map(), byTag = Map.groupBy(files, file => space.tag(file));
  for (const [tag, group] of byTag) {
    let open = group;
    for (let n = 2; open.length; n++) {
      const counts = Map.groupBy(open, file => tail(file, n));
      const settled = file => counts.get(tail(file, n)).length === 1 || n >= file.split('/').length;
      for (const file of open.filter(settled)) {
        const parts = tail(file, n).split('/');
        result.set(file, {
          // 测试桩和仿真副本不属于任何车型，也不是公共实现，只写路径。
          ...(byTag.size > 1 && (tag || !auxiliary(file)) ? { variant: tag } : {}),
          // 车型标签已经区分开的不必再靠路径区分。
          ...(n > 2 ? { place: n > 4 ? [parts[0], '…', ...parts.slice(-2)].join('/') : parts.join('/') } : {}),
        });
      }
      open = open.filter(file => !settled(file));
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
