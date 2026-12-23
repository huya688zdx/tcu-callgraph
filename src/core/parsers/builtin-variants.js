/**
 * 无构建配置时，按变体求宏的取值。
 *
 * 各车型的 veh_cfg.h 同名同宏、取值不同，合成一张「后者覆盖前者」的全局宏表会让 Z144 的代码按 Z155 展开。
 * 这里记下每个宏在哪些世界里取哪个定义。取值处处相同的文件只处理一次；公共文件里随车型变化的宏
 * 则分组展开，由调用方合并结果。
 *
 * 表由各头文件的求值记录（run）拼成。记录里留着求值时问过的每个宏和当时的答案，答案不变结果就不变：
 * 增量解析凭它只对受影响的头文件重新求值，拼出的表与从头求值完全相同。
 */
import { makeToken } from '../lexer.js';
import { evalPreprocExpr, fileMacroScope, includeGuard, preprocess } from '../preproc.js';

const IDENTIFIER = /[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*/g;
const DIRECTIVE = /^#\s*(\w+)([\s\S]*)$/;
const CONDITIONS = new Set(['if', 'ifdef', 'ifndef', 'elif', 'elifdef', 'elifndef']);
const MAX_ROUNDS = 4;
const words = text => text.match(IDENTIFIER) || [];

/** 除包含保护外还定义了宏。只有保护宏的头文件不能说明这个变体的宏取值。 */
export function definesMacros(tokens) {
  const guard = includeGuard(tokens);
  return tokens.some(({ t, v }) => t === 'preproc' && /^#\s*define\b/.test(v) && words(v)[1] !== guard?.name);
}

/**
 * 一份文件里哪些名字的取值会改变代码的走向：conditions 决定编译哪条分支，indices 决定取分派表的哪一项，
 * 枚举成员多半拿来当下标，初值里的名字也算。本文件自己定义的宏沿宏体追下去，头文件里的由宏表负责。
 */
export function usageOf(tokens) {
  const conditions = new Set(), indices = new Set(), own = new Map();
  const guard = includeGuard(tokens);
  let brackets = 0, members = 0, previous = '';
  for (const token of tokens) {
    const { t, v } = token;
    if (t === 'preproc') {
      const [, directive, rest] = DIRECTIVE.exec(v) || [];
      if (directive === 'define') {
        const [name, ...body] = words(rest);
        if (own.has(name)) own.get(name).push(...body);
        else own.set(name, body);
        if (rest.includes('[')) for (const used of body) indices.add(used);
      } else if (CONDITIONS.has(directive) && token !== guard?.token) for (const name of words(rest)) conditions.add(name);
      continue;
    }
    if (v === 'enum' || (previous === 'enum' && t === 'id')) { previous = 'enum'; continue; }
    if (v === '{') { if (members || previous === 'enum') members++; }
    else if (v === '}') { if (members) members--; }
    else if (v === '[') brackets++;
    else if (v === ']') brackets = Math.max(0, brackets - 1);
    else if ((brackets || members) && t === 'id') indices.add(v);
    previous = v;
  }
  // 遍历集合时加入的名字随后也会访问到。
  for (const used of [conditions, indices]) for (const name of used) for (const nested of own.get(name) || []) used.add(nested);
  return { conditions: [...conditions], indices: [...indices] };
}

const LITERAL = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
const NUMBER = String.raw`[-+~\s]*[\d.][\w.]*`;
const DIRECT_CAST = new RegExp(String.raw`\(\s*[A-Za-z_][\w\s]*\**\s*\)(?=${NUMBER})`, 'g');
// (T)(1) 也可能是调用，只认看得出是类型的名字。
const TYPE_CAST = new RegExp(String.raw`\(\s*(?:(?:const|volatile|(?:un)?signed|long|short|int|char|float|double|bool(?:ean)?|[us](?:int)?\d+|float\d+|\w+_t)\s*)+\**\s*\)(?=\s*\(${NUMBER}\s*\))`, 'gi');
const WRAPPED = new RegExp(String.raw`(?<!\)\s*)\((${NUMBER})\)`, 'g');

/** 宏体只是数或文字，可以带类型转换和运算符，如 ((uint8)6U)。它不会成为被调函数。 */
function isLiteral({ params, text }) {
  if (params !== null) return false;
  let body = text.replace(LITERAL, '0'), before;
  do {
    before = body;
    body = body.replace(DIRECT_CAST, '').replace(TYPE_CAST, '').replace(WRAPPED, '$1');
  } while (body !== before);
  return !/[A-Za-z_$\u0080-\uffff]/.test(body.replace(/(?<![\w$])[\d.][\w.]*/g, ''));
}

const contents = new WeakMap();
/** 决定展开结果的全部内容。行号不算，头文件里只挪动位置不影响使用者。 */
export function content(def) {
  if (!def) return '';
  let text = contents.get(def);
  if (text === undefined) contents.set(def, text = JSON.stringify([def.params, def.variadicName ?? null, def.text, !!def.tentative]));
  return text;
}
const NOWHERE = { names: [], split: [], varied: [], routes: [] };

export class VariantMacros {
  #headers = new Map(); // 头文件 → { rank, runs }
  #entries = new Map(); // 宏名 → [{ rank, worlds, def }]，def 为 null 表示在那里取消定义
  #resolved = new Map();
  #reached = new Map();
  #views = new Map(); // 头文件的次序（源文件为 undefined）→ 世界 → base 的结果
  /** 有车型宏头文件，或有它顶替的公共头文件的世界。其余世界的条件无从判断，不当成「未定义」。 */
  known = 0n;

  /** @param {Array<{rel:string,defines:boolean}>} headers 按扫描次序 */
  constructor(space, headers) {
    this.space = space;
    headers.forEach(({ rel, defines }, i) => {
      // 车型自己的定义优先于公共头文件里的缺省值，其余按扫描次序后者覆盖前者。
      this.#headers.set(rel, { rank: i + (space.size(rel) ? headers.length : 0), runs: [] });
      if (defines && (space.size(rel) || space.replacedBy(rel).length)) this.known |= space.mask(rel);
    });
  }

  /**
   * 换上一个头文件的求值记录，每组世界一份，返回宏的取值是否有变化。
   * @param {Array<{worlds:bigint,macros:Array}>} runs
   */
  put(rel, runs) {
    const header = this.#headers.get(rel), before = header.runs;
    if (sameRuns(before, runs)) return false;
    header.runs = runs;
    for (const run of before) for (const [name] of run.macros) {
      const rest = this.#entries.get(name)?.filter(({ rank }) => rank !== header.rank);
      if (rest?.length) this.#entries.set(name, rest);
      else this.#entries.delete(name);
    }
    for (const { worlds, macros } of runs) for (const [name, def] of macros) {
      const entries = this.#entries.get(name) ?? [];
      // 一个头文件按条件分成许多组时，多数宏在各组里是同一处定义。
      const same = entries.find(entry => entry.rank === header.rank && entry.def?.line === def?.line && content(entry.def) === content(def));
      if (same) same.worlds |= worlds;
      else if (entries.push({ rank: header.rank, worlds, def: def || null }) === 1) this.#entries.set(name, entries);
    }
    if (before.length ? !changedNames(before, runs).length : runs.every(({ macros }) => !macros.length)) return false;
    this.#resolved.clear();
    this.#reached.clear();
    this.#views.clear();
    return true;
  }

  runsOf(rel) { return this.#headers.get(rel)?.runs ?? []; }

  /** 与另一张表相比，哪些宏的定义变了；连有宏头文件的世界都变了时无从逐个比较，返回 null。 */
  changedFrom(other) {
    if (this.known !== other.known || this.space !== other.space) return null;
    const names = new Set();
    for (const rel of new Set([...this.#headers.keys(), ...other.#headers.keys()])) {
      const before = other.runsOf(rel), now = this.runsOf(rel);
      if (!sameRuns(before, now)) for (const name of changedNames(before, now)) names.add(name);
    }
    return names;
  }

  /** 每个世界取优先级最高的那份定义，得到互不相交的若干组。 */
  #order(entries) {
    const found = [];
    let open = this.space.all;
    const ordered = entries.length > 1 ? [...entries].sort((a, b) => b.rank - a.rank) : entries;
    for (const { worlds, def } of ordered) {
      if (worlds & open) found.push({ worlds: worlds & open, def });
      open &= ~worlds;
    }
    return found;
  }

  #resolve(name) {
    let found = this.#resolved.get(name);
    if (!found) this.#resolved.set(name, found = this.#order(this.#entries.get(name) || []));
    return found;
  }

  #groups(name, worlds) { return this.#groupsAmong(this.#resolve(name), worlds); }

  /** 取值相同的世界归为一组，defs 是写法相同的各份定义。 */
  #groupsAmong(entries, worlds) {
    const groups = new Map();
    let rest = worlds;
    for (const entry of entries) {
      const overlap = entry.worlds & worlds;
      if (!overlap) continue;
      rest &= ~overlap;
      const key = content(entry.def), group = groups.get(key);
      if (!group) groups.set(key, { worlds: overlap, def: entry.def, defs: [entry.def] });
      else {
        group.worlds |= overlap;
        group.defs.push(entry.def);
      }
    }
    if (rest & this.known) {
      if (groups.has('')) groups.get('').worlds |= rest & this.known;
      else groups.set('', { worlds: rest & this.known, def: null });
    }
    return [...groups.values()];
  }

  /**
   * 展开一个名字会碰到的宏（names），其中取值随变体变化的（split），连同有的世界里根本没有的（varied），以及会改变调用目标的（routes）。
   * 只当数或文字用的宏不会改变调用目标，除非沿途用来取下标。
   */
  #reach(name) {
    if (!this.#entries.has(name)) return NOWHERE;
    let reached = this.#reached.get(name);
    if (reached) return reached;
    const names = new Set([name]);
    let indexed = false;
    for (const next of names) for (const { def } of this.#resolve(next)) for (const token of def?.body || []) {
      if (token.v === '[') indexed = true;
      else if (token.t === 'id' && this.#entries.has(token.v)) names.add(token.v);
    }
    const split = [...names].filter(next => this.#groups(next, this.known).length > 1);
    // 只在一个车型的头文件里定义的宏，到了别的车型就只是一个名字，不能跟着展开。
    const varied = [...names].filter(next => split.includes(next) || this.#resolve(next).reduce((open, { worlds }) => open & ~worlds, this.space.all & ~this.known));
    const routes = indexed ? varied : varied.filter(next => !this.#resolve(next).every(({ def }) => !def || isLiteral(def)));
    this.#reached.set(name, reached = { names: [...names], split, varied, routes });
    return reached;
  }

  isSplit(name) { return this.#reach(name).split.length > 0; }

  /** 名字本身连同展开时会碰到的宏。 */
  reachable(names) {
    const found = new Set(names);
    for (const name of names) for (const nested of this.#reach(name).names) found.add(nested);
    return [...found];
  }

  /** 按这些宏的取值把世界细分，每一组里取值都相同。code 是代码里出现过的名字。 */
  partition(worlds, { conditions = [], indices = [], code = [] }) {
    const names = new Set();
    for (const name of conditions) for (const split of this.#reach(name).split) names.add(split);
    for (const name of indices) for (const split of this.#reach(name).varied) names.add(split);
    for (const name of code) for (const split of this.#reach(name).routes) names.add(split);
    let parts = [worlds];
    for (const name of [...names].sort()) parts = parts.flatMap((part) => {
      const groups = this.#groups(name, part).map(group => group.worlds);
      // 说不出取值的世界自成一组，不拿别的车型的值顶替。
      const silent = part & ~groups.reduce((mask, group) => mask | group, 0n);
      return silent ? [...groups, silent] : groups;
    });
    // 按取值次序排列，与头文件的扫描先后无关。
    return parts.sort((a, b) => ((a & -a) < (b & -b) ? -1 : 1));
  }

  /** 随变体变化的宏会改变这份文件的提取结果时，返回需要分别展开的各组世界，否则为 null。 */
  splitOf(worlds, usage) {
    const parts = this.partition(worlds, usage);
    return parts.length > 1 || usage.conditions.some(name => this.isSplit(name)) ? parts : null;
  }

  /**
   * 一组世界共用的宏表；取值不一致的宏视为未知，不拿某个车型的值冒充。
   * 头文件看不到自己写下的定义（给出 rel）：#ifndef X / #define X 缺省值 / #endif 问的是别处有没有定义。
   */
  base(worlds, rel) {
    const visible = worlds & this.known || worlds, own = this.#headers.get(rel)?.rank;
    let views = this.#views.get(own);
    if (!views) this.#views.set(own, views = new Map());
    let view = views.get(visible);
    if (view) return view;
    const values = new Map(), shared = own === undefined ? null : this.base(worlds);
    const lookup = (name) => {
      const entries = this.#entries.get(name);
      if (!entries) return undefined;
      let value = values.get(name);
      if (value) return value;
      if (shared && !entries.some(({ rank }) => rank === own)) value = shared.lookup(name);
      else {
        const groups = shared ? this.#groupsAmong(this.#order(entries.filter(({ rank }) => rank !== own)), visible) : this.#groups(name, visible);
        // 这些世界都没有定义它，而别的世界有：确实是未定义，不是不知道。
        const [{ def, defs }] = groups.length === 1 ? groups : [{}];
        value = { def: def ?? undefined, defs: def ? defs : [], absent: groups.length === 1 && !def && this.#groups(name, this.known).length > 1 };
      }
      values.set(name, value);
      return value;
    };
    view = { lookup, get: name => lookup(name)?.def, sources: name => lookup(name)?.defs ?? [],
      isUnknown: (name) => { const value = lookup(name); return !value?.def && !value?.absent; } };
    views.set(visible, view);
    return view;
  }

  /**
   * 问到这个名字时看见的一切。答案不变，用过它的结果就不变。
   * 是否随变体变化只影响条件的裁决（见 decide），没有用在条件里的名字不必计较，gate 传 false。
   */
  answer(name, worlds, rel, gate = true) {
    if (!this.#entries.has(name)) return '?';
    const view = this.base(worlds, rel), def = view.get(name);
    return `${gate && this.isSplit(name) ? '*' : ''}${def ? view.sources(name).map(({ file }) => file).join('\n') + content(def) : view.isUnknown(name) ? '?' : ''}`;
  }

  /**
   * 只裁决取值随变体而变的条件；其余分支照旧全部保留并标注条件。追问过的名字记到 asked。
   * 取值随变体而变却判不出来的条件另行告知 unknown。
   */
  decide(scope, asked, unknown = () => {}) {
    // 来自不会编译的分支的定义只用于展开调用，条件里当作不知道。
    const settled = {
      get: (name, line) => { const def = scope.get(name, line); return def?.tentative ? undefined : def; },
      isUnknown: (name, line) => scope.isUnknown(name, line) || !!scope.get(name, line)?.tentative,
    };
    return (directive, expression, line) => {
      const seen = new Set();
      const depends = (name) => {
        if (seen.has(name)) return false;
        seen.add(name);
        asked.add(name);
        if (this.isSplit(name)) return true;
        return (scope.get(name, line)?.body || []).some(token => token.t === 'id' && depends(token.v));
      };
      const names = words(expression);
      if (!names.some(depends)) return undefined;
      let taken;
      if (directive === 'ifdef' || directive === 'ifndef') {
        if (!settled.isUnknown(names[0], line)) taken = Boolean(settled.get(names[0], line)) === (directive === 'ifdef');
      } else {
        const value = evalPreprocExpr(expression, settled, line);
        if (value !== undefined) taken = value !== 0;
      }
      if (taken === undefined) unknown();
      return taken;
    };
  }

  /**
   * splitOf 按宏的取值细分，车型有几个常常就有几份。各个条件都走同样的分支、代码里用到的宏取值也相同的合成一组，
   * 整份文件只需逐组展开一次。lead 是组里的一份，以它的取值展开。
   * @param {Array<bigint>} parts splitOf 的结果
   * @param {Array<bigint>} byCode 只按代码里用到的宏细分的结果
   * @param {Array} directives 文件的预处理指令，见 directivesOf
   */
  groupsOf(rel, parts, byCode, directives, asked) {
    if (byCode.length === parts.length) return parts.map(part => ({ worlds: part, lead: part }));
    const groups = new Map();
    for (const part of parts) {
      // 没有宏头文件的世界跟随别的世界，以有取值的为准。
      const first = part & this.known || part, at = byCode.findIndex(worlds => worlds & first & -first);
      const scope = fileMacroScope(watchView(this.base(part, rel), asked), new Map(), { trackPositions: true });
      let path = `${at}:`;
      const decide = this.decide(scope, asked, () => { path += `?${part}`; });
      preprocess(directives, scope, rel, { decide: (...question) => { const taken = decide(...question); path += taken === undefined ? '-' : Number(taken); return taken; } });
      if (groups.has(path)) groups.get(path).worlds |= part;
      else groups.set(path, { worlds: part, lead: part });
    }
    return [...groups.values()];
  }

  /** 便于传给别的线程的普通数据，由 VariantMacros.from 还原。 */
  snapshot(encode) {
    return { headers: [...this.#headers].map(([rel, { runs }]) => ({ rel,
      runs: runs.map(({ worlds, macros }) => ({ worlds, macros: encode({ rel, macros }).macros })) })), known: this.known };
  }

  static from(space, { headers, known }, decode) {
    const table = new VariantMacros(space, headers);
    table.known = known;
    for (const { rel, runs } of headers) table.put(rel, runs.map(run => ({ worlds: run.worlds, macros: decode({ rel, macros: run.macros }) })));
    return table;
  }
}

const sameRuns = (a, b) => a.length === b.length && a.every((run, i) => run === b[i]);

/** 同一个头文件的两份求值记录里，取值不同的宏。怎样分组不算，只看每个世界得到什么。 */
function changedNames(before, now) {
  const index = (runs) => {
    const byName = new Map();
    for (const { worlds, macros } of runs) for (const [name, def] of macros) {
      if (!byName.has(name)) byName.set(name, new Map());
      const values = byName.get(name), key = content(def);
      values.set(key, (values.get(key) ?? 0n) | worlds);
    }
    return byName;
  };
  const old = index(before), next = index(now);
  const same = (a, b) => a?.size === b?.size && [...a].every(([key, worlds]) => b.get(key) === worlds);
  return [...new Set([...old.keys(), ...next.keys()])].filter(name => !same(old.get(name), next.get(name)));
}

/** 只留指令，其余代码每一段换成一个占位 token：包含保护的判断要知道那里有没有代码。 */
export function directivesOf(tokens) {
  const directives = [];
  for (const token of tokens) {
    if (token.t === 'preproc') directives.push(token);
    else if (directives.at(-1)?.v !== ';') directives.push(makeToken('punct', ';', 0, 0, token.line, 1, undefined, undefined));
  }
  return directives;
}

/** 记下问过的每个名字。 */
export function watchView(view, asked = new Set()) {
  return {
    asked,
    sources: view.sources,
    get(name) { asked.add(name); return view.get(name); },
    isUnknown(name) { asked.add(name); return view.isUnknown(name); },
  };
}

/**
 * 逐轮求出各头文件在各变体下的宏，直到取值稳定：公共头文件的条件可能取决于排在后面的车型头文件。
 * @param {object} space variantIndex 的结果
 * @param {Array<{rel:string,conditions:string[],defines:boolean,runs?:Array}>} headers 按扫描次序，runs 是以前的求值记录
 * @param {(rel:string) => Array} tokensOf 头文件的 token，只看指令也可以；只有需要重新求值时才调用
 * @returns {{table:VariantMacros, runs:Map<string,Array>}} runs 是这次用到的全部求值记录
 */
export function settleMacros(space, headers, tokensOf) {
  const table = new VariantMacros(space, headers);
  const used = new Map(headers.map(({ rel }) => [rel, []]));
  const holds = (rel, { worlds, asked }) => asked.every(([name, answer]) => table.answer(name, worlds, rel) === answer);
  const evaluate = ({ rel, runs = [] }, worlds) => {
    const done = used.get(rel), fits = run => run.worlds === worlds && holds(rel, run);
    let run = done.find(fits);
    if (run) return run;
    run = runs.find(fits);
    if (!run) {
      const view = watchView(table.base(worlds, rel)), scope = fileMacroScope(view, new Map(), { trackPositions: true });
      preprocess(tokensOf(rel), scope, rel, { decide: table.decide(scope, view.asked) });
      run = { worlds, asked: [...view.asked].map(name => [name, table.answer(name, worlds, rel)]), macros: [...scope.changes] };
    }
    done.push(run);
    return run;
  };
  let pending = headers;
  for (let round = 0; round < MAX_ROUNDS && pending.length; round++) {
    let changed = false;
    for (const header of pending) {
      const runs = table.partition(space.mask(header.rel), { conditions: header.conditions }).map(worlds => evaluate(header, worlds));
      if (table.put(header.rel, runs)) changed = true;
    }
    if (!changed) break;
    // 第一轮求值时后面的头文件还没有登记，即使各车型取值都一样，当时的答案也可能已经不对。
    pending = headers.filter(({ rel }) => !table.runsOf(rel).every(run => holds(rel, run)));
  }
  return { table, runs: used };
}

/**
 * 直接从源码 token 求宏，供数据流和流程图按需分析时使用。
 * @param {Array} headers 按扫描次序
 * @param {(file) => {tokens:Array}|undefined} load
 */
export function macroContexts(space, headers, load) {
  const inputs = new Map();
  for (const file of headers) {
    const input = load(file);
    if (input) inputs.set(file.rel, input);
  }
  const listed = headers.filter(({ rel }) => inputs.has(rel)).map(({ rel }) => {
    const { tokens } = inputs.get(rel);
    return { rel, conditions: usageOf(tokens).conditions, defines: definesMacros(tokens) };
  });
  const { table } = settleMacros(space, listed, rel => inputs.get(rel).tokens);
  // 头文件已读过，交还给主循环以免再做一次词法分析。
  const take = (file) => {
    const input = inputs.get(file.rel);
    inputs.delete(file.rel);
    return input;
  };
  if (!table.known) return { take };
  return {
    take,
    /** 全文展开用的宏表：取值随变体变化的宏会改变代码时每组世界一张，否则只有一张。 */
    basesFor(file, { tokens }) {
      const code = new Set();
      for (const { t, v } of tokens) if (t === 'id') code.add(v);
      else if (t === 'preproc') for (const name of words(v)) code.add(name);
      return table.partition(space.mask(file.rel), { indices: usageOf(tokens).indices, code }).map(worlds => table.base(worlds));
    },
  };
}
