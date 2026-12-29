/**
 * 正交边路由器（服务端 / 浏览器共享，无平台依赖）
 *
 * 核心思路：
 *  1. 几何分类：按两端节点相对位置决定出/入边方向（可被 e.fromSide/e.toSide 覆盖）
 *  2. 端口分配：每个节点只使用上下左右四个边中点，同侧进出线共用
 *  3. 共线合并：同一对节点的同类型调用边共用一条折线（不同调用行不再平行重复）
 *  4. 公用母线：同一个函数发出的同类型同色直连边共享一条母线，只留分支；不同调用方的线从不走同一段
 *  4.5 出线面统一：同源/同目标的边由多数面吸收少数面（代理交叉 + 折弯段数代价把关），
 *      使「每面一口」与母线覆盖率最大化
 *  5. 直连路由（相邻/同排）：单通道 Z 形，通道位置做「节点避障 + 已布通道避让」搜索
 *  6. 长边路由（跨多层 / 回边）：先尝试图内垂直走廊，失败则绕侧边车道
 *  7. 手动布线（e.custom）：保留用户折线，仅随节点移动重新锚定端点
 *
 * 硬性约束：所有输出线段严格水平或垂直（无斜线）。
 *
 * 避障、避让都查 route-index.js 的索引，单通道走不通时用 route-search.js 找最便宜的路。方向统一用 axis 表示：0 为横线，1 为竖线。
 */
import { ObstacleIndex, RouteIndex, SPACING, STUB, CLEAR, edgeStyleKey, trackKey, segmentCrossesBody } from './route-index.js';
import { cheapestRoute } from './route-search.js';

export { SPACING, STUB, CLEAR, edgeStyleKey, trackKey };
export const LANE_BASE = 30; // 侧边车道离最外节点的起始距离
export const LOOP_THRESHOLD = 200; // 跨度超过该值的长边走走廊/车道

const SIDES = new Set(['top', 'bottom', 'left', 'right']);
/** 从该面出线时，首段是横线（0）还是竖线（1） */
const AXIS = { left: 0, right: 0, top: 1, bottom: 1 };
/** 该面朝向坐标增大（1）还是减小（-1）的方向 */
const SIGN = { left: -1, top: -1, right: 1, bottom: 1 };

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sideChoices = (preferred, pinned) => SIDES.has(pinned) ? [pinned] : [preferred, ...[...SIDES].filter(side => side !== preferred)];
/** 沿 axis 方向坐标为 along、垂直方向坐标为 across 的点 */
const pointAt = (axis, along, across) => axis ? [across, along] : [along, across];

export function canShareTrunk(a, b) {
  return trackKey(a) === trackKey(b);
}

// ---------------- 折线之间的关系 ----------------

const samePort = (p, q) => Math.abs(p[0] - q[0]) < 0.5 && Math.abs(p[1] - q[1]) < 0.5;

/** 折线 A（属于 a）与 B（属于 b）的共线长度。 */
function collinearLength(a, A, b, B, portAllowance) {
  let length = 0;
  for (let i = 1; i < A.length; i++) {
    const axis = A[i][1] === A[i - 1][1] ? 0 : 1;
    for (let j = 1; j < B.length; j++) {
      const otherAxis = B[j][1] === B[j - 1][1] ? 0 : 1;
      if (axis !== otherAxis || Math.abs(A[i][1 - axis] - B[j][1 - axis]) >= 0.5) continue;
      const overlap = Math.min(Math.max(A[i][axis], A[i - 1][axis]), Math.max(B[j][axis], B[j - 1][axis])) -
        Math.max(Math.min(A[i][axis], A[i - 1][axis]), Math.min(B[j][axis], B[j - 1][axis]));
      if (overlap <= 0) continue;
      // 只豁免同一个物理端口向外的短引线，共用节点的两条线在远处重合仍是冲突。
      const start = i === 1 && ((j === 1 && a.from === b.from && samePort(A[0], B[0])) ||
        (j === B.length - 1 && a.from === b.to && samePort(A[0], B[j])));
      const end = i === A.length - 1 && ((j === 1 && a.to === b.from && samePort(A[i], B[0])) ||
        (j === B.length - 1 && a.to === b.to && samePort(A[i], B[j])));
      // 很短的整条直线也不能被另一种线型完全覆盖。
      length += start && end ? overlap : Math.max(0, overlap - (Number(start) + Number(end)) * portAllowance);
    }
  }
  return length;
}

export function incompatibleOverlap(a, b, portAllowance = STUB) {
  return canShareTrunk(a, b) ? 0 : collinearLength(a, a.points || [], b, b.points || [], portAllowance);
}

export function routeBounds(points) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of points || []) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return { minX, maxX, minY, maxY };
}

export const boundsMeet = (a, b, margin = 0.5) => a.minX < b.maxX + margin && b.minX < a.maxX + margin &&
  a.minY < b.maxY + margin && b.minY < a.maxY + margin;

/** it 若走 points，与已登记的其他样式折线的共线总长。 */
function foreignOverlap(ctx, it, points, portAllowance = STUB) {
  const { routes } = ctx;
  let length = 0;
  for (const o of routes.foreign(points, it.style, ctx.self, ctx.exempt)) {
    const other = routes.routes[o];
    length += collinearLength(it.e, points, other.edge, other.points, portAllowance);
  }
  return length;
}

/** 全部折线的外接矩形 */
export function routesExtent(edges) {
  const all = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  for (const e of edges) {
    const b = routeBounds(e.points);
    all.minX = Math.min(all.minX, b.minX); all.maxX = Math.max(all.maxX, b.maxX);
    all.minY = Math.min(all.minY, b.minY); all.maxY = Math.max(all.maxY, b.maxY);
  }
  return all;
}

/**
 * 逐对统计不同样式边的共线遮盖。routes 是按 edges 顺序登记的索引，缺省时现建。
 * pairs 为重合的边在 edges 里的下标，按累计次序排列。
 */
export function routeOverlapConflicts(edges, { routes = null } = {}) {
  let length = 0;
  const hits = new Map(), byEdge = new Map(), pairs = [], overlapping = [];
  if (!routes) {
    routes = new RouteIndex(routesExtent(edges));
    for (const e of edges) routes.add(e, e.points, RouteIndex.OVERLAP);
  }
  if (routes.styles.size > 1) {
    const bounds = edges.map((e) => routeBounds(e.points));
    const rank = [];
    edges.map((_, i) => i).sort((a, b) => bounds[a].minX - bounds[b].minX).forEach((i, k) => { rank[i] = k; });
    routes.routes.forEach(({ points, style }, i) => {
      for (const j of routes.foreign(points, style)) if (rank[i] < rank[j]) pairs.push([i, j]);
    });
    pairs.sort((p, q) => rank[p[0]] - rank[q[0]] || rank[p[1]] - rank[q[1]]);
  }
  for (const [i, j] of pairs) {
    const overlap = incompatibleOverlap(edges[i], edges[j]);
    if (overlap < 1e-6) continue; // 坐标带小数时，恰好 15px 的引线会多出一点误差
    length += overlap;
    overlapping.push([i, j]);
    for (const e of [edges[i], edges[j]]) {
      byEdge.set(e, (byEdge.get(e) || 0) + overlap);
      for (const id of [e.from, e.to]) hits.set(id, (hits.get(id) || 0) + overlap);
    }
  }
  return { length, styleLength: length, hits, byEdge, pairs: overlapping };
}

// ---------------- 基础几何 ----------------

/** 每个节点严格只有上下左右四个居中连接点。 */
export function portAt(n, side) {
  switch (side) {
    case 'top':
      return [n.x + n.w / 2, n.y];
    case 'bottom':
      return [n.x + n.w / 2, n.y + n.h];
    case 'left':
      return [n.x, n.y + n.h / 2];
    default:
      return [n.x + n.w, n.y + n.h / 2];
  }
}

/**
 * 一条边在节点上的端口。缺省在面的中点；钉了面的边还可以用 fromPort / toPort 给出离中点多远（像素），
 * 几条线进同一个面时各走各的口，不会在框边并成一条。
 */
export function portOf(e, end, n, side) {
  const at = portAt(n, side), shift = SIDES.has(end ? e.toSide : e.fromSide) ? (end ? e.toPort : e.fromPort) || 0 : 0;
  if (!shift) return at;
  const along = 1 - AXIS[side], room = (along ? n.h : n.w) / 2 - 4; // 圆角和边框上不接线
  at[along] += clamp(shift, -room, room);
  return at;
}

/** 端口沿出线方向外移 distance */
const outside = (port, side, distance) => AXIS[side]
  ? [port[0], port[1] + SIGN[side] * distance] : [port[0] + SIGN[side] * distance, port[1]];

/** 两个正对中点能用一段连接时，钉面仍优先，障碍由调用处按当前视图检查。 */
export function straightConnection(e, a, b) {
  let sides;
  if (a.y + a.h / 2 === b.y + b.h / 2) {
    if (a.x + a.w < b.x) sides = ['right', 'left'];
    else if (b.x + b.w < a.x) sides = ['left', 'right'];
  } else if (a.x + a.w / 2 === b.x + b.w / 2) {
    if (a.y + a.h < b.y) sides = ['bottom', 'top'];
    else if (b.y + b.h < a.y) sides = ['top', 'bottom'];
  }
  if (!sides || (SIDES.has(e.fromSide) && e.fromSide !== sides[0]) ||
      (SIDES.has(e.toSide) && e.toSide !== sides[1])) return null;
  const points = [portOf(e, 0, a, sides[0]), portOf(e, 1, b, sides[1])], along = 1 - AXIS[sides[0]];
  return points[0][along] === points[1][along] ? { sides, points } : null;
}

