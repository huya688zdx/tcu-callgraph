/** 当前焦点是什么、每个对象因此处于什么状态（无 DOM 依赖，GUI 与离线导出共用）。样式见 visual-states.js。 */
import { edgeDirection, isDataEdge } from './edge-flow.js';
import { pickedBox } from './selection-state.js';
import { NODE_STATES, FLOW_LIMIT, CALLER_COLOR, CALLEE_COLOR, BIDIR_COLOR, NEUTRAL_COLOR, AI_COLOR, RECENT_COLOR } from './visual-states.js';

export { CALLER_COLOR, CALLEE_COLOR, BIDIR_COLOR, NEUTRAL_COLOR, AI_COLOR, RECENT_COLOR };

const HEX_RE = /^#[0-9a-f]{6}$/i;

/** 将前景色按 ratio 线性混入背景色，生成不透明浅色（避免共线叠加变深）。 */
export function mixHex(bgHex, fgHex, ratio) {
  if (!HEX_RE.test(bgHex || '') || !HEX_RE.test(fgHex || '')) return fgHex || '#D6D4CC';
  const a = parseInt(bgHex.slice(1), 16);
  const b = parseInt(fgHex.slice(1), 16);
  const ch = (shift) => {
    const v0 = (a >> shift) & 255;
    const v1 = (b >> shift) & 255;
    return Math.round(v0 + (v1 - v0) * ratio).toString(16).padStart(2, '0');
  };
  return `#${ch(16)}${ch(8)}${ch(0)}`;
}

export function roleColor(role) {
  if (role === 'in') return CALLER_COLOR;
  if (role === 'both') return BIDIR_COLOR;
  if (role === 'neutral') return NEUTRAL_COLOR;
  return CALLEE_COLOR;
}

/** 详情行是一处真实调用；画布可能将同一对端点的多处调用收在一条线上。 */
export function visibleCallEdge(call, edges) {
  const pair = edges.filter(edge => edge.from === call.from && edge.to === call.to &&
    (!call.change || !edge.change || call.change === edge.change));
  const sameSite = site => site.line === call.line && (!site.kind || !call.kind || site.kind === call.kind) &&
    (!site.col || !call.col || site.col === call.col) &&
    (!site.cond || !call.cond || site.cond === call.cond) &&
    (!site.siteId || !call.siteId || site.siteId === call.siteId);
  const direct = pair.filter(sameSite);
  if (direct.length) return direct.length === 1 ? direct[0] : null;
  const grouped = pair.filter(edge => Array.isArray(edge.calls) && edge.calls.some(sameSite));
  return grouped.length === 1 ? grouped[0] : null;
}

const EMPTY = new Set();

/** 选中函数视角下一条线的角色：in 流入、out 流出、both 双向、neutral 方向不明。 */
export function relationRole(edge, selId) {
  if (edge.from === edge.to) return 'out';
  const dir = edgeDirection(edge);
  if (dir === 'both') return 'both';
  if (dir === 'unknown') return 'neutral';
  return (dir === 'forward') === (edge.from === selId) ? 'out' : 'in';
}

/** 这条线是不是在回答按下的那句话。 */
const answers = (ask, e, role, selId) => (ask === 'data' ? isDataEdge(e)
  : ask === 'writers' ? role === 'in' || role === 'both'
  : ask === 'readers' ? role === 'out' || role === 'both'
  : !isDataEdge(e) && (ask === 'in' ? e.to === selId : e.from === selId));

/** 文件框 id 及其全部上级目录。 */
export function boxAncestors(group, into = new Set()) {
  if (!group) return into;
  into.add(group);
  for (let at = group.lastIndexOf('/'); at > 0; at = group.lastIndexOf('/', at - 1)) into.add(group.slice(0, at));
  return into;
}

/**
 * 基于当前可见边，计算与选中节点直接相连的边角色、邻居角色与关联容器集合。
 * 传入场景索引时只访问选中函数自己的连线，耗时与整图大小无关。
 * ask 是选中函数旁边按下的那句话，只看这一种关系：in 谁调用了它，out 它调用了谁，data 数据流向哪里，
 * writers / readers 谁写入、谁读取这个变量。
 */
