/**
 * 大画布的快速摆放：只计算函数、文件框和目录框的矩形，不布线。
 *
 * 每个框的内容写成一串记号：子项编号，以及并排（ROW）/ 叠放（COL）的起止。同一串记号既决定
 * 大小也决定坐标，交换或挪动子项只改几个记号，可以反复试算。步骤：
 *  1. 按调用先后给框内的子项排序：调用者在前，被调者按调用顺序；
 *  2. 自底向上为每个框保留几种宽高不同的排法，合并时按连线的长度和占地计价，整图取实际价格最低的一种；
 *  3. 自顶向下逐框交换、挪动子项，框外的一端使用当前真实坐标；
 * 不看时钟，工作量按试算次数封顶；需要随机走步的地方用固定种子的数列。同样的输入得到同样的图。
 */
import { textWidth } from './layout-metrics.js';
import { numberedCallLabel } from './labels.js';

export const ROW = -1, COL = -2, END = -3;
export const FOLD_FROM = 6;

export const isReverseFlow = (e) => (e.kind === 'var' || e.kind === 'df-read') && e.via === '读';
export const flowSource = (e) => isReverseFlow(e) ? e.to : e.from;
export const flowTarget = (e) => isReverseFlow(e) ? e.from : e.to;
export const isDataEdge = (e) => e.kind === 'var' || e.kind === 'dataflow' || !!e.kind?.startsWith('df-');

// 两个方向的通道分别为调用顺序、平行读写线和端口转弯留空间。
export const ACCESS_GAP = { x: 80, y: 46 };

/** 只为存在多处读写的网状文件增加试排，纯调用链维持原样。 */
export function sharedFiles(nodes, edges) {
  const byId = new Map(nodes.map(n => [n.id, n])), access = new Map(), files = new Map();
  for (const e of edges) {
    if (!isDataEdge(e)) continue;
    const a = byId.get(e.from), b = byId.get(e.to);
    if (!a || !b || a.file !== b.file || (a.kind === 'var') === (b.kind === 'var')) continue;
    const [v, f] = a.kind === 'var' ? [a, b] : [b, a];
    if (!access.has(v)) access.set(v, new Set());
    access.get(v).add(f);
  }
  for (const [v, peers] of access) {
    const key = v.file || 'unknown';
    if (!files.has(key)) files.set(key, { variables: 0, links: 0 });
    const file = files.get(key);
    file.variables++;
    file.links += peers.size;
  }
  return new Set([...files].filter(([, f]) => f.variables >= 2 && f.links >= f.variables + 2).map(([file]) => file));
}

export function explicitRank(e) {
  const raw = e.labels ?? e.label;
  const label = raw && numberedCallLabel(Array.isArray(raw) ? raw : [raw]);
  return label ? Number(label.text.trim().slice(4)) : parseInt(e.callNumbers?.[0], 10) || Number(e.orderGroup) || 0;
}
export const callRank = (e) => explicitRank(e) || e.line || 0;

// 间距按路由器的口径取：线离节点 5px，端口引出 15px，平行通道 13px。
export const SPACE = { rootPad: 24, rootTop: 32, pad: 10, top: 32, nodeY: 18, nodeX: 40, boxX: 26, boxY: 22 };

/** 走线、拐向、顺序和占地都折成像素，逐项相加就是一种摆法的价格。 */
export const TUNE = {
  below: 150, belowLeft: 500, above: 2500, left: 3000, // 被调者在正下方、左下方、正上方、左侧时的加价
  hub: 150, // 与三个以上同文件函数相连的，每多一个，叠放在正上正下再加这么多
  fan: 750, // 与八个以上同文件函数相连的，至少加这么多：入口必须单独占一列
  wing: 80, // 同文件的变量叠放在函数正下方
  side: 200, // 上下相连却隔着别的函数，线要从旁边绕过去
  order: 2000, orderFar: 200, // 被调者的阅读顺序与调用顺序相反：同一文件 / 跨文件
  lead: 10, // 只调用兄弟框、自己不被调用的框（任务文件、模块入口）排在被调者后面；按函数数的 1.5 次方放大，与总价同步
  area: 0.3, lo: 1.2, hi: 1.5, // 占地的权重；宽高比在 lo ~ hi 之内不加价
  head: 10, // 有线从上方进来的文件，标题下多留的高度
  // 以下只控制试算多少：子项不超过 dp 个时逐段合并，不超过 exhaustive 个时穷举交换和挪动。
  dp: 6, exhaustive: 7, passes: 4, cap: 1.5e5, heat: 0.6, tries: 50, base: 3e5, each: 3000,
};

/** 小文件沿用基本间距；从第九个成员起逐步留出并行走线和标注的空间。 */
export const fileClearance = count => Math.min(24, Math.max(0, Math.ceil((count - 8) / 4)) * 4);

/** 节点、框、连线整理成数组；连线挂到两端各级框以及最近的公共框上。 */
export function canvasModel(nodes, edges, { group = true, paths = null } = {}) {
  const n = nodes.length;
  const index = new Map(), byPath = new Map();
  for (let i = 0; i < n; i++) index.set(nodes[i].id, i);
  const boxes = [{ id: '', label: '', up: -1, depth: 0, kids: [], file: false }];
  const owner = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const path = paths ? paths.get(nodes[i].id) : nodes[i].file || 'unknown';
    let b = byPath.get(path);
    if (b === undefined) {
      b = 0;
      for (let end = path.indexOf('/'); ; end = path.indexOf('/', end + 1)) {
        const id = end < 0 ? path : path.slice(0, end);
        let next = byPath.get(id);
        if (next === undefined) {
          next = boxes.length;
          boxes.push({ id, label: id.slice(id.lastIndexOf('/') + 1), up: b, depth: boxes[b].depth + 1, kids: [], file: false });
          boxes[b].kids.push(n + next);
          byPath.set(id, next);
        }
        b = next;
        if (end < 0) break;
      }
    }
    boxes[b].kids.push(i);
    boxes[b].file = true;
    owner[i] = b;
  }

  const B = boxes.length, slot = new Int32Array(n + B);
  for (const box of boxes) for (let k = 0; k < box.kids.length; k++) slot[box.kids[k]] = k;
  const S = [], T = [], Q = [], R = [], C = [], pair = new Map();
  for (const e of edges) {
    const back = isReverseFlow(e);
    const s = index.get(back ? e.to : e.from), t = index.get(back ? e.from : e.to);
    if (s === undefined || t === undefined || s === t) continue;
    const key = s * n + t, rank = callRank(e), call = isDataEdge(e) ? 0 : 1;
    const f = pair.get(key);
    if (f === undefined) {
      pair.set(key, S.length);
      S.push(s); T.push(t); Q.push(1); R.push(rank); C.push(call);
    } else {
      Q[f]++;
      if (rank && (!R[f] || rank < R[f])) R[f] = rank;
      if (call) C[f] = 1;
    }
  }
  const out = Array.from({ length: n }, () => []), incoming = new Int32Array(n);
  for (let f = 0; f < S.length; f++) { out[S[f]].push(f); incoming[T[f]]++; }
  for (const list of out) if (list.length > 1) list.sort((a, b) => R[a] - R[b] || a - b);

  const touch = Array.from({ length: B }, () => []), pairs = Array.from({ length: B }, () => []);
  for (let f = 0; f < S.length; f++) {
    let a = owner[S[f]], b = owner[T[f]], i = S[f], j = T[f];
    while (a !== b) {
      if (boxes[a].depth >= boxes[b].depth) { touch[a].push(f, slot[i], -1); i = n + a; a = boxes[a].up; }
      else { touch[b].push(f, -1, slot[j]); j = n + b; b = boxes[b].up; }
    }
    touch[a].push(f, slot[i], slot[j]);
  }
  // 同一调用者先后调用的两个函数，记在最近的公共框上。
  for (const list of out) {
    let last = -1;
    for (const f of list) {
      if (!C[f] || !R[f]) continue;
      if (last >= 0 && R[last] !== R[f]) {
        let a = owner[T[last]], b = owner[T[f]], i = T[last], j = T[f];
        const near = a === b;
        while (a !== b) {
          if (boxes[a].depth >= boxes[b].depth) { i = n + a; a = boxes[a].up; }
          else { j = n + b; b = boxes[b].up; }
        }
        if (i !== j) pairs[a].push(slot[i], slot[j], near ? NEAR : FAR);
      }
      last = f;
    }
  }
  leadPairs({ n, boxes, touch, pairs, Q, C });
  return { nodes, n, boxes, B, owner, slot, S, T, Q, R, C, out, incoming, touch, pairs, group };
}

