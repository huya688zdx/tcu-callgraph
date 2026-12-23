import { isAlternative } from './variants.js';

// 同一调用者的调用按求值次序分组：嵌套实参先于外层调用，次序未定的同级实参在同一组。
const cache = new WeakMap();
const callKinds = new Set(['direct', 'macro', 'fnptr']);

/**
 * 按 C 的求值次序给每个 token 编号，返回 Int32Array：编号小的先求值，相等表示次序未定。
 * - 实参先于调用本身，同级实参次序未定；
 * - 分号、&&、||、?:、逗号运算符是先后分界；
 * - for 的第三个表达式在循环体之后。
 * 调用的编号记在被调名字上；间接调用 (*fp)(x)、t[i](x) 记在整个被调表达式的首尾 token 上。
 * sites 是会产生调用的 token（包括不带括号的宏），breaks 是自带分号的宏用法的最后一个 token。
 */
export function evaluationRanks(tokens, closeOf, statementEnd, sites, breaks) {
  const ranks = new Int32Array(tokens.length);
  const openOf = new Map();
  const bodyEnds = new Map();
  /** 循环体结束位置。for (;;) for (;;) 逐层共用同一个结尾，一次算好。 */
  const bodyEnd = (start, to) => {
    const starts = [];
    let at = start;
    while (!bodyEnds.has(at) && tokens[at]?.v === 'for' && closeOf[at + 1] > 0) { starts.push(at); at = closeOf[at + 1] + 1; }
    if (!bodyEnds.has(at)) bodyEnds.set(at, statementEnd(tokens, at, to));
    for (const s of starts) bodyEnds.set(s, bodyEnds.get(at));
    return bodyEnds.get(at);
  };
  let frame = { base: 0, end: 0 };
  const stack = [];
  const settle = end => { if (end > frame.end) frame.end = end; };
  const visit = (from, to) => {
    const deferred = []; // 循环体结束处要补算的 for 第三个表达式
    for (let i = from; i < to; i++) {
      while (deferred.length && deferred.at(-1).at === i) resume(deferred.pop());
      const { v, t } = tokens[i];
      ranks[i] = frame.base;
      if (t === 'id') {
        if (sites.has(i) && tokens[i + 1]?.v !== '(') settle(frame.base + 1);
        if (breaks.has(i)) sequence();
        if (v !== 'for' || closeOf[i + 1] < 0 || tokens[i + 1]?.v !== '(') continue;
        const close = closeOf[i + 1];
        let semicolons = 0, step = i + 2;
        for (let depth = 0; step < close && semicolons < 2; step++) {
          const part = tokens[step].v;
          if (part === '(' || part === '[' || part === '{') depth++;
          else if (part === ')' || part === ']' || part === '}') depth--;
          else if (part === ';' && !depth) semicolons++;
        }
        if (semicolons < 2 || close >= to) continue;
        const at = Math.min(to, Math.max(close + 1, bodyEnd(close + 1, to)));
        sequence();
        visit(i + 2, step - 1);
        sequence();
        if (at > close + 1) deferred.push({ at, from: step, to: close });
        else visit(step, close);
        i = close;
        continue;
      }
      switch (v) {
        case '(': case '[':
          stack.push(frame);
          frame = { base: frame.base, end: frame.base, open: i, ...(v === '(' && i > 0 && {
            control: CONTROL.has(tokens[i - 1].v), call: callable(tokens[i - 1]),
          }) };
          break;
        case '{':
          stack.push(frame);
          sequence();
          frame = { base: frame.base, end: frame.base, open: i };
          break;
        case ')': case ']': case '}': {
          if (!stack.length) break;
          const { end, open, call, control } = frame;
          frame = stack.pop();
          openOf.set(i, open);
          if (call) markCallee(open - 1, end);
          settle(call ? end + 1 : end);
          if (v === '}' || control || breaks.has(i)) sequence();
          break;
        }
        case ',': if (!frame.call) sequence(); break;
        case ';': case '&&': case '||': case '?': case ':': sequence();
      }
    }
    while (deferred.length) resume(deferred.pop());
  };
  function sequence() { frame.base = frame.end; }
  function resume(part) { sequence(); visit(part.from, part.to); sequence(); }
  function markCallee(last, rank) {
    ranks[last] = rank;
    const open = openOf.get(last);
    if (open === undefined) return;
    // (fn)(x)、(*fp)(x)、t[i](x)、_Generic(...)(x)
    ranks[open] = rank;
    if (tokens[open].v === '(') ranks[open + 1] = rank;
    if (open) ranks[open - 1] = rank;
  }
  visit(0, tokens.length);
  return ranks;
}

const CONTROL = new Set(['if', 'while', 'switch', 'for']);
const callable = prev => (prev.t === 'id' && !CONTROL.has(prev.v)) || prev.v === ')' || prev.v === ']' || prev.v === '>';

/** steps 是调用在函数体和各层宏展开里的求值编号。前缀相同而较短的一方是外层调用，内层先完成。 */
function compareSteps(a, b) {
  for (let i = 0; i < a.length || i < b.length; i++) {
    const left = a[i] ?? Infinity, right = b[i] ?? Infinity;
    if (left !== right) return left - right;
  }
  return 0;
}

/** 按求值次序分组：组号小的先执行，同组次序未定。 */
export function assignCallGroups(calls) {
  const ordered = calls.map(call => ({ call, steps: call.steps || [] })).sort((a, b) => compareSteps(a.steps, b.steps));
  let group = 0, previous = null;
  for (const { call, steps } of ordered) {
    if (!previous || compareSteps(previous, steps)) group++;
    call.orderGroup = group;
    previous = steps;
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
    (groups[index] ||= []).push({ to: call.to, name: call.callee, line: call.line, cond: call.cond,
      ...(call.variants && { variants: call.variants }), ...(isAlternative(call) && { siteId: call.siteId }) });
  }
  sequences.set(id, groups);
  return groups;
}

/**
 * 按同一调用者内各被调函数首次出现的位置连续编号（1..K）。
 * - 重复调用只记录第一次出现，不额外占号，也不追加重复序号；
 * - 同一处调用的几个候选共用一个序号，后面的调用不因候选多而跳号；
 * - 若传入 visibleTargets（当前画布中的节点集合），只对画布中可见的被调函数编号。
 */
export function callNumbers(groups, visibleTargets = null) {
  const byTarget = new Map();
  if (!groups.length) return byTarget;
  const bySite = new Map();
  let count = 0;
  for (const calls of groups) {
    if (!calls) continue;
    for (const { to, siteId } of calls) {
      if (visibleTargets && !visibleTargets.has(to)) continue;
      if (!byTarget.has(to)) {
        const number = siteId && bySite.get(siteId) || String(++count);
        byTarget.set(to, [number]);
        if (siteId) bySite.set(siteId, number);
      }
    }
  }
  if (count < 2) byTarget.clear();
  return byTarget;
}
