/**
 * 布线用的显式索引（服务端 / 浏览器共享，无平台依赖）
 *
 * 节点和折线在拖动、整形时会原地改坐标，所以这里不做隐藏缓存：谁建索引谁负责它的时效，
 * 节点动了就重建，折线换了就用 replace 登记新的一条。
 */

export const SPACING = 13; // 相邻通道最小间距
export const STUB = 15; // 端口引出线长度
export const CLEAR = 5; // 节点四周安全间隙
const NEAR = SPACING * 0.8; // 小于该距离的平行通道视为重叠
const CELL = 96; // 查交点用的方格边长

/** 工作量计数：找路的次数、扫过的格点、标价时看过的线段。测试用它盯住增长速度，不受机器快慢影响。 */
export const effort = { searches: 0, cells: 0, lines: 0 };

/** 相同样式的虚线按世界坐标同相描边，可以汇流；虚线、实线和不同颜色分别占用走廊。 */
export const edgeStyleKey = (e) => `${e.kind === 'var' || e.kind === 'dataflow' || e.kind?.startsWith('df-') ? e.kind : 'direct'}|${e.change || 'existing'}${e.color ? '|' + e.color.toLowerCase() : ''}${e.levelBack ? '|back' : ''}${e.levelEvidence ? '|' + e.levelEvidence : ''}`;
/**
 * 哪些线可以走在同一条干线上：线型相同，而且是同一个函数发出的。
 * 不同调用方的线并在一起再分开，读者会从这条进、从那条出，看出一次并不存在的调用。
 */
export const trackKey = (e) => `${edgeStyleKey(e)}|${e.from}`;

/**
 * 线段方向统一用 axis 表示：0 为横线（at 是 y，lo/hi 是 x），1 为竖线（at 是 x，lo/hi 是 y）。
 * 折线点 p 在 axis 方向上的坐标就是 p[axis]，固定坐标是 p[1 - axis]。
 */

/** 线段的方向，容差半像素；斜段为 -1 */
export const drawnAxis = (p, q) => Math.abs(p[1] - q[1]) < 0.5 ? 0 : Math.abs(p[0] - q[0]) < 0.5 ? 1 : -1;

/** 单段线是否穿过矩形内部（四边各留 eps）。 */
export function segmentCrossesBody(axis, at, lo, hi, n, eps = 0.5) {
  const x0 = n.x + eps, x1 = n.x + n.w - eps, y0 = n.y + eps, y1 = n.y + n.h - eps;
  if (x1 <= x0 || y1 <= y0) return false;
  return axis ? at > x0 && at < x1 && hi > y0 && lo < y1 : at > y0 && at < y1 && hi > x0 && lo < x1;
}

const FEW = 32; // 矩形不超过这么多时逐个比较，比分带还快，也省去建带

/**
 * 矩形按主轴分带，带内按副轴下界排序：一条线段只查它落在的那条带。
 * rect 每四个数一个开矩形 [xLo, xHi, yLo, yHi]；横线查行带（main=2），竖线查列带（main=0）。
 */
class Bands {
  constructor(rect, main) {
    this.main = main;
    this.flat = rect.length <= 4 * FEW ? rect : null;
    if (this.flat) return;
    const cross = 2 - main, order = [];
    let min = Infinity, max = -Infinity, span = 0;
    for (let o = 0; o < rect.length; o += 4) {
      // 坐标缺失的框和任何线段都不相交
      if (!(rect[o] <= rect[o + 1] && rect[o + 2] <= rect[o + 3])) continue;
      order.push(o);
      min = Math.min(min, rect[o + main]);
      max = Math.max(max, rect[o + main + 1]);
      span += rect[o + main + 1] - rect[o + main];
    }
    order.sort((a, b) => rect[a + cross] - rect[b + cross]);
    const n = order.length, size = Math.max(span / n, (max - min) / n, 1);
    this.min = min;
    this.max = max;
    this.scale = 1 / size;
    this.last = n ? Math.floor((max - min) / size) : 0;
    const start = this.start = new Int32Array(this.last + 2);
    const each = (fn) => {
      for (const o of order) for (let b = this.band(rect[o + main]), e = this.band(rect[o + main + 1]); b <= e; b++) fn(o, b);
    };
    each((o, b) => start[b + 1]++);
    for (let b = 0; b <= this.last; b++) start[b + 1] += start[b];
    const next = start.slice(), total = start[this.last + 1];
    this.who = new Int32Array(total);
    this.cell = new Float64Array(total * 4);
    this.reach = new Float64Array(total); // 带内前缀的最远上界，用来二分跳过查询左侧的框
    each((o, b) => {
      const k = next[b]++, c = k * 4;
      this.who[k] = o >> 2;
      this.cell[c] = rect[o + cross];
      this.cell[c + 1] = rect[o + cross + 1];
      this.cell[c + 2] = rect[o + main];
      this.cell[c + 3] = rect[o + main + 1];
      this.reach[k] = k > start[b] ? Math.max(this.reach[k - 1], rect[o + cross + 1]) : rect[o + cross + 1];
    });
  }

  band(at) { return Math.max(0, Math.min(this.last, ((at - this.min) * this.scale) | 0)); }

  /** next 给出的位置上是第几个矩形 */
  place(k) { return this.flat ? k : this.who[k]; }

  /** 从第 k 项（缺省为带首）起，第一个与线段 (lo, hi) @ at 相交的框在带内的位置；没有则 -1。 */
  next(at, lo, hi, k = -1) {
    if (this.flat) {
      const { flat, main } = this, cross = 2 - main;
      for (let c = k < 0 ? 0 : 4 * k; c < flat.length; c += 4) {
        if (at > flat[c + main] && at < flat[c + main + 1] && flat[c + cross] < hi && flat[c + cross + 1] > lo) return c >> 2;
      }
      return -1;
    }
    if (!(at > this.min && at < this.max)) return -1;
    const b = this.band(at), end = this.start[b + 1], cell = this.cell;
    if (k < 0) {
      k = this.start[b];
      if (end - k > 12) {
        let z = end;
        while (k < z) {
          const m = (k + z) >> 1;
          if (this.reach[m] > lo) z = m;
          else k = m + 1;
        }
      }
    }
    for (; k < end; k++) {
      const c = k * 4;
      if (cell[c] >= hi) return -1;
      if (cell[c + 1] > lo && at > cell[c + 2] && at < cell[c + 3]) return k;
    }
    return -1;
  }
}