/** 只横排覆盖全部同级子框的短链。touch 已按实际流向投影到最近公共父框，-1 表示框外。 */
export function serialRows({ group, boxes, touch, n }) {
  const rows = new Map();
  if (!group) return rows;
  boxes.forEach(({ id, file, kids }, b) => {
    if (file || kids.length < 2 || kids.length >= FOLD_FROM) return;
    const next = new Map(), prev = new Map(), links = touch[b];
    for (let i = 0; i < links.length; i += 3) {
      const s = links[i + 1], t = links[i + 2];
      // 同一对框之间可有多条边。外部边只允许从链头进入或从链尾离开。
      if (s >= 0 && next.has(s) && next.get(s) !== t) return;
      if (t >= 0 && prev.has(t) && prev.get(t) !== s) return;
      if (s >= 0) next.set(s, t);
      if (t >= 0) prev.set(t, s);
    }
    let at = kids.findIndex((_, i) => (prev.get(i) ?? -1) < 0);
    const order = [];
    while (at >= 0 && order.length < kids.length) {
      order.push(boxes[kids[at] - n].id);
      at = next.get(at) ?? -1;
    }
    if (order.length === kids.length && at < 0) rows.set(id, order);
  });
  return rows;
}

/** pairs 里一对子项的性质：跨文件、同文件的先后调用，以及带头的框与它调用的兄弟。 */
const FAR = 0, NEAR = 1, LEAD = 2;

/** 几乎只往外调用的框是这一层的入口。单看线长它常被挤到中间，先后关系就看不出来，因此另记一笔。读写变量不算。 */
function leadPairs({ n, boxes, touch, pairs, Q, C }) {
  for (let b = 0; b < boxes.length; b++) {
    const { kids } = boxes[b], list = touch[b], k = kids.length;
    if (k < 2 || kids.every(id => id < n)) continue;
    const gives = new Float64Array(k), takes = new Float64Array(k), seen = new Set();
    for (let i = 0; i < list.length; i += 3) if (C[list[i]] && list[i + 1] >= 0 && list[i + 2] >= 0) { gives[list[i + 1]] += Q[list[i]]; takes[list[i + 2]] += Q[list[i]]; }
    for (let i = 0; i < list.length; i += 3) {
      const s = list[i + 1], t = list[i + 2];
      if (s < 0 || t < 0 || !C[list[i]] || kids[s] < n || takes[s] * 4 > gives[s] || seen.has(s * k + t)) continue;
      seen.add(s * k + t);
      pairs[b].push(s, t, LEAD);
    }
  }
}

/** 逆后序：调用者先于被调者，独占的子树连续，多人共用的函数排在全部调用者之后。 */
function flowOrder({ nodes, n, out, T, incoming }) {
  const seen = new Uint8Array(n), post = [], stack = [], at = new Int32Array(n);
  const period = i => (nodes[i].taskPeriods || []).reduce((min, { us }) => us > 0 && us < min ? us : min, Infinity);
  const first = [], rest = [];
  for (let i = 0; i < n; i++) (nodes[i].taskEntry || !incoming[i] ? first : rest).push(i);
  if (first.some(i => nodes[i].taskEntry)) {
    const key = new Map(first.map(i => [i, nodes[i].taskEntry ? period(i) : Infinity]));
    first.sort((a, b) => Number(!!nodes[b].taskEntry) - Number(!!nodes[a].taskEntry) || (key.get(a) < key.get(b) ? -1 : key.get(a) > key.get(b) ? 1 : a - b));
  }
  const visit = root => {
    if (seen[root]) return;
    seen[root] = 1;
    stack.push(root);
    while (stack.length) {
      const v = stack[stack.length - 1], list = out[v];
      if (at[v] < list.length) {
        const next = T[list[list.length - 1 - at[v]++]];
        if (!seen[next]) { seen[next] = 1; stack.push(next); }
      } else { post.push(v); stack.pop(); }
    }
  };
  // 后访问的根排在前面，因此从低优先级开始。环上没有入口的函数最后补，位置最靠前也不影响先后。
  for (let i = rest.length - 1; i >= 0; i--) if (!first.length) visit(rest[i]);
  for (let i = first.length - 1; i >= 0; i--) visit(first[i]);
  const order = new Float64Array(n);
  let next = 0;
  for (let i = post.length - 1; i >= 0; i--) order[post[i]] = next++;
  for (const i of rest) if (!seen[i]) order[i] = next++;
  return order;
}

/** 占地：宽高比超出常用范围时加倍计价，又长又窄的图要缩得更小才能看全。 */
export function screenArea(w, h, { lo, hi } = TUNE) {
  const r = w / Math.max(1, h), off = r > hi ? r / hi : r < lo ? lo / Math.max(r, 1e-6) : 1;
  return w * h * off * off;
}

/** 整张画布的摆放状态。构造时完成步骤 1，solve() 完成其余步骤。 */
export class Placement {
  constructor(nodes, edges, options = {}) {
    const m = this.m = canvasModel(nodes, edges, options), tune = this.tune = { ...TUNE, ...options.tune };
    // 图越大连线越长，方向的加价跟着放大，否则调用者会为了省线排到被调者后面。
    const scale = Math.max(1, Math.sqrt(m.n / 120));
    for (const name of ['belowLeft', 'above', 'left']) tune[name] *= scale;
    this.late = [tune.orderFar, tune.order, tune.lead * m.n ** 1.5];
    const space = this.space = { ...SPACE, ...options.space }, items = m.n + m.B;
    this.X = new Float64Array(items); this.Y = new Float64Array(items);
    this.W = new Float64Array(items); this.H = new Float64Array(items);
    this.RX = new Float64Array(items); this.RY = new Float64Array(items);
    let area = 0, links = 0;
    for (let i = 0; i < m.n; i++) { this.W[i] = nodes[i].w; this.H[i] = nodes[i].h; area += nodes[i].w * nodes[i].h; }
    for (const q of m.Q) links += q;
    this.links = links;
    // 一个函数调用同文件的许多函数（或被许多函数调用）时单独占一列，其余在旁边折行，入口才看得出来。
    const fan = new Int32Array(m.n * 2);
    for (let f = 0; f < m.S.length; f++) if (m.owner[m.S[f]] === m.owner[m.T[f]]) { fan[m.S[f]]++; fan[m.n + m.T[f]]++; }
    // 同文件的变量放在读写它的函数旁边，不插进上下相连的调用链。
    const { below, hub, wing } = this.tune, wide = count => Math.max(count > 8 ? this.tune.fan : 0, Math.min(5, Math.max(0, count - 2)) * hub);
    this.low = Float64Array.from(m.S, (s, f) => m.owner[s] !== m.owner[m.T[f]] ? below : !m.C[f] ? below + wing
      : below + wide(Math.max(fan[s], fan[m.n + m.T[f]])));
    // 走线总长随画布边长增长，占地的价格据此折算，不随图的大小另调。
    this.price = this.tune.area * (0.36 * Math.max(4, links) / Math.sqrt(area * 5 || 1) + 0.003);
    this.lanes = m.boxes.map(b => b.file && b.kids.every(k => k < m.n));
    // 同一文件的函数一样宽：上下左右都对齐，相邻两行的连线不会因为中点错开而打折。
    m.boxes.forEach((b, i) => {
      if (!this.lanes[i]) return;
      const w = b.kids.reduce((max, k) => Math.max(max, this.W[k]), 0);
      for (const k of b.kids) this.W[k] = w;
    });
    // 成员多的文件线也多，行列之间和标题下方按人数放宽。
    this.extra = m.boxes.map((b, i) => this.lanes[i] ? fileClearance(b.kids.length) : 0);
    // 只给读写密集的文件放宽内部通道，文件框、目录框仍沿用正常间距。
    const networks = m.group ? sharedFiles(nodes, edges) : new Set();
    this.access = m.boxes.map(b => b.file && networks.has(b.id));
    this.pad = m.boxes.map((b, i) => !i ? space.rootPad : m.group ? space.pad + this.extra[i] / 2 : 0);
    this.top = m.boxes.map((b, i) => !i ? space.rootTop : m.group ? space.top + this.extra[i] / 2 : 0);
    this.min = m.boxes.map((b, i) => i && m.group ? textWidth(b.label) + 2 * this.pad[i] + 4 : 0);
    this.prog = new Array(m.B);
    this.alts = new Array(m.B);
    const widest = m.boxes.reduce((w, b) => Math.max(w, b.kids.length), 1);
    this.px = new Float64Array(widest + 1); this.py = new Float64Array(widest + 1);
    this.cw = new Float64Array(widest + 1); this.ch = new Float64Array(widest + 1); this.turn = new Int32Array(widest + 1);
    this.stack = new Float64Array(8 * widest + 64);
    this.outW = 0; this.outH = 0;
    this.search = new Search(this);
  }

