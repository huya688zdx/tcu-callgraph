/** 每份画布各自保存的位置。只存世界坐标，不复用旧图中的名称、类型、调用关系。 */
export function normalizePositions(entries) {
  if (!Array.isArray(entries)) return [];
  const byId = new Map();
  for (const item of entries.slice(0, 600)) {
    if (!Array.isArray(item)) continue;
    const [id, x, y] = item;
    if (typeof id === 'string' && id && id.length <= 4096 && [x, y].every(n => Number.isFinite(n) && Math.abs(n) <= 1e7)) {
      byId.set(id, [id, x, y]);
    }
  }
  return [...byId.values()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

/** 未保存成员表的旧书签仍按层数展开。空数组表示不自动加入任何邻居。 */
export function memberFields(ids) {
  if (ids == null) return {};
  if (!Array.isArray(ids) || ids.length > 600 || ids.some(id => !id || typeof id !== 'string' || id.length > 4096)) {
    throw new Error('memberIds 必须是最多 600 项的函数标识数组');
  }
  return { memberIds: [...new Set(ids)].sort() };
}

export function positionFields(positions) {
  const clean = normalizePositions(positions);
  return clean.length ? { positions: clean } : {};
}

/** 只在这张画布排除的函数或连线，和工程级隐藏互相独立。 */
export function omittedFields(items) {
  if (!Array.isArray(items)) return {};
  const omitted = [...new Set(items.filter(id => typeof id === 'string' && /^(n|e):./.test(id) && id.length < 10000))].sort();
  return omitted.length ? { omitted } : {};
}

/** 最后打开页面的可选几何快照。仅接收有界的矩形、正交折线和端口方向。 */
export function geometryFields(value) {
  const coord = n => Number.isFinite(n) && Math.abs(n) <= 1e7;
  const rects = list => Array.isArray(list) && list.length <= 1200 && list.every(a =>
    Array.isArray(a) && a.length === 5 && typeof a[0] === 'string' && a[0].length <= 4096 &&
    a.slice(1).every(coord) && a[3] > 0 && a[4] > 0);
  if (!rects(value?.nodes) || !value.nodes.length || value.nodes.length > 600 ||
      typeof value.groupMode !== 'string' || value.groupMode.length > 64 || !Array.isArray(value.edges)) return {};
  const edges = [];
  const side = s => ['top', 'bottom', 'left', 'right'].includes(s) ? s : undefined;
  for (const e of value.edges.slice(0, 600)) {
    if (typeof e?.id !== 'string' || e.id.length > 10000 || !Array.isArray(e.points) ||
        e.points.length < 2 || e.points.length > 256 || !e.points.every((p, i, pts) =>
          Array.isArray(p) && p.length === 2 && p.every(coord) &&
          (!i || p[0] === pts[i - 1][0] || p[1] === pts[i - 1][1]))) continue;
    edges.push({ id: e.id, points: e.points, fromSide: side(e.fromSide), toSide: side(e.toSide) });
  }
  const { nodes, groupMode, groups, containers } = value;
  const resized = rects(groups) && rects(containers);
  return edges.length || resized ? { manualGeometry: {
    nodes, groupMode, edges, ...(resized && { groups, containers }),
  } } : {};
}
