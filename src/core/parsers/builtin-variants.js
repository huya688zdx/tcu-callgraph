/**
 * 无构建配置时，按变体求宏的取值。
 *
 * 各车型的 veh_cfg.h 同名同宏、取值不同，合成一张「后者覆盖前者」的全局宏表会让 Z144 的代码按 Z155 展开。
 * 这里记下每个宏在哪些世界里取哪个定义。取值处处相同的文件只处理一次；公共文件里随车型变化的宏
 * 则分组展开，由调用方合并结果。
 */
import { evalPreprocExpr, fileMacroScope, preprocess } from '../preproc.js';

const IDENTIFIER = /[A-Za-z_]\w*/g;
const DIRECTIVE = /^#\s*(\w+)/;
const CONDITIONS = new Set(['if', 'ifdef', 'ifndef', 'elif']);
const words = text => text.match(IDENTIFIER) || [];
const signature = def => (def ? JSON.stringify([def.params, def.variadicName, def.raw]) : '');

/** 按用途收集名字：条件指令里的、能影响调用目标的、下标里的。普通表达式里的数字宏不影响调用图。 */
function usage(tokens) {
  const conditions = new Set(), code = new Set(), indices = new Set();
  let brackets = 0, directives = 0, first = '', guard = '', macros = false;
  for (const { t, v } of tokens) {
    if (t === 'id') {
      code.add(v);
      if (brackets) indices.add(v);
    } else if (t === 'preproc') {
      const directive = DIRECTIVE.exec(v)?.[1];
      const names = words(v).slice(1);
      // 与预处理器同一口径：开头的 #ifndef X 紧跟 #define X。
      if (++directives === 1 && directive === 'ifndef') first = names[0];
      else if (directives === 2 && directive === 'define' && names[0] === first) guard = first;
      if (directive === 'define' && names[0] !== guard) macros = true;
      if (CONDITIONS.has(directive)) for (const name of names) conditions.add(name);
      else if (directive === 'define') for (const name of names.slice(1)) { code.add(name); conditions.add(name); indices.add(name); }
    } else if (v === '[') brackets++;
    else if (v === ']') brackets = Math.max(0, brackets - 1);
  }
  // 包含保护恒成立，不参与判断；只有保护宏的头文件也不能说明这个变体的宏取值。
  if (guard) conditions.delete(guard);
  return { conditions, code, indices, macros };
}

/**
 * @param {object} space variantIndex 的结果
 * @param {Array} headers 按扫描顺序；后面的头文件覆盖前面的同名宏，与普通宏表口径一致
 * @param {(file) => {tokens:Array}|undefined} load
 */