/** 障碍：四周留 CLEAR，回答「这段横线 / 竖线撞不撞」。 */
export class ObstacleIndex {
  constructor(nodes) {
    this.numbers = new Map(); // id → 编号；同 id 的节点共用编号，取最后一个作代表
    this.list = [];
    this.fill(nodes, (n) => {
      let k = this.numbers.get(n.id);
      if (k === undefined) this.numbers.set(n.id, k = this.numbers.size);
      this.list[k] = n;
      return k;
    });
  }

  /** 只取其中几个节点（按输入序号），另加一些只能绕开、不能作端点的框；节点编号不变。 */
  part(picked, boxes) {
    const { nodes, numberOf } = this, part = Object.create(ObstacleIndex.prototype);
    part.numbers = this.numbers;
    part.list = this.list;
    part.fill([...picked.map((i) => nodes[i]), ...boxes], (_, i) => i < picked.length ? numberOf[picked[i]] : -2);
    return part;
  }

  fill(nodes, number) {
    const rect = new Float64Array(nodes.length * 4);
    this.nodes = nodes;
    this.numberOf = new Int32Array(nodes.length);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i], o = i * 4;
      this.numberOf[i] = number(n, i);
      rect[o] = n.x - CLEAR;
      rect[o + 1] = n.x + n.w + CLEAR;
      rect[o + 2] = n.y - CLEAR;
      rect[o + 3] = n.y + n.h + CLEAR;
      minX = Math.min(minX, n.x);
      maxX = Math.max(maxX, n.x + n.w);
      minY = Math.min(minY, n.y);
      maxY = Math.max(maxY, n.y + n.h);
    }
    this.minX = minX;
    this.maxX = maxX;
    this.minY = minY;
    this.maxY = maxY;
    this.rows = new Bands(rect, 2);
    this.cols = new Bands(rect, 0);
    // 按需生成的通道坐标：节点间空档、节点两侧
    this.gaps = [null, null];
    this.outlines = [null, null];
  }

  get(id) { return this.list[this.numbers.get(id)]; }

  /** 节点编号；查询时用编号表示要忽略的节点。 */
  number(id) { return this.numbers.get(id) ?? -1; }

  /** 线段是否撞到节点。a、b 是要忽略的编号（通常为两端），more 是更多要忽略的编号集合。 */
  blocked(axis, at, lo, hi, a = -1, b = -1, more = null) {
    const bands = axis ? this.cols : this.rows;
    for (let k = bands.next(at, lo, hi); k >= 0; k = bands.next(at, lo, hi, k + 1)) {
      const n = this.numberOf[bands.place(k)];
      if (n !== a && n !== b && !more?.has(n)) return true;
    }
    return false;
  }

  /** 依次取出挡住线段的节点；index 是节点的输入序，供调用方按输入顺序取舍。 */
  eachBlocker(axis, at, lo, hi, a, b, visit) {
    const bands = axis ? this.cols : this.rows;
    for (let k = bands.next(at, lo, hi); k >= 0; k = bands.next(at, lo, hi, k + 1)) {
      const index = bands.place(k), n = this.numberOf[index];
      if (n !== a && n !== b) visit(this.nodes[index], index);
    }
  }

  pathBlocked(points, a = -1, b = -1) {
    for (let i = 1; i < points.length; i++) {
      const p = points[i - 1], q = points[i], axis = Math.abs(p[1] - q[1]) < 0.5 ? 0 : 1;
      if (axis && Math.abs(p[0] - q[0]) >= 0.5) return true;
      if (this.blocked(axis, p[1 - axis], Math.min(p[axis], q[axis]), Math.max(p[axis], q[axis]), a, b)) return true;
    }
    return false;
  }

  /** 折线是否穿过任何节点的本体；贴边和落在端口上不算。 */
  crossesBody(points) {
    for (let i = 1; i < points.length; i++) {
      const p = points[i - 1], q = points[i], axis = drawnAxis(p, q);
      if (axis < 0) continue;
      const bands = axis ? this.cols : this.rows, at = p[1 - axis], lo = Math.min(p[axis], q[axis]), hi = Math.max(p[axis], q[axis]);
      for (let k = bands.next(at, lo, hi); k >= 0; k = bands.next(at, lo, hi, k + 1)) {
        if (segmentCrossesBody(axis, at, lo, hi, this.nodes[bands.place(k)])) return true;
      }
    }
    return false;
  }

  /** 相邻两排（列）节点之间空档的中线，供外绕时当备用通道。 */
  gapLines(axis) {
    if (!this.gaps[axis]) {
      const spans = this.nodes.map((n) => axis ? [n.x, n.x + n.w] : [n.y, n.y + n.h]).sort((u, v) => u[0] - v[0]);
      const gaps = this.gaps[axis] = [];
      let end = null;
      for (const [lo, hi] of spans) {
        if (end !== null && lo - end > SPACING * 2) gaps.push((lo + end) / 2);
        if (end === null || hi > end) end = hi;
      }
    }
    return this.gaps[axis];
  }

  /** 紧贴节点两侧的通道坐标 at，升序；order 是「节点输入序 × 2 + 侧」。 */
  outline(axis) {
    if (!this.outlines[axis]) {
      const sides = [];
      this.nodes.forEach((n, i) => {
        const lo = axis ? n.x : n.y, size = axis ? n.w : n.h;
        sides.push([lo - CLEAR - 0.5, 2 * i], [lo + size + CLEAR + 0.5, 2 * i + 1]);
      });
      sides.sort((u, v) => u[0] - v[0] || u[1] - v[1]);
      this.outlines[axis] = { at: Float64Array.from(sides, (s) => s[0]), order: Int32Array.from(sides, (s) => s[1]) };
    }
    return this.outlines[axis];
  }
}

/**
 * 文件框 / 目录框障碍。两端所属的框及其各级父目录可以通行，其余框不许穿过。
 * 归属只看路径前缀，与框的几何位置无关。
 */
export class BoxIndex {
  constructor(boxes) {
    this.boxes = boxes.filter((b) => !b.root);
    const n = this.boxes.length, rect = new Float64Array(n * 4);
    this.paths = new Map();
    this.chains = new Map();
    this.path = new Int32Array(n);
    this.parent = new Int32Array(n);
    this.depth = new Int32Array(n);
    this.boxes.forEach((b, i) => {
      const slash = b.id.lastIndexOf('/');
      this.path[i] = this.intern(b.id);
      this.parent[i] = slash < 0 ? -1 : this.intern(b.id.slice(0, slash));
      this.depth[i] = b.id.split('/').length - 1;
      rect.set([b.x, b.x + b.w, b.y, b.y + b.h], i * 4);
    });
    this.rows = new Bands(rect, 2);
    this.cols = new Bands(rect, 0);
  }

