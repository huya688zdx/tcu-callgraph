import { collectArgs } from './lexer.js';
import { matchBrace, statementEnd } from './extract.js';
import { macroTable } from './preproc.js';
import { numericConstant, scheduleConfig, unwrap } from './tcu-schedule.js';
import { exclusive, linkTargets, nodeWorlds, splitWorlds, stepWorlds, variantIndex, variantsOf } from './variants.js';

// 任务名给出标称周期。沿整个工程的调用图传播，条件调用只表示可能运行于该任务。
const cache = new WeakMap();
const catalogs = new WeakMap();
const callKinds = new Set(['direct', 'macro', 'fnptr']);
const taskName = /(?:^|_)(?:task|cyclic|periodic|runnable)(?=_|\d|$)/i;
const isrName = /(?:^|_)(?:isr|irq|handler|interrupt)(?=_|\d|$)/i;
const period = /(\d+)\s*(ms|us|µs|s)(?=$|_)/i;
const unitUs = { s: 1000000, ms: 1000, us: 1, 'µs': 1 };

// 调度器显式指定的函数可使用任意名称，值为入口函数在实参里的位置。只解析能唯一绑定到定义的直接标识符。
const registrations = new Map([
  ['xTaskCreate', 0], ['xTaskCreatePinnedToCore', 0], ['xTaskCreateStatic', 0], ['xTaskCreateStaticPinnedToCore', 0],
  ['xTaskCreateAffinitySet', 0], ['xTimerCreate', 4], ['xTimerCreateStatic', 4],
  ['osThreadNew', 0], ['osTimerNew', 0], ['osThreadDef', 1], ['osThreadStaticDef', 1], ['osTimerDef', 1],
  ['ActivateTask', 0], ['ChainTask', 0],
  ['tx_thread_create', 2], ['tx_timer_create', 2],
  ['rt_thread_init', 2], ['rt_thread_create', 1], ['rt_timer_init', 2], ['rt_timer_create', 1],
  ['OSTaskCreate', 0], ['OSTaskCreateExt', 0], ['os_tsk_create', 0], ['os_sys_init', 0],
  ['k_thread_create', 3], ['pthread_create', 2],
]);
// 软件定时器自带周期：周期实参的位置，以及值为 0 / pdFALSE 时表示只触发一次的实参位置。
const timerPeriods = new Map([
  ['xTimerCreate', { period: 1, reload: 2 }], ['xTimerCreateStatic', { period: 1, reload: 2 }],
  ['tx_timer_create', { period: 5, unit: 'TX_TIMER_TICKS_PER_SECOND' }],
]);
// 延时接口：时长实参的位置和单位。unit 为宏名时表示每秒的 tick 数，'ms' 表示毫秒。
const delays = new Map([
  ['vTaskDelay', { index: 0, unit: 'configTICK_RATE_HZ' }], ['vTaskDelayUntil', { index: 1, unit: 'configTICK_RATE_HZ' }],
  ['xTaskDelayUntil', { index: 1, unit: 'configTICK_RATE_HZ' }], ['osDelay', { index: 0, unit: 'cmsis' }],
  ['tx_thread_sleep', { index: 0, unit: 'TX_TIMER_TICKS_PER_SECOND' }],
  ['HAL_Delay', { index: 0, unit: 'ms' }], ['rt_thread_mdelay', { index: 0, unit: 'ms' }],
  ['k_msleep', { index: 0, unit: 'ms' }], ['k_sleep', { index: 0, unit: null }],
]);
// 返回当前毫秒数的接口；FreeRTOS 的 tick 计数只有和 pdMS_TO_TICKS 搭配时才知道单位。
const clocks = new Map([['HAL_GetTick', 'ms'], ['millis', 'ms'], ['k_uptime_get_32', 'ms'], ['rt_tick_get_millisecond', 'ms'],
  ['osKernelGetTickCount', 'configTICK_RATE_HZ'], ['osKernelSysTick', 'configTICK_RATE_HZ'],
  ['xTaskGetTickCount', 'configTICK_RATE_HZ'], ['tx_time_get', 'TX_TIMER_TICKS_PER_SECOND']]);

const irqOff = /^(?:DisableAllInterrupts|__disable_irq)$/;
const irqOn = /^(?:EnableAllInterrupts|__enable_irq)$/;
const enter = /^(?:SuspendAllInterrupts|EnterCritical|taskENTER_CRITICAL|SchM_Enter_(.+))$/;
const leave = /^(?:ResumeAllInterrupts|ExitCritical|taskEXIT_CRITICAL|SchM_Exit_(.+))$/;
const lockFamily = (name, match) => match[1] ?? name.replace(/Suspend|Resume|Enter|Exit|ENTER|EXIT/, '');
const joinedLock = Symbol('保护方式随分支变化');
const mergeLocks = (target, ...paths) => {
  const common = [...paths[0]].map(([key, depth]) => [
    key, paths.reduce((min, path) => Math.min(min, path.get(key) || 0), depth),
  ]);
  const protectedOnEveryPath = paths.every(path => path.size > 0);
  target.clear();
  for (const [key, depth] of common) if (depth) target.set(key, depth);
  if (!target.size && protectedOnEveryPath) target.set(joinedLock, 1);
};

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

function compatible(a, b) {
  if (a.elapsedUs || b.elapsedUs || a.counter !== b.counter || a.version !== b.version || a.rem == null || b.rem == null) return true;
  const divisor = gcd(a.divider, b.divider);
  return a.rem % divisor === b.rem % divisor;
}
const counterWrites = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '++', '--']);

