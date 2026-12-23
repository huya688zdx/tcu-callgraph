/**
 * 由位置推出文件框（服务端 / 浏览器共享，无平台依赖）
 *
 * 按调用步骤摆放时，位置由调用步骤决定，文件只是把站在一起的同文件函数围成一块，所以一个文件可以有几块。
 * 框的编号、路径和颜色见 frames.js，怎么画见 step-paint.js。
 */
import { FAMILIES, frameId } from './frames.js';

const HEAD = 24, SIDE = 8; // 标题高；框边到函数。与 step-measure.js 的 S.head、S.side、S.foot 相同
const ONE_FRAME = 300, FREE_FRAME = 20; // 上下相隔不超过这么多、中间没有线穿过才算站在一起；拖动过的要挨得很近
const MIN_JOINT = 14; // 相邻两列之间的接缝至少这么高

const tall = (n) => n.h + (n.tail || 0);
const groupInto = (list, key) => {
  const groups = new Map();
  for (const item of list) { const k = key(item); if (groups.has(k)) groups.get(k).push(item); else groups.set(k, [item]); }
  return groups;
};

/** 横线从哪些高度穿过一列 */
function lanesThrough(lines) {
  const flat = [];
  for (const { points } of lines) for (let i = 1; i < (points?.length || 0); i++) {
    const [p, q] = [points[i - 1], points[i]];
    if (Math.abs(p[1] - q[1]) < 0.5) flat.push([p[1], Math.min(p[0], q[0]), Math.max(p[0], q[0])]);
  }
  return (n, top, bottom) => flat.some(([y, lo, hi]) => y > top && y < bottom && lo < n.x + n.w && hi > n.x);
}

/**
 * 文件框：{ id, path, index, count, rects, joints, ids, x, y, w, h, before, after }，按从左到右、从上到下编号。
 * rects 每列一块，joints 是相邻两列之间的接缝；before / after 表示这个文件在更早 / 更晚处还有框。
 */
export function piecesOf({ nodes, lines }) {
  const passes = lanesThrough(lines), blocks = [];
  const column = [...nodes.values()].sort((a, b) => a.y - b.y || a.x - b.x);
  for (const list of groupInto(column, (n) => (n.free ? `free ${n.x} ${n.w}` : n.col)).values()) {
    let run = null;
    for (const n of list) {
      if (n.file == null) { run = null; continue; }
      const gap = run ? n.y - run.bottom : 0;
      if (run?.file === n.file && gap < (n.free ? FREE_FRAME : ONE_FRAME) && (gap < 10 || !passes(n, run.bottom, n.y))) {
        run.ids.push(n.id);
        run.bottom = n.y + tall(n);
      } else blocks.push(run = { file: n.file, col: n.free ? null : n.col, x: n.x, w: n.w, top: n.y, bottom: n.y + tall(n), ids: [n.id] });
    }
  }
  const owner = blocks.map((_, i) => i), find = (i) => { while (owner[i] !== i) i = owner[i]; return i; }, joints = [];
  const byColumn = groupInto(blocks.map((b, i) => ({ b, i })).filter(({ b }) => b.col != null), ({ b }) => `${b.file}\n${b.col}`);
  blocks.forEach((a, i) => {
    for (const { b, i: k } of a.col == null ? [] : byColumn.get(`${a.file}\n${a.col + 1}`) || []) {
      const top = Math.max(a.top, b.top) - HEAD, bottom = Math.min(a.bottom, b.bottom) + SIDE;
      if (bottom - top < HEAD + SIDE + MIN_JOINT) continue;
      owner[find(k)] = find(i);
      joints.push({ of: i, x: a.x + a.w, y: top, w: b.x - a.x - a.w, h: bottom - top });
    }
  });
  const pieces = [...groupInto(blocks.map((_, i) => i), find).values()].map((own) => {
    const rects = own.map((i) => { const b = blocks[i]; return { x: b.x - SIDE, y: b.top - HEAD, w: b.w + 2 * SIDE, h: b.bottom - b.top + HEAD + SIDE }; });
    const x = Math.min(...rects.map((r) => r.x)), y = Math.min(...rects.map((r) => r.y));
    return { path: blocks[own[0]].file, rects, joints: joints.filter((j) => own.includes(j.of)).map(({ of, ...j }) => j), ids: own.flatMap((i) => blocks[i].ids),
      x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y };
  }).sort((a, b) => a.x - b.x || a.y - b.y);
  for (const list of groupInto(pieces, (p) => p.path).values()) list.forEach((p, i) => {
    Object.assign(p, { id: frameId(p.path, i + 1), index: i + 1, count: list.length, before: i > 0, after: i + 1 < list.length });
  });
  return pieces;
}

/** 文件的写法：重名的带上不同的那一级目录（车型），其余带完整目录 */
export function fileNames(paths) {
  const base = (path) => path.slice(path.lastIndexOf('/') + 1), names = new Map(), same = groupInto(new Set(paths), base);
  for (const [name, twins] of same) for (const path of twins) {
    const own = path.split('/').slice(0, -1), others = twins.filter((t) => t !== path).map((t) => t.split('/').slice(0, -1));
    const differs = own.filter((part, i) => others.every((o) => !o.includes(part)) || (i === own.length - 1 && others.every((o) => o[i] !== part)));
    names.set(path, { name, dir: (others.length && differs[0]) || own.join('/'), twin: others.length > 0 });
  }
  return names;
}

/** 文件路径 -> 属于哪一族目录（FAMILIES 的下标）。函数最多的目录先独立成族，满八族为止，其余随上级 */
export function familiesOf(files) {
  const weight = new Map();
  for (const f of files) weight.set(f, (weight.get(f) || 0) + 1);
  const all = [...weight.keys()].sort(), groups = [{ path: '', depth: 0, files: all }];
  while (groups.length < FAMILIES.length) {
    let best = null;
    for (const from of groups) {
      for (const [path, list] of groupInto(from.files.filter((f) => f.split('/').length - 1 > from.depth), (f) => f.split('/').slice(0, from.depth + 1).join('/'))) {
        const w = list.reduce((sum, f) => sum + weight.get(f), 0);
        if (!best || w > best.w || (w === best.w && path < best.path)) best = { from, path, list, w };
      }
    }
    if (!best) break;
    const { from, path, list } = best;
    if (list.length === from.files.length) { Object.assign(from, { path, depth: from.depth + 1 }); continue; }
    from.files = from.files.filter((f) => !list.includes(f));
    groups.push({ path, depth: from.depth + 1, files: list });
  }
  const family = new Map();
  groups.filter((g) => g.files.length).sort((a, b) => (a.files[0] < b.files[0] ? -1 : 1)).forEach((g, i) => { for (const f of g.files) family.set(f, i); });
  return family;
}