  intern(path) {
    let k = this.paths.get(path);
    if (k === undefined) this.paths.set(path, k = this.paths.size);
    return k;
  }

  /** 分组路径的各级前缀，下标就是层级深度。 */
  chain(group) {
    let chain = this.chains.get(group);
    if (!chain) {
      this.chains.set(group, chain = []);
      if (typeof group === 'string') {
        for (let slash = group.indexOf('/'); slash >= 0; slash = group.indexOf('/', slash + 1)) chain.push(this.intern(group.slice(0, slash)));
        chain.push(this.intern(group));
      }
    }
    return chain;
  }

  owns(a, b, i) { return a[this.depth[i]] === this.path[i] || b[this.depth[i]] === this.path[i]; }

  /** 只取最外层的障碍：父目录可以通行、自己不可以。一个障碍即可覆盖其所有子项。 */
  outer(a, b, i) {
    const d = this.depth[i] - 1;
    return !this.owns(a, b, i) && (this.parent[i] < 0 || a[d] === this.parent[i] || b[d] === this.parent[i]);
  }

  /** 两个分组之间的连线是否穿过无关的框；outer 时只看最外层的框。 */
  crossed(points, groupA, groupB, outer = false) {
    if (!this.boxes.length) return false;
    const a = this.chain(groupA), b = this.chain(groupB);
    for (let i = 1; i < points.length; i++) {
      const p = points[i - 1], q = points[i], axis = drawnAxis(p, q);
      if (axis < 0) continue;
      const bands = axis ? this.cols : this.rows, at = p[1 - axis], lo = Math.min(p[axis], q[axis]), hi = Math.max(p[axis], q[axis]);
      for (let k = bands.next(at, lo, hi); k >= 0; k = bands.next(at, lo, hi, k + 1)) {
        const w = bands.place(k);
        if ((outer ? this.outer(a, b, w) : !this.owns(a, b, w)) && segmentCrossesBody(axis, at, lo, hi, this.boxes[w])) return true;
      }
    }
    return false;
  }

  outerBoxes(groupA, groupB) {
    const a = this.chain(groupA), b = this.chain(groupB);
    return this.boxes.filter((_, i) => this.outer(a, b, i));
  }
}

/** 标题文字占的矩形，每四个数一个 [x0, x1, y0, y1]：线能不从字上过就不从字上过，按压住的长度计价。 */
export class TitleIndex {
  constructor(rects) { this.rects = Float64Array.from(rects.flat()); }

  /** 折线压在标题上的总长 */
  covered(points) {
    const { rects } = this;
    let length = 0;
    for (let i = 1; i < points.length; i++) {
      const p = points[i - 1], q = points[i], x0 = Math.min(p[0], q[0]), x1 = Math.max(p[0], q[0]), y0 = Math.min(p[1], q[1]), y1 = Math.max(p[1], q[1]);
      for (let k = 0; k < rects.length; k += 4) {
        if (x1 <= rects[k] || x0 >= rects[k + 1] || y1 <= rects[k + 2] || y0 >= rects[k + 3]) continue;
        length += Math.min(x1, rects[k + 1]) - Math.max(x0, rects[k]) + Math.min(y1, rects[k + 3]) - Math.max(y0, rects[k + 2]);
      }
    }
    return length;
  }

  /** 给网格里压着标题的每一段加价，每像素 rate */
  price({ W, H, xs, ys, right, down }, rate) {
    const { rects } = this, minX = xs[0], maxX = xs[W - 1], minY = ys[0], maxY = ys[H - 1];
    for (let k = 0; k < rects.length; k += 4) {
      const l = rects[k], r = rects[k + 1], t = rects[k + 2], b = rects[k + 3];
      if (minX >= r || maxX <= l || minY >= b || maxY <= t) continue;
      const c0 = Math.max(0, tickAt(xs, W, l) - 1), r0 = Math.max(0, tickAt(ys, H, t) - 1);
      for (let j = r0; j < H && ys[j] < b; j++) {
        const rowBase = j * W, yj = ys[j], ygt = yj > t, dy = j + 1 < H ? Math.max(0, Math.min(ys[j + 1], b) - Math.max(yj, t)) : 0;
        for (let i = c0; i < W && xs[i] < r; i++) {
          const xi = xs[i];
          if (i + 1 < W && ygt) right[rowBase + i] += rate * Math.max(0, Math.min(xs[i + 1], r) - Math.max(xi, l));
          if (dy > 0 && xi > l) down[rowBase + i] += rate * dy;
        }
      }
    }
  }
}

/** 两个分组之间的线要避开的东西：两组自己的节点，和其余各处最外层的框。没有框时就是全部节点。 */
export class Worlds {
  constructor(obstacles, boxes) {
    this.obstacles = obstacles;
    this.boxes = boxes;
    this.known = new Map();
    this.members = new Map(); // 分组 → 节点序号；不在任何框里的归到 null，谁都要避开
    if (!boxes.boxes.length) return;
    const framed = new Set(boxes.boxes.map((b) => b.id));
    obstacles.nodes.forEach((n, i) => {
      const group = framed.has(n.group) ? n.group : null;
      if (this.members.has(group)) this.members.get(group).push(i);
      else this.members.set(group, [i]);
    });
  }

  between(groupA, groupB) {
    const { obstacles, boxes, members, known } = this;
    if (!boxes.boxes.length) return obstacles;
    const key = groupA < groupB ? groupA + '\n' + groupB : groupB + '\n' + groupA;
    let world = known.get(key);
    if (!world) {
      const inside = [...new Set([null, groupA, groupB])].flatMap((group) => members.get(group) || []);
      known.set(key, world = obstacles.part(inside, boxes.outerBoxes(groupA, groupB)));
    }
    return world;
  }
}

/** 手工直线上的控制点不是路口。只合并同向线段，保留折返实际画过的范围。 */
export function crossingVertices(points) {
  const vertices = [];
  for (const p of points) {
    const a = vertices.at(-2), b = vertices.at(-1);
    if (b && b[0] === p[0] && b[1] === p[1]) continue;
    if (a && ((a[0] === b[0] && b[0] === p[0] && (b[1] - a[1]) * (p[1] - b[1]) > 0) ||
        (a[1] === b[1] && b[1] === p[1] && (b[0] - a[0]) * (p[0] - b[0]) > 0))) vertices.pop();
    vertices.push(p);
  }
  return vertices;
}

