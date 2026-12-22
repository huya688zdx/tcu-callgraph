/**
 * 条件分支配平
 *
 * 普通扫描保留 #if 的所有分支，两条分支各开一次的花括号只会关一次：
 *   #if A
 *     if (x) {
 *   #else
 *     if (y) {
 *   #endif
 * 直接数括号会让这个函数吞掉文件剩余部分。这里按「选定一条分支为准」维护括号栈：
 * 主分支改变括号深度，其他分支各自从 #if 处的深度重新开始，自己多开的补上、多关的丢掉。
 * 配平之后，后续所有按括号计数的代码都不必再关心条件编译和残缺源码。
 */

import { makeToken } from './lexer.js';
import { declaresParams, functionHeader, matchOpenBack } from './function-header.js';

const CLOSER = { '(': ')', '[': ']', '{': '}' };
const NOT_CALL = new Set(['if', 'for', 'while', 'switch', 'catch']);
const ASM = new Set(['asm', '__asm', '__asm__', '_asm', '__ASM']);

/** 位于不太可能编译的分支里的函数体，以左花括号 token 为键。 */
const unlikelyBodies = new WeakSet();
export const isUnlikelyBody = brace => unlikelyBodies.has(brace);

/** 函数头或替换它的宏展开结果是完整的：没有花括号，圆括号成对。 */
function selfContained(tokens) {
  let depth = 0;
  for (const { v } of tokens) {
    if (v === '{' || v === '}') return false;
    if (v === '(' || v === '[') depth++;
    else if ((v === ')' || v === ']') && --depth < 0) return false;
  }
  return depth === 0;
}

/**
 * @param {Array} out 输出 token 数组，由本对象独占写入
 * @param {object} options.expand 展开宏的回调 (tokens) => tokens，用来识别由宏拼出的函数头
 * @param {boolean} options.eager 第二遍：在任何像函数头的位置断开未闭合的函数
 */
