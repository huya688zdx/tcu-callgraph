/** 工程解析入口与通用图查询 */
import fs from 'node:fs';
import path from 'node:path';
import { SRC_EXT, HDR_EXT } from './source-files.js';
import { getParser, resolveParserForTarget } from './parsers/registry.js';
import { accessesOverlap, normalizeGraphIR } from './parsers/ir.js';
import { countCalls, isHostSimFile, isTestFile, nodeWorlds, relationKey, splitWorlds, stepWorlds, variantIndex, variantsOf } from './variants.js';
export { decodeSource, listSourceFiles, scanSources } from './source-files.js';

/**
 * 从纯数据重建 _index。
 * 解析缓存反序列化后必须走这一步：JSON 留不住对象引用，
 * 直接把 _index 存下来会让 byId 里的函数和 functions 数组变成两份互不相干的副本，
 * 之后任何一处改字段，另一处都看不到。
 */
export function rebuildIndex(model) {
  const functions = model.functions || [];
  const externals = model.externals || [];
  const edges = model.edges || [];

  const byId = new Map();
  const byName = new Map();
  for (const fn of functions) {
    byId.set(fn.id, fn);
    if (!byName.has(fn.name)) byName.set(fn.name, []);
    byName.get(fn.name).push(fn);
  }
  for (const ex of externals) byId.set(ex.id, ex);
  for (const symbol of model.headerSymbols || []) byId.set(symbol.id, symbol);
  const varsByName = new Map();
  for (const v of model.variables || []) {
    byId.set(v.id, v);
    if (!varsByName.has(v.name)) varsByName.set(v.name, []);
    varsByName.get(v.name).push(v);
  }

  const outAdj = new Map();
  const inAdj = new Map();
  for (const e of edges) {
    if (!outAdj.has(e.from)) outAdj.set(e.from, []);
    outAdj.get(e.from).push(e);
    if (!inAdj.has(e.to)) inAdj.set(e.to, []);
    inAdj.get(e.to).push(e);
  }

  const varWriters = new Map();
  const varReaders = new Map();
  for (const fn of functions) {
    for (const a of fn.varAccess || []) {
      if (a.write) {
        if (!varWriters.has(a.id)) varWriters.set(a.id, []);
        varWriters.get(a.id).push(fn.id);
      }
      if (a.read) {
        if (!varReaders.has(a.id)) varReaders.set(a.id, []);
        varReaders.get(a.id).push(fn.id);
      }
    }
  }

  model._index = { byId, byName, varsByName, outAdj, inAdj, varWriters, varReaders, variants: variantIndex(model.variants) };
  return model;
}

function parseWith(parser, target, context) {
  const status = parser.available(context.parserOptions);
  if (!status.ok) throw new Error(status.reason || `解析器不可用：${parser.id}`);
  const finish = (raw) => {
    const model = normalizeGraphIR(raw, {
      root: raw?.root ?? target, parserId: parser.id, parserName: parser.name,
      ...(context.sourceFiles ? { _sourceFiles: context.sourceFiles } : {}),
      ...(context.focusFile ? { focusFile: context.focusFile } : {}),
    });
    return context.bare ? model : rebuildIndex(model);
  };
  const result = parser.parse(target, context);
  return typeof result?.then === 'function' ? result.then(finish) : finish(result);
}

/**
 * 打开工程用的入口，结果与 loadModel 相同。解析器自带 load 时可以复用缓存里没有失效的文件，
 * 返回的 save 把本次结果写回缓存，等模型交出去之后再调用。模型要交给别的线程，不含索引。
 * sourceFiles（相对路径 → 实际文件）用于比较：源码来自快照，身份仍相对于 target。
 */