export function macroContexts(space, headers, load) {
  const inputs = new Map(), headerUsage = new Map(), order = new Map();
  let known = 0n;
  for (const [i, file] of headers.entries()) {
    const input = load(file);
    if (!input) continue;
    const used = usage(input.tokens);
    inputs.set(file.rel, input);
    headerUsage.set(file.rel, used);
    // 车型自己的定义优先于公共头文件里的缺省值，其余按扫描顺序后者覆盖前者。
    order.set(file.rel, i + (space.size(file.rel) ? headers.length : 0));
    if (space.size(file.rel) && used.macros) known |= space.mask(file.rel);
  }
  // 头文件已读过，交还给主循环以免再做一次词法分析。
  const take = (file) => {
    const input = inputs.get(file.rel);
    inputs.delete(file.rel);
    return input;
  };
  if (!known) return { take };

  const layers = new Map(); // 宏名 → 头文件 → [{ worlds, def }]，def 为 null 表示在这里取消定义
  const resolved = new Map(), reach = new Map();
  /** 每个世界取优先级最高的那份定义，得到互不相交的若干组。 */
  const entriesOf = (name) => {
    if (!resolved.has(name)) {
      const entries = [];
      let open = space.all;
      for (const [, parts] of [...layers.get(name) || []].sort(([a], [b]) => order.get(b) - order.get(a))) {
        for (const { worlds, def } of parts) if (worlds & open) entries.push({ worlds: worlds & open, def });
        for (const { worlds } of parts) open &= ~worlds;
      }
      resolved.set(name, entries);
    }
    return resolved.get(name);
  };
  const groupsOf = (name, worlds) => {
    const groups = new Map();
    let rest = worlds;
    for (const entry of entriesOf(name)) {
      const overlap = entry.worlds & worlds;
      if (!overlap) continue;
      rest &= ~overlap;
      const key = signature(entry.def);
      if (groups.has(key)) groups.get(key).worlds |= overlap;
      else groups.set(key, { worlds: overlap, def: entry.def });
    }
    if (rest & known) {
      if (groups.has('')) groups.get('').worlds |= rest & known;
      else groups.set('', { worlds: rest & known, def: null });
    }
    return [...groups.values()];
  };
  const isSplit = name => layers.has(name) && groupsOf(name, known).length > 1;
  /** 展开一个名字会碰到的、取值随变体变化的宏。 */
  const splitNames = (name, trail = new Set()) => {
    if (reach.has(name)) return reach.get(name);
    if (trail.has(name) || !layers.has(name)) return [];
    trail.add(name);
    const found = new Set(isSplit(name) ? [name] : []);
    for (const { def } of entriesOf(name)) for (const token of def?.body || []) {
      if (token.t === 'id' && token.v !== name) for (const split of splitNames(token.v, trail)) found.add(split);
    }
    trail.delete(name);
    if (!trail.size) reach.set(name, [...found]);
    return [...found];
  };
  const isConstant = name => entriesOf(name).every(({ def }) => !def || (def.params === null && !def.body.some(token => token.t === 'id')));
  const indexed = name => entriesOf(name).some(({ def }) => def?.body.some(token => token.v === '['));
  /** 决定这份文件如何分组的宏。只当数字用的宏不会改变调用目标，不必为它重复展开。 */
  const decisive = ({ conditions, code, indices }) => {
    const names = new Set();
    for (const used of [conditions, indices]) for (const name of used) for (const split of splitNames(name)) names.add(split);
    for (const name of code) for (const split of splitNames(name)) if (!isConstant(split) || indexed(name)) names.add(split);
    return names;
  };
  const partition = (worlds, names) => {
    let parts = [worlds];
    for (const name of names) parts = parts.flatMap((part) => {
      const groups = groupsOf(name, part).map(group => group.worlds);
      // 没有任何宏头文件的变体无从判断，跟随第一组，不单独当成「未定义」。
      const silent = part & ~groups.reduce((mask, group) => mask | group, 0n);
      if (silent && groups.length) groups[0] |= silent;
      return groups.length ? groups : [part];
    });
    // 按取值次序排列，与头文件的扫描先后无关。
    return parts.sort((a, b) => ((a & -a) < (b & -b) ? -1 : 1));
  };

  let views = null;
  const lookup = (name, worlds) => {
    const groups = groupsOf(name, worlds);
    return groups.length === 1 ? groups[0].def ?? undefined : undefined;
  };
  /** 一组世界共用的宏表；取值不一致的宏视为未知，不拿某个车型的值冒充。 */
  const base = (worlds) => {
    const visible = worlds & known || worlds;
    let view = views?.get(visible);
    if (views && !view) {
      // 建表完成后每组世界只展平一次，逐标识符查询与普通宏表同样快。
      views.set(visible, view = new Map());
      for (const name of layers.keys()) { const def = lookup(name, visible); if (def) view.set(name, def); }
    }
    const get = view ? name => view.get(name) : name => (layers.has(name) ? lookup(name, visible) : undefined);
    return { get, isUnknown: name => !get(name) && !(isSplit(name) && groupsOf(name, visible).length === 1) };
  };
  /** 只裁决取值随变体而变的条件；其余分支照旧全部保留并标注条件。 */
  const decide = scope => (directive, expression, line) => {
    const seen = new Set();
    const depends = (name) => {
      if (splitNames(name).length) return true;
      if (seen.has(name)) return false;
      seen.add(name);
      return (scope.get(name, line)?.body || []).some(token => token.t === 'id' && depends(token.v));
    };
    const names = words(expression);
    if (!names.some(depends)) return undefined;
    if (directive === 'ifdef' || directive === 'ifndef') {
      return scope.isUnknown(names[0], line) ? undefined : Boolean(scope.get(names[0], line)) === (directive === 'ifdef');
    }
    const value = evalPreprocExpr(expression, scope, line);
    return value === undefined ? undefined : value !== 0;
  };
  const expand = (file, input, worlds) => {
    const scope = fileMacroScope(base(worlds), new Map(), { trackPositions: true });
    return { worlds, scope, ...preprocess(input.tokens, scope, file.rel, { decide: decide(scope) }) };
  };

  // 公共头文件的条件可能取决于排在后面的车型头文件，重复到取值稳定为止。
  const own = new Map();
  let pending = headers.filter(file => inputs.has(file.rel));
  for (let round = 0; round < 4 && pending.length; round++) {
    let changed = false;
    for (const file of pending) {
      const next = new Map();
      for (const worlds of partition(space.mask(file.rel), decisive({ conditions: headerUsage.get(file.rel).conditions, code: [], indices: [] }))) {
        for (const [name, def] of expand(file, inputs.get(file.rel), worlds).scope.changes) {
          if (!next.has(name)) next.set(name, []);
          next.get(name).push({ worlds, def: def || null });
        }
      }
      const before = own.get(file.rel) || new Map();
      const describe = parts => (parts || []).map(({ worlds, def }) => `${worlds}:${signature(def)}`).join('\n');
      for (const name of new Set([...before.keys(), ...next.keys()])) {
        if (describe(before.get(name)) === describe(next.get(name))) continue;
        changed = true;
        if (!layers.has(name)) layers.set(name, new Map());
        if (next.has(name)) layers.get(name).set(file.rel, next.get(name));
        else layers.get(name).delete(file.rel);
        resolved.delete(name);
      }
      own.set(file.rel, next);
      reach.clear();
    }
    if (!changed) break;
    pending = headers.filter(file => inputs.has(file.rel) && decisive({ ...headerUsage.get(file.rel), code: [], indices: [] }).size);
  }
  views = new Map();

  return {
    take,
    /** 主记录沿用普通口径保留全部条件分支，只是宏取自文件所在的变体。 */
    baseFor: file => base(space.mask(file.rel)),
    /** 全文展开用的宏表：取值随变体变化的宏会改变代码时每组世界一张，否则只有一张。 */
    basesFor(file, input) {
      return partition(space.mask(file.rel), decisive({ ...usage(input.tokens), conditions: [] })).map(base);
    },
    /** 随变体变化的宏会影响这份文件的调用时，逐组重新展开；null 表示主记录已经准确。 */
    variantsOf(file, input) {
      const used = usage(input.tokens), names = decisive(used);
      if (!names.size) return null;
      const parts = partition(space.mask(file.rel), names);
      if (parts.length === 1 && ![...used.conditions].some(name => splitNames(name).length)) return null;
      return parts.map(worlds => expand(file, input, worlds));
    },
    /** 一组世界里某个宏的全部定义，写法相同的各车型定义都列出。 */
    definitions: (name, worlds) => entriesOf(name).filter(({ def, worlds: at }) => def && (at & worlds)).map(({ def }) => def),
  };
}
