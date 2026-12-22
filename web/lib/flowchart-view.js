/**
 * 流程图视角的纯计算：起始视角、整图、缩放、最小移动、换图后回到同一处。
 * 视角 { x, y, zoom }：屏幕坐标 = 图内坐标 × zoom + (x, y)。不碰 DOM，方便单独测试。
 */

/** 正文 13px，缩到这个比例约 11px，再小就看不清了；整图放得下且不低于它才整张居中。 */
export const READABLE = 0.85;
const MAX_ZOOM = 2.5;
const EDGE = 8; // 图自带 32px 留白，这里只防止贴边
const TOP = 20; // 长图入口距上沿

const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));

const wholeZoom = (graph, size) => Math.min((size.w - EDGE * 2) / graph.width, (size.h - EDGE * 2) / graph.height);

export function zoomLimits(graph, size) {
  return { min: Math.min(0.5, wholeZoom(graph, size)), max: MAX_ZOOM };
}

/** 整图居中；小图不放大。 */
export function overview(graph, size) {
  const zoom = Math.min(1, wholeZoom(graph, size));
  return { zoom, x: (size.w - graph.width * zoom) / 2, y: (size.h - graph.height * zoom) / 2 };
}

/** 从入口往下最长的一条路径。只走向下的边，循环的回边自然排除。 */
export function mainPath(graph) {
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const next = new Map(graph.nodes.map(node => [node.id, []]));
  for (const edge of graph.edges) {
    if (byId.get(edge.to).y > byId.get(edge.from).y) next.get(edge.from).push(edge.to);
  }
  const best = new Map();
  for (const node of [...graph.nodes].sort((a, b) => b.y - a.y)) {
    let length = 1, to = null;
    for (const id of next.get(node.id)) if (best.get(id).length + 1 > length) { length = best.get(id).length + 1; to = id; }
    best.set(node.id, { length, to });
  }
  const path = [];
  for (let id = graph.nodes[0]?.id; id; id = best.get(id).to) path.push(byId.get(id));
  return path;
}

/** 打开时的视角：放得下就整图居中；放不下就保持可读字号，入口在上，主线尽量都在画面里。 */
export function openingView(graph, size) {
  const whole = overview(graph, size);
  if (whole.zoom >= READABLE || !graph.nodes.length) return whole;
  // 略缩一点就能放下整个宽度时才缩，否则按原大，字最清楚。
  const wide = (size.w - EDGE * 2) / graph.width;
  const zoom = wide >= READABLE ? Math.min(1, wide) : 1;
  const path = mainPath(graph), start = path[0];
  const y = TOP - start.y * zoom;
  if (graph.width * zoom <= size.w) return { zoom, x: (size.w - graph.width * zoom) / 2, y };
  let left = start.x, right = start.x + start.w;
  for (const node of path) {
    if (node.y * zoom + y > size.h) break;
    const lo = Math.min(left, node.x), hi = Math.max(right, node.x + node.w);
    if ((hi - lo) * zoom > size.w - EDGE * 2) break;
    left = lo; right = hi;
  }
  return { zoom, x: (size.w - (left + right) * zoom) / 2, y };
}

/** 平移的边界：图至少留 120px 在画面里，不会拖丢。 */
export function keepInside(view, graph, size) {
  const axis = (pos, length, span) => {
    const keep = Math.min(120, length, span);
    return clamp(pos, keep - length, span - keep);
  };
  return { zoom: view.zoom, x: axis(view.x, graph.width * view.zoom, size.w), y: axis(view.y, graph.height * view.zoom, size.h) };
}

/** 以屏幕上的 (x, y) 为中心缩放：该点下的内容不动。 */
export function zoomAround(view, zoom, x, y) {
  const ratio = zoom / view.zoom;
  return { zoom, x: x - (x - view.x) * ratio, y: y - (y - view.y) * ratio };
}

export const screenBox = (node, view) => ({ x: node.x * view.zoom + view.x, y: node.y * view.zoom + view.y,
  w: node.w * view.zoom, h: node.h * view.zoom });

export function isVisible(node, view, size) {
  const box = screenBox(node, view);
  return box.x < size.w && box.x + box.w > 0 && box.y < size.h && box.y + box.h > 0;
}