export async function openModel(target, scan, { parserId, parserOptions = {}, sourceFiles = null, cache = null, prefetched, threads, onProgress } = {}) {
  const isFile = fs.statSync(target).isFile();
  const parser = resolveParserForTarget(isFile ? target : target + path.sep, parserId);
  let opened = { save() {} };
  const adapter = !parser.load ? parser : { ...parser, async parse(root, context) {
    opened = await parser.load(root, { ...context, cache, prefetched, threads, onProgress });
    return opened.model;
  } };
  const context = { scan, parserOptions, sourceFiles, bare: true, ...(isFile ? { focusFile: path.basename(target) } : {}) };
  const model = await parseWith(adapter, isFile ? path.dirname(target) : target, context);
  return { ...opened, model };
}

/** 内置解析保留同步返回值，外部引擎可以返回 Promise。 */
export function buildIndex(root, sourceFiles = null, scan = null, options = {}) {
  if (sourceFiles && !(sourceFiles instanceof Map)) {
    options = sourceFiles;
    sourceFiles = null;
  } else if (scan && !Array.isArray(scan.files) && ('parserId' in scan || 'parserOptions' in scan)) {
    options = scan;
    scan = null;
  }
  const { parserId, parserOptions = {} } = options;
  const parser = getParser(parserId);
  if (!parser || parser.id === 'dot') throw new Error(`不可用于源码目录的解析器：${parserId}`);
  return parseWith(parser, root, { sourceFiles, scan, parserOptions });
}

export function loadModel(target, scan = null, options = {}) {
  if (scan && !Array.isArray(scan.files) && ('parserId' in scan || 'parserOptions' in scan)) {
    options = scan;
    scan = null;
  }
  const { parserId, parserOptions = {} } = options;
  const st = fs.statSync(target);
  if (st.isFile()) {
    const ext = path.extname(target).toLowerCase();
    if (ext === '.dot' || ext === '.gv') {
      return parseWith(resolveParserForTarget(target, parserId), target, { parserOptions });
    }
    if (!SRC_EXT.test(ext) && !HDR_EXT.test(ext)) {
      throw new Error(`不支持的文件类型: ${ext}（支持 .c / .h / .dot / .gv 或目录）`);
    }
    return parseWith(resolveParserForTarget(target, parserId), path.dirname(target),
      { scan, parserOptions, focusFile: path.basename(target) });
  }
  return buildIndex(target, null, scan, options);
}

/** 统计画像 */
export function stats(model) {
  // 统计口径与画布一致：同一对节点的多次调用只算一条关系边；一个函数在各车型的实现也只算一个被调方
  const { byId, outAdj, inAdj } = model._index;
  const space = variantsOf(model);
  const keyOf = id => (space.none ? id : relationKey(space, byId.get(id), id));
  const widest = (adjacency, side) => {
    let max = 0, id = '', pairs = 0;
    for (const [node, edges] of adjacency) {
      const count = edges.length === 1 ? 1 : new Set(edges.map(edge => keyOf(edge[side]))).size;
      pairs += count;
      if (count > max) { max = count; id = node; }
    }
    return { max, id, pairs };
  };
  const out = widest(outAdj, 'to'), into = widest(inAdj, 'from');
  const byKind = Map.groupBy(model.edges, edge => edge.kind), callsOf = kind => countCalls(byKind.get(kind) || []);

  const sccs = buildableCycles(model, tarjan(model));
  // 自递归（函数直接调用自己）在 tarjan 里是单点分量，同样要算作一个环。
  // cycleGroups 保持「id 数组的数组」旧结构（cli/scan.js 直接 join 打印），
  // 自环另外在 selfLoops 里给出，便于界面区分「自递归」与「环组」。
  const cycleGroups = [];
  const selfLoops = [];
  for (const c of sccs) {
    if (c.length > 1) {
      cycleGroups.push(c);
    } else if (c.length === 1 && (outAdj.get(c[0]) || []).some((e) => e.to === c[0])) {
      cycleGroups.push(c);
      selfLoops.push(c[0]);
    }
  }

  return {
    files: model.files.length,
    // 同名函数在 #if/#else 两分支各定义一次时会有重复 id，按 id 去重后再计数
    functions: new Set(model.functions.map((f) => f.id)).size,
    variables: model.variables?.length ?? 0,
    externals: model.externals?.length ?? 0,
    edges: out.pairs,
    calls: countCalls(model.edges),
    macros: space.none ? model.macros?.length ?? 0 : new Set(model.macros.map(m => m.name)).size,
    macroEdges: callsOf('macro'),
    fnptrEdges: callsOf('fnptr'),
    unknownEdges: callsOf('unknown'),
    maxFanOut: out.max,
    maxFanOutFn: out.id,
    maxFanIn: into.max,
    maxFanInFn: into.id,
    cycles: cycleGroups.length,
    cycleGroups,
    selfLoops,
    elapsedMs: model.elapsedMs,
  };
}