/** 只计紧贴端口的弯；短直连及错位中点间的小段均无此代价。 */
export function shortPortDeficit(points) {
  if (points.length < 3) return 0;
  const deficit = (a, b) => Math.max(0, STUB - Math.abs(a[0] - b[0]) - Math.abs(a[1] - b[1]));
  return deficit(points[0], points[1]) + deficit(points.at(-1), points.at(-2));
}

/** 点相对节点最近的一侧 */
export function nearestSide(n, p) {
  const cx = n.x + n.w / 2;
  const cy = n.y + n.h / 2;
  const dx = (p.x - cx) / Math.max(1, n.w / 2);
  const dy = (p.y - cy) / Math.max(1, n.h / 2);
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'bottom' : 'top';
}

/**
 * 折线是否穿过节点「内部」（贴着边界或落在端口点不算）。
 * 避障会跳过两端节点，因此端点自身被穿过时查不出来；这里补上。
 */
export function pathCrossesBody(points, n, eps = 0.5) {
  if (!points || points.length < 2) return false;
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1], q = points[i], axis = Math.abs(p[1] - q[1]) < 0.5 ? 0 : 1;
    if (axis && Math.abs(p[0] - q[0]) >= 0.5) continue;
    if (segmentCrossesBody(axis, p[1 - axis], Math.min(p[axis], q[axis]), Math.max(p[axis], q[axis]), n, eps)) return true;
  }
  return false;
}

/** 折线是否撞到节点（留 CLEAR 间隙）。反复查询同一批节点时改用 ObstacleIndex。 */
export function pathBlockedByNodes(points, nodes, skip) {
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1], q = points[i], axis = Math.abs(p[1] - q[1]) < 0.5 ? 0 : 1;
    if (axis && Math.abs(p[0] - q[0]) >= 0.5) return true;
    const at = p[1 - axis], lo = Math.min(p[axis], q[axis]), hi = Math.max(p[axis], q[axis]);
    for (const n of nodes) {
      const across = axis ? n.x : n.y, breadth = axis ? n.w : n.h, along = axis ? n.y : n.x, length = axis ? n.h : n.w;
      if (at > across - CLEAR && at < across + breadth + CLEAR && lo < along + length + CLEAR && hi > along - CLEAR &&
          !skip?.has(n.id)) return true;
    }
  }
  return false;
}

/** 折线是否穿过了自己的两个端点（源/目标本体） */
function crossesEndpoints(points, a, b) {
  if (pathCrossesBody(points, a)) return true;
  return b !== a && pathCrossesBody(points, b);
}

export function pathLength(points) {
  let length = 0;
  for (let i = 1; i < points.length; i++) length = length + Math.abs(points[i][0] - points[i - 1][0]) + Math.abs(points[i][1] - points[i - 1][1]);
  return length;
}

/** 取离 center 最近的至多 limit 个空隙（按距离排序，确定性） */
function nearestGaps(gaps, center, limit) {
  let lo = 0;
  let hi = gaps.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (gaps[m] < center) lo = m + 1;
    else hi = m;
  }
  const out = [];
  let i = lo - 1;
  let j = lo;
  while (out.length < limit && (i >= 0 || j < gaps.length)) {
    if (j >= gaps.length || (i >= 0 && center - gaps[i] <= gaps[j] - center)) out.push(gaps[i--]);
    else out.push(gaps[j++]);
  }
  return out;
}

// ---------------- 通道搜索 ----------------

/**
 * 在 [lo, hi] 内找一条不撞节点、不与已布通道打架的线（优先 prefer，再从中点向两侧步进）。
 * axis=0 找横线的 y，axis=1 找竖线的 x；from/to 是这条线要覆盖的范围，more 为额外忽略的节点编号。
 */
function findFree(ctx, axis, prefer, lo, hi, from, to, { ka, kb }, more = null) {
  const start = Math.min(from, to), end = Math.max(from, to);
  const ok = (at) => at >= lo - 4 && at <= hi + 4 && !ctx.obstacles.blocked(axis, at, start, end, ka, kb, more) &&
    !ctx.routes.near(axis, at, start, end, ctx.self);
  const mid = (lo + hi) / 2, preferred = Number.isFinite(prefer);
  if (preferred && ok(prefer)) return prefer;
  if (ok(mid)) return mid;
  const steps = Math.min(64, Math.ceil((hi - lo) / SPACING) + 4);
  for (let k = 1; k <= steps; k++) {
    if (ok(mid + k * SPACING)) return mid + k * SPACING;
    if (ok(mid - k * SPACING)) return mid - k * SPACING;
  }
  return clamp(preferred ? prefer : mid, lo, hi);
}

const lineBlocked = (ctx, axis, at, from, to, a = -1, b = -1) =>
  ctx.obstacles.blocked(axis, at, Math.min(from, to), Math.max(from, to), a, b);

/** 线段被挡时，沿阻挡节点两侧找最近的替代坐标；jogAt/jogFrom 给出需同时保持畅通的垂直短线。 */
function escape(ctx, axis, at, from, to, { ka, kb }, jogAt = null, jogFrom = null) {
  let best = null, distance = Infinity, order = Infinity;
  ctx.obstacles.eachBlocker(axis, at, Math.min(from, to), Math.max(from, to), ka, kb, (n, index) => {
    const side = axis ? n.x : n.y, breadth = axis ? n.w : n.h;
    for (const c of [side - CLEAR - 0.5, side + breadth + CLEAR + 0.5]) {
      const d = Math.abs(c - at);
      // 等距时取输入顺序靠前的节点
      if (d > distance || (d === distance && index >= order)) continue;
      if (lineBlocked(ctx, axis, c, from, to, ka, kb)) continue;
      if (jogAt !== null && lineBlocked(ctx, 1 - axis, jogAt, c, jogFrom, ka, kb)) continue;
      best = c;
      distance = d;
      order = index;
    }
  });
  return best;
}

// 外绕候选的试排区：端口、引出线、至多两个折点，逐条在原地去重，选中的才生成折线
const draft = new Float64Array(12);
let drafted = 0;

/** 往试排区末尾加一个点，与 collapse 同一规则去掉重合点和同轴的中间点。 */
function plot(x, y) {
  const n = 2 * drafted;
  if (n && draft[n - 2] === x && draft[n - 1] === y) return;
  if (n > 2 && ((draft[n - 4] === draft[n - 2] && draft[n - 2] === x) || (draft[n - 3] === draft[n - 1] && draft[n - 1] === y))) drafted--;
  draft[2 * drafted] = x;
  draft[2 * drafted + 1] = y;
  drafted++;
}

/** 试排的折线是否从 sa 面出、从 sb 面进 */
function draftLeaves(sa, sb) {
  const n = 2 * drafted;
  return drafted > 1 && sideStart(draft[0], draft[1], draft[2], draft[3]) === sa &&
    sideEnd(draft[n - 4], draft[n - 3], draft[n - 2], draft[n - 1]) === sb;
}

/** 试排折线的代价：线长 + 每点 6 + 引出线每短 1px 罚 8 */
function draftScore() {
  const n = 2 * drafted, first = Math.abs(draft[0] - draft[2]) + Math.abs(draft[1] - draft[3]);
  let length = first;
  for (let i = 4; i < n; i += 2) length = length + Math.abs(draft[i] - draft[i - 2]) + Math.abs(draft[i + 1] - draft[i - 1]);
  const deficit = drafted < 3 ? 0 : Math.max(0, STUB - Math.abs(draft[0] - draft[2]) - Math.abs(draft[1] - draft[3])) +
    Math.max(0, STUB - Math.abs(draft[n - 2] - draft[n - 4]) - Math.abs(draft[n - 1] - draft[n - 3]));
  return length + drafted * 6 + deficit * 8;
}

function draftBlocked(ctx, ka, kb) {
  for (let i = 2; i < 2 * drafted; i += 2) {
    const axis = Math.abs(draft[i - 1] - draft[i + 1]) < 0.5 ? 0 : 1;
    if (lineBlocked(ctx, axis, draft[i - 1 - axis], draft[i - 2 + axis], draft[i + axis], ka, kb)) return true;
  }
  return false;
}

/**
 * 找一条避开所有节点、且不穿过两端节点本体的正交外绕路径。
 * 车道按端口法向过滤：朝右出线的端口不允许选左侧车道，否则横段会从节点里穿过去。
 * @param {boolean} [apart] 还要尽量不压住已布的其他样式的线
 */
