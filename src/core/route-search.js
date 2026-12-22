/**
 * 障碍之间最便宜的正交路（服务端 / 浏览器共享，无平台依赖）
 *
 * 最便宜的路总可以推到障碍外缘、引出线末端或已有走廊的坐标线上，所以只在这些线围成的网格里找。
 * 网格随障碍数平方增长，而真正挡路的往往只有几个：先只放两端的节点，走出来的路撞到谁再把谁补进去
 * 重找，直到畅通。障碍越少路只会越便宜，所以畅通的那条就是最便宜的。
 */
import { SPACING, STUB, CLEAR, tickAt, effort } from './route-index.js';

/**
 * 网格工作区，只在一次同步搜索内有效。格点编号 = 行 × W + 列。
 * right、down 是从格点向右、向下走一段的价；passRow、passColumn 是横着、竖着直穿格点的附加价。
 */
const grid = { W: 0, H: 0, xs: new Float64Array(64), ys: new Float64Array(64), right: null, down: null, passRow: null, passColumn: null };
// 横着、竖着到达格点的最低价
let across = new Float64Array(0), upright = across;
/** 一个方向的坐标线：from、to 是要重扫的范围（那里有格点变便宜），rest 是离终点至少还差多少价 */
const lineSet = (n) => ({ from: new Int32Array(n).fill(n), to: new Int32Array(n).fill(-1), rest: new Float64Array(n) });
let rows = lineSet(0), columns = lineSet(0);

/** 把坐标插进升序数组，返回新的个数；与已有的线相差不到百万分之一像素就沿用已有的 */
function insertTick(ticks, count, v) {
  let i = count;
  while (i > 0 && ticks[i - 1] > v) i--;
  if ((i > 0 && v - ticks[i - 1] < 1e-6) || (i < count && ticks[i] - v < 1e-6)) return count;
  for (let k = count; k > i; k--) ticks[k] = ticks[k - 1];
  ticks[i] = v;
  return count + 1;
}

function reserve(W, H) {
  const cells = W * H;
  if (rows.from.length < H) rows = lineSet(2 * H);
  if (columns.from.length < W) columns = lineSet(2 * W);
  if (across.length >= cells) return;
  for (const key of ['right', 'down', 'passRow', 'passColumn']) grid[key] = new Float64Array(2 * cells);
  across = new Float64Array(2 * cells);
  upright = new Float64Array(2 * cells);
}

/** 围出网格并标上长度；active 是要避开的障碍，lanes 是不许压住的线段 [axis, at, lo, hi, 旁边可走的坐标]，lines 是另加的坐标线 [横线, 竖线] */
function layGrid(world, active, lanes, terminals, lines, snug) {
  const need = 2 * active.length + lanes.reduce((n, lane) => n + (lane[4]?.length ?? 2), 0) + terminals.length + (lines ? Math.max(lines[0].length, lines[1].length) : 0);
  if (grid.xs.length < need) {
    grid.xs = new Float64Array(2 * need);
    grid.ys = new Float64Array(2 * need);
  }
  const { xs, ys } = grid;
  let W = 0, H = 0;
  // 引出线末端排第一：路要正好接上它们
  for (const t of terminals) {
    W = insertTick(xs, W, t.x);
    H = insertTick(ys, H, t.y);
  }
  if (lines) {
    for (const y of lines[0]) H = insertTick(ys, H, y);
    for (const x of lines[1]) W = insertTick(xs, W, x);
  }
  for (let k = 0; k < active.length; k++) {
    // 绕自己的两端时沿着引出线末端走，不贴得更近
    const n = world.nodes[active[k]], room = k < 2 && snug ? STUB : CLEAR + 1;
    W = insertTick(xs, insertTick(xs, W, n.x - room), n.x + n.w + room);
    H = insertTick(ys, insertTick(ys, H, n.y - room), n.y + n.h + room);
  }
  for (const [axis, at, , , beside = [at - SPACING, at + SPACING]] of lanes) for (const free of beside) {
    if (axis) W = insertTick(xs, W, free);
    else H = insertTick(ys, H, free);
  }
  grid.W = W;
  grid.H = H;
  reserve(W, H);

  const { right, down, passRow, passColumn } = grid;
  for (let r = 0, i = 0; r < H; r++) {
    const step = r + 1 < H ? ys[r + 1] - ys[r] : Infinity;
    for (let c = 0; c < W; c++, i++) {
      right[i] = c + 1 < W ? xs[c + 1] - xs[c] : Infinity;
      down[i] = step;
      passRow[i] = passColumn[i] = 0;
    }
  }
}

