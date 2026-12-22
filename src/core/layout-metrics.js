// ELK 节点尺寸与连线度量工具。
import { callEndpoints, semanticFaces, nearFacing, straightConnection, shortPortDeficit, nearestSide, edgeStyleKey,
  routeBounds, boundsMeet, routeOverlapConflicts, incompatibleOverlap, trialRouter, portAt, pathCrossesBody, collapse, STUB } from './routing.js';
import { ObstacleIndex, BoxIndex, RouteIndex, crossingVertices, junctionCount, covered, drawnAxis, lineOf } from './route-index.js';

export function textWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    w += ch.charCodeAt(0) > 255 ? 14 : 7.6;
  }
  return w;
}

function measureLines(edges, { geometryOnly = false, independentOnly = false } = {}) {
  const horizontal = [];
  const vertical = [];
  const pathKeys = new Set();
  let bends = 0;
  let shortPorts = 0;
  let rawLength = 0;
  for (const e of edges) {
    const pts = e.points || [];
    const signature = edgeStyleKey(e) + ':' + pts.map((p) => `${Math.round(p[0])},${Math.round(p[1])}`).join(';');
    if (signature && !pathKeys.has(signature)) {
      pathKeys.add(signature);
      bends += Math.max(0, pts.length - 2);
      shortPorts += shortPortDeficit(pts);
      let pathLength = 0;
      for (let i = 0; i < pts.length - 1; i++) pathLength += Math.abs(pts[i + 1][0] - pts[i][0]) + Math.abs(pts[i + 1][1] - pts[i][1]);
      rawLength += pathLength;
    }
    const vertices = geometryOnly ? pts : crossingVertices(pts);
    for (let i = 0; i < vertices.length - 1; i++) {
      const [x1, y1] = vertices[i];
      const [x2, y2] = vertices[i + 1];
      if (Math.abs(y1 - y2) < 0.5) {
        horizontal.push({ y: (y1 + y2) / 2, x1: Math.min(x1, x2), x2: Math.max(x1, x2), edge: e, vertices });
      } else if (Math.abs(x1 - x2) < 0.5) {
        vertical.push({ x: (x1 + x2) / 2, y1: Math.min(y1, y2), y2: Math.max(y1, y2), edge: e, vertices });
      }
    }
  }

  // 共线共享干线只按画面上实际占用的长度计一次。
  const unionLength = (segments, axis, coord) => {
    const byLine = new Map();
    for (const s of segments) {
      const pixel = Math.round(s[axis]);
      const key = edgeStyleKey(s.edge) + ':' + Math.round(pixel / 2) * 2;
      if (!byLine.has(key)) byLine.set(key, []);
      byLine.get(key).push([s[coord[0]], s[coord[1]]]);
    }
    let total = 0;
    for (const list of byLine.values()) {
      list.sort((a, b) => a[0] - b[0]);
      let lo = null;
      let hi = null;
      for (const [a, b] of list) {
        if (lo === null) [lo, hi] = [a, b];
        else if (a <= hi + 1) hi = Math.max(hi, b);
        else {
          total += hi - lo;
          [lo, hi] = [a, b];
        }
      }
      if (lo !== null) total += hi - lo;
    }
    return total;
  };
  const length = unionLength(horizontal, 'y', ['x1', 'x2']) + unionLength(vertical, 'x', ['y1', 'y2']);
  // 汇流候选只比较线长和拐点，无需反复计算全组交叉。
  if (geometryOnly) return { length, bends };

  // 多处调用或反向边可能复用整条折线，其自身的交点不算两条不同线路的交叉。
  const paths = new Map();
  const pathKey = (vertices) => {
    if (!paths.has(vertices)) {
      const forward = vertices.join(';'), reverse = vertices.toReversed().join(';');
      paths.set(vertices, forward < reverse ? forward : reverse);
    }
    return paths.get(vertices);
  };
  const intersections = new Set();
  vertical.sort((a, b) => a.x - b.x);
  for (const h of horizontal) {
    let lo = 0, hi = vertical.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (vertical[mid].x <= h.x1 + 0.5) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < vertical.length && vertical[i].x < h.x2 - 0.5; i++) {
      const v = vertical[i];
      if (h.y <= v.y1 + 0.5 || h.y >= v.y2 - 0.5) continue;
      if (h.edge === v.edge) continue;
      if (independentOnly && (h.edge.from === v.edge.from || h.edge.from === v.edge.to ||
          h.edge.to === v.edge.from || h.edge.to === v.edge.to)) continue;
      if (pathKey(h.vertices) === pathKey(v.vertices)) continue;
      intersections.add(`${v.x.toFixed(6)},${h.y.toFixed(6)}`);
    }
  }
  return { length, rawLength, crossings: intersections.size, bends, shortPorts };
}

export function routeLengthAndCrossings(edges, geometryOnly = false) {
  const lines = measureLines(edges, { geometryOnly });
  if (geometryOnly) return lines;
  const { length: overlapLength, styleLength: styleOverlapLength } = routeOverlapConflicts(edges);
  // length 已按线型取并集，同一根干线上有再多调用也只画一段。
  return { ...lines, sharedLength: Math.max(0, lines.rawLength - lines.length), overlapLength, styleOverlapLength };
}

function scoreMetrics(m) {
  return m.crossings * 40 + m.styleOverlapLength / 20 + m.shortPorts + m.bends * 2 + m.length / 50 + m.rawLength / 200;
}

// 选择节点摆放时保留独立线路的交叉代价。共端点的线路交给局部布线处理，避免为一个可绕开的交点拉长整张图。
export const routeScore = (edges) => scoreMetrics({ ...measureLines(edges, { independentOnly: true }),
  styleOverlapLength: routeOverlapConflicts(edges).length });