// 一段线可参与的判断。严格正交、没有共线折点的折线几种口径完全一致，只登记一次。
const PLACED = 1; // 占用通道：长度超过半像素，坐标取起点
const OVERLAP = 2; // 异样式共线：坐标严格相等才算横线
const DRAWN = 4; // 画面上的线：交点、占线长度；先并掉同向共线的折点，坐标取两端平均
const EVERY = PLACED | OVERLAP | DRAWN;

const isPlain = (points) => {
  let previous = -1;
  for (let i = 1; i < points.length; i++) {
    const dx = Math.abs(points[i][0] - points[i - 1][0]), dy = Math.abs(points[i][1] - points[i - 1][1]);
    const axis = dy === 0 && dx > 0.5 ? 0 : dx === 0 && dy > 0.5 ? 1 : -1;
    if (axis < 0 || axis === previous) return false;
    previous = axis;
  }
  return true;
};

/** 走向完全相同（含反向）的折线重叠绘制，画面上是同一条线。 */
function sameTrack(A, B) {
  const n = A.length;
  if (n !== B.length) return false;
  let forward = true, backward = true;
  for (let i = 0; i < n && (forward || backward); i++) {
    const p = A[i], q = B[i], r = B[n - 1 - i];
    forward &&= p[0] === q[0] && p[1] === q[1];
    backward &&= p[0] === r[0] && p[1] === r[1];
  }
  return forward || backward;
}

/** 坐标归并到百万分之一像素，口径与 toFixed(6) 相同 */
function micro(v) {
  const scaled = v * 1e6, r = Math.round(scaled);
  if (Math.abs(Math.abs(scaled - r) - 0.5) < 1e-3) return Math.round(Number(v.toFixed(6)) * 1e6);
  return r || (v < 0 ? -0.5 : 0);
}

/** 升序的前 count 个数里，第一个不小于 v 的位置；都小就取最后一个 */
export const tickAt = (ticks, count, v) => {
  let lo = 0, hi = count - 1;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (ticks[m] < v) lo = m + 1;
    else hi = m;
  }
  return lo;
};

/** 升序的整数里第一个不小于 v 的位置，没有就是末尾 */
function firstFrom(list, v) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (list[m] < v) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** 画面上宽 2px 的线槽；同槽的线画出来是重合的 */
export const lineOf = (at) => Math.round(Math.round(at) / 2);
const drop = (list, item) => { list.splice(list.indexOf(item), 1); };

// 计分查询的工作区，只在一次调用内有效
const hits = [], crossed = { x: [], lo: [], hi: [], at: [] }, parts = { axis: [], slot: [], lo: [], hi: [] };

let tolls = new Float64Array(0); // 标价时每条坐标线上各段、各格点的过线费，见 priceLines

/** 一段从未画过的线里，画面占线与走线长度各占的代价，与 routeScore 的权重同比 */
const DRAWN_SHARE = 0.8;

/**
 * 已布折线的线段索引：按 2px 线槽查平行线，按方格查交点，按两端位置查重复路径。
 * 除 near / foreign 外的计分查询都以「其余折线」为底，self 是被替换的那条。
 */
export class RouteIndex {
  static PLACED = PLACED;
  static OVERLAP = OVERLAP;

  /**
   * @param {{minX,maxX,minY,maxY}} extent 画面范围；超出的坐标并入首尾线槽，只影响速度
   * @param {object} [opts] scored 时另建交点与重复路径的索引；styles 与另一份索引共用样式编号
   */
  constructor(extent, { scored = false, styles = new Map() } = {}) {
    const { minX, maxX, minY, maxY } = Number.isFinite(extent.minX + extent.maxX + extent.minY + extent.maxY)
      ? extent : { minX: 0, maxX: 0, minY: 0, maxY: 0 };
    this.first = [Math.round(minY / 2) - 32, Math.round(minX / 2) - 32];
    this.last = [Math.min(65535, Math.round((maxY - minY) / 2) + 64), Math.min(65535, Math.round((maxX - minX) / 2) + 64)];
    this.slots = [new Array(this.last[0] + 1), new Array(this.last[1] + 1)];
    this.at = [];
    this.lo = [];
    this.hi = [];
    this.owner = [];
    this.style = [];
    this.use = [];
    this.axis = [];
    this.styles = styles;
    this.population = []; // 各样式的条数
    this.routes = []; // 按登记顺序
    this.scored = scored;
    if (scored) {
      this.left = minX - CELL;
      this.top = minY - CELL;
      this.cols = Math.min(512, Math.ceil((maxX - minX) / CELL) + 2);
      this.rows = Math.min(512, Math.ceil((maxY - minY) / CELL) + 2);
      this.cells = new Array(this.cols * this.rows * 2);
      this.ends = new Map();
      this.busy = [[], []]; // 有线的线槽，升序
      // 各线槽里线段的并集，换线后按需重算：不分样式的交点区间，和分样式的画面占线
      this.runs = [new Array(this.last[0] + 1), new Array(this.last[1] + 1)];
      this.covers = [new Array(this.last[0] + 1), new Array(this.last[1] + 1)];
    }
  }

  slot(axis, at) {
    return Math.max(0, Math.min(this.last[axis], lineOf(at) - this.first[axis]));
  }

  styleOf(edge) {
    const key = trackKey(edge);
    let k = this.styles.get(key);
    if (k === undefined) this.styles.set(key, k = this.styles.size);
    return k;
  }

