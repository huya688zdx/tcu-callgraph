// 文件分组中，先确定函数的调用方向，再把共享变量放在实际访问点附近。
import { callRank, isDataEdge } from './placement.js';

/**
 * 在格点上试排函数和变量。允许变量占两排函数之间的空位，优先让直接相邻的节点直连。
 * 这里只估算走线代价，最后仍用实际正交布线的交点、折弯和长度选择整图。
 */
export function accessGrid(nodes, edges, vertical, gapX, gapY) {
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const links = [], seen = new Set(), calls = new Map();
  for (const e of edges) {
    const a = index.get(e.from), b = index.get(e.to);
    if (a == null || b == null || a === b) continue;
    const data = isDataEdge(e), key = a * nodes.length + b;
    if (!seen.has(key)) links.push({ a, b, data, back: e.levelBack });
    seen.add(key);
    if (!data && callRank(e)) {
      if (!calls.has(a)) calls.set(a, new Map());
      const ranks = calls.get(a);
      ranks.set(b, Math.min(callRank(e), ranks.get(b) ?? Infinity));
    }
  }
  const order = [...calls.values()].flatMap(ranks => {
    const ids = [...ranks.keys()].sort((a, b) => ranks.get(a) - ranks.get(b));
    return ids.slice(1).map((id, i) => [ids[i], id]);
  });
  const n = nodes.length, cellW = Math.max(...nodes.map(f => f.w)) + gapX;
  const cellH = Math.max(...nodes.map(f => f.h)) + gapY;
  if (!links.length) return;
  let best, seed = 1;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  // 每个槽位最多一个节点，多出的槽位允许留空。交换整格，不改变节点尺寸。
  const ideal = Math.sqrt(n * cellH * 1.2 / cellW);
  for (let cols = Math.max(2, Math.floor(ideal)); cols <= Math.ceil(ideal) + 1; cols++) {
    const rows = Math.ceil(n / cols), slots = Array.from({ length: rows * cols }, (_, i) => i);
    const x = i => slots[i] % cols, y = i => Math.floor(slots[i] / cols);
    const main = vertical ? y : x, cross = vertical ? x : y;
    const price = () => {
      let cost = 0;
      for (const [a, b] of order) if (cross(a) >= cross(b)) cost += 180;
      for (const { a, b, data, back } of links) {
        const dx = Math.abs(x(a) - x(b)), dy = Math.abs(y(a) - y(b));
        if (!data && !back && main(b) <= main(a)) cost += main(b) < main(a) ? 120 : 40;
        // 隔着节点的同行/同列长线需要绕开中间节点，斜向邻居通常只需拐一次。
        const span = dx + dy;
        cost += (dx * 5 + dy * 3 + (span === 1 ? 0 : dx && dy ? 10 : 20) +
          8 * Math.max(0, span - 2) ** 2) * (data ? 1 : 1.5);
      }
      return cost;
    };
    const width = cols * cellW - gapX, height = rows * cellH - gapY;
    const shape = 30 * Math.log(width / height) ** 2 + rows * cols;
    const save = cost => {
      if (!best || cost + shape < best.score) {
        best = { score: cost + shape, w: width, h: height, pos: new Map(nodes.map((f, k) => [f.id, {
          x: x(k) * cellW + (cellW - gapX - f.w) / 2,
          y: y(k) * cellH + (cellH - gapY - f.h) / 2,
        }])) };
      }
    };
    let current = price();
    save(current);
    // 固定步数和种子，避免大文件的试排时间随边数平方增长。
    const steps = Math.min(400 * n, Math.floor(180000 / links.length));
    for (let step = 0; step < steps; step++) {
      const i = Math.floor(random() * n), j = Math.floor(random() * slots.length);
      if (i === j) continue;
      [slots[i], slots[j]] = [slots[j], slots[i]];
      const next = price();
      if (next < current || random() < Math.exp((current - next) / (70 * (1 - step / steps) ** 2))) {
        current = next;
        save(current);
      } else [slots[i], slots[j]] = [slots[j], slots[i]];
    }
  }
  return best;
}

/** 试排串行子框。相邻行反向，换行的两端留在同一列，避免长回线穿过中间的框。 */
export function serialGrid(items, order, gap) {
  const byId = new Map(items.map(it => [it.ref.id, it]));
  const sequence = order.map(id => byId.get(id));
  const n = sequence.length;
  let best;
  for (let cols = 2; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const widths = Array(cols).fill(0), heights = Array(rows).fill(0);
    const column = i => Math.floor(i / cols) % 2 ? cols - 1 - i % cols : i % cols;
    sequence.forEach(({ width, height }, i) => {
      const row = Math.floor(i / cols), col = column(i);
      widths[col] = Math.max(widths[col], width);
      heights[row] = Math.max(heights[row], height);
    });
    const w = widths.reduce((a, b) => a + b) + gap * (cols - 1);
    const h = heights.reduce((a, b) => a + b) + gap * (rows - 1);
    // 先用真实行高、列宽估计局部占地，整图布线后再与横排、纵排等方案比较。
    const score = Math.max(w, h) + Math.sqrt(w * h) / 2;
    if (best && best.score <= score) continue;
    const pos = new Map();
    let y = 0;
    for (let r = 0; r < rows; r++) {
      let x = 0;
      for (let c = 0; c < cols; c++) {
        const it = sequence[r * cols + (r % 2 ? cols - 1 - c : c)];
        if (it) pos.set(it.id, { x: x + (widths[c] - it.width) / 2, y: y + (heights[r] - it.height) / 2 });
        x += widths[c] + gap;
      }
      y += heights[r] + gap;
    }
    best = { w, h, pos, score };
  }
  return best;
}

/** 多条链并排时，将细长的文件序列分栏。每栏仍从上向下读，保留栏间的回行通道。 */
export function fileColumns(items, links, gap, fromRight) {
  if (items.length < 6 || links.size !== items.length - 1) return;
  const next = new Map(), targets = new Set(), byId = new Map(items.map(it => [it.id, it]));
  for (const { s, t } of links.values()) {
    if (next.has(s) || targets.has(t)) return;
    next.set(s, t);
    targets.add(t);
  }
  const sequence = [];
  for (let it = items.find(it => !targets.has(it.id)); it; it = byId.get(next.get(it.id))) sequence.push(it);
  if (sequence.length !== items.length) return;
  const width = Math.max(...items.map(it => it.width));
  const height = items.reduce((sum, it) => sum + it.height + gap, 0);
  const cols = Math.min(Math.floor(items.length / 2), Math.round(Math.sqrt(0.65 * height / (width + gap))));
  if (cols < 2) return;
  const pos = new Map();
  let x = 0, h = 0;
  for (let i = 0; i < cols; i++) {
    const column = sequence.slice(Math.floor(i * items.length / cols), Math.floor((i + 1) * items.length / cols));
    const w = Math.max(...column.map(it => it.width));
    let y = 0;
    for (const it of column) {
      pos.set(it.id, { x: x + (w - it.width) / 2, y });
      y += it.height + gap;
    }
    h = Math.max(h, y - gap);
    x += w + gap * 2;
  }
  // 从左侧流入的目录，把末端那一栏靠近上游，避免汇合线绕过前几栏文件。
  const w = x - gap * 2;
  if (fromRight) for (const it of items) {
    const p = pos.get(it.id);
    p.x = w - p.x - it.width;
  }
  return { w, h, pos };
}