/** 统计同层目录与文件框之间的留白，父框的标题和边距不计入。 */
export function directoryWhitespace({ groups, containers }) {
  const siblings = new Map();
  const add = (box, directory) => {
    const parent = box.id.slice(0, Math.max(0, box.id.lastIndexOf('/')));
    if (!siblings.has(parent)) siblings.set(parent, { boxes: [], directory: false });
    const entry = siblings.get(parent);
    entry.boxes.push(box);
    entry.directory ||= directory;
  };
  for (const box of containers) add(box, true);
  for (const box of groups) add(box, false);

  let empty = 0;
  for (const { boxes, directory } of siblings.values()) {
    if (!directory || boxes.length < 2) continue;
    const width = Math.max(...boxes.map((b) => b.x + b.w)) - Math.min(...boxes.map((b) => b.x));
    const height = Math.max(...boxes.map((b) => b.y + b.h)) - Math.min(...boxes.map((b) => b.y));
    const occupied = boxes.reduce((area, b) => area + b.w * b.h, 0);
    empty += Math.max(0, width * height - occupied);
  }
  return empty;
}

/** 一张画面的布线状态：节点、文件框和全部折线的索引。折线只经 move 更换；节点一动就作废，重新建。 */
export class RouteBoard {
  constructor(view, obstacles = new ObstacleIndex(view.nodes)) {
    this.view = view;
    this.obstacles = obstacles;
    this.boxes = new BoxIndex([...(view.groups || []), ...(view.containers || [])]);
    this.routes = new RouteIndex(this.obstacles, { scored: true });
    this.numbers = new Map(view.edges.map((e) => [e, this.routes.add(e)]));
    this.callNodes = callEndpoints(view.edges);
    this.directions = new Map(view.groups?.map((g) => [g.id, g.layoutDirection]));
    this.trials = trialRouter(this.obstacles, this.routes);
  }

  move(edge, points) {
    edge.points = points;
    this.routes.replace(this.numbers.get(edge), points);
  }

  /** 这条边（或它的另一条走法）压住其他样式的线的总长；按各线左端的次序累加，与整图统计一致。 */
  conflict(edge, points = edge.points) {
    const { routes } = this, self = this.numbers.get(edge), found = routes.foreign(points, routes.routes[self].style, self);
    if (!found.length) return 0;
    const left = routeBounds(points).minX, trial = { ...edge, points };
    const before = (o) => routes.routes[o].bounds.minX - left || o - self;
    return found.sort((o, p) => routes.routes[o].bounds.minX - routes.routes[p].bounds.minX || o - p)
      .reduce((sum, o) => sum + (before(o) < 0 ? incompatibleOverlap(routes.routes[o].edge, trial) : incompatibleOverlap(trial, routes.routes[o].edge)), 0);
  }

  /** 首选的出入面；没有语义流向时看两框的相对位置 */
  faces(edge, a, b) {
    return semanticFaces(edge, a, b, this.view.layoutDirection, this.callNodes, this.directions) || nearFacing(a, b);
  }
}

/** 保留同线型的公共干线，处理不同线型相互遮盖及跨区绕行，只改动 subset。 */
export function improveEdgeRoutes(view, subset, simplify = () => true, crossingPass = false, board = null) {
  if (!subset.length) return;
  board ||= new RouteBoard(view);
  const { obstacles, routes, numbers } = board;
  if (crossingPass) {
    subset = subset.filter((e) => routes.hasJunction(numbers.get(e)));
    if (!subset.length) return;
  }
  const detour = (e) => {
    const p = e.points;
    let length = 0;
    for (let i = 1; i < p.length; i++) length += Math.abs(p[i][0] - p[i - 1][0]) + Math.abs(p[i][1] - p[i - 1][1]);
    return length - Math.abs(p.at(-1)[0] - p[0][0]) - Math.abs(p.at(-1)[1] - p[0][1]);
  };
  const conflicts = routeOverlapConflicts(view.edges, { routes }), { byEdge } = conflicts;
  /** 出入面背离首选面的代价；钉住的面不计 */
  const facePenalty = (e) => {
    const a = obstacles.get(e.from), b = obstacles.get(e.to), roles = board.faces(e, a, b);
    if (!roles) return () => 0;
    const weight = nearFacing(a, b) ? 16 : 24, side = (node, [x, y]) => nearestSide(node, { x, y });
    return (from, to) => weight * (Number(!e.fromSide && side(a, from) !== roles[0]) + Number(!e.toSide && side(b, to) !== roles[1]));
  };
  const ranked = subset.filter((e) => !e.custom && e.from !== e.to && e.points?.length >= 2 &&
      ((!e.fromSide && !e.toSide) || byEdge.has(e) || e.blocked))
    .map((edge) => ({ edge, overlap: byEdge.get(edge) || 0, detour: detour(edge) }))
    .filter(({ edge, overlap, detour }) => edge.blocked || overlap || (edge.points.length > 2 &&
      (crossingPass || facePenalty(edge)(edge.points[0], edge.points.at(-1)) || shortPortDeficit(edge.points) ||
        (simplify(edge) && (detour > 0.5 || edge.points.length > 4)))))
    .sort((a, b) => b.overlap - a.overlap || b.detour - a.detour);
  const polish = new FacePolish(board, conflicts.pairs, crossingPass, facePenalty);
  for (const { edge } of ranked) polish.run(edge);
}

const SKIP = 1e-4; // 下界比当前最好的分数还高出这么多，才放心不试；取整误差远小于它

/** 逐条试着换出入面。只换一条线，分数差只看它自己带来的部分，其余折线之间的分数不变。 */
class FacePolish {
  constructor(board, pairs, crossingPass, facePenalty) {
    Object.assign(this, { board, crossingPass, facePenalty });
    this.clashes = pairs; // 当前互相遮盖的异样式折线
  }

