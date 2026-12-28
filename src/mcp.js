/**
 * 内置 MCP 服务器：让 AI 客户端直接读取调用图、调整标注 / 布局、导出图表。
 *
 * 形态选型（见 docs/mcp.md）：
 * - Streamable HTTP 传输，挂在主服务器的 /mcp 路径上，零新依赖；
 * - 工具实现全部桥接到进程内 HTTP API（fetch 127.0.0.1 的自己），
 *   与浏览器 UI 走完全相同的路径——校验、事件记录、持久化天然一致，
 *   时间轴里还能通过 actor=ai 区分出 AI 的改动。
 *
 * 权限模型（三档，默认只读）：
 * - off        MCP 整体禁用，只保留协议握手
 * - readonly   只读 + 导出（导出只写 out/ 产物，不改工程数据）
 * - readwrite  全量（标注 / 删除恢复 / 布局 / 切工程）
 *
 * 权限优先级：环境变量 CALLGRAPH_MCP > 库里 setting 表的 mcp.access > 默认 readonly。
 * UI 的「AI 访问」设置面板读写后者；环境变量留给测试 / 无头场景。
 *
 * 协议实现说明：
 * - 无会话模式（不返回 Mcp-Session-Id），每个 POST 独立处理；
 * - 支持批量 JSON-RPC（body 为数组）与通知（无 id → 202 空体，由调用方处理）；
 * - 不开 SSE，GET /mcp 由 server.js 直接回 405。
 */

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'tcu-callgraph', version: '0.2.0' };
const AI_INSTRUCTIONS = [
  'AI 绘图与标注强制规范',
  '1. 写入前先用 cg_page 对齐当前画布，再用 cg_source 读实际 C 源码。结合 cg_search、cg_node、cg_dataflow 和 cg_detect_tasks 核对函数、调用关系、周期及变量读写。',
  '已知源码是 Windows CP932 时，调用 cg_source 传 encoding: "cp932"，按 sourceEncoding 核对。引述注释、字符串、标识符和写图上标签时保留原文及全角、半角。源码修改须保留原编码和换行，新增文字应能用 CP932 无损表示。',
  '2. 变更分析先用 cg_changes 取快照，以相同 snapshotId 和函数 id 查看 trace。已入图的版本也可用 cg_trace_to_task。核对每个 TASK / ISR 的路径、命名推断和间接调用，按分页提示续查，有缺口须说明。用 cg_compose_view 传 snapshotId、changedFunctionIds，在同一比较中显示各入口、中间调用和直接增删关系。每次最多 80 个函数。',
  '3. 用 cg_apply_task_labels 写标签。只在有周期或调度证据的调用线上写 TASK，文字带周期，note 记录文件行号和依据。每个调用方只给当前画布可见的调用按源码顺序从 コール順1 连续编号，隐藏调用不占号。多目标函数指针分派占一个位置，跳过其固定编号，其他调用禁止重号。分支或求值顺序不明时说明已知范围。',
  '4. 节点按定义源码分类。未改的 TASK、调用方、被调用方和仅受影响者均为 existing（既存绿），自身定义修改为 modified（変更黄），新增为 added（追加粉），删除为 deleted（削除灰）。',
  '5. 连线按关系在两个版本中是否存在独立分类。既有调用及读写关系保持 existing 黑线，新增关系才用 added 红线，删除关系用 deleted 黑线加 ✕。函数变黄不改变既有线色。比较视图直接使用自动分类；普通工程用 cg_annotate 写已核实的 change，标签用预设样式。',
].join('\n');

export const ACCESS_LEVELS = ['off', 'readonly', 'readwrite'];

/** 环境变量覆盖值是否合法 */
export function validAccess(v) {
  return ACCESS_LEVELS.includes(String(v || '').toLowerCase());
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });

