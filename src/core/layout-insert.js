/**
 * 往现有画面里放入新增的函数、变量和文件，已有内容尽量不动。
 *
 * 每个新增项先在所属文件框 / 目录框里找离相连函数最近的空位；没有合适的空位时，只把挡路的部分往右或
 * 往下推，再一级一级撑开外框，被推开的内容相对先后不变。整块新增的文件或目录先由 placement.js
 * 排好内部，再当成一块放入。只算矩形，不布线。
 */
import { pathOf } from './file-pieces.js';
import { Placement, SPACE, TUNE, callRank, fileClearance, isDataEdge, isReverseFlow, screenArea, solve } from './placement.js';

// 推动一个已有函数的代价（像素）：空位稍远也比挪动别人好，但不至于绕过大半张图。
const PUSH = 240, PUSH_FAR = 0.4;
// 既不与某一列也不与某一行对齐的位置：省下的一点线抵不上看着乱。
const ASKEW = 100;
// 就地放入的结果比重新摆放贵出三成以上，才放弃原画面。
export const FRESH_RATIO = 1.3;
// 按上次整图摆放的价格折算，明显没有贵到那个程度时直接采用，省去为比较而重新摆放。
// 函数数相差不到 5% 时折算很准，放到 1.25；隔得久了留足余量。
const clearlyFine = (n, base) => Math.abs(n - base.n) <= 0.05 * n ? 1.25 : 1.15;
// 每个新增项最多试推这么多处。
const TRIES = 40;
// 函数框在名字两侧留有三十多像素。新名字只比同伴宽出这么点时压进留白里，免得整条右侧都挪几个像素。
const SQUEEZE = 12;
// 一次新增不到已有函数的这个比例时，不为了统一宽度去动别的函数。
const WIDEN_FROM = 0.05;

const parentOf = (id) => id.slice(0, Math.max(0, id.lastIndexOf('/')));

/**
 * 同一文件的函数在大画布上一样宽，比各自的名字要宽。已在画面上的沿用当时的宽度，新放进老文件的与
 * 同伴一样宽或只略宽一点时压到一样宽；名字变长、原来的宽度放不下时才用新的宽度。
 */
export function keepWidths(sized, previous) {
  const old = new Map(), files = new Map(), most = sized.reduce((w, n) => Math.max(w, n.w), 190);
  for (const list of [previous.layoutSlots?.nodes, previous.nodes]) if (Array.isArray(list)) for (const n of list) old.set(n.id, n.w);
  for (const { file = 'unknown', w } of previous.nodes) files.set(file, files.has(file) && files.get(file) !== w ? 0 : w);
  return sized.map((n) => {
    const w = old.get(n.id) ?? files.get(n.file || 'unknown');
    return w >= n.w - SQUEEZE && w <= most ? { ...n, w } : n;
  });
}

/** 恢复框的层级；只保留仍有内容的框，腾出来的地方可以再用。 */
function restore(previous, nodes, group) {
  const old = new Map(previous.nodes.map(n => [n.id, n]));
  const rootBox = previous.containers?.find(c => c.root);
  const x = rootBox?.x ?? 0, y = rootBox?.y ?? 0;
  const root = { id: '', x, y, w: previous.width - x, h: previous.height - y, up: null, kids: [], depth: rootBox ? 1 : 0, count: 0 };
  const known = new Map([...(previous.containers || []), ...(previous.groups || [])].filter(b => !b.root).map(b => [b.id, b]));
  const boxes = new Map([['', root]]), items = new Map(), fresh = [];
  const paths = new Map((previous.groups || []).map(g => [g.id, pathOf(g)]));
  const open = (id) => {
    if (boxes.has(id)) return boxes.get(id);
    const rect = known.get(id);
    if (!rect) return null;
    const up = open(parentOf(id));
    if (!up) return null;
    const box = { id, label: rect.label, x: rect.x, y: rect.y, w: rect.w, h: rect.h, up, kids: [], depth: rect.depth, file: false, count: 0, from: rect };
    up.kids.push(box);
    boxes.set(id, box);
    return box;
  };
  for (const node of nodes) {
    const was = old.get(node.id), file = node.file || 'unknown';
    if (!was || was.file !== node.file || was.w !== node.w || was.h !== node.h) { fresh.push(node); continue; }
    const box = group ? open(paths.get(was.group) === file ? was.group : file) : root;
    if (!box) return null;
    if (group) box.file = true;
    const item = { node, x: was.x, y: was.y, w: node.w, h: node.h, up: box, count: 1 };
    box.kids.push(item);
    items.set(node.id, item);
  }
  const tally = (box) => { box.count = 0; for (const k of box.kids) { if (k.kids) tally(k); box.count += k.count; } };
  tally(root);
  return { root, boxes, items, fresh };
}

