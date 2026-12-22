/** 助手页面按名字和路径找工程里的对象。同名定义一律全部给出，由页面标明是哪一个。 */
import { nodeTaskPeriods } from './task-periods.js';
import { variablesByName, variantLens } from './ai-variants.js';

const MAX_CANDIDATES = 16;
const MAX_PERIODS = 8;
const baseName = file => file.slice(file.lastIndexOf('/') + 1);
const fileIndexes = new WeakMap();

function filesByName(model) {
  const files = model.files || [];
  if (!fileIndexes.has(files)) fileIndexes.set(files, Map.groupBy(files.filter(file => file.rel && !file.manual).map(file => file.rel), baseName));
  return fileIndexes.get(files);
}

/** 一个定义的完整身份：位置、车型标记、同名总数和所在任务的周期。 */
function describeNode(model, lens, node) {
  const twin = lens.distinguish(node), periods = nodeTaskPeriods(model, node);
  return { id: node.id, kind: node.kind === 'var' ? 'var' : 'fn', name: node.name, file: node.file || '', line: node.line || 0,
    ...(node.endLine && { end: node.endLine }), ...(twin && { tag: twin.tag, count: twin.count }),
    ...(periods.length && { periods: periods.slice(0, MAX_PERIODS).map(({ task, us, kind }) => ({ task, us: us ?? null, kind })) }) };
}

/**
 * 回答里出现的名字各自可能指什么。完整 ID 只对应它自己；短名称给出全部同名函数，没有函数时给出变量；
 * 文件名可以带上一段路径。工程里没有的名字不出现在结果里。
 */
export function describeNames(model, names, lens = variantLens(model)) {
  const result = {}, { byId, byName } = model._index;
  const real = node => node && !node.external && !node.headerSymbol;
  for (const name of names) {
    if (typeof name !== 'string' || !name || Object.hasOwn(result, name)) continue;
    const bare = name.replace(/\(\s*\)$/, '');
    const exact = byId.get(bare);
    let nodes = real(exact) ? [exact] : [];
    if (!nodes.length && !bare.includes('::')) {
      nodes = (byName.get(bare) || []).filter(real);
      if (!nodes.length) nodes = variablesByName(model).get(bare) || [];
    }
    if (nodes.length) {
      result[name] = { count: nodes.length, candidates: nodes.slice(0, MAX_CANDIDATES).map(node => describeNode(model, lens, node)) };
      continue;
    }
    const files = (filesByName(model).get(baseName(bare)) || []).filter(file => file === bare || ('/' + file).endsWith('/' + bare));
    if (files.length) result[name] = { count: files.length, candidates: files.slice(0, MAX_CANDIDATES).map(file => {
      const twin = lens.distinguishFile(file, files);
      return { kind: 'file', id: file, name: baseName(file), file, ...(twin && { tag: twin.tag, count: twin.count }) };
    }) };
  }
  return result;
}

/** 名称匹配优先于路径匹配，完全一致优先于开头一致。每个词都要出现在名称或路径里，如「x223 shift」。 */
function score(name, path, words) {
  let best = 0;
  for (const word of words) {
    if (name === word) best = Math.max(best, 100);
    else if (name.startsWith(word)) best = Math.max(best, 80);
    else if (name.includes(word)) best = Math.max(best, 60);
    else if (path.includes(word)) best = Math.max(best, 20);
    else return 0;
  }
  return best;
}

/** 供输入框的 @ 菜单使用。totals 是各类的实际总数，items 每类最多 limit 个。 */
export function searchObjects(model, query, { kinds = ['fn', 'var', 'file', 'dir'], limit = 20 } = {}) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean), lens = variantLens(model);
  const files = (model.files || []).filter(file => file.rel && !file.manual).map(file => file.rel);
  const sources = {
    fn: () => model.functions.filter(node => !node.external).map(node => ({ node, name: node.name, path: node.file || '' })),
    var: () => (model.variables || []).map(node => ({ node, name: node.name, path: node.file || '' })),
    file: () => files.map(file => ({ name: baseName(file), path: file })),
    dir: () => [...new Set(files.flatMap(file => file.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))))]
      .map(dir => ({ name: baseName(dir), path: dir })),
  };
  const items = [], totals = {};
  for (const kind of kinds) {
    if (!sources[kind]) continue;
    const found = sources[kind]().map(item => ({ ...item, score: score(item.name.toLowerCase(), item.path.toLowerCase(), words) })).filter(item => item.score);
    found.sort((a, b) => b.score - a.score || a.name.length - b.name.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    totals[kind] = found.length;
    for (const { node, name, path } of found.slice(0, limit)) {
      const twin = node ? lens.distinguish(node) : kind === 'file' ? lens.distinguishFile(path, files) : null;
      items.push({ kind, id: node?.id ?? path, name, file: path, ...(node && { line: node.line || 0 }), ...(twin && { tag: twin.tag, count: twin.count }) });
    }
  }
  return { items, totals };
}
