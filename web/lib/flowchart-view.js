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

/** 在另一张图（展开宏、换版本、源码更新后）里找同一条语句。 */
export function sameNode(graph, old) {
  let found = null, best = -Infinity;
  for (const node of graph.nodes) {
    const score = (node.code === old.code ? 4 : 0) + (node.text === old.text ? 2 : 0) + (node.kind === old.kind ? 1 : 0) -
      Math.min(3, Math.abs(node.line - old.line) / 100) - (node.id === old.id ? 0 : 0.001);
    if (score > best) { best = score; found = node; }
  }
  return found;
}

/** 记下正在看的位置：锚点方框中心落在屏幕何处、当时的画面大小。 */
export function captureView(graph, view, size, selected) {
  const node = selected && isVisible(selected, view, size) ? selected : centreNode(graph, view, size);
  if (!node) return { view: { ...view }, size: { ...size } };
  const { id, kind, code, text, line } = node;
  return { view: { ...view }, size: { ...size }, node: { id, kind, code, text, line },
    x: (node.x + node.w / 2) * view.zoom + view.x, y: (node.y + node.h / 2) * view.zoom + view.y };
}

export function resumeView(graph, saved, size) {
  const dx = (size.w - saved.size.w) / 2, dy = (size.h - saved.size.h) / 2;
  const { zoom } = saved.view;
  const node = saved.node && sameNode(graph, saved.node);
  const view = node ? { zoom, x: saved.x - (node.x + node.w / 2) * zoom + dx, y: saved.y - (node.y + node.h / 2) * zoom + dy }
    : { zoom, x: saved.view.x + dx, y: saved.view.y + dy };
  return keepInside(view, graph, size);
}

/** 四个方向还剩多少屏没看到（不足十分之一屏不提）。 */
export function remaining(graph, view, size) {
  const screens = (px, span) => px / span > 0.1 ? px / span : 0;
  return { up: screens(-view.y, size.h), down: screens(graph.height * view.zoom + view.y - size.h, size.h),
    left: screens(-view.x, size.w), right: screens(graph.width * view.zoom + view.x - size.w, size.w) };
}
