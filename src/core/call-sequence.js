// 同一调用者按源码语句分组。单链嵌套实参先于外层调用，同级实参保留在同一组。
const cache = new WeakMap();
const callKinds = new Set(['direct', 'macro', 'fnptr']);

/** 记下每个调用在函数体中的位置。之后去掉若干调用时，剩下的位置仍可直接分组。 */
export function callSites(tokens, calls) {
  if (!calls.length) return [];
  const sites = new Map(), closeParen = new Map(), stack = [];
  let statement = 0;
  for (const [i, token] of tokens.entries()) {
    sites.set(`${token.line}:${token.col}`, { i, statement });
    if (token.v === '(') stack.push(i);
    if (token.v === ')') closeParen.set(stack.pop(), i);
    if (token.v === ';' || token.v === '{' || token.v === '}') statement++;
  }
  return calls.map((call) => {
    const site = sites.get(`${call.line}:${call.col}`);
    if (!site) return null;
    // close 只对直接写在源码里的调用存在，宏展开出来的调用没有自己的括号。
    const direct = tokens[site.i].v === call.callee && tokens[site.i + 1]?.v === '(';
    return { i: site.i, statement: site.statement, ...(direct && { close: closeParen.get(site.i + 1) ?? -1 }) };
  });
}

export function groupCalls(calls, sites) {
  const statements = [];
  let prior;
  for (const [n, call] of calls.entries()) {
    const site = sites[n];
    if (!statements.length || site?.statement !== prior) statements.push([]);
    statements.at(-1).push({ call, site });
    prior = site?.statement;
  }
  let ordinal = 0;
  for (const entries of statements) {
    const nested = entries.length > 1 && entries.every(({ site }, n) => {
      if (site?.close === undefined) return false;
      if (!n) return true;
      const parent = entries[n - 1].site;
      return parent.i < site.i && site.i < parent.close;
    });
    if (nested) {
      for (const { call } of entries.reverse()) call.orderGroup = ++ordinal;
    } else {
      ordinal++;
      for (const { call } of entries) call.orderGroup = ordinal;
    }
  }
}

export function callSequence(model, id) {
  if (!cache.has(model)) cache.set(model, new Map());
  const sequences = cache.get(model);
  if (sequences.has(id)) return sequences.get(id);
  const groups = [];
  for (const call of model._index.outAdj.get(id) || []) {
    if (!call.orderGroup || !callKinds.has(call.kind)) continue;
    const index = call.orderGroup - 1;
    (groups[index] ||= []).push({ to: call.to, name: call.callee, line: call.line, cond: call.cond });
  }
  sequences.set(id, groups);
  return groups;
}

/**
 * 按同一调用者内各被调函数首次出现的位置连续编号（1..K）。
 * - 重复调用只记录第一次出现，不额外占号，也不追加重复序号；
 * - 若传入 visibleTargets（当前画布中的节点集合），只对画布中可见的被调函数编号。
 */
export function callNumbers(groups, visibleTargets = null) {
  const byTarget = new Map();
  if (!groups.length) return byTarget;
  for (const calls of groups) {
    if (!calls) continue;
    for (const { to } of calls) {
      if (visibleTargets && !visibleTargets.has(to)) continue;
      if (!byTarget.has(to)) {
        byTarget.set(to, [String(byTarget.size + 1)]);
      }
    }
  }
  if (byTarget.size < 2) byTarget.clear();
  return byTarget;
}