export function classifySelectionRelations(view, selId, scene = null, ask = null) {
  if (!view || !selId) return null;
  const edgeRoles = new Map();
  const nodeRoles = new Map();
  const mark = (peerId, role) => {
    if (peerId === selId) return;
    // 进出都有就是互相；方向不明的线不改变已知方向。
    const prior = nodeRoles.get(peerId);
    nodeRoles.set(peerId, !prior || prior === 'neutral' ? role : role === 'neutral' || role === prior ? prior : 'both');
  };
  const edgesOf = (id) => (scene ? scene.edgesOf(id) : view.edges || []);
  for (const e of edgesOf(selId)) {
    if (e.from !== selId && e.to !== selId) continue;
    const role = relationRole(e, selId);
    if (ask && !answers(ask, e, role, selId)) continue;
    edgeRoles.set(e, role);
    mark(e.from === selId ? e.to : e.from, role);
  }
  // 数据不停在变量上：它写入的变量再到读取者，它读取的变量再到写入者。
  if (ask === 'data') for (const [own, mine] of [...edgeRoles]) for (const e of edgesOf(own.to)) {
    if (e.to !== own.to || e.from === selId || !isDataEdge(e)) continue;
    const dir = edgeDirection(e), feeds = mine !== 'out' && dir !== 'reverse', takes = mine !== 'in' && dir !== 'forward';
    if (!feeds && !takes) continue;
    const role = feeds && takes ? 'both' : feeds ? 'in' : 'out';
    edgeRoles.set(e, role);
    mark(e.from, role);
  }
  const activeBoxes = new Set();
  const touch = (n) => { if (n) boxAncestors(n.group, activeBoxes); };
  if (scene) for (const id of [selId, ...nodeRoles.keys()]) touch(scene.node(id));
  else for (const n of view.nodes || []) if (n.id === selId || nodeRoles.has(n.id)) touch(n);
  return { edgeRoles, nodeRoles, activeBoxes };
}

/**
 * 走在同一段上的角色。调用方和被调用的线共用干线时，一条会把另一条完全盖住，绘制时把这几种颜色错开并排。
 * 返回从一侧到另一侧的角色次序，没有共用时为空。
 */
export function sharedRoles(edgeRoles) {
  const lanes = new Map(), shared = new Set();
  for (const [e, role] of edgeRoles) for (let i = 1; i < (e.points?.length || 0); i++) {
    const a = e.points[i - 1], b = e.points[i], axis = a[0] === b[0] ? 0 : 1;
    if (a[axis] !== b[axis]) continue; // 斜线
    const lo = Math.min(a[1 - axis], b[1 - axis]), hi = Math.max(a[1 - axis], b[1 - axis]), key = axis + ':' + Math.round(a[axis]);
    const lane = lanes.get(key);
    if (!lane) { lanes.set(key, [{ role, lo, hi }]); continue; }
    for (const other of lane) if (other.role !== role && Math.min(hi, other.hi) - Math.max(lo, other.lo) > 1) shared.add(role).add(other.role);
    lane.push({ role, lo, hi });
  }
  return ['in', 'both', 'neutral', 'out'].filter((role) => shared.has(role));
}

const ROLE_STATE = { in: 'caller', out: 'callee', both: 'both', neutral: 'neutral' };
const edgeId = (e) => `${e.from}->${e.to}:${e.line}`;

/** 选中的那条线：标签和连线可能指向撤销前的旧对象，按键找回当前视图里的同一条。 */
export function focusedEdgeOf(scene, s) {
  const split = s.selectedLabel?.lastIndexOf('#') ?? -1;
  const key = split > 0 ? s.selectedLabel.slice(0, split) : s.selectedEdge ? edgeId(s.selectedEdge) : null;
  if (!key) return null;
  if (s.selectedEdge && edgeId(s.selectedEdge) === key && scene.edgesOf(s.selectedEdge.from).includes(s.selectedEdge)) return s.selectedEdge;
  const from = s.selectedEdge?.from ?? key.slice(0, key.indexOf('->'));
  return scene.edgesOf(from).find((e) => edgeId(e) === key) || null;
}

/** 用户当前点选的是哪一类对象。同一时刻只有一类，优先级就是列出的次序。 */
export function selectionKind(s) {
  if (s.pairFlow?.ids?.length) return 'pair';
  if (s.multiSelection?.trunk) return 'trunk';
  if (s.multiSelection) return 'multi';
  if (s.selectedLabel) return 'label';
  if (s.selectedEdge) return 'edge';
  if (s.selected) return 'node';
  return pickedBox(s) ? 'box' : 'none';
}

/**
 * 把全局状态翻译成「哪些对象要强调、各是什么状态」。
 * nodes: Map(id → { state, hover, armed, step, text })，edges: Map(edge → { state, role, color, flow, strong, quiet, band })。
 * 只收集需要强调的对象，绘制时底图不动，把它们重画在上面即可。
 */
