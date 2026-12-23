/**
 * 一个名字在工程里的全部定义。名字相同、文件不同就是不同的函数：车型、模块、测试桩各有一份时逐个列出，
 * 由用户认车型、路径和行号，任何入口都不替他取第一个。
 */
import fs from 'node:fs';
import { compareSourcePaths, decodeSource } from './source-files.js';
import { distinguish, isHostSimFile, isTestFile, variantsOf } from './variants.js';
import { isBackupFile } from './vehicle-names.js';

const auxiliary = file => isTestFile(file) || isHostSimFile(file);
/** 这一份多半不是要的，为什么：测试桩、仿真副本、备份。 */
const doubtOf = file => (isTestFile(file) ? 'test' : isHostSimFile(file) ? 'sim' : isBackupFile(file) ? 'backup' : '');

/** 区分同名函数的标记，另带 namesakes：工程里有几份同名定义。只有一份时不出现，界面据此决定要不要写出路径。 */
export function identify(model, node) {
  const twins = node && !node.external && node.kind !== 'var' ? (model._index.byName.get(node.name) || []).reduce((n, fn) => n + 1 + (fn.branches?.length || 0), 0) : 0;
  return { ...distinguish(model, node), ...(twins > 1 ? { namesakes: twins } : {}) };
}

/** 与能不能认出车型无关，按路径顺序给出；只在自己文件里可见的排在外部定义之后，测试桩和仿真副本排在最后。 */
export function definitionsNamed(model, name) {
  const symbols = (model.headerSymbols || []).filter(symbol => symbol.name === name), space = variantsOf(model);
  /** 公共的一份被哪些车型自己的文件顶替，由其余车型使用。 */
  const replacedIn = file => [...new Set(space.replacedBy(file).map(own => space.tag(own)))].sort();
  // 同一个文件里按 #if / #else 各写一遍的，逐份列出行号和条件；它们在图上是同一个节点。
  const each = fn => [fn, ...(fn.branches || []).map(({ cond, ...branch }) => ({ ...fn, cond, ...branch, branch: true }))];
  return [...(model._index.byName.get(name) || []).filter(fn => !fn.external).flatMap(each), ...symbols]
    .sort((a, b) => auxiliary(a.file) - auxiliary(b.file) || !!a.isStatic - !!b.isStatic || compareSourcePaths(a.file, b.file) || a.line - b.line)
    .map(fn => ({ id: fn.id, name: fn.name, file: fn.file, line: fn.line, ...(fn.endLine && { endLine: fn.endLine }),
      ...((fn.branches || fn.branch) && fn.cond && { cond: fn.cond }), ...(fn.branch && { branch: true, ...(fn.variants && { variants: fn.variants }) }),
      ...(fn.isStatic && { isStatic: true }), ...(fn.isWeak && { isWeak: true }), ...(fn.manual && { manual: true }), ...identify(model, fn),
      ...(space.replacedBy(fn.file).length && { replacedIn: replacedIn(fn.file) }), ...(doubtOf(fn.file) && { doubt: doubtOf(fn.file) }) }));
}

/**
 * 在没有参与解析的源文件里找函数定义，查询词是名字的一部分，不分大小写。
 * 只有出现过这个词的文件才做词法分析；读不出的文件跳过，找不到不代表没有，所以同时给出 unread。
 */
export async function findDefinitions(files, query, limit = 200) {
  const [{ lex }, { findFunctions }] = await Promise.all([import('./lexer.js'), import('./extract.js')]);
  const wanted = query.toLowerCase(), matches = [];
  let total = 0, unread = 0;
  for (const { rel, abs } of files) {
    let text;
    try { text = decodeSource(fs.readFileSync(abs)); } catch { unread++; continue; }
    if (!text.toLowerCase().includes(wanted)) continue;
    for (const fn of findFunctions(lex(text, rel).filter(token => token.t !== 'preproc'), rel)) {
      if (!fn.name.toLowerCase().includes(wanted) || ++total > limit) continue;
      matches.push({ name: fn.name, file: rel, line: fn.line, ...(fn.isStatic && { isStatic: true }) });
    }
  }
  return { matches, total, ...(unread && { unread }) };
}
