/**
 * 逐条择优的布线（服务端 / 浏览器共享，无平台依赖）
 *
 * 其余折线不动时，给一条边找画面上最划算的走法；把每条边依次这样换一遍，就是整图布线、整理、补线和拖动后的修整。
 * 汇流、避让、换面都不是单独的步骤：沿着同样式的线走更便宜，穿过别的线、压住标题、多拐弯和背离首选面都要加价。
 */
import { callEndpoints, isCall, semanticFaces, nearFacing, straightConnection, shortPortDeficit, nearestSide, edgeStyleKey, STUB,
  pathLength, routeBounds, boundsMeet, incompatibleOverlap, routeEdges, followEnds, fairRoute } from './routing.js';
import { ObstacleIndex, BoxIndex, TitleIndex, Worlds, RouteIndex, crossingVertices } from './route-index.js';
import { textWidth } from './layout-metrics.js';

const EVEN = 1e-6; // 两个分数相差不足这么多就算一样好，取整误差远小于它
const POINT = 40; // 1 分折合多少像素：从未画过的线每像素占 1/50 + 1/200 分
// 一条边在画面上的代价（分）。交点、线长、短引线与 routeScore 相同；折弯比它重，另加它没有计的标题和出入面，画面才整齐。
const CROSS = 40;
const BEND = 10;
const TITLE = 100; // 竖着穿过一行标题，比多两个交叉还难看：有别的路就不压标题；横着压住文字按长度折算
const FACE = 12; // 出入面背离首选面；两端正对时减到 FACING
const FACING = 8;
const TITLE_H = 26; // 标题行高
const REACH = 200; // 两端附近这么远以内，同源、同目标的线都值得并上去
const SNAP = 36; // 自己走过的走廊旁边这么近的同样式走廊，也试着并进去
const GATHER = 1e-6; // 汇进去往同一个函数的线，每像素只记这么多
const SHARED = 0.2; // 沿着已有的同样式线走时，每像素只付走线长度那一份

const automatic = (e) => e.from !== e.to && !(e.custom && e.points?.length > 1);

/** 标题文字的位置；缩小画布时字号会放大，按常见的放大程度留宽 */
const titleRects = (boxes) => boxes.filter((b) => !b.root && b.label)
  .map((b) => [b.x, b.x + Math.min(b.w, 24 + 1.4 * textWidth(b.label)), b.y, b.y + Math.min(b.h, TITLE_H)]);

const samePoints = (A, B) => A.length === B.length && A.every((p, i) => p[0] === B[i][0] && p[1] === B[i][1]);

/** 找路时看过的范围：两端附近，和网格延伸到的地方 */
const reachOf = (box, area) => area ? { minX: Math.min(box.minX, area[0]), maxX: Math.max(box.maxX, area[1]),
  minY: Math.min(box.minY, area[2]), maxY: Math.max(box.maxY, area[3]) } : box;

/**
 * 一张画面的布线状态：节点、文件框和全部折线的索引，以及逐条择优。折线只经 move 更换；节点一动就要 refresh。
 *
 * 择优时其余折线不动，给一条边找按 routeScore 最划算的走法。一条边的代价就是画上它全图多出的分数，
 * 所以每换一次线全图总分都严格下降，反复择优必定停下来。
 */
export class RouteBoard {
  constructor(view) {
    this.view = view;
    this.refresh();
    this.routes = new RouteIndex(this.obstacles, { scored: true });
    this.numbers = new Map(view.edges.map((e) => [e, this.routes.add(e)]));
    this.callNodes = callEndpoints(view.edges);
    // 仅在进出各一条的串行节点预留直连端口，分支、汇合仍按整束布线。
    this.incoming = new Map();
    this.outgoing = new Map();
    for (const e of view.edges) if (isCall(e) && e.from !== e.to) {
      this.incoming.set(e.to, this.incoming.has(e.to) ? null : e);
      this.outgoing.set(e.from, this.outgoing.has(e.from) ? null : e);
    }
    this.directions = new Map(view.groups?.map((g) => [g.id, g.layoutDirection]));
    // 每条边的两组同伴：同一个起点、同一个终点的同样式的边，以及它们的走廊
    const groups = new Map();
    this.kin = view.edges.map((e) => ['>' + e.from, '<' + e.to].map((end) => {
      const key = `${edgeStyleKey(e)} ${end}`;
      if (!groups.has(key)) groups.set(key, { members: [], lines: null });
      groups.get(key).members.push(e);
      return groups.get(key);
    }));
  }

