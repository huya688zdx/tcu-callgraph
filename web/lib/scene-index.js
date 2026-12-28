/**
 * 场景索引：节点、连线、框的查找表与空间网格，供绘制、命中和关系高亮共用（无 DOM 依赖）。
 *
 * 失效规则只有一条：每次用之前 sync() 把当前视图和上次的快照逐项比较，内容变了才重建。
 * 视图对象会被拖拽、标签面板、状态菜单、撤销、AI 等许多地方就地修改，靠调用方记得「通知我」一定会漏；
 * 2000 个节点全部比较一遍不到半毫秒，换来的是任何改法都不会留下旧画面。
 *   geomRev  位置 / 折线 / 框变了，或节点、连线对象本身被换掉；其中 idRev 是对象被换掉，sizeRev 是函数框大小，
 *            boxRev 是文件框和目录：名称写法、标题位置只跟着自己依赖的那一项重算，拖动函数时不必每帧重来
 *   lookRev  颜色、名称、状态等外观字段变了
 *   labelRev 连线标签的内容或手动偏移变了
 */
import { isDataEdge } from './edge-flow.js';
const CELL = 240;

/** 均匀网格。格子里只存下标，精确判断由调用方完成。 */
export class Grid {
  constructor(cell = CELL) {
    this.cell = cell;
    this.cells = new Map();
    this.seen = [];
    this.pass = 0;
  }

  insert(index, x0, y0, x1, y1) {
    const { cell, cells } = this;
    const cx1 = Math.floor(x1 / cell), cy1 = Math.floor(y1 / cell);
    for (let cx = Math.floor(x0 / cell); cx <= cx1; cx++) for (let cy = Math.floor(y0 / cell); cy <= cy1; cy++) {
      const key = cx * 1048576 + cy, list = cells.get(key);
      if (!list) cells.set(key, [index]);
      else if (list[list.length - 1] !== index) list.push(index);
    }
  }

  /** 取区域内可能相交的下标，每个只出现一次。连续查几个区域时沿用同一个 pass 即可合并去重。 */
  query(x0, y0, x1, y1, out = [], pass = ++this.pass) {
    const { cell, cells, seen } = this;
    const take = (list) => {
      for (const index of list) if (seen[index] !== pass) { seen[index] = pass; out.push(index); }
    };
    const cx0 = Math.floor(x0 / cell), cy0 = Math.floor(y0 / cell), cx1 = Math.floor(x1 / cell), cy1 = Math.floor(y1 / cell);
    // 视口远大于内容时逐格枚举比整表还慢。
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) >= cells.size) { for (const list of cells.values()) take(list); return out; }
    for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) {
      const list = cells.get(cx * 1048576 + cy);
      if (list) take(list);
    }
    return out;
  }

  /** 折线附近（每段外扩 reach）的下标，升序。只多不少，精确判断由调用方完成。 */
  near(points, reach) {
    const out = [], pass = ++this.pass;
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1], [bx, by] = points[i];
      this.query(Math.min(ax, bx) - reach, Math.min(ay, by) - reach, Math.max(ax, bx) + reach, Math.max(ay, by) + reach, out, pass);
    }
    return out.sort((a, b) => a - b);
  }
}

/** 快照比较：值依次写进扁平数组，有一处不同就算变了。fill 返回写到的位置和是否有变化。 */
class Snapshot {
  constructor() { this.values = []; }

  compare(fill, view) {
    const { values } = this;
    const [end, changed] = fill(values, view);
    if (values.length === end) return Boolean(changed);
    values.length = end;
    return true;
  }
}

// 每次重绘都要跑一遍，所以写成逐个字段取值、累加变化标志：按字段名数组循环会慢一个数量级。
const put = (v, i, value) => (v[i] === value ? 0 : (v[i] = value, 1));

/** 对象身份：撤销、重载会换成内容相同的新对象，查找表必须跟着换。 */
function identityValues(v, view) {
  let i = 0, changed = 0;
  for (const list of [view.nodes, view.edges, view.containers, view.groups]) for (const item of list || []) changed |= put(v, i++, item);
  return [i, changed];
}