function routeAroundNodes(it, sa0, sb0, ctx, { apart = false, fixedFrom = null, fixedTo = null } = {}) {
  const { a, b, ka, kb } = it, { obstacles } = ctx;
  let fallback = null;
  const better = (trial, best) => !best || trial.conflicts < best.conflicts ||
    (trial.conflicts === best.conflicts && (trial.shared < best.shared ||
      (trial.shared === best.shared && trial.score < best.score)));
  const compete = apart && ctx.routes.hasForeign(it.style);
  const outer = (min, max) => [min - CLEAR - SPACING, min - CLEAR - SPACING - SPACING * 2,
    max + CLEAR + SPACING, max + CLEAR + SPACING + SPACING * 2];
  // 图外车道之外，再补几条节点包络内部的行间/列间空隙（拥挤文件框里图外车道常被挡死）
  const midX = (a.x + a.w / 2 + b.x + b.w / 2) / 2, midY = (a.y + a.h / 2 + b.y + b.h / 2) / 2;
  let laneXs = null, laneYs = null;
  for (const sa of sideChoices(sa0, fixedFrom)) {
    for (const sb of sideChoices(sb0, fixedTo)) {
      const p0 = portOf(it.e, 0, a, sa), p1 = portOf(it.e, 1, b, sb), s0 = outside(p0, sa, STUB), s1 = outside(p1, sb, STUB);
      if (lineBlocked(ctx, AXIS[sa], p0[1 - AXIS[sa]], p0[AXIS[sa]], s0[AXIS[sa]], ka, kb)) continue;
      if (lineBlocked(ctx, AXIS[sb], p1[1 - AXIS[sb]], p1[AXIS[sb]], s1[AXIS[sb]], ka, kb)) continue;
      let best = null;
      // 折点 (x0, y0)、(x1, y1)；单弯时两点相同
      const consider = (x0, y0, x1, y1) => {
        drafted = 0;
        plot(p0[0], p0[1]);
        plot(s0[0], s0[1]);
        plot(x0, y0);
        plot(x1, y1);
        plot(s1[0], s1[1]);
        plot(p1[0], p1[1]);
        if (!draftLeaves(sa, sb)) return;
        const score = draftScore();
        // 没有异样式的线时只比长度，不更短就不必查障碍
        if ((!compete && best && score >= best.score) || draftBlocked(ctx, ka, kb)) return;
        const points = Array.from({ length: drafted }, (_, i) => [draft[2 * i], draft[2 * i + 1]]);
        if (crossesEndpoints(points, a, b)) return;
        const candidate = { points, score, conflicts: compete ? foreignOverlap(ctx, it, points) : 0,
          shared: compete ? foreignOverlap(ctx, it, points, 0) : 0 };
        if (better(candidate, best)) best = candidate;
      };
      // 两种单弯和两种中间通道优先于外侧车道，尤其是跨不同方向文件框的边。
      consider(s0[0], s1[1], s0[0], s1[1]);
      consider(s1[0], s0[1], s1[0], s0[1]);
      consider(midX, s0[1], midX, s1[1]);
      consider(s0[0], midY, s1[0], midY);
      // 车道必须在端口法向的同一侧，否则连接段会折回节点内部
      const away = (lane, tip, side, axis) => AXIS[side] !== axis || (lane - tip[axis]) * SIGN[side] >= -0.5;
      laneYs ||= [...outer(obstacles.minY, obstacles.maxY), ...nearestGaps(obstacles.gapLines(0), midY, 4)];
      laneXs ||= [...outer(obstacles.minX, obstacles.maxX), ...nearestGaps(obstacles.gapLines(1), midX, 4)];
      for (const y of laneYs) if (away(y, s0, sa, 1) && away(y, s1, sb, 1)) consider(s0[0], y, s1[0], y);
      for (const x of laneXs) if (away(x, s0, sa, 0) && away(x, s1, sb, 0)) consider(x, s0[1], x, s1[1]);
      // 优先保留原端口方向；只在该方向完全无安全通道时尝试其他端口侧。
      if (!ctx.optimizeFaces && best && !best.shared) return best.points;
      if (best && better(best, fallback)) fallback = best;
    }
  }
  return fallback?.points || null;
}

// ---------------- 障碍网格寻路 ----------------

const PLAIN = { turn: STUB, short: 2, face: () => 0 };
const LEADS = [STUB, CLEAR + 1];
// 多种样式被钉在同一中点时，在短引线上选不同分叉点；一个固定的分叉点只容得下向两侧各转出一条独立通道。
const EVERY_LEAD = Array.from({ length: STUB - CLEAR }, (_, i) => STUB - i);

/** 一端可用的引出线：端口、末端、方向和起步代价。few 时每面只取放得下的最长一条。 */
function leadsOut(edge, node, number, end, sides, leads, obstacles, fare, few = false) {
  const out = [];
  for (const side of sides) for (const lead of leads) {
    const port = portOf(edge, end, node, side), axis = AXIS[side], tip = outside(port, side, lead);
    if (lineBlocked({ obstacles }, axis, port[1 - axis], port[axis], tip[axis], number)) continue;
    out.push({ port, x: tip[0], y: tip[1], axis, cost: lead + fare.short * (STUB - lead) + fare.face(end, side) });
    if (few) break;
  }
  return out;
}

const BESIDE = 2; // 让开一捆线时，两侧各试几条通道

/** 找路时撞到过的障碍的序号，下次一开始就避开；开头是两端的节点 */
const metBy = (it, obstacles) => it.met ||= [obstacles.numberOf.lastIndexOf(it.ka), obstacles.numberOf.lastIndexOf(it.kb)];

/** 把两端之间最直接的几条路（两种直角、两种中间拐弯）会撞到的障碍先放进来：它们四周的通道也进了网格，标价时可选的走廊更多 */
function scout(it, obstacles) {
  const met = metBy(it, obstacles), known = new Set(met), centre = (n) => [n.x + n.w / 2, n.y + n.h / 2], p = centre(it.a), q = centre(it.b);
  const add = (_, index) => {
    if (known.has(index)) return;
    known.add(index);
    met.push(index);
  };
  for (const axis of [0, 1]) for (const at of [p[1 - axis], q[1 - axis], (p[1 - axis] + q[1 - axis]) / 2]) {
    obstacles.eachBlocker(axis, at, Math.min(p[axis], q[axis]), Math.max(p[axis], q[axis]), -1, -1, add);
  }
  it.scouted = true;
}

/**
 * 在障碍之间找最便宜的一条路，从 starts 之一出、由 goals 之一进；不通时返回 null。
 * apart 时还要让开其他样式的线。缺省只比线长和折弯；fare 按画面评分计价，见 RouteBoard.fare。
 * @returns {{points, area}} area 是找过的范围
 */
function routeThroughGaps(it, starts, goals, { obstacles, routes, self, exempt = null }, apart, fare = PLAIN) {
  if (apart && routes.hasForeign(it.style)) {
    const free = (end) => ({ port, x, y }) => !foreignOverlap({ routes, self, exempt }, it, end ? [[x, y], port] : [port, [x, y]]);
    starts = starts.filter(free(0));
    goals = goals.filter(free(1));
  } else apart = false;
  if (!starts.length || !goals.length) return null;
  const whole = ({ start, goal, points }) => collapse([start.port, ...points, goal.port]);
  // 压住了别的线，就把那一带的平行线都当障碍重找。范围每轮加倍：一捆线并排时，一条一条地让要找几十遍。
  // 与原 avoided.has(lane.join()) 100% 语义等价，但用数字数组去重消除字符串分配
  const avoided = [new Map(), new Map()];
  const seenLane = (axis, at, lo, hi) => {
    const list = avoided[axis].get(at);
    if (!list) {
      avoided[axis].set(at, [lo, hi]);
      return false;
    }
    for (let i = 0; i < list.length; i += 2) {
      if (list[i] === lo && list[i + 1] === hi) return true;
    }
    list.push(lo, hi);
    return false;
  };
  let reach = SPACING;
  const clashes = (route) => {
    const points = whole(route), lanes = [];
    if (!foreignOverlap({ routes, self, exempt }, it, points)) return lanes;
    for (let i = 1; i < points.length; i++) {
      const p = points[i - 1], q = points[i], axis = p[1] === q[1] ? 0 : 1, at = q[1 - axis], lo = Math.min(p[axis], q[axis]), hi = Math.max(p[axis], q[axis]);
      if (!routes.hasForeignLane(axis, at, lo, hi, 0.5, it.style, self, exempt)) continue;
      const bundle = routes.foreignLanes(axis, at, lo, hi, reach, it.style, self, exempt), known = lanes.length;
      const ats = new Set();
      for (let b = 0; b < bundle.length; b++) {
        const lane = bundle[b];
        ats.add(lane[1]);
        if (seenLane(lane[0], lane[1], lane[2], lane[3])) continue;
        lanes.push([lane[0], lane[1], lane[2], lane[3], []]);
      }
      // 整捆只在两侧各开几条通道，网格不随捆里的条数变大
      const free = (sign) => {
        const spots = [];
        for (let spot = at + sign * SPACING; spots.length < BESIDE; spot += sign * SPACING) {
          let blocked = false;
          for (const lat of ats) {
            if (Math.abs(lat - spot) < SPACING * 0.8) { blocked = true; break; }
          }
          if (!blocked) spots.push(spot);
        }
        return spots;
      };
      if (lanes.length > known) lanes[known][4] = [...free(-1), ...free(1)];
    }
    reach *= 2;
    return lanes.length ? lanes : null;
  };
  const route = cheapestRoute(obstacles, starts, goals, metBy(it, obstacles), { ...fare, clashes: apart ? clashes : null });
  return route && { points: whole(route), area: route.area };
}

/**
 * 其余折线都在 routes 里不动，按 fare 给一条边找最划算的走法；obstacles 是这条边要绕开的东西。不通时返回 null。
 * 两端可用的引出线只与节点位置有关，记在 it 上反复用。
 * gather() 给出去往同一个函数的线：几十个函数调用它时，框边放不下这么多条，才让这条线汇进它们。
 */