function dividerCondition(parts, constant) {
  const condition = unwrap(parts.map(t => t.v));
  const operator = condition.findIndex(v => v === '==' || v === '>=');
  if (operator < 0) return null;
  const lhs = condition.slice(0, operator);
  const left = unwrap(lhs);
  const right = constant(condition.slice(operator + 1));
  if (right == null || !/^[A-Za-z_]\w*$/.test(left[0] === '++' ? left[1] : left[0])) return null;
  if (condition[operator] === '>=') {
    return left[0] === '++' && left.length === 2 && right > 1 ? { counter: left[1], divider: right, min: right, reset: true } : null;
  }
  const [counter, op, ...amount] = left;
  const n = constant(amount);
  if (op === '%' && n > 1) return { counter, divider: n, rem: right, impossible: right >= n };
  if (op === '&' && lhs[0] === '(' && n > 0 &&
      (BigInt(n) & (BigInt(n) + 1n)) === 0n && Number.isSafeInteger(n + 1)) {
    return { counter, divider: n + 1, mask: n, rem: right, impossible: right > n };
  }
  return null;
}

/**
 * 超级循环的软件定时：if (HAL_GetTick() - last >= 10) { last = HAL_GetTick(); Task(); }
 * 分支里必须更新 last，否则只是超时判断。
 */
function elapsedCondition(parts, constant, isClock) {
  const words = unwrap(parts.map(t => t.v));
  const operator = words.findIndex(v => v === '>=' || v === '>');
  if (operator < 0) return null;
  let left = unwrap(words.slice(0, operator));
  if (/^u?int32_t$|^TickType_t$/.test(left[1]) && left[0] === '(' && left[2] === ')') left = unwrap(left.slice(3));
  const minus = left.lastIndexOf('-');
  const last = left.slice(minus + 1).join('');
  const now = unwrap(left.slice(0, minus));
  if (minus < 1 || !/^[A-Za-z_][\w.>\-[\]]*$/.test(last)) return null;
  const unit = isClock(now);
  const us = unit !== undefined && constant(words.slice(operator + 1), unit);
  return us ? { counter: now[0] + (now.length > 1 ? '()' : ''), last, elapsedUs: us } : null;
}