  push(axis, at, lo, hi, owner, style, use) {
    // 换线时先用这条边自己腾出的编号，反复更换不会越积越多
    const route = this.routes[owner], k = route?.spare.length ? route.spare.pop() : this.at.length;
    const slot = this.slot(axis, at), list = this.slots[axis][slot];
    this.at[k] = at;
    this.lo[k] = lo;
    this.hi[k] = hi;
    this.owner[k] = owner;
    this.style[k] = style;
    this.use[k] = use;
    this.axis[k] = axis;
    route?.segments.push(k);
    if (this.scored) {
      this.runs[axis][slot] = this.covers[axis][slot] = undefined;
      if (!list?.length) {
        const busy = this.busy[axis];
        let i = busy.length;
        busy.push(slot);
        for (; i > 0 && busy[i - 1] > slot; i--) busy[i] = busy[i - 1];
        busy[i] = slot;
      }
    }
    if (list === undefined) this.slots[axis][slot] = [k];
    else {
      // 槽内按下界升序，求并集时一趟扫完
      let i = list.length;
      list.push(k);
      for (; i > 0 && this.lo[list[i - 1]] > lo; i--) list[i] = list[i - 1];
      list[i] = k;
    }
    if (this.scored && use & DRAWN && hi - lo > 1) {
      this.tread(axis, at, lo, hi);
      for (let c = this.cell, n = this.count; n > 0; n--, c += this.stride) {
        if (this.cells[c] === undefined) this.cells[c] = [k];
        else this.cells[c].push(k);
      }
    }
  }

  /** 线段经过的方格：首格 cell、步长 stride、格数 count。编号最低位区分横竖，异或 1 就是与它垂直的那一格。 */
  tread(axis, at, lo, hi) {
    const { cols, rows, left, top } = this;
    const col = (x) => Math.max(0, Math.min(cols - 1, Math.floor((x - left) / CELL)));
    const row = (y) => Math.max(0, Math.min(rows - 1, Math.floor((y - top) / CELL)));
    const first = axis ? row(lo) : col(lo);
    this.count = (axis ? row(hi) : col(hi)) - first + 1;
    this.stride = axis ? 2 * cols : 2;
    this.cell = axis ? (first * cols + col(at)) * 2 + 1 : (row(at) * cols + first) * 2;
  }

  /** 登记一条只占通道、不属于任何边的线段。 */
  lane(axis, at, from, to) {
    if (Math.abs(to - from) >= 0.5) this.push(axis, at, Math.min(from, to), Math.max(from, to), -1, -1, PLACED);
  }

  /** 登记调用方已算好的线段（collectSegments 的结果）。 */
  occupy({ h = [], v = [], edges = [] }) {
    for (const s of h) this.push(0, s.y, s.x1, s.x2, -1, -1, PLACED);
    for (const s of v) this.push(1, s.x, s.y1, s.y2, -1, -1, PLACED);
    for (const e of edges) this.add(e, e.points, OVERLAP);
  }

  /** 登记一条边的折线，返回它的编号；uses 是参与的判断。 */
  add(edge, points = edge.points, uses = EVERY) {
    const owner = this.routes.length, style = this.styleOf(edge), route = { edge, points: points || [], style, uses, segments: [], spare: [] };
    this.population[style] = (this.population[style] || 0) + 1;
    this.routes.push(route);
    this.draw(owner);
    return owner;
  }

  /** 换掉一条边的折线。 */
  replace(owner, points) {
    const route = this.routes[owner];
    for (const k of route.segments) {
      const axis = this.axis[k];
      this.vacate(axis, this.slot(axis, this.at[k]), k);
      if (this.scored && this.use[k] & DRAWN && this.hi[k] - this.lo[k] > 1) {
        this.tread(axis, this.at[k], this.lo[k], this.hi[k]);
        for (let c = this.cell, n = this.count; n > 0; n--, c += this.stride) drop(this.cells[c], k);
      }
    }
    if (this.scored && route.points.length && route.uses & DRAWN) drop(this.ends.get(this.endsKey(route.points, route.style)), owner);
    route.spare.push(...route.segments.reverse());
    route.segments = [];
    route.points = points;
    this.draw(owner);
  }

  /** 把线段从线槽里撤下 */
  vacate(axis, slot, k) {
    const list = this.slots[axis][slot];
    drop(list, k);
    if (!this.scored) return;
    this.runs[axis][slot] = this.covers[axis][slot] = undefined;
    if (!list.length) drop(this.busy[axis], slot);
  }

  draw(owner) {
    const { points, style, uses } = this.routes[owner];
    this.trace(points, owner, style, uses);
    if (this.scored && uses & DRAWN) {
      this.routes[owner].track = isPlain(points) ? points : crossingVertices(points);
      if (points.length) {
        const key = this.endsKey(points, style);
        if (this.ends.has(key)) this.ends.get(key).push(owner);
        else this.ends.set(key, [owner]);
      }
    }
  }

  trace(points, owner, style, uses) {
    if (isPlain(points)) {
      for (let i = 1; i < points.length; i++) {
        const p = points[i - 1], q = points[i], axis = p[1] === q[1] ? 0 : 1;
        this.push(axis, p[1 - axis], Math.min(p[axis], q[axis]), Math.max(p[axis], q[axis]), owner, style, uses);
      }
      return;
    }
    const each = (pts, use) => {
      for (let i = 1; i < pts.length; i++) {
        const p = pts[i - 1], q = pts[i], dx = Math.abs(p[0] - q[0]), dy = Math.abs(p[1] - q[1]);
        let axis = dy < 0.5 ? 0 : dx < 0.5 ? 1 : -1, at = (p[1 - axis] + q[1 - axis]) / 2;
        if (use === PLACED) {
          axis = dy < 0.5 && dx > 0.5 ? 0 : dx < 0.5 && dy > 0.5 ? 1 : -1;
          at = p[1 - axis];
        } else if (use === OVERLAP) {
          axis = p[1] === q[1] ? 0 : 1;
          at = q[1 - axis];
        }
        if (axis >= 0) this.push(axis, at, Math.min(p[axis], q[axis]), Math.max(p[axis], q[axis]), owner, style, use);
      }
    };
    if (uses & PLACED) each(points, PLACED);
    if (uses & OVERLAP) each(points, OVERLAP);
    if (uses & DRAWN) each(crossingVertices(points), DRAWN);
  }

  checkpoint() { return { segments: this.at.length, routes: this.routes.length }; }

  /** 撤掉 checkpoint 之后登记的通道和折线；其间不能更换更早的折线。 */
  restore({ segments, routes }) {
    while (this.routes.length > routes) this.population[this.routes.pop().style]--;
    while (this.at.length > segments) {
      const k = this.at.length - 1, axis = this.axis[k];
      this.vacate(axis, this.slot(axis, this.at[k]), k);
      this.at.pop();
      this.lo.pop();
      this.hi.pop();
      this.owner.pop();
      this.style.pop();
      this.use.pop();
      this.axis.pop();
    }
  }

  hasForeign(style) { return this.routes.length > (this.population[style] || 0); }

