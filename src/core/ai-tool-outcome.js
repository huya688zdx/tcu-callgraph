/**
 * 一次工具调用「做了什么、对谁做、结局如何」的数据，供界面逐项显示。
 * 界面不解析摘要文字；这里能确定的才写，确定不了的字段不出现。
 */
const LIMITS = { ids: 16, candidates: 8, parts: 8, reach: 8, id: 320, text: 200, error: 240 };

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const listOf = value => Array.isArray(value) ? value : value == null ? [] : [value];
/** 列表中的对象；结果可能来自外部，夹杂的空值跳过。 */
const rowsOf = value => listOf(value).filter(isObject);
const unique = items => [...new Set(items)];
const clean = (value, limit = LIMITS.text) => typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, limit) : '';
/** 过长的 ID 整个略去：截断的 ID 会指向不存在的定义。 */
const idList = (items, limit = LIMITS.ids) => unique(items.filter(id => typeof id === 'string' && id && id.length <= LIMITS.id)).slice(0, limit);
const sum = values => values.reduce((total, value) => total + (Number(value) || 0), 0);

/** 参数里指名的函数和变量。 */
const TARGETS = {
  read_function: a => listOf(a.names).length ? listOf(a.names) : [a.name ?? a.id],
  inspect_indirect_calls: a => [a.function],
  add_call_edge: a => listOf(a.edges).flatMap(edge => [edge?.from, edge?.to]),
  add_to_canvas: a => [a, ...listOf(a.groups)].flatMap(group => [...listOf(group?.functions), ...listOf(group?.vars)]),
  apply_labels: a => listOf(a.items).flatMap(item => [item?.from, item?.to]),
  trace_upstream: a => listOf(a.functions).length ? listOf(a.functions) : [a.name],
  arrange_canvas: a => [a.group, ...listOf(a.moves).map(move => move?.id ?? move?.group), ...listOf(a.nodes), ...listOf(a.groups)],
  remove_from_canvas: a => listOf(a.functions),
  inspect_dataflow: a => [a.target, a.peer],
  present_logic: a => [a.root, ...listOf(a.targets)],
  canvas_visual: a => listOf(a.nodeIds).length ? listOf(a.nodeIds)
    : listOf(a.edgeKeys).flatMap(key => String(key).replace(/:\d+$/, '').split('->')),
  run_subagent: a => listOf(a.tasks).flatMap(task => listOf(task?.seedSymbols)),
};
/** 参数里的检索词或名称。 */
const QUERIES = {
  get_git_changes: a => [a.baseRef, a.targetRef].map(ref => clean(ref)).filter(Boolean).join('..'),
  inspect_build_config: a => a.query,
  find_symbols: a => a.query,
  read_source: a => a.query,
  inspect_indirect_calls: a => a.table,
  remove_from_canvas: a => listOf(a.excludePaths).join(', '),
  manage_bookmarks: a => a.name || a.checkpointName,
};
/** 同一个工具的不同用途在界面上是不同的动作。 */
function operation(name, args) {
  if (name === 'read_source' && clean(args.query)) return 'search_source';
  if (name === 'trace_upstream' && args.direction === 'down') return 'trace_downstream';
  if (name === 'arrange_canvas' && args.action === 'inspect') return 'inspect_layout';
  if (name === 'find_symbols' && !clean(args.query)) return 'inspect_canvas';
  return name;
}

/** 去掉空字段；ids 始终保留，空列表表示没有指名的对象。 */
function tidy(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) => key === 'ids' ||
    (value !== undefined && value !== null && value !== '' && value !== false && !(Array.isArray(value) && !value.length))));
}

/**
 * 执行前就能确定的部分。identify(文字) 返回唯一对应的完整 ID，重名或不存在时返回空。
 * 对不上的名字放进 query；多于一个时 names 列出全部。
 */
export function describeCall(name, args, identify = text => text.includes('::') ? text : '') {
  const input = isObject(args) ? args : {};
  const ids = [], loose = [];
  for (const raw of TARGETS[name]?.(input) || []) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) continue;
    const id = identify(text);
    if (id) ids.push(id); else loose.push(clean(text));
  }
  const own = clean(QUERIES[name]?.(input)), names = unique(loose);
  return tidy({
    op: operation(name, input), action: clean(input.action ?? input.direction ?? input.mode ?? input.check, 24),
    ids: idList(ids), query: own || names[0], names: names.length > (own ? 0 : 1) ? names.slice(0, LIMITS.parts) : [],
    file: ['read_source', 'inspect_build_config'].includes(name) ? clean(input.file).replace(/\\/g, '/') : '',
  });
}