export function fairRoute(it, obstacles, routes, fare, gather = null) {
  const sides = (pinned) => SIDES.has(pinned) ? [pinned] : SIDES;
  const out = (leads, few) => [leadsOut(it.e, it.a, it.ka, 0, sides(it.e.fromSide), leads, obstacles, fare, few), leadsOut(it.e, it.b, it.kb, 1, sides(it.e.toSide), leads, obstacles, fare, few)];
  const find = ([starts, goals], exempt = null) => routeThroughGaps(it, starts, goals, { obstacles, routes, self: -2, exempt }, true, fare);
  it.leads ||= out(LEADS, true);
  if (fare.price && !it.scouted) scout(it, obstacles);
  return find(it.leads) || (routes.hasForeign(it.style) && fare.limit === Infinity ? find(out(EVERY_LEAD)) || (gather && find(it.leads, gather())) : null);
}

/** 直连通道被占时，沿所有节点包络之外绕行，避免退回穿过函数框。两端出线方向同轴时可用。 */
function routeOuter(it, ctx) {
  const { p0, p1, sa, sb, ka, kb } = it, axis = AXIS[sa], { obstacles } = ctx;
  const u0 = p0[axis] + SIGN[sa] * STUB, u1 = p1[axis] + SIGN[sb] * STUB;
  let best = null, bestLength = Infinity;
  for (const lane of [(axis ? obstacles.minX : obstacles.minY) - CLEAR - SPACING, (axis ? obstacles.maxX : obstacles.maxY) + CLEAR + SPACING]) {
    const points = collapse([p0, pointAt(axis, u0, p0[1 - axis]), pointAt(axis, u0, lane),
      pointAt(axis, u1, lane), pointAt(axis, u1, p1[1 - axis]), p1]);
    if (obstacles.pathBlocked(points, ka, kb)) continue;
    const length = pathLength(points);
    if (length < bestLength) { best = points; bestLength = length; }
  }
  return best;
}

// ---------------- 折线整理 ----------------

/** 去掉零长度段、合并共线点，保证输出为严格正交折线 */
export function collapse(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const x = pts[i][0], y = pts[i][1], n = out.length, b = n ? out[n - 1] : null;
    if (b && b[0] === x && b[1] === y) continue;
    const a = n > 1 ? out[n - 2] : null;
    // 节点宽度可以有小数。即使相差不到半像素，去掉中间段也会让端口间出现斜线。
    if (a && ((a[0] === b[0] && b[0] === x) || (a[1] === b[1] && b[1] === y))) out.pop();
    out.push([x, y]);
  }
  return out;
}

// ---------------- 分类 ----------------

const callKinds = new Set(['direct', 'macro', 'fnptr', 'manual']);
export const isCall = e => callKinds.has(e.kind);

// 横向间隔清楚、纵向投影相交或几乎相接时，层方向不能强迫边在端口处拐小弯。
export function nearFacing(a, b) {
  const gx = Math.max(b.x - a.x - a.w, a.x - b.x - b.w);
  const gy = Math.max(b.y - a.y - a.h, a.y - b.y - b.h);
  const dominant = (gap, offset, breadth) => gap >= STUB && gap - offset >= STUB &&
    (offset < STUB || (offset <= breadth && gap >= 4 * offset));
  if (dominant(gx, gy, Math.min(a.h, b.h))) return b.x > a.x ? ['right', 'left'] : ['left', 'right'];
  if (dominant(gy, gx, Math.min(a.w, b.w))) return b.y > a.y ? ['bottom', 'top'] : ['top', 'bottom'];
  return null;
}

export function semanticFaces(e, a, b, direction, callNodes, groupDirections) {
  const sourceDir = groupDirections?.get(a.group) || a.layoutDirection;
  const targetDir = groupDirections?.get(b.group) || b.layoutDirection;
  if (sourceDir && sourceDir === targetDir && a.group === b.group) direction = sourceDir;
  const facing = nearFacing(a, b);
  if (facing && (direction || sourceDir || targetDir)) return facing;
  if (isCall(e) && sourceDir && targetDir && sourceDir !== targetDir) {
    const h = b.x >= a.x + a.w ? ['right', 'left'] : a.x >= b.x + b.w ? ['left', 'right'] : null;
    const v = b.y >= a.y + a.h ? ['bottom', 'top'] : a.y >= b.y + b.h ? ['top', 'bottom'] : null;
    if (h && v) return sourceDir === 'DOWN' ? [v[0], h[1]] : [h[0], v[1]];
    return h || v;
  }
  if (!direction) return null;
  const right = direction === 'RIGHT';
  if (isCall(e)) {
    if (right && b.x >= a.x + a.w - 4) return ['right', 'left'];
    if (!right && b.y >= a.y + a.h - 4) return ['bottom', 'top'];
  } else if ((e.kind === 'var' || e.kind === 'dataflow' || e.kind?.startsWith('df-')) && (callNodes.has(e.from) || callNodes.has(e.to))) {
    if (right && b.y >= a.y + a.h) return ['bottom', 'top'];
    if (right && a.y >= b.y + b.h) return ['top', 'bottom'];
    if (!right && b.x >= a.x + a.w) return ['right', 'left'];
    if (!right && a.x >= b.x + b.w) return ['left', 'right'];
  }
  return null;
}

export function callEndpoints(edges) {
  return new Set(edges.filter(isCall).flatMap(e => [e.from, e.to]));
}

function classify(e, a, b, hint, roles) {
  let sa = SIDES.has(e.fromSide) ? e.fromSide : null;
  let sb = SIDES.has(e.toSide) ? e.toSide : null;
  let g0;
  let g1;
  const dx = b.x + b.w / 2 - (a.x + a.w / 2);
  const dy = b.y + b.h / 2 - (a.y + a.h / 2);
  const gapX = Math.max(0, Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w)));
  const gapY = Math.max(0, Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h)));
  // 先选两节点之间空隙更大的方向。若上下有重叠，优先从左右出线，
  // 避免纵向路由为了靠近目标而把通道折回源节点内部。
  const horizontal = gapX > gapY || (gapX === gapY && Math.abs(dx) >= Math.abs(dy));
  if (horizontal) {
    g0 = dx >= 0 ? 'right' : 'left';
    g1 = dx >= 0 ? 'left' : 'right';
  } else {
    g0 = dy >= 0 ? 'bottom' : 'top';
    g1 = dy >= 0 ? 'top' : 'bottom';
  }
  // 钉面优先；明确的相向面和语义流向优先于旧提示，其余位置才用提示作初值。
  const facing = roles || nearFacing(a, b);
  sa = sa || facing?.[0] || (SIDES.has(hint?.from) ? hint.from : g0);
  sb = sb || facing?.[1] || (SIDES.has(hint?.to) ? hint.to : g1);
  return { sa, sb, type: channelType(a, b, sa, sb) };
}

/** 两端出线方向决定通道形状；上下出线跨度过大时按长边走走廊。 */
function channelType(a, b, sa, sb) {
  if (AXIS[sa] !== AXIS[sb]) return 'mixed';
  const span = SIGN[sa] > 0 ? b.y - (a.y + a.h) : a.y - (b.y + b.h);
  return AXIS[sa] && span > LOOP_THRESHOLD ? 'long' : 'direct';
}

// ---------------- 路由：直连 ----------------

/** 端口到通道的一段：沿 axis 直达 lane，被挡时先在引出线处横移到最近的空档。 */
function legTo(it, ctx, axis, port, stub, lane) {
  const at = port[1 - axis], p = [port[0], port[1]];
  if (!lineBlocked(ctx, axis, at, port[axis], lane, it.ka, it.kb)) return { at, points: [p, pointAt(axis, lane, at)] };
  const moved = escape(ctx, axis, at, stub, lane, it, stub, at);
  if (moved === null || Math.abs(moved - at) <= 0.5) return { at, points: [p, pointAt(axis, lane, at)] };
  return { at: moved, points: [p, pointAt(axis, stub, at), pointAt(axis, stub, moved), pointAt(axis, lane, moved)] };
}

/** 上下出线，一条水平通道。 */
function routeDirectV(it, ctx) {
  const { a, b, ka, kb, p0, p1, sa, sb } = it;
  const y0s = p0[1] + SIGN[sa] * STUB; // 源端 stub 线（源节点外侧）
  const y1s = p1[1] + SIGN[sb] * STUB; // 目标进入线（目标节点外侧）
  // 折点必须落在两个端口之间，不能因为外侧 stub 交叠而选到源节点背后。
  const lo = Math.min(p0[1], p1[1]);
  const hi = Math.max(p0[1], p1[1]);
  const cy = findFree(ctx, 0, clamp((y0s + y1s) / 2, lo, hi), lo, hi, p0[0], p1[0], it);
  // 节点间通道被占时走长边路由，让它从节点外侧绕行。
  if (lineBlocked(ctx, 0, cy, p0[0], p1[0], ka, kb)) return routeOuter(it, ctx) || routeLong(it, ctx);
  const from = p0[1] === cy ? { at: p0[0], points: [p0] } : legTo(it, ctx, 1, p0, y0s, cy);
  const to = p1[1] === cy ? { at: p1[0], points: [p1] } : legTo(it, ctx, 1, p1, y1s, cy);
  ctx.routes.lane(0, cy, from.at, to.at);
  const points = collapse([...from.points, [to.at, cy], ...to.points.reverse()]);
  // 避障忽略两端节点，折回本体时查不出来，这里单独判一次
  if (ctx.obstacles.pathBlocked(points, ka, kb) || crossesEndpoints(points, a, b)) return routeOuter(it, ctx) || routeLong(it, ctx);
  return points;
}