/** 按 C 语句确定分频分支范围，调用位置区分同一行的条件调用和无条件调用。 */
function schedulingEvidence(fn, tokens, fileMacros, calls) {
  const increments = new Map();
  const incrementLines = new Map();
  const writes = new Map();
  const dividers = [];
  const locals = new Set(fn.params || []);
  const staticLocals = new Set();
  const shadowed = new Set();
  const resets = new Map();
  const callSites = new Set(calls.map(c => `${c.line}:${c.col}`));
  const onceSites = new Set();
  const guardAccess = tokens.some(t => irqOff.test(t.v) || enter.test(t.v)) ? new Map() : null;
  let bypass = false;
  let blockDepth = 0;
  const recordIncrement = (counter, lines) => {
    increments.set(counter, (increments.get(counter) || 0) + 1);
    incrementLines.set(counter, lines);
  };
  const recordWrite = counter => writes.set(counter, (writes.get(counter) || 0) + 1);
  const numberAt = (parts, index) => numericConstant(parts, name => fileMacros?.get(name, tokens[index].line), fn.file);
  const value = i => tokens[i]?.v;
  // now = HAL_GetTick(); 之后用 now 比较和直接调用等价。
  const clockNames = new Map();
  for (let i = 0; i + 4 < tokens.length; i++) {
    if (tokens[i].t === 'id' && value(i + 1) === '=' && clocks.has(value(i + 2)) && value(i + 3) === '(') clockNames.set(value(i), clocks.get(value(i + 2)));
  }
  const isClock = words => words[1] === '(' && words[2] === ')' && words.length === 3 ? clocks.get(words[0])
    : words.length === 1 ? clockNames.get(words[0]) : undefined;
  const elapsedGate = (condition, start, end, i) => {
    const gate = elapsedCondition(condition, (words, unit) => durationUs(words, unit, name => fileMacros?.get(name, tokens[i].line), fn.file), isClock);
    if (!gate) return null;
    const wanted = gate.last.match(/\w+|->|[^\w\s]/g);
    for (let k = start; k < end; k++) {
      if (wanted.every((word, n) => value(k + n) === word) && ['=', '+='].includes(value(k + wanted.length))) {
        return { counter: gate.counter, elapsedUs: gate.elapsedUs };
      }
    }
    return null;
  };
  const recordWrites = (first, last) => {
    for (let k = first; k < last; k++) {
      if (tokens[k].t !== 'id' || ['.', '->'].includes(value(k - 1))) continue;
      if (counterWrites.has(value(k + 1)) || ['++', '--'].includes(value(k - 1))) recordWrite(value(k));
    }
  };
  let nesting = 0;
  const visit = (i, end, depth, guards, locks, jumps) => {
    while (i < end) i = statement(i, end, depth, guards, locks, jumps);
  };
  const recordAccess = (i, end, guards, locks) => {
    for (let k = i; k < end; k++) {
      const t = tokens[k];
      if (t.t !== 'id') continue;
      if (guards.length && callSites.has(`${t.line}:${t.col}`)) dividers.push({
        line: t.line, col: t.col, gates: guards,
      });
      if (!guardAccess || value(k + 1) === '(') continue;
      if (!guardAccess.has(t.v)) guardAccess.set(t.v, new Map());
      const lines = guardAccess.get(t.v);
      lines.set(t.line, (lines.get(t.line) ?? true) && locks.size > 0);
    }
  };
  function statement(i, end, depth, guards, locks, jumps) {
    // 正常代码嵌套不过几十层；机器生成或残缺源码再深也不能耗尽调用栈。
    if (nesting >= 200) {
      const next = Math.min(end, Math.max(i + 1, statementEnd(tokens, i, end)));
      recordWrites(i, next);
      locks.clear();
      return next;
    }
    nesting++;
    try { return visitStatement(i, end, depth, guards, locks, jumps); }
    finally { nesting--; }
  }
  function visitStatement(i, end, depth, guards, locks, jumps) {
    const op = value(i);
    if (op === '{') {
      const close = matchBrace(tokens, i);
      if (close < 0) return end;
      blockDepth++;
      visit(i + 1, close, depth, guards, locks, jumps);
      blockDepth--;
      return close + 1;
    }
    if (['if', 'for', 'while', 'switch'].includes(op) && value(i + 1) === '(') {
      const [args, start] = collectArgs(tokens, i + 1);
      recordAccess(i + 2, Math.min(start - 1, end), guards, locks);
      recordWrites(i + 2, Math.min(start - 1, end));
      let gate = op === 'if' && args.length === 1 ? dividerCondition(args[0], p => numberAt(p, i)) : null;
      if (gate?.reset) {
        const close = value(start) === '{' ? matchBrace(tokens, start) : start;
        // 清零必须是进入该分支后执行的首条语句。
        const reset = close > start && value(start + 1) === gate.counter && value(start + 2) === '=' &&
          numberAt([value(start + 3)], start) === 0 && value(start + 4) === ';';
        if (reset && !depth && !bypass && !tokens[i].cond) {
          const increment = args[0].find(t => t.v === gate.counter);
          recordIncrement(gate.counter, [increment.line, tokens[start + 1].line]);
          resets.set(gate.counter, gate.divider);
        }
        else gate = null;
      }
      if (!gate && op === 'if' && args.length === 1) gate = elapsedGate(args[0], start, statementEnd(tokens, start, end), i);
      if (gate) {
        gate.version = writes.get(gate.counter) || 0;
        if (guards.some(previous => !compatible(previous, gate))) gate.impossible = true;
      }
      const nested = gate ? [...guards, gate] : guards;
      const yes = new Map(locks), no = new Map(locks);
      const branchJumps = op === 'if' ? jumps : { break: [], continue: op === 'switch' ? jumps?.continue : [] };
      if (op === 'while' || op === 'for') discardLoopLocks(start, statementEnd(tokens, start, end), yes);
      const next = statement(start, end, depth + 1, nested, yes, branchJumps);
      const after = op === 'if' && value(next) === 'else'
        ? statement(next + 1, end, depth + 1, guards, no, jumps) : next;
      const truth = op === 'if' && args.length === 1 ? numberAt(args[0].map(t => t.v), i) : null;
      if (gate?.impossible || truth === 0) mergeLocks(locks, no);
      else if (truth != null) mergeLocks(locks, yes);
      else mergeLocks(locks, yes, no, ...(op === 'if' ? [] : branchJumps.break),
        ...(op === 'while' || op === 'for' ? branchJumps.continue : []));
      return after;
    }
    if (op === 'do') {
      const start = i + 1;
      // do-while(0) 执行一次，其余循环可能以不同中断状态重入。
      const tail = statementEnd(tokens, start, end);
      const condition = value(tail) === 'while' && value(tail + 1) === '('
        ? collectArgs(tokens, tail + 1)[0][0] : null;
      if (!condition || numberAt(condition.map(t => t.v), i) !== 0) discardLoopLocks(start, tail, locks);
      const loopJumps = { break: [], continue: [] };
      const next = statement(start, end, depth + 1, guards, locks, loopJumps);
      mergeLocks(locks, locks, ...loopJumps.continue);
      if (value(next) !== 'while' || value(next + 1) !== '(') return next;
      const [, after] = collectArgs(tokens, next + 1);
      recordAccess(next + 2, Math.min(after - 1, end), guards, locks);
      recordWrites(next + 2, Math.min(after - 1, end));
      mergeLocks(locks, locks, ...loopJumps.break);
      return value(after) === ';' ? after + 1 : after;
    }
    if (op === 'case' || op === 'default' || value(i + 1) === ':') {
      let colon = i + 1;
      while (colon < end && value(colon) !== ':') colon++;
      locks.clear();
      return colon + 1;
    }
    let stop = i;
    while (stop < end && value(stop) !== ';') stop++;
    const parts = tokens.slice(i, stop).map(t => t.v);
    const lhs = parts.slice(0, parts.includes('=') ? parts.indexOf('=') : parts.length);
    const id = /^[A-Za-z_]\w*$/;
    const declaration = lhs.length >= 2 && id.test(lhs.at(-1)) &&
      lhs.every(word => id.test(word) || word === '*') && !['return', 'goto', 'case'].includes(lhs[0]);
    if (declaration) {
      // 内层同名声明可能与分频条件指向不同对象，不能用函数范围的名称配对。
      if (depth || blockDepth || locals.has(lhs.at(-1))) shadowed.add(lhs.at(-1));
      locals.add(lhs.at(-1));
      if (lhs.includes('static')) staticLocals.add(lhs.at(-1));
      // 初始化表达式也可能给已有计数器赋值。
      recordWrites(i + lhs.length + 1, stop);
    } else recordWrites(i, stop);
    if (depth === guards.length && !bypass && !tokens[i].cond) {
      // 整条调用语句仅受已识别的分频门控。循环、其他条件、短路和跳转可改变执行次数。
      const start = op === 'return' ? i + 1 : i;
      if (tokens[start]?.t === 'id' && value(start + 1) === '(' && collectArgs(tokens, start + 1)[1] === stop) {
        onceSites.add(`${tokens[start].line}:${tokens[start].col}`);
      }
    }
    if (!depth && !bypass && !tokens[i].cond) {
      if (parts.length === 2 && parts[0] === '++' && id.test(parts[1])) recordIncrement(parts[1], [tokens[i + 1].line]);
      if (parts.length === 2 && parts[1] === '++' && id.test(parts[0])) recordIncrement(parts[0], [tokens[i].line]);
      if (parts[1] === '+=' && id.test(parts[0]) && numberAt(parts.slice(2), i) === 1) recordIncrement(parts[0], [tokens[i].line]);
    }
    if (parts.some(word => ['return', 'goto'].includes(word))) bypass = true;
    recordAccess(i, stop, guards, locks);
    if (parts[1] === '(') {
      const open = enter.exec(op), close = leave.exec(op);
      if (!tokens[i].cond && irqOff.test(op)) locks.set('irq', 1);
      if (irqOn.test(op)) locks.clear();
      if (open && !tokens[i].cond) {
        const key = lockFamily(op, open);
        locks.set(key, (locks.get(key) || 0) + 1);
      }
      if (close) {
        locks.delete(joinedLock);
        const key = lockFamily(op, close), remaining = (locks.get(key) || 0) - 1;
        if (remaining > 0) locks.set(key, remaining);
        else locks.delete(key);
      }
    }
    if ((op === 'break' || op === 'continue') && !guards.some(gate => gate.impossible)) {
      jumps?.[op]?.push(new Map(locks));
    }
    if (['break', 'continue', 'goto', 'return'].includes(op)) locks.clear();
    return stop + 1;
  }
  function discardLoopLocks(start, end, locks) {
    for (let i = start; i < end; i++) {
      const op = value(i), close = leave.exec(op);
      if (irqOn.test(op)) locks.clear();
      if (close) {
        locks.delete(joinedLock);
        locks.delete(lockFamily(op, close));
      }
    }
  }
  visit(0, tokens.length, 0, [], new Map());
  // 向后跳转可以重复执行位于 goto 前的调用点。
  if (onceSites.size && !tokens.some(t => t.v === 'goto')) {
    for (const call of calls) if (call.kind === 'direct' && onceSites.has(`${call.line}:${call.col}`)) {
      call.onceWhenGatesMatch = true;
    }
  }
  const bindLocal = gate => ({ ...gate, local: locals.has(gate.counter) });
  const counterIncrements = [...increments].filter(([counter, count]) =>
    count === 1 && !shadowed.has(counter) && writes.get(counter) === (resets.has(counter) ? 2 : 1) &&
    (!locals.has(counter) || staticLocals.has(counter)))
    .map(([counter]) => bindLocal({ counter, lines: incrementLines.get(counter), resetDivider: resets.get(counter) }));
  const callDividers = dividers.map(({ line, col, gates }) => ({ line, col, gates: gates.map(({ version, ...gate }) => bindLocal(gate)) }));
  const criticalAccess = guardAccess && [...guardAccess].flatMap(([name, lines]) => {
    const guarded = [...lines].filter(([, protectedLine]) => protectedLine).map(([line]) => line);
    return guarded.length ? [[name, guarded]] : [];
  });
  return { counterIncrements, callDividers, criticalAccess };
}