  run(edge) {
    const { board, crossingPass } = this, { obstacles, routes, view } = board;
    this.edge = edge;
    this.self = board.numbers.get(edge);
    this.style = routes.routes[this.self].style;
    this.penalty = this.facePenalty(edge);
    const a = this.a = obstacles.get(edge.from), b = this.b = obstacles.get(edge.to);
    const right = b.x + b.w / 2 >= a.x + a.w / 2, below = b.y + b.h / 2 >= a.y + a.h / 2;
    const horizontal = [right ? 'right' : 'left', right ? 'left' : 'right'];
    const vertical = [below ? 'bottom' : 'top', below ? 'top' : 'bottom'];
    const faces = crossingPass
      ? [...horizontal, ...vertical].flatMap((from) => [...horizontal, ...vertical].map((to) => [from, to]))
      : [[vertical[0], horizontal[1]], [horizontal[0], vertical[1]], vertical, horizontal];
    const pairs = [...new Map(faces.map(([from, to]) => [edge.fromSide || from, edge.toSide || to]).map((pair) => [pair.join('/'), pair])).values()];
    // 压住了异样式的线时，要放在同一批邻近边里比较遮盖总长，每个面都得试完
    let chosen = edge.blocked || routes.foreign(edge.points, this.style, this.self).length ? undefined : this.pick(pairs);
    if (chosen === undefined) chosen = this.pickAmongAll(pairs);
    if (!chosen) return;
    if (edge.blocked) edge.blocked = false;
    board.move(edge, chosen);
    this.clashes = this.clashes.filter((pair) => !pair.includes(this.self));
    for (const o of routes.foreign(chosen, this.style, this.self)) {
      const pair = this.self < o ? [this.self, o] : [o, this.self];
      if (incompatibleOverlap(view.edges[pair[0]], view.edges[pair[1]])) this.clashes.push(pair);
    }
  }

  /** 折线不能走出画面，也不能穿过无关的文件框 */
  allowed({ e, points }) {
    const { view, boxes } = this.board;
    return !e.blocked && !points.some(([x, y], i) => (i && Math.abs(x - points[i - 1][0]) > 1e-6 && Math.abs(y - points[i - 1][1]) > 1e-6) ||
      (view.width != null && (x < 0 || x > view.width)) || (view.height != null && (y < 0 || y > view.height))) &&
      !boxes.crossed(points, this.a.group, this.b.group);
  }

  /** 折弯、线长和过短引出线的代价；与已有折线完全重复时不计。 */
  ownCost(points) {
    const { routes } = this.board;
    return routes.repeats(points, this.style, this.self) ? 0 : shortPortDeficit(points) + (points.length - 2) * 2 + pathLength(points) / 200;
  }

  /**
   * 选出分数更低的折线，没有就返回 null。先算便宜的下界，不可能更好的面不布线、不计分；
   * 需要网格寻路的面放到最后，那时可比的分数已经压低。
   * 恰好贴着比较范围边界、取舍依赖其余候选位置时返回 undefined，改由 pickAmongAll 判断。
   */
  pick(pairs) {
    const { board, edge, self, style, crossingPass } = this, { routes, trials } = board, home = routes.routes[self];
    let uncertain = false;
    const spread = (track, points) => {
      const box = routeBounds(points);
      return routes.spread(track, style, self, RouteIndex.JUNCTION, (o) => {
        const { bounds } = routes.routes[o], inside = boundsMeet(home.bounds, bounds, 1) || boundsMeet(box, bounds, 1);
        uncertain ||= !inside;
        return inside;
      }) / 50;
    };
    const crossings = routes.newJunctions(home.track, self), limit = crossingPass ? crossings - 1 : crossings;
    if (limit < 0) return null;
    const current = crossings * 40 + this.ownCost(edge.points) + spread(home.track, edge.points) + this.penalty(edge.points[0], edge.points.at(-1));
    let low = current;
    const results = [], maze = [];
    const consider = (trial, order, penalty) => {
      const { points } = trial;
      let score = penalty + this.ownCost(points);
      if (score >= low + SKIP || !this.allowed(trial)) return;
      if (routes.foreign(points, style, self).length) {
        const overlap = this.styleOverlap(points, () => false);
        if (overlap > 1e-6) return;
        uncertain ||= overlap > 0;
      }
      const track = crossingVertices(points), count = routes.newJunctions(track, self, limit);
      score += count * 40;
      if (count > limit || score >= low + SKIP) return;
      score += spread(track, points);
      low = Math.min(low, score);
      results.push({ points, order, score });
    };
    pairs.forEach(([from, to], order) => {
      const ports = [portAt(this.a, from), portAt(this.b, to)], [[x0, y0], [x1, y1]] = ports, penalty = this.penalty(...ports);
      const floor = penalty + (routes.sharesEnds(ports, style, self) ? 0 : (x0 !== x1 && y0 !== y1 ? 2 : 0) + (Math.abs(x0 - x1) + Math.abs(y0 - y1)) / 200);
      if (floor >= low + SKIP) return;
      const trial = trials.draft(edge, self, from, to);
      if (trial.points) consider(trial, order, penalty);
      else maze.push({ trial, order, penalty, floor });
    });
    for (const { trial, order, penalty, floor } of maze) {
      if (floor < low + SKIP && trials.search(trial).points) consider(trial, order, penalty);
    }
    if (uncertain) return undefined;
    // 坐标变换会带来浮点尾差；等价路径保留原线，避免 GUI 与离线拖动选出不同连接面。
    let best = current, chosen = null;
    for (const { points, score } of results.sort((p, q) => p.order - q.order)) {
      if (score < best - 1e-6) { best = score; chosen = points; }
    }
    return chosen;
  }

