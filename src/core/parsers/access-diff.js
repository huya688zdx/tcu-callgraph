import { fingerprint } from '../source-fingerprint.js';
import { lex } from '../lexer.js';

// 同行可以有多条互不相关的语句；条件上的访问也不能因整个分支内的任意修改而被判为变化。
const operations = new Set(['assignment_expression', 'update_expression', 'init_declarator',
  'return_statement', 'expression_statement', 'call_expression']);

export function recordAccessSite(sites, ref, node, mode) {
  let op = node;
  while (!operations.has(op.type)) {
    const parent = op.parent;
    if (!parent || parent.type.endsWith('_statement') && !operations.has(parent.type) ||
        parent.type === 'function_definition' || parent.type === 'comma_expression') break;
    op = parent;
  }
  const site = { variableId: ref.id, field: ref.field || '', line: node.startPosition.row + 1,
    start: op.startIndex, end: op.endIndex, text: op.text };
  if (mode !== 'read') sites.push({ ...site, kind: 'write' });
  if (mode !== 'write') sites.push({ ...site, kind: 'read' });
}

// 非内置引擎只用解析器确认的访问与对应语句，缺少语句证据时仍可识别访问的增删。
function indexedSites(model, fnId) {
  const fn = model._index.byId.get(fnId), access = model._df.fnAccess.get(fnId);
  if (!fn || !access) return [];
  const statements = new Map();
  let part = [];
  for (const token of lex(fn.sourceText || '')) {
    if (![';', '{', '}'].includes(token.v)) { part.push(token); continue; }
    const signature = JSON.stringify(part.map(t => t.v));
    for (const t of part) if (t.t === 'id') statements.set([t.v, t.line + fn.line - 1].join(':'), signature);
    part = [];
  }
  const sites = [];
  for (const kind of ['read', 'write']) for (const [variableId, rec] of access[kind + 's']) {
    const name = model._df.byId.get(variableId)?.name;
    for (const line of rec.lines) sites.push({ variableId, kind, line,
      field: rec.fields.size === 1 && !rec.whole ? [...rec.fields][0] : '',
      signature: statements.get([name, line].join(':')) ?? '' });
  }
  return sites;
}

/** 先消去两端相同的操作（含重复次数），再将同一成员同一方向的剩余访问配对。 */
export function diffAccessSites(before, after, fnId) {
  const key = s => JSON.stringify([s.variableId, s.field, s.kind]);
  const side = model => Map.groupBy(model._accessSites?.get(fnId) ?? indexedSites(model, fnId), key);
  const old = side(before), now = side(after), changes = [];
  const signature = site => site.signature ?? fingerprint(site.text);
  for (const id of new Set([...old.keys(), ...now.keys()])) {
    const unmatched = Map.groupBy(old.get(id) || [], signature);
    const added = (now.get(id) || []).filter(site => !unmatched.get(signature(site))?.pop());
    const removed = [...unmatched.values()].flat().sort((a, b) => a.line - b.line);
    for (let i = 0; i < Math.max(added.length, removed.length); i++) {
      const a = removed[i], b = added[i];
      const { variableId, kind, field } = b || a;
      changes.push({ fnId, variableId, kind, ...(field && { field }),
        change: a && b ? 'modified' : a ? 'deleted' : 'added',
        beforeLine: a?.line ?? null, afterLine: b?.line ?? null });
    }
  }
  return changes;
}