const shiftAll = (item, dx, dy) => {
  item.x += dx; item.y += dy;
  if (item.kids) for (const k of item.kids) shiftAll(k, dx, dy);
};

/**
 * 一条连线的价格，口径与 placement.js 相同。为一个新增项推开别人不值得太高的代价，方向不顺的加价减半；
 * 变量放在读写它的函数哪一侧都看得清，只略微偏向顺着数据流。
 */
function wire(sx, sy, sw, sh, tx, ty, tw, th, data) {
  const right = tx - sx - sw, dy = Math.abs(ty - sy + (th - sh) / 2);
  if (right > 0) return right + dy;
  const left = sx - tx - tw, down = ty - sy - sh;
  if (left > 0) return left + dy + (data ? TUNE.wing : down >= 0 ? TUNE.belowLeft : TUNE.left / 2);
  const gap = down >= 0 ? down : sy - ty - th;
  return gap + Math.abs(tx - sx + (tw - sw) / 2) + (data ? TUNE.wing : down >= 0 ? TUNE.below : TUNE.above / 2) + (gap > 40 ? TUNE.side : 0);
}

/** 框内的行列间距；成员多的文件与 placement.js 一样放宽。 */
function gapsOf(box) {
  if (box.file || !box.up && !box.kids.some(k => k.kids)) {
    const extra = box.file ? fileClearance(box.kids.length + 1) : 0;
    return [SPACE.nodeX + extra, SPACE.nodeY + extra];
  }
  return [SPACE.boxX, SPACE.boxY];
}

const meets = (a, b, gx, gy) => a.x < b.x + b.w + gx - 1e-6 && b.x < a.x + a.w + gx - 1e-6 && a.y < b.y + b.h + gy - 1e-6 && b.y < a.y + a.h + gy - 1e-6;

/**
 * 让出位置。grown 是新占的矩形：新增项沿 axis 推开起点不在它前面的子项；撑大的框（item）按原先的方位推，
 * 原来在右侧的只往右、在下方的只往下，因此先后不变，原有间距比标准小的也保持原样。
 * 返回被推开的子项及其新位置；新增项前面有东西挡着时返回 null。
 */