  /** 附近（不足 NEAR）有没有平行通道与 [lo, hi] 重叠。 */
  near(axis, at, lo, hi, self = -2) {
    const slots = this.slots[axis];
    for (let s = this.slot(axis, at - NEAR), end = this.slot(axis, at + NEAR); s <= end; s++) {
      const list = slots[s];
      if (list === undefined) continue;
      for (let i = 0; i < list.length; i++) {
        const k = list[i];
        if (Math.abs(this.at[k] - at) < NEAR && lo < this.hi[k] + 4 && hi > this.lo[k] - 4 &&
            this.use[k] & PLACED && this.owner[k] !== self) return true;
      }
    }
    return false;
  }

  /** 与折线共线的其他样式的边，按登记顺序；exempt 里的编号不算。 */
  foreign(points, style, self = -2, exempt = null) {
    const found = [];
    if (!this.hasForeign(style)) return found;
    for (let i = 1; i < points.length; i++) {
      const p = points[i - 1], q = points[i], axis = p[1] === q[1] ? 0 : 1, at = q[1 - axis];
      const lo = Math.min(p[axis], q[axis]), hi = Math.max(p[axis], q[axis]);
      for (let s = this.slot(axis, at - 0.5), end = this.slot(axis, at + 0.5); s <= end; s++) {
        const list = this.slots[axis][s];
        if (list === undefined) continue;
        for (let j = 0; j < list.length; j++) {
          const k = list[j], o = this.owner[k];
          if (this.use[k] & OVERLAP && this.style[k] !== style && o !== self && !exempt?.has(o) && Math.abs(this.at[k] - at) < 0.5 &&
              Math.min(hi, this.hi[k]) > Math.max(lo, this.lo[k]) && !found.includes(o)) found.push(o);
        }
      }
    }
    return found.sort((a, b) => a - b);
  }

  /** 与 [lo, hi] 重叠、离 at 不超过 reach 的其他样式的平行线段，各为 [axis, at, lo, hi] */
  foreignLanes(axis, at, lo, hi, reach, style, self = -2, exempt = null) {
    const found = [];
    for (let s = this.slot(axis, at - reach), end = this.slot(axis, at + reach); s <= end; s++) {
      const list = this.slots[axis][s];
      if (list === undefined) continue;
      for (const k of list) {
        if (this.use[k] & OVERLAP && this.style[k] !== style && this.owner[k] !== self && !exempt?.has(this.owner[k]) && Math.abs(this.at[k] - at) <= reach &&
            Math.min(hi, this.hi[k]) > Math.max(lo, this.lo[k])) found.push([axis, this.at[k], this.lo[k], this.hi[k]]);
      }
    }
    return found;
  }

  /** 是否存在与 [lo, hi] 重叠、离 at 不超过 reach 的其他样式平行线段（零数组分配） */
  hasForeignLane(axis, at, lo, hi, reach, style, self = -2, exempt = null) {
    for (let s = this.slot(axis, at - reach), end = this.slot(axis, at + reach); s <= end; s++) {
      const list = this.slots[axis][s];
      if (list === undefined) continue;
      for (let i = 0; i < list.length; i++) {
        const k = list[i];
        if (this.use[k] & OVERLAP && this.style[k] !== style && this.owner[k] !== self && !exempt?.has(this.owner[k]) && Math.abs(this.at[k] - at) <= reach &&
            Math.min(hi, this.hi[k]) > Math.max(lo, this.lo[k])) return true;
      }
    }
    return false;
  }

  // ---- 计分查询：画上这条折线会怎样；它自己若已登记，要先撤下 ----

  endsKey(points, style) {
    const p = points[0], q = points[points.length - 1];
    return Math.imul(Math.imul(Math.imul(Math.imul(Math.round(p[0]), 31) + Math.round(p[1]) | 0, 1009) + Math.round(q[0]) | 0, 31) +
      Math.round(q[1]) | 0, 101) + style | 0;
  }

  /** 有没有另一条同样式的折线与它逐点相同（取整到像素）；这样的线画出来是一条，折弯和线长只计一次。 */
  repeats(points, style) {
    return !!this.ends.get(this.endsKey(points, style))?.some((o) => {
      const other = this.routes[o];
      return other.style === style && other.points.length === points.length && points.every((p, i) =>
        Math.round(p[0]) === Math.round(other.points[i][0]) && Math.round(p[1]) === Math.round(other.points[i][1]));
    });
  }

  /** 与线段内部相交的垂直线段，按沿线位置排序写入 found。lo/hi 已扣除两端的半像素。 */
  crossers(axis, at, lo, hi, found) {
    const { cells, at: AT, lo: LO, hi: HI } = this;
    found.length = 0;
    this.tread(axis, at, lo, hi);
    for (let c = this.cell ^ 1, n = this.count; n > 0; n--, c += this.stride) {
      const list = cells[c];
      if (list === undefined) continue;
      for (let i = 0; i < list.length; i++) {
        const k = list[i], x = AT[k];
        if (!(x > lo && x < hi && at > LO[k] + 0.5 && at < HI[k] - 0.5)) continue;
        let j = found.length;
        found.push(k);
        for (; j > 0 && AT[found[j - 1]] > x; j--) found[j] = found[j - 1];
        found[j] = k;
      }
    }
    return found;
  }

  /** 与线段同在一条直线上、有重合的折线 */
  alongside(axis, at, lo, hi) {
    const found = [], line = micro(at);
    for (let s = this.slot(axis, at - 1e-6), end = this.slot(axis, at + 1e-6); s <= end; s++) {
      for (const k of this.slots[axis][s] || []) {
        if (this.use[k] & DRAWN && micro(this.at[k]) === line && this.lo[k] < hi && this.hi[k] > lo) found.push(k);
      }
    }
    return found;
  }

