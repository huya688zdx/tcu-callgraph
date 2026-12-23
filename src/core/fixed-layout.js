/** 锁住旧节点。空位不足时向右或向下增添位置，已存下的世界坐标永远不随画布原点平移。 */
const bounds = (items, pad, top) => {
  const x = Math.min(...items.map(n => n.x)) - pad;
  const y = Math.min(...items.map(n => n.y)) - top;
  return { x, y, w: Math.max(...items.map(n => n.x + n.w)) + pad - x, h: Math.max(...items.map(n => n.y + n.h)) + pad - y };
};
const touches = (a, b, gap) => a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;

export function restorePositions(view, positions) {
  const anchors = new Map(positions.map(([id, x, y]) => [id, { x, y }]));
  const placed = new Map(), files = new Map(), adjacent = new Map();
  const pathHeight = n => 52 + (n.group?.split('/').length || 0) * 32;
  const pathWidth = n => 36 + (n.group?.split('/').length || 0) * 10;
  const put = (node, point) => {
    node.x = point.x;
    node.y = point.y;
    placed.set(node.id, node);
    if (node.group) files.set(node.group, files.has(node.group) ? bounds([files.get(node.group), node], 0, 0) : node);
  };
  for (const node of view.nodes) {
    const at = anchors.get(node.id);
    if (at) put(node, at);
    adjacent.set(node.id, []);
  }
  if (!placed.size) return false;
  for (const { from, to } of view.edges) {
    adjacent.get(from)?.push([to, -1]);
    adjacent.get(to)?.push([from, 1]);
  }
  const todo = view.nodes.filter(n => !placed.has(n.id));
  while (todo.length) {
    const index = todo.findIndex(n => adjacent.get(n.id).some(([id]) => placed.has(id)));
    const [node] = todo.splice(Math.max(0, index), 1);
    const suggestions = [];
    const file = files.get(node.group);
    const down = view.layoutDirection === 'DOWN';
    for (const [id, side] of adjacent.get(node.id)) {
      const near = placed.get(id);
      if (!near) continue;
      const gap = near.group === node.group ? 52 : 100;
      suggestions.push(down ? { x: near.x, y: near.y + (side > 0 ? near.h + gap : -node.h - gap) } :
        { x: near.x + (side > 0 ? near.w + gap : -node.w - gap), y: near.y });
      if (suggestions.length >= 12) break;
    }
    if (file) suggestions.push({ x: file.x + file.w + 42, y: file.y }, { x: file.x, y: file.y + file.h + 26 });
    suggestions.push({ x: pathWidth(node), y: pathHeight(node) });
    const clear = point => {
      const rect = { ...point, w: node.w, h: node.h };
      if (rect.x < pathWidth(node) || rect.y < pathHeight(node)) return false;
      for (const other of placed.values()) if (touches(rect, other, 20)) return false;
      const span = file ? bounds([file, rect], 0, 0) : rect;
      for (const [id, box] of files) if (id !== node.group && touches(span, box, 60)) return false;
      return true;
    };
    let slot = suggestions.find(clear);
    for (let step = 1; !slot && step <= 10; step++) {
      for (const near of suggestions) {
        for (const sign of [1, -1]) {
          const next = down ? { ...near, x: near.x + (node.w + 36) * sign * step } : { ...near, y: near.y + (node.h + 32) * sign * step };
          if (clear(next)) { slot = next; break; }
        }
        if (slot) break;
      }
    }
    put(node, slot || { x: Math.max(...[...placed.values()].map(n => n.x + n.w)) + 108,
      y: pathHeight(node) });
  }
  for (const group of view.groups) {
    const content = files.get(group.id);
    if (content) Object.assign(group, bounds([content], 10, 32));
  }
  const dirs = view.containers.filter(c => !c.root).sort((a,b) => b.depth - a.depth);
  for (const dir of dirs) {
    const children = [...view.groups, ...dirs].filter(c => c.id.startsWith(dir.id + '/'));
    if (children.length) Object.assign(dir, bounds(children, 10, 32));
  }
  return true;
}