/** 按行读取：没有读到所要求的末行才算不完整。shown、total 以行计。 */
function readLines(result, args) {
  const { file, startLine, totalLines } = result;
  let endLine = result.endLine;
  // 构建文件的正文另有字符上限，实际行数可能少于标出的范围。
  if (typeof result.content === 'string') endLine = Math.min(endLine, startLine + result.content.split('\n').length - 1);
  const asked = Math.min(Math.trunc(Number(args.endLine)) || totalLines, totalLines);
  const cut = endLine < asked;
  return { file, range: [startLine, endLine], cut, ...(cut && { shown: endLine - startLine + 1, total: totalLines }) };
}

/** 列表类结果：count 是实际总数，只列出一部分时才有 shown 和 total。 */
const listed = (shown, total = shown) => ({ count: total, none: !total, cut: total > shown, ...(total > shown && { shown, total }) });

const FACTS = {
  get_git_changes(r) {
    const shown = listOf(r.changedFunctions).length + listOf(r.changedVars).length;
    // 完整比较的 total 还包括连线，对象总数由执行端另行给出。没有改动是明确的答案，不是「没找到」。
    return { ...listed(shown, r.preliminary ? Math.max(shown, Number(r.total) || 0) : shown), none: false,
      files: listOf(r.changedFiles).length, pending: Boolean(r.preliminary) };
  },
  inspect_build_config(r, args) {
    if (r.counts) return { ...listed(sum(Object.values(r.counts))), cut: Boolean(r.truncated) };
    if (Array.isArray(r.configurations)) return { file: r.file, count: r.configurations.length };
    if (Array.isArray(r.matches)) return { file: r.file, ...listed(r.matches.length, r.total ?? r.matches.length) };
    return r.file ? readLines(r, args) : {};
  },
  find_symbols(r) {
    if (!Array.isArray(r.matches)) return { count: r.canvasNodeCount || 0, cut: Boolean(r.canvasEdgesOmitted || r.suggestedLabelsOmitted) };
    return { ...listed(r.matches.length, r.total ?? r.matches.length), pending: Boolean(r.variablesPending),
      ...(!r.matches.length && { candidates: listOf(r.similar) }) };
  },
  read_function(r, args) {
    if (r.batch) {
      const items = rowsOf(r.items), files = unique(items.map(item => item.file)), asked = listOf(args.names).length;
      const dropped = asked > 6;
      return { ids: items.map(item => item.id), file: files.length === 1 ? files[0] : '', count: items.length,
        cut: dropped || items.some(item => item.truncated), ...(dropped && { shown: items.length, total: asked }) };
    }
    const cut = Boolean(r.truncated);
    return { ids: [r.id], file: r.file, range: [r.startLine, r.endLine], cut,
      ...(cut && r.functionEndLine && { shown: r.endLine - r.startLine + 1, total: r.functionEndLine - r.startLine + 1 }) };
  },
  read_source(r, args) {
    if (!Array.isArray(r.matches)) return readLines(r, args);
    const facts = listed(r.matches.length, r.total ?? r.matches.length);
    // 有文件没读到时不能断言「没有」。
    return r.unreadable ? { ...facts, none: false, cut: true } : facts;
  },
  inspect_indirect_calls(r) {
    const calls = listOf(r.indirectCalls).length, tables = rowsOf(r.tables);
    const facts = listed(calls, r.callTotal ?? calls + (r.indirectCallsOmitted || 0));
    const tableTotal = r.tableTotal ?? tables.length + (r.tablesOmitted || 0);
    return { ids: r.functions, ...facts, tables: tableTotal, none: !facts.count && !tableTotal,
      cut: facts.cut || tableTotal > tables.length || tables.some(table => table.truncated) };
  },
  inspect_dataflow(r) {
    const ids = [r.target, r.peer].filter(Boolean);
    if (r.peer) return { ids, ...listed(listOf(r.rwPaths).length, r.pathTotal), cut: Boolean(r.truncated || r.partial) };
    const edges = rowsOf(r.edges), ofKind = kind => edges.filter(edge => edge.kind === kind).length;
    // 起点是变量时数读写它的函数，是函数时数它读写的变量
    const writes = r.writerCount ?? r.writeCount ?? ofKind('df-write'), reads = r.readerCount ?? r.readCount ?? ofKind('df-read');
    return { ids, writes, reads, none: !edges.length && !writes && !reads, cut: Boolean(r.truncated) };
  },
  trace_upstream(r) {
    const traces = rowsOf(r.traces), ids = listOf(r.functions);
    const tasks = unique(traces.flatMap(trace => rowsOf(trace.upstreamTasks).map(task => task.id)));
    const down = unique(traces.flatMap(trace => listOf(trace.downstreamPaths).filter(Array.isArray).map(path => path.join('\n')))).length;
    const callers = sum(traces.map(trace => trace.callerCount ?? listOf(trace.directCallers).length));
    const cut = Boolean(r.truncated) || traces.some(trace => trace.totalTasks > rowsOf(trace.upstreamTasks).length);
    if (r.direction === 'down') return { ids, count: down, none: !down, cut };
    if (!tasks.length) return { ids, count: callers, none: !callers && !down, cut };
    // 到第一个任务最少经过几次调用；任务总数写在 total。
    const calls = traces.flatMap(trace => rowsOf(trace.chains)).filter(chain => chain.taskId === tasks[0] && Array.isArray(chain.path)).map(chain => chain.path.length - 1);
    return { ids, reach: tasks.slice(0, LIMITS.reach), cut, ...(calls.length && { count: Math.min(...calls) }),
      total: Math.max(tasks.length, ...traces.map(trace => trace.totalTasks || 0)) };
  },
  present_logic: r => ({ count: listOf(r.presentation?.steps).length, cut: Boolean(r.truncated) }),
  canvas_visual: r => r.action === 'clear' ? {} : { count: listOf(r.nodeIds).length || listOf(r.edgeKeys).length },
  diagnose_canvas: r => ({ count: listOf(r.healthReport?.issues ?? r.issues).length }),
  manage_bookmarks: r => r.action === 'list' ? { count: listOf(r.bookmarks).length }
    : { query: clean(r.bookmark?.name ?? r.checkpointName) },
  run_subagent(r) {
    const results = rowsOf(r.results), done = results.filter(item => item?.ok !== false).length;
    return { count: done, total: results.length };
  },
  add_call_edge: r => ({ ids: rowsOf(r.edges).flatMap(edge => [edge.from, edge.to]), count: r.newlyAddedCount ?? r.addedCount }),
  add_to_canvas: r => ({ ids: r.resolved, count: r.addedCount }),
  apply_labels: r => ({ count: r.applied }),
  arrange_canvas: r => r.action === 'inspect' ? { count: listOf(r.nodes).length, cut: Boolean(r.truncated) }
    : { ids: rowsOf(r.positions).map(item => item.id), count: r.updatedCount },
  remove_from_canvas: r => ({ ids: listOf(r.removed), count: r.removedCount ?? listOf(r.removed).length,
    none: !(r.removedCount ?? listOf(r.removed).length) }),
};