  gapX(b) {
    if (!this.lanes[b] && this.m.group) return this.space.boxX;
    return Math.max(this.space.nodeX, this.access[b] ? ACCESS_GAP.x : 0) + this.extra[b];
  }
  gapY(b) {
    if (!this.lanes[b] && this.m.group) return this.space.boxY;
    return Math.max(this.space.nodeY, this.access[b] ? ACCESS_GAP.y : 0) + this.extra[b];
  }

  /** 执行一串记号：子项坐标写入 px / py，先后次序写入 turn，内容尺寸写入 outW / outH。 */
  run(prog, len, x0, y0, gx, gy) {
    const { px, py, cw, ch, turn, stack } = this;
    // 最内层行列的状态放在局部变量里，只有进出括号时才存取栈。
    let row = 0, x = x0, y = y0, thick = 0, sp = 0, w = 0, h = 0;
    for (let i = 0; i < len; i++) {
      const c = prog[i];
      if (c >= 0) {
        w = cw[c]; h = ch[c];
        px[c] = x; py[c] = y; turn[c] = i;
      } else if (c === END) {
        const startX = stack[sp - 2], startY = stack[sp - 1];
        if (row === 1) { w = x - gx - startX; h = thick; } else { h = y - gy - startY; w = thick; }
        x = startX; y = startY; thick = stack[sp - 3]; row = stack[sp - 4];
        sp -= 4;
      } else {
        stack[sp] = row; stack[sp + 1] = thick; stack[sp + 2] = x; stack[sp + 3] = y;
        sp += 4;
        row = c === ROW ? 1 : 2; thick = 0;
        continue;
      }
      if (row === 1) { x += w + gx; if (h > thick) thick = h; }
      else if (row === 2) { y += h + gy; if (w > thick) thick = w; }
    }
    this.outW = w; this.outH = h;
  }

  /** 只算一个框的内容尺寸，其中一个子项换成给定大小。 */
  extent(b, slot, w0, h0) {
    const { kids } = this.m.boxes[b], prog = this.prog[b], { W, H, stack } = this, gx = this.gapX(b), gy = this.gapY(b);
    let row = 0, main = 0, thick = 0, sp = 0, w = 0, h = 0;
    for (let i = 0; i < prog.length; i++) {
      const c = prog[i];
      if (c >= 0) {
        if (c === slot) { w = w0; h = h0; } else { const id = kids[c]; w = W[id]; h = H[id]; }
      } else if (c === END) {
        if (row === 1) { w = main - gx; h = thick; } else { h = main - gy; w = thick; }
        main = stack[--sp]; thick = stack[--sp]; row = stack[--sp];
      } else {
        stack[sp++] = row; stack[sp++] = thick; stack[sp++] = main;
        row = c === ROW ? 1 : 2; main = 0; thick = 0;
        continue;
      }
      if (row === 1) { main += w + gx; if (h > thick) thick = h; }
      else if (row === 2) { main += h + gy; if (w > thick) thick = w; }
    }
    this.outW = w; this.outH = h;
  }

  /** 同一文件的函数占等宽等高的格子，行列自然对齐；目录里的子框用各自的大小。 */
  sizes(b) {
    const { kids } = this.m.boxes[b], { cw, ch, W, H } = this;
    let w = 0, h = 0;
    for (let k = 0; k < kids.length; k++) { cw[k] = W[kids[k]]; ch[k] = H[kids[k]]; if (cw[k] > w) w = cw[k]; if (ch[k] > h) h = ch[k]; }
    if (this.lanes[b]) for (let k = 0; k < kids.length; k++) { cw[k] = w; ch[k] = h; }
  }

  /** 重算一个框的大小和子项的相对位置；返回大小是否改变。 */
  measure(b) {
    const { kids } = this.m.boxes[b], { px, py, RX, RY } = this, id = this.m.n + b;
    this.sizes(b);
    this.run(this.prog[b], this.prog[b].length, this.pad[b], this.top[b], this.gapX(b), this.gapY(b));
    // 带备注的函数高一些，同一行按中线对齐。
    for (let k = 0; k < kids.length; k++) { RX[kids[k]] = px[k]; RY[kids[k]] = py[k] + (this.ch[k] - this.H[kids[k]]) / 2; }
    const w = Math.max(this.outW + 2 * this.pad[b], this.min[b]), h = this.outH + this.top[b] + this.pad[b];
    const changed = Math.abs(w - this.W[id]) > 1e-9 || Math.abs(h - this.H[id]) > 1e-9;
    this.W[id] = w; this.H[id] = h;
    return changed;
  }

  /** 上下两项之间隔着同框的其他子项。 */
  between(kids, a, c) {
    const { X, Y, W, H } = this, top = Y[a] < Y[c] ? a : c, low = top === a ? c : a, y1 = Y[top] + H[top], y2 = Y[low];
    const x1 = Math.max(X[a], X[c]), x2 = Math.min(X[a] + W[a], X[c] + W[c]);
    for (const k of kids) if (k !== a && k !== c && Y[k] < y2 && Y[k] + H[k] > y1 && X[k] < x2 && X[k] + W[k] > x1) return true;
    return false;
  }

  /** 从一个框往外传递大小变化，再更新受影响子树的绝对坐标。 */
  settle(b) {
    const { boxes } = this.m;
    let top = b;
    while (this.measure(top) && boxes[top].up >= 0) top = boxes[top].up;
    this.locate(top);
    return top;
  }

  /** 由各框的排法重算整图。 */
  arrange() {
    for (let b = this.m.B - 1; b >= 0; b--) this.measure(b);
    this.locate(0);
  }

  locate(b) {
    const { n, boxes } = this.m, { X, Y, RX, RY } = this, x = X[n + b], y = Y[n + b];
    for (const k of boxes[b].kids) {
      X[k] = x + RX[k]; Y[k] = y + RY[k];
      if (k >= n) this.locate(k - n);
    }
  }

  canvas(w, h) { return screenArea(w, h, this.tune); }

  /**
   * 整图的价格。连线按"右出左进、上下相邻时走上下"估计长度，与路由器的习惯一致；
   * 被调者落在左侧或上方、竖线被同框的其他子项挡住、阅读顺序与调用顺序相反都要加价。
   */
  total() {
    const { m, X, Y, W, H, tune } = this, { S, T, Q, n, boxes } = m;
    let sum = 0;
    for (let b = 0; b < m.B; b++) {
      const list = m.touch[b], { kids } = boxes[b];
      for (let i = 0; i < list.length; i += 3) {
        const a = list[i + 1], c = list[i + 2];
        if (a < 0 || c < 0) continue;
        const f = list[i], s = S[f], t = T[f], sx = X[s], sy = Y[s], tx = X[t], ty = Y[t];
        const right = tx - sx - W[s], dy = Math.abs(ty - sy + (H[t] - H[s]) * 0.5);
        if (right > 0) { sum += Q[f] * (right + dy); continue; }
        const left = sx - tx - W[t], down = ty - sy - H[s];
        if (left > 0) { sum += Q[f] * (left + dy + (down >= 0 ? tune.belowLeft : tune.left)); continue; }
        const gap = down >= 0 ? down : sy - ty - H[t];
        sum += Q[f] * (gap + Math.abs(tx - sx + (W[t] - W[s]) * 0.5) + (down >= 0 ? this.low[f] : tune.above) +
          (gap > 40 && this.between(kids, kids[a], kids[c]) ? tune.side : 0));
      }
    }
    // 同一调用者的被调者应按调用顺序阅读：先从上到下，再从左到右。
    for (let b = 0; b < m.B; b++) {
      const list = m.pairs[b], prog = this.prog[b], { turn } = this;
      if (!list.length) continue;
      for (let i = 0; i < prog.length; i++) if (prog[i] >= 0) turn[prog[i]] = i;
      for (let i = 0; i < list.length; i += 3) if (turn[list[i]] > turn[list[i + 1]]) sum += this.late[list[i + 2]];
    }
    return sum + this.price * this.canvas(W[n], H[n]);
  }
}

// ---------------- 步骤 1：框内子项的先后 ----------------

