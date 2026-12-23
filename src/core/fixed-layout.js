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
  // 每层都预留标题和内边距。即使两个文件的节点相隔很远，车型外框仍可能相交。
  const siblings = new Map();
  const checkFrames = (group, rect, save) => {
    for (let path = group; path;) {
      const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')));
      let peers = siblings.get(parent);
      if (!peers && save) siblings.set(parent, peers = new Map());
      const old = peers?.get(path);
      rect = bounds([rect], 10, 32);
      if (old) rect = bounds([old, rect], 0, 0);
      if (save) peers.set(path, rect);
      else if (peers) {
        for (const [id, other] of peers) {
          if (id !== path && touches(rect, other, 8) && !(old && touches(old, other, 8))) return false;
        }
      }
      path = parent;
    }
    return true;
  };
  const put = (node, point) => {
    node.x = point.x;
    node.y = point.y;
    placed.set(node.id, node);
    checkFrames(node.group, node, true);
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
      // 已经手调到原点左侧或上方的文件，仍可以沿原有行列追加函数。
      const minX = file?.x < 0 ? file.x : pathWidth(node);
      const minY = file?.y < 0 ? file.y : pathHeight(node);
      if (rect.x < minX || rect.y < minY) return false;
      for (const other of placed.values()) if (touches(rect, other, 20)) return false;
      const span = file ? bounds([file, rect], 0, 0) : rect;
      for (const [id, box] of files) if (id !== node.group && touches(span, box, 60)) return false;
      return checkFrames(node.group, rect, false);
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
    if (!slot && node.group) {
      // 同组纵向塞不下时，沿原文件框的四个方向再找，最后才尝试画布右边。
      if (file) {
        const offsets = [
          { x: file.x + file.w + 42, y: file.y }, { x: file.x - node.w - 42, y: file.y },
          { x: file.x, y: file.y + file.h + 26 }, { x: file.x, y: file.y - node.h - 26 },
        ];
        slot = offsets.find(clear);
      }
      if (!slot) {
        const right = { x: Math.max(...[...placed.values()].map(n => n.x + n.w)) + pathWidth(node) + 108, y: pathHeight(node) };
        if (!clear(right)) return false;
        slot = right;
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
