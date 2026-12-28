/**
 * 工具结果送给模型前的整理：
 * 1. 小结果原样发送；
 * 2. 大结果先去掉只供界面使用或能从完整 ID 推出的字段，信息不减少；
 * 3. 仍然超限才截断，并写明省略了多少、怎样取得其余部分。
 */
const RAW_LIMIT = 4000;
const MIN_CAP = 160;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sizeOf = value => JSON.stringify(value)?.length ?? 0;

// 逐条记录里没有信息量的默认值。其他空列表表示「查过，没有」，必须保留。
const isDefault = (key, value) => (key === 'indirect' && value === false) || (key === 'fields' && !value?.length);

/** 从 offset 起取一段列表，没列完时写明还剩多少。空的续查页也保留字段，表示后面没有了。 */
export function listPage(key, list, limit, offset = 0) {
  const page = list.slice(offset, offset + limit), left = list.length - offset - page.length;
  return { [key]: page, ...(left > 0 && { [key + 'Omitted']: left }) };
}

/** id 已包含文件和名称时不再重复发送。 */
function compact(value) {
  if (Array.isArray(value)) return value.map(compact);
  if (!isObject(value)) return value;
  const out = {};
  const id = typeof value.id === 'string' ? value.id : '';
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || isDefault(key, item)) continue;
    if (id && key === 'name' && (id.endsWith('::' + item) || id === item)) continue;
    if (id && key === 'file' && id.startsWith(item + '::')) continue;
    out[key] = compact(item);
  }
  return out;
}

const uniqueLists = lists => [...new Map((lists || []).map(list => [JSON.stringify(list), list])).values()];

const callLine = ({ from, to, line }) => `${from} -> ${to}:${line}`;

const VIEWS = {
  // 画布摘要：连线写成「调用方 -> 被调方:行号」，已有标签附在后面；建议标签同样成行，周期附上依据。
  find_symbols: ({ canvasEdges, suggestedLabels, ...output }) => !canvasEdges ? output : { ...output,
    canvasEdges: canvasEdges.map(edge => callLine(edge) + (edge.skipCallOrder ? ' [skipCallOrder]' : '') + (edge.labels?.length ? ` [${edge.labels.map(label => label.text).join(', ')}]` : '')),
    suggestedLabels: suggestedLabels?.map(label => `${callLine(label)} = ${label.text}` +
      (label.preset === 'task' && label.evidence ? ` (${label.evidence})` : '')),
  },
  arrange_canvas(output) {
    if (output.action !== 'inspect' || !Array.isArray(output.nodes)) return output;
    const names = new Map();
    for (const node of output.nodes) names.set(node.name, (names.get(node.name) || 0) + 1);
    const label = new Map(output.nodes.map(node => [node.id, names.get(node.name) === 1 ? node.name : node.id]));
    const row = ({ id, x, y, w, h }) => [id, x, y, w, h];
    // 坐标按 [id, x, y, w, h] 成行；连线在画布内名称唯一时只写名称。
    return { ...output, columns: 'id, x, y, w, h', nodes: output.nodes.map(row), groups: output.groups?.map(row), containers: output.containers?.map(row),
      edges: output.edges?.map(edge => `${label.get(edge.from) || edge.from} -> ${label.get(edge.to) || edge.to}${edge.kind === 'var' ? ' (var)' : ''}`) };
  },
  trace_upstream({ chains, ...output }) {
    return { ...output, traces: output.traces?.map(trace => ({ ...trace,
      // 链路首项就是任务 ID；多次调用同一函数只算一条路径。
      ...(trace.chains && { chains: trace.chains.map(chain => chain.path) }),
      ...(trace.downstreamPaths && { downstreamPaths: uniqueLists(trace.downstreamPaths) }),
    })) };
  },
  inspect_dataflow({ chains, ...output }) {
    // 读写者已单独列全时，逐条的边只是同一内容的另一种写法。
    if (output.writers || output.readers) return { ...output, edges: undefined, peers: undefined };
    if (output.rwPaths) return { ...output, rwPaths: output.rwPaths.map(({ nodes, ...path }) => ({ ...path,
      edges: path.edges?.map(({ variable, ...edge }) => edge) })) };
    const inEdges = new Set((output.edges || []).flatMap(edge => [edge.from, edge.to]));
    return { ...output, edges: output.edges?.map(({ variable, ...edge }) => edge),
      peers: output.peers?.filter(peer => !inEdges.has(peer.id)) };
  },
  present_logic({ chains, canvasOverlay, presentation, ...output }) {
    return { ...output, ...(presentation && {
      layers: presentation.steps.map(step => ({ title: step.title, nodeIds: step.nodeIds })),
      edgeKeys: [...new Set(presentation.steps.flatMap(step => step.edgeKeys || []))],
    }) };
  },
  canvas_visual: ({ canvasOverlay, ...output }) => output,
  run_subagent: ({ chains, ...output }) => output,
  read_function(output) {
    const view = item => {
      const tasks = new Set((item.upstreamTasks || []).map(task => task.id));
      const { taskPeriods, ...rest } = item;
      return { ...rest,
        ...(taskPeriods?.some(period => !tasks.has(period.task)) && { taskPeriods }),
        ...(item.upstreamTasks && { upstreamTasks: item.upstreamTasks.map(({ periods, source, ...task }) => task) }),
        ...(item.calls && { calls: item.calls.map(({ callee, ...call }) =>
          call.to?.endsWith('::' + callee) ? call : { callee, ...call }) }),
      };
    };
    return output.batch ? { ...output, items: output.items.map(view) } : view(output);
  },
};