/** 框内连线按子项两两合并；框外的一端化为拉向四边的力，假定调用者在左上、被调者在右下。 */
function siblings(p, b) {
  const { m } = p, k = m.boxes[b].kids.length, list = m.touch[b];
  const [left, right, up, down] = [0, 1, 2, 3].map(() => new Float64Array(k));
  const seen = new Map(), links = [];
  for (let i = 0; i < list.length; i += 3) {
    const f = list[i], q = m.Q[f], s = list[i + 1], t = list[i + 2];
    if (s >= 0 && t >= 0) {
      const key = s * k + t, link = seen.get(key);
      if (link) link.q += q;
      else { const next = { s, t, q, low: p.low[f] }; seen.set(key, next); links.push(next); }
    } else if (s < 0) { left[t] += 0.4 * q; up[t] += 0.2 * q; }
    else { right[s] += 0.4 * q; down[s] += 0.2 * q; }
  }
  return { links, left, right, up, down };
}

/** 有先后关系的子项按调用方向排，互相调用时少数服从多数；其余按整图的调用顺序。 */
function sequence(k, links, key) {
  const seq = [];
  if (k === 1) return [0];
  const net = new Map();
  for (const { s, t, q } of links) {
    const id = s < t ? s * k + t : t * k + s;
    net.set(id, (net.get(id) || 0) + (s < t ? q : -q));
  }
  const next = Array.from({ length: k }, () => []), prev = Array.from({ length: k }, () => []);
  const need = new Float64Array(k), give = new Float64Array(k), done = new Uint8Array(k);
  for (const [id, q] of net) {
    if (!q) continue;
    const a = Math.floor(id / k), b = id % k, [from, to, w] = q > 0 ? [a, b, q] : [b, a, -q];
    next[from].push([to, w]); prev[to].push([from, w]);
    need[to] += w; give[from] += w;
  }
  const byKey = Array.from({ length: k }, (_, i) => i).sort((a, b) => key[a] - key[b] || a - b);
  while (seq.length < k) {
    let pick = -1;
    for (const i of byKey) if (!done[i] && need[i] < 1e-9) { pick = i; break; }
    if (pick < 0) for (const i of byKey) if (!done[i] && (pick < 0 || give[i] - need[i] > give[pick] - need[pick])) pick = i;
    done[pick] = 1;
    seq.push(pick);
    for (const [i, w] of next[pick]) need[i] -= w;
    for (const [i, w] of prev[pick]) give[i] -= w;
  }
  return seq;
}

// ---------------- 步骤 2：每个框的候选排法 ----------------

const SHAPES = [0.45, 0.8, 1.25, 2, 3.2];
const shapeOf = (w, h) => { const r = w / h; let i = 0; while (i < SHAPES.length && r > SHAPES[i]) i++; return i; };

/** 每种宽高比只留总价最低的一个，再去掉各方面都不占优的。 */
class Shelf {
  constructor(price) { this.price = price; this.best = new Array(SHAPES.length + 1).fill(null); this.score = new Float64Array(SHAPES.length + 1).fill(Infinity); }
  wants(w, h, cost) { return cost + this.price * w * h < this.score[shapeOf(w, h)] - 1e-9; }
  put(w, h, cost, entry) { const i = shapeOf(w, h); this.score[i] = cost + this.price * w * h; this.best[i] = entry; }
  list() {
    const all = this.best.filter(Boolean);
    return all.filter(a => !all.some(b => b !== a && b.w <= a.w && b.h <= a.h && b.cost <= a.cost));
  }
}

const laneProg = (lanes) => {
  const prog = [];
  if (lanes.length > 1) prog.push(ROW);
  for (const lane of lanes) {
    if (lane.length > 1) prog.push(COL);
    for (const i of lane) prog.push(i);
    if (lane.length > 1) prog.push(END);
  }
  if (lanes.length > 1) prog.push(END);
  return prog;
};

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** 同一文件的函数：调用树、按调用深度分列、按先后顺序折行，各出几种长宽。 */
function fileShapes(p, b, seq, local) {
  const k = seq.length, shelf = new Shelf(p.price), tried = new Set(), { search } = p;
  search.begin(b, local);
  const add = (prog) => {
    const key = prog.join();
    if (tried.has(key)) return;
    tried.add(key);
    const cost = search.score(prog, prog.length), w = p.outW, h = p.outH, bare = cost - p.price * w * h;
    if (shelf.wants(w, h, bare)) shelf.put(w, h, bare, { w, h, cost: bare, prog, pick: null });
  };
  if (local.links.length) {
    for (const prog of treeShapes(p, b, seq, local)) add(prog);
    const layers = layersOf(seq, local.links), widest = layers.reduce((w, l) => Math.max(w, l.length), 1);
    for (let parts = 1, rows = 0; parts <= 6 && parts <= widest; parts++) {
      const r = Math.ceil(widest / parts);
      if (r !== rows) add(laneProg(layers.flatMap(layer => chunks(layer, r))));
      rows = r;
    }
  }
  for (let cols = 1, rows = 0; cols <= k && cols <= 24; cols++) {
    const r = Math.ceil(k / cols);
    if (r !== rows) add(laneProg(chunks(seq, r)));
    rows = r;
  }
  return shelf.list();
}

/** 按框内调用深度分层；与先后顺序相反的回边不参与。 */
function layersOf(seq, links) {
  const k = seq.length, at = new Int32Array(k), depth = new Int32Array(k), next = Array.from({ length: k }, () => []), layers = [];
  for (let i = 0; i < k; i++) at[seq[i]] = i;
  for (const { s, t } of links) if (at[s] < at[t]) next[s].push(t);
  for (const i of seq) {
    for (const t of next[i]) if (depth[t] <= depth[i]) depth[t] = depth[i] + 1;
    (layers[depth[i]] ||= []).push(i);
  }
  return layers;
}

const pullCost = ({ left, right, up, down }, i, x, y, w, h) => left[i] * x + right[i] * (w - x) + up[i] * y + down[i] * (h - y);

/**
 * 文件内的调用树：被调者从上到下排在调用者右侧，最后一个也可以直接放在调用者下方，两种都是横平竖直的
 * 短线，树边互不交叉。每棵子树保留几种长宽，自底向上合并；多棵树再按先后顺序拼起来。
 */
function treeShapes(p, b, seq, local) {
  const k = seq.length, at = new Int32Array(k), parent = new Int32Array(k).fill(-1), kids = Array.from({ length: k }, () => []);
  seq.forEach((slot, i) => { at[slot] = i; });
  // 每个函数归最靠近它的调用者，多余的边不参与成形。
  for (const { s, t } of local.links) if (at[s] < at[t] && (parent[t] < 0 || at[s] > at[parent[t]])) parent[t] = s;
  for (const i of seq) if (parent[i] >= 0) kids[parent[i]].push(i);
  const stepX = p.cw[0] + p.gapX(b), stepY = p.ch[0] + p.gapY(b), gapX = p.gapX(b), gapY = p.gapY(b), { price } = p;
  const keep = (list) => {
    list.sort((u, v) => u.cost + price * u.c * u.r * stepX * stepY - v.cost - price * v.c * v.r * stepX * stepY || u.c - v.c);
    const out = [];
    for (const a of list) if (out.length < 5 && !out.some(o => o.c <= a.c && o.r <= a.r)) out.push(a);
    return out;
  };
  const shapes = new Array(k);
  for (let q = k - 1; q >= 0; q--) {
    const v = seq[q];
    // 右侧一叠：逐个往下接，连线长度等于行差。
    let stack = [{ c: 0, r: 0, cost: 0, parts: null, last: null }];
    const list = kids[v], done = [];
    const close = (rows, below) => {
      for (const u of rows) {
        if (below < 0) { done.push({ c: 1 + u.c, r: Math.max(1, u.r), cost: u.cost, side: u, under: null }); continue; }
        for (const w of shapes[below]) {
          const r = Math.max(1, u.r);
          done.push({ c: Math.max(1 + u.c, w.c), r: r + w.r, cost: u.cost + w.cost + gapY + (r - 1) * stepY + p.tune.below, side: u, under: w });
        }
      }
    };
    for (let i = 0; i < list.length; i++) {
      if (i === list.length - 1) close(stack, list[i]);
      const next = [];
      for (const u of stack) for (const w of shapes[list[i]]) next.push({ c: Math.max(u.c, w.c), r: u.r + w.r, cost: u.cost + w.cost + gapX + u.r * stepY, parts: u, last: w });
      stack = keep(next);
    }
    close(stack, -1);
    shapes[v] = keep(done);
    for (const a of shapes[v]) a.v = v;
  }
  const write = (a, prog, inside) => {
    const items = [];
    for (let u = a.side; u && u.last; u = u.parts) items.unshift(u.last);
    if (a.under && inside !== COL) prog.push(COL);
    if (items.length && (inside !== ROW || a.under)) prog.push(ROW);
    prog.push(a.v);
    if (items.length > 1) prog.push(COL);
    for (const w of items) write(w, prog, items.length > 1 ? COL : ROW);
    if (items.length > 1) prog.push(END);
    if (items.length && (inside !== ROW || a.under)) prog.push(END);
    if (a.under) { write(a.under, prog, COL); if (inside !== COL) prog.push(END); }
  };
  // 多棵树按先后顺序折成若干行或列。
  const roots = seq.filter(i => parent[i] < 0), out = [], trees = roots.map(i => shapes[i]);
  for (const want of [0, 1, 2]) {
    const pick = trees.map(list => list[Math.min(want, list.length - 1)]);
    const total = pick.reduce((n, a) => n + a.r, 0), high = pick.reduce((n, a) => Math.max(n, a.r), 0);
    for (let cols = 1, prev = 0; cols <= Math.min(roots.length, 8); cols++) {
      const limit = Math.max(high, Math.ceil(total / cols));
      if (limit === prev) continue;
      prev = limit;
      const groups = [];
      let used = Infinity;
      for (const a of pick) { if (used + a.r > limit) { groups.push([]); used = 0; } groups[groups.length - 1].push(a); used += a.r; }
      const prog = [], many = groups.length > 1;
      if (many) prog.push(ROW);
      for (const group of groups) {
        const open = group.length > 1;
        if (open) prog.push(COL);
        for (const a of group) write(a, prog, open ? COL : many ? ROW : 0);
        if (open) prog.push(END);
      }
      if (many) prog.push(END);
      out.push(prog);
    }
  }
  return out;
}

