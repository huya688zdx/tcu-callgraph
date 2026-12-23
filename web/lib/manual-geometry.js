/** 手调走线与框大小只跟随当前页和导航历史，绝不还原旧函数、标签或调用关系。 */
import { edgeKey } from './state.js';

const rect = ({ id, x, y, w, h }) => [id, x, y, w, h];
const byRect = list => new Map(list.map(([id, x, y, w, h]) => [id, { x, y, w, h }]));
export function captureGeometry(view) {
  if (!view || view.comparison || !view.nodes?.length || view.nodes.length > 600) return;
  const edges = view.edges.filter(e => e.custom).map(e => ({
    id: edgeKey(e), points: e.points.map(p => [...p]), fromSide: e.fromSide, toSide: e.toSide,
  }));
  const boxes = ['groups', 'containers'];
  const resized = boxes.some(k => view[k]?.some(b => b.customSize));
  if (!resized && !edges.length) return;
  return {
    groupMode: view.groupMode, nodes: view.nodes.map(rect), edges,
    ...(resized && Object.fromEntries(boxes.map(k => [k, (view[k] || []).map(rect)]))),
  };
}

export function restoreGeometry(view, saved) {
  if (!saved || view.comparison || saved.groupMode !== view.groupMode) return;
  const nodes = byRect(saved.nodes), live = new Map(view.nodes.map(n => [n.id, n]));
  const same = n => {
    const old = nodes.get(n.id);
    return old && Object.keys(old).every(k => Math.abs(old[k] - n[k]) < 0.01);
  };
  // 仅当全部节点和分组保持一致，才同时还原嵌套的框。
  if (saved.groups && nodes.size === live.size && view.nodes.every(same)) {
    const layers = ['groups', 'containers'].map(k => [view[k] || [], byRect(saved[k])]);
    if (layers.every(([boxes, old]) => old.size === boxes.length && boxes.every(b => old.has(b.id)))) {
      for (const [boxes, old] of layers) for (const b of boxes) {
        Object.assign(b, old.get(b.id), { customSize: true });
        view.width = Math.max(view.width, b.x + b.w);
        view.height = Math.max(view.height, b.y + b.h);
      }
    }
  }
  const edges = new Map(saved.edges.map(e => [e.id, e]));
  const changed = view.nodes.filter(n => !same(n));
  for (const e of view.edges) {
    const old = edges.get(edgeKey(e));
    if (!old || ![e.from, e.to].every(id => live.has(id) && same(live.get(id)))) continue;
    // 增量入图时只放弃会穿过新增或已移动节点的旧折线。
    if (old.points.some(([x, y], i, pts) => {
      if (!i) return false;
      const [a, b] = pts[i - 1];
      return changed.some(n => Math.min(a, x) < n.x + n.w && Math.max(a, x) > n.x &&
        Math.min(b, y) < n.y + n.h && Math.max(b, y) > n.y);
    })) continue;
    e.custom = true;
    e.points = old.points.map(p => [...p]);
    e.fromSide = old.fromSide;
    e.toSide = old.toSide;
  }
}