export function createBalancer(out, { macroAt = null, expand = null, eager = false } = {}) {
  // 括号栈用链表保存，进入分支时只需记住一个指针就能恢复。
  let top = null;
  let seq = 0;
  let outer = -1; // 正处于非主分支时，序号不大于它的括号都是该分支之外打开的
  const groups = [];
  let retry = false; // 第一遍证据不足、但确实在函数体里见到了顶格的函数头

  const synthetic = (v) => {
    const prev = out.at(-1);
    if (prev) out.push(makeToken('punct', v, prev.e, prev.e, prev.line, prev.col + prev.e - prev.s, prev.cond, undefined));
  };
  const open = (tok, extra) => {
    top = { v: tok.v, tok, seq: ++seq, up: top, fn: top?.fn ?? null, asm: !!top?.asm, data: !!top?.data, ...extra };
    if (extra?.fn) top.fn = top;
  };

  /** 名字所在行的第一个 token 的列号；函数头顶格写，函数体里的语句会缩进。 */
  const headerColumn = (header) => {
    let k = out.indexOf(header.nameTok, header.start);
    while (k > header.start && out[k - 1].line === header.nameTok.line) k--;
    return out[k].col;
  };

  /** 文件作用域里的 '{'：识别函数头，必要时先展开拼出函数头的宏。 */
  function fileScopeHeader() {
    const header = functionHeader(out, out.length);
    if (!expand) return header;
    let from = header?.start;
    if (header) {
      // portTASK_FUNCTION(prvIdleTask, pvParameters) {：实参不是形参声明，名字是函数式宏。
      if (!macroAt(header.nameTok)?.params || declaresParams(out, header.open, header.close)) return header;
    } else {
      for (from = out.length; from > 0 && from > out.length - 40; from--) {
        const { v } = out[from - 1];
        if (v === ';' || v === '{' || v === '}') break;
        if (v === '=') return null;
      }
      if (!out.slice(from).some(t => t.t === 'id' && macroAt(t))) return null;
    }
    if (!selfContained(out.slice(from))) return header;
    const text = expand(out.slice(from));
    const expanded = functionHeader(text, text.length);
    if (!expanded || (!expanded.typed && header) || !selfContained(text)) return header;
    out.length = from;
    for (const t of text) out.push(t);
    return expanded;
  }

  /** 当前函数少了右花括号：遇到下一个顶格函数头时在它前面补齐，坏函数不会吞掉后面的内容。 */
  function resync() {
    const fn = top.fn;
    if (fn.seq <= outer) return;
    const name = out[matchOpenBack(out, out.length - 1) - 1];
    if (name?.t !== 'id' || NOT_CALL.has(name.v)) return;
    // 「类型 名字(形参) {」在函数体里不合法，再加上版式证据就能断定上一个函数没有收尾。
    const header = functionHeader(out, out.length);
    if (!header || (!header.typed && !declaresParams(out, header.open, header.close))) return;
    const before = out[header.start - 1];
    if (before.v !== ';' && before.v !== '}') return;
    const outdented = headerColumn(header) <= fn.col;
    if (!(fn.suspect && top === fn) && !(outdented && (eager || (before.v === '}' && before.col <= fn.col)))) {
      if (outdented) retry = true;
      return;
    }
    if (!selfContained(out.slice(header.start))) return;
    const tail = out.splice(header.start);
    for (let node = top; node !== fn.up; node = node.up) if (!node.transparent) synthetic(CLOSER[node.v]);
    for (const t of tail) out.push(t);
    for (const group of groups) {
      for (let node = group.entry; node; node = node.up) if (node === fn) { group.entry = fn.up; break; }
    }
    top = fn.up;
  }

  function openBrace(tok) {
    const prev = out.at(-1), before = out.at(-2);
    // extern "C" { 和 namespace x { 不形成 C 作用域，连同右花括号一起去掉。
    if (prev?.t === 'str' && before?.v === 'extern') {
      out.length -= 2;
      return open(tok, { transparent: true });
    }
    if (top?.data || prev?.v === '=') {
      // 初始化列表里没有函数头，大表格不必逐个花括号去试。
      out.push(tok);
      return open(tok, { data: true });
    }
    if (!top?.fn) {
      let k = out.length - 1;
      while (k >= 0 && (out[k].v === '::' || (out[k].t === 'id' && out[k].v !== 'namespace'))) k--;
      if (out[k]?.v === 'namespace') {
        out.length = out[k - 1]?.v === 'inline' ? k - 1 : k;
        return open(tok, { transparent: true });
      }
      const header = prev && fileScopeHeader();
      if (header) {
        const asm = out.slice(header.start, out.indexOf(header.nameTok, header.start)).some(t => ASM.has(t.v));
        const col = headerColumn(header);
        // 供提取阶段在同名的几份定义里挑选。
        if (outer >= 0) unlikelyBodies.add(tok);
        else unlikelyBodies.delete(tok); // 同一份 token 会按不同构建配置重复处理
        out.push(tok);
        return open(tok, { fn: true, col, asm });
      }
    } else if (top.fn && prev?.v === ')') {
      resync();
      if (!top?.fn) return openBrace(tok);
    }
    out.push(tok);
    open(tok, ASM.has(prev?.v) || (['volatile', '__volatile__'].includes(prev?.v) && ASM.has(before?.v)) ? { asm: true } : undefined);
  }

  function closeBrace(tok) {
    let node = top;
    while (node && node.v !== '{') node = node.up;
    if (!node) return; // 多余的右花括号
    // } 之前没关的圆括号不会再关上，否则后面的内容都会被当成实参。
    for (; top !== node && top.seq > outer; top = top.up) synthetic(CLOSER[top.v]);
    top = node.up;
    // 顶格的右花括号本该结束函数，却只关掉了里面的一层。
    if (node.fn && node.fn !== node && tok.col <= node.fn.col && out.at(-1)?.line !== tok.line) node.fn.suspect = true;
    if (node.seq > outer && !node.transparent) out.push(tok);
  }

  function closeParen(tok) {
    const wanted = tok.v === ')' ? '(' : '[';
    let node = top;
    while (node && node.v !== wanted && node.v !== '{') node = node.up;
    if (node?.v !== wanted) return;
    for (; top !== node && top.seq > outer; top = top.up) synthetic(CLOSER[top.v]);
    top = node.up;
    if (node.seq > outer) out.push(tok);
  }

  function push(tok) {
    if (tok.t !== 'punct') {
      if (!top?.asm) out.push(tok);
      return;
    }
    switch (tok.v) {
      case '{': return top?.asm ? open(tok, { transparent: true }) : openBrace(tok);
      case '}': return top?.asm && top.up?.asm ? void (top = top.up) : closeBrace(tok);
      case '(': case '[': if (!top?.asm) { out.push(tok); open(tok); } return;
      case ')': case ']': if (!top?.asm) closeParen(tok); return;
      default: if (!top?.asm) out.push(tok);
    }
  }

  function startBranch(group, primary) {
    group.primary = primary;
    group.from = seq;
    if (!primary) outer = seq;
  }

  function endBranch(group) {
    const last = out.at(-1);
    if (group.primary) {
      group.result = top;
      group.tail = top?.v === '{' && top.seq > group.from && top.tok === last ? last : null;
    } else {
      const unclosed = [];
      for (let node = top; node && node.seq > group.from; node = node.up) unclosed.push(node);
      // 只多开一个且正好在分支末尾：等看过所有分支，再决定由哪条分支保留这个 '{'。
      if (unclosed.length === 1 && unclosed[0].tok === last && last.v === '{') group.pending.push(last);
      else for (const node of unclosed) if (!node.transparent) synthetic(CLOSER[node.v]);
    }
    outer = group.outer;
    top = group.entry;
  }

  function openGroup(primary) {
    const group = { entry: top, outer, pending: [], tail: null, result: undefined };
    groups.push(group);
    startBranch(group, primary);
  }

  function nextBranch(primary) {
    const group = groups.at(-1);
    endBranch(group);
    startBranch(group, primary);
  }

  function closeGroup() {
    const group = groups.pop();
    endBranch(group);
    const { pending, tail, result } = group;
    if (pending.length) {
      const at = tok => out.lastIndexOf(tok);
      if (tail) {
        // 每条分支都以 '{' 收尾：几个头共用后面的同一段内容，只留最后一个 '{'。
        const all = [...pending, tail].sort((a, b) => at(a) - at(b));
        const kept = all.pop();
        for (const tok of all) out.splice(at(tok), 1);
        result.tok = kept;
      } else {
        for (const tok of pending) out.splice(at(tok) + 1, 0, makeToken('punct', '}', tok.e, tok.e, tok.line, tok.col + 1, tok.cond, undefined));
      }
    }
    if (result !== undefined) top = result;
  }

  function finish() {
    while (groups.length) closeGroup();
    if (retry && !eager) {
      const second = createBalancer([], { eager: true });
      for (const tok of out) second.push(tok);
      return second.finish();
    }
    for (; top; top = top.up) if (!top.transparent) synthetic(CLOSER[top.v]);
    return out;
  }

  return { push, openGroup, nextBranch, closeGroup, finish, inFunction: () => Boolean(top?.fn) };
}