  /** 节点或框挪动之后重建障碍；已布的折线不受影响 */
  refresh() {
    this.obstacles = new ObstacleIndex(this.view.nodes);
    const boxes = [...(this.view.groups || []), ...(this.view.containers || [])];
    this.boxes = new BoxIndex(boxes);
    this.titles = new TitleIndex(titleRects(boxes));
    this.worlds = new Worlds(this.obstacles, this.boxes);
    this.before = this.links;
    this.links = new Map();
  }

  move(edge, points) {
    const number = this.numbers.get(edge);
    for (const group of this.kin[number]) group.lines = null;
    edge.points = points;
    this.routes.replace(number, points);
  }

  /** 一组同源或同目标的线占用的走廊：[横线, 竖线]，每条为 { at, lo, hi } */
  corridors(group) {
    if (group.lines) return group.lines;
    const found = [new Map(), new Map()];
    for (const { points } of group.members) {
      for (let i = 1; i < (points?.length || 0); i++) {
        const p = points[i - 1], q = points[i], axis = Math.abs(p[1] - q[1]) < 1e-6 ? 0 : 1, at = q[1 - axis], lo = Math.min(p[axis], q[axis]), hi = Math.max(p[axis], q[axis]);
        const line = found[axis].get(at);
        if (!line) found[axis].set(at, { at, lo, hi });
        else {
          line.lo = Math.min(line.lo, lo);
          line.hi = Math.max(line.hi, hi);
        }
      }
    }
    return group.lines = found.map((lines) => [...lines.values()]);
  }

  // 折行时给相邻行内的水平直线让出端口，避免稍后分离进出线时绕到另一条线上。
  straightSide(node, end) {
    const prev = this.incoming.get(node.id), next = this.outgoing.get(node.id);
    if (!prev || !next) return;
    const edge = end ? next : prev;
    if (edge.custom || edge.fromSide || edge.toSide) return;
    const a = this.obstacles.get(edge.from), b = this.obstacles.get(edge.to);
    if (!a || !b || a.y + a.h / 2 !== b.y + b.h / 2) return;
    const line = straightConnection(edge, a, b);
    if (line && !this.worlds.between(a.group, b.group).pathBlocked(line.points,
      this.obstacles.number(a.id), this.obstacles.number(b.id))) return line.sides[1 - end];
  }

  /** 布线要用到的两端、样式、障碍和换面代价；节点挪动之前不变 */
  link(edge) {
    let link = this.links.get(edge);
    if (link) return link;
    const { obstacles } = this, number = this.numbers.get(edge), a = obstacles.get(edge.from), b = obstacles.get(edge.to);
    const roles = semanticFaces(edge, a, b, this.view.layoutDirection, this.callNodes, this.directions) || nearFacing(a, b);
    // 出、入面各自背离首选面时加的分；钉住的面不计
    const weight = roles ? nearFacing(a, b) ? FACING : FACE : 0, pinned = [edge.fromSide, edge.toSide];
    const reserved = isCall(edge) && a.group && b.group && a.group !== b.group && b.y >= a.y + a.h
      ? [this.straightSide(a, 0), this.straightSide(b, 1)] : null;
    this.links.set(edge, link = { e: edge, a, b, ka: obstacles.number(edge.from), kb: obstacles.number(edge.to),
      style: this.routes.routes[number].style, world: this.worlds.between(a.group, b.group), kin: this.kin[number],
      met: this.before?.get(edge)?.met, // 障碍只是挪了位置，序号不变：上次撞到过的这次多半还要避开
      off: (end, side) => pinned[end] ? 0 : (weight && side !== roles[end] ? weight : 0) +
        (reserved?.[end] === side ? CROSS + 2 * BEND : 0) });
    return link;
  }

  /**
   * 这条边（或它的另一条走法）压住别的线的总长。同样式、去往同一个函数的线汇在一起不会让人读出多余的调用，
   * 只记一点零头：有空位时仍然分开走，放不下时不算毛病，见 clashes。
   */
  conflict(edge, points = edge.points) {
    const { routes } = this, self = this.numbers.get(edge), trial = { ...edge, points }, look = edgeStyleKey(edge);
    return routes.foreign(points, routes.routes[self].style, self).reduce((sum, o) => {
      const other = routes.routes[o].edge;
      return sum + incompatibleOverlap(trial, other) * (other.to === edge.to && edgeStyleKey(other) === look ? GATHER : 1);
    }, 0);
  }

  /** 压住了毫不相干或样式不同的线，会让人读错 */
  clashes(edge, points = edge.points) { return this.conflict(edge, points) > 0.5; }