export function focusModel(scene, s) {
  const { view } = scene;
  const nodes = new Map(), edges = new Map();
  const mark = (id, state, extra = null) => {
    if (id == null || !scene.node(id)) return null;
    let item = nodes.get(id);
    if (!item) nodes.set(id, item = { state });
    if (state === 'ai') item.ai = true; // 别的状态会盖过它，单独记下来才能并存
    else if (NODE_STATES[state].rank > NODE_STATES[item.state].rank) item.state = state;
    return extra ? Object.assign(item, extra) : item;
  };
  const kind = selectionKind(s);
  const multi = s.multiSelection || null;
  const pair = s.pairFlow || null;
  const focused = kind === 'trunk' ? multi.hits
    : multi?.edges ? view.edges.filter((e) => multi.edges.has(edgeId(e)))
    : kind === 'label' || kind === 'edge' ? [focusedEdgeOf(scene, s)].filter(Boolean) : [];
  const selected = kind === 'node' ? scene.node(s.selected) : null;
  let boxes = null, relations = null, labelEdges = null, counts = null;
  let dim = false, linesOnly = false;

  if (kind === 'pair') {
    const display = pair.display, result = pair.result;
    const traced = display ? display.edgeIndices : result?.edgeIndices || [];
    const flowing = new Set(display ? display.flowEdgeIndices : result?.flowEdgeIndices || []);
    for (const i of traced) {
      const e = view.edges[i];
      if (!e) continue;
      edges.set(e, { state: 'trace', color: pair.colors?.get(i) || null, quiet: Boolean(display?.muted), flow: flowing.has(i), played: true });
      mark(e.from, 'onpath');
      mark(e.to, 'onpath');
    }
    pair.ids.forEach((id, i) => mark(id, 'pair', { text: String(i + 1) }));
    dim = pair.ids.length === 2;
    labelEdges = dim ? new Set(edges.keys()) : null;
  } else if (focused.length) {
    const single = focused.length === 1;
    const flow = kind !== 'multi' && focused.length <= 6;
    for (const e of focused) {
      if (!scene.node(e.from) || !scene.node(e.to)) continue;
      edges.set(e, { state: 'selected', flow, armed: s.moveTarget?.kind === 'edge' && s.moveTarget.item === e });
      const dir = edgeDirection(e), both = dir === 'both' || dir === 'unknown';
      const [a, b] = dir === 'reverse' ? [e.to, e.from] : [e.from, e.to];
      for (const [id, state] of [[a, both ? 'endpoint' : 'from'], [b, both ? 'endpoint' : 'to']]) {
        const prior = nodes.get(id)?.state;
        if (!mark(id, state)) continue;
        if (prior && prior !== state) nodes.get(id).state = 'endpoint';
      }
    }
    // 共线时另外几条分支的端点也要认得出来，点它们可以切换分支。
    if (single && s.trunkHits?.length > 1 && s.trunkHits.includes(focused[0])) {
      for (const e of s.trunkHits) for (const id of [e.from, e.to]) if (!nodes.has(id)) mark(id, 'onpath', { quiet: true });
    }
    dim = true;
    labelEdges = new Set(focused);
  } else if (multi?.nodes?.size) {
    for (const id of multi.nodes) mark(id, 'multi');
    for (const id of multi.nodes) for (const e of scene.edgesOf(id)) {
      if (multi.nodes.has(e.from) && multi.nodes.has(e.to)) edges.set(e, { state: 'multi' });
    }
    dim = true;
    labelEdges = new Set(edges.keys());
  } else if (selected) {
    relations = classifySelectionRelations(view, selected.id, scene, s.ask?.id === selected.id ? s.ask.kind : null);
    // 右侧列表、画布上的对方函数、画布上的线，指着哪一处都突出同一条关系。
    const peerHover = s.hoverRelation || (relations.nodeRoles.has(s.hover) ? { peerId: s.hover } : null);
    const pointed = (e, role) => {
      if (!peerHover) return Boolean(s.hoverEdges?.includes(e));
      if (peerHover.edgeKey) return edgeId(e) === peerHover.edgeKey;
      if ((e.from === selected.id ? e.to : e.from) !== peerHover.peerId) return false;
      return !peerHover.dir || peerHover.dir === role || role === 'both' || e.from === e.to;
    };
    const strong = new Set([...relations.edgeRoles].filter(([e, role]) => pointed(e, role)).map(([e]) => e));
    const few = relations.edgeRoles.size <= FLOW_LIMIT;
    for (const [e, role] of relations.edgeRoles) {
      edges.set(e, { state: 'relation', role, strong: strong.has(e), quiet: strong.size > 0 && !strong.has(e),
        flow: role !== 'neutral' && (strong.size ? strong.has(e) : few) });
    }
    counts = { in: 0, out: 0, both: 0, neutral: 0 };
    mark(selected.id, 'selected');
    for (const [id, role] of relations.nodeRoles) { mark(id, ROLE_STATE[role]); counts[role]++; }
    for (const e of strong) if (e.from !== e.to) nodes.get(e.from === selected.id ? e.to : e.from).hover = true;
    boxes = relations.activeBoxes;
    dim = true;
    labelEdges = new Set(relations.edgeRoles.keys());
  }

  // 图例上按下了一种线：别的线退淡，函数和框照旧。
  if (!dim && kind === 'none' && s.lines) {
    for (const e of view.edges) if ((s.lines === 'data') === isDataEdge(e)) edges.set(e, { state: 'kept' });
    boxes = { has: () => true };
    linesOnly = dim = true;
  }

  // AI 是独立的一层：没有点选时可以让其余内容退淡，有点选时只叠加荧光标记，不抢用户的焦点。
  const step = s.presentation?.steps?.[s.presentation.activeIndex ?? 0] || null;
  const action = s.aiOverlay?.action || '';
  const guided = Boolean(step) || action === 'spotlight' || action === 'walkthrough';
  const aiNodes = step || s.aiOverlay ? new Set([...(step?.nodeIds || []), ...(s.aiOverlay?.nodeIds || [])]) : EMPTY;
  const aiKeys = step || s.aiOverlay ? new Set([...(step?.edgeKeys || []), ...(s.aiOverlay?.edgeKeys || [])]) : EMPTY;
  const hoverKeys = s.aiHover?.edgeKeys?.length ? new Set(s.aiHover.edgeKeys) : EMPTY;
  const playing = action === 'play_flow';
  let order = 0;
  for (const id of aiNodes) mark(id, 'ai', guided ? { step: ++order } : null);
  if (s.aiHover?.nodeId) mark(s.aiHover.nodeId, 'ai', { hover: true });
  if (aiKeys.size || hoverKeys.size || (playing && aiNodes.size)) for (const e of view.edges) {
    const key = edgeId(e);
    const active = aiKeys.has(key) || aiKeys.has(`${e.from}->${e.to}`) ||
      playing && !aiKeys.size && aiNodes.has(e.from) && aiNodes.has(e.to);
    if (!active && !hoverKeys.has(key)) continue;
    const item = edges.get(e);
    const flow = playing || Boolean(step) && active;
    if (item) Object.assign(item, { band: AI_COLOR, flow: item.flow || flow, played: item.played || flow });
    else edges.set(e, { state: 'ai', band: AI_COLOR, flow, played: flow });
  }
  if ((!dim || linesOnly) && guided && (aiNodes.size || aiKeys.size)) {
    dim = true;
    linesOnly = false;
    boxes = null;
    labelEdges = new Set(edges.keys());
  }

  if (s.recent) {
    for (const id of s.recent.nodes) mark(id, 'recent', { recent: true });
    if (s.recent.edges.size) for (const e of view.edges) if (s.recent.edges.has(edgeId(e))) {
      const item = edges.get(e);
      if (item) item.band ||= RECENT_COLOR;
      else edges.set(e, { state: 'recent', band: RECENT_COLOR });
    }
  }
  if (s.hover != null) mark(s.hover, 'hover', { hover: true });
  for (const e of s.hoverEdges || []) if (!edges.has(e) && scene.edgesOf(e.from).includes(e)) edges.set(e, { state: 'hover' });
  if (s.moveTarget?.kind === 'node') mark(s.moveTarget.item.id, 'selected', { armed: true });
  if (s.dragEnd?.hover) mark(s.dragEnd.hover.id, 'drop');
  if (s.linkFrom) {
    mark(s.linkFrom.id, 'from');
    if (s.hover && s.hover !== s.linkFrom.id) mark(s.hover, 'drop');
  }

  if (dim && !boxes) {
    boxes = new Set();
    for (const [id, { state }] of nodes) if (state !== 'hover') boxAncestors(scene.node(id).group, boxes);
  }
  const box = kind === 'box' ? s.ctxBox : null;
  return { kind, dim, linesOnly, nodes, edges, boxes: dim ? boxes : null, relations, labelEdges, counts, box, selected };
}