  /** 每个面都布好线，放在同一批邻近边里比较；不同线型的遮盖优先解决。 */
  pickAmongAll(pairs) {
    const { board, edge, self } = this, { trials } = board;
    const candidates = pairs.map(([from, to]) => {
      const trial = trials.draft(edge, self, from, to);
      return trial.points ? trial : trials.search(trial);
    }).filter((trial) => this.allowed(trial)).map((trial) => trial.points);
    if (!candidates.length) return null;
    // 比较原线与全部候选附近的同一批边，远处边对分差的贡献为零。
    const boxes = [edge.points, ...candidates].map(routeBounds);
    const near = (o) => boxes.some((box) => boundsMeet(box, board.routes.routes[o].bounds, 1));
    const current = this.measure(edge.points, near);
    let best = current.score, bestOverlap = current.overlap, chosen = null, { blocked } = edge;
    for (const points of candidates) {
      const next = this.measure(points, near);
      if (this.crossingPass && next.crossings >= current.crossings) continue;
      const fewerConflicts = next.overlap < current.overlap - 0.5;
      if (next.overlap > bestOverlap || (!fewerConflicts && next.crossings > current.crossings)) continue;
      if (blocked || next.overlap < bestOverlap || next.score < best - 1e-6) {
        chosen = points;
        blocked = false;
        best = next.score;
        bestOverlap = next.overlap;
      }
    }
    return chosen;
  }

  /** 这条折线相对其余折线增加的分数；与 routeScore 同一口径。 */
  measure(points, near) {
    const { routes } = this.board, { style, self } = this, track = crossingVertices(points);
    const crossings = routes.newJunctions(track, self), overlap = this.styleOverlap(points, near);
    return { crossings, overlap, score: crossings * 40 + overlap / 20 + this.ownCost(points) +
      routes.spread(track, style, self, RouteIndex.JUNCTION, near) / 50 + this.penalty(points[0], points.at(-1)) };
  }

  /** 比较范围内异样式互相遮盖的总长。累加次序按折线左端排列，取整误差才与整图统计一致。 */
  styleOverlap(points, near) {
    const { routes, view } = this.board, { self, edge } = this;
    const own = routes.foreign(points, this.style, self);
    const pairs = this.clashes.filter(([i, j]) => i !== self && j !== self && near(i) && near(j));
    if (!own.length && !pairs.length) return 0;
    const trial = { ...edge, points }, left = routeBounds(points).minX;
    const item = (o) => o === self ? { e: trial, left, order: Infinity } : { e: view.edges[o], left: routes.routes[o].bounds.minX, order: o };
    const before = (p, q) => p.left - q.left || p.order - q.order;
    return [...pairs, ...own.map((o) => [self, o])].map(([i, j]) => [item(i), item(j)].sort(before))
      .sort((p, q) => before(p[0], q[0]) || before(p[1], q[1]))
      .reduce((sum, [p, q]) => sum + incompatibleOverlap(p.e, q.e), 0);
  }
}

const pathLength = (points) => {
  let length = 0;
  for (let i = 1; i < points.length; i++) length = length + Math.abs(points[i][0] - points[i - 1][0]) + Math.abs(points[i][1] - points[i - 1][1]);
  return length;
};

function samePoint(a, b) {
  const dx = Math.abs(a[0] - b[0]), dy = Math.abs(a[1] - b[1]);
  return dx + dy < 0.5 || (dx < 0.5 && dy < 0.5 && Math.hypot(dx, dy) < 0.5);
}
const segmentAxis = (a, b) => Math.abs(a[1] - b[1]) < 1e-6 ? 0 : Math.abs(a[0] - b[0]) < 1e-6 ? 1 : -1;

// 短交叠也可接入同一走廊，前提是吸附后的折点接上同向的垂直分支。
function joinsBranch(q, j, p, i, axis, coord) {
  const sameDirection = (q[j + 1][axis] - q[j][axis]) * (p[i + 1][axis] - p[i][axis]) > 0;
  return [0, 1].some((end) => {
    const donorEnd = sameDirection ? end : 1 - end;
    const branch = p[i + (donorEnd ? 2 : -1)];
    return branch && Math.abs(q[j + end][axis] - p[i + donorEnd][axis]) < 0.5 &&
      Math.abs(branch[axis] - p[i + donorEnd][axis]) < 0.5 &&
      (q[j + (end ? 2 : -1)][1 - axis] - coord) * (branch[1 - axis] - coord) > 0;
  });
}

// 两条线求并集的工作区：线段的线槽、下界、上界
const LINE = new Float64Array(256), LOW = new Float64Array(256), HIGH = new Float64Array(256), PICK = new Int32Array(256);

/** drawnCost([A, B])，累加次序和取整误差都与它一致，只是不分配内存。 */
function pairCost(A, B) {
  if (A.length + B.length > 256) return drawnCost([A, B]);
  let bends = Math.max(0, A.length - 2), length = 0;
  if (!roundedAlike(A, B)) bends += Math.max(0, B.length - 2);
  for (let axis = 0; axis < 2; axis++) {
    let n = 0, total = 0;
    for (let k = 0; k < 2; k++) {
      const points = k ? B : A;
      for (let i = 1; i < points.length; i++) {
        const p = points[i - 1], q = points[i];
        if (drawnAxis(p, q) !== axis) continue;
        const u = p[axis], v = q[axis];
        LINE[n] = lineOf((p[1 - axis] + q[1 - axis]) / 2);
        LOW[n] = u < v ? u : v;
        HIGH[n] = u < v ? v : u;
        n++;
      }
    }
    // 线槽按首次出现的次序处理，槽内按下界升序
    for (let i = 0; i < n; i++) {
      const line = LINE[i];
      if (line !== line) continue; // 已并入前面的线槽
      let m = 0;
      for (let j = i; j < n; j++) if (LINE[j] === line) {
        LINE[j] = NaN;
        let z = m++;
        for (; z > 0 && LOW[PICK[z - 1]] > LOW[j]; z--) PICK[z] = PICK[z - 1];
        PICK[z] = j;
      }
      let lo = LOW[PICK[0]], hi = HIGH[PICK[0]];
      for (let j = 1; j < m; j++) {
        const a = LOW[PICK[j]], b = HIGH[PICK[j]];
        if (a <= hi + 1) hi = Math.max(hi, b);
        else {
          total += hi - lo;
          lo = a;
          hi = b;
        }
      }
      total += hi - lo;
    }
    length += total;
  }
  return length + STUB * bends;
}

