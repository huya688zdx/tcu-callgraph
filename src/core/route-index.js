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
const CELL = 96; // 交点查询的方格边长

/** 相同样式的虚线按世界坐标同相描边，可以汇流；虚线、实线和不同颜色分别占用走廊。 */
export const edgeStyleKey = (e) => `${e.kind === 'var' || e.kind === 'dataflow' || e.kind?.startsWith('df-') ? e.kind : 'direct'}|${e.change || 'existing'}${e.color ? '|' + e.color.toLowerCase() : ''}`;

/**
 * 线段方向统一用 axis 表示：0 为横线（at 是 y，lo/hi 是 x），1 为竖线（at 是 x，lo/hi 是 y）。
 * 折线点 p 在 axis 方向上的坐标就是 p[axis]，固定坐标是 p[1 - axis]。
 */

/** 单段线是否穿过矩形内部（四边各留 eps）。 */
export function segmentCrossesBody(axis, at, lo, hi, n, eps = 0.5) {
  const x0 = n.x + eps, x1 = n.x + n.w - eps, y0 = n.y + eps, y1 = n.y + n.h - eps;
  if (x1 <= x0 || y1 <= y0) return false;
  return axis ? at > x0 && at < x1 && hi > y0 && lo < y1 : at > y0 && at < y1 && hi > x0 && lo < x1;
}

/**
 * 矩形按主轴分带，带内按副轴下界排序：一条线段只查它落在的那条带。
 * rect 每四个数一个开矩形 [xLo, xHi, yLo, yHi]；横线查行带（main=2），竖线查列带（main=0）。
 */