function giveWay(kids, grown, item, axis, gx, gy) {
  const moved = new Map(), queue = [];
  const push = (c, cur, dx, dy) => { moved.set(c, { x: cur.x + dx, y: cur.y + dy, w: c.w, h: c.h }); queue.push(c); };
  const clear = (now, was, self) => {
    for (const c of kids) {
      if (c === self) continue;
      const cur = moved.get(c) || c;
      if (!meets(now, cur, gx, gy)) continue;
      const right = c.x - was.x - was.w, down = c.y - was.y - was.h;
      // 原来就左右（上下）紧挨着的保持原间距，原来隔着老远、现在才碰上的按标准间距。
      const beside = c.y < was.y + was.h + gy && was.y < c.y + c.h + gy, stacked = c.x < was.x + was.w + gx && was.x < c.x + c.w + gx;
      const dx = right >= -1e-6 ? now.x + now.w + (beside ? Math.min(gx, right) : gx) - cur.x : Infinity;
      const dy = down >= -1e-6 ? now.y + now.h + (stacked ? Math.min(gy, down) : gy) - cur.y : Infinity;
      if (dx === Infinity && dy === Infinity || Math.min(dx, dy) <= 1e-6) continue;
      if (dx <= dy) push(c, cur, dx, 0); else push(c, cur, 0, dy);
    }
  };
  if (item) clear(grown, item, item);
  else for (const c of kids) {
    if (!meets(grown, c, gx, gy)) continue;
    if (axis === 'x' ? c.x < grown.x - 1e-6 : c.y < grown.y - 1e-6) return null;
    if (axis === 'x') push(c, c, grown.x + grown.w + gx - c.x, 0); else push(c, c, 0, grown.y + grown.h + gy - c.y);
  }
  // 每次推动只会更靠右或更靠下，最多推满一轮链条就停。
  for (let i = 0; i < queue.length && i < 4096; i++) clear(moved.get(queue[i]), queue[i], queue[i]);
  return moved;
}

/** 在 box 的 (x, y) 放一块 w × h，逐层推开和撑大；返回改动清单和价格，不改原状态。放不下返回 null。 */
const planAt = (box, x, y, w, h, axis, price) => makeRoom(box, { x, y, w, h }, null, axis, price);

/** start 是 c 里新占的矩形；item 是由此撑大的子框，新增项则为空。 */
function makeRoom(c, start, item, axis, price) {
  const steps = [], sizes = [], { x, y } = start;
  let pushed = 0, far = 0, root = c;
  for (;;) {
    const [gx, gy] = gapsOf(c), moved = giveWay(c.kids, start, item, axis, gx, gy);
    if (!moved) return null;
    let right = start.x + start.w, bottom = start.y + start.h;
    for (const [k, to] of moved) { right = Math.max(right, to.x + k.w); bottom = Math.max(bottom, to.y + k.h); }
    for (const [k, to] of moved) {
      const dx = to.x - k.x, dy = to.y - k.y;
      steps.push([k, dx, dy]); pushed += k.count; far += k.count * (dx + dy);
    }
    // 内容多出多少，外框就撑大多少；框里原有的余量先用掉。
    const pad = c.up ? SPACE.pad : SPACE.rootPad;
    const grownW = Math.max(c.w, right + pad - c.x), grownH = Math.max(c.h, bottom + pad - c.y);
    if (grownW - c.w < 1e-6 && grownH - c.h < 1e-6) break;
    sizes.push([c, grownW, grownH]);
    if (!c.up) break;
    start = { x: c.x, y: c.y, w: grownW, h: grownH };
    item = c;
    c = c.up;
  }
  while (root.up) root = root.up;
  const last = sizes.length && !sizes[sizes.length - 1][0].up ? sizes[sizes.length - 1] : [root, root.w, root.h];
  return { x, y, steps, sizes, pushed, cost: PUSH * pushed + PUSH_FAR * far + price * (screenArea(last[1], last[2]) - screenArea(root.w, root.h)) };
}

/** 离目标最近的若干个坐标。 */
function closest(list, target, limit) {
  const sorted = list.sort((a, b) => a - b).filter((v, i, all) => !i || v - all[i - 1] > 0.01);
  if (sorted.length <= limit) return sorted;
  return sorted.sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b).slice(0, limit).sort((a, b) => a - b);
}

/**
 * 与新增项有先后之分、已经放好的兄弟，before 为真的应当先读到：对一个函数是同一调用者在这个文件里
 * 先后调用的函数，对一块新文件或新目录是调用它、被它调用的兄弟框。
 */