/** 几条同样式折线一起画出来的代价：画面占线 + 每弯 STUB。累加次序固定，差值里的浮点尾数才可重现。 */
function drawnCost(paths) {
  let bends = 0, length = 0;
  for (let i = 0; i < paths.length; i++) {
    if (paths[i].length > 2 && !paths.slice(0, i).some((other) => roundedAlike(other, paths[i]))) bends += paths[i].length - 2;
  }
  for (const axis of [0, 1]) {
    const lines = new Map();
    for (const points of paths) for (let i = 1; i < points.length; i++) {
      const p = points[i - 1], q = points[i];
      if (drawnAxis(p, q) !== axis) continue;
      const line = lineOf((p[1 - axis] + q[1 - axis]) / 2), span = p[axis] < q[axis] ? [p[axis], q[axis]] : [q[axis], p[axis]];
      if (lines.has(line)) lines.get(line).push(span);
      else lines.set(line, [span]);
    }
    let total = 0;
    for (const spans of lines.values()) total = covered(spans, total);
    length += total;
  }
  return length + STUB * bends;
}

function roundedAlike(A, B) {
  if (A.length !== B.length) return false;
  for (let i = 0; i < A.length; i++) {
    if (Math.round(A[i][0]) !== Math.round(B[i][0]) || Math.round(A[i][1]) !== Math.round(B[i][1])) return false;
  }
  return true;
}

/** 汇合同端点分支，消除容器壁冗余折返，并吸附同样式的平行走廊。 */
export function mergeSharedRoutes(view, subset = view.edges, board = null) {
  if (subset.length) new TrunkMerge(view, subset, board || new RouteBoard(view)).run();
}

const NOISE = 1e-6; // 两个代价相差不足这么多时，先后由累加的尾数决定，要按原次序重算

/** 汇流的三步：拉直多余的折弯，借同端点的邻线走公共段，把中段吸附到附近的走廊。 */
class TrunkMerge {
  constructor(view, subset, board) {
    this.view = view;
    this.board = board;
    this.affected = new Set(subset);
    this.automatic = view.edges.filter((e) => !e.custom && !e.fromSide && !e.toSide && e.from !== e.to && e.points?.length >= 2);
  }

  run() {
    for (const edge of this.automatic) if (this.affected.has(edge) && edge.points.length > 2) this.straighten(edge);
    for (const role of ['from', 'to']) this.joinTrunks(role);
    this.snapCorridors();
  }

  /** 之后的判断都针对这一条边 */
  focus(edge) {
    const { obstacles, routes, numbers } = this.board;
    this.edge = edge;
    this.self = numbers.get(edge);
    this.style = routes.routes[this.self].style;
    this.a = obstacles.get(edge.from);
    this.b = obstacles.get(edge.to);
    this.rest();
  }

  /** 折线换过之后，与旧折线有关的比较基准作废 */
  rest() {
    this.deficit = shortPortDeficit(this.edge.points);
    this.before = null;
    this.contacts = new Map();
  }

  move(points) {
    this.board.move(this.edge, points);
    this.rest();
  }

  styleOf(edge) { return this.board.routes.routes[this.board.numbers.get(edge)].style; }

  /** 不缩短引出线、不穿框、不撞节点，也不与其他样式的线新增重叠或交点 */
  allows(points) {
    const { obstacles, boxes } = this.board, { edge, a, b } = this;
    return shortPortDeficit(points) <= this.deficit && !boxes.crossed(points, a?.group, b?.group) &&
      !obstacles.pathBlocked(points, obstacles.number(edge.from), obstacles.number(edge.to)) &&
      !pathCrossesBody(points, a) && !pathCrossesBody(points, b) && !this.addsConflict(points);
  }

  addsConflict(points) {
    const { routes } = this.board, { edge, contacts } = this;
    if (!routes.hasForeign(this.style)) return false;
    const relation = (path, o) => {
      const other = this.view.edges[o], candidate = { ...edge, points: path };
      const pair = routeBounds(path).minX <= routes.routes[o].bounds.minX ? [candidate, other] : [other, candidate];
      return { overlap: incompatibleOverlap(...pair), crossings: junctionCount(crossingVertices(path), routes.routes[o].track) };
    };
    return routes.foreignContacts(points, crossingVertices(points), this.style, this.self).some((o) => {
      const now = relation(points, o);
      if (!now.overlap && !now.crossings) return false;
      if (!contacts.has(o)) contacts.set(o, relation(edge.points, o));
      const old = contacts.get(o);
      return now.overlap > old.overlap + 1e-6 || now.crossings > old.crossings;
    });
  }

  /** 以其余折线为底，画上这条折线多出的占线和折弯；member 限定只拿其中一部分折线作底。 */
  drawnBy(points, member = null) {
    const { routes } = this.board, { style, self } = this;
    return routes.spread(points, style, self, RouteIndex.DRAWN, null, member) +
      (routes.repeats(points, style, self, member) ? 0 : STUB * (points.length - 2));
  }