class Bands {
  constructor(rect, main) {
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

  /** 从第 k 项（缺省为带首）起，第一个与线段 (lo, hi) @ at 相交的框在带内的位置；没有则 -1。 */
  next(at, lo, hi, k = -1) {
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

/** 节点障碍：四周留 CLEAR，回答「这段横线 / 竖线撞不撞节点」。 */
export class ObstacleIndex {
  constructor(nodes) {
    const rect = new Float64Array(nodes.length * 4);
    this.nodes = nodes;
    this.numbers = new Map(); // id → 编号；同 id 的节点共用编号，取最后一个作代表
    this.numberOf = new Int32Array(nodes.length);
    this.list = [];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i], o = i * 4;
      let k = this.numbers.get(n.id);
      if (k === undefined) this.numbers.set(n.id, k = this.numbers.size);
      this.numberOf[i] = k;
      this.list[k] = n;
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
    // 按需生成的通道坐标：节点间空档、节点两侧、寻路网格
    this.gaps = [null, null];
    this.outlines = [null, null];
    this.grids = [null, null];
  }

  get(id) { return this.list[this.numbers.get(id)]; }

  /** 节点编号；查询时用编号表示要忽略的节点。 */
  number(id) { return this.numbers.get(id) ?? -1; }

  /** 线段是否撞到节点。a、b 是要忽略的编号（通常为两端），more 是更多要忽略的编号集合。 */
  blocked(axis, at, lo, hi, a = -1, b = -1, more = null) {
    const bands = axis ? this.cols : this.rows;
    for (let k = bands.next(at, lo, hi); k >= 0; k = bands.next(at, lo, hi, k + 1)) {
      const n = this.numberOf[bands.who[k]];
      if (n !== a && n !== b && !more?.has(n)) return true;
    }
    return false;
  }

  /** 依次取出挡住线段的节点；index 是节点的输入序，供调用方按输入顺序取舍。 */
  eachBlocker(axis, at, lo, hi, a, b, visit) {
    const bands = axis ? this.cols : this.rows;
    for (let k = bands.next(at, lo, hi); k >= 0; k = bands.next(at, lo, hi, k + 1)) {
      const index = bands.who[k], n = this.numberOf[index];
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
  crossesBody(points) { return crossesBodies(this.rows, this.cols, points, this.nodes, () => true); }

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

  /** 紧贴节点两侧的通道坐标，升序；order 是「节点输入序 × 2 + 侧」。 */
  outline(axis) {
    if (!this.outlines[axis]) {
      const sides = [];
      this.nodes.forEach((n, i) => {
        const lo = axis ? n.x : n.y, size = axis ? n.w : n.h;
        sides.push({ at: lo - CLEAR - 0.5, order: 2 * i }, { at: lo + size + CLEAR + 0.5, order: 2 * i + 1 });
      });
      this.outlines[axis] = sides.sort((u, v) => u.at - v.at || u.order - v.order);
    }
    return this.outlines[axis];
  }

  /** 寻路网格的坐标：节点外扩安全间隙后再让 1px，升序去重。 */
  ticks(axis) {
    if (!this.grids[axis]) {
      const all = [];
      for (const n of this.nodes) {
        const lo = axis ? n.x : n.y, size = axis ? n.w : n.h;
        all.push(lo - CLEAR - 1, lo + size + CLEAR + 1);
      }
      all.sort((u, v) => u - v);
      this.grids[axis] = all.filter((v, i) => !i || v !== all[i - 1]);
    }
    return this.grids[axis];
  }
}

function crossesBodies(rows, cols, points, rects, counts) {
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1], q = points[i], axis = Math.abs(p[1] - q[1]) < 0.5 ? 0 : 1;
    if (axis && Math.abs(p[0] - q[0]) >= 0.5) continue;
    const bands = axis ? cols : rows, at = p[1 - axis];
    const lo = Math.min(p[axis], q[axis]), hi = Math.max(p[axis], q[axis]);
    for (let k = bands.next(at, lo, hi); k >= 0; k = bands.next(at, lo, hi, k + 1)) {
      const w = bands.who[k];
      if (counts(w) && segmentCrossesBody(axis, at, lo, hi, rects[w])) return true;
    }
  }
  return false;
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

  /** 两个分组之间的连线是否穿过无关的框。 */
  crossed(points, groupA, groupB) {
    const a = this.chain(groupA), b = this.chain(groupB);
    return this.boxes.length > 0 && crossesBodies(this.rows, this.cols, points, this.boxes, (i) => !this.owns(a, b, i));
  }

  crossedOuter(points, groupA, groupB) {
    const a = this.chain(groupA), b = this.chain(groupB);
    return this.boxes.length > 0 && crossesBodies(this.rows, this.cols, points, this.boxes, (i) => this.outer(a, b, i));
  }

  outerBoxes(groupA, groupB) {
    const a = this.chain(groupA), b = this.chain(groupB);
    return this.boxes.filter((_, i) => this.outer(a, b, i));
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

// 一段线可参与的判断。严格正交、没有共线折点的折线四种口径完全一致，只登记一次。
const PLACED = 1; // 占用通道：长度超过半像素，坐标取起点
const OVERLAP = 2; // 异样式共线：坐标严格相等才算横线
const DRAWN = 4; // 画面占线：按原折点，坐标取两端平均
const JUNCTION = 8; // 交点：先并掉同向共线的折点
const EVERY = PLACED | OVERLAP | DRAWN | JUNCTION;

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

/** 已布折线的线段索引：按 2px 线槽查平行线。 */
export class RouteIndex {
  static PLACED = PLACED;
  static OVERLAP = OVERLAP;

  /** @param {{minX,maxX,minY,maxY}} extent 画面范围；超出的坐标并入首尾线槽，只影响速度 */
  constructor(extent) {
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
    this.styles = new Map();
    this.population = [];
    this.routes = []; // 按登记顺序
  }

  slot(axis, at) {
    return Math.max(0, Math.min(this.last[axis], Math.round(Math.round(at) / 2) - this.first[axis]));
  }

  styleOf(edge) {
    const key = edgeStyleKey(edge);
    let k = this.styles.get(key);
    if (k === undefined) {
      this.styles.set(key, k = this.styles.size);
      this.population.push(0);
    }
    return k;
  }

  push(axis, at, lo, hi, owner, style, use) {
    const k = this.at.length, slot = this.slot(axis, at), list = this.slots[axis][slot];
    this.at.push(at);
    this.lo.push(lo);
    this.hi.push(hi);
    this.owner.push(owner);
    this.style.push(style);
    this.use.push(use);
    this.axis.push(axis);
    if (list) list.push(k);
    else this.slots[axis][slot] = [k];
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
    const owner = this.routes.length, style = this.styleOf(edge), route = { edge, points: points || [], style, uses, segments: [] };
    this.population[style]++;
    this.routes.push(route);
    this.draw(owner);
    return owner;
  }

  /** 换掉一条边的折线。 */
  replace(owner, points) {
    const route = this.routes[owner];
    for (const k of route.segments) {
      const list = this.slots[this.axis[k]][this.slot(this.axis[k], this.at[k])];
      list.splice(list.indexOf(k), 1);
    }
    route.segments = [];
    route.points = points;
    this.draw(owner);
  }

  draw(owner) {
    const from = this.at.length, { points, style, uses, segments } = this.routes[owner];
    this.trace(points, owner, style, uses);
    for (let k = from; k < this.at.length; k++) segments.push(k);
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
    if (uses & DRAWN) each(points, DRAWN);
    if (uses & JUNCTION) each(crossingVertices(points), JUNCTION);
  }

  /** 退回到登记第 count 段之前的状态；用于撤掉试布时临时占用的通道。 */
  rollback(count) {
    while (this.at.length > count) {
      const k = this.at.length - 1;
      this.slots[this.axis[k]][this.slot(this.axis[k], this.at[k])].pop();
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

  foreignRoutes(style, self = -2) { return this.routes.filter((r, i) => r.style !== style && i !== self); }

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

  /** 与折线共线的其他样式的边，按登记顺序。 */
  foreign(points, style, self = -2) {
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
          if (this.use[k] & OVERLAP && this.style[k] !== style && o !== self && Math.abs(this.at[k] - at) < 0.5 &&
              Math.min(hi, this.hi[k]) > Math.max(lo, this.lo[k]) && !found.includes(o)) found.push(o);
        }
      }
    }
    return found.sort((a, b) => a - b);
  }
}