  /** 与这条边同样式、去往同一个函数的线的编号 */
  mates(edge) { return new Set(this.kin[this.numbers.get(edge)][1].members.map((e) => this.numbers.get(e))); }

  /** 折线是否穿过节点，或与两端无关的文件框、目录框 */
  trespasses(edge, points = edge.points) { return this.link(edge).world.crossesBody(points); }

  /** 两个正对的端口之间一笔直达；被挡住、压住别的线或盖住标题时返回 null */
  direct(edge) {
    const { a, b, ka, kb, world } = this.link(edge), line = straightConnection(edge, a, b);
    return line && !world.pathBlocked(line.points, ka, kb) && !this.conflict(edge, line.points) && !this.titles.covered(line.points) ? line.points : null;
  }

  /** 折线的出入面背离首选面要加的分 */
  offFace(edge, points = edge.points) {
    const { a, b, off } = this.link(edge), side = (n, [x, y]) => nearestSide(n, { x, y });
    return off(0, side(a, points[0])) + off(1, side(b, points[points.length - 1]));
  }

  /**
   * 画上这条折线会增加的分数，与 routeScore 同一口径；它自己此刻不能在画面上。
   * overlap 是压住其他样式的长度，plain 表示没有交点、不多于两个弯，也没有别的毛病。
   */
  added(edge, points) {
    const { routes } = this, { style } = this.link(edge), track = crossingVertices(points), overlap = this.conflict(edge, points);
    // 与已有折线完全重复时，画出来还是一条
    const once = routes.repeats(points, style) ? 0 : 1, bends = points.length - 2;
    const flaws = routes.newJunctions(track) * CROSS + overlap / 20 + once * shortPortDeficit(points) + this.offFace(edge, points) + this.titles.covered(points) * TITLE / TITLE_H;
    return { overlap, plain: !flaws && bends <= 2, score: flaws + once * (bends * BEND + pathLength(points) / 200) + routes.spread(track, style) / 50 };
  }

  /** 只按线长、折弯、短引线和出入面计价，不看其他线。拖动途中用它：几何合法就够，松手再按评分择优。 */
  plainFare(edge) {
    const { off } = this.link(edge);
    return { turn: BEND * POINT, short: POINT, face: (end, side) => POINT * off(end, side) };
  }

  /** 按评分计价：走在同样式的线上更便宜，每个交点和压住的标题都要加价 */
  fare(edge, old, limit = Infinity) {
    const { routes } = this, { a, b, style, kin } = this.link(edge), lines = [[], []];
    const box = { minX: Math.min(a.x, b.x) - REACH, maxX: Math.max(a.x + a.w, b.x + b.w) + REACH,
      minY: Math.min(a.y, b.y) - REACH, maxY: Math.max(a.y + a.h, b.y + b.h) + REACH };
    for (const group of kin) {
      const [flat, tall] = this.corridors(group);
      for (const { at, lo, hi } of flat) if (at >= box.minY && at <= box.maxY && hi >= box.minX && lo <= box.maxX) lines[0].push(at);
      for (const { at, lo, hi } of tall) if (at >= box.minX && at <= box.maxX && hi >= box.minY && lo <= box.maxY) lines[1].push(at);
    }
    if (old) routes.beside(old, style, SNAP, lines);
    return { ...this.plainFare(edge), box, limit, floor: SHARED, lines, price: (grid) => {
      routes.price(grid, style, POINT * CROSS);
      this.titles.price(grid, POINT * TITLE / TITLE_H);
    } };
  }

  /** 重复调用画在同一条折线上，一起换；走法不同的各算各的 */
  bundles(edges) {
    const known = new Map(), bundles = [];
    for (const e of edges) {
      const key = [e.from, e.to, edgeStyleKey(e), e.fromSide, e.toSide].join('\n');
      if (!known.has(key)) known.set(key, []);
      const twins = known.get(key), points = e.points || [];
      let bundle = twins.find((b) => samePoints(b.edges[0].points || [], points));
      if (!bundle) {
        bundle = { edges: [], area: null };
        twins.push(bundle);
        bundles.push(bundle);
      }
      bundle.edges.push(e);
    }
    return bundles;
  }