  /**
   * 加上这条折线会新增多少个交点。
   * 几条线在同一处相交只算一个点，其余线路之间已有的交点不算新增。
   * @param {Array} track 已并掉同向共线折点的折线
   */
  newJunctions(track) {
    const { at: AT, owner, routes } = this;
    let count = 0, counted = null;
    for (let i = 1; i < track.length; i++) {
      const p = track[i - 1], q = track[i], axis = drawnAxis(p, q);
      if (axis < 0) continue;
      const at = (p[1 - axis] + q[1 - axis]) / 2, lo = Math.min(p[axis], q[axis]) + 0.5, hi = Math.max(p[axis], q[axis]) - 0.5;
      if (lo >= hi) continue;
      this.crossers(axis, at, lo, hi, hits);
      let shared = null;
      for (let from = 0, to; from < hits.length; from = to) {
        const mark = micro(AT[hits[from]]);
        let other = !sameTrack(routes[owner[hits[from]]].track, track);
        for (to = from + 1; to < hits.length && (AT[hits[to]] === AT[hits[from]] || micro(AT[hits[to]]) === mark); to++) {
          other ||= !sameTrack(routes[owner[hits[to]]].track, track);
        }
        if (!other) continue;
        // 与别的线共用这一段时，这里可能早就是交点
        shared ||= this.alongside(axis, at, lo - 0.5, hi + 0.5);
        if (shared.length && this.crossedBefore(shared, from, to)) continue;
        // 折线自己绕回来时，两段可能经过同一个点；三段以内不会
        if (track.length > 4 || counted) {
          const x = axis ? micro(at) : mark, y = axis ? mark : micro(at);
          counted ||= [];
          if (counted.some((c) => c[0] === x && c[1] === y)) continue;
          counted.push([x, y]);
        }
        count++;
      }
    }
    return count;
  }

  /** hits[from, to) 与 shared 里的某条线是否已经在此相交 */
  crossedBefore(shared, from, to) {
    const { at: AT, lo: LO, hi: HI, owner, routes } = this;
    for (const c of shared) for (let i = from; i < to; i++) {
      const k = hits[i];
      if (AT[k] > LO[c] + 0.5 && AT[k] < HI[c] - 0.5 && AT[c] > LO[k] + 0.5 && AT[c] < HI[k] - 0.5 &&
          owner[c] !== owner[k] && !sameTrack(routes[owner[c]].track, routes[owner[k]].track)) return true;
    }
    return false;
  }

  /** 折线中间各段两旁 reach 以内、与它并行的同样式线段，坐标加进 lines */
  beside(points, style, reach, lines) {
    const { at: AT, lo: LO, hi: HI, use, style: styles } = this;
    for (let i = 2; i < points.length - 1; i++) {
      const p = points[i - 1], q = points[i], axis = p[1] === q[1] ? 0 : 1, at = q[1 - axis], lo = Math.min(p[axis], q[axis]), hi = Math.max(p[axis], q[axis]);
      for (let s = this.slot(axis, at - reach), end = this.slot(axis, at + reach); s <= end; s++) {
        const list = this.slots[axis][s];
        if (list === undefined) continue;
        for (let j = 0, last = NaN; j < list.length; j++) {
          const k = list[j];
          if (AT[k] === last || styles[k] !== style || !(use[k] & DRAWN) || Math.min(hi, HI[k]) - Math.max(lo, LO[k]) < 16 || Math.abs(AT[k] - at) > reach) continue;
          lines[axis].push(last = AT[k]);
        }
      }
    }
  }

  /** 线槽里同一坐标上的线段并成的区间，两端各扣半像素：[坐标, 下界, 上界, …] */
  union(axis, slot) {
    let runs = this.runs[axis][slot];
    if (runs) return runs;
    const { at: AT, lo: LO, hi: HI, use } = this, list = this.slots[axis][slot] || [];
    this.runs[axis][slot] = runs = [];
    for (let i = 0; i < list.length; i++) {
      const k = list[i], x = AT[k], lo = LO[k] + 0.5, hi = HI[k] - 0.5;
      if (!(use[k] & DRAWN) || hi <= lo) continue;
      // 线段按下界升序，只可能接在同一坐标最后那个区间后面
      let r = runs.length - 3;
      while (r >= 0 && Math.abs(runs[r] - x) >= 1e-6) r -= 3;
      if (r >= 0 && lo <= runs[r + 2]) runs[r + 2] = Math.max(runs[r + 2], hi);
      else runs.push(x, lo, hi);
    }
    return runs;
  }

  /**
   * 给网格标价：沿同样式的线走省去画面占线那一份，每穿过一条已画的线加 toll。
   * 几条线合成的干线按并集算一处交点；沿着已有的线走时，它的交点早就在画面上，不再收费。
   */
  price({ W, H, xs, ys, right, down, passRow, passColumn }, style, toll) {
    this.priceLines(0, ys, H, W, xs, W, 1, right, passRow, style, toll);
    this.priceLines(1, xs, W, 1, ys, H, W, down, passColumn, style, toll);
  }