/** 坐标在 at 附近的线上，与 (lo, hi) 相交的各段走不通 */
function wall(axis, at, lo, hi) {
  const { W, H, xs, ys, right, down } = grid;
  if (axis) {
    for (let c = tickAt(xs, W, at - 0.5); c < W && xs[c] < at + 0.5; c++) {
      for (let r = 0; r + 1 < H; r++) if (ys[r] < hi && ys[r + 1] > lo) down[r * W + c] = Infinity;
    }
  } else for (let r = tickAt(ys, H, at - 0.5); r < H && ys[r] < at + 0.5; r++) {
    for (let c = 0; c + 1 < W; c++) if (xs[c] < hi && xs[c + 1] > lo) right[r * W + c] = Infinity;
  }
}

/** 走不通的网格边标成无穷：障碍、不许压住的线段，以及两端的引出线——路不能沿着它折回来冒充短引线 */
function raiseWalls(world, active, lanes, terminals) {
  const { W, H, xs, ys, right, down } = grid;
  for (const i of active) {
    const n = world.nodes[i], L = n.x - CLEAR, R = n.x + n.w + CLEAR, T = n.y - CLEAR, B = n.y + n.h + CLEAR;
    // 首个落在障碍里的线，和首个越过它的线
    let c0 = tickAt(xs, W, L), r0 = tickAt(ys, H, T), c1 = c0, r1 = r0;
    if (xs[c0] <= L) c0++;
    if (ys[r0] <= T) r0++;
    for (c1 = c0; c1 < W && xs[c1] < R; c1++);
    for (r1 = r0; r1 < H && ys[r1] < B; r1++);
    for (let r = r0; r < r1; r++) for (let c = Math.max(0, c0 - 1); c < c1; c++) right[r * W + c] = Infinity;
    for (let r = Math.max(0, r0 - 1); r < r1; r++) for (let c = c0; c < c1; c++) down[r * W + c] = Infinity;
  }
  for (const [axis, at, lo, hi] of lanes) wall(axis, at, lo, hi);
  for (const { axis, x, y, port } of terminals) {
    const tip = axis ? y : x;
    wall(axis, axis ? x : y, Math.min(tip, port[axis]), Math.max(tip, port[axis]));
  }
}

/**
 * axis 方向上要重扫的线各走一个来回，把低价沿线推开；走出变过的范围又不再变便宜就停。
 * 变便宜的格点所在的垂直线留到下一轮；从那里转弯，即使此后一路直达终点也不比 limit 便宜的，不再推。
 */