  /** 给一组重复调用换成最划算的走法；没有更好的就留着原线。thorough 时没有毛病的线也找。返回是否换了线。 */
  reroute(bundle, thorough = false) {
    const { routes, numbers } = this, { edges } = bundle, [edge] = edges, old = edge.points, link = this.link(edge);
    for (const e of edges) routes.replace(numbers.get(e), []);
    // 撞节点或穿过无关的框就一定要换，不和原来的分数比
    const now = old?.length && !edge.blocked && !this.trespasses(edge, old) ? this.added(edge, old) : null;
    let better = false, found = null;
    if (thorough || !now?.plain) {
      // 引出线在找路时按没画过计价，留出这点出入
      const fare = this.fare(edge, old, now && !now.overlap ? now.score * POINT + 2 * STUB : Infinity);
      found = fairRoute(link, link.world, routes, fare, () => this.mates(edge));
      better = found && !(now && samePoints(found.points, old)) && this.beats(edge, found.points, now);
      bundle.area = reachOf(fare.box, found?.area);
    } else bundle.area = routeBounds(old);
    for (const e of edges) {
      if (better) {
        this.move(e, found.points.map((p) => [...p]));
        e.blocked = false;
      } else routes.replace(numbers.get(e), e.points ||= []);
    }
    return better;
  }

  /** 先比压住其他样式的长度，再比分数；now 是原线的代价，没有就算更好 */
  beats(edge, next, now) {
    if (!now) return true;
    const then = this.added(edge, next);
    return then.overlap < now.overlap + EVEN && (then.overlap < now.overlap - EVEN || then.score < now.score - EVEN);
  }
}

/**
 * 节点或框挪动之后重定 edges 的折线：能留住走廊的只调整端部，撞上东西或压住异色线的就近另找一条合法的路。
 * 其余折线都不动，所以只花 edges 这么多的工夫，拖动时逐帧调用。返回另找了路的边。
 */
export function followMove(board, edges) {
  board.refresh();
  const { routes, numbers, obstacles } = board, lost = [];
  for (const e of edges) routes.replace(numbers.get(e), []);
  for (const e of edges) {
    if (!e.points?.length || e.from === e.to) { lost.push(e); continue; }
    const { clear } = followEnds(e, obstacles.get(e.from), obstacles.get(e.to), board.link(e).world);
    if (clear && !board.clashes(e)) board.move(e, e.points);
    else lost.push(e);
  }
  for (const { edges: twins } of board.bundles(lost.filter((e) => e.from !== e.to))) {
    const link = board.link(twins[0]), found = fairRoute(link, link.world, routes, board.plainFare(twins[0]), () => board.mates(twins[0]));
    // 手工线撞上东西时也改走自动路线，保留标记供继续编辑
    for (const e of twins) board.move(e, found ? found.points.map((p) => [...p]) : []);
  }
  routeRest(board, lost.filter((e) => e.from === e.to || !e.points.length));
  return lost;
}

/** 从空白画面开始逐条布线：能一笔直达的先画，其余按次序各走当时最划算的路。 */
export function layRoutes(board, edges) {
  const rest = [];
  for (const bundle of board.bundles(edges.filter(automatic))) {
    const line = board.direct(bundle.edges[0]);
    if (line) for (const e of bundle.edges) board.move(e, line.map((p) => [...p]));
    else rest.push(bundle);
  }
  for (const bundle of rest) board.reroute(bundle);
}

/** 上次找路之后，看过的范围里有没有线动过 */
function stirred({ area, seen }, changes) {
  for (let i = seen; i < changes.length; i++) if (boundsMeet(changes[i], area)) return true;
  return false;
}

/**
 * 逐条重新择优，直到没有一条再变或满 rounds 轮。
 * 一条边的结果只取决于它找路时看过的范围，那里的线都没动过就不必重找，所以后面几轮只跟着变化走。
 * 没有交点、不多于两个弯的线再找也省不下多少，只有 thorough 时才找。
 */
export function settleRoutes(board, edges, { rounds = 2, thorough = false } = {}) {
  // 畅通又不压标题的直线已经最省；指定了连接面的边保留原路径
  const done = (e) => ((e.points?.length === 2 && !board.titles.covered(e.points)) || (e.points?.length && (e.fromSide || e.toSide))) && !e.blocked && !board.trespasses(e) && !board.clashes(e);
  const bundles = board.bundles(edges.filter((e) => automatic(e) && !done(e))), changes = [];
  for (let before = -1; rounds > 0 && changes.length > before; rounds--) {
    before = changes.length;
    for (const bundle of bundles) {
      if (bundle.area && !stirred(bundle, changes)) continue;
      const old = routeBounds(bundle.edges[0].points);
      if (board.reroute(bundle, thorough)) changes.push(old, routeBounds(bundle.edges[0].points));
      bundle.seen = changes.length;
    }
  }
}