/**
 * 数据流：经由同一个全局变量的「写者 → 读者」关系。
 * A 写 g_x、B 读 g_x，即使两者之间没有调用，也存在 A → B 的数据流。
 * 这种关系数量可能爆炸，所以默认不展开，只在用户对某个函数显式开启时计算。
 */
export function dataflowOf(model, nodeId) {
  const idx = model._index || {};
  const varWriters = idx.varWriters || new Map();
  const varReaders = idx.varReaders || new Map();
  const fn = idx.byId ? idx.byId.get(nodeId) : null;
  if (!fn || !fn.varAccess) return [];

  const out = [];
  const seen = new Set();
  const space = variantsOf(model), here = nodeWorlds(space, fn);
  // 经公共变量连起来的两端也要能出现在同一个车型里。
  const push = (from, to, a) => {
    if (from === to || !(nodeWorlds(space, idx.byId.get(from === fn.id ? to : from)) & here)) return;
    const df = model._df;
    if (df && !accessesOverlap(df.byId.get(a.id), df.fnAccess.get(from)?.writes.get(a.id), df.fnAccess.get(to)?.reads.get(a.id))) return;
    const k = `${from}|${to}|${a.id}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ from, to, varId: a.id, varName: a.name, kind: 'dataflow' });
  };

  for (const a of fn.varAccess) {
    if (a.write) for (const r of varReaders.get(a.id) || []) push(fn.id, r, a);
    if (a.read) for (const w of varWriters.get(a.id) || []) push(w, fn.id, a);
  }
  return out;
}

/** 合在一起看才成环、任何一个车型单独构建都不成环的分量不是调用环，逐车型重新求。 */
function buildableCycles(model, components) {
  const space = variantsOf(model);
  if (space.none) return components;
  const { byId, outAdj } = model._index;
  return components.flatMap((ids) => {
    if (ids.length < 2) return [ids];
    const members = new Set(ids);
    const edges = ids.flatMap(id => (outAdj.get(id) || []).filter(e => members.has(e.to)));
    const worldsOf = e => nodeWorlds(space, byId.get(e.from)) & stepWorlds(space, space.all, e, byId.get(e.to));
    const parts = splitWorlds(space.all, new Set(edges.map(worldsOf)));
    if (parts.length === 1) return [ids];
    const found = new Map();
    for (const part of parts) {
      const live = edges.filter(e => worldsOf(e) & part), adjacency = Map.groupBy(live, e => e.from);
      for (const group of tarjan({ functions: [], edges: live, _index: { outAdj: adjacency } })) {
        if (group.length > 1 || adjacency.get(group[0])?.some(e => e.to === group[0])) found.set([...group].sort().join('\0'), group);
      }
    }
    return [...found.values()];
  });
}

/** Tarjan 强连通分量。用显式的栈代替递归：上万层的调用链会耗尽线程栈。 */
export function tarjan(model) {
  const { outAdj } = model._index;
  const ids = new Set();
  for (const fn of model.functions) ids.add(fn.id);
  for (const e of model.edges) {
    ids.add(e.from);
    ids.add(e.to);
  }

  const seen = new Map(); // id → { id, index, low, open, edges, next }
  const stack = [], work = [], result = [];
  const enter = (id) => {
    const node = { id, index: seen.size, low: seen.size, open: true, edges: outAdj.get(id) || [], next: 0 };
    seen.set(id, node);
    stack.push(node);
    work.push(node);
  };
  for (const root of ids) {
    if (seen.has(root)) continue;
    enter(root);
    while (work.length) {
      const node = work.at(-1);
      if (node.next < node.edges.length) {
        const target = node.edges[node.next++].to, known = seen.get(target);
        if (!known) enter(target);
        else if (known.open) node.low = Math.min(node.low, known.index);
        continue;
      }
      work.pop();
      if (work.length) work.at(-1).low = Math.min(work.at(-1).low, node.low);
      if (node.low !== node.index) continue;
      const component = [];
      let member;
      do {
        member = stack.pop();
        member.open = false;
        component.push(member.id);
      } while (member !== node);
      result.push(component);
    }
  }
  return result;
}

/**
 * 取子图：以 rootId 为中心，向下 down 层、向上 up 层。默认隐藏外部符号。
 * worlds 限定当前选定的车型；不限定时各车型的实现都列出，但从某个车型出发的展开不会串到别的车型。
 */
export function subgraph(model, rootId, {
  up = 0, down = 2, maxNodes = 400, includeVariables = true, includeExternals = false, allowedIds = null, worlds,
} = {}) {
  let { byId, outAdj, inAdj } = model._index;
  if (!byId.has(rootId)) return { nodes: [], edges: [] };
  const showExternals = includeExternals || rootId.startsWith('ext::');
  const space = variantsOf(model), natural = nodeWorlds(space, byId.get(rootId));
  // 用户明确打开的函数不受所选车型限制，按它自己的车型展开。
  const start = worlds === undefined ? natural : natural & worlds || natural;

  // 仅选中头文件宏时加入定义映射，普通函数调用深度保持原来的语义。
  const header = byId.get(rootId);
  if (header.headerSymbol) {
    outAdj = new Map(outAdj);
    inAdj = new Map(inAdj);
    outAdj.set(rootId, (model.headerEdges || []).filter((e) => e.from === rootId));
    inAdj.set(rootId, (model.headerEdges || []).filter((e) => e.to === rootId));
  }

  const nodes = new Map();
  const edges = [];
  let truncated = false;
  const seenCall = new Set();
  // 同一对节点之间的多次调用合并成一条边，调用次数与行号记在 calls 里，
  // 避免画出并排的多条平行边
  const byPair = new Map();

  const addNode = (id) => {
    if (nodes.has(id)) return false;
    const n = byId.get(id);
    if (!n) return false;
    nodes.set(id, n);
    return true;
  };

  addNode(rootId);

  const kindRank = { direct: 3, macro: 2, fnptr: 1, unknown: 0 };

  const addEdge = (e) => {
    const callKey = `${e.from}|${e.to}|${e.line}|${e.kind}`;
    if (seenCall.has(callKey)) return;
    seenCall.add(callKey);
    const pairKey = e.comparison ? `${e.from}|${e.to}|${e.change}|${e.kind === 'var' ? e.via : ''}|${e.cond || ''}` : `${e.from}|${e.to}|${e.kind === 'dataflow' ? 'dataflow' : 'access'}`;
    let m = byPair.get(pairKey);
    if (!m) {
      m = { ...e, calls: [] };
      byPair.set(pairKey, m);
      edges.push(m);
    } else if ((kindRank[e.kind] ?? 0) > (kindRank[m.kind] ?? 0)) {
      // 同一对节点既有直接调用又有宏/函数指针调用时，以更具体的类型展示
      m.kind = e.kind;
      m.line = e.line;
      m.callee = e.callee;
      m.via = e.via;
      m.cond = e.cond;
      m.siteId = e.siteId;
      m.resolution = e.resolution;
      m.dynamicDispatch = e.dynamicDispatch;
    } else if (!m.resolution && e.resolution) {
      m.resolution = e.resolution;
      m.dynamicDispatch = e.dynamicDispatch;
      m.siteId = e.siteId;
    }
    // 任何一处调用不限车型，这对关系就不限车型。
    if (m.variants) {
      if (e.variants) m.variants = [...new Set([...m.variants, ...e.variants])];
      else delete m.variants;
    }
    for (const mark of ['ambiguous', 'absent', 'setAside']) if (!e[mark]) delete m[mark];
    m.calls.push({
      line: e.line,
      col: e.col,
      kind: e.kind,
      cond: e.cond,
      via: e.via,
      ...(e.resolution && { resolution: e.resolution }),
      ...(e.siteId && { siteId: e.siteId }),
      ...(e.variants && { variants: e.variants }),
      ...(e.ambiguous && { ambiguous: true }),
    });
  };

  const walk = (adj, depth) => {
    let frontier = new Map([[rootId, start]]);
    // 两个方向分别记录已遍历节点：互相调用的节点可能已在另一方向中入图，
    // 仍须沿本方向继续查找它的上层/下层，不能用共享 nodes 提前截断。
    // 公共函数可能先后经不同车型到达，只为新增的车型再展开一次。
    const visited = new Map(frontier);
    for (let d = 0; d < depth; d++) {
      const next = new Map();
      for (const [id, reached] of frontier) {
        for (const e of adj.get(id) || []) {
          // 在遍历时排除变量，避免变量占满节点名额，或沿共享变量拉入无调用关系的函数。
          if (!includeVariables && e.kind === 'var') continue;
          const other = adj === outAdj ? e.to : e.from;
          if (!showExternals && other.startsWith('ext::')) continue;
          if (!byId.has(other)) continue;
          if (allowedIds && !allowedIds.has(other)) continue;
          const onward = stepWorlds(space, reached, e, byId.get(other));
          if (!onward) continue;
          if (!nodes.has(other) && nodes.size >= maxNodes) {
            truncated = true;
            continue;
          }
          addNode(other);
          addEdge(e);
          const fresh = onward & ~(visited.get(other) || 0n);
          if (fresh) {
            visited.set(other, (visited.get(other) || 0n) | fresh);
            next.set(other, (next.get(other) || 0n) | fresh);
          }
        }
      }
      frontier = next;
      if (!frontier.size) break;
    }
  };

  walk(outAdj, down);
  if (up > 0) walk(inAdj, up);

  return {
    root: rootId,
    truncated,
    nodes: [...nodes.values()],
    edges: edges.filter((e) => nodes.has(e.from) && nodes.has(e.to)),
  };
}

const searchable = new WeakMap();
/** 名字和路径的小写形式。模型不变就只转换一次，不在每次按键时重做几万遍。 */
function searchFields(model) {
  const { _index: index } = model;
  if (!searchable.has(index)) {
    const files = new Map();
    const fold = (file) => {
      if (!files.has(file)) files.set(file, file.toLowerCase());
      return files.get(file);
    };
    searchable.set(index, [...model.functions, ...(model.headerSymbols || [])].map(fn => ({
      fn, name: fn.name.toLowerCase(), file: fold(fn.file), targets: fn.targetNames ? fn.targetNames.join(' ').toLowerCase() : '',
    })));
  }
  return searchable.get(index);
}

/** 得分高的在前，同分时名字短的在前，再同则保持原来的次序。逐个给出，取够就停，不为整个结果集排序。 */
function* ranked(scored) {
  const groups = Map.groupBy(scored, ({ fn, score }) => (100 - score) * 1e6 + fn.name.length);
  for (const rank of [...groups.keys()].sort((a, b) => a - b)) for (const { fn } of groups.get(rank)) yield fn;
}

/**
 * 按名字模糊搜索，空格分开的多个词须同时命中名字或路径（如「z155 fill」）。
 * 同名函数在各车型的实现排在一起：所选车型、公共代码、其余车型、测试桩；一份文件的各车型版本只占一个结果名额，
 * 车型再多也不会把别的名字挤出去。
 */
export function search(model, q, limit = 30, { worlds } = {}) {
  return limit > 0 ? listMatches(model, matchNames(model, q), limit, worlds) : [];
}

function matchNames(model, q) {
  const query = q.trim().toLowerCase(), scored = [];
  if (!query) return scored;
  const terms = query.split(/\s+/);
  for (const { fn, name, file, targets } of searchFields(model)) {
    let score = Infinity;
    for (const term of terms) score = Math.min(score, name === term ? 100 : name.startsWith(term) ? 80 : name.includes(term) ? 60
      : targets.includes(term) ? 50 : file.includes(term) ? (terms.length > 1 ? 100 : 20) : 0);
    // 多个词都只命中路径时仍按路径匹配计分。
    if (terms.length > 1 && score === 100 && !terms.some(term => name.includes(term))) score = 20;
    if (score) scored.push({ fn, score });
  }
  return scored;
}

function listMatches(model, scored, limit, worlds) {
  const space = variantsOf(model);
  if (space.none) {
    const top = [];
    for (const fn of ranked(scored)) if (top.push(fn) === limit) break;
    return top;
  }
  // 每个名字至少占一个名额，只有最先出现的 limit 个名字可能入选。
  const byName = new Map();
  for (const fn of ranked(scored)) {
    if (!byName.has(fn.name)) {
      if (byName.size >= limit) continue;
      byName.set(fn.name, new Map());
    }
    const families = byName.get(fn.name), family = space.family(fn.file);
    if (!families.has(family)) families.set(family, []);
    families.get(family).push(fn);
  }
  // 测试桩和仿真副本排在各车型之后。
  const rank = fn => (!space.size(fn.file) ? (isTestFile(fn.file) || isHostSimFile(fn.file) ? 3 : 1) : worlds !== undefined && worlds !== space.all && (space.mask(fn.file) & worlds) ? 0 : 2);
  const groups = [...byName.values()].flatMap(families => [...families.values()]
    .map(group => group.sort((a, b) => rank(a) - rank(b))).sort(([a], [b]) => rank(a) - rank(b)));
  return groups.slice(0, limit).flat();
}

/** 前 limit 个结果和总数。截断处的那个名字补齐其余定义：同名函数比上限还多时，不会只列出其中一部分。 */
export function searchPage(model, q, limit, { worlds } = {}) {
  const scored = matchNames(model, q), list = listMatches(model, scored, limit, worlds);
  if (list.length === scored.length) return { list, total: scored.length };
  const shown = new Set(list), { name } = list.at(-1);
  const rest = listMatches(model, scored.filter(({ fn }) => fn.name === name && !shown.has(fn)), Infinity, worlds);
  return { list: [...list, ...rest], total: scored.length };
}

/** 两点之间的所有路径（用于高亮调用链） */
export function findPaths(model, from, to, maxDepth = 8, maxPaths = 20) {
  const { outAdj, byId } = model._index;
  const space = variantsOf(model);
  const results = [];
  const path = [];
  const onPath = new Set();

  const dfs = (v, d, worlds) => {
    if (results.length >= maxPaths || d > maxDepth) return;
    path.push(v);
    onPath.add(v);
    if (v === to) {
      results.push(path.slice());
    } else {
      for (const e of outAdj.get(v) || []) {
        const onward = !onPath.has(e.to) && stepWorlds(space, worlds, e, byId?.get(e.to));
        if (onward) dfs(e.to, d + 1, onward);
      }
    }
    path.pop();
    onPath.delete(v);
  };

  dfs(from, 0, nodeWorlds(space, byId?.get(from)));
  return results;
}