function matesOf({ node, links }, box, items, callers) {
  const mates = [], net = new Map();
  if (!node) for (const { other, out, data } of links) {
    let peer = items.get(other);
    while (peer && peer.up !== box) peer = peer.up;
    if (peer && !data) net.set(peer, (net.get(peer) || 0) + (out ? -1 : 1));
  }
  for (const [peer, calls] of net) if (calls) mates.push({ peer, before: calls > 0 });
  if (node) for (const calls of callers.get(node.id) || []) {
    const at = calls.findIndex(c => c.id === node.id), rank = calls[at].rank;
    for (const step of [-1, 1]) for (let i = at + step; calls[i]; i += step) {
      const peer = items.get(calls[i].id);
      if (!peer || peer.up !== box || calls[i].rank === rank) continue;
      mates.push({ peer, before: step < 0 });
      break;
    }
  }
  return mates;
}

/** 把一块（一个函数，或排好内部的新文件 / 新目录）放进 box。 */
function putUnit(box, unit, items, price, callers) {
  const [gx, gy] = gapsOf(box), pad = box.up ? SPACE.pad : SPACE.rootPad, head = box.up ? SPACE.top : SPACE.rootTop;
  const left = box.kids.length ? Math.min(...box.kids.map(k => k.x)) : box.x + pad;
  const top = box.kids.length ? Math.min(...box.kids.map(k => k.y)) : box.y + head;
  const links = [];
  for (const { port, other, out, data } of unit.links) {
    const peer = items.get(other);
    if (peer) links.push({ port, peer, out, data });
  }
  const mates = matesOf(unit, box, items, callers);
  const cost = (x, y) => {
    let sum = 0;
    // 先调用的不能落在后调用的右侧或下方。
    for (const { peer, before } of mates) if (before ? x <= peer.x && y <= peer.y : x >= peer.x && y >= peer.y) sum += TUNE.order;
    if (!box.kids.some(k => Math.abs(k.x - x) < 0.5 || Math.abs(k.y - y) < 0.5)) sum += ASKEW;
    for (const { port, peer, out, data } of links) {
      const a = x + port.x, b = y + port.y;
      sum += out ? wire(a, b, port.w, port.h, peer.x, peer.y, peer.w, peer.h, data) : wire(peer.x, peer.y, peer.w, peer.h, a, b, port.w, port.h, data);
    }
    return sum;
  };
  // 与兄弟对齐的行列，以及与相连函数对成直线的位置。没有连线时排在最后一项之后。
  const xs = [left], ys = [top];
  for (const k of box.kids) {
    xs.push(k.x, k.x + k.w + gx); ys.push(k.y, k.y + k.h + gy);
    if (k.x - gx - unit.w >= left) xs.push(k.x - gx - unit.w);
    if (k.y - gy - unit.h >= top) ys.push(k.y - gy - unit.h);
    // 带备注的函数高一些，同一行按中线对齐。
    const middle = k.y + (k.h - unit.h) / 2;
    if (unit.node && !k.kids && k.h !== unit.h && middle >= top) ys.push(middle);
  }
  let tx = 0, ty = 0;
  for (const { port, peer } of links) {
    const x = peer.x + (peer.w - port.w) / 2 - port.x, y = peer.y + (peer.h - port.h) / 2 - port.y;
    if (y >= top) ys.push(y);
    if (x >= left) xs.push(x);
    tx += peer.x - port.x; ty += peer.y - port.y;
  }
  // 全体的右侧和下方总能放下，保证不会无处可去。
  const right = Math.max(left, ...box.kids.map(k => k.x + k.w + gx)), bottom = Math.max(top, ...box.kids.map(k => k.y + k.h + gy));
  const tail = box.kids.at(-1);
  tx = links.length ? tx / links.length : tail ? tail.x : left;
  ty = links.length ? ty / links.length : tail ? tail.y + tail.h + gy : top;
  const spots = [];
  for (const x of closest(xs, tx, 28)) for (const y of closest(ys, ty, 28)) {
    // 没有连线的一项不讲究远近，按阅读顺序落在前一项附近。
    spots.push([links.length ? cost(x, y) : Math.abs(x - tx) + Math.abs(y - ty), x, y]);
  }
  for (const [x, y] of [[left, bottom], [right, top]]) spots.push([links.length ? cost(x, y) : Math.abs(x - tx) + Math.abs(y - ty), x, y]);
  spots.sort((a, b) => a[0] - b[0] || a[2] - b[2] || a[1] - b[1]);
  // 先找不碰任何东西的最近空位，再看推开别人能不能更好。
  let best = null, tried = 0;
  const roomW = box.x + box.w - pad + 1e-6, roomH = box.y + box.h - pad + 1e-6;
  const spot = { x: 0, y: 0, w: unit.w, h: unit.h };
  for (const [wires, x, y] of spots) {
    if (x + unit.w > roomW || y + unit.h > roomH) continue;
    spot.x = x; spot.y = y;
    if (box.kids.some(k => meets(spot, k, gx, gy))) continue;
    best = { x, y, steps: [], sizes: [], pushed: 0, cost: 0, total: wires };
    break;
  }
  for (const [wires, x, y] of spots) {
    if (best && (wires >= best.total || tried++ > TRIES)) break;
    for (const axis of ['x', 'y']) {
      const plan = planAt(box, x, y, unit.w, unit.h, axis, price);
      if (!plan) continue;
      plan.total = wires + plan.cost;
      if (!best || plan.total < best.total - 1e-6) best = plan;
      if (!plan.pushed) break;
    }
  }
  return best;
}