  /** 换线后画面占线的变化，按整组求和的次序累加。只有这条线的两条路径附近有差别。 */
  exactDelta(points) {
    const { routes } = this.board, { edge, self } = this, { style, bounds } = routes.routes[self], after = routeBounds(points);
    const nearby = routes.routes.filter((r, o) => r.style === style && o !== self && (boundsMeet(r.bounds, bounds, 4) || boundsMeet(r.bounds, after, 4))).map((r) => r.points);
    return drawnCost([...nearby, points]) - drawnCost([...nearby, edge.points]);
  }

  // ---- 拉直 ----

  /** 消除 ELK 跨容器边界产生的阶梯折弯与 U 型回头弯。 */
  straighten(edge) {
    this.focus(edge);
    const direct = straightConnection(edge, this.a, this.b);
    if (direct && this.allows(direct.points)) return this.move(direct.points);
    for (let next; (next = this.straightened());) this.move(next);
  }

  /** 去掉一处折弯后的折线；没有可行的就返回 null。 */
  straightened() {
    const { points } = this.edge, length = pathLength(points);
    for (let i = 0; i <= points.length - 4; i++) {
      const a = points[i], b = points[i + 1], c = points[i + 2], d = points[i + 3];
      const h1 = Math.abs(a[1] - b[1]) < 0.5, h2 = Math.abs(b[1] - c[1]) < 0.5, h3 = Math.abs(c[1] - d[1]) < 0.5;
      if (h1 !== h3 || h1 === h2) continue;
      const corners = [];
      if (i + 3 < points.length - 1) corners.push(h1 ? [d[0], a[1]] : [a[0], d[1]]);
      if (i > 0) corners.push(h1 ? [a[0], d[1]] : [d[0], a[1]]);
      for (const corner of corners) {
        const next = collapse([...points.slice(0, i + 1), corner, ...points.slice(i + 3)]);
        if (next.length < points.length && next.length > 1 && sameEnds(next, points) && isOrthogonal(next) &&
            pathLength(next) <= length + 0.5 && this.allows(next)) return next;
      }
    }
    return null;
  }

  // ---- 借邻线走公共段 ----

  joinTrunks(role) {
    const groups = groupBy(this.automatic, (e) => e[role] + '|' + this.styleOf(e));
    for (const edges of groups.values()) {
      if (edges.length < 2 || !edges.some((e) => this.affected.has(e))) continue;
      const members = new Set(edges.map((e) => this.board.numbers.get(e))), inGroup = (o) => members.has(o);
      for (const edge of edges.filter((e) => this.affected.has(e) && e.points.length > 2).sort((a, b) => b.points.length - a.points.length)) {
        this.focus(edge);
        const best = this.joinDonor(edges, role === 'from');
        if (!best) continue;
        // 同目标汇流也不能拆散其他同源组已有的干线。
        const local = this.drawnBy(best, inGroup) - this.drawnBy(edge.points, inGroup), paths = (e) => e.points;
        if (Math.abs(local + 0.5) < NOISE
          ? drawnCost(edges.map((e) => e === edge ? best : e.points)) >= drawnCost(edges.map(paths)) - 0.5 : local >= -0.5) continue;
        const delta = this.drawnBy(best) - this.drawnBy(edge.points);
        if ((Math.abs(delta + 0.5) < NOISE ? this.exactDelta(best) : delta) < -0.5) this.move(best);
      }
    }
  }

  /** 沿同组其他边的前半段走、再接回自己的后半段，取省得最多的一条。 */
  joinDonor(edges, forward) {
    const { edge, a, b, board } = this, orient = (points) => forward ? points : points.slice().reverse();
    // 从共用的一端看过去的折线；换线之前可以反复用
    const seen = (e) => {
      const route = board.routes.routes[board.numbers.get(e)], cache = route.oriented ||= [null, null];
      return cache[Number(forward)] ||= new OrientedRoute(orient(e.points));
    };
    const own = seen(edge), q = own.points;
    const roles = semanticFaces(edge, a, b, this.view.layoutDirection, board.callNodes, board.directions);
    const keepPort = roles && nearestSide(forward ? a : b, { x: q[0][0], y: q[0][1] }) === roles[forward ? 0 : 1];
    const estimate = new SavingEstimate(own), { length } = own;
    let best = null, gain = 0;
    for (const donor of this.nearestDonors(edges, forward)) {
      const other = seen(donor), p = other.points;
      if ((keepPort && !samePoint(p[0], q[0])) || estimate.against(other) <= gain + 0.5) continue;
      let before = null;
      for (let i = 1; i < p.length; i++) for (let j = 1; j < q.length; j++) {
        const ph = Math.abs(p[i][1] - p[i - 1][1]) < 0.5, qh = Math.abs(q[j][1] - q[j - 1][1]) < 0.5;
        if (ph === qh) continue;
        const x = ph ? q[j][0] : p[i][0], y = ph ? p[i][1] : q[j][1];
        // 允许延伸共用通道，但接入点必须落在原分支上。
        if (!within(x, q[j - 1][0], q[j][0]) || !within(y, q[j - 1][1], q[j][1]) || !estimate.promising(i, j, x, y, gain)) continue;
        const points = orient(collapse([...p.slice(0, i), [x, y], ...q.slice(j)]));
        before ??= pairCost(donor.points, edge.points);
        const next = before - pairCost(donor.points, points);
        // 简洁分支增加折弯时，只有实际省下足够长的公共走廊才值得接入。
        const addedBends = Math.max(0, points.length - q.length);
        if (next <= Math.max(gain + 0.5, STUB * 2 * addedBends) || pathLength(points) > length + Math.max(96, next * 1.25) ||
            !this.allows(points)) continue;
        best = points;
        gain = next;
      }
    }
    return best;
  }