// ---------------------------------------------------------------------------
// 工具定义
//
// 每个工具：name / description / access('read'|'write'|'export') /
// inputSchema(JSON Schema) / run(args, ctx)。
// ctx 提供 baseUrl 与 fetchImpl，run 统一返回 JSON 可序列化对象。
// ---------------------------------------------------------------------------

/** 桥接 GET：URLSearchParams 已编码好 */
async function get(ctx, pathAndQuery) {
  const res = await ctx.fetchImpl(`${ctx.baseUrl}${pathAndQuery}`, ctx.projectId === undefined ? undefined : {
    headers: { 'X-Callgraph-Project': String(ctx.projectId),
      ...(ctx.sessionRevision === undefined ? {} : { 'X-Callgraph-Session': String(ctx.sessionRevision) }) },
  });
  const payload = await res.json();
  return res.ok === false ? { ...payload, ok: false, status: res.status } : payload;
}

/** 桥接 POST：写操作统一带 actor:'ai'，时间轴据此区分 AI 与人工改动 */
async function post(ctx, path, body) {
  const res = await ctx.fetchImpl(`${ctx.baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json',
      ...(ctx.projectId === undefined ? {} : { 'X-Callgraph-Project': String(ctx.projectId) }),
      ...(ctx.sessionRevision === undefined ? {} : { 'X-Callgraph-Session': String(ctx.sessionRevision) }) },
    body: JSON.stringify({ ...body, actor: 'ai' }),
  });
  return res.json();
}

/**
 * 导出产物文件名统一校验：只允许 out/ 下的相对文件名。
 * 拒绝绝对路径、目录分隔符与 ..——MCP 的调用方是 AI，不该拿到任意路径写盘能力。
 */
function safeOutName(out, fallbackExt) {
  let name = String(out || '').trim();
  if (!name) return { name: `callgraph-${Date.now()}.${fallbackExt}` };
  if (/[\\/]|\.\./.test(name)) return { error: 'outPath 只能是 out/ 下的文件名' };
  return { name };
}

/**
 * 桥接「返回文件流」的导出端点：拿响应 buffer 写进 out/。
 */
async function downloadTo(ctx, pathAndQuery, outPath, fallbackExt) {
  const n = safeOutName(outPath, fallbackExt);
  if (n.error) return { ok: false, error: n.error };
  const res = await ctx.fetchImpl(`${ctx.baseUrl}${pathAndQuery}`);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return { ok: false, error: text || `导出失败：HTTP ${res.status}`, status: res.status };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const target = await ctx.writeOut(n.name, buf, ctx.sessionRevision);
  return { ok: true, path: target, bytes: buf.length };
}

const labelSchema = {
  type: 'object', required: ['preset'], additionalProperties: false,
  properties: {
    preset: { enum: ['task', 'conn', 'call', 'free'] }, text: { type: 'string', maxLength: 40 },
    note: { type: 'string', maxLength: 80 }, order: { type: 'integer', minimum: 1 },
    num: { type: 'integer', minimum: 1 }, id: { type: 'string' }, dx: { type: 'number' }, dy: { type: 'number' },
  },
};
const annotationText = { note: { type: ['string', 'null'] }, tag: { type: ['string', 'null'] } };
const nodeAnnotation = {
  type: 'object', additionalProperties: false, properties: {
    ...annotationText, change: { enum: ['existing', 'modified', 'added', 'deleted', null] },
    nameMode: { enum: ['alias', 'target', null] },
  },
};
const edgeAnnotation = {
  type: 'object', additionalProperties: false, properties: {
    ...annotationText, change: { enum: ['existing', 'added', 'deleted', null] },
    label: { anyOf: [labelSchema, { type: 'null' }] },
    labels: { type: ['array', 'null'], items: labelSchema, maxItems: 8 },
  },
};
const tracePage = {
  offset: { type: 'integer', minimum: 0, default: 0 },
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 32 },
};
const traceVersion = { type: 'string', enum: ['before', 'after'], description: '比较快照版本，默认修改后，删除的函数默认修改前' };
function queryFields(args, fields) {
  const q = new URLSearchParams();
  for (const key of fields) if (args[key] !== undefined) q.set(key, args[key]);
  return q;
}

const TOOLS = [
  // ---- 读 ----
  {
    name: 'cg_stats',
    description: '当前工程的统计概览：函数数、调用数、宏、函数指针表、文件清单、环、已删除数量。',
    access: 'read',
    inputSchema: { type: 'object', properties: {} },
    run: (_a, ctx) => get(ctx, '/api/stats'),
  },
  {
    name: 'cg_project',
    description: '当前打开的工程身份：名字、路径、指纹是否与上次扫描一致（changed=true 表示代码变过）。',
    access: 'read',
    inputSchema: { type: 'object', properties: {} },
    run: (_a, ctx) => get(ctx, '/api/project'),
  },
  {
    name: 'cg_page',
    description:
      '用户页面当前正在看的视图：入口函数、展开深度、布局模式、选中的节点/连线、是否在回看历史。' +
      '想让改动直接出现在用户眼前时，先用它对齐上下文（比如按用户正在看的入口去 cg_view），' +
      '写操作会通过推送通道实时反映到打开的页面上。',
    access: 'read',
    inputSchema: { type: 'object', properties: {} },
    run: (_a, ctx) => get(ctx, '/api/page'),
  },
  {
    name: 'cg_projects',
    description: '最近打开过的工程列表（含 id、名字、路径、是否固定、是否当前）。',
    access: 'read',
    inputSchema: { type: 'object', properties: {} },
    run: (_a, ctx) => get(ctx, '/api/projects'),
  },
  {
    name: 'cg_tree',
    description: '当前工程的文件树：目录层级、每个文件里的函数清单。',
    access: 'read',
    inputSchema: { type: 'object', properties: {} },
    run: (_a, ctx) => get(ctx, '/api/tree'),
  },
  {
    name: 'cg_variants',
    description: '工程里互斥的车型 / 硬件目录（同名文件、同名函数各有一份，不会同时编译）：各维度的取值、函数数和当前选定的取值。active 为 null 表示未选定，此时同名函数须由用户指明车型，不能任取一个。rest 是没有自己目录的车型：全部使用公共文件，也是一个可选的取值；values 里的 replaces 是该车型顶替了几份公共文件，replaced 逐份列出。evidence 是车型的依据：build 构建配置、table 机种一览表、directory 只凭目录；build 是选定的构建配置编译到的车型。工程带有机种一览表 Project.def 时，取值按文件次序排列并附该行内容（label、rows），source 是来源文件，absent 是表里有但没有源码目录的车型；unmatched 表示有这份文件，但没有对上两个以上的车型目录；文件不说明当前是哪个车型。',
    access: 'read',
    inputSchema: { type: 'object', properties: {} },
    run: (_a, ctx) => get(ctx, '/api/variants'),
  },
  {
    name: 'cg_search',
    description: '按函数名搜索，返回 results（函数 id、所在文件行号、入度出度）和 total。truncated 为 true 时用 nextOffset 续查；hidden 表示该函数从画布移出过。后续工具都吃这里的 id。同名函数在各车型的实现排在一起，variant 是所属车型（空串为公共代码），所选车型排最前；可用「z155 函数名」限定。',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '搜索词（函数名子串）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 40, description: '本页条数' },
        offset: { type: 'integer', minimum: 0, default: 0, description: '从第几条开始，用上一页的 nextOffset' },
      },
      required: ['q'],
    },
    run: (a, ctx) => get(ctx, '/api/search?' + new URLSearchParams({ q: String(a.q || ''), limit: String(a.limit ?? 40), offset: String(a.offset ?? 0) })),
  },
  {
    name: 'cg_view',
    description:
      '取一张调用图视图：给定入口函数（不给则自动选入口），返回带坐标的节点、路由后的连线、文件分组框——这就是界面上画的同一份数据，也是 SVG 导出的输入。' +
      'root 不填时自动挑选入口函数。',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '入口函数 id（形如 "main.c::main"）' },
        roots: { type: 'array', items: { type: 'string' }, description: '多入口合并视图' },
        up: { type: 'integer', description: '向上展开层数（谁调用了它）', default: 0 },
        down: { type: 'integer', description: '向下展开层数（它调用了谁）', default: 3 },
        group: { type: 'boolean', description: '按文件分组布局', default: true },
      },
    },
    run: (a, ctx) => {
      const q = new URLSearchParams();
      const roots = (a.roots && a.roots.length ? a.roots : a.root ? [a.root] : []).filter(Boolean);
      if (roots.length === 1) q.set('root', roots[0]);
      else if (roots.length > 1) q.set('roots', roots.join(','));
      q.set('up', String(Math.max(0, Number(a.up ?? 0))));
      q.set('down', String(Math.max(0, Number(a.down ?? 3))));
      q.set('group', a.group === false ? '0' : '1');
      return get(ctx, '/api/view?' + q);
    },
  },
  {
    name: 'cg_node',
    description: '函数详情、直接入边出边、标注，以及可达的上游 TASK / ISR 及代表路径。',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '函数 id（cg_search 的结果）' } },
      required: ['id'],
    },
    run: (a, ctx) => get(ctx, '/api/node?id=' + encodeURIComponent(String(a.id || ''))),
  },
  {
    name: 'cg_source',
    description: '按函数 id 或相对路径和行范围读取 C 源码，最多 250 行。已知日文工程为 CP932 时传 encoding: "cp932"。返回实际使用的 sourceEncoding；按函数读还返回周期、调用、变量访问和上游 TASK / ISR 路径。',
    access: 'read',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '来自 cg_search 的函数 id' },
        file: { type: 'string', description: '来自 cg_tree 的项目相对路径' },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
        encoding: { type: 'string', enum: ['auto', 'cp932', 'utf-8'], default: 'auto', description: '本次源码读取的编码。文件 BOM 优先' },
        version: traceVersion,
      },
      oneOf: [{ required: ['id'] }, { required: ['file', 'startLine', 'endLine'] }],
    },
    run: (a, ctx) => {
      const q = new URLSearchParams();
      for (const key of ['id', 'file', 'startLine', 'endLine', 'version', 'encoding']) if (a[key] !== undefined) q.set(key, a[key]);
      return get(ctx, '/api/source?' + q);
    },
  },
  {
    name: 'cg_trace_to_task',
    description: '从指定函数反向遍历当前解析器的调用图。每个已识别的 TASK / ISR 入口返回一条完整最短路径和逐边证据。nextOffset 可续查，无已识别入口时返回 no-task。',
    access: 'read',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: {
      id: { type: 'string' }, version: traceVersion, ...tracePage,
    } },
    run: (a, ctx) => get(ctx, '/api/trace-to-task?' + queryFields(a, ['id', 'version', 'offset', 'limit'])),
  },
  {
    name: 'cg_changes',
    description: '读取当前已应用的目录/Git 比较，普通工程默认比较 HEAD 与工作区。列出定义变更和关系变更；传 id 可查看其所有相邻关系、两端状态及该函数在快照中的入口路径。detectedChange 是自动结果，change 含用户在比较中的手动调整。按 nextOffset 翻页。',
    access: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      id: { type: 'string', description: '聚焦的函数或变量 ID' },
      snapshotId: { type: 'string', description: '翻页或聚焦时沿用首次响应的快照 ID' },
      baseRef: { type: 'string', description: '普通工程的 Git 基准，默认 HEAD' },
      targetRef: { type: 'string', description: '普通工程的 Git 目标，支持 WORKTREE、INDEX 或提交引用' },
      ...tracePage, version: traceVersion, traceOffset: tracePage.offset, traceLimit: tracePage.limit,
    } },
    run: (a, ctx) => get(ctx, '/api/mcp-changes?' + queryFields(a, ['id', 'snapshotId', 'baseRef', 'targetRef', 'offset', 'limit', 'version', 'traceOffset', 'traceLimit'])),
  },
  {
    name: 'cg_vars',
    description: '全工程全局变量 / 常量清单（变量节点的 id 从这里拿）。',
    access: 'read',
    inputSchema: { type: 'object', properties: {} },
    run: (_a, ctx) => get(ctx, '/api/vars'),
  },
  {
    name: 'cg_shared_vars',
    description: '被多个函数共享的全局变量（跨函数数据耦合的风险点）。',
    access: 'read',
    inputSchema: { type: 'object', properties: {} },
    run: (_a, ctx) => get(ctx, '/api/shared-vars'),
  },
  {
    name: 'cg_dataflow',
    description: '按需数据流分析：dir=out 看它写的变量影响哪些函数，dir=in 看谁的状态影响它。',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        fn: { type: 'string', description: '函数 id' },
        dir: { type: 'string', enum: ['in', 'out'], default: 'out' },
      },
      required: ['fn'],
    },
    run: (a, ctx) =>
      get(
        ctx,
        '/api/dataflow?fn=' + encodeURIComponent(String(a.fn || '')) + '&dir=' + (a.dir === 'in' ? 'in' : 'out')
      ),
  },
  {
    name: 'cg_orphans',
    description: '失效标注清单：库里指向已不存在的函数 / 连线 / 布局槽位的条目。',
    access: 'read',
    inputSchema: { type: 'object', properties: {} },
    run: (_a, ctx) => get(ctx, '/api/orphans'),
  },
  {
    name: 'cg_events',
    description: '时间轴事件列表（倒序）：标注、删除、布局、AI 改动（actor=ai）都能追溯，含恢复用的 eventId。',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', description: '最多返回条数', default: 50 } },
    },
    run: (a, ctx) => get(ctx, '/api/events?limit=' + Math.min(1000, Math.max(1, Number(a.limit || 50)))),
  },
  // ---- 写（需要 readwrite）----
  {
    name: 'cg_switch',
    description: '切换当前工程（按 id 或绝对路径）。切换后其他工具都作用在新工程上。',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '工程 id（cg_projects 的结果）' },
        path: { type: 'string', description: '工程根目录绝对路径' },
      },
    },
    run: (a, ctx) => post(ctx, '/api/switch', { id: a.id, path: a.path }),
  },
  {
    name: 'cg_set_variant',
    description: '选定当前车型：展开、搜索排序和追踪只看这个车型与公共代码，页面同步更新。value 传 null 恢复全部车型。取值来自 cg_variants，包括 rest（其余车型）。调用里带 absent 的表示 variants 所列车型没有这个函数的定义，带 ambiguous 的表示说不清是哪一份。',
    access: 'write',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['value'],
      properties: {
        dimension: { type: 'string', description: 'cg_variants 返回的维度 id，只有一个维度时可省略' },
        value: { type: ['string', 'null'] },
      },
    },
    run: (a, ctx) => post(ctx, '/api/variants', { dimension: a.dimension, value: a.value ?? null }),
  },
  {
    name: 'cg_detect_tasks',
    description:
      '服务端扫源码自动找 TASK / コール順 线索：函数名带周期（Task_10ms 等）的任务、ISR 调度边、' +
      '画布中每个调用方的可见调用顺序，空画布回退到完整源码。返回建议清单（含 edgeKey 与证据），不落库——' +
      '用 cg_source 核实后，将确认的标签交给 cg_apply_task_labels。',
    access: 'read',
    inputSchema: { type: 'object', properties: {} },
    run: (_a, ctx) => get(ctx, '/api/detect-tasks?canvas=1'),
  },
  {
    name: 'cg_compose_view',
    description: '将精选的函数和变量推送到画布。分析变更时用 changedFunctionIds 自动补齐每个入口的一条完整证据链；无入口返回提示，超出 80 个函数须分批选链。比较中的组图只作用于当前比较。',
    access: 'write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['replace', 'add'] },
        snapshotId: { type: 'string', description: '沿用 cg_changes 的快照并按比较结果自动着色。首次进入该 Git 快照用 replace' },
        roots: { type: 'array', items: { type: 'string' }, maxItems: 80, description: '入口函数 ID，和 functionIds 合计提交 1–80 项' },
        functionIds: { type: 'array', items: { type: 'string' }, maxItems: 80 },
        changedFunctionIds: { type: 'array', items: { type: 'string' }, maxItems: 80, description: '已核实的变更函数，服务端补齐解析到的上游 TASK / ISR 路径' },
        up: { type: 'integer', minimum: 0, maximum: 5, default: 0 },
        down: { type: 'integer', minimum: 0, maximum: 5, description: '提供精选 functionIds 时默认 0，否则默认 1' },
        vars: { type: 'array', items: { type: 'string' }, description: 'cg_vars 返回的全局变量 id' },
        selected: { type: 'string', description: '在结果画布中高亮的节点 ID' },
        reason: { type: 'string', maxLength: 240, description: '显示在用户画布上的筛选理由' },
      },
    },
    run: (a, ctx) => post(ctx, '/api/mcp-compose', a),
  },
  {
    name: 'cg_apply_task_labels',
    description: '批量写入 TASK、コール順 和結合点标签。TASK 文字须有周期，note 写出源码依据。同一调用方的多目标函数指针分派跳过固定编号并返回 skippedEdgeKeys，其余标签一起校验写入，正常调用仍拒绝重号。',
    access: 'write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: {
        items: {
          type: 'array', minItems: 1, maxItems: 200,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['edgeKey', 'preset'],
            properties: {
              edgeKey: { type: 'string', description: '实际调用边 from->to:line，省略行号时使用画布代表边' },
              preset: { type: 'string', enum: ['task', 'call', 'conn', 'free'] },
              text: { type: 'string', maxLength: 40 },
              order: { type: 'integer', minimum: 1, description: '每个调用方按画布可见调用从 1 编号，也可用 コール順N 文字' },
              note: { type: 'string', maxLength: 80 },
            },
          },
        },
        merge: { type: 'boolean', default: true, description: '保留该边上未提交的其他标签类型' },
      },
    },
    run: (a, ctx) => post(ctx, '/api/mcp-task-labels', a),
  },
  {
    name: 'cg_annotate',
    description:
      '给节点或连线写备注或经核实的 change。节点按自身定义使用四色分类，连线只接受 existing、added、deleted，null 可清除分类。' +
      '既有关系保持黑线，新增关系用红线，删除关系用黑线加 ✕。标签按预设配色，优先用 cg_apply_task_labels。修改会推送到画布并记入时间轴。',
    access: 'write',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        nodeId: { type: 'string', description: '函数 / 变量节点 id（与 edgeKey 二选一）' },
        edgeKey: { type: 'string', description: '连线 key，格式 "from->to:行号"' },
        data: { type: 'object' },
      },
      oneOf: [
        { required: ['nodeId'], not: { required: ['edgeKey'] }, properties: { data: nodeAnnotation } },
        { required: ['edgeKey'], not: { required: ['nodeId'] }, properties: { data: edgeAnnotation } },
      ],
      required: ['data'],
    },
    run: (a, ctx) => {
      if (!!a.nodeId === !!a.edgeKey) return { ok: false, error: 'nodeId 与 edgeKey 必须二选一' };
      return post(ctx, '/api/overlay', { nodeId: a.nodeId, edgeKey: a.edgeKey, data: a.data });
    },
  },
  {
    name: 'cg_delete',
    description:
      '从图上隐藏函数 / 连线（只记录，不动源码）：restore=false 删除、true 恢复、clear=true 恢复全部。',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        nodes: { type: 'array', items: { type: 'string' }, description: '要删除/恢复的函数 id 列表' },
        edges: { type: 'array', items: { type: 'string' }, description: '连线 key 列表（from->to:line）' },
        restore: { type: 'boolean', description: 'true=恢复，false=删除', default: false },
        clear: { type: 'boolean', description: 'true=恢复所有已删除项（忽略 nodes/edges）', default: false },
      },
    },
    run: (a, ctx) => post(ctx, '/api/delete', { nodes: a.nodes, edges: a.edges, restore: !!a.restore, clear: !!a.clear }),
  },
  {
    name: 'cg_save_layout',
    description:
      '保存手工连线列表 manual；节点与连线路径统一由 ELK 排版。',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '该布局所属的入口函数 id（空字符串=自动布局视图）' },
        mode: { type: 'string', enum: ['group', 'flat'], description: '布局模式', default: 'group' },
        manual: { type: 'array', items: { type: 'object' }, description: '手工连线 [{from, to}]' },
        clear: { type: 'boolean', description: 'true=清空该布局存档', default: false },
      },
    },
    run: (a, ctx) =>
      post(ctx, '/api/layout', {
        root: a.root,
        mode: a.mode === 'flat' ? 'flat' : 'group',
        manual: a.manual,
        clear: !!a.clear,
      }),
  },
  // ---- 导出（readonly 即可用：只写 out/ 产物目录）----
  {
    name: 'cg_export_svg',
    description:
      '导出当前视图为 SVG 文件（矢量图，按查询参数生成布局，使用固定配色，不读取浏览器自定义主题）。root 不填时自动挑入口。返回写入的文件路径。',
    access: 'export',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '入口函数 id（空=自动选择）' },
        up: { type: 'integer', default: 0 },
        down: { type: 'integer', default: 3 },
        group: { type: 'boolean', default: true },
        out: { type: 'string', description: '输出文件名（只能落在 out/ 下，如 "bus.svg"）' },
      },
    },
    run: async (a, ctx) => {
      const n = safeOutName(a.out, 'svg');
      if (n.error) return { ok: false, error: n.error };
      return post(ctx, '/api/export/svg', {
        root: a.root || '',
        up: Number(a.up ?? 0),
        down: Number(a.down ?? 3),
        group: a.group !== false,
        out: n.name,
      });
    },
  },
  {
    name: 'cg_export_xlsx',
    description: '导出整个调用关系为 Excel 表（函数清单 + 调用表 + 宏 + 函数指针）。返回写入的文件路径。',
    access: 'export',
    inputSchema: {
      type: 'object',
      properties: { out: { type: 'string', description: '输出文件名（只能落在 out/ 下）' } },
    },
    run: (a, ctx) => downloadTo(ctx, '/api/export/xlsx', a.out, 'xlsx'),
  },
  {
    name: 'cg_export_html',
    description: '导出指定入口的交互式 HTML 图页。返回写入的文件路径。',
    access: 'export',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '入口函数 id' },
        up: { type: 'integer', default: 0 },
        down: { type: 'integer', default: 3 },
        out: { type: 'string', description: '输出文件名（只能落在 out/ 下）' },
      },
      required: ['root'],
    },
    run: (a, ctx) =>
      downloadTo(
        ctx,
        '/api/export/html?root=' +
          encodeURIComponent(String(a.root || '')) +
          '&up=' + Math.max(0, Number(a.up ?? 0)) +
          '&down=' + Math.max(0, Number(a.down ?? 3)),
        a.out,
        'html'
      ),
  },
];

const byName = new Map(TOOLS.map((t) => [t.name, t]));

/** 工具在这个权限下是否可用：export 归入 readonly 一侧 */
const toolAllowed = (t, level) => {
  if (level === 'readwrite') return true;
  if (level === 'readonly') return t.access !== 'write';
  return false;
};

const accessHint = (level) =>
  level === 'off'
    ? 'MCP 已被设置为 off（禁用）。在界面「AI 访问」设置或 mcp.access 里改为 readonly / readwrite 后可用。'
    : level === 'readonly'
    ? '当前为只读权限（readonly）。写操作需要在「AI 访问」设置里开启 readwrite。'
    : '';

// ---------------------------------------------------------------------------
// 服务器实例
// ---------------------------------------------------------------------------

/**
 * @param {object} opts
 * @param {string | (() => string)} opts.baseUrl 进程内桥接地址，如 http://127.0.0.1:5173。
 *   传函数则惰性求值——端口为 0（系统分配）时，listen 之前根本不知道真实端口
 * @param {() => string} opts.getAccess 返回当前生效权限（off/readonly/readwrite），
 *   每个请求都重新读——设置面板切换后立即生效
 * @param {(name: string, buf: Buffer) => Promise<string>} opts.writeOut 把导出产物写进 out/ 并返回绝对路径
 * @param {typeof fetch} [opts.fetchImpl] 测试注入
 */
export function createMcpServer({ baseUrl, getAccess, writeOut, fetchImpl = fetch }) {
  const ctx = {
    get baseUrl() {
      return String(typeof baseUrl === 'function' ? baseUrl() : baseUrl).replace(/\/$/, '');
    },
    fetchImpl,
    writeOut,
  };

  /** 处理单个 JSON-RPC 请求；通知（无 id）返回 null */
  async function handleOne(msg, requestCtx = ctx) {
    const id = msg?.id ?? null;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcError(id, -32600, '请求不是合法的 JSON-RPC 2.0 消息');
    }
    const level = getAccess();

    // initialize / ping 永远可用，让客户端至少能探测到服务与当前权限状态
    if (msg.method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: AI_INSTRUCTIONS + '\n当前 MCP 权限：' + level + '。' + accessHint(level),
      });
    }
    if (msg.method === 'ping') return rpcResult(id, {});

    if (msg.method.startsWith('notifications/')) return null; // 通知不回包

    if (msg.method === 'tools/list') {
      const tools = toolAllowed({ access: 'read' }, level)
        ? TOOLS.filter((t) => toolAllowed(t, level)).map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          }))
        : [];
      return rpcResult(id, {
        tools,
        ...(level === 'off' ? { _disabled: true, _hint: accessHint(level) } : {}),
      });
    }

    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const tool = byName.get(name);
      if (level === 'off') {
        return rpcError(id, -32000, accessHint(level));
      }
      if (!tool) return rpcError(id, -32602, `未知工具：${name}`);
      if (!toolAllowed(tool, level)) {
        return rpcError(id, -32000, `工具 ${name} 需要更高权限。` + accessHint(level));
      }
      const args = msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {};
      try {
        const result = await tool.run(args, requestCtx);
        // HTTP 层的错误（400/500 等）也带 ok:false，作为 isError 标记透传
        const isError = !!(result && result.ok === false && (result.error || result.status));
        return rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 1) }],
          ...(isError ? { isError: true } : {}),
        });
      } catch (err) {
        return rpcResult(id, {
          content: [{ type: 'text', text: String(err?.message || err) }],
          isError: true,
        });
      }
    }

    return rpcError(id, -32601, `方法不存在：${msg.method}`);
  }

  return {
    /** 处理 POST /mcp 的 body（对象或数组）。返回 { status, body }；body 为 null 时只回 202 */
    async handlePost(rawBody, projectId, sessionRevision) {
      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return { status: 400, body: rpcError(null, -32700, 'body 不是合法 JSON') };
      }
      const batch = Array.isArray(parsed);
      const messages = batch ? parsed : [parsed];
      if (!messages.length) return { status: 400, body: rpcError(null, -32600, '空批量请求' + '') };

      const replies = [];
      const requestCtx = projectId === undefined ? ctx : { ...ctx, projectId, sessionRevision };
      for (const m of messages) {
        const r = await handleOne(m, requestCtx);
        if (r) replies.push(r);
      }
      if (!replies.length) return { status: 202, body: null }; // 全是通知
      return { status: 200, body: batch ? replies : replies[0] };
    },
  };
}