/** 坐标单独放一个纯数字数组，比和对象混放快几倍。 */
function geometryValues(v, view) {
  let i = 0, changed = 0;
  for (const n of view.nodes) {
    changed |= put(v, i, n.x) | put(v, i + 1, n.y) | put(v, i + 2, n.w) | put(v, i + 3, n.h);
    i += 4;
  }
  for (const e of view.edges) {
    const pts = e.points || [];
    changed |= put(v, i++, pts.length);
    for (let p = 0; p < pts.length; p++, i += 2) changed |= put(v, i, pts[p][0]) | put(v, i + 1, pts[p][1]);
  }
  return [i, changed];
}

function boxValues(v, view) {
  let i = 0, changed = 0;
  for (const list of [view.containers, view.groups]) for (const b of list || []) {
    changed |= put(v, i, b.x) | put(v, i + 1, b.y) | put(v, i + 2, b.w) | put(v, i + 3, b.h);
    i += 4;
  }
  return [i, changed];
}

function sizeValues(v, view) {
  let i = 0, changed = 0;
  for (const n of view.nodes) { changed |= put(v, i, n.w) | put(v, i + 1, n.h); i += 2; }
  return [i, changed];
}

/** 影响外观的字段。新增会画出来的节点或连线字段时，在这里加一项。 */
function lookValues(v, view) {
  let i = 0, changed = 0;
  for (const n of view.nodes) {
    changed |= put(v, i, n.name) | put(v, i + 1, n.displayName) | put(v, i + 2, n.file) | put(v, i + 3, n.line) | put(v, i + 4, n.kind) |
      put(v, i + 5, n.group) | put(v, i + 6, n.change) | put(v, i + 7, n.color) | put(v, i + 8, n.external) | put(v, i + 9, n.manual) |
      put(v, i + 10, n.typeText) | put(v, i + 11, n.note) | put(v, i + 12, n.variant) | put(v, i + 13, n.isTaskEntry) | put(v, i + 14, n.taskEntry) |
      put(v, i + 15, n.impact) | put(v, i + 16, n.impactRole) | put(v, i + 17, n.macroImpact) | put(v, i + 18, n.periodImpact) |
      put(v, i + 19, n.periodBefore) | put(v, i + 20, n.periodAfter) | put(v, i + 21, n.periods) | put(v, i + 22, n.versions) |
      put(v, i + 23, n.taskPeriods) | put(v, i + 24, n.previousTaskPeriods) | put(v, i + 25, n.crossPeriod) | put(v, i + 26, n.place) |
      put(v, i + 27, n.callLevel) | put(v, i + 28, n.levelCallers) | put(v, i + 29, n.step) | put(v, i + 30, n.skipChangeColor);
    i += 31;
  }
  for (const e of view.edges) {
    changed |= put(v, i, e.from) | put(v, i + 1, e.to) | put(v, i + 2, e.kind) | put(v, i + 3, e.via) |
      put(v, i + 4, e.change) | put(v, i + 5, e.line) | put(v, i + 6, e.callNumbers) | put(v, i + 7, e.orderGroup) |
      put(v, i + 8, e.levelEvidence) | put(v, i + 9, e.levelBack) | put(v, i + 10, e.siteId) |
      put(v, i + 11, e.variants) | put(v, i + 12, e.variantBasis) | put(v, i + 13, e.resolution) | put(v, i + 14, e.inferred) | put(v, i + 15, e.step) | put(v, i + 16, e.skipChangeColor);
    i += 17;
  }
  for (const list of [view.containers, view.groups]) for (const b of list || []) {
    changed |= put(v, i, b.id) | put(v, i + 1, b.label) | put(v, i + 2, b.kind) | put(v, i + 3, b.root) | put(v, i + 4, b.depth) | put(v, i + 5, b.piece);
    i += 6;
  }
  changed |= put(v, i, Boolean(view.comparison)) | put(v, i + 1, view.steps);
  return [i + 2, changed];
}

function labelValues(v, view) {
  let i = 0, changed = 0;
  for (const e of view.edges) {
    const labels = e.labels ?? e.label ?? null;
    const list = Array.isArray(labels) ? labels : labels ? [labels] : [];
    changed |= put(v, i++, list.length);
    for (const l of list) if (l) {
      changed |= put(v, i, l.id) | put(v, i + 1, l.preset) | put(v, i + 2, l.text) | put(v, i + 3, l.num) |
        put(v, i + 4, l.border) | put(v, i + 5, l.color) | put(v, i + 6, l.dx) | put(v, i + 7, l.dy);
      i += 8;
    }
  }
  return [i, changed];
}

