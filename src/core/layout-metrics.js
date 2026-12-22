// 画面度量：文字宽度、线长、交叉与折弯、评分、目录留白。
import { shortPortDeficit, edgeStyleKey, routeOverlapConflicts } from './routing.js';
import { crossingVertices } from './route-index.js';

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