/** 新函数单独成块；同属一个新文件或新目录的先排好内部。 */
function unitsOf(state, edges, group) {
  const { boxes, fresh } = state, blocks = new Map(), units = [];
  const ids = new Set(fresh.map(n => n.id)), links = new Map(fresh.map(n => [n.id, []]));
  for (const e of edges) {
    if (e.from === e.to) continue;
    const back = isReverseFlow(e), s = back ? e.to : e.from, t = back ? e.from : e.to, data = isDataEdge(e);
    if (ids.has(s)) links.get(s).push({ other: t, out: true, data });
    if (ids.has(t)) links.get(t).push({ other: s, out: false, data });
  }
  for (const node of fresh) {
    const file = node.file || 'unknown';
    if (!group || boxes.has(file)) {
      const port = { x: 0, y: 0, w: node.w, h: node.h };
      units.push({ into: group ? file : '', w: node.w, h: node.h, node, links: links.get(node.id).map(l => ({ ...l, port })) });
      continue;
    }
    let block = file;
    while (parentOf(block) && !boxes.has(parentOf(block))) block = parentOf(block);
    if (!blocks.has(block)) blocks.set(block, []);
    blocks.get(block).push(node);
  }
  for (const [id, list] of blocks) {
    const inside = new Set(list.map(n => n.id));
    const p = new Placement(list, edges.filter(e => inside.has(e.from) && inside.has(e.to)), {});
    solve(p);
    const { m, X, Y, W, H } = p, b = m.n + m.boxes.findIndex(box => box.id === id), x0 = X[b], y0 = Y[b];
    const unit = { into: parentOf(id), w: W[b], h: H[b], links: [], nodes: [], boxes: [] };
    list.forEach((node, i) => {
      const port = { x: X[i] - x0, y: Y[i] - y0, w: W[i], h: H[i] };
      unit.nodes.push({ node, ...port });
      for (const l of links.get(node.id)) if (!inside.has(l.other)) unit.links.push({ ...l, port });
    });
    m.boxes.forEach((box, i) => {
      if (box.id !== id && !box.id.startsWith(id + '/')) return;
      unit.boxes.push({ id: box.id, label: box.label, file: box.file, x: X[m.n + i] - x0, y: Y[m.n + i] - y0, w: W[m.n + i], h: H[m.n + i] });
    });
    units.push(unit);
  }
  return units;
}

function apply({ steps, sizes }) {
  for (const [item, dx, dy] of steps) shiftAll(item, dx, dy);
  for (const [c, w, h] of sizes) { c.w = w; c.h = h; }
}

