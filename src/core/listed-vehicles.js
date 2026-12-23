/**
 * 机种一览表与目录树的对照：哪些目录是表里的车型，哪些只是碰巧同名的模块。
 *
 * 表里的名字是正面证据：以它们命名的目录就是车型，即使彼此没有任何重复的文件或函数。
 * 但同一张表也会写模块、硬件和设置，所以名字对得上还不够：
 * - 源码已确认互斥的目录不再怀疑；
 * - 被几个车型调用、兄弟目录之间互相调用、或列在函数指针表里的，是会一起链接的模块，代号也不例外；
 * - 写法与已确认的车型不同（X222 旁的 can1、tja1043），又参与任何调用的，也是模块；拿不准时不认，宁可少一个车型，不隐藏真实的调用；
 * - 含有几个别的车型的目录是整个工程，不是车型。
 */

import { cellOf, exactName, isCode, isGenericName, plainName, tableCandidates, vehicleRows } from './project-def.js';

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const addTo = (map, key, value) => (map.get(key) ?? map.set(key, new Set()).get(key)).add(value);

export const parentOf = dir => dir.slice(0, dir.lastIndexOf('/') + 1);
const baseOf = dir => dir.slice(dir.lastIndexOf('/') + 1);
/** 路径的各级上层目录，由外到内，不含自身 */
function* above(rel) { for (let end = rel.indexOf('/'); end !== -1; end = rel.indexOf('/', end + 1)) yield rel.slice(0, end); }
export const directoriesOf = files => [...new Set(files.flatMap(({ rel }) => [...above(rel)]))].sort(byText);

// 三位以上的纯数字（222）也可能是车型名；一两位的到处都有。
const isNumber = key => /^\d{3,}$/.test(key);
// CAN1、uart0、K2：单词加一位序号，多半是同类硬件的编号。
const isIndexed = key => isCode(key) && key.replace(/\D/g, '').length < 2;
const lettersOf = key => /^\p{L}*/u.exec(key)[0];
// 两个代号写法相近：X222 与 Z144D 相近，与 can1、tja1043 不同；F9S 与 b1 也不同。
const shapeOf = key => `${lettersOf(key).length} ${isIndexed(key) && (/\d$/.test(key) ? 'index' : 'inner')}`;
// 目录名在分隔符、括号和中日文字的边界处分段。
const WORDS = /[^\p{L}\p{N}]+|(?<=[\x21-\x7e])(?=[^\x00-\x7f])|(?<=[^\x00-\x7f])(?=[\x21-\x7e])/u;

/** 目录名能以哪些写法和表对照，从最确定的到最宽松的。core 是源码识别时去掉同级共有前后缀后的名字。 */
function spellings(dir, core) {
  const base = baseOf(dir), exact = exactName(base), whole = plainName(base);
  const words = exact.split(WORDS).filter(Boolean), parts = new Set(), ends = [];
  for (let i = 0; i < words.length; i++) for (let j = i + 1; j <= words.length; j++) {
    const part = words.slice(i, j).join('');
    if (part !== whole && isCode(part)) parts.add(part);
  }
  // x222soft：名字与后缀之间没有分隔符，记下余下的部分，要求同级目录余下的都一样。数字不能从中间断开。
  if (words.length === 1 && isCode(whole)) for (let i = 1; i < whole.length; i++) {
    const head = whole.slice(0, i), tail = whole.slice(i);
    if (/\d$/.test(head) && /^\d/.test(tail)) continue;
    // gear1 不是 R1 加前缀。
    if (isCode(head) && !isIndexed(head)) ends.push([head, '*' + tail]);
    if (isCode(tail) && !isIndexed(tail)) ends.push([tail, head + '*']);
  }
  return { dir, parent: parentOf(dir), exact, whole, core, parts: [...parts], ends };
}