const plain = (w, h) => [{ w, h, cost: 0, cx: w / 2, cy: h / 2 }];
const optionsOf = (p, b) => p.m.boxes[b].kids.map(id => id < p.m.n ? plain(p.W[id], p.H[id]) : p.alts[id - p.m.n]);

/** 子项不多时，沿先后顺序逐段合并：每一段或并排或叠放，按段与段之间的真实连线计价。 */
function sliceShapes(p, b, seq, local) {
  const k = seq.length, all = optionsOf(p, b), gx = p.gapX(b), gy = p.gapY(b), { below, above } = p.tune, { links } = local;
  // 明确串行时只允许横向合并，仍比较每个子框内部的不同排法。
  const minRow = p.rows?.has(p.m.boxes[b].id) ? 1 : 0;
  const at = new Int32Array(k);
  seq.forEach((slot, i) => { at[slot] = i; });
  const table = Array.from({ length: k }, (_, i) => {
    const row = new Array(k);
    row[i] = all[seq[i]].map((a, q) => ({ w: a.w, h: a.h, cost: a.cost, cx: [a.cx], cy: [a.cy], pick: q, row: 0, a: null, b: null }));
    return row;
  });
  const ends = links.map(({ s, t, q }) => ({ lo: Math.min(at[s], at[t]), hi: Math.max(at[s], at[t]), q, back: at[s] > at[t] ? above : 0 }));
  for (let len = 2; len <= k; len++) for (let i = 0; i + len <= k; i++) {
    const j = i + len - 1, shelf = new Shelf(p.price);
    for (let c = i; c < j; c++) {
      const cross = ends.filter(e => e.lo >= i && e.lo <= c && e.hi > c && e.hi <= j);
      for (const u of table[i][c]) for (const v of table[c + 1][j]) for (let row = 1; row >= minRow; row--) {
        const dx = row ? u.w + gx : 0, dy = row ? 0 : u.h + gy;
        const w = row ? dx + v.w : Math.max(u.w, v.w), h = row ? Math.max(u.h, v.h) : dy + v.h;
        let cost = u.cost + v.cost;
        if (!shelf.wants(w, h, cost)) continue;
        for (const e of cross) {
          let x = v.cx[e.hi - c - 1] + dx - u.cx[e.lo - i], y = v.cy[e.hi - c - 1] + dy - u.cy[e.lo - i];
          if (x < 0) x = -x;
          if (y < 0) y = -y;
          cost += e.q * (e.back + (row ? Math.max(20, x - 150) + y : Math.max(18, y - 44) + x + below));
        }
        if (shelf.wants(w, h, cost)) shelf.put(w, h, cost, { w, h, cost, row, a: u, b: v, dx, dy });
      }
    }
    table[i][j] = shelf.list().map(s => ({ ...s, pick: -1,
      cx: [...s.a.cx, ...s.b.cx.map(x => x + s.dx)], cy: [...s.a.cy, ...s.b.cy.map(y => y + s.dy)] }));
  }
  return table[0][k - 1].map((s) => {
    const prog = [], pick = new Int32Array(k);
    let next = 0;
    // 同方向的相邻合并写在同一层，后面挪动子项时才能插到任意位置。
    const write = (node, inside) => {
      if (!node.a) { const slot = seq[next++]; pick[slot] = node.pick; prog.push(slot); return; }
      const open = inside !== node.row;
      if (open) prog.push(node.row ? ROW : COL);
      write(node.a, node.row); write(node.b, node.row);
      if (open) prog.push(END);
    };
    write(s, -1);
    let cost = s.cost;
    for (let i = 0; i < k; i++) cost += pullCost(local, seq[i], s.cx[i], s.cy[i], s.w, s.h);
    return { w: s.w, h: s.h, cost, prog, pick };
  });
}

/** 子项很多时，像排文字一样按顺序折成几行或几列，各试一组目标长度。 */
function wrapShapes(p, b, seq, local) {
  const { links } = local, k = seq.length, all = optionsOf(p, b), gx = p.gapX(b), gy = p.gapY(b), shelf = new Shelf(p.price);
  const cx = new Float64Array(k), cy = new Float64Array(k);
  for (const row of [0, 1]) {
    const pick = Int32Array.from(all, (list) => {
      let best = 0, score = Infinity;
      list.forEach((a, q) => { const s = a.cost + p.price * a.w * a.h + 0.2 * (row ? a.h : a.w); if (s < score) { score = s; best = q; } });
      return best;
    });
    const size = seq.map(i => all[i][pick[i]]), gap = row ? gx : gy;
    let total = 0, biggest = 0;
    for (const a of size) { const len = row ? a.w : a.h; total += len + gap; biggest = Math.max(biggest, len); }
    for (let lanes = 1; lanes <= k && lanes <= 16; lanes++) {
      const limit = Math.max(biggest, total / lanes * 1.03), groups = [];
      let used = Infinity;
      seq.forEach((slot, i) => {
        const len = row ? size[i].w : size[i].h;
        if (used + len > limit) { groups.push([]); used = 0; }
        groups[groups.length - 1].push(slot);
        used += len + gap;
      });
      const prog = [], open = groups.length > 1;
      if (open) prog.push(row ? COL : ROW);
      for (const group of groups) {
        if (group.length > 1) prog.push(row ? ROW : COL);
        prog.push(...group);
        if (group.length > 1) prog.push(END);
      }
      if (open) prog.push(END);
      for (let i = 0; i < k; i++) { p.cw[seq[i]] = size[i].w; p.ch[seq[i]] = size[i].h; }
      p.run(prog, prog.length, 0, 0, gx, gy);
      const w = p.outW, h = p.outH;
      let cost = 0;
      for (let i = 0; i < k; i++) {
        const slot = seq[i], a = size[i];
        cx[slot] = p.px[slot] + a.cx; cy[slot] = p.py[slot] + a.cy;
        cost += a.cost + pullCost(local, slot, cx[slot], cy[slot], w, h);
      }
      for (const { s, t, q } of links) cost += q * Math.max(40, Math.abs(cx[s] - cx[t]) + Math.abs(cy[s] - cy[t]) - 75);
      if (shelf.wants(w, h, cost)) shelf.put(w, h, cost, { w, h, cost, prog, pick });
    }
  }
  return shelf.list();
}