export function collectTaskEvidence(fn, tokens, fileMacros, calls = []) {
  const found = [];
  const intervals = [];
  const macroAt = i => name => fileMacros?.get(name, tokens[i].line);
  let loopEnd = -1;
  for (let i = 0; i < tokens.length; i++) {
    const api = tokens[i].v;
    if (tokens[i + 1]?.v !== '(') continue;
    if (api === 'while' || api === 'for') {
      const [args, body] = collectArgs(tokens, i + 1);
      const condition = unwrap(args[0]?.map(t => t.v) || []).join('');
      if (api === 'while' ? /^(?:1[uUlL]*|true)$/.test(condition) : condition === ';;') {
        let end = body;
        if (tokens[body]?.v === '{') end = matchBrace(tokens, body);
        else while (end < tokens.length && tokens[end].v !== ';') end++;
        loopEnd = Math.max(loopEnd, end);
      }
    } else if (registrations.has(api)) {
      const [args] = collectArgs(tokens, i + 1);
      const words = args.map(arg => unwrap(arg.map(t => t.v)));
      let index = registrations.get(api);
      // uC/OS-III 的 OSTaskCreate(&tcb, "name", entry, ...) 比 uC/OS-II 多两个实参。
      if (api === 'OSTaskCreate' && words[0]?.[0] === '&') index = 2;
      const name = /^&?([A-Za-z_]\w*)$/.exec((words[index] || []).join(''))?.[1];
      const timer = timerPeriods.get(api);
      const once = timer?.reload !== undefined && ['0', 'pdFALSE', 'false'].includes((words[timer.reload] || []).join(''));
      const us = timer && !once ? durationUs(words[timer.period] || [], timer.unit, macroAt(i), fn.file) : null;
      if (name) found.push({ name, source: `${api} · ${fn.file}:${tokens[i].line}`, ...(us && { us }) });
    } else if (delays.has(api)) {
      const [args] = collectArgs(tokens, i + 1);
      const argument = args[delays.get(api).index];
      if (argument) {
        const delay = { api, argument: argument.map(t => t.v), inLoop: i < loopEnd,
          evidence: `${api} · ${fn.file}:${tokens[i].line}` };
        if (fileMacros) delay.resolved = resolveDelay(delay, macroAt(i), fn.file);
        intervals.push(delay);
      }
    }
  }
  const evidence = schedulingEvidence(fn, tokens, fileMacros, calls);
  return found.length || intervals.length || evidence.counterIncrements.length || evidence.callDividers.length ||
    evidence.criticalAccess?.length ? { registrations: found, intervals, ...evidence } : null;
}