  /** 另一端离得最近的至多 20 条边，等距时按组内次序。只比较邻近的分支，避免大扇出全组两两枚举。 */
  nearestDonors(edges, forward) {
    const end = (e) => forward ? e.points[e.points.length - 1] : e.points[0], [x, y] = end(this.edge);
    const near = [];
    for (const e of edges) {
      if (e === this.edge) continue;
      const p = end(e), d = Math.abs(p[0] - x) + Math.abs(p[1] - y);
      if (near.length === 20 && d >= near[19].d) continue;
      if (near.length === 20) near.pop();
      let i = near.length;
      near.push(null);
      for (; i > 0 && near[i - 1].d > d; i--) near[i] = near[i - 1];
      near[i] = { e, d };
    }
    return near.map(({ e }) => e);
  }

  // ---- 吸附到平行走廊 ----

  snapCorridors() {
    const bent = this.automatic.filter((e) => e.points.length > 2);
    this.corridors = new Set(bent.map((e) => this.board.numbers.get(e)));
    const queue = [...groupBy(bent, (e) => this.styleOf(e)).values()].flat().filter((e) => this.affected.has(e));
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (const edge of queue) {
        if (edge.points.length < 4) continue;
        this.focus(edge);
        // 逐段尝试吸附到平行主干走廊，使一条边的水平段和垂直段都能分别并入对应干线。
        for (let j = 1; j <= edge.points.length - 3; j++) {
          const best = this.snapSegment(j);
          if (!best) continue;
          if (best.length < edge.points.length) j = Math.max(0, j - 1);
          this.move(best);
          changed = true;
        }
      }
      if (!changed) break;
    }
  }

  /** 第 j 段附近可吸附的走廊：有足够长的并行段，或端口折点、分支正好接得上。 */
  corridorsNear(j, axis) {
    const { edge, self, style, corridors, view } = this, { routes } = this.board, { at: AT, lo: LO, hi: HI } = routes;
    const q = edge.points, normal = 1 - axis, at = q[j][normal], atPort = j === 1 || j === q.length - 3;
    const lo = Math.min(q[j][axis], q[j + 1][axis]), hi = Math.max(q[j][axis], q[j + 1][axis]);
    return routes.parallels(axis, at, 96, style, self, (k, o, i) => {
      const coord = AT[k], distance = Math.abs(coord - at), overlap = Math.min(hi, HI[k]) - Math.max(lo, LO[k]);
      if (distance <= 0.5 || (overlap < 16 && !atPort && Math.abs(lo - LO[k]) >= 0.5 && Math.abs(hi - HI[k]) >= 0.5) || !corridors.has(o)) return null;
      const donor = view.edges[o], p = donor.points, related = donor.from === edge.from || donor.to === edge.to;
      if (distance > (related ? 96 : 36) || p.length < 3) return null;
      const portBend = p.length >= 4 && ((j === 1 && i === 1 && samePoint(q[0], p[0])) ||
        (j === q.length - 3 && i === p.length - 3 && samePoint(q.at(-1), p.at(-1))));
      return overlap >= 16 || portBend || joinsBranch(q, j, p, i, axis, coord) ? { coord, related } : null;
    });
  }

  /** 把第 j 段平移到附近某条同样式走廊上，取画面占线减少最多的一处。 */
  snapSegment(j) {
    const q = this.edge.points, axis = segmentAxis(q[j], q[j + 1]);
    if (axis < 0) return null;
    // 平移最多并掉四个折点，剩下的折弯照付（除非能与另一条重复调用完全重合）；自己独占的部分已经很少时不会再有收益
    const { routes } = this.board, floor = routes.sharesEnds(q, this.style, this.self) ? 0 : STUB * Math.max(0, q.length - 6);
    this.before ??= this.drawnBy(q);
    if (this.before - floor <= 0.5 - NOISE) return null;
    const targets = this.corridorsNear(j, axis), tried = new Set(), length = pathLength(q);
    let best = null, bestDelta = Infinity, bestExact = null;
    for (const { coord, related } of targets) {
      if (tried.has(coord)) continue;
      tried.add(coord);
      const shifted = q.slice();
      shifted[j] = axis ? [coord, q[j][1]] : [q[j][0], coord];
      shifted[j + 1] = axis ? [coord, q[j + 1][1]] : [q[j + 1][0], coord];
      const points = collapse(shifted);
      if (points.length < 2 || (!related && pathLength(points) > length + 16)) continue;
      const delta = this.drawnBy(points) - this.before, tied = Math.abs(delta + 0.5) < NOISE || Math.abs(delta - bestDelta) < NOISE;
      if (!tied && !(delta < -0.5 && delta < bestDelta)) continue;
      if (!sameEnds(points, q) || !isOrthogonal(points) || !this.allows(points)) continue;
      const exact = tied ? this.exactDelta(points) : null;
      if (tied) {
        if (best) bestExact ??= this.exactDelta(best);
        if (!(exact < -0.5 && exact < (best ? bestExact : Infinity))) continue;
      }
      best = points;
      bestDelta = delta;
      bestExact = exact;
    }
    return best;
  }
}

function groupBy(edges, keyOf) {
  const groups = new Map();
  for (const e of edges) {
    const key = keyOf(e);
    if (groups.has(key)) groups.get(key).push(e);
    else groups.set(key, [e]);
  }
  return groups;
}

const within = (v, a, b) => v >= Math.min(a, b) - 1e-6 && v <= Math.max(a, b) + 1e-6;
const sameEnds = (A, B) => samePoint(A[0], B[0]) && samePoint(A.at(-1), B.at(-1));
const isOrthogonal = (points) => points.every((p, i) => !i || segmentAxis(points[i - 1], p) >= 0);

/** 从一端看过去的折线：各段的方向、线槽和范围，以及从每个折点走到底还有多长 */
class OrientedRoute {
  constructor(points) {
    this.points = points;
    this.runs = straightRuns(points);
    this.after = new Array(points.length).fill(0);
    for (let k = points.length - 2; k >= 0; k--) {
      this.after[k] = this.after[k + 1] + Math.abs(points[k + 1][0] - points[k][0]) + Math.abs(points[k + 1][1] - points[k][1]);
    }
    this.length = pathLength(points);
  }
}