/** 让方框完整露出来所需的最小平移；已经完整可见就原样返回。avoid 是压在画面上的缩略图。 */
export function reveal(view, node, size, { pad = 12, avoid } = {}) {
  const axis = (lo, length, span) => {
    const room = Math.min(pad, Math.max(0, (span - length) / 2));
    return lo < room ? room - lo : lo + length > span - room ? Math.max(room - lo, span - room - lo - length) : 0;
  };
  const box = screenBox(node, view);
  const shown = box.x >= 0 && box.y >= 0 && box.x + box.w <= size.w && box.y + box.h <= size.h;
  const dx = shown ? 0 : axis(box.x, box.w, size.w), dy = shown ? 0 : axis(box.y, box.h, size.h);
  const next = { zoom: view.zoom, x: view.x + dx, y: view.y + dy };
  if (avoid && box.x + dx + box.w > avoid.x && box.x + dx < avoid.x + avoid.w &&
      box.y + dy + box.h > avoid.y && box.y + dy < avoid.y + avoid.h) {
    const up = box.y + dy + box.h - avoid.y + pad, left = box.x + dx + box.w - avoid.x + pad;
    if (up <= left && box.y + dy - up >= 0) next.y -= up;
    else if (box.x + dx - left >= 0) next.x -= left;
  }
  return next;
}

/** 离画面中心最近的可见方框：缩放按钮以它为准，换图后也靠它认回原处。 */
export function centreNode(graph, view, size) {
  let found = null, distance = Infinity;
  for (const node of graph.nodes) {
    if (!isVisible(node, view, size)) continue;
    const box = screenBox(node, view);
    const d = Math.hypot(clamp(size.w / 2, box.x, box.x + box.w) - size.w / 2, clamp(size.h / 2, box.y, box.y + box.h) - size.h / 2);
    if (d < distance) { distance = d; found = node; }
  }
  return found;
}

const outlines = new WeakMap();

/** 一张图按源码次序的语句清单。同一处宏展开出的几个方框算一条语句，展开与不展开才对得上。 */
function outline(graph) {
  let found = outlines.get(graph);
  if (!found) {
    found = { groups: [], at: new Map() };
    for (const node of graph.nodes) {
      const last = found.groups.at(-1), code = node.code?.replace(/\s+/g, ' ');
      const same = last && code && last.code === code && last.nodes[0].line === node.line;
      const group = same ? last : { code, key: ['start', 'end'].includes(node.kind) ? node.kind : `:${code || node.text}`, nodes: [] };
      if (!same) found.groups.push(group);
      found.at.set(node.id, [found.groups.length - 1, group.nodes.length]);
      group.nodes.push(node);
    }
    outlines.set(graph, found);
  }
  return found;
}

/** 记住一个方框，换了图还能认回来。 */
export const markNode = (graph, node) => ({ id: node.id, from: outline(graph) });

/** 第 i 条语句在另一张图的第几条：对齐两边的语句次序，只有唯一一种最好的对法才算数，否则 -1。 */
function alignedIndex(from, to, i) {
  const ids = new Map(), number = ({ key }) => ids.get(key) ?? (ids.set(key, ids.size), ids.size - 1);
  const a = from.map(number), b = to.map(number), n = b.length;
  const row = (rows, at) => {
    const best = new Uint16Array(n + 1);
    for (const key of rows) {
      let corner = 0;
      for (let j = 1; j <= n; j++) {
        const above = best[j];
        best[j] = key === at(j) ? corner + 1 : Math.max(above, best[j - 1]);
        corner = above;
      }
    }
    return best;
  };
  const before = row(a.slice(0, i), j => b[j - 1]), after = row(a.slice(i + 1).reverse(), j => b[n - j]);
  let best = 0, found = -1;
  // 起点是「这条语句已经没有了」能对上的条数，认出来必须比它更好。
  for (let j = 0; j <= n; j++) best = Math.max(best, before[j] + after[n - j]);
  for (let j = 0; j < n; j++) {
    if (b[j] !== a[i]) continue;
    const score = before[j] + 1 + after[n - j - 1];
    if (score > best) { best = score; found = j; }
    else if (score === best) found = -1;
  }
  return found;
}

const plainKind = ({ kind }) => kind === 'call' ? 'process' : kind;

