/**
 * 纯几何与布局辅助：命中判定用的矩形计算、正交折线重路由
 * 不涉及 DOM 绘制，方便单独测试
 */
import { state } from './state.js';
import { routeEdges, collectSegments, canShareTrunk, pathBlockedByNodes, pathCrossesBody } from '/core/routing.js';
import { RouteBoard, followMove } from '/core/route-board.js';
import { refineRoutes } from './refine-routes.js';
import { REFINE_LATER, canRefineLater } from './refine-later.js';
import { placeNodeInHierarchy } from './hierarchy.js';

/** 节点是否与其它节点相撞（留一点视觉间隙，避免边框贴死） */
function collidesWith(nodes, n, x, y, pad = 6) {
  for (const o of nodes) {
    if (o.id === n.id) continue;
    if (
      x < o.x + o.w + pad &&
      x + n.w + pad > o.x &&
      y < o.y + o.h + pad &&
      y + n.h + pad > o.y
    ) {
      return true;
    }
  }
  return false;
}

function nodeSnapTargets(nodes, node, x, y, tolerance, connected, visible) {
  const targets = {};
  if (tolerance <= 0) return targets;
  const axes = [['x', 'w', x], ['y', 'h', y]];
  for (const other of nodes) {
    if (other.id === node.id) continue;
    const priority = connected.has(other.id) ? 0 : node.group && node.group === other.group ? 1 : 2;
    if (priority === 2 && !visible(other)) continue;
    for (const [axis, size, pointer] of axes) {
      for (const ratio of [0, 0.5, 1]) {
        const at = other[axis] + other[size] * ratio;
        const position = at - node[size] * ratio;
        const distance = Math.abs(position - pointer);
        const best = targets[axis];
        if (distance <= tolerance && (!best || distance < best.distance ||
          (distance === best.distance && priority < best.priority))) {
          targets[axis] = { at, position, distance, priority, other };
        }
      }
    }
  }
  return targets;
}

/** 优先尝试吸附；被节点或容器挡住时沿两个轴分别贴边移动。 */
function moveNodeNoOverlap(drag, tx, ty, { tolerance = 0, connected = new Set(), visible = () => true } = {}) {
  const { node, view } = drag;
  const { x: oldX, y: oldY } = node;
  const x = tx, y = ty;
  const targets = nodeSnapTargets(view.nodes, node, x, y, tolerance, connected, visible);
  const sx = targets.x?.position ?? x;
  const sy = targets.y?.position ?? y;
  const place = (nx, ny) => (nx === node.x && ny === node.y) ||
    (!collidesWith(view.nodes, node, nx, ny) && placeNodeInHierarchy(drag, nx, ny));
  const attempts = [[sx, sy], [sx, y], [x, sy], [x, y]];
  if (!attempts.some(([nx, ny], i) => (i === 0 || nx !== oldX || ny !== oldY) && place(nx, ny))) {
    const slide = (axis, target) => {
      const start = node[axis];
      if (start === target) return;
      const tryAt = (at) => axis === 'x' ? place(at, node.y) : place(node.x, at);
      if (tryAt(target)) return;
      let lo = 0, hi = 1;
      for (let i = 0; i < 16 && Math.abs(target - start) * (hi - lo) > 0.02; i++) {
        const mid = (lo + hi) / 2;
        if (tryAt(start + (target - start) * mid)) lo = mid;
        else hi = mid;
      }
    };
    slide('x', x);
    slide('y', y);
    slide('x', x);
  }
  drag.guides = [];
  for (const [axis, across, size] of [['x', 'y', 'h'], ['y', 'x', 'w']]) {
    const match = targets[axis];
    if (match && node[axis] === match.position) {
      drag.guides.push({
        axis, at: match.at,
        from: Math.min(node[across], match.other[across]),
        to: Math.max(node[across] + node[size], match.other[across] + match.other[size]),
      });
    }
  }
  return node.x !== oldX || node.y !== oldY;
}

function segmentSnapTargets(view, edge, axis, across, endpoints, a, b) {
  const horizontal = axis === 1;
  const key = horizontal ? 'y' : 'x';
  const direction = horizontal ? 'x' : 'y';
  const size = horizontal ? 'h' : 'w';
  const span = horizontal ? 'w' : 'h';
  const targets = endpoints.map((n) => ({
    at: n[key] + n[size] / 2, from: n[direction], to: n[direction] + n[span], priority: 0,
  }));
  const lo = Math.min(a[across], b[across]), hi = Math.max(a[across], b[across]);
  const occupied = new Set();
  for (const other of view.edges) {
    if (other === edge) continue;
    const related = edge.from && other.kind === edge.kind && (edge.kind !== 'var' || other.via === edge.via) && canShareTrunk(edge, other);
    const corridors = collectSegments([other]);
    for (const s of horizontal ? corridors.h : corridors.v) {
      const from = s[direction + '1'], to = s[direction + '2'];
      if (!related && Math.min(hi, to) - Math.max(lo, from) > 0.5) occupied.add(s[key]);
      else targets.push({ at: s[key], from, to, priority: 1 });
    }
  }
  const start = edge.points[0], end = edge.points.at(-1);
  targets.push({
    at: (start[axis] + end[axis]) / 2,
    from: Math.min(start[across], end[across]), to: Math.max(start[across], end[across]),
    priority: 2,
  });
  return { targets, occupied: [...occupied] };
}