let sceneCount = 0;

export class Scene {
  constructor(view) {
    this.view = view;
    this.id = ++sceneCount;
    this.geomRev = this.lookRev = this.labelRev = this.linkRev = this.idRev = this.sizeRev = this.boxRev = 0;
    this.identity = new Snapshot();
    this.geometry = new Snapshot();
    this.boxes = new Snapshot();
    this.sizes = new Snapshot();
    this.looks = new Snapshot();
    this.labels = new Snapshot();
    this.sync();
  }

  /** 与当前视图内容对齐，返回本次变了什么。 */
  sync() {
    const { view } = this;
    const identity = this.identity.compare(identityValues, view);
    const boxes = this.boxes.compare(boxValues, view);
    const geometry = this.geometry.compare(geometryValues, view) || boxes || identity;
    if (identity) this.idRev++;
    if (boxes) this.boxRev++;
    if (this.sizes.compare(sizeValues, view)) this.sizeRev++;
    const look = this.looks.compare(lookValues, view);
    const label = this.labels.compare(labelValues, view);
    if (geometry) { this.geomRev++; this.spatial = null; }
    if (look) this.lookRev++;
    if (geometry || look) this.links = null;
    if (label) this.labelRev++;
    return geometry || look || label;
  }

  /** 端点关系：函数 → 连线。选中、悬停只查这里，不再扫全表。 */
  linkTable() {
    if (this.links) return this.links;
    const { view } = this;
    const nodes = new Map(), index = new Map(), edges = new Map(), out = new Map();
    view.nodes.forEach((n, i) => { nodes.set(n.id, n); index.set(n, i); });
    const add = (map, id, e) => { const list = map.get(id); if (list) list.push(e); else map.set(id, [e]); };
    for (const e of view.edges) {
      add(edges, e.from, e);
      if (e.to !== e.from) add(edges, e.to, e);
      add(out, e.from, e);
    }
    this.linkRev++;
    return this.links = { nodes, index, edges, out };
  }

  node(id) { return this.linkTable().nodes.get(id) || null; }
  edgesOf(id) { return this.linkTable().edges.get(id) || []; }
  callsFrom(id) { return this.linkTable().out.get(id) || []; }

  grids() {
    if (this.spatial) return this.spatial;
    const { view } = this;
    const nodes = new Grid(), segments = new Grid();
    const owners = [], starts = [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const grow = (ax, ay, bx, by) => { if (ax < x0) x0 = ax; if (ay < y0) y0 = ay; if (bx > x1) x1 = bx; if (by > y1) y1 = by; };
    view.nodes.forEach((n, i) => { nodes.insert(i, n.x, n.y, n.x + n.w, n.y + n.h); grow(n.x, n.y, n.x + n.w, n.y + n.h); });
    view.edges.forEach((e, i) => {
      const pts = e.points || [];
      for (let p = 1; p < pts.length; p++) {
        const [ax, ay] = pts[p - 1], [bx, by] = pts[p];
        const lx = Math.min(ax, bx), ly = Math.min(ay, by), hx = Math.max(ax, bx), hy = Math.max(ay, by);
        segments.insert(owners.length, lx, ly, hx, hy);
        owners.push(i);
        starts.push(p - 1);
        grow(lx, ly, hx, hy);
      }
    });
    for (const list of [view.groups, view.containers]) for (const b of list || []) grow(b.x, b.y, b.x + b.w, b.y + b.h);
    const bounds = Number.isFinite(x0) ? { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) } : null;
    // 内层先命中：文件框之后按目录深度从里到外。
    const containers = [...(view.containers || [])].sort((a, b) => b.depth - a.depth);
    return this.spatial = { nodes, segments, owners, starts, bounds, containers };
  }

  get bounds() { return this.grids().bounds; }

  covers(area) {
    const b = this.bounds;
    return !b || area.left <= b.x && area.right >= b.x + b.w && area.top <= b.y && area.bottom >= b.y + b.h;
  }