/** 新函数的名字比同伴都长：整个文件一起加宽，后面各列依次右移，文件框照常往外撑。 */
function widen(box, width, price) {
  const kids = box.kids.slice().sort((a, b) => a.x - b.x), old = kids[0].w, column = new Map();
  for (const k of kids) {
    let at = 0;
    for (const j of kids) { if (j.x + j.w > k.x) break; at = Math.max(at, column.get(j) + 1); }
    column.set(k, at);
  }
  for (const [k, at] of column) { k.x += at * (width - old); k.w = width; }
  const w = Math.max(box.w, ...kids.map(k => k.x + width + SPACE.pad - box.x));
  if (w > box.w) apply(makeRoom(box.up, { x: box.x, y: box.y, w, h: box.h }, box, 'x', price));
  box.w = w;
}

function commit(state, box, unit, plan) {
  apply(plan);
  const { boxes, items } = state;
  if (unit.node) {
    const item = { node: unit.node, x: plan.x, y: plan.y, w: unit.w, h: unit.h, up: box, count: 1, added: true };
    box.kids.push(item);
    items.set(unit.node.id, item);
  } else {
    for (const b of unit.boxes) {
      const up = boxes.get(parentOf(b.id)), entry = { ...b, x: plan.x + b.x, y: plan.y + b.y, up, kids: [], depth: up.depth + 1, count: 0, added: true };
      up.kids.push(entry);
      boxes.set(b.id, entry);
    }
    for (const n of unit.nodes) {
      const up = boxes.get(n.node.file || 'unknown'), item = { node: n.node, x: plan.x + n.x, y: plan.y + n.y, w: n.w, h: n.h, up, count: 1, added: true };
      up.kids.push(item);
      items.set(n.node.id, item);
    }
  }
  const size = unit.node ? 1 : unit.nodes.length;
  for (let b = box; b; b = b.up) b.count += size;
  if (unit.boxes) for (const n of unit.nodes) for (let b = boxes.get(n.node.file || 'unknown'); b && b !== box; b = b.up) b.count++;
}

/** 任意矩形摆放的价格，用来比较就地放入与重新摆放；items 提供每个函数的矩形。 */
export function canvasPrice(edges, rectOf, width, height, unit) {
  let sum = 0;
  for (const e of edges) {
    if (e.from === e.to) continue;
    const back = isReverseFlow(e), s = rectOf(back ? e.to : e.from), t = rectOf(back ? e.from : e.to);
    if (s && t) sum += wire(s.x, s.y, s.w, s.h, t.x, t.y, t.w, t.h, isDataEdge(e));
  }
  return sum + unit * screenArea(width, height);
}

/** 整张画面的价格，随画面保存，以后连续新增时据此判断是否已经摊得太散。 */
export function priceOf(view) {
  const rects = new Map(view.nodes.map(n => [n.id, n]));
  return Math.round(canvasPrice(view.edges, id => rects.get(id), view.width, view.height, unitPrice(view.nodes, view.edges)));
}

const unitPrice = (nodes, edges) => TUNE.area * (0.36 * Math.max(4, edges.length) / Math.sqrt(nodes.reduce((sum, n) => sum + n.w * n.h, 0) * 5 || 1) + 0.003);

/**
 * 返回放好新增项的画面（连线未处理），以及每个已有函数的位移和加宽；previous 不完整时返回 null。
 * fresh() 惰性给出重新摆放的画面，只在就地放入看起来不划算时才计算；放弃就地放入时返回的 view 为空。
 */