/** 在另一张图（展开宏、换版本、源码更新后）里找同一处语句。认不准就返回 null，不拿别的同名语句顶替。 */
export function sameNode(graph, { id, from }) {
  const to = outline(graph), [i, k] = from.at.get(id);
  const { groups } = from, pick = j => {
    const old = groups[i].nodes, now = to.groups[j].nodes;
    if (now.length === old.length) return now[k];
    const alike = now.filter(node => node.text === old[k].text);
    return alike.length === 1 ? alike[0] : now[0].macros?.length || old[k].macros?.length ? now[0] : null;
  };
  if (from === to) return groups[i].nodes[k];
  const j = alignedIndex(groups, to.groups, i);
  if (j >= 0) return pick(j);
  // 语句本身改过：上下两句都认得、中间又恰好只有同类的一句，才算是它。
  const above = i > 0 ? alignedIndex(groups, to.groups, i - 1) : -1;
  if (above < 0) return null;
  const below = i + 1 < groups.length ? alignedIndex(groups, to.groups, i + 1) : to.groups.length;
  const same = below === above + 2 && plainKind(to.groups[above + 1].nodes[0]) === plainKind(groups[i].nodes[0]);
  return same ? pick(above + 1) : null;
}

/** 记下正在看的位置：以哪个方框为准、当时的视角和画面大小。 */
export function captureView(graph, view, size, selected) {
  const node = selected && isVisible(selected, view, size) ? selected : centreNode(graph, view, size);
  return { view: { ...view }, size: { ...size }, node: node && markNode(graph, node) };
}

/** 换图后以原来那条语句对位；它不在了就用源码里离它最近、还认得出的一条，画面仍停在同一段。 */
export function resumeView(graph, saved, size) {
  const { zoom, x, y } = saved.view;
  const next = { zoom, x: x + (size.w - saved.size.w) / 2, y: y + (size.h - saved.size.h) / 2 };
  if (saved.node) {
    const { id, from } = saved.node, { groups, at } = from, { groups: now } = outline(graph), [i, k] = at.get(id);
    let old = groups[i].nodes[k], node = sameNode(graph, saved.node);
    for (let step = 1; !node && step < 24; step++) {
      const near = i + (step % 2 ? -(step + 1) / 2 : step / 2);
      const j = groups[near] ? alignedIndex(groups, now, near) : -1;
      if (j >= 0) [old, node] = [groups[near].nodes[0], now[j].nodes[0]];
    }
    if (node) {
      next.x += (old.x + old.w / 2 - node.x - node.w / 2) * zoom;
      next.y += (old.y + old.h / 2 - node.y - node.h / 2) * zoom;
    }
  }
  return keepInside(next, graph, size);
}

/** 方框露出多少：2 完整，1 一部分，0 看不到。 */
export function shownPart(node, view, size) {
  const box = screenBox(node, view);
  if (box.x >= 0 && box.y >= 0 && box.x + box.w <= size.w && box.y + box.h <= size.h) return 2;
  return isVisible(node, view, size) ? 1 : 0;
}

/** 画面大小或图变了以后，原来看得到的方框仍要看得到，只补最小的移动。 */
export function keepShown(view, node, graph, size, before) {
  const lost = before === 2 || (before === 1 && !isVisible(node, view, size));
  return lost ? keepInside(reveal(view, node, size), graph, size) : view;
}

const extents = new WeakMap();

/** 四个方向还有多少屏的方框没露全；四个都是 0 才是全部显示。 */
export function remaining(graph, view, size) {
  let box = extents.get(graph);
  if (!box) {
    box = { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity };
    for (const { x, y, w, h } of graph.nodes) {
      box.l = Math.min(box.l, x); box.t = Math.min(box.t, y); box.r = Math.max(box.r, x + w); box.b = Math.max(box.b, y + h);
    }
    extents.set(graph, box);
  }
  const screens = (px, span) => px > 0.5 ? Math.max(0.1, px / span) : 0;
  return { up: screens(-(box.t * view.zoom + view.y), size.h), down: screens(box.b * view.zoom + view.y - size.h, size.h),
    left: screens(-(box.l * view.zoom + view.x), size.w), right: screens(box.r * view.zoom + view.x - size.w, size.w) };
}