/** 没能处理的部分：是哪个名字、为什么、有哪些候选。 */
function unresolved(result, step) {
  const told = new Set(rowsOf(step.parts).map(part => part.query)); // 执行端已经说明原因的不重复列
  const parts = [...rowsOf(step.parts),
    ...rowsOf(result.ambiguous).map(item => ({ query: item.query, errorCode: 'ambiguous', candidates: item.candidates,
      count: item.candidateCount ?? listOf(item.candidates).length })),
    ...listOf(result.notFound).filter(query => !told.has(query)).map(query => ({ query, errorCode: 'notFound', candidates: result.similar?.[query] }))];
  return parts.map(part => ({ query: clean(part.query), errorCode: part.errorCode,
    ...(listOf(part.candidates).length && { candidates: idList(part.candidates, LIMITS.candidates) }), ...(part.count && { count: part.count }) }));
}

function decide({ ok, blocked, aborted, code, parts, facts, edited, mixed }) {
  if (blocked) return 'block';
  if (aborted) return 'stop';
  if (!ok) return code === 'ambiguous' ? 'dup' : code === 'notFound' ? 'none' : 'fail';
  if (mixed) return mixed;
  if (parts.length) return facts.ids?.length || facts.count ? 'some' : parts.some(part => part.errorCode === 'ambiguous') ? 'dup' : 'none';
  if (facts.none) return 'none';
  if (edited) return facts.total > facts.shown ? 'some' : 'edit';
  return facts.cut || facts.pending ? 'part' : 'ok';
}

/**
 * 执行后的结局。result._step 是执行端补充的事实（errorCode、parts、effect、kinds 等），不会发给模型。
 * clipped 表示结果太长、模型只看到一部分。
 */