/** 自环、手工折线，以及四周被围死、找不到合法路的线，交给 routeEdges；其余折线照常避让。 */
function routeRest(board, edges) {
  if (!edges.length) return;
  const { view, obstacles, routes, numbers, directions } = board;
  for (const e of edges) routes.replace(numbers.get(e), []);
  routeEdges(view.nodes, edges, { obstacles, routes, layoutDirection: view.layoutDirection, groupDirections: directions, optimizeFaces: true });
  for (const e of edges) board.move(e, e.points);
}

/** 整张画面从头布线；手工折线只重新锚定端点。 */
export function routeView(view) {
  const drawn = view.edges.filter((e) => !automatic(e));
  for (const e of view.edges) if (automatic(e)) e.points = [];
  const board = new RouteBoard(view);
  routeRest(board, drawn);
  layRoutes(board, view.edges);
  routeRest(board, view.edges.filter((e) => !e.points.length));
  makeWay(board);
}

/** 整理已经布好的画面。线很多时第二轮只再少百分之几的交叉，却要多等几秒 */
export function settleView(view) { settleRoutes(new RouteBoard(view), view.edges, { rounds: view.edges.length > 300 ? 1 : 2 }); }

/** 折线有没有一段穿过这块地方 */
const passes = (points, box) => points.some((q, i) => i > 0 && boundsMeet(routeBounds([points[i - 1], q]), box));

/** 还有线被别的线堵得无路可走时，请压着它的和挤在它两端的那几条先撤开，让它先走，它们再各找新路；其余的线不动。 */
function makeWay(board) {
  // 四面都挤不进去时 routeEdges 会给出贴着别的函数走的线，那也算没有路
  const { routes, numbers, view, obstacles } = board;
  const bad = (e) => { const { ka, kb } = board.link(e); return !e.points?.length || board.trespasses(e) || obstacles.pathBlocked(e.points, ka, kb); };
  const around = (id) => {
    const n = obstacles.get(id);
    return { minX: n.x - 2 * STUB, maxX: n.x + n.w + 2 * STUB, minY: n.y - 2 * STUB, maxY: n.y + n.h + 2 * STUB };
  };
  for (let round = 0; round < 3; round++) {
    const stuck = view.edges.filter((e) => automatic(e) && (bad(e) || board.clashes(e)));
    if (!stuck.length) return;
    const aside = new Set();
    for (const e of stuck) for (const o of routes.foreign(e.points || [], routes.routes[numbers.get(e)].style, numbers.get(e), board.mates(e))) {
      if (automatic(routes.routes[o].edge)) aside.add(routes.routes[o].edge);
    }
    // 端口外的窄缝被占满时，线根本伸不过去，也就看不出压住了谁
    const ends = !round ? [] : stuck.filter(bad).flatMap((e) => [around(e.from), around(e.to)]);
    if (ends.length) for (const e of view.edges) {
      if (automatic(e) && !stuck.includes(e) && ends.some((box) => passes(e.points, box))) aside.add(e);
    }
    for (const e of [...aside, ...stuck]) board.move(e, []);
    layRoutes(board, stuck);
    layRoutes(board, [...aside].filter((e) => !e.points.length));
    routeRest(board, [...stuck, ...aside].filter((e) => !e.points.length));
  }
}

/**
 * 矩形已经定下，只修连线：旧路径能用就留着，没有路径、穿框、压住异色线、端口有折钩或本可直达的重新择优。
 * bent 是只有一端挪了位置的线：先保留原来的走廊、只调整端部，再同其他线一起择优。
 * keep 时只修走不通和压住别的线的，仅仅不够好看的一律不动：新增一个函数不该让看熟了的线跟着变。
 */
export function repairView(view, bent = [], keep = false) {
  const board = new RouteBoard(view), bad = (e) => !e.points?.length || board.trespasses(e), moved = new Set(bent);
  if (bent.length) followMove(board, bent);
  routeRest(board, view.edges.filter((e) => !automatic(e) && bad(e)));
  const loose = view.edges.filter((e) => automatic(e) && (moved.has(e) || bad(e) || board.clashes(e) ||
    (!keep && e.points.length > 2 && (shortPortDeficit(e.points) || board.direct(e)))));
  settleRoutes(board, loose);
  routeRest(board, loose.filter(bad));
  makeWay(board);
}

/** 只改动 subset：压住其他样式、撞上东西的线一定重布，其余的由 loose 决定要不要重新择优。 */
export function improveEdgeRoutes(view, subset, loose = () => true) {
  if (!subset.length) return;
  const board = new RouteBoard(view);
  settleRoutes(board, subset.filter((e) => e.blocked || !e.points?.length || board.trespasses(e) || board.clashes(e) || loose(e)), { rounds: 1, thorough: true });
}
