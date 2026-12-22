/**
 * 单个文件里有哪些函数、各在哪几行、定义是否改过。只做词法分析，几毫秒即可算完，
 * 用来核对扫描之后改过的文件，以及在完整 Git 比较算完之前先说明改了哪些函数。
 */
import { lex } from './lexer.js';
import { fileMacroScope, preprocess } from './preproc.js';
import { findFunctions } from './extract.js';
import { fingerprint } from './source-fingerprint.js';
import { taskDeclarations } from './task-declarations.js';

/** 定义从上一个语句之后开始，返回类型可能写在前一行。 */
function definitionStart(tokens, fn) {
  let at = fn.bodyStart - 1;
  while (at > 0 && !(tokens[at].v === fn.name && tokens[at].line === fn.line)) at--;
  while (at > 0 && ![';', '}', '{'].includes(tokens[at - 1].v)) at--;
  return tokens[at].s;
}

/** 返回 函数名 → { line, endLine, value }。同名定义只取首个，与工程扫描一致；value 忽略注释和排版。 */
export function outlineFunctions(source, file) {
  const original = lex(source, file), declared = taskDeclarations(source, original);
  const text = declared.names.size ? declared.source : source;
  const { tokens } = preprocess(declared.names.size ? lex(text, file) : original, fileMacroScope(new Map(), new Map(), { trackPositions: true }), file);
  const outline = new Map();
  for (const fn of findFunctions(tokens, file)) {
    if (outline.has(fn.name)) continue;
    const { line, endLine } = fn, end = tokens[fn.bodyEnd];
    let value;
    outline.set(fn.name, { line, endLine,
      get value() { return value ??= fingerprint(text.slice(definitionStart(tokens, fn), end ? end.e : text.length)); } });
  }
  return outline;
}