export function toolOutcome(name, args, result, { identify, access = 'read', clipped = false } = {}) {
  const input = isObject(args) ? args : {}, output = isObject(result) ? result : {}, step = isObject(output._step) ? output._step : {};
  const call = describeCall(name, input, identify);
  const ok = output.ok !== false, blocked = Boolean(output.blocked);
  const parts = unresolved(output, step);
  const facts = { ...(ok && FACTS[name]?.(output, input)), ...step.facts };
  if (clipped && ok) facts.cut = true;
  const code = step.errorCode || (parts.some(part => part.errorCode === 'ambiguous') || output.needsVehicleChoice ? 'ambiguous' : parts[0]?.errorCode) || 'other';
  let mixed = '';
  if (name === 'run_subagent' && ok && facts.count < facts.total) mixed = facts.count ? 'some' : 'fail';
  const effect = isObject(step.effect) ? Object.fromEntries(Object.entries(step.effect).filter(([, n]) => n > 0)) : null;
  // 执行端核对过画布时以核对结果为准：写入工具也可能什么都没有改变。
  const edited = access === 'edit' && ok && (!effect || Object.keys(effect).length > 0);
  if (edited && effect && name === 'add_to_canvas') {
    facts.count = effect.added || 0;
    if (effect.added) facts.ids = step.added;
  } else if (ok && effect && !edited && name === 'add_to_canvas') facts.count = 0;
  const outcome = decide({ ok, blocked, aborted: Boolean(step.aborted), code, parts, facts, edited, mixed });
  const failed = ['dup', 'none', 'fail', 'block'].includes(outcome) && (!ok || mixed === 'fail');

  // 车型分支没有选定时没有重名的名字，候选取各分支的代表函数。
  const branches = output.needsVehicleChoice ? rowsOf(output.pathBranches) : [];
  const spread = Array.from({ length: LIMITS.candidates }, (_, i) => branches.map(branch => listOf(branch.sampleFunctions)[i])).flat();
  const candidates = listOf(facts.candidates).length ? facts.candidates : parts.flatMap(part => part.candidates || []);
  const own = clean(QUERIES[name]?.(input));
  const settled = ok && facts.ids !== undefined;
  return tidy({
    ...call, ...(facts.action && { action: facts.action }),
    ...(settled && { ids: idList(listOf(facts.ids)), names: [] }),
    // 名字已经对上具体定义后，不再重复写成检索词。
    query: facts.query || own || clean(parts[0]?.query) || (settled ? '' : call.query),
    file: facts.file ?? call.file, range: facts.range, outcome,
    count: outcome === 'dup' && parts.length === 1 ? parts[0].count : facts.count,
    shown: facts.shown, total: facts.total, files: facts.files, tables: facts.tables, kinds: facts.kinds,
    reach: facts.reach, callers: facts.callers, uncertain: facts.uncertain, writes: facts.writes, reads: facts.reads, pending: Boolean(facts.pending),
    candidates: idList(candidates.length ? candidates : spread.filter(Boolean), LIMITS.candidates),
    branches: branches.map(branch => clean(branch.prefix)).slice(0, LIMITS.candidates),
    // 只有一个名字且全部失败时，顶层字段已经说清楚。
    parts: parts.length > 1 || (parts.length && outcome === 'some') ? parts.slice(0, LIMITS.parts) : [],
    remark: ok ? clean(output.note, LIMITS.error) : '', reviewing: Boolean(output.updatedWhileReviewing),
    effect: effect && Object.keys(effect).length ? effect : undefined,
    errorCode: failed ? code : undefined,
    error: ok ? '' : clean(output.error, LIMITS.error),
  });
}

const labelKeys = entry => listOf(entry?.labels ?? entry?.label).map(label => JSON.stringify([label?.preset, label?.text, label?.note]));
const differing = (before = {}, after = {}, same) => unique([...Object.keys(before), ...Object.keys(after)])
  .filter(key => !same(before[key], after[key])).length;

/**
 * 一次写入实际改变了什么。visible(page) 返回画布上的节点 ID 集合。
 * 只比较写入前后的画布，不采信工具自己报的数量：对象可能本来就在画布上。
 */
export function canvasEffect(before, after, visible) {
  const had = visible(before.page), has = visible(after.page);
  const added = [...has].filter(id => !had.has(id)), removed = [...had].filter(id => !has.has(id));
  const { edges = {}, nodes = {}, layout = {} } = before.overlay || {}, next = after.overlay || {};
  const edgeKey = edge => [edge.from, edge.to, edge.line].join('|');
  const drawn = new Set(listOf(before.inferredEdges).map(edgeKey)), now = new Set(listOf(after.inferredEdges).map(edgeKey));
  return {
    ids: added,
    counts: {
      added: added.length, removed: removed.length,
      labels: sum(Object.entries(next.edges || {}).map(([key, entry]) => {
        const old = labelKeys(edges[key]);
        return labelKeys(entry).filter(label => !old.includes(label)).length;
      })),
      edges: [...now].filter(key => !drawn.has(key)).length, edgesRemoved: [...drawn].filter(key => !now.has(key)).length,
      moved: sum(unique([...Object.keys(layout), ...Object.keys(next.layout || {})]).map(key =>
        differing(layout[key]?.nodes, next.layout?.[key]?.nodes, (a, b) => a?.x === b?.x && a?.y === b?.y))),
      marks: differing(nodes, next.nodes, (a, b) => a?.change === b?.change && a?.color === b?.color),
    },
  };
}

/** 同一次调用可能分几次写入。 */
export function mergeEffects(effects) {
  const effect = {};
  for (const { counts } of effects) for (const [key, n] of Object.entries(counts)) effect[key] = (effect[key] || 0) + n;
  return { effect, added: unique(effects.flatMap(item => item.ids || [])) };
}