export function applyTaskEvidence(fn, evidence, byName, space = variantIndex(null)) {
  if (!evidence) return;
  for (const registration of evidence.registrations) {
    // 公共代码注册的任务在各车型各有实现时，每个实现都是任务入口。
    for (const target of linkTargets(space, byName.get(registration.name) || [], fn.file)) {
      target.taskRegistration = registration.source;
      if (registration.us) target.registeredPeriodUs = registration.us;
    }
  }
  if (evidence.intervals.length) fn.taskDelays = evidence.intervals;
  if (evidence.counterIncrements.length) fn.counterIncrements = evidence.counterIncrements;
  if (evidence.callDividers.length) fn.callDividers = evidence.callDividers;
  if (evidence.criticalAccess?.length) fn.criticalAccess = evidence.criticalAccess;
}

export function captureTaskEvidence(fn, tokens, byName) {
  applyTaskEvidence(fn, collectTaskEvidence(fn, tokens), byName);
}

const tickWrappers = { pdMS_TO_TICKS: 1000, K_MSEC: 1000, K_SECONDS: 1000000, K_USEC: 1 };
/** 时长表达式换算成微秒：pdMS_TO_TICKS(n)、K_MSEC(n)、n / portTICK_PERIOD_MS，或带单位的常量。 */
function durationUs(argument, unit, findMacro, file) {
  const arg = unwrap(argument);
  const wrapper = tickWrappers[arg[0]];
  let value, scale;
  if (wrapper && arg[1] === '(') [value, scale] = [arg.slice(1), wrapper];
  else if (arg.at(-2) === '/' && ['portTICK_PERIOD_MS', 'portTICK_RATE_MS'].includes(arg.at(-1))) [value, scale] = [arg.slice(0, -2), 1000];
  else if (unit === 'ms' || unit === 'cmsis') [value, scale] = [arg, 1000];
  else {
    const rate = unit && numericConstant([unit], findMacro, file);
    if (!rate) return null;
    [value, scale] = [arg, 1000000 / rate];
  }
  const us = Math.round(numericConstant(value, findMacro, file) * scale);
  return Number.isSafeInteger(us) && us > 0 ? us : null;
}

function resolveDelay({ api, argument, inLoop }, findMacro, file) {
  const arg = unwrap(argument);
  const { unit } = delays.get(api);
  if (arg.at(-2) === '/' && ['portTICK_PERIOD_MS', 'portTICK_RATE_MS'].includes(arg.at(-1))) {
    const numerator = unwrap(arg.slice(0, -2));
    // 周期预算减去本轮耗时，例如 (STEP_TIME - elapsed) / portTICK_PERIOD_MS。
    let depth = 0;
    const minus = numerator.findIndex(token => {
      if (token === '(') depth++;
      if (token === ')') depth--;
      return !depth && token === '-';
    });
    const budget = inLoop && arg[0] === '(' && minus > 0 &&
      numerator.slice(minus + 1).some(token => /^[A-Za-z_]\w*$/.test(token) && numericConstant([token], findMacro, file) === null);
    if (budget) return { us: durationUs(numerator.slice(0, minus), 'ms', findMacro, file), budget, requiresCmsisMillis: false };
  }
  return { us: durationUs(arg, unit, findMacro, file), budget: false,
    requiresCmsisMillis: unit === 'cmsis' && !tickWrappers[arg[0]] };
}

function delayInterval(fn, delays, macros, cmsisMillis) {
  const intervals = delays.map(delay => {
    const { us, budget, requiresCmsisMillis } = delay.resolved ?? resolveDelay(delay, name => macros.get(name), fn.file);
    return { us: requiresCmsisMillis && !cmsisMillis ? null : us, budget, evidence: delay.evidence };
  });
  // 明确的循环预算优先于分支中的等待，例如诊断暂停时的 tick 延时。
  const budgets = intervals.filter(delay => delay.budget && delay.us);
  const values = budgets.length ? budgets : intervals;
  // 多次等待可能顺序执行，参数相同也不足以确定循环周期。
  return values.length === 1 && values[0].us ? values[0] : null;
}