/** 左右出线，一条垂直通道。 */
function routeDirectH(it, ctx) {
  const { a, b, ka, kb, p0, p1, sa, sb } = it;
  const x0s = p0[0] + SIGN[sa] * STUB;
  const x1s = p1[0] + SIGN[sb] * STUB;
  const lo = Math.min(x0s, x1s);
  const hi = Math.max(x0s, x1s);
  if (hi - lo < SPACING * 0.6) {
    // 两节点横向压叠：从中线穿过（少见，可手动修正）
    const mx = (p0[0] + p1[0]) / 2;
    return collapse([p0, [mx, p0[1]], [mx, p1[1]], p1]);
  }
  const cx = findFree(ctx, 1, (p0[0] + p1[0]) / 2, lo, hi, p0[1], p1[1], it);
  const from = legTo(it, ctx, 0, p0, x0s, cx), to = legTo(it, ctx, 0, p1, x1s, cx);
  ctx.routes.lane(1, cx, from.at, to.at);
  const points = collapse([...from.points, [cx, to.at], ...to.points.reverse()]);
  if (ctx.obstacles.pathBlocked(points, ka, kb) || crossesEndpoints(points, a, b)) return routeOuter(it, ctx) || points;
  return points;
}

// ---------------- 路由：公用母线（同源 / 同目标的同向直连边） ----------------

/**
 * 一组方向相同（dir=+1 沿坐标增大 / -1 反向）的 direct 边共用一条母线：
 * 端口 → 短线 → 母线 → 短线 → 目标端口。axis 是母线的方向：上下连接共用横母线，左右连接共用竖母线。
 * 多条平行通道被合并成一条干线 + 若干分支，大幅减少线的杂乱。
 * 任何一支被节点挡住则整体放弃（返回 false），由调用方逐边兜底。
 */
function routeBus(list, ctx, axis, dir) {
  const main = 1 - axis;
  const near = (n) => axis ? n.x : n.y, far = (n) => axis ? n.x + n.w : n.y + n.h;
  const srcEdge = dir > 0 ? Math.max(...list.map((it) => far(it.a))) : Math.min(...list.map((it) => near(it.a)));
  const dstEdge = dir > 0 ? Math.min(...list.map((it) => near(it.b))) : Math.max(...list.map((it) => far(it.b)));
  if ((dstEdge - srcEdge) * dir < (STUB + 6) * 2) return false; // 间隙放不下母线

  const from = Math.min(...list.map((it) => Math.min(it.p0[axis], it.p1[axis])));
  const to = Math.max(...list.map((it) => Math.max(it.p0[axis], it.p1[axis])));
  // 母线贴着源侧
  const prefer = srcEdge + dir * STUB;
  const lo = dir > 0 ? srcEdge + 8 : dstEdge + STUB;
  const hi = dir > 0 ? dstEdge - STUB : srcEdge - 8;
  const bus = findFree(ctx, axis, prefer, lo, hi, from, to, list[0], new Set(list.flatMap((it) => [it.ka, it.kb])));
  if (!Number.isFinite(bus)) return false;
  if ((bus - srcEdge) * dir < 8 || (dstEdge - bus) * dir < STUB) return false;

  // 先验证所有分支无阻挡，再统一登记（避免半途失败留下脏通道）
  for (const { p0, p1, ka, kb } of list) {
    if (lineBlocked(ctx, main, p0[axis], p0[main], bus, ka, kb)) return false;
    if (lineBlocked(ctx, main, p1[axis], bus, p1[main], ka, kb)) return false;
  }

  ctx.routes.lane(axis, bus, from, to);
  for (const it of list) {
    const { p0, p1 } = it;
    ctx.routes.lane(main, p0[axis], p0[main], bus);
    ctx.routes.lane(main, p1[axis], bus, p1[main]);
    it.points = collapse([p0, pointAt(main, bus, p0[axis]), pointAt(main, bus, p1[axis]), p1]);
  }
  return true;
}

/** 同一调用者的多目标边共用节点簇外的水平干线。只接管纵向出口（top/bottom）的组：
 *  横向出口（left/right）的扇出由 routeBus 的竖干线承接（共用统一后的面端口）。
 *  干线侧向必须与出线面同侧——翻到对侧母线等于出线口背对目标绕一大圈，
 *  还会把源节点的出线面从一个撕成两个（用户拖动后尤其明显）。 */
function routeFanoutBus(list, ctx) {
  if (list.length < 2 || list.some((it) => it.e.fromSide || it.e.toSide || it.e.custom)) return false;
  // 并面之后通常全组同一出线面；有分歧就交给逐边布线
  const { sa, a: source, ka } = list[0], dir = SIGN[sa];
  if (!AXIS[sa] || list.some((it) => it.sa !== sa || (it.roles && it.roles[1] !== sa))) return false;
  const p0 = portAt(source, sa), ports = list.map((it) => portAt(it.b, sa));
  const x1 = Math.min(p0[0], ...ports.map((p) => p[0])), x2 = Math.max(p0[0], ...ports.map((p) => p[0]));
  const prefer = dir < 0 ? Math.min(source.y, ...list.map((it) => it.b.y)) - STUB
    : Math.max(source.y + source.h, ...list.map((it) => it.b.y + it.b.h)) + STUB;
  const busY = findFree(ctx, 0, prefer, dir < 0 ? prefer - 240 : prefer, dir < 0 ? prefer : prefer + 240, x1, x2,
    { ka, kb: ka }, new Set(list.map((it) => it.kb)));
  if (!Number.isFinite(busY) || lineBlocked(ctx, 0, busY, x1, x2) || lineBlocked(ctx, 1, p0[0], p0[1], busY, ka)) return false;
  if (list.some((it, i) => lineBlocked(ctx, 1, ports[i][0], busY, ports[i][1], it.kb))) return false;

  ctx.routes.lane(1, p0[0], p0[1], busY);
  ctx.routes.lane(0, busY, x1, x2);
  list.forEach((it, i) => {
    const p1 = ports[i];
    Object.assign(it, { sb: sa, p0, p1, points: collapse([p0, [p0[0], busY], [p1[0], busY], p1]) });
    ctx.routes.lane(1, p1[0], busY, p1[1]);
  });
  return true;
}

// ---------------- 路由：混合出线（源垂直 / 目标水平，或反之） ----------------

/** axis 是源端引出线的方向：1 为上下出、左右进，0 为左右出、上下进。 */
function routeMixed(it, ctx) {
  const { a, b, ka, kb, p0, p1, sa, sb } = it, axis = AXIS[sa], cross = 1 - axis, sign = SIGN[sa];
  // 先试端口延长线的交点；无遮挡时不必额外插入中间通道。
  const simple = collapse([p0, pointAt(axis, p1[axis], p0[cross]), p1]);
  if ((p1[axis] - p0[axis]) * sign >= STUB && (p0[cross] - p1[cross]) * SIGN[sb] >= STUB &&
      !ctx.obstacles.pathBlocked(simple, ka, kb) && !crossesEndpoints(simple, a, b)) return simple;
  const stub = p0[axis] + sign * STUB;
  const entry = p1[cross] + SIGN[sb] * STUB; // 目标进入线（目标外侧）
  const lane = findFree(ctx, cross, (stub + p1[axis]) / 2, Math.min(stub, p1[axis]), Math.max(stub, p1[axis]), p0[cross], entry, it);
  const channel = (lane - stub) * sign < 0 ? stub : lane;
  let drop = entry;
  if (lineBlocked(ctx, axis, entry, channel, p1[axis], ka, kb)) drop = escape(ctx, axis, entry, channel, p1[axis], it) ?? entry;
  ctx.routes.lane(cross, channel, p0[cross], drop);
  return collapse([p0, pointAt(axis, channel, p0[cross]), pointAt(axis, channel, drop), pointAt(axis, p1[axis], drop), p1]);
}

// ---------------- 路由：长边（走廊优先，侧边车道兜底） ----------------

function chooseLaneSide(a, b, bounds) {
  const left = a.x + a.w / 2 - bounds.minX + (b.x + b.w / 2 - bounds.minX);
  const right = bounds.maxX - a.x - a.w / 2 + (bounds.maxX - b.x - b.w / 2);
  return left <= right ? 'left' : 'right';
}

function allocLane(ctx, side, yLo, yHi) {
  for (let k = 0; k < 60; k++) {
    const x =
      side === 'left'
        ? ctx.bounds.minX - LANE_BASE - k * SPACING
        : ctx.bounds.maxX + LANE_BASE + k * SPACING;
    const clash = ctx.lanes[side].some(
      (l) => Math.abs(l.x - x) < SPACING * 0.8 && l.y2 > yLo - 10 && l.y1 < yHi + 10
    );
    if (!clash) return k;
  }
  return 0;
}

/**
 * 在 [lo, hi] 上畅通、离两端中线最近的竖直走廊：两端端口、中线，或紧贴某个节点的两侧。
 * 等距时按「源端口、目标端口、中线、节点输入序」取先者。
 */