/**
 * 估计一条折线改走邻线前半段后最多省多少，只用几次加减，偏大不偏小；
 * 估计都不够的接入点不必真去拼折线求并集。折线自身有共线的段时估计不成立，一律放行。
 */
class SavingEstimate {
  constructor(own) {
    this.own = own;
    this.shared = new Array(own.points.length).fill(0); // 各段与邻线重合的长度
    this.fresh = new Array(own.points.length).fill(0); // 从第 j 个折点走到底，邻线没有画到的长度
  }

  /** 换成与 p 汇合，返回最多省多少：邻线没有画到的部分加上全部折弯 */
  against(donor) {
    const { shared, fresh } = this, { points: q, runs, after } = this.own, { points: p, runs: other } = donor;
    this.donor = donor;
    if (!runs || !other) return this.most = Infinity;
    // 终点也相同时，汇合后可能与邻线整条重合，那时折弯只计一次
    const s = q[q.length - 1], t = p[p.length - 1];
    this.repeat = Math.round(s[0]) === Math.round(t[0]) && Math.round(s[1]) === Math.round(t[1]);
    // 共线的多余折点会被并掉；它们之间的缝也让重合长度略有出入
    this.spare = runs.spare + other.spare;
    for (let k = runs.length - 1; k >= 0; k--) {
      const s = runs[k];
      shared[k] = 0;
      for (const t of other) if (t.axis === s.axis && t.line === s.line) {
        // 隔着不足 1px 的缝也算连着，缝要一起画上
        const overlap = Math.min(s.hi, t.hi) - Math.max(s.lo, t.lo);
        if (overlap >= -1) shared[k] += overlap;
      }
      fresh[k] = fresh[k + 1] + (after[k] - after[k + 1]) - shared[k];
    }
    return this.most = fresh[0] + STUB * (q.length - 2) + 2 * this.spare + NOISE;
  }

  /** 沿 p 走到第 i 段、在 (x, y) 处接回第 j 段：新增部分照画、折弯照付之后还可能省够 */
  promising(i, j, x, y, gain) {
    if (this.most === Infinity) return true;
    const { shared, fresh } = this, { points: q, runs, after, length } = this.own, { points: p, runs: other, after: ahead } = this.donor;
    const atEnd = j === q.length - 1;
    const onBend = x === q[j][0] && y === q[j][1], onStart = x === p[i - 1][0] && y === p[i - 1][1];
    let drawn = 0, bends = i + q.length - j - 1 - this.spare; // 还要新画的长度（至少）和折弯
    if (onBend && !atEnd) {
      // 接入点落在折点上，前后两段连成一条直线：邻线这一段够不着的才要新画
      if (q[j + 1][0] === p[i - 1][0] && q[j + 1][1] === p[i - 1][1]) return true;
      drawn = fresh[j + 1] + outreach(q[j + 1][0], q[j + 1][1], p[i - 1], p[i]);
      bends -= 2;
    } else if (onStart && i > 1) {
      if (q[j][0] === p[i - 2][0] && q[j][1] === p[i - 2][1]) return true;
      drawn = fresh[j] + outreach(q[j][0], q[j][1], p[i - 2], p[i - 1]);
      bends -= 2;
    } else {
      if (onBend || onStart) bends--;
      drawn = fresh[j] + Math.max(0, Math.abs(x - q[j][0]) + Math.abs(y - q[j][1]) - Math.max(0, shared[j - 1]));
      // 沿邻线这一段的延长线走到接入点；末段若又回到这条直线上，延长部分可能已经画过
      const line = other[i - 1];
      let returns = false;
      for (let k = j; k < runs.length; k++) returns ||= runs[k].axis === line.axis && runs[k].line === line.line;
      if (!returns) drawn += outreach(x, y, p[i - 1], p[i]);
    }
    const saving = this.most - drawn - (this.repeat ? 0 : STUB * Math.max(0, bends));
    if (saving <= Math.max(gain + 0.5, STUB * 2 * (i - j - 1 - this.spare))) return false;
    if (onBend || onStart || this.spare) return true;
    const walked = ahead[0] - ahead[i - 1] + Math.abs(x - p[i - 1][0]) + Math.abs(y - p[i - 1][1]) + Math.abs(x - q[j][0]) + Math.abs(y - q[j][1]) + after[j];
    return walked <= length + Math.max(96, saving * 1.25) + NOISE;
  }
}

/** 点 (x, y) 与线段 ab 在同一直线上时，它超出线段的距离 */
const outreach = (x, y, a, b) => Math.max(0, Math.min(a[0], b[0]) - x, x - Math.max(a[0], b[0])) +
  Math.max(0, Math.min(a[1], b[1]) - y, y - Math.max(a[1], b[1]));

/** 折线各段的方向、线槽和范围，spare 是同向相接的多余折点数；有别的两段落在同一线槽时返回 null */
function straightRuns(points) {
  const runs = [];
  runs.spare = 0;
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1], q = points[i], axis = drawnAxis(p, q);
    if (axis < 0) return null;
    const line = lineOf((p[1 - axis] + q[1 - axis]) / 2), run = { axis, line, lo: Math.min(p[axis], q[axis]), hi: Math.max(p[axis], q[axis]), sign: Math.sign(q[axis] - p[axis]) };
    for (let k = 0; k < runs.length; k++) {
      if (runs[k].axis !== axis || (runs[k].line !== line && k < i - 2)) continue;
      if (k < i - 2 || runs[k].line !== line || runs[k].sign !== run.sign) return null;
      runs.spare++;
    }
    runs.push(run);
  }
  return runs;
}
