/**
 * 屏幕外的去向提示：选中对象的关系伸出视口时，在线穿出边缘的位置放一个小签，写明对面是谁（无 DOM 依赖）。
 * 坐标都是屏幕像素；camera = { x, y, k }，view = { w, h }。
 */
const ROW = 20; // 小签高度加间隔
const INSET = { left: 10, right: 10, top: 46, bottom: 30 }; // 避开顶部图例和底部状态文字

/** 折线从 from 端出发第一次离开视口的位置；整条都在里面时返回 null。 */
export function exitPoint(points, camera, view) {
  const inside = (x, y) => x >= 0 && x <= view.w && y >= 0 && y <= view.h;
  const pts = points.map(([x, y]) => [x * camera.k + camera.x, y * camera.k + camera.y]);
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i];
    const cut = clip(ax, ay, bx, by, view);
    if (!cut) continue;
    if (!inside(bx, by)) {
      const x = ax + (bx - ax) * cut[1], y = ay + (by - ay) * cut[1];
      return { x, y, side: sideOf(x, y, view) };
    }
  }
  return null;
}

function clip(ax, ay, bx, by, { w, h }) {
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dy = by - ay;
  for (const [p, q] of [[-dx, ax], [dx, w - ax], [-dy, ay], [dy, h - ay]]) {
    if (p === 0) { if (q < 0) return null; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
    else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return [t0, t1];
}

function sideOf(x, y, { w, h }) {
  const gaps = [['left', x], ['right', w - x], ['top', y], ['bottom', h - y]];
  return gaps.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
}

/**
 * @param links [{ points, id, role, name }]，points 从选中对象一侧排到对面
 * @param limit 一侧最多几个小签，再多的合并到最近的一个里
 */
export function offscreenHints(links, camera, view, visible, limit = 8) {
  const sides = { left: [], right: [], top: [], bottom: [] };
  for (const link of links) {
    if (visible(link.id)) continue;
    const at = exitPoint(link.points, camera, view);
    if (!at) continue;
    const along = at.side === 'left' || at.side === 'right' ? at.y : at.x;
    sides[at.side].push({ ...link, along });
  }
  const hints = [];
  for (const [side, list] of Object.entries(sides)) {
    if (!list.length) continue;
    const vertical = side === 'left' || side === 'right';
    list.sort((a, b) => a.along - b.along);
    // 从同一处穿出的多条关系合成一个签；签太多时放宽合并距离。
    let groups, gap = vertical ? 6 : 24;
    do {
      groups = [];
      for (const link of list) {
        const last = groups.at(-1);
        if (last && link.along - last.at(-1).along <= gap) last.push(link);
        else groups.push([link]);
      }
      gap *= 2;
    } while (groups.length > limit);
    const from = vertical ? INSET.top + ROW / 2 : INSET.left, to = (vertical ? view.h - INSET.bottom : view.w - INSET.right) - ROW / 2;
    const step = vertical ? ROW : 0;
    const spots = groups.map((g) => Math.max(from, Math.min(to, g.reduce((s, l) => s + l.along, 0) / g.length)));
    for (let i = 1; i < spots.length; i++) spots[i] = Math.max(spots[i], spots[i - 1] + step);
    for (let i = spots.length - 1, max = to; i >= 0; i--, max -= step) if (step) spots[i] = Math.min(spots[i], max);
    groups.forEach((g, i) => {
      // 同一个函数既调用又被调用才是「互相」；几个不同的函数合在一个签里时，各种关系分别计数。
      const roles = new Map();
      for (const l of g) roles.set(l.id, roles.has(l.id) && roles.get(l.id) !== l.role ? 'both' : l.role);
      const ids = [...roles.keys()], counts = {};
      for (const role of roles.values()) counts[role] = (counts[role] || 0) + 1;
      const kinds = Object.keys(counts);
      hints.push({ side, along: spots[i], ids, names: ids.map((id) => g.find((l) => l.id === id).name), role: kinds.length > 1 ? 'mixed' : kinds[0], counts });
    });
  }
  return hints;
}

export const HINT_HEIGHT = ROW - 3;

/** 小签的矩形：贴着自己那条边，上下两边的横向排开，互不重叠。 */
export function placeHints(hints, widthOf, view) {
  const h = HINT_HEIGHT;
  const out = hints.map((hint) => {
    const w = widthOf(hint);
    if (hint.side === 'left') return { ...hint, x: 6, y: hint.along - h / 2, w, h };
    if (hint.side === 'right') return { ...hint, x: view.w - 6 - w, y: hint.along - h / 2, w, h };
    return { ...hint, x: Math.max(6, hint.along - w / 2), y: hint.side === 'top' ? INSET.top - 8 : view.h - INSET.bottom - h, w, h };
  });
  for (const side of ['top', 'bottom']) {
    const row = out.filter((r) => r.side === side).sort((a, b) => a.x - b.x);
    for (let i = 1; i < row.length; i++) row[i].x = Math.max(row[i].x, row[i - 1].x + row[i - 1].w + 6);
    for (let i = row.length - 1, max = view.w - 6; i >= 0; i--) { row[i].x = Math.max(6, Math.min(row[i].x, max - row[i].w)); max = row[i].x - 6; }
  }
  return out;
}