function nearestColumn({ p0, p1, ka, kb }, ctx, lo, hi) {
  const { obstacles } = ctx, { at: AT, order: ORDER } = obstacles.outline(1), mid = (p0[0] + p1[0]) / 2;
  const open = (x) => !obstacles.blocked(1, x, lo, hi, ka, kb);
  const usable = (k) => {
    const i = ORDER[k] >> 1, n = obstacles.nodes[i], number = obstacles.numberOf[i];
    return number !== ka && number !== kb && !(n.y + n.h < lo - CLEAR || n.y > hi + CLEAR) && open(AT[k]);
  };
  if (open(mid)) return mid;
  const ends = [p0[0], p1[0]], reach = ends.map((x) => Math.abs(x - mid)); // 两端到中线等距，只差取整
  if (reach[1] < reach[0]) { ends.reverse(); reach.reverse(); }
  let r = 0, z = AT.length;
  while (r < z) {
    const m = (r + z) >> 1;
    if (AT[m] < mid) r = m + 1;
    else z = m;
  }
  let l = r - 1, e = 0;
  while (e < 2 || l >= 0 || r < AT.length) {
    const left = l >= 0 ? Math.abs(AT[l] - mid) : Infinity, right = r < AT.length ? Math.abs(AT[r] - mid) : Infinity;
    if (e < 2 && reach[e] <= left && reach[e] <= right) {
      if (open(ends[e])) return ends[e];
      e++;
    } else if (left === right) {
      // 左右各可能有好几个节点贴在同一距离上，按输入次序逐个看
      const tied = [];
      while (l >= 0 && Math.abs(AT[l] - mid) === left) tied.push(l--);
      while (r < AT.length && Math.abs(AT[r] - mid) === right) tied.push(r++);
      const k = tied.sort((u, v) => ORDER[u] - ORDER[v]).find(usable);
      if (k !== undefined) return AT[k];
    } else {
      const k = left < right ? l-- : r++;
      if (usable(k)) return AT[k];
    }
  }
  return null;
}

function routeLong(it, ctx) {
  const { a, b, p0, p1, sa, sb } = it;
  const c1n = p0[1] + SIGN[sa] * STUB; // 源端通道（源节点外侧间隙）
  const c2n = p1[1] + SIGN[sb] * STUB; // 目标端通道（目标节点外侧间隙）
  const lo = Math.min(c1n, c2n), hi = Math.max(c1n, c2n);
  let vx = nearestColumn(it, ctx, lo, hi); // 先试图内垂直走廊
  const lane = vx === null;
  if (lane) {
    const side = chooseLaneSide(a, b, ctx.bounds), k = allocLane(ctx, side, lo, hi);
    vx = side === 'left' ? ctx.bounds.minX - LANE_BASE - k * SPACING : ctx.bounds.maxX + LANE_BASE + k * SPACING;
    ctx.lanes[side].push({ x: vx, y1: lo, y2: hi });
  }
  const channel = (at, sign, x) => findFree(ctx, 0, at, sign > 0 ? at : at - 50, sign > 0 ? at + 50 : at, x, vx, it);
  const c1 = channel(c1n, SIGN[sa], p0[0]), c2 = channel(c2n, SIGN[sb], p1[0]);
  ctx.routes.lane(0, c1, p0[0], vx);
  ctx.routes.lane(0, c2, vx, p1[0]);
  if (!lane) ctx.routes.lane(1, vx, c1, c2);
  return collapse([p0, [p0[0], c1], [vx, c1], [vx, c2], [p1[0], c2], p1]);
}

// ---------------- 路由：自环 ----------------

const LOOP_REACH = [STUB, CLEAR + 1, STUB + SPACING, ...Array.from({ length: STUB - CLEAR - 2 }, (_, i) => STUB - i - 1)];

function routeSelf(it, ctx) {
  const { a, ka } = it;
  let best = null, bestCost = Infinity;
  for (const distance of LOOP_REACH) {
    for (const [from, to] of [['right', 'bottom'], ['left', 'top'], ['right', 'top'], ['left', 'bottom']]) {
      const p = portAt(a, from), q = portAt(a, to);
      const x = p[0] + SIGN[from] * distance, y = q[1] + SIGN[to] * distance;
      const points = [p, [x, p[1]], [x, y], [q[0], y], q];
      if (ctx.obstacles.pathBlocked(points, ka)) continue;
      const cost = foreignOverlap(ctx, it, points);
      if (cost < bestCost) { best = points; bestCost = cost; }
      if (!cost) return points;
    }
  }
  return best || routeAroundNodes(it, 'right', 'bottom', ctx, { fixedFrom: 'right', fixedTo: 'bottom' }) ||
    [portAt(a, 'right'), [a.x + a.w + STUB, a.y + a.h / 2], [a.x + a.w + STUB, a.y + a.h + STUB],
      [a.x + a.w / 2, a.y + a.h + STUB], portAt(a, 'bottom')];
}

// ---------------- 手动布线：端点跟随节点 ----------------

const sideStart = (px, py, qx, qy) => Math.abs(qx - px) >= Math.abs(qy - py)
  ? qx >= px ? 'right' : 'left' : qy >= py ? 'bottom' : 'top';
const sideEnd = (qx, qy, px, py) => Math.abs(qx - px) >= Math.abs(qy - py)
  ? px >= qx ? 'left' : 'right' : py >= qy ? 'top' : 'bottom';

/** 自定义边：端点重新锚定到节点端口，第二/倒数第二点对齐保持严格正交 */
function retargetCustom(e, a, b, keepBends = false) {
  const pts = e.points;
  const p0 = pts[0];
  const p1 = pts[pts.length - 1];
  const q0 = pts[1] || p0;
  const q1 = pts[pts.length - 2] || p1;
  const sa = SIDES.has(e.fromSide) ? e.fromSide : sideStart(...p0, ...q0);
  const sb = SIDES.has(e.toSide) ? e.toSide : sideEnd(...q1, ...p1);
  const np0 = portOf(e, 0, a, sa);
  const np1 = portOf(e, 1, b, sb);
  if (keepBends && pts.length >= 3) {
    // 端部平移会撞框时，接回原来的拐点，保留远处母线和走廊。
    const join = (p, q, side) => {
      const horizontal = !AXIS[side];
      const axis = horizontal ? 0 : 1;
      if (Math.abs(p[1 - axis] - q[1 - axis]) < 0.01) return [p];
      const k = p[axis] + SIGN[side] * Math.min(STUB, Math.abs(q[axis] - p[axis]) / 2);
      return horizontal ? [p, [k, p[1]], [k, q[1]]] : [p, [p[0], k], [q[0], k]];
    };
    e.points = [...join(np0, q0, sa), ...pts.slice(1, -1), ...join(np1, q1, sb).reverse()];
    return { sa, sb };
  }
  pts[0] = np0;
  pts[pts.length - 1] = np1;

  if (pts.length === 2) {
    // 原来是直线时，两端错位只在中间补 Z 形，仍沿端口法向出入。
    if (!AXIS[sa] && !AXIS[sb]) {
      const x = (np0[0] + np1[0]) / 2;
      pts.splice(1, 0, [x, np0[1]], [x, np1[1]]);
    } else if (AXIS[sa] && AXIS[sb]) {
      const y = (np0[1] + np1[1]) / 2;
      pts.splice(1, 0, [np0[0], y], [np1[0], y]);
    } else {
      pts.splice(1, 0, AXIS[sa] ? [np0[0], np1[1]] : [np1[0], np0[1]]);
    }
    return { sa, sb };
  }
  if (pts[1]) {
    if (AXIS[sa]) pts[1][0] = np0[0];
    else pts[1][1] = np0[1];
  }
  if (pts.length >= 3) {
    const n1 = pts.length - 2;
    if (AXIS[sb]) pts[n1][0] = np1[0];
    else pts[n1][1] = np1[1];
  }
  return { sa, sb };
}

/**
 * 端点跟着节点走，走廊原样保留，只调整端部；撞上节点时再试着接回原来的拐点。
 * 只看本体不看安全间隙：ELK 的紧凑通道可能只有几像素余量，不能因此推翻整条路径。返回两端的面，以及 clear：还能不能用。
 */
export function followEnds(e, a, b, obstacles) {
  const original = e.points.map((p) => p.slice()), sides = retargetCustom(e, a, b);
  e.points = collapse(e.points);
  if (!obstacles.crossesBody(e.points)) return { ...sides, clear: true };
  e.points = original;
  retargetCustom(e, a, b, true);
  e.points = collapse(e.points);
  return { ...sides, clear: !obstacles.crossesBody(e.points) };
}

// ---------------- 出线面统一 ----------------

const BENDS = { direct: 2, mixed: 3, long: 2 }; // long 与 direct 同族（两端均垂直）

const retype = (sa, sb, old) => AXIS[sa] !== AXIS[sb] ? 'mixed' : AXIS[sa] && old === 'long' ? 'long' : 'direct';

/** 估计折线：镜像各路由器的首选通道形状（H-H 贴源侧干线、V-V 走中间通道、mixed 取中点肘弯），
 *  只用于并面前后的交叉对比，不代表最终路由。 */
function estimatePath(a, sa, b, sb) {
  const p0 = portAt(a, sa), p1 = portAt(b, sb), axis = AXIS[sa], cross = 1 - axis;
  const stub = p0[axis] + SIGN[sa] * STUB;
  if (axis === AXIS[sb]) {
    const lane = axis ? (stub + (p1[1] + SIGN[sb] * STUB)) / 2 : stub; // 同源扇出优先走贴源的竖干线
    return collapse([p0, pointAt(axis, lane, p0[cross]), pointAt(axis, lane, p1[cross]), p1]);
  }
  const lane = (stub + p1[axis]) / 2, entry = p1[cross] + SIGN[sb] * STUB;
  return collapse([p0, pointAt(axis, lane, p0[cross]), pointAt(axis, lane, entry), pointAt(axis, p1[axis], entry), p1]);
}

/** 两条正交折线的「真交叉」数：横×竖且交点在两段内部。
 *  共线重叠与端点相触不算——共口、共干线是并面的收益，不是交叉。 */