/** 完整任务清单不受当前视图深度、检测建议条数或是否存在调用者限制。 */
export function projectTasks(model) {
  if (catalogs.has(model)) return catalogs.get(model);
  const tasks = [];
  const config = new Map();
  const space = variantsOf(model);
  for (const row of scheduleConfig(model).rows) {
    const candidates = model._index.byName.get(row.name) || [];
    const targets = row.file ? candidates.filter(fn => fn.file === row.file) : candidates;
    if (targets.length > 1 && (space.none || !exclusive(space, targets))) continue;
    for (const { id } of targets) {
      if (!config.has(id)) config.set(id, []);
      config.get(id).push(row);
    }
  }
  const macros = macroTable(model.macros);
  const cmsisMillis = new Set((model.includes || [])
    .filter(entry => /(?:^|[/\\])cmsis_os\.h$/i.test(entry.target)).map(entry => entry.file));
  for (const fn of model.functions) {
    const name = fn.rawName || fn.name;
    const words = name.replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').replace(/([a-z])([A-Z])/g, '$1_$2');
    const match = period.exec(name);
    const taskDelays = fn.taskDelays || [];
    const loopDelays = taskDelays.filter(delay => delay.inLoop);
    // 无限循环里的延时能标记独立任务，即使注册包装通过普通调用进入该函数。
    const kind = fn.isrDeclaration || isrName.test(words) ? 'isr' : 'task';
    const rows = config.get(fn.id) || fn.scheduleRows || [];
    if (!rows.length && !fn.taskRegistration && !fn.taskDeclaration && !taskName.test(words) &&
        !loopDelays.length && kind !== 'isr' && !(match && /(?:^|_)main(?=_|\d|$)/i.test(words))) continue;
    const value = match && Number(match[1]) * unitUs[match[2].toLowerCase()];
    const interval = taskDelays.length
      ? delayInterval(fn, loopDelays.length ? loopDelays : taskDelays, macros, cmsisMillis.has(fn.file))
      : fn.delayInterval;
    const origin = fn.taskRegistration || (fn.isrDeclaration ? `中断入口声明 · ${name}` : fn.taskDeclaration ? `TASK(${name}) 定义`
      : loopDelays.length ? '循环任务' : '入口函数名');
    const nominal = interval?.us ?? fn.registeredPeriodUs ?? (Number.isSafeInteger(value) && value > 0 ? value : null);
    const priority = rows.reduce((max, row) => Math.max(max, row.priority || 0), 0);
    const selected = rows.filter(row => (row.priority || 0) === priority);
    const evidence = selected.length || fn.taskRegistration || fn.isrDeclaration || fn.taskDeclaration || loopDelays.length
      ? 'source' : 'name-hint';
    const seen = new Set();
    for (const row of selected.length ? selected : [{ us: nominal, source: interval ? origin + ' · ' + interval.evidence : origin }]) {
      const us = row.us ?? nominal;
      const entryKind = row.kind === 'isr' ? 'isr' : kind;
      const key = `${entryKind}:${us}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tasks.push({ id: fn.id, name: fn.name, file: fn.file, line: fn.line, us, kind: entryKind, source: row.source, evidence });
    }
  }
  tasks.sort((a, b) => (a.us ?? Infinity) - (b.us ?? Infinity) || a.id.localeCompare(b.id));
  catalogs.set(model, tasks);
  return tasks;
}

function lcm(a, b) {
  if (!a || !b) return a || b;
  return a / gcd(a, b) * b;
}

const contextOrder = (a, b) => (a.us ?? Infinity) - (b.us ?? Infinity) || a.task.localeCompare(b.task);
const contextKey = c => `${c.task}:${c.kind}:${c.us}`;

/** 只有全局计数器的分频需要全工程写者证据，局部静态计数不触发按需 AST。 */
export function needsCounterAnalysis(model) {
  return !model._df && model.functions.some(fn => fn.callDividers?.some(site => site.gates.some(g => !g.local && !g.elapsedUs)));
}

export function taskPeriods(model) {
  const cached = cache.get(model);
  if (cached && cached.df === model._df && cached.index === model._index) return cached.contexts;
  const collected = new Map();
  const space = variantsOf(model), { byId } = model._index;
  const tasks = projectTasks(model);
  const byEntry = new Map();
  for (const task of tasks) {
    if (!byEntry.has(task.id)) byEntry.set(task.id, []);
    byEntry.get(task.id).push(task);
  }
  const tickOwners = new Map();
  const ownIncrements = new Map();
  const df = model._df;
  const complete = df?.fnAccess && !df.failedFiles && !model.warnings?.length &&
    model.functions.every(fn => df.fnAccess.has(fn.id));
  const gatesByFn = new Map();
  for (const fn of model.functions) {
    for (const inc of fn.counterIncrements || []) {
      if (!inc.local) {
        if (!complete || !inc.variable) continue;
        const writers = df.writers.get(inc.variable);
        const write = df.fnAccess.get(fn.id)?.writes.get(inc.variable);
        const definition = df.byId.get(inc.variable);
        // 只认实际绑定的变量和完整写者集，未解析的取地址写入也会打断分频。
        if (!definition || definition.isExtern || writers?.size !== 1 || !writers.has(fn.id) ||
            !write || write.indirect || !inc.lines || [...write.lines].some(line => !inc.lines.includes(line))) continue;
      }
      if (!ownIncrements.has(fn.id)) ownIncrements.set(fn.id, []);
      ownIncrements.get(fn.id).push(inc);
      if (inc.local || inc.resetDivider) continue;
      if (!tickOwners.has(inc.variable)) tickOwners.set(inc.variable, []);
      tickOwners.get(inc.variable).push(fn.id);
    }
    if (fn.callDividers) gatesByFn.set(fn.id, new Map(fn.callDividers.map(site =>
      [`${site.line}:${site.col}`, site.gates])));
  }
  const { tickUs } = scheduleConfig(model);
  const ticks = new Map();
  const incomingCalls = new Map();
  for (const edge of model.edges) if (callKinds.has(edge.kind) && !edge.headerReference) {
    incomingCalls.set(edge.to, (incomingCalls.get(edge.to) || 0) + 1);
  }
  for (const [variable, owners] of tickOwners) {
    if (owners.length !== 1) continue;
    const entries = (byEntry.get(owners[0]) || []).filter(task => task.us);
    if (incomingCalls.has(owners[0])) continue;
    if (entries.length === 1) ticks.set(variable, entries[0]);
    else if (!entries.length && tickUs) ticks.set(variable, { id: owners[0], us: tickUs,
      kind: byEntry.get(owners[0])?.[0]?.kind || 'task', source: 'tcu-schedule.json · tickUs' });
  }

  function propagate(id, source) {
    const queue = [], trails = new Map();
    // 公共函数从每个任务都要走一遍。来源不变时沿用它的记录，不必为每条边拼一个键。
    const trailOf = (source) => {
      const key = `${source?.us}:${source?.kind}:${!!source?.dividers}`;
      if (!trails.has(key)) trails.set(key, { once: new Map(), any: new Map() });
      return trails.get(key);
    };
    // 车型互斥：同一周期经 Z144 到达的公共函数，不会因此带上 Z155 的下游，只为新增的车型再走一次。
    const visit = (id, source, trail, once, reached) => {
      const seen = once ? trail.once : trail.any, before = seen.get(id) || 0n;
      const worlds = reached & ~before;
      if (!worlds) return;
      seen.set(id, before | worlds);
      queue.push({ id, source, trail, once, worlds });
    };
    visit(id, source, trailOf(source), !!source && !incomingCalls.has(id) && byEntry.get(id)?.length === 1, nodeWorlds(space, byId.get(id)));
    for (let i = 0; i < queue.length; i++) {
      const { id, source, trail, once, worlds } = queue[i];
      const fn = byId.get(id);
      if (source) {
        if (!collected.has(id)) collected.set(id, []);
        collected.get(id).push(worlds === nodeWorlds(space, fn) ? source : { ...source, variants: space.keys(worlds) });
      }
      for (const edge of model._index.outAdj.get(id) || []) {
        if (!callKinds.has(edge.kind) || edge.headerReference) continue;
        const onward = stepWorlds(space, worlds, edge, byId.get(edge.to));
        if (!onward) continue;
        const gates = gatesByFn.get(id)?.get(`${edge.line}:${edge.col}`) || [];
        if (gates.some(gate => gate.impossible)) continue;
        let us = source?.us, tick;
        const evidence = [];
        for (const gate of gates) {
          if (gate.elapsedUs) {
            const next = lcm(us, gate.elapsedUs);
            if (!Number.isSafeInteger(next)) continue;
            us = next;
            tick ||= { id, kind: 'task', source: `${gate.counter} · ${fn.file}:${edge.line}` };
            evidence.push({ counter: gate.counter, divider: gate.elapsedUs / 1000, file: fn.file, line: edge.line, col: edge.col });
            continue;
          }
          const own = ownIncrements.get(fn.id)?.some(inc => inc.counter === gate.counter && inc.local === gate.local &&
            (!inc.resetDivider || gate.reset));
          const owner = !own && !gate.local && ticks.get(gate.variable);
          const basis = own && once ? source?.us : owner?.us;
          if (!(basis > 0)) continue;
          const next = lcm(us, basis * gate.divider);
          if (!Number.isSafeInteger(next)) continue;
          us = next;
          tick ||= owner;
          evidence.push({ counter: gate.counter, divider: gate.divider, file: fn.file, line: edge.line, col: edge.col });
        }
        const nextOnce = once && edge.onceWhenGatesMatch === true && evidence.length === gates.length &&
          incomingCalls.get(edge.to) === 1 && !byEntry.has(edge.to);
        if (!evidence.length) {
          if (source) visit(edge.to, source, trail, nextOnce, onward);
          continue;
        }
        // 已有独立入口提供同一周期时，避免把主循环的 tick 再当成一个任务。
        if (!source && byEntry.get(edge.to)?.some(task => task.us === us)) continue;
        const base = source ?? { task: tick.id, kind: tick.kind, source: tick.source };
        const prior = base.dividers || [];
        if (prior.some(item => item.file === fn.file && item.line === edge.line && item.col === edge.col)) continue;
        const divided = { ...base, us, dividers: [...prior, ...evidence] };
        visit(edge.to, divided, trailOf(divided), nextOnce, onward);
      }
    }
  }

  for (const task of tasks.filter(task => task.us)) {
    propagate(task.id, { task: task.id, us: task.us, kind: task.kind, source: task.source });
  }
  if (ticks.size) for (const fn of model.functions) {
    if (/^main$/i.test(fn.name) && gatesByFn.has(fn.id) && !byEntry.get(fn.id)?.some(task => task.us)) {
      propagate(fn.id, null);
    }
  }
  for (const fn of model.functions) {
    if (!collected.has(fn.id) && fn.callDividers?.some(site => site.gates.some(gate => gate.elapsedUs)) && !byEntry.get(fn.id)?.some(task => task.us)) {
      propagate(fn.id, null);
    }
  }
  for (const task of tasks.filter(task => !task.us)) {
    // 已从有周期的调用者进入的普通 *_Task 助手沿用调用上下文。
    // 显式声明或注册的独立任务即使周期未知，也保留它对下游的影响。
    if (task.kind !== 'isr' && task.source === '入口函数名' && collected.get(task.id)?.some(c => c.us)) continue;
    propagate(task.id, { task: task.id, us: task.us, kind: task.kind, source: task.source });
  }
  const contexts = new Map([...collected].map(([id, list]) => {
    const direct = list.filter(c => !c.dividers && c.us);
    // 更快的无分频路径已能触发该函数；ISR 与普通任务仍是不同执行上下文。
    const kept = list.filter(c => !c.dividers || !direct.some(d => d.kind === c.kind && c.us >= d.us &&
      !(space.maskOf(c.variants) & ~space.maskOf(d.variants))));
    return [id, mergeContexts(space, kept)];
  }));
  cache.set(model, { df, index: model._index, contexts });
  return contexts;
}

/** 同一任务同一周期只留一条；只在部分车型成立的合并各自的车型。 */
function mergeContexts(space, list) {
  const unique = new Map();
  for (const c of list) {
    const key = contextKey(c), prior = unique.get(key);
    const kept = !prior || !c.dividers ? c : prior;
    if (space.none) { unique.set(key, kept); continue; }
    const { variants, ...context } = kept;
    const labels = space.keys(space.maskOf(c.variants) | (prior ? space.maskOf(prior.variants) : 0n));
    unique.set(key, labels.length ? { ...context, variants: labels } : context);
  }
  return [...unique.values()].sort(contextOrder);
}

export function periodLabels(contexts) {
  const values = [...new Set(contexts.map(c => c.us).filter(us => us > 0))].sort((a, b) => a - b);
  return values.map(us => us % 1000000 === 0 ? `${us / 1000000}s` : us >= 1000 ? `${us / 1000}ms` : `${us}µs`);
}

/** 只留下所选车型里成立的周期。 */
export function periodsWithin(model, list, worlds) {
  const space = variantsOf(model);
  if (space.none || worlds === undefined || worlds === space.all) return list;
  return list.filter(c => space.maskOf(c.variants) & nodeWorlds(space, model._index.byId.get(c.task)) & worlds);
}

export function nodeTaskPeriods(model, node, contexts = taskPeriods(model)) {
  if (node.kind !== 'var') return contexts.get(node.id) || [];
  const peers = new Set([...(model._df?.readers.get(node.id) || []), ...(model._df?.writers.get(node.id) || [])]);
  const list = [...peers].flatMap(id => contexts.get(id) || []), space = variantsOf(model);
  if (!space.none) return mergeContexts(space, list);
  return [...new Map(list.map(c => [contextKey(c), c])).values()].sort(contextOrder);
}

function crossPeriod(model, node, contexts) {
  const df = model._df;
  if (!df) return null;
  const peers = (index, mode) => [...(index.get(node.id) || [])].flatMap(id => {
    const periods = (contexts.get(id) || []).filter(c => c.us || c.kind === 'isr');
    return periods.length ? [{ id, mode, periods }] : [];
  });
  const signature = c => `${c.kind === 'isr' ? 'isr' : 'task'}:${c.us}`;
  let writers = peers(df.writers, 'writes'), readers = peers(df.readers, 'reads');
  let wp = writers.flatMap(peer => peer.periods), rp = readers.flatMap(peer => peer.periods);
  // 周期不同的读写要出现在同一个车型里才构成跨周期访问。
  const space = variantsOf(model);
  const worldsOf = (c, id) => nodeWorlds(space, model._index.byId.get(id)) & space.maskOf(c.variants);
  const masks = new Set([...writers, ...readers].flatMap(peer => peer.periods.map(c => worldsOf(c, peer.id))));
  const crossing = splitWorlds(space.all, masks).filter((part) => {
    const present = list => list.flatMap(peer => peer.periods.filter(c => worldsOf(c, peer.id) & part));
    const w = present(writers), r = present(readers);
    return w.length && r.length && new Set([...w, ...r].map(signature)).size > 1;
  }).reduce((mask, part) => mask | part, 0n);
  if (!crossing) return null;
  if (!space.none) {
    const within = list => list.map(peer => ({ ...peer, periods: peer.periods.filter(c => worldsOf(c, peer.id) & crossing) })).filter(peer => peer.periods.length);
    writers = within(writers); readers = within(readers);
    wp = writers.flatMap(peer => peer.periods); rp = readers.flatMap(peer => peer.periods);
  }
  const values = periods => [...new Set(periods.map(c => c.us).filter(us => us > 0))].sort((a, b) => a - b);
  const hasIsr = periods => periods.some(c => c.kind === 'isr');
  const protectedAccess = [...writers, ...readers].every(({ id, mode }) => {
    const lines = df.fnAccess?.get(id)?.[mode]?.get(node.id)?.lines;
    const guarded = model._index.byId.get(id)?.criticalAccess?.find(([name]) => name === node.name)?.[1];
    return Boolean(lines?.size && guarded && [...lines].every(line => guarded.includes(line)));
  });
  return { writerUs: values(wp), readerUs: values(rp), hasIsr: hasIsr(wp) || hasIsr(rp), protected: protectedAccess };
}

// 比较图分别取两个完整版本的调用链，避免在合并后的边上串出跨版本任务。
export function withTaskPeriods(nodes, model, comparison, worlds) {
  const after = comparison?.afterModel || model;
  const current = taskPeriods(after);
  const previous = comparison && taskPeriods(comparison.beforeModel);
  const entries = new Set(projectTasks(comparison?.afterModel || model).map(t => t.id));
  // 两个周期分属不同车型时，函数在任何一次构建里都不是多周期。
  const space = variantsOf(after);
  const together = (periods, differ) => periods.some((a, i) => periods.some((b, j) => i < j && differ(a, b) &&
    (space.maskOf(a.variants) & space.maskOf(b.variants) & taskWorlds(a) & taskWorlds(b))));
  const taskWorlds = c => nodeWorlds(space, after._index.byId.get(c.task));
  if (comparison) for (const task of projectTasks(comparison.beforeModel)) entries.add(task.id);
  return nodes.map(n => {
    if (n.headerSymbol || (n.kind === 'var' && !comparison && !after._df)) return n;
    const periods = periodsWithin(after, nodeTaskPeriods(after, n, current), worlds);
    const isIsr = periods.some(c => c.kind === 'isr');
    const cross = n.kind === 'var' && crossPeriod(after, n, current);
    return { ...n, taskEntry: entries.has(n.id), taskPeriods: periods,
      ...(n.kind === 'var' ? (cross ? { crossPeriod: cross } : {}) : {
        isIsr, multiRate: together(periods, (a, b) => a.us && b.us && a.us !== b.us) ||
          (isIsr && together(periods, (a, b) => (a.kind === 'isr') !== (b.kind === 'isr') && (a.kind === 'isr' ? b : a).us > 0)),
      }),
      ...(previous ? { previousTaskPeriods: periodsWithin(comparison.beforeModel, nodeTaskPeriods(comparison.beforeModel, n, previous), worlds) } : {}),
    };
  });
}