/** 列表里的列表是一条路径，起点和终点说明它从哪里到哪里。放不下时省略中间并写明个数。 */
function limitPath(path, cap) {
  if (sizeOf(path) <= cap || path.length < 4) return path;
  const head = [path[0]], tail = [path.at(-1)];
  let used = sizeOf(head) + sizeOf(tail) + 12;
  for (let left = 1, right = path.length - 2; left <= right;) {
    const front = head.length <= tail.length, item = path[front ? left : right];
    used += sizeOf(item) + 1;
    if (used > cap) break;
    if (front) { head.push(item); left++; } else { tail.unshift(item); right--; }
  }
  const omitted = path.length - head.length - tail.length;
  return omitted ? [...head, `…[-${omitted}]`, ...tail] : path;
}

/** 每个列表、长文本至多占 cap 个字符；省略的数量写在旁边。 */
function limitTo(value, cap, notes, key = '') {
  if (typeof value === 'string') {
    if (value.length <= cap) return value;
    // 源码按整行截断，避免给出半行代码。
    const cut = value.slice(0, cap);
    const line = key === 'source' ? cut.lastIndexOf('\n') : -1;
    const kept = line > cap / 2 ? cut.slice(0, line) : cut;
    return kept + `\n…[-${value.length - kept.length}]`;
  }
  if (Array.isArray(value)) {
    const out = [];
    let used = 2;
    for (const item of value) {
      const next = Array.isArray(item) ? limitPath(item, cap) : limitTo(item, cap, notes, key);
      const size = sizeOf(next) + 1;
      if (out.length && used + size > cap) break;
      out.push(next);
      used += size;
    }
    return out;
  }
  if (!isObject(value)) return value;
  const out = {};
  for (const [name, item] of Object.entries(value)) {
    if (name === 'pathBranches' || name === 'error') { out[name] = item; continue; }
    // 工具自己也可能没有列完，两处省略的数量相加。
    if (name.endsWith('Omitted') && out[name] !== undefined) continue;
    const next = limitTo(item, cap, notes, name);
    out[name] = next;
    if (Array.isArray(item) && next.length < item.length) out[name + 'Omitted'] = item.length - next.length + (Number(value[name + 'Omitted']) || 0);
    // 截断的源码要给出实际保留到哪一行，续读时才能从下一行开始。
    if (name === 'source' && next !== item && Number.isInteger(value.startLine)) {
      out.keptEndLine = value.startLine + next.slice(0, next.lastIndexOf('\n…[')).split('\n').length - 1;
    }
  }
  return out;
}

function clipInspection(output, maxChars) {
  const { nodes, groups, containers, edges, ...summary } = output;
  const lists = { nodes, groups, containers, edges };
  const clipped = { ...summary, truncated: true, nodes: [], groups: [], containers: [], edges: [],
    omitted: Object.fromEntries(Object.entries(lists).map(([key, items]) => [key, items?.length || 0])) };
  let remaining = maxChars - sizeOf(clipped);
  for (const [key, items] of Object.entries(lists)) {
    for (const item of items || []) {
      const size = sizeOf(item) + (clipped[key].length ? 1 : 0);
      if (size > remaining) break;
      clipped[key].push(item);
      clipped.omitted[key]--;
      remaining -= size;
    }
  }
  return JSON.stringify(clipped);
}

/**
 * 返回始终合法的 JSON 文本。hint 说明怎样取得省略的部分。
 */
export function renderToolOutput(name, output, { maxChars = 12000, hint = '' } = {}) {
  const raw = JSON.stringify(output) ?? 'null';
  if (raw.length <= Math.min(RAW_LIMIT, maxChars)) return raw;
  if (output?.action === 'inspect' && Array.isArray(output.nodes)) {
    const view = VIEWS.arrange_canvas(output), text = JSON.stringify(view);
    return text.length <= maxChars ? text : clipInspection(view, maxChars);
  }
  if (!isObject(output)) {
    const text = typeof output === 'string' ? output : raw;
    return JSON.stringify({ truncated: true, ...(hint && { more: hint }), text: text.slice(0, Math.max(MIN_CAP, maxChars - 200)) });
  }
  const view = compact(VIEWS[name] && output.ok !== false ? VIEWS[name](output) : output);
  const text = JSON.stringify(view);
  if (text.length <= maxChars) return text;

  const marked = { ok: output.ok !== false, ...(hint && { more: hint }), ...view, truncated: true,
    ...(Array.isArray(view.pathBranches) && {
      pathBranches: view.pathBranches.map(branch => ({ prefix: typeof branch === 'string' ? branch : branch?.prefix })),
    }) };
  // 二分找出能放下的最大份额，让多个列表和多段源码按同一上限各自保留开头。
  let low = MIN_CAP, high = maxChars, best = JSON.stringify(limitTo(marked, low));
  while (high - low > 64) {
    const cap = (low + high) >> 1;
    const candidate = JSON.stringify(limitTo(marked, cap));
    if (candidate.length <= maxChars) { best = candidate; low = cap; } else high = cap;
  }
  if (best.length <= maxChars) return best;
  const minimal = { ok: marked.ok, truncated: true, ...(hint && { more: hint }),
    ...(view.needsVehicleChoice && { needsVehicleChoice: true }), ...(marked.pathBranches && { pathBranches: marked.pathBranches }),
    ...(view.error && { error: view.error }) };
  // 预览是 JSON 片段，写进字符串时引号会被转义而变长，按实际长度收紧。
  for (let size = maxChars; ; size = Math.floor(size * 0.8)) {
    const preview = JSON.stringify({ ...minimal, preview: best.slice(0, size) });
    if (preview.length <= maxChars || size < 100) return preview;
  }
}