  /** 视口内的节点，保持视图里的先后次序（后画的压在上面）。 */
  nodesIn(area) {
    const { view } = this;
    if (this.covers(area)) return view.nodes;
    return this.grids().nodes.query(area.left, area.top, area.right, area.bottom).sort((a, b) => a - b)
      .map((i) => view.nodes[i]).filter((n) => n.x <= area.right && n.x + n.w >= area.left && n.y <= area.bottom && n.y + n.h >= area.top);
  }

  edgesIn(area) {
    const { view } = this;
    if (this.covers(area)) return view.edges;
    const { segments, owners, starts } = this.grids();
    const hit = new Set();
    for (const s of segments.query(area.left, area.top, area.right, area.bottom)) {
      if (hit.has(owners[s])) continue;
      const pts = view.edges[owners[s]].points, [ax, ay] = pts[starts[s]], [bx, by] = pts[starts[s] + 1];
      if (Math.min(ax, bx) <= area.right && Math.max(ax, bx) >= area.left &&
        Math.min(ay, by) <= area.bottom && Math.max(ay, by) >= area.top) hit.add(owners[s]);
    }
    return [...hit].sort((a, b) => a - b).map((i) => view.edges[i]);
  }

  /** 最上层的函数框。 */
  nodeAt(x, y) {
    let best = -1;
    for (const i of this.grids().nodes.query(x, y, x, y)) {
      if (i <= best) continue;
      const n = this.view.nodes[i];
      if (x >= n.x && x <= n.x + n.w && y >= n.y && y <= n.y + n.h) best = i;
    }
    return best < 0 ? null : this.view.nodes[best];
  }

  /**
   * 半径内离指针最近的连线；共线的几条距离相同，一起返回。
   * tie 是「算作同一条干线」的容差，次序与视图一致，点击循环切换才稳定。
   */
  edgesAt(x, y, radius, tie = 0) {
    const { segments, owners, starts } = this.grids(), { edges } = this.view;
    const found = segments.query(x - radius, y - radius, x + radius, y + radius);
    let nearest = radius, count = 0;
    const distances = [];
    for (const s of found) {
      const pts = edges[owners[s]].points, distance = segmentDistance(x, y, pts[starts[s]], pts[starts[s] + 1]);
      if (distance > Math.min(radius, nearest + tie)) continue;
      if (distance < nearest) nearest = distance;
      found[count] = owners[s];
      distances[count++] = distance;
    }
    const hits = new Set();
    for (let i = 0; i < count; i++) if (distances[i] <= nearest + tie) hits.add(found[i]);
    return [...hits].sort((a, b) => a - b).map((i) => edges[i]);
  }
}

export function segmentDistance(x, y, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  if (!dy) { const over = Math.max(Math.min(a[0], b[0]) - x, 0, x - Math.max(a[0], b[0])); return over ? Math.hypot(over, y - a[1]) : Math.abs(y - a[1]); }
  if (!dx) { const over = Math.max(Math.min(a[1], b[1]) - y, 0, y - Math.max(a[1], b[1])); return over ? Math.hypot(x - a[0], over) : Math.abs(x - a[0]); }
  const len2 = dx * dx + dy * dy;
  const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / len2));
  return Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy));
}

const scenes = new WeakMap();
const filtered = new WeakMap();

// 只创建绘制层的浅视图，沿用节点和边对象，使拖动、选中、命中、标签始终一致。
export function visibleScene(view, fresh = true, filter = view?.legendFilter) {
  if (!filter) return sceneOf(view, fresh);
  let partial = filtered.get(view);
  if (!partial || partial.legendFilter !== filter) {
    partial = {};
    filtered.set(view, partial);
    fresh = true;
  }
  if (fresh) Object.assign(partial, view, { legendFilter: filter, edges: view.edges.filter(e => isDataEdge(e) === (filter === 'data' || filter === 'var')) });
  return sceneOf(partial, fresh);
}

/** 当前视图的索引。fresh=false 用于同一次事件里已经对齐过的后续查询。 */
export function sceneOf(view, fresh = true) {
  if (!view) return null;
  let scene = scenes.get(view);
  if (!scene) scenes.set(view, scene = new Scene(view));
  else if (fresh) scene.sync();
  return scene;
}