function crossCount(A, B) {
  let count = 0;
  for (let i = 1; i < A.length; i++) {
    const axis = Math.abs(A[i - 1][1] - A[i][1]) < 0.5 ? 0 : 1;
    for (let j = 1; j < B.length; j++) {
      if ((Math.abs(B[j - 1][1] - B[j][1]) < 0.5 ? 0 : 1) === axis) continue;
      const [h0, h1, v0, v1] = axis ? [B[j - 1], B[j], A[i - 1], A[i]] : [A[i - 1], A[i], B[j - 1], B[j]];
      const x = v0[0], y = h0[1];
      if (x > Math.min(h0[0], h1[0]) + 0.5 && x < Math.max(h0[0], h1[0]) - 0.5 &&
          y > Math.min(v0[1], v1[1]) + 0.5 && y < Math.max(v0[1], v1[1]) - 0.5) count++;
    }
  }
  return count;
}

/**
 * 同源（end=from）或同目标（end=to）的边尽量并到同一出线面（多数面吸收少数面）。
 * 面统一后「每面一口」才真正合成一个口，扇出 / 扇入母线覆盖率随之上升。
 * 评估标准：并入后「代理交叉 + 折弯段数」不高于不并才采纳；目标在多数面的正后方（对侧）时
 * 不硬拗——绕穿源节点比多一个口更难看。用户钉过出/入面的边不参与（钉的是面）。
 */
function unifySides(items, end) {
  const from = end === 'from', sideKey = from ? 'sa' : 'sb', groups = new Map();
  for (const it of items) {
    if (!groups.has(it.e[end])) groups.set(it.e[end], []);
    groups.get(it.e[end]).push(it);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const count = new Map();
    for (const it of list) count.set(it[sideKey], (count.get(it[sideKey]) || 0) + 1);
    if (count.size < 2) continue;
    let major = null;
    for (const [s, c] of count) if (!major || c > count.get(major)) major = s;
    const drawn = new Map(list.map((it) => [it, estimatePath(it.a, it.sa, it.b, it.sb)]));
    for (const it of list) {
      if (it.straight || it.roles) continue; // 能直接接通的线不为并面而绕弯。
      if (it[sideKey] === major || SIDES.has(it.e[from ? 'fromSide' : 'toSide'])) continue;
      const [n, o] = from ? [it.a, it.b] : [it.b, it.a], facing = nearFacing(n, o);
      if (AXIS[major] && facing && !AXIS[facing[0]]) continue;
      const oCx = o.x + o.w / 2;
      const oCy = o.y + o.h / 2;
      if (major === 'right' && oCx < n.x + n.w + STUB) continue;
      if (major === 'left' && oCx > n.x - STUB) continue;
      if (major === 'bottom' && oCy < n.y + n.h + STUB) continue;
      if (major === 'top' && oCy > n.y - STUB) continue;
      // 该边并入后与组内其它边（按各自当前面）的估计交叉 + 折弯段数，与维持原面同口径对比；
      // 逐条顺序采纳，后面的少数面能看到前面已并的结果。
      // 不并侧若因此多占一个出口面（该面只剩这一条边），按 1 个折弯当量记一口收益——
      // 并面的目的正是把口合掉，没有这项则纯收敛型并入（交叉不增、折弯 +1）永远亏。
      const credit = count.get(it[sideKey]) === 1 ? 1 : 0;
      const cost = (path, sa, sb) => {
        let cross = 0;
        for (const x of list) if (x !== it) cross += crossCount(path, drawn.get(x));
        return cross + BENDS[retype(sa, sb, it.type)];
      };
      const [sa, sb] = from ? [major, it.sb] : [it.sa, major], path = estimatePath(it.a, sa, it.b, sb);
      if (cost(path, sa, sb) > cost(drawn.get(it), it.sa, it.sb) + credit) continue;
      it.type = retype(sa, sb, it.type);
      it.sa = sa;
      it.sb = sb;
      drawn.set(it, path);
    }
  }
}

// ---------------- 主入口 ----------------

function createContext(nodes, { obstacles = new ObstacleIndex(nodes), routes, existing, ...opts }) {
  const found = Number.isFinite(obstacles.minX);
  routes ||= new RouteIndex(obstacles);
  if (existing) routes.occupy(existing);
  return {
    obstacles,
    routes, // 已占用的通道与已定稿的折线
    self: -2, // routes 里要忽略的折线编号
    optimizeFaces: opts.optimizeFaces,
    bounds: opts.bounds || { minX: found ? obstacles.minX : 0, maxX: found ? obstacles.maxX : 100 },
    lanes: { left: [], right: [] },
  };
}

/** 单条自动边的初始折线，按两端出线方向分派。 */
function routeDraft(it, ctx) {
  if (AXIS[it.sa] !== AXIS[it.sb]) return routeMixed(it, ctx);
  if (!AXIS[it.sa]) return routeDirectH(it, ctx);
  return it.type === 'long' ? routeLong(it, ctx) : routeDirectV(it, ctx);
}

/** 折线撞到别的节点、或从两端节点本体里穿过去。 */
const collides = ({ points, a, b, ka, kb }, ctx) => ctx.obstacles.pathBlocked(points, ka, kb) || crossesEndpoints(points, a, b);

/** 外绕；钉住的面不换 */
const detour = (it, ctx, apart = false) =>
  routeAroundNodes(it, it.sa, it.sb, ctx, { apart, fixedFrom: it.e.fromSide, fixedTo: it.e.toSide });

/** 简单通道都不可用时在整张网格上找；钉住的面不换 */
function search(it, ctx, apart = false) {
  const leads = apart && ctx.routes.hasForeign(it.style) ? EVERY_LEAD : LEADS;
  return routeThroughGaps(it, leadsOut(it.e, it.a, it.ka, 0, sideChoices(it.sa, it.e.fromSide), leads, ctx.obstacles, PLAIN),
    leadsOut(it.e, it.b, it.kb, 1, sideChoices(it.sb, it.e.toSide), leads, ctx.obstacles, PLAIN), ctx, apart)?.points || null;
}

/** 初始折线不可用时换路；找不到合法路径时保留原折线并打 blocked 标记。 */
function routeClear(it, ctx) {
  if (!collides(it, ctx)) return;
  const path = detour(it, ctx) || search(it, ctx);
  if (path) it.points = path;
  else it.e.blocked = true;
}

/** 与已定稿的其他样式的线重合时让开；四个边中点始终不变。 */
function separateStyles(it, ctx) {
  const overlap = (points, allowance = STUB) => foreignOverlap(ctx, it, points, allowance);
  const shared = overlap(it.points, 0);
  if (!(shared > 0)) return;
  const before = overlap(it.points), alt = detour(it, ctx, true);
  let remaining = alt ? overlap(alt) : Infinity;
  if (remaining < before || (alt && remaining === before && overlap(alt, 0) < shared)) it.points = alt;
  else remaining = before;
  if (!(remaining > 0)) return;
  // 简单通道仍与异色边重合时，在同一障碍网格里把那些占用段也排除。
  const path = search(it, ctx, true);
  if (path && !overlap(path)) it.points = path;
  else it.e.blocked = true;
}

/**
 * 对一组边做正交路由。
 * @param {Array} nodes [{id,x,y,w,h}]
 * @param {Array} edges [{from,to,...}]；custom 且带 points 的边只做端点重锚定
 * @param {object} opts
 *   - existing: {h:[{y,x1,x2}], v:[{x,y1,y2}], edges} 其他已布边的线段（作为避让约束，增量路由用）
 *   - obstacles、routes: 调用方已建好的节点索引和其他折线的索引，代替现建和 existing；routes 用完恢复原状
 *   - bounds: {minX, maxX} 侧边车道参考边界（缺省用节点包络）
 *   - preservePaths: 拖动时优先保留已有走廊，仅调整端部；碰撞时才重新寻路
 */