  /** axis 方向的 m 条坐标线，被 n 个刻度切成段；第 j 条线第 i 段的价在 step[j * across + i * along] */
  priceLines(axis, lines, m, across, ticks, n, along, step, pass, style, toll) {
    const min = ticks[0], max = ticks[n - 1], first = lines[0], end = lines[m - 1];
    const rowStride = 2 * n;
    const colStride = 2 * (m + 1);
    const size = axis ? n * colStride : (m + 1) * rowStride;

    // 一条已画的线与连续的几条坐标线相交：只在首尾记一笔，最后顺着坐标线的次序累加
    const { x: X, lo: LO, hi: HI, at: AT } = crossed, crossing = 1 - axis, busy = this.busy[crossing], last = this.slot(crossing, max);
    let count = 0, i = 0, minFrom = m, minI = n, maxI = -1;
    for (let b = firstFrom(busy, this.slot(crossing, min)); b < busy.length && busy[b] <= last; b++) {
      const runs = this.union(crossing, busy[b]);
      effort.lines += runs.length / 3;
      for (let r = 0; r < runs.length; r += 3) {
        const lo = runs[r + 1], hi = runs[r + 2];
        if (hi <= first || lo >= end) continue;
        const x = runs[r];
        while (i > 0 && ticks[i] > x + 1e-6) i--;
        while (i + 1 < n && ticks[i + 1] <= x + 1e-6) i++;
        if (ticks[i] > x + 1e-6) continue;
        let from = tickAt(lines, m, lo), to = tickAt(lines, m, hi);
        if (lines[from] <= lo) from++;
        if (lines[to] < hi) to++;
        if (from >= to) continue;
        if (count === 0) {
          if (tolls.length < size) tolls = new Float64Array(2 * size);
          tolls.fill(0, 0, size);
        }
        // 正好落在刻度上的算直穿格点，记在单数位
        const atBit = x - ticks[i] >= 1e-6 ? 0 : 1;
        const at = 2 * i + atBit;
        if (axis) {
          // 竖向改为行优先差分布局，累加阶段按行顺序写 down/passColumn，避免跨步长 W 缓存失效
          if (i < minI) minI = i;
          if (i > maxI) maxI = i;
          const base = i * colStride + atBit;
          tolls[base + 2 * from] += toll;
          tolls[base + 2 * to] -= toll;
        } else {
          if (from < minFrom) minFrom = from;
          tolls[rowStride * from + at] += toll;
          tolls[rowStride * to + at] -= toll;
        }
        X[count] = x;
        LO[count] = lo;
        HI[count] = hi;
        AT[count++] = at;
      }
    }
    if (count > 0) {
      if (axis) {
        for (let k = minI; k <= maxI; k++) {
          let t = k * colStride, acc0 = 0, acc1 = 0;
          const rowBase = k * along;
          for (let j = 0; j < m; j++, t += 2) {
            acc0 += tolls[t];
            acc1 += tolls[t + 1];
            step[rowBase + j] += acc0;
            pass[rowBase + j] += acc1;
          }
        }
      } else {
        for (let j = minFrom, t = minFrom * rowStride; j < m; j++) {
          const rowBase = j * across;
          for (let k = 0; k < n; k++, t += 2) {
            const t0 = tolls[t], t1 = tolls[t + 1];
            step[rowBase + k] += t0;
            pass[rowBase + k] += t1;
            tolls[t + rowStride] += t0;
            tolls[t + rowStride + 1] += t1;
          }
        }
      }
    }

    for (let j = 0; j < m; j++) {
      const at = lines[j], slot = this.slot(axis, at);
      if (!this.slots[axis][slot]?.length) continue;
      this.discount(axis, at, ticks, n, j * across, along, step, style);
      if (count === 0) continue;
      // 沿着已有的线走时，它的交点早就在画面上，收过的退回
      const runs = this.union(axis, slot);
      for (let r = 0; r < runs.length; r += 3) {
        const lo = runs[r + 1], hi = runs[r + 2];
        if (Math.abs(runs[r] - at) >= 1e-6 || hi <= min || lo >= max) continue;
        // X 按 2px 的线槽排好序，槽内不一定
        for (let c = tickAt(X, count, lo - 2); c < count && X[c] < hi + 2; c++) {
          if (X[c] > lo && X[c] < hi && at > LO[c] && at < HI[c]) (AT[c] & 1 ? pass : step)[j * across + (AT[c] >> 1) * along] -= toll;
        }
      }
    }
  }

  /** 坐标线上已有同样式的线时，重合的长度减价 */
  discount(axis, at, ticks, n, offset, along, step, style) {
    const spans = this.cover(axis, lineOf(at), style), min = ticks[0], max = ticks[n - 1];
    for (let s = 0; s < spans.length && spans[s] < max; s += 2) {
      const lo = spans[s], hi = spans[s + 1];
      if (hi <= min) continue;
      for (let i = Math.max(0, tickAt(ticks, n, lo) - 1); i + 1 < n && ticks[i] < hi; i++) {
        const overlap = Math.min(hi, ticks[i + 1]) - Math.max(lo, ticks[i]);
        if (overlap > 0) step[offset + i * along] -= DRAWN_SHARE * overlap;
      }
    }
  }

  /** 加上这条折线，同样式的画面占线会增加多少；与已有干线重合的部分不计，间隙不超过 1px 的视为连着。 */
  spread(track, style) {
    const { axis: A, slot: S, lo: B, hi: E } = parts;
    let count = 0, total = 0;
    for (let i = 1; i < track.length; i++) {
      const p = track[i - 1], q = track[i], axis = drawnAxis(p, q);
      if (axis < 0) continue;
      A[count] = axis;
      S[count] = lineOf((p[1 - axis] + q[1 - axis]) / 2);
      B[count] = Math.min(p[axis], q[axis]);
      E[count] = Math.max(p[axis], q[axis]);
      count++;
    }
    for (let i = 0; i < count; i++) {
      const same = [];
      for (let j = 0; j < count; j++) if (A[j] === A[i] && S[j] === S[i]) same.push(j);
      if (same[0] !== i) continue; // 前面已经一起算过
      const old = this.cover(A[i], S[i], style), mine = same.map((j) => [B[j], E[j]]);
      total += same.length === 1 ? uncovered(old, B[i], E[i]) : covered([...pairs(old), ...mine]) - covered(pairs(old));
    }
    return total;
  }

  /** 画在同一条线（宽 2px）上的同样式线段的并集，间隙不超过 1px 的连成一段：[下界, 上界, …] 升序 */
  cover(axis, line, style) {
    const slot = Math.max(0, Math.min(this.last[axis], line - this.first[axis]));
    // 超出画面范围的坐标都挤在首尾线槽里，混着几条线，不留存
    const known = slot === 0 || slot === this.last[axis] ? [] : this.covers[axis][slot] ||= [];
    if (known[style]) return known[style];
    const spans = known[style] = [];
    for (const k of this.slots[axis][slot] || []) {
      if (this.style[k] !== style || !(this.use[k] & DRAWN) || lineOf(this.at[k]) !== line) continue;
      const n = spans.length;
      if (n && this.lo[k] <= spans[n - 1] + 1) spans[n - 1] = Math.max(spans[n - 1], this.hi[k]);
      else spans.push(this.lo[k], this.hi[k]);
    }
    return spans;
  }
}

/** 并好的区间 [下界, 上界, …] 里加进 [lo, hi]，总长增加多少 */
function uncovered(spans, lo, hi) {
  let from = lo, to = hi, drawn = 0;
  for (let i = 0; i < spans.length && spans[i] <= hi + 1; i += 2) {
    if (spans[i + 1] < lo - 1) continue;
    from = Math.min(from, spans[i]);
    to = Math.max(to, spans[i + 1]);
    drawn += spans[i + 1] - spans[i];
  }
  return to - from - drawn;
}

const pairs = (spans) => Array.from({ length: spans.length / 2 }, (_, i) => [spans[2 * i], spans[2 * i + 1]]);

/** 若干区间的总覆盖长度，间隙不超过 1px 的连成一段；逐段累加到 total 上 */
export function covered(spans, total = 0) {
  if (!spans.length) return total;
  if (spans.length > 1) spans.sort((a, b) => a[0] - b[0]);
  let [lo, hi] = spans[0];
  for (const [a, b] of spans) {
    if (a <= hi + 1) hi = Math.max(hi, b);
    else {
      total += hi - lo;
      lo = a;
      hi = b;
    }
  }
  return total + (hi - lo);
}