function sweep(axis, turn, limit) {
  const { W, H } = grid, step = axis ? grid.down : grid.right, pass = axis ? grid.passColumn : grid.passRow;
  const own = axis ? upright : across, other = axis ? across : upright, here = axis ? columns : rows, there = axis ? rows : columns;
  const { from, to, rest } = here, { from: wakeFrom, to: wakeTo, rest: restAlong } = there;
  const lines = axis ? W : H, last = (axis ? H : W) - 1, along = axis ? W : 1, apart = axis ? 1 : W;
  let woke = false;
  for (let line = 0; line < lines; line++) {
    const first = from[line], final = to[line];
    if (final < 0) continue;
    from[line] = lines + last + 1;
    to[line] = -1;
    const worth = limit - turn - rest[line];
    let i = line * apart + first * along, run = Infinity;
    for (let k = first; ; k++, i += along) {
      let cost = own[i];
      if (run < cost - 1e-9) {
        own[i] = cost = run;
        if (run + restAlong[k] < worth) {
          if (line < wakeFrom[k]) wakeFrom[k] = line;
          if (line > wakeTo[k]) wakeTo[k] = line;
          woke = true;
        }
      } else if (k > final) { effort.cells += k - first; break; }
      if (k === last) { effort.cells += k - first; break; }
      run = Math.min(cost + pass[i], other[i] + turn) + step[i];
    }
    i = line * apart + final * along;
    run = Infinity;
    for (let k = final; ; k--) {
      let cost = own[i];
      if (run < cost - 1e-9) {
        own[i] = cost = run;
        if (run + restAlong[k] < worth) {
          if (line < wakeFrom[k]) wakeFrom[k] = line;
          if (line > wakeTo[k]) wakeTo[k] = line;
          woke = true;
        }
      } else if (k < first) { effort.cells += final - k; break; }
      if (k === 0) { effort.cells += final; break; }
      run = Math.min(cost + pass[i], other[i] + turn);
      i -= along;
      run += step[i];
    }
  }
  return woke;
}

/** 到达 state = 格点 × 2 + 方向 的前一步：沿线退一格，价差对得上的那个；起点返回 -1 */
function previous(state, turn) {
  const { W, H, right, down, passRow, passColumn } = grid, axis = state & 1, i = state >> 1, cost = (axis ? upright : across)[i];
  const step = axis ? down : right, own = axis ? upright : across, other = axis ? across : upright, pass = axis ? passColumn : passRow;
  const along = axis ? W : 1, k = axis ? Math.floor(i / W) : i % W, last = (axis ? H : W) - 1;
  let best = cost + 1e-6, from = -1;
  for (let side = -1; side <= 1; side += 2) {
    if (side < 0 ? k === 0 : k === last) continue;
    const j = i + side * along, price = side < 0 ? step[j] : step[i];
    const straight = own[j] + pass[j] + price, turned = other[j] + turn + price;
    if (straight < best) { best = straight; from = 2 * j + axis; }
    if (turned < best) { best = turned; from = 2 * j + 1 - axis; }
  }
  return from;
}

/**
 * 横线、竖线轮流扫，每扫一轮多容许一个弯，直到再也便宜不下去。
 * 网格不过几百格、最优路不过几个弯，几轮连续扫描比按代价出堆快一个数量级。
 * floor 是走一个像素最少要付的价。null 表示没有比 limit 更便宜的路。
 */