/** 自底向上生成各框的候选，再从整图的几种候选里选实际价格最低的一个往下落实。 */
export function construct(p) {
  const { m, tune } = p, { n, boxes } = m, order = flowOrder(m);
  const sum = new Float64Array(m.B), count = new Float64Array(m.B);
  for (let b = m.B - 1; b >= 0; b--) {
    const { kids } = boxes[b], k = kids.length, local = siblings(p, b), key = new Float64Array(k);
    for (let i = 0; i < k; i++) {
      const id = kids[i], total = id < n ? order[id] : sum[id - n], members = id < n ? 1 : count[id - n];
      key[i] = total / members; sum[b] += total; count[b] += members;
    }
    const seq = sequence(k, local.links, key), shapes = p.lanes[b] ? fileShapes : k <= tune.dp ? sliceShapes : wrapShapes;
    // 与框外相连的函数的重心，供上一层估计连线长度。
    const all = p.lanes[b] ? null : optionsOf(p, b);
    p.alts[b] = shapes(p, b, seq, local).map((a) => {
      for (let i = 0; i < k; i++) {
        const own = all && all[i][a.pick[i]];
        p.cw[i] = own ? own.w : p.W[kids[i]]; p.ch[i] = own ? own.h : p.H[kids[i]];
      }
      p.run(a.prog, a.prog.length, p.pad[b], p.top[b], p.gapX(b), p.gapY(b));
      let sx = 0, sy = 0, sw = 0;
      for (let i = 0; i < k; i++) {
        const own = all && all[i][a.pick[i]], q = local.left[i] + local.right[i] + local.up[i] + local.down[i] + 1e-3;
        sx += q * (p.px[i] + (own ? own.cx : p.cw[i] / 2)); sy += q * (p.py[i] + (own ? own.cy : p.ch[i] / 2)); sw += q;
      }
      return { ...a, w: Math.max(a.w + 2 * p.pad[b], p.min[b]), h: a.h + p.top[b] + p.pad[b], cx: sx / sw, cy: sy / sw };
    });
  }
  let best = Infinity, first = 0;
  p.alts[0].forEach((_, q) => {
    apply(p, 0, q);
    p.arrange();
    const J = p.total();
    if (J < best) { best = J; first = q; }
  });
  apply(p, 0, first);
  p.arrange();
}

/** 选定一个框的某种候选，连同它为各级子框指定的候选一起落实。 */
function apply(p, b, q) {
  const { boxes, n } = p.m, a = p.alts[b][q];
  p.prog[b] = a.prog;
  if (a.pick) for (let i = 0; i < a.pick.length; i++) if (boxes[b].kids[i] >= n) apply(p, boxes[b].kids[i] - n, a.pick[i]);
}

export function solve(p) {
  const { tune, m } = p;
  construct(p);
  // 子项多的框逐个试遍太贵，按总工作量分配试算次数。
  let demand = 0;
  for (let b = 0; b < m.B; b++) {
    const k = m.boxes[b].kids.length;
    if (k > tune.exhaustive) demand += tune.tries * k * (m.touch[b].length / 3 + k);
  }
  const share = Math.min(1, (tune.base + tune.each * m.n) / Math.max(1, demand));
  refine(p, tune.passes, tune.tries * share);
  return headroom(p);
}

/**
 * 从上方进入文件第一行的线在函数上方 15px 处拐弯，正好压在标题上。这样的文件把第一行往下让一点，
 * 并排的文件一起让，各行仍然对齐。
 */
function headroom(p) {
  const { m, X, Y, W, H, RY, top, lanes, tune } = p, { n, S, T, owner } = m, rows = new Set();
  if (m.group) for (let f = 0; f < S.length; f++) {
    const s = S[f], t = T[f], b = owner[t], aside = X[s] - X[t] - W[t], down = Y[t] - Y[s] - H[s];
    if (owner[s] !== b && lanes[b] && RY[t] <= top[b] + 1 && X[t] < X[s] + W[s] - 4 && down >= Math.max(0, aside)) rows.add(Math.round(Y[n + b]));
  }
  for (let b = 0; b < m.B; b++) if (lanes[b] && rows.has(Math.round(Y[n + b]))) top[b] += tune.head;
  if (rows.size) p.arrange();
  return p.total();
}

// ---------------- 步骤 3：逐框改进 ----------------

/** 在一个框内试交换和挪动。其余各框不动，框外端点用绝对坐标，因此同尺寸的改动算得是准的。 */
class Search {
  constructor(p) {
    this.p = p;
    const most = p.m.touch.reduce((max, list) => Math.max(max, list.length / 3), 0), pairs = p.m.pairs.reduce((max, list) => Math.max(max, list.length / 3), 0);
    this.A = new Int32Array(most); this.B = new Int32Array(most);
    this.ends = new Float64Array(most * 10);
    this.PA = new Int32Array(pairs); this.PB = new Int32Array(pairs);
    this.pq = new Float64Array(pairs);
    const widest = p.px.length * 4 + 8;
    for (const name of ['cur', 'rest', 'next', 'found']) this[name] = new Int32Array(widest);
    this.open = new Int32Array(widest); this.near = new Uint8Array(p.px.length + 1);
    this.spare = { at: new Int32Array(widest), items: new Int32Array(widest) };
    this.len = 0; this.work = 0;
  }

  /** 一条连线两端函数相对所属子项的位置、各自大小和条数，连续存放。 */
  set(i, ax, ay, aw, ah, bx, by, bw, bh, q, low) {
    const { ends } = this, o = i * 10;
    ends[o] = ax; ends[o + 1] = ay; ends[o + 2] = aw; ends[o + 3] = ah;
    ends[o + 4] = bx; ends[o + 5] = by; ends[o + 6] = bw; ends[o + 7] = bh; ends[o + 8] = q; ends[o + 9] = low;
  }

  /** 只看框内连线，框外一端按拉力计价，占地按面积计价；生成候选时使用。 */
  begin(b, pull) {
    const { p } = this, { m, W, H } = p, { kids } = m.boxes[b], k = kids.length;
    this.b = b; this.k = k; this.pull = pull; this.pairs = 0; this.x0 = this.y0 = 0;
    this.solid = false;
    this.gx = p.gapX(b); this.gy = p.gapY(b);
    p.sizes(b);
    let i = 0;
    for (const { s, t, q, low } of pull.links) {
      this.A[i] = s; this.B[i] = t;
      this.set(i++, 0, 0, W[kids[s]], H[kids[s]], 0, 0, W[kids[t]], H[kids[t]], q, low);
    }
    this.count = i;
  }

  /** 框外端点用真实坐标，大小变化按所在行列的空余折算。 */
  load(b) {
    const { p } = this, { m, X, Y, W, H, tune } = p, { kids } = m.boxes[b], k = kids.length, list = m.touch[b], order = m.pairs[b];
    this.b = b; this.k = k; this.count = list.length / 3; this.pull = null;
    // 只有整块的子框会挡出大弯，文件内的函数之间总能从行间穿过。
    this.solid = !p.lanes[b];
    this.gx = p.gapX(b); this.gy = p.gapY(b);
    p.sizes(b);
    p.px[k] = 0; p.py[k] = 0;
    for (let i = 0, j = 0; j < list.length; i++, j += 3) {
      const f = list[j], s = m.S[f], t = m.T[f], a = list[j + 1], c = list[j + 2];
      this.A[i] = a < 0 ? k : a; this.B[i] = c < 0 ? k : c;
      this.set(i, X[s] - (a < 0 ? 0 : X[kids[a]]), Y[s] - (a < 0 ? 0 : Y[kids[a]]), W[s], H[s],
        X[t] - (c < 0 ? 0 : X[kids[c]]), Y[t] - (c < 0 ? 0 : Y[kids[c]]), W[t], H[t], m.Q[f], p.low[f]);
    }
    this.pairs = order.length / 3;
    for (let i = 0, j = 0; j < order.length; i++, j += 3) { this.PA[i] = order[j]; this.PB[i] = order[j + 1]; this.pq[i] = p.late[order[j + 2]]; }
    const id = m.n + b;
    this.x0 = X[id] + p.pad[b]; this.y0 = Y[id] + p.top[b];
    this.lastW = W[id]; this.lastH = H[id]; this.lastCost = 0;
    this.canvas0 = p.canvas(W[m.n], H[m.n]);
  }

  /** 框变成 w × h 后整张画布的价格变化：沿上级逐层重算外框，直到大小不再变。 */
  growth(w, h) {
    if (w === this.lastW && h === this.lastH) return this.lastCost;
    this.lastW = w; this.lastH = h;
    const { p } = this, { boxes, n, slot } = p.m, { W, H } = p;
    let c = this.b;
    for (;;) {
      if (Math.abs(w - W[n + c]) < 1e-9 && Math.abs(h - H[n + c]) < 1e-9) return this.lastCost = 0;
      const a = boxes[c].up;
      if (a < 0) break;
      p.extent(a, slot[n + c], w, h);
      w = Math.max(p.outW + 2 * p.pad[a], p.min[a]); h = p.outH + p.top[a] + p.pad[a];
      c = a;
    }
    return this.lastCost = p.price * (p.canvas(w, h) - this.canvas0) + 0.2 * p.links * (w - W[n] + h - H[n]);
  }