export function routeEdges(nodes, edges, opts = {}) {
  const ctx = createContext(nodes, opts), { obstacles, routes } = ctx, checkpoint = opts.routes?.checkpoint();
  const callNodes = opts.callNodes || callEndpoints(edges);
  const autos = [];
  const restoreCustom = new Set();
  for (const e of edges) {
    const a = obstacles.get(e.from);
    const b = obstacles.get(e.to);
    if (!a || !b) continue;
    const it = { e, a, b, ka: obstacles.number(e.from), kb: obstacles.number(e.to), style: routes.styleOf(e) };
    e.blocked = false;
    if (a === b) {
      e.points = routeSelf(it, ctx);
      if (obstacles.pathBlocked(e.points, it.ka) || pathCrossesBody(e.points, a)) {
        const alt = routeAroundNodes(it, 'bottom', 'top', ctx);
        if (alt) e.points = alt;
        else e.blocked = true; // 找不到安全绕行就保留原折线并标记，别把边丢掉
      }
      routes.add(e, e.points, RouteIndex.OVERLAP);
      e.back = true;
      continue;
    }
    if ((e.custom || opts.preservePaths) && Array.isArray(e.points) && e.points.length >= 2) {
      const { sa, sb, clear } = opts.preservePaths ? followEnds(e, a, b, obstacles) : retargetCustom(e, a, b);
      e.back = false;
      const blocked = opts.preservePaths ? !clear : obstacles.pathBlocked(e.points = collapse(e.points), it.ka, it.kb) || crossesEndpoints(e.points, a, b);
      if (!blocked && !foreignOverlap(ctx, it, e.points)) {
        routes.add(e, e.points, RouteIndex.OVERLAP | RouteIndex.PLACED);
        continue;
      }

      // 自定义折线与函数框冲突时改用安全自动路由；保留 custom 标记供用户继续编辑。
      if (e.custom) {
        e.custom = false;
        restoreCustom.add(e);
      }
      autos.push(Object.assign(it, classify(e, a, b, opts.faceHints?.get(e) || { from: sa, to: sb })));
      continue;
    }
    it.roles = semanticFaces(e, a, b, opts.layoutDirection, callNodes, opts.groupDirections);
    Object.assign(it, classify(e, a, b, opts.faceHints?.get(e), it.roles));
    e.back = it.sa === 'top';
    autos.push(it);
  }

  // ---- 共线合并：同一对节点、相同类型的调用边（不同调用行）只布一条折线 ----
  // 可见线型与变更状态一致的调用可以共线。
  const pairKey = (e) => [e.from, e.to, edgeStyleKey(e), e.fromSide || '', e.toSide || ''].join('\u0000');
  const pairFirst = new Map();
  const pairDups = [];
  for (const it of autos) {
    const k = pairKey(it.e);
    if (pairFirst.has(k)) pairDups.push([it, pairFirst.get(k)]);
    else pairFirst.set(k, it);
  }
  const items = [...pairFirst.values()];
  for (const it of items) {
    const direct = straightConnection(it.e, it.a, it.b);
    if (direct && !obstacles.pathBlocked(direct.points, it.ka, it.kb)) {
      [it.sa, it.sb] = direct.sides;
      it.type = 'direct';
      it.straight = true;
    }
  }
  unifySides(items, 'from');
  unifySides(items, 'to');

  // 每面一口：同一节点同一面的进出边共用该面的中心，用户钉的也是面而不是点位；只有 fromPort / toPort 指定的另走一口。
  for (const it of items) {
    it.p0 = portOf(it.e, 0, it.a, it.sa);
    it.p1 = portOf(it.e, 1, it.b, it.sb);
  }

  // 稳定排序：直连 → 混合 → 长边；同类型按端口 y 再 x
  const rank = { direct: 0, mixed: 1, long: 2 };
  items.sort(
    (x, y) =>
      rank[x.type] - rank[y.type] ||
      (x.p0[1] + x.p1[1]) - (y.p0[1] + y.p1[1]) ||
      x.p0[0] - y.p0[0] ||
      (x.e.line || 0) - (y.e.line || 0)
  );

  // ---- 公用母线：同源、同类型且方向一致的直连边共享通道 ----
  // 上下连接共用水平母线，左右连接共用竖直母线。
  // 母线成员必须同类型同色，不同颜色的线不得互相借用通道
  for (const it of items) {
    if (!it.straight) continue;
    const { p0, p1 } = it, axis = p0[0] === p1[0] ? 1 : 0;
    it.points = [p0, p1];
    routes.lane(axis, p0[1 - axis], p0[axis], p1[axis]);
  }
  const bySource = (accepts) => {
    const groups = new Map();
    for (const it of items) {
      if (it.points || !accepts(it)) continue;
      if (!groups.has(it.style)) groups.set(it.style, []);
      groups.get(it.style).push(it);
    }
    return groups.values();
  };
  // 先尝试完整的高扇出组合（不分目标文件——跨文件扇出共用一根干线是主要减线手段），
  // 避免简单母线先吃掉其中一部分后破坏整体汇流。
  for (const list of bySource(() => true)) routeFanoutBus(list, ctx);
  for (const [sa, sb, axis, dir] of [['bottom', 'top', 0, 1], ['top', 'bottom', 0, -1],
    ['right', 'left', 1, 1], ['left', 'right', 1, -1]]) {
    for (const list of bySource((it) => it.type === 'direct' && it.sa === sa && it.sb === sb)) {
      if (list.length > 1) routeBus(list, ctx, axis, dir);
    }
  }
  for (const it of items) it.points ||= routeDraft(it, ctx);
  for (const it of items) routeClear(it, ctx);

  // 先保留手工线和可直连的线，再把冲突的长线分开。
  for (const straight of [true, false]) for (const it of items) {
    if (!!it.straight !== straight) continue;
    separateStyles(it, ctx);
    it.e.points = it.points;
    routes.add(it.e, it.points, RouteIndex.OVERLAP);
  }

  // 重复边直接复用首条折线（展示上完全重合 = 合并为一条线）
  for (const [{ e }, first] of pairDups) {
    e.points = first.points.map((p) => [p[0], p[1]]);
    e.blocked = !!first.e.blocked;
  }
  for (const e of restoreCustom) e.custom = true;
  if (checkpoint) routes.restore(checkpoint);
}

// 两条相反方向的调用在框边共用一个端口时，出线看起来像在另一条箭头上分叉。
// 仅在能找到无冲突替代路径时改出线。沿用当前路由器的障碍索引、线型与端口约束。
export function separateCallPorts(nodes, edges, accept = () => true) {
  const incoming = new Map(), outgoing = new Map();
  const calls = edges.filter(e => isCall(e) && e.from !== e.to && e.points?.length > 1);
  for (const e of calls) {
    for (const [map, id] of [[incoming, e.to], [outgoing, e.from]]) {
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(e);
    }
  }
  const used = (map, id, p, end) => map.get(id)?.some(edge => samePort(edge.points.at(end), p));
  let obstacles, remaining = 40;
  for (const e of calls) {
    if (e.custom || e.fromSide || e.toSide || !used(incoming, e.from, e.points[0], -1)) continue;
    // 共用出线的多目标调用保持整束走向，不能仅改动其中的一条。
    if (outgoing.get(e.from).length > 1) continue;
    if (!remaining--) break;
    obstacles ??= new ObstacleIndex(nodes);
    const a = obstacles.get(e.from), b = obstacles.get(e.to);
    if (!a || !b) continue;
    const ka = obstacles.number(e.from), kb = obstacles.number(e.to);
    const ctx = createContext(nodes, { obstacles });
    for (const other of edges) if (other !== e && other.points?.length) ctx.routes.add(other, other.points, RouteIndex.OVERLAP);
    const it = { e, a, b, ka, kb, style: ctx.routes.styleOf(e) };
    const start = leadsOut(e, a, ka, 0, SIDES, LEADS, obstacles, PLAIN).filter(p => !used(incoming, e.from, p.port, -1));
    const goal = leadsOut(e, b, kb, 1, SIDES, LEADS, obstacles, PLAIN).filter(p => !used(outgoing, e.to, p.port, 0));
    const path = routeThroughGaps(it, start, goal, ctx, true)?.points;
    if (!path || path.some(([x,y]) => x < 0 || y < 0) || crossesEndpoints(path, a, b) ||
        obstacles.pathBlocked(path, ka, kb) || foreignOverlap(ctx, it, path)) continue;
    if (accept(e, path, a, b)) e.points = path;
  }
}

/** 收集一组边当前折线里的水平/垂直线段（供增量路由做避让约束） */
export function collectSegments(edges) {
  const h = [];
  const v = [];
  for (const e of edges) {
    const pts = e.points || [];
    for (let i = 0; i < pts.length - 1; i++) {
      const x1 = pts[i][0];
      const y1 = pts[i][1];
      const x2 = pts[i + 1][0];
      const y2 = pts[i + 1][1];
      if (Math.abs(y1 - y2) < 0.5 && Math.abs(x1 - x2) > 0.5) {
        h.push({ y: y1, x1: Math.min(x1, x2), x2: Math.max(x1, x2) });
      } else if (Math.abs(x1 - x2) < 0.5 && Math.abs(y1 - y2) > 0.5) {
        v.push({ x: x1, y1: Math.min(y1, y2), y2: Math.max(y1, y2) });
      }
    }
  }
  return { h, v, edges };
}

/** 生成带圆角的 SVG path d（折点用二次贝塞尔过渡） */
export function roundedPathD(pts, r = 0) {
  if (!pts || pts.length < 2) return '';
  const clean = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = clean[clean.length - 1];
    if (Math.hypot(pts[i][0] - prev[0], pts[i][1] - prev[1]) >= 0.01) clean.push(pts[i]);
  }
  if (clean.length < 2) return '';
  const f = (x) => Math.round(x * 10) / 10;
  if (r <= 0 || clean.length === 2) {
    let d = `M ${f(clean[0][0])} ${f(clean[0][1])}`;
    for (let i = 1; i < clean.length; i++) d += ` L ${f(clean[i][0])} ${f(clean[i][1])}`;
    return d;
  }
  const cmds = [`M ${f(clean[0][0])} ${f(clean[0][1])}`];
  for (let i = 1; i < clean.length - 1; i++) {
    const prev = clean[i - 1], cur = clean[i], next = clean[i + 1];
    const dx1 = prev[0] - cur[0], dy1 = prev[1] - cur[1], d1 = Math.hypot(dx1, dy1);
    const dx2 = next[0] - cur[0], dy2 = next[1] - cur[1], d2 = Math.hypot(dx2, dy2);
    if (d1 < 0.01 || d2 < 0.01) continue;
    const u1x = dx1 / d1, u1y = dy1 / d1, u2x = dx2 / d2, u2y = dy2 / d2;
    if (Math.abs(u1x * u2y - u1y * u2x) < 1e-4) {
      cmds.push(`L ${f(cur[0])} ${f(cur[1])}`);
      continue;
    }
    const rad = Math.min(r, d1 * 0.45, d2 * 0.45);
    cmds.push(`L ${f(cur[0] + u1x * rad)} ${f(cur[1] + u1y * rad)} Q ${f(cur[0])} ${f(cur[1])} ${f(cur[0] + u2x * rad)} ${f(cur[1] + u2y * rad)}`);
  }
  const last = clean[clean.length - 1];
  cmds.push(`L ${f(last[0])} ${f(last[1])}`);
  return cmds.join(' ');
}