function findPath(starts, goals, turn, floor, limit) {
  const { W, H, xs, ys, passRow, passColumn } = grid, cells = [];
  across.fill(Infinity, 0, W * H);
  upright.fill(Infinity, 0, W * H);
  rows.from.fill(W, 0, H);
  rows.to.fill(-1, 0, H);
  columns.from.fill(H, 0, W);
  columns.to.fill(-1, 0, W);
  effort.searches++;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, lead = Infinity;
  for (const g of goals) {
    minX = Math.min(minX, g.x);
    maxX = Math.max(maxX, g.x);
    minY = Math.min(minY, g.y);
    maxY = Math.max(maxY, g.y);
    lead = Math.min(lead, g.cost);
  }
  for (let c = 0; c < W; c++) columns.rest[c] = floor * Math.max(0, minX - xs[c], xs[c] - maxX);
  for (let r = 0; r < H; r++) rows.rest[r] = floor * Math.max(0, minY - ys[r], ys[r] - maxY) + lead;
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k], c = tickAt(xs, W, s.x - 1e-6), r = tickAt(ys, H, s.y - 1e-6), cell = r * W + c, cost = s.axis ? upright : across;
    if (s.cost >= cost[cell]) continue;
    cost[cell] = s.cost;
    // 引出线可以继续直行，也可以立刻转弯
    rows.from[r] = Math.min(rows.from[r], c);
    rows.to[r] = Math.max(rows.to[r], c);
    columns.from[c] = Math.min(columns.from[c], r);
    columns.to[c] = Math.max(columns.to[c], r);
  }
  let best = limit, state = -1, goal = null;
  for (let k = 0; k < goals.length; k++) cells[k] = tickAt(ys, H, goals[k].y - 1e-6) * W + tickAt(xs, W, goals[k].x - 1e-6);
  const arrive = () => {
    for (let k = 0; k < goals.length; k++) {
      const g = goals[k], cell = cells[k];
      const h = across[cell] + g.cost + (g.axis ? turn : passRow[cell]), v = upright[cell] + g.cost + (g.axis ? passColumn[cell] : turn);
      if (Math.min(h, v) >= best - 1e-9) continue;
      best = Math.min(h, v);
      state = 2 * cell + Number(v < h);
      goal = g;
    }
  };
  sweep(0, turn, best);
  arrive();
  for (let axis = 1; sweep(axis, turn, best); axis = 1 - axis) arrive();
  arrive();
  if (!goal) return null;
  const points = [];
  let start = null;
  while (!start) {
    const i = state >> 1, x = xs[i % W], y = ys[Math.floor(i / W)], cost = (state & 1 ? upright : across)[i];
    points.push([x, y]);
    start = starts.find((s) => s.axis === (state & 1) && s.cost === cost && Math.abs(s.x - x) < 1e-6 && Math.abs(s.y - y) < 1e-6);
    state = start ? state : previous(state, turn);
  }
  return { start, goal, points: points.reverse(), cost: best, area: [xs[0], xs[W - 1], ys[0], ys[H - 1]] };
}

/**
 * 从任一 start 到任一 goal 最便宜的路，途中不碰 world 里的任何障碍；不通时返回 null。
 * starts、goals 为 { port, x, y, axis, cost }：端口、引出线末端、引出线方向和起步代价。
 * @param {number[]} active 一开始就要避开的障碍在 world 里的序号，至少有两端的节点；途中撞到的会补进来
 * @param {object} [opts]
 *   - turn: 每个弯的价；floor: 走一个像素最少要付的价
 *   - limit: 只要比它便宜的路，没有就返回 null
 *   - lines: 另加的坐标线 [横线的 y, 竖线的 x]
 *   - price: 在标好长度的网格上改价，见 RouteIndex.price
 *   - clashes: 这条路压住了哪些不许压的线段 [axis, at, lo, hi, beside]，beside 是让开后可走的坐标，缺省为两侧各一条；返回 null 表示再怎么让都躲不开
 * @returns {{start, goal, points, cost, area}} area 是找过的范围 [minX, maxX, minY, maxY]
 */
export function cheapestRoute(world, starts, goals, active, { turn = STUB, floor = 1, limit = Infinity, lines = null, price = null, clashes = null } = {}) {
  const known = new Set(active), lanes = [], terminals = [...starts, ...goals];
  let clear = false;
  const meet = (_, index) => {
    if (known.has(index)) return;
    known.add(index);
    active.push(index);
    clear = false;
  };
  for (;;) {
    layGrid(world, active, lanes, terminals, lines, price !== null);
    price?.(grid);
    raiseWalls(world, active, lanes, terminals);
    const route = findPath(starts, goals, turn, floor, limit);
    if (!route) return null;
    clear = true;
    for (let i = 1; i < route.points.length; i++) {
      const p = route.points[i - 1], q = route.points[i], axis = p[1] === q[1] ? 0 : 1;
      world.eachBlocker(axis, p[1 - axis], Math.min(p[axis], q[axis]), Math.max(p[axis], q[axis]), -1, -1, meet);
    }
    const more = clashes ? clashes(route) : [];
    if (!more) return null;
    if (clear && !more.length) return route;
    lanes.push(...more);
  }
}