  /** 试算一种排法的价格；超过 limit 即提前返回，不必算完。 */
  score(prog, len, limit = Infinity) {
    const { p, b } = this;
    p.run(prog, len, this.x0, this.y0, this.gx, this.gy);
    if (this.pull) this.ground = p.price * p.outW * p.outH;
    else {
      const w = Math.max(p.outW + 2 * p.pad[b], p.min[b]), h = p.outH + p.top[b] + p.pad[b];
      if (w !== this.lastW || h !== this.lastH) this.growth(w, h);
      // 画布大小不变时也略微偏向紧凑，给以后留出余地。
      this.ground = this.lastCost + 0.02 * (w + h);
    }
    return this.price(limit);
  }

  /** 子项坐标已定时的价格：占地、框外拉力、阅读顺序和连线。 */
  price(limit) {
    const { p, k, count, A, B, ends } = this, { px, py, cw, ch, tune } = p;
    const { belowLeft, above, left: leftCost, side } = tune;
    let sum = this.ground;
    if (sum >= limit) return sum;
    if (this.pull) {
      const { left, right, up, down } = this.pull, w = p.outW, h = p.outH;
      for (let i = 0; i < k; i++) {
        const x = px[i] + cw[i] / 2, y = py[i] + ch[i] / 2;
        sum += left[i] * x + right[i] * (w - x) + up[i] * y + down[i] * (h - y);
      }
    }
    const { turn } = p;
    for (let i = 0; i < this.pairs; i++) if (turn[this.PA[i]] > turn[this.PB[i]]) sum += this.pq[i];
    let i = 0;
    for (let o = 0; i < count && sum < limit; i++, o += 10) {
      const a = A[i], b = B[i], w1 = ends[o + 2], h1 = ends[o + 3], w2 = ends[o + 6], h2 = ends[o + 7], q = ends[o + 8];
      const sx = px[a] + ends[o], sy = py[a] + ends[o + 1], tx = px[b] + ends[o + 4], ty = py[b] + ends[o + 5];
      const right = tx - sx - w1, dy = Math.abs(ty - sy + (h2 - h1) * 0.5);
      if (right > 0) { sum += q * (right + dy); continue; }
      const left = sx - tx - w2, down = ty - sy - h1;
      if (left > 0) { sum += q * (left + dy + (down >= 0 ? belowLeft : leftCost)); continue; }
      const gap = down < 0 ? sy - ty - h2 : down;
      sum += q * (gap + Math.abs(tx - sx + (w2 - w1) * 0.5) + (down >= 0 ? ends[o + 9] : above) + (gap > 40 && this.between(a, b) ? side : 0));
    }
    this.work += i + k;
    if (sum < limit && this.solid && k > 2 && k <= 12) sum = this.detours(sum, limit);
    return sum;
  }

  /** 上下相连的两项之间隔着别的子项，竖线要从旁边绕过；另一端在框外时按有阻挡计。 */
  between(a, b) {
    const { k } = this, { px, py, cw, ch } = this.p;
    if (a === k || b === k) return true;
    const top = py[a] < py[b] ? a : b, low = top === a ? b : a, y1 = py[top] + ch[top], y2 = py[low], x1 = Math.max(px[a], px[b]), x2 = Math.min(px[a] + cw[a], px[b] + cw[b]);
    for (let c = 0; c < k; c++) if (py[c] < y2 && py[c] + ch[c] > y1 && px[c] < x2 && px[c] + cw[c] > x1 && c !== a && c !== b) return true;
    return false;
  }

  /** 直线方向上有整块的兄弟框挡住两端时，连线要从它的一头绕过去。只在基本价格已经够低时才算。 */
  detours(sum, limit) {
    const { p, k, count, A, B, ends } = this, { px, py, cw, ch } = p;
    let tall = 0, broad = 0;
    for (let c = 0; c < k; c++) { if (ch[c] > tall) tall = ch[c]; if (cw[c] > broad) broad = cw[c]; }
    for (let i = 0, o = 0; i < count && sum < limit; i++, o += 10) {
      const a = A[i], b = B[i], w1 = ends[o + 2], h1 = ends[o + 3], w2 = ends[o + 6], h2 = ends[o + 7];
      const sx = px[a] + ends[o], sy = py[a] + ends[o + 1], tx = px[b] + ends[o + 4], ty = py[b] + ends[o + 5];
      const right = tx - sx - w1, left = sx - tx - w2;
      let extra = 0;
      if (right > 0 || left > 0) {
        const ys = sy + h1 / 2, yt = ty + h2 / 2, lo = ys < yt ? ys : yt, hi = ys < yt ? yt : ys;
        if (hi - lo >= tall) continue;
        const x1 = right > 0 ? sx + w1 : tx + w2, x2 = right > 0 ? tx : sx;
        for (let c = 0; c < k; c++) if (py[c] < lo && py[c] + ch[c] > hi && px[c] < x2 && px[c] + cw[c] > x1 && c !== a && c !== b) {
          const up = lo - py[c], down = py[c] + ch[c] - hi, go = 2 * (up < down ? up : down) + 22;
          if (go > extra) extra = go;
        }
      } else {
        const xs = sx + w1 / 2, xt = tx + w2 / 2, lo = xs < xt ? xs : xt, hi = xs < xt ? xt : xs, down = ty >= sy;
        if (hi - lo >= broad) continue;
        const y1 = down ? sy + h1 : ty + h2, y2 = down ? ty : sy;
        for (let c = 0; c < k; c++) if (px[c] < lo && px[c] + cw[c] > hi && py[c] < y2 && py[c] + ch[c] > y1 && c !== a && c !== b) {
          const l = lo - px[c], r = px[c] + cw[c] - hi, go = 2 * (l < r ? l : r) + 22;
          if (go > extra) extra = go;
        }
      }
      sum += ends[o + 8] * extra;
    }
    return sum;
  }

  /** 逐个交换、挪动子项直到不再变好，返回是否有改动；结果留在 cur / len。 */
  improve(start, tries, passes) {
    const { k, cur, p } = this, near = k > p.tune.exhaustive;
    // 子项很多的框每次只做这么多工作，免得几百个函数的单个文件耗掉全部时间。
    const stop = this.work + p.tune.cap * passes;
    let len = this.len = start.length, best, moved = false;
    for (let i = 0; i < len; i++) cur[i] = start[i];
    best = this.score(cur, len);
    if (tries > 0) {
      const s = this.shake(start, best, Math.ceil(tries * k));
      if (s < best - 1e-6) { best = s; moved = true; len = this.len; }
    }
    for (let pass = 0; pass < passes && this.work < stop; pass++) {
      let any = false, fresh = false;
      for (let i = 0; i < len && this.work < stop; i++) {
        if (cur[i] < 0) continue;
        const last = near ? Math.min(len, i + 9) : len;
        for (let j = i + 1; j < last; j++) {
          if (cur[j] < 0) continue;
          const a = cur[i], c = cur[j], same = p.cw[a] === p.cw[c] && p.ch[a] === p.ch[c];
          let s;
          if (same) {
            // 等大的两项互换，别的子项坐标都不变，只需对调两者的位置。
            if (!fresh) { this.score(cur, len, -Infinity); fresh = true; }
            this.trade(a, c);
            s = this.price(best);
          }
          cur[i] = c; cur[j] = a;
          if (!same) { s = this.score(cur, len, best); fresh = false; }
          if (s < best - 1e-6) { best = s; any = true; continue; }
          cur[i] = a; cur[j] = c;
          if (same) this.trade(a, c);
        }
      }
      for (let i = 0; i < k && this.work < stop; i++) {
        const s = this.move(i, best, near);
        if (s < best - 1e-6) { best = s; any = true; len = this.len; }
      }
      if (!any) break;
      moved = true;
    }
    return moved;
  }