/**
 * @param {Array} defs 解析过的 Project.def
 * @param {Array<{parent:string,values:string[]}>} sites 源码已确认的互斥目录；新认出的车型直接补进去
 * @param {{detected:Map<string,string>, usable:Array, sourcesOnly:boolean, facts:Function, definitionsOf:Function, crossReferences:Function}} source
 *   detected 是 sites 里每个目录去掉共有前后缀的名字
 * @returns {{names:Map<string,string>, shared:Map<string,string>, detected:Map<string,string>, followers:Set<string>, table:object}|null}
 *   names 目录 → 车型名；shared 同一车型的几个互斥目录，各自保留原名；followers 按同一行的其他列跟随车型的目录
 */
export function listedVehicles(defs, sites, { detected, usable, sourcesOnly, facts, definitionsOf, crossReferences }) {
  const sources = usable.filter(({ isHeader }) => !isHeader), sourced = new Set(directoriesOf(sources));
  const spelled = directoriesOf(usable).filter(dir => !isGenericName(plainName(baseOf(dir))) && (!sourcesOnly || sourced.has(dir)))
    .map(dir => spellings(dir, detected.get(dir)));
  const places = new Set(), known = new Set();
  for (const { dir, whole, core, parts, ends } of spelled) {
    for (const key of [whole, core, ...parts]) if (key) { places.add(key); if (detected.has(dir)) known.add(key); }
    for (const [key] of ends) places.add(key);
  }
  // 源码认出的目录名里的号码，只作旁证，不用来取名。
  const numbers = new Set([...detected.keys()].flatMap(dir => exactName(baseOf(dir)).split(WORDS).filter(isNumber)));
  /** 路径所在的、登记过的最外层目录 */
  const outermost = (names, rel) => {
    for (const dir of above(rel)) if (names.has(dir)) return dir;
    return '';
  };

  /** 名字之间的链接关系：callers 是直接调用某个名字独有函数的其他名字，common 是独有函数被公共代码无条件调用的名字。 */
  const linksOf = (names) => {
    const ownerOf = rel => names.get(outermost(names, rel)) || '';
    const providers = new Map(), callers = new Map(), common = new Set();
    for (const file of sources) {
      const caller = ownerOf(file.rel), own = facts(file);
      for (const fn of own?.[caller ? 'called' : 'always'] || []) {
        // 本文件的静态函数和宏不会链接到别处的同名函数。
        if (own.locals.has(fn) || own.macros.has(fn)) continue;
        if (!providers.has(fn)) providers.set(fn, new Set(definitionsOf(fn).map(ownerOf)));
        const [provider, other] = providers.get(fn);
        if (!provider || other !== undefined || provider === caller) continue;
        if (caller) addTo(callers, provider, caller);
        else common.add(provider);
      }
    }
    return { callers, common };
  };

  /** 按写法的确定程度给目录找名字。tier：0 逐字相同，1 只差分隔符，2 是目录名中的一段，3 与后缀连写。 */
  const matchNames = ({ keys, span }, written) => {
    const forms = new Map();
    for (const { exact, whole } of spelled) if (keys.has(whole) && written.has(exact)) addTo(forms, whole, exact);
    // A1-1 和 A11 都有自己的目录：是两个名字，不再忽略分隔符。
    const split = key => forms.get(key)?.size > 1;
    const usableKey = key => key && keys.has(key) && !split(key);
    const found = [], loose = [], taken = new Set();
    const isExact = ({ exact, whole }) => keys.has(whole) && written.has(exact);
    for (const item of spelled) if (isExact(item)) {
      const name = split(item.whole) ? item.exact : item.whole;
      taken.add(`${item.parent}\0${name}`);
      found.push({ ...item, name, tier: 0 });
    }
    for (const item of spelled) if (!isExact(item)) {
      const name = [item.core, item.whole].find(usableKey);
      if (name) {
        // 旁边另有逐字相同的目录时，这个不是它。
        if (!taken.has(`${item.parent}\0${name}`)) found.push({ ...item, name, tier: 1 });
      } else if (span === 1) {
        const hits = item.parts.filter(usableKey), longest = hits.filter(key => !hits.some(other => other !== key && other.includes(key)));
        if (longest.length === 1) found.push({ ...item, name: longest[0], tier: 2 });
        else if (!longest.length) loose.push(item);
      }
    }
    const placed = new Set(found.map(({ name }) => name));
    const glued = loose.flatMap((item) => {
      const [hit] = item.ends.filter(([key]) => usableKey(key) && !placed.has(key)).sort(([a], [b]) => b.length - a.length);
      return hit ? [{ ...item, name: hit[0], affix: hit[1], tier: 3 }] : [];
    });
    for (const group of Map.groupBy(glued, ({ parent, affix }) => `${parent}\0${affix}`).values()) {
      if (new Set(group.map(({ name }) => name)).size > 1) found.push(...group);
    }
    return { found: found.sort((a, b) => byText(a.dir, b.dir)), idOf: text => (split(plainName(text)) ? exactName(text) : plainName(text)) };
  };

  /** 由目录位置决定哪些对照成立，不看调用关系。 */
  const placeNames = (matches, modules) => {
    const at = new Map(matches.map(item => [item.dir, item])), inside = new Map();
    for (const { dir, name } of matches) for (const outer of above(dir)) if (at.has(outer)) addTo(inside, outer, name);
    const peers = Map.groupBy(matches, ({ parent }) => parent);
    // 含有几个车型、旁边又没有别的车型的目录是整个工程（X222/vehicle/{X222,X333}），或是装着它们的模块。
    const whole = matches.filter(({ dir, parent, name }) => inside.get(dir)?.size > 1 && peers.get(parent).every(item => item.name === name));
    // shift/{X222,X333} 说明 shift 是模块；里面还有它自己时（modela/vehicle/{modela,modelb}）只是工程以车型命名。
    for (const { dir, name } of whole) { at.delete(dir); if (!isCode(name) && !inside.get(dir).has(name)) modules.add(name); }

    // 源码认为互斥的几个目录对上同一个名字：写法最接近的那个才是；分不出时（X222_2WD、X222_4WD）各自保留原名，共用表里的行。
    const shared = new Map();
    for (const { parent, values } of sites) {
      for (const [name, same] of Map.groupBy(values.map(value => at.get(parent + value)).filter(Boolean), item => item.name)) {
        if (same.length < 2) continue;
        const tier = Math.min(...same.map(item => item.tier)), best = same.filter(item => item.tier === tier);
        const kept = best.length === 1 || tier < 2 ? best[0] : null;
        for (const { dir } of same) if (dir !== kept?.dir) {
          at.delete(dir);
          if (!kept) shared.set(dir, name);
        }
      }
    }

    // 名字只是目录名的一段时（cal_x222、X222_F21），要与别的车型并列，或这个车型在别处已有目录。
    const left = [...at.values()], beside = Map.groupBy(left, ({ parent }) => parent);
    const solid = left.filter(({ dir, parent, name, tier }) => tier !== 2 || detected.has(dir) || beside.get(parent).some(item => item.name !== name));
    const settled = new Set(solid.map(({ name }) => name)), names = new Map();
    for (const { dir, name } of left) {
      if (!settled.has(name)) continue;
      const outer = outermost(names, dir), owner = names.get(outer);
      if (outer) {
        // 套在车型目录里的只是它的一部分；shift/x222 反过来说明 shift 是模块。
        if (name === owner || detected.has(outer) || isCode(owner) || isNumber(owner)) continue;
        modules.add(owner);
        names.delete(outer);
      }
      names.set(dir, name);
    }
    // 别处另有这个车型的唯一目录时，拆开的那一组与它不是同一层选择。
    const unique = new Set(names.values());
    for (const { parent, values } of sites) if (values.some(value => unique.has(shared.get(parent + value)))) {
      for (const value of values) { names.delete(parent + value); shared.delete(parent + value); }
    }
    return { names, shared };
  };

  /** 去掉源码或行的形状表明是模块、硬件、设置的名字。返回剩下的名字是否毫无疑点；整列不可信时返回 null。 */
  const removeModules = (names, modules, { trusted, keys, widths, varied }) => {
    const fresh = [...names.keys()].filter(dir => !detected.has(dir));
    if (!trusted && keys.size < 2) return null;
    if (!fresh.length) return true;
    const near = Map.groupBy([...names], ([dir]) => parentOf(dir)), parents = Map.groupBy([...names.keys()], dir => names.get(dir));
    const neighbours = name => new Set(parents.get(name).flatMap(dir => near.get(parentOf(dir)).map(([, other]) => other)));
    const alone = dir => near.get(parentOf(dir)).every(([, name]) => name === names.get(dir));
    const confirmed = new Set([...names].filter(([dir]) => detected.has(dir)).map(([, name]) => name));
    const { callers, common } = linksOf(names);
    if (!trusted) {
      if (callers.size || common.size || fresh.some(dir => !isCode(names.get(dir)) || isIndexed(names.get(dir)) || !sourced.has(dir))) return null;
      for (const dir of fresh) if (alone(dir)) names.delete(dir);
      return true;
    }
    // 「CAN1 500k」与几十列的车型行写在同一节：列数不到一半，旁边也没有真正的车型。
    const wide = [...widths.values()].sort((a, b) => b - a)[1] ?? 0, isShort = name => widths.get(name) * 2 < wide;
    for (const name of parents.keys()) if (isShort(name) && [...neighbours(name)].every(isShort)) modules.add(name);
    /** 参与链接的名字：被公共代码无条件调用、被别的名字调用，或调用了别的名字。调用已认出的模块不算。 */
    const linkedNames = (always = common) => new Set([...always, ...[...callers].flatMap(([name, users]) => (modules.has(name) ? [] : [name, ...users]))]);
    const candidates = [...parents.keys()].filter(name => isCode(name) && !confirmed.has(name)), shapes = new Set([...confirmed].map(shapeOf));
    // 与源码确认的车型写法不同的代号（X222 旁的 can1、tja1043）：有任何调用说明会链接进来，或不和车型并列，都是模块。
    // 没有确认的车型可比时，只带一位序号的代号看不出是车型还是硬件，不猜。
    const similar = name => (shapes.size ? shapes.has(shapeOf(name)) : !isIndexed(name));
    const involved = linkedNames();
    for (const name of candidates) if (!similar(name)) {
      const beside = [...neighbours(name)].some(other => confirmed.has(other) || (!shapes.size && !isIndexed(other)));
      if (involved.has(name) || !beside) modules.add(name);
    }
    for (const [name, users] of callers) {
      if (confirmed.has(name) || !isCode(name)) continue;
      const near = neighbours(name), group = new Set([...near].filter(other => shapeOf(other) === shapeOf(name))), outside = [...users].filter(user => !near.has(user)).length;
      // 几个车型从外面调用的是公共模块。同级写法相近的代号之间只有零星一处时，更像某个车型借用了另一个的函数。
      if (outside < 2 && (users.size * 4 < group.size || (users.size === 1 && [...group].some(other => confirmed.has(other))))) continue;
      modules.add(name);
      if (outside > 1 || users.size === 1) for (const other of group) if (isCode(other)) modules.add(other);
    }
    // 只有一部分参与链接时，这些要与其余的（有确认过的就看确认过的）并列而且字母相同才算车型；有确认过的可比时，两样都不沾的也不算。
    const linked = linkedNames(), apart = confirmed.size ? confirmed : new Set(candidates.filter(name => similar(name) && !linked.has(name)));
    const letters = new Set([...apart].map(lettersOf));
    if (confirmed.size || apart.size > 1) for (const name of candidates) if (similar(name) && (confirmed.size || linked.has(name))) {
      const fits = [letters.has(lettersOf(name)), [...neighbours(name)].some(other => apart.has(other))];
      if (linked.has(name) ? !fits.every(Boolean) : !fits.some(Boolean)) modules.add(name);
    }
    // 公共代码无条件调用几个代号时，只有同一系列的（X222、X333）还可能是车型；drv8871、tja1043 是一起装车的芯片。
    const series = [...Map.groupBy([...common].filter(name => isCode(name) && !confirmed.has(name) && !modules.has(name)), lettersOf).values()].sort((a, b) => b.length - a.length);
    if (series.length > 1) for (const name of series.slice(series[0].length > 1 ? 1 : 0).flat()) modules.add(name);
    // 普通单词和数字没有代号可靠：除了调用已认出的模块，参与任何调用都不算，还要与别的车型并列。公共代码无条件调用的单词是模块。
    const joined = linkedNames([]);
    for (const dir of fresh) {
      const name = names.get(dir);
      if (isCode(name)) { if (modules.has(name) && !confirmed.has(name)) names.delete(dir); continue; }
      const together = joined.has(name) || (!isNumber(name) && common.has(name));
      if (together) modules.add(name);
      if (together || modules.has(name) || alone(dir) || (isNumber(name) && !varied)) names.delete(dir);
    }
    return fresh.every(dir => !names.has(dir) || !common.has(names.get(dir)));
  };

  // 表可能有十几万行，而各列都要看一遍，单元格只归一化一次。
  const plainCells = new Map();
  const plainCell = (text) => { if (!plainCells.has(text)) plainCells.set(text, plainName(text)); return plainCells.get(text); };
  /** 行里写着的、属于 names 的名字 */
  const mentions = (names, { cells }) => cells.map(plainCell).filter(key => names.has(key));
  const states = (names, rows) => names.size > 1 && new Set(rows.flatMap(row => mentions(names, row))).size > 1;

  /**
   * 源码没有确认这一列的任何名字时，它是不是另一种东西的清单。源码认出的车型写在另一列时，这一列要写在它们的行里、逐行不同，
   * 才可能是车型（X222 与料号）；只对得上号码（222 对 v/222_soft）时一律不算。右边的列里几行共用一个名字、公共代码又无条件调用它的，是各车型都装的零件。
   */
  const isOtherList = ({ rows, column }, lines, count, clean) => {
    const repeated = column > 0 && lines.length > count;
    return (repeated && !clean) || states(numbers, rows) || (states(known, rows) && (repeated || lines.some(row => !mentions(known, row).length)));
  };

  const resolve = (candidate) => {
    const { keys, rows, trusted, span } = candidate, written = new Set(), widths = new Map(), distinct = new Set();
    for (const row of rows) { const text = cellOf(candidate, row); if (text) distinct.add(text); }
    for (const text of distinct) if (keys.has(plainName(text))) written.add(exactName(text));
    const { found, idOf } = matchNames(candidate, written);
    const ids = new Map([...distinct].map(text => [text, idOf(text)])), id = row => ids.get(cellOf(candidate, row)) ?? '';
    for (const row of rows) { const name = id(row); if (name) widths.set(name, Math.max(widths.get(name) ?? 0, row.cells.length)); }
    const modules = new Set(), { names, shared } = placeNames(found, modules);
    const matched = new Set(names.values());
    for (const name of [...widths.keys()]) if (!matched.has(name)) widths.delete(name);
    // ROM 容量之类的数字列只有几个取值，不是逐行不同的编号。
    const clean = removeModules(names, modules, { trusted, keys, widths, varied: distinct.size * 5 >= rows.length });
    if (clean === null || (!names.size && !shared.size)) return null;
    const own = site => site.values.some(value => names.has(site.parent + value) || shared.has(site.parent + value));
    const total = new Set([...names.values(), ...sites.filter(own).flatMap(({ parent, values }) => values.map(value => names.get(parent + value) ?? parent + value))]).size;
    const confirmed = [...names.keys(), ...shared.keys()].some(dir => detected.has(dir));
    // 7 没有疑点，6 只有数字，5 公共代码无条件调用其中的函数，4 多数是模块，3 数字而且有疑点，2 节名不可信，1 只有一个车型有目录，0 不用。
    const grade = !confirmed && isOtherList(candidate, rows.filter(row => matched.has(id(row))), matched.size, clean) ? 0 : total < 2 ? +trusted : !trusted ? 2
      : !confirmed && [...names.values()].every(isNumber) ? (clean ? 6 : 3) : modules.size > total && !confirmed ? 4 : clean ? 7 : 5;
    return { candidate, names, shared, modules, total, confirmed, clean, grade, id, idOf, own, coded: [...names.values()].every(isCode) && span === 1 };
  };

  /** outer 列的目录装着 inner 列的目录，而且表里同一行写着这两个名字：v/X222/F21_555。 */
  const nests = (outer, inner) => {
    const pairs = [...inner.names].map(([dir, name]) => [name, outer.names.get(outermost(outer.names, dir))]).filter(([, owner]) => owner);
    if (pairs.length * 2 < inner.names.size || new Set(pairs.map(([, owner]) => owner)).size < 2) return false;
    const together = new Set(inner.candidate.rows.map(row => `${inner.id(row)}\0${outer.id(row)}`));
    return pairs.every(pair => together.has(pair.join('\0')));
  };

  /** 可信程度相同时取对上名字最多的列；但更靠左的列对上过半、或它的目录装着这一列的目录时，那一列才是车型，这一列是它下面的编号。 */
  const choose = (results) => {
    const best = results.reduce((top, item) => (!top || item.grade > top.grade || (item.grade === top.grade && item.total > top.total) ? item : top), null);
    if (!best || best.total < 2) return best;
    const rivals = results.filter(item => item !== best && item.candidate.rows === best.candidate.rows && item.total > 1 && item.coded);
    return rivals.find(item => nests(item, best)) ?? rivals.filter(item => item.grade === best.grade && item.candidate.column < best.candidate.column &&
      item.total * 2 > best.total && (item.confirmed || !best.confirmed)).sort((a, b) => a.candidate.column - b.candidate.column)[0] ?? best;
  };

  /**
   * 同一行其他列对上的目录跟随车型：rom/F21_555 属于 X222。这一列要逐行都是编号，每个编号只属于一个车型。
   * CAN1、uart0 这类只有一两位序号的多半是硬件，除非源码确认它们互斥。
   */
  const followersOf = (chosen, results) => {
    const followers = new Map();
    for (const other of results) {
      if (other === chosen || other.candidate.rows !== chosen.candidate.rows || other.modules.size) continue;
      // 公共代码不直接调用车型，却无条件调用这些目录：它们每个车型都装。
      if (chosen.clean && !other.clean) continue;
      const names = new Map([...chosen.names, ...followers]), holders = new Set([...names.keys()].flatMap(dir => [...above(dir)]));
      const extra = [...other.names].filter(([dir]) => !names.has(dir) && !holders.has(dir) && !outermost(names, dir));
      const owners = new Map();
      const vehicles = new Set(chosen.names.values());
      for (const row of other.candidate.rows) if (vehicles.has(chosen.id(row))) addTo(owners, other.id(row), chosen.id(row));
      if (!extra.length || [...owners].some(([name, list]) => !isCode(name) || list.size > 1)) continue;
      // 只写了料号目录、没有自己目录的车型也由料号目录代表。
      for (const row of other.candidate.rows) if (chosen.id(row)) addTo(owners, other.id(row), chosen.id(row));
      if (extra.some(([dir, name]) => owners.get(name)?.size !== 1 || !(detected.has(dir) || name.replace(/\D/g, '').length > 2))) continue;
      const mapped = new Map(extra.map(([dir, name]) => [dir, [...owners.get(name)][0]]));
      if ([...Map.groupBy([...mapped], ([dir]) => parentOf(dir)).values()].some(list => new Set(list.map(([, name]) => name)).size < 2)) continue;
      // 源码认为互斥的两个编号属于同一车型时，它们是另一层选择。
      if (sites.some(({ parent, values }) => { const own = values.map(value => mapped.get(parent + value)).filter(Boolean); return new Set(own).size < own.length; })) continue;
      const calls = list => [...linksOf(list).callers.values()].reduce((sum, users) => sum + users.size, 0);
      if (calls(new Map([...names, ...mapped])) > calls(names)) continue;
      for (const [dir, name] of mapped) followers.set(dir, name);
    }
    return followers;
  };

  const evaluate = (span) => {
    const results = [], tried = new Set();
    for (const candidate of tableCandidates(defs, key => places.has(key), key => known.has(key), span)) {
      if (!candidate.trusted && (span > 1 || results.some(({ grade }) => grade > 1))) continue;
      // 各列对上同一批名字时只看最左的一列。
      const same = [candidate.file, candidate.section, ...[...candidate.keys].sort()].join('\0');
      if (tried.has(same)) continue;
      tried.add(same);
      const result = resolve(candidate);
      if (result?.grade) results.push(result);
    }
    return results;
  };
  let results = evaluate(1), chosen = choose(results);
  // 单独一列都对不上时，再试相邻两三列连写：222 AB → 222AB。
  for (let span = 2; span <= 3 && !(chosen?.total > 1); span++) {
    const joined = evaluate(span), best = choose(joined);
    if (best?.total > 1) [results, chosen] = [joined, best];
  }
  if (!chosen) return null;

  const { candidate, shared, modules, idOf } = chosen;
  // 只有一个车型建了目录也成立，前提是表里还列着写法相近的别的车型：这一列确实是车型的清单，不是碰巧同名的一个零件。
  const lone = [...new Set(chosen.names.values())], listsVehicles = () => candidate.trusted && lone.length === 1 && isCode(lone[0]) && !isIndexed(lone[0]) && !modules.has(lone[0]) &&
    candidate.rows.some((row) => { const key = plainName(cellOf(candidate, row)); return key !== lone[0] && isCode(key) && shapeOf(key) === shapeOf(lone[0]); });
  const total = chosen.total > 1 || listsVehicles() ? Math.max(2, chosen.total) : chosen.total;
  const followers = total > 1 ? followersOf(chosen, results) : new Map();
  const names = new Map([...chosen.names, ...followers]);
  const own = site => site.values.some(value => names.has(site.parent + value) || shared.has(site.parent + value));
  if (total > 1) {
    for (const dir of names.keys()) if (!detected.has(dir)) {
      const parent = parentOf(dir), site = sites.find(item => item.parent === parent && own(item));
      if (site) site.values = [...site.values, baseOf(dir)].sort(byText);
      else sites.push({ parent, values: [baseOf(dir)] });
    }
    // 与表中车型并列、互不调用的互斥目录也是车型，只是没有写进表里。根目录下什么都有，不作此推断。
    for (const site of sites.filter(own)) for (const other of sites.filter(item => site.parent && item.parent === site.parent && !own(item))) {
      if (crossReferences(site.parent, [...site.values, ...other.values])) continue;
      site.values = [...site.values, ...other.values].sort(byText);
      sites.splice(sites.indexOf(other), 1);
    }
  }
  const homes = Map.groupBy([...names, ...shared], ([, name]) => name), splitNames = new Set(shared.values());
  const rows = vehicleRows(candidate, idOf, key => homes.has(key), key => modules.has(key)).map(({ line, name, key, cells }) => ({
    line, name, cells, directory: homes.get(key)?.[0][0] ?? null,
    ...(splitNames.has(key) && { directories: homes.get(key).map(([dir]) => dir) }),
  }));
  return { names, shared, detected, followers: new Set(followers.keys()),
    table: { file: candidate.file, section: candidate.section, column: candidate.column, ...(candidate.span > 1 && { span: candidate.span }), rows } };
}