export function insertIntoLayout(previous, nodes, edges, { group = true, fresh } = {}) {
  nodes = keepWidths(nodes, previous);
  const state = restore(previous, nodes, group);
  if (!state) return null;
  const { root, boxes, items } = state, kept = items.size, added = state.fresh.length;
  if (!kept || !added) return null;
  const unit = unitPrice(nodes, edges), before = new Map([...items].map(([id, i]) => [id, [i.x, i.y, i.w]]));

  // 一次加入许多函数时反正要让位，顺便让每个文件的函数仍然一样宽。
  if (group && added >= WIDEN_FROM * kept) for (const box of boxes.values()) {
    const mine = state.fresh.filter(n => (n.file || 'unknown') === box.id), width = Math.max(...mine.map(n => n.w));
    if (!mine.length || box.kids.some(k => k.kids || k.w !== box.kids[0].w)) continue;
    if (width > box.kids[0].w) widen(box, width, unit);
    for (const n of mine) n.w = box.kids[0].w;
  }
  // 每个调用者的被调者按调用先后排好，记在各个被调者名下。
  const callers = new Map(), calls = new Map();
  for (const e of edges) {
    const rank = isDataEdge(e) || e.from === e.to ? 0 : callRank(e);
    if (rank) (calls.get(e.from) || calls.set(e.from, []).get(e.from)).push({ id: e.to, rank });
  }
  for (const list of calls.values()) {
    list.sort((a, b) => a.rank - b.rank);
    for (const { id } of list) (callers.get(id) || callers.set(id, new Set()).get(id)).add(list);
  }
  // 先放与画面联系最多的，后放的可以挨着先放的。
  const units = unitsOf(state, edges, group);
  while (units.length) {
    let pick = 0, most = -1;
    units.forEach((u, i) => {
      const linked = u.links.reduce((sum, l) => sum + (items.has(l.other) ? 1 : 0), 0);
      if (linked > most) { most = linked; pick = i; }
    });
    const [u] = units.splice(pick, 1), box = boxes.get(u.into), plan = putUnit(box, u, items, unit, callers);
    if (!plan) return null;
    commit(state, box, u, plan);
  }

  let moved = 0;
  const shift = new Map();
  for (const [id, [x, y, w]] of before) {
    const i = items.get(id), dx = i.x - x, dy = i.y - y;
    shift.set(id, [dx, dy, i.w - w]);
    if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) moved++;
  }
  const end = canvasPrice(edges, id => items.get(id), root.w, root.h, unit), base = previous.layoutBase;
  const dense = (n, v) => v / n ** 1.5;
  // 小图重新摆放走的是另一套算法，不能拿来比价，只按上次整图的价格折算。
  const total = kept + added, share = base ? dense(total, end) / dense(base.n, base.price) : 0;
  let ratio = null, against = base;
  if (!fresh && (added > kept || share > FRESH_RATIO)) return { fresh: null, ratio: share, moved, kept, added };
  if (fresh && (added > kept || !base || share > clearlyFine(total, base))) {
    const other = fresh(), rects = new Map(other.nodes.map(n => [n.id, n]));
    against = { n: total, price: Math.round(canvasPrice(edges, id => rects.get(id), other.width, other.height, unit)) };
    ratio = end / against.price;
    if (added > kept || ratio > FRESH_RATIO) return { fresh: other, ratio, moved, kept, added };
  }

  const view = { width: root.x + root.w, height: root.y + root.h, layoutDirection: previous.layoutDirection === 'DOWN' ? 'DOWN' : 'RIGHT',
    ...(against && { layoutBase: against }), groups: [], containers: [],
    nodes: nodes.map((n) => { const i = items.get(n.id); return { ...n, x: i.x, y: i.y, w: i.w, ...(group && { group: i.up?.id || n.file || 'unknown' }) }; }) };
  const top = previous.containers?.find(c => c.root);
  if (top) view.containers.push({ ...top, x: root.x, y: root.y, w: Math.max(top.w, root.w), h: Math.max(top.h, root.h) });
  const write = (box) => {
    for (const b of box.kids) if (b.kids) {
      const { id, label, x, y, w, h, depth } = b;
      (b.file ? view.groups : view.containers).push({ ...b.from, id, label, x, y, w, h, depth });
      write(b);
    }
  };
  write(root);
  return { view, shift, moved, kept, added, ratio, price: end };
}