  /**
   * 门限搜索：先容许略微变差的改动以越过小坎，门限逐步收到零，留下途中最好的一种。
   * 改动由固定种子的数列产生，同样的输入走同样的步子。
   */
  shake(origin, start, tries) {
    const { cur, rest, next, found, k } = this;
    let seed = (this.b * 7919 + k * 104729 + 1) % 2147483647, J = start, best = start, len = this.len, size = 0;
    const roll = (n) => { seed = seed * 48271 % 2147483647; return seed % n; };
    const heat = this.p.tune.heat * start / Math.max(8, this.count);
    for (let step = 0; step < tries; step++) {
      const left = 1 - step / tries, limit = J + heat * left * left;
      const a = roll(k);
      let b = roll(k - 1);
      if (b >= a) b++;
      let s, n = len;
      if (roll(2)) {
        for (let i = 0; i < len; i++) { const c = cur[i]; next[i] = c === a ? b : c === b ? a : c; }
      } else {
        const m = without(cur, len, a, rest, this.spare);
        let at = 0, outer = 0, depth = 0;
        const { open } = this;
        for (; rest[at] !== b; at++) {
          const c = rest[at];
          if (c === ROW || c === COL) open[depth++] = c; else if (c === END) depth--;
        }
        outer = depth ? open[depth - 1] : 0;
        const dir = roll(2) ? ROW : COL, after = roll(2);
        n = 0;
        if (outer === dir) {
          for (let i = 0; i < m; i++) {
            if (i === at && !after) next[n++] = a;
            next[n++] = rest[i];
            if (i === at && after) next[n++] = a;
          }
        } else {
          for (let i = 0; i < m; i++) {
            if (i !== at) { next[n++] = rest[i]; continue; }
            next[n++] = dir; next[n++] = after ? b : a; next[n++] = after ? a : b; next[n++] = END;
          }
        }
      }
      s = this.score(next, n, limit);
      if (s >= limit) continue;
      J = s; len = n;
      for (let i = 0; i < n; i++) cur[i] = next[i];
      if (s < best - 1e-6) { best = s; size = n; for (let i = 0; i < n; i++) found[i] = next[i]; }
    }
    // 回到途中最好的一种；没有更好的就恢复原样。
    if (size) { this.len = size; for (let i = 0; i < size; i++) cur[i] = found[i]; }
    else { this.len = origin.length; for (let i = 0; i < origin.length; i++) cur[i] = origin[i]; }
    return best;
  }

  trade(a, b) {
    const { px, py, turn } = this.p, x = px[a], y = py[a], t = turn[a];
    px[a] = px[b]; py[a] = py[b]; turn[a] = turn[b];
    px[b] = x; py[b] = y; turn[b] = t;
  }

  /** 取出一个子项，试插到所有允许的位置，留下最好的一种。 */
  move(slot, best, near) {
    const { cur, rest, next, found } = this;
    const n = without(cur, this.len, slot, rest, this.spare);
    let score = best, size = 0;
    if (near) this.neighbours(slot);
    const allowed = (i) => !near || (rest[i] >= 0 && this.near[rest[i]]) || (i > 0 && rest[i - 1] >= 0 && this.near[rest[i - 1]]);
    const trial = (len) => {
      const s = this.score(next, len, score);
      if (s < score - 1e-6) { score = s; size = len; for (let i = 0; i < len; i++) found[i] = next[i]; }
    };
    // 插在同一行列的两项之间：记号右移一位即得到下一个位置。
    next[0] = rest[0]; next[1] = slot;
    for (let i = 1; i < n; i++) next[i + 1] = rest[i];
    for (let i = 1; i < n; i++) {
      if (allowed(i)) trial(n + 1);
      next[i] = rest[i]; next[i + 1] = slot;
    }
    // 与某一项另组一行或一列。
    const wrap = (at, dir, before) => {
      for (let i = 0; i < at; i++) next[i] = rest[i];
      next[at] = dir; next[at + 1] = before ? slot : rest[at]; next[at + 2] = before ? rest[at] : slot; next[at + 3] = END;
      for (let i = at + 1; i < n; i++) next[i + 3] = rest[i];
      trial(n + 3);
    };
    let depth = 0;
    const { open } = this;
    for (let i = 0; i < n; i++) {
      const c = rest[i];
      if (c === ROW || c === COL) { open[depth++] = c; continue; }
      if (c === END) { depth--; continue; }
      if (near && !this.near[c]) continue;
      const outer = depth ? open[depth - 1] : 0;
      if (outer !== ROW) { wrap(i, ROW, true); wrap(i, ROW, false); }
      if (outer !== COL) { wrap(i, COL, true); wrap(i, COL, false); }
    }
    // 放到全体的旁边。
    if (rest[0] < 0) for (const before of [true, false]) {
      next[0] = rest[0] === ROW ? COL : ROW;
      for (let i = 0; i < n; i++) next[i + (before ? 2 : 1)] = rest[i];
      next[before ? 1 : n + 1] = slot; next[n + 2] = END;
      trial(n + 3);
    }
    if (score < best - 1e-6) { for (let i = 0; i < size; i++) cur[i] = found[i]; this.len = size; }
    return score;
  }

  /** 子项很多时只试插到相连子项附近。 */
  neighbours(slot) {
    const { near, cur, A, B, count, k, len } = this;
    near.fill(0, 0, k + 1);
    for (let e = 0; e < count; e++) {
      if (A[e] === slot) near[B[e]] = 1;
      else if (B[e] === slot) near[A[e]] = 1;
    }
    let at = 0;
    while (cur[at] !== slot) at++;
    for (let i = Math.max(0, at - 2); i <= at + 2 && i < len; i++) if (cur[i] >= 0 && i !== at) near[cur[i]] = 1;
  }
}

/** 去掉一个子项，并消去只剩一项的括号；返回新的长度。 */
export function without(prog, len, slot, out, { at, items }) {
  let n = 0, sp = 0;
  for (let i = 0; i < len; i++) {
    const c = prog[i];
    if (c === slot) continue;
    if (c === ROW || c === COL) { if (sp) items[sp - 1]++; at[sp] = n; items[sp++] = 0; out[n++] = c; continue; }
    if (c !== END) { if (sp) items[sp - 1]++; out[n++] = c; continue; }
    const start = at[--sp];
    if (items[sp] > 1) { out[n++] = END; continue; }
    // 只剩一项：去掉括号；剩下的若是与外层同向的行列，再并入外层。
    n--;
    for (let j = start; j < n; j++) out[j] = out[j + 1];
    if (sp && out[start] < 0 && out[start] === out[at[sp - 1]]) {
      let inner = 0, depth = 0;
      for (let j = start + 1; j < n - 1; j++) {
        if (!depth && out[j] !== END) inner++;
        if (out[j] === ROW || out[j] === COL) depth++; else if (out[j] === END) depth--;
      }
      n -= 2;
      for (let j = start; j < n; j++) out[j] = out[j + 1];
      items[sp - 1] += inner - 1;
    }
  }
  return n;
}

/** 自顶向下逐框改进一遍。大小没变时框内算得是准的；变了会牵动其他框，以整图的实际价格为准。 */
export function refine(p, passes, tries = 0) {
  const { m, tune, search } = p;
  let J = p.total(), known = true;
  for (let b = 0; b < m.B; b++) {
    const k = m.boxes[b].kids.length, id = m.n + b;
    if (k < 2 || p.rows?.has(m.boxes[b].id)) continue;
    search.load(b);
    if (!search.improve(p.prog[b], k > tune.exhaustive ? tries : 0, passes)) continue;
    const before = p.prog[b], next = Array.from(search.cur.subarray(0, search.len)), w = p.W[id], h = p.H[id];
    p.prog[b] = next;
    p.measure(b);
    if (p.W[id] === w && p.H[id] === h) { p.locate(b); known = false; continue; }
    if (!known) {
      p.prog[b] = before; p.settle(b);
      J = p.total(); known = true;
      p.prog[b] = next;
    }
    p.W[id] = w; p.H[id] = h;
    p.settle(b);
    const after = p.total();
    if (after > J + 1e-6) { p.prog[b] = before; p.settle(b); } else J = after;
  }
  return known ? J : p.total();
}

/** 摆好的画布，尚未布线。loose 按倍数放宽间距，用于窄缝里布不下线时重摆；tune 改变个别权重。 */
export function placeCanvas(nodes, edges, { group = true, loose = 1, tune } = {}) {
  const wide = v => Math.round(v * loose);
  const p = new Placement(nodes, edges, { group, tune, space: { nodeX: wide(SPACE.nodeX), nodeY: wide(SPACE.nodeY), boxX: wide(SPACE.boxX), boxY: wide(SPACE.boxY) } });
  p.rows = serialRows(p.m);
  solve(p);
  const { m, X, Y, W, H } = p, { n, boxes, owner } = m;
  const view = { nodes: nodes.map((node, i) => ({ ...node, x: X[i], y: Y[i], w: W[i], ...(group && { group: boxes[owner[i]].id }) })),
    groups: [], containers: [], width: W[n], height: H[n], layoutDirection: 'RIGHT', edges };
  if (group) for (let b = 1; b < m.B; b++) {
    const { id, label, depth, file } = boxes[b], i = n + b;
    (file ? view.groups : view.containers).push({ id, label, x: X[i], y: Y[i], w: W[i], h: H[i], depth });
  }
  return view;
}
