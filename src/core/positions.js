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