/** 移动正交线段，先试安全的吸附位置，再试原始指针位置。 */
function moveEdgeSegment(view, seg, x, y, tolerance = 0) {
  const axis = seg.orient === 'h' ? 1 : 0, across = 1 - axis;
  const desired = axis === 1 ? y : x;
  const { edge } = seg;
  const points = edge.points;
  const work = points.map((p) => [...p]);
  let i = seg.index;
  if (!seg.prepared && (i === 0 || i === work.length - 2)) {
    // 首尾线段保留引出方向，只移动补出的中段。
    const a = work[i], b = work[i + 1];
    const p = a.map((v, j) => v + (b[j] - v) / 4);
    const q = a.map((v, j) => v + (b[j] - v) * 3 / 4);
    work.splice(i + 1, 0, [...p], p, q, [...q]);
    i += 2;
  }
  const oldA = work[i][axis], oldB = work[i + 1][axis];
  const skip = new Set([edge.from, edge.to]);
  const endpoints = seg.endpoints ??= view.nodes.filter((n) => skip.has(n.id));
  const snap = tolerance > 0 && (seg.snapTargets ??= segmentSnapTargets(view, edge, axis, across, endpoints, work[i], work[i + 1]));
  // 端点或共用分支的辅助线也不能把手柄吸到无关走线上。原始指针位置仍可自由落下。
  const occupied = snap ? snap.occupied.filter(at => Math.abs(at - desired) < 2 * tolerance) : [];
  const targets = snap ? snap.targets
    .filter(({ at }) => Math.abs(at - desired) <= tolerance && !occupied.some(value => Math.abs(value - at) < tolerance))
    .sort((a, b) => Math.abs(a.at - desired) - Math.abs(b.at - desired) || a.priority - b.priority) : [];
  const checked = new Set();
  seg.guides = [];
  for (const match of [...targets, { at: desired }]) {
    if (checked.has(match.at)) continue;
    checked.add(match.at);
    work[i][axis] = work[i + 1][axis] = match.at;
    if (pathBlockedByNodes(work, view.nodes, skip) || endpoints.some((n) => pathCrossesBody(work, n))) continue;
    if (match.priority !== undefined) {
      seg.guides.push({
        axis: axis === 1 ? 'y' : 'x', at: match.at,
        from: Math.min(match.from, work[i][across], work[i + 1][across]),
        to: Math.max(match.to, work[i][across], work[i + 1][across]),
      });
    }
    if (oldA === match.at && oldB === match.at) return false;
    seg.prepared = true;
    seg.index = i;
    edge.points = work;
    return true;
  }
  return false;
}

/** 边的折线由共享路由器维护（严格正交）；此处只做读取 */
function edgePoints(e) {
  return (e && e.points) || [];
}

/** 对一组边做增量重路由（其余边的线段作为避让约束） */
function rerouteScope(subset) {
  const v = state.view;
  if (!v || !subset.length) return;
  const affected = new Set(subset);
  const others = v.edges.filter((e) => !affected.has(e));
  routeEdges(v.nodes, subset, { existing: collectSegments(others) });
}

/**
 * 拖动一个节点时逐帧重布与它相连的边 edges。画面索引只在按下时建一次；
 * 每帧都从按下时的折线出发，只调整端部，避免逐帧重新选面和改走廊。
 */
function beginFollow(view, edges) {
  const paths = edges.map((e) => e.points.map((p) => p.slice()));
  let board = null;
  const restore = () => edges.forEach((e, i) => { e.points = paths[i].map((p) => p.slice()); });
  return {
    restore,
    follow() {
      restore();
      followMove(board ||= new RouteBoard(view), edges);
    },
  };
}

/**
 * 松手后只重布相连的和被新位置挡住的线，并扩展画布尺寸。
 * later：大图允许把择优留到后台，此时返回受影响的线，由调用方交给 refineLater；已经全部做完时返回 null。
 */
function fullReroute(movedIds, { later = false } = {}) {
  const v = state.view;
  if (!v) return null;
  const moved = v.nodes.filter((n) => movedIds.has(n.id));
  const affected = v.edges.filter((e) => movedIds.has(e.from) || movedIds.has(e.to) ||
    pathBlockedByNodes(e.points, moved, new Set([e.from, e.to])));
  // 先跟着新位置调整端部，画面立刻合法；再重新择优，大图上这一步放到后台。
  const board = new RouteBoard(v);
  followMove(board, affected);
  const postponed = later && affected.length * v.edges.length > REFINE_LATER && canRefineLater() ? affected : null;
  if (!postponed) refineRoutes(v, movedIds, affected, board);
  let minX = Infinity, minY = Infinity, maxX = 0, maxY = 0;
  for (const n of v.nodes) {
    maxX = Math.max(maxX, n.x + n.w);
    maxY = Math.max(maxY, n.y + n.h);
  }
  for (const e of v.edges) {
    for (const p of e.points || []) {
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
    }
  }
  v.width = Math.max(v.width, maxX + 40);
  v.height = Math.max(v.height, maxY + 40);
  for (const c of v.containers || []) if (c.root) {
    // 线从左边或上边绕出去时，工程框也往那边长
    const left = minX < c.x ? minX - 24 : c.x, top = minY < c.y ? minY - 24 : c.y;
    Object.assign(c, { x: left, y: top, w: Math.max(c.x + c.w, v.width) - left, h: Math.max(c.y + c.h, v.height) - top });
  }
  return postponed;
}

export {
  moveNodeNoOverlap,
  moveEdgeSegment,
  edgePoints,
  rerouteScope,
  beginFollow,
  fullReroute,
};
