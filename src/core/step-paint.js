/**
 * 按调用步骤摆放的画面怎么画（服务端 / 浏览器共享，无平台依赖）
 *
 * 画布、SVG 导出和离线页面都只执行这里给出的绘制步骤 [{ op: 'rect' | 'path' | 'text' | 'dot', … }]，三处不会各画各的。
 * 画什么由 step-picture.js 从版面算好；这里只管缩放 k 下画成什么样，文案由 say(key, params) 给，字宽由 measure(text, px, weight) 给。
 *
 * 颜色从不单独传达意思：主链粗、可能的调用空心箭头、回边写着字并从右边进、目录有上边花纹和文字。
 */
import { FAMILIES } from './frames.js';
import { midAnchor } from './labels.js';

export const PAPER = '#F7F6F2';
const INK = '#2C2C2A', TITLE = '#14304D';
/** 线的颜色 */
export const LINE = { call: INK, main: '#111110', back: '#8E3BB8', possible: INK, against: '#6C6A64' };
/** 汇到同一个函数的线，一条一个颜色 */
export const TONES = ['#1D5FA8', '#0F8579', '#405270', '#A8327A', '#3C7F2A', '#5B52C4'];
/** 从这个比例起第二行写全；到 MID 只写周期、数字和 ?；再小只剩函数名，周期移到框外 */
export const FULL = 0.62, MID = 0.42;
/** 选中别的时整层降到这个不透明度：函数名与底色的对比度仍在 3:1 以上 */
export const FADED = { under: 0.3, over: 0.62 };

/** 线型。rank 大的后画 */
export function lineLook({ main, back, possible, tone, against } = {}) {
  if (back) return { ink: LINE.back, width: 2.2, rank: 3, hollow: !!possible };
  if (main) return { ink: LINE.main, width: 3, rank: 4 };
  if (possible) return { ink: LINE.possible, width: 1.7, rank: 2, hollow: true };
  if (against) return { ink: LINE.against, width: 1.3, rank: 1 };
  if (tone != null) return { ink: TONES[tone % TONES.length], width: 1.6, rank: 0 };
  return { ink: LINE.call, width: 1.3, rank: 1 };
}

// ---------------- 怎么画 ----------------

const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)), paper = channels(PAPER);
/** 颜色按 a 的比例混进纸色，仍是不透明的：几块叠在一起也不会越叠越深 */
const tint = (hex, a) => `#${channels(hex).map((v, i) => Math.round(paper[i] + (v - paper[i]) * a).toString(16).padStart(2, '0')).join('')}`;
const isDark = (hex) => { const [r, g, b] = channels(hex); return 0.299 * r + 0.587 * g + 0.114 * b < 140; };

/** 放不下时省略中间：开头和结尾都是分辨函数、文件的地方 */
export function middle(text, width, room) {
  if (width(text) <= room) return text;
  const chars = [...text];
  for (let n = chars.length - 1; n > 3; n--) {
    const a = Math.ceil(n / 2), cut = chars.slice(0, a).join('') + '…' + chars.slice(chars.length - (n - a)).join('');
    if (width(cut) <= room) return cut;
  }
  return chars.slice(0, 2).join('') + '…';
}

/** 一列的底色和标题。标题缩小后仍保持看得清的大小 */
export function columnPaint(c, { top, bottom }, { k = 1, say, measure }) {
  const size = Math.max(14, 11 / k), text = c.first ? say(`steps.${c.first}`) : say(c.after ? 'steps.after' : 'steps.n', { n: c.n });
  return [{ op: 'rect', x: c.x, y: top, w: c.w, h: bottom - top, fill: tint('#3A3A35', c.n % 2 ? 0.05 : 0.015) },
    { op: 'text', x: c.x + c.w / 2, y: top + 17, text: middle(text, (s) => measure(s, size, 600), c.w - 8), size, weight: 600, align: 'center', fill: LINE.call }];
}

/** 一个文件框：几块底色、中间的接缝、标题；文件在别处还有框的那一侧画成撕开的边。lit：选中的是这个文件 */
export function framePaint(f, { k = 1, measure, lit = false }) {
  const { color, dash } = FAMILIES[f.family ?? 0], out = [], all = [...f.rects.map((r) => ({ ...r, r: 8 })), ...f.joints];
  const line = lit ? Math.max(2.4, 2 / k) : Math.min(2.4, Math.max(1.2, 1 / k)), rim = tint(color, lit ? 1 : 0.72), area = tint(color, lit ? 0.26 : 0.14);
  // 先画大一圈的边，再盖上底色：相接的几块之间没有内边
  for (const r of all) out.push({ op: 'rect', x: r.x - line, y: r.y - line, w: r.w + 2 * line, h: r.h + 2 * line, r: r.r ? r.r + 1 : 0, fill: rim });
  for (const r of all) {
    out.push({ op: 'rect', x: r.x, y: r.y, w: r.w, h: r.h, r: r.r, fill: area });
    if (!r.r) out.push({ op: 'rect', x: r.x - 9, y: r.y, w: r.w + 18, h: r.h, fill: area });
  }
  const left = f.rects.reduce((a, b) => (b.x < a.x ? b : a)), right = f.rects.reduce((a, b) => (b.x > a.x ? b : a));
  if (k >= 0.55) { // 再小锯齿就看不清了，标题里的「2/4」说的是同一件事
    if (f.after) out.push(...tornEdge(right, right.x + right.w, -1, rim, line));
    if (f.before) out.push(...tornEdge(left, left.x, 1, rim, line));
  }
  out.push(...frameHeads(f, { k, measure }));
  return out;
}

/** 只有各块的标题 */
export function frameHeads(f, { k = 1, measure }) {
  const { color, dash } = FAMILIES[f.family ?? 0], left = f.rects.reduce((a, b) => (b.x < a.x ? b : a));
  return f.rects.flatMap((r) => frameHead(f, r, r === left, { color, dash, k, measure }));
}

/** 其余退淡时，相关的文件框只描边、重写标题：底色盖上去会挡住框里的线 */
export function frameRim(f, { k = 1, measure, strong = false }) {
  const { color } = FAMILIES[f.family ?? 0], width = Math.max(strong ? 2.6 : 1.6, (strong ? 2 : 1.2) / k);
  return [...f.rects.map((r) => ({ op: 'rect', x: r.x, y: r.y, w: r.w, h: r.h, r: 8, stroke: strong ? '#111110' : color, width })), ...frameHeads(f, { k, measure })];
}

function tornEdge(r, x, inward, ink, width) {
  const n = Math.max(3, Math.round(r.h / 9)), step = r.h / n, teeth = [[x, r.y]];
  for (let i = 0; i < n; i++) teeth.push([x + inward * 4.5, r.y + (i + 0.5) * step], [x, r.y + (i + 1) * step]);
  return [{ op: 'path', points: [...teeth, [x - inward * 4, r.y + r.h], [x - inward * 4, r.y]], close: true, fill: PAPER }, { op: 'path', points: teeth, stroke: ink, width }];
}

/** 标题：重名时先写不同的目录，然后文件名；右端是第几个框；还有地方再写类名或目录 */
function frameHead(f, r, own, { color, dash, k, measure }) {
  const size = Math.min(17, Math.max(12, 10.5 / k)), thin = size * 0.92, y = r.y + 14, out = [];
  out.push({ op: 'path', points: [[r.x + 9, r.y + 1.8], [r.x + r.w - 9, r.y + 1.8]], stroke: color, width: 3.4, dash });
  let x = r.x + 9, right = r.x + r.w - 7;
  if (f.count > 1) {
    const text = `${f.index}/${f.count}`, w = measure(text, thin, 700) + 9;
    out.push({ op: 'rect', x: right - w, y: y - size * 0.62, w, h: size * 1.24, r: 4, fill: own ? color : tint(color, 0.45) },
      { op: 'text', x: right - w / 2, y, text, size: thin, weight: 700, align: 'center', fill: own && isDark(color) ? '#FFFFFF' : '#1F2A33' });
    right -= w + 5;
  }
  if (f.twin) {
    const text = middle(f.dir, (s) => measure(`${s}/`, thin, 600), (right - x) * 0.5) + '/';
    out.push({ op: 'text', x, y, text, size: thin, weight: 600, fill: '#7A2E00' });
    x += measure(text, thin, 600) + 1;
  }
  const name = middle(f.name, (s) => measure(s, size, 700), right - x), more = f.cls ? `${f.cls}::` : f.twin ? '' : f.dir;
  out.push({ op: 'text', x, y, text: name, size, weight: 700, fill: TITLE });
  x += measure(name, size, 700) + 6;
  if (more && name === f.name && measure(more, thin, 500) <= right - x) out.push({ op: 'text', x, y, text: more, size: thin, weight: 500, fill: '#4F5B66' });
  return out;
}

/**
 * 一个函数框连同第二行和框下的名字。look：{ fill, border, dash } 沿用画布的颜色；framed：外面另画了状态框，不画自己的边；
 * name：{ lines, size } 缩得很小时画布给出的两行写法。
 */
export function boxPaint(n, box, { k = 1, measure, say, look = {}, framed = false, name = null }) {
  const out = [], { x, y, w, h } = n;
  if (box.fold) for (const d of h > 40 ? [8, 4] : [3, 1.5]) out.push({ op: 'rect', x: x + d, y: y + d, w, h, r: 8, fill: '#EDEBE3', stroke: '#8A8880', width: 1 });
  const body = { op: 'rect', x, y, w, h, r: 8, fill: box.fold ? '#EFEDE4' : look.fill || '#EAF3E3' };
  if (!framed) Object.assign(body, box.main ? { stroke: LINE.main, width: Math.max(1.8, 1.1 / k) } : { stroke: look.border || '#8A8880', width: Math.max(1, Math.min(0.7 / k, 2.5)), dash: k >= 0.3 && !box.fold ? look.dash || [] : [] });
  out.push(body);
  if (box.entry) out.push({ op: 'rect', x: x + 4, y: y + 7, w: 3.4, h: h - 14, r: 1.7, fill: '#0E7490' });
  if (k < 0.2) return out;
  const title = box.fold ? foldTitle(box.fold, say) : box.title;
  if (k < MID) {
    const size = name?.size || Math.min(h * 0.8, 8.5 / k), rows = name?.lines || [middle(title, (s) => measure(s, size, 500), w - 6)];
    rows.forEach((text, i) => out.push({ op: 'text', x: x + w / 2, y: y + h / 2 + (i - (rows.length - 1) / 2) * size * 1.02, text, size, weight: 500, align: 'center', fill: INK }));
    if (box.entry) { // 框里已经写不下：周期站到框的左边
      const small = 9 / k, wide = measure(box.entry, small, 700) + small * 0.8;
      out.push(...chip(box.entry, x - wide - 4 / k, y + h / 2, small, wide, '#0E7490', '#FFFFFF'));
    }
    if (box.unknown) out.push({ op: 'dot', x: x + w - 3, y: y + 3, r: 2.6 / k, fill: '#185FA5' });
    return out;
  }
  const full = k >= FULL, second = box.fold ? foldNote(box.fold, say) : box.note, big = box.fold && h > 40, row = y + (big ? 29 : h / 2 + (full ? 9.5 : 10));
  const badge = full && box.twins ? say('node.sameName', { n: box.twins }) : '', taken = badge ? measure(badge, 9.5, 600) + 15 : 0;
  const size = full ? 12.5 : Math.min(14, 8 / k), line = y + (big ? 14 : h / 2 - (full ? 8 : 8.5));
  const text = middle(title, (s) => measure(s, size, 500), w - 10 - taken - (box.entry ? 6 : 0)), wide = measure(text, size, 500);
  out.push({ op: 'text', x: Math.min(x + w / 2, x + w - 6 - taken - wide / 2), y: line, text, size, weight: 500, align: 'center', fill: INK });
  if (badge) out.push({ op: 'rect', x: x + w - taken - 2, y: line - 7, w: taken - 2, h: 14, r: 7, fill: '#E6F1FB', stroke: '#93B6EA', width: 1 },
    { op: 'text', x: x + w - 3 - taken / 2, y: line, text: badge, size: 9.5, weight: 600, align: 'center', fill: '#0C447C' });
  out.push(...secondRow(n, box, second, { k, full, y: row, measure, say }));
  if (big) box.fold.files.slice(0, Math.floor((h - 42) / 15)).forEach(([file, count], i, shown) => {
    const rest = i === shown.length - 1 && shown.length < box.fold.files.length, label = rest ? say('fold.files', { n: box.fold.files.length }) : `${file} ${count}`;
    out.push({ op: 'text', x: x + w / 2, y: y + 47 + i * 15, text: middle(label, (s) => measure(s, 11, 500), w - 16), size: 11, weight: 500, align: 'center', fill: '#5F5E5A' });
  });
  if (k >= MID) (box.names || []).forEach((own, i) => out.push(...nameRow(own, x + 6, y + h + 7.5 + i * 13, w - 6, { k, measure })));
  return out;
}

const chip = (text, x, y, size, w, fill, ink) => [{ op: 'rect', x, y: y - size * 0.7, w, h: size * 1.4, r: 4, fill }, { op: 'text', x: x + w / 2, y, text, size, weight: 700, align: 'center', fill: ink }];

/** 第二行：入口的周期、?n、自调用、调用者数在左；从哪些入口走得到在右；中间写类名和行号，放不下就不写 */
function secondRow(n, box, note, { k, full, y, measure, say }) {
  const size = full ? Math.max(10.5, 7 / k) : 6.8 / k, out = [];
  let left = n.x + (box.entry ? 10 : 7), right = n.x + n.w - 7;
  const put = (text, fill) => { out.push({ op: 'text', x: left, y, text, size, weight: 700, fill }); left += measure(text, size, 700) + 5; };
  if (box.entry) { const w = measure(box.entry, size, 700) + size * 0.8; out.push(...chip(box.entry, left, y, size, w, '#0E7490', '#FFFFFF')); left += w + 4; }
  if (box.digits) { out.push({ op: 'text', x: right, y, text: box.digits, size, weight: 700, align: 'right', fill: '#0B5A70' }); right -= measure(box.digits, size, 700) + 5; }
  if (box.unknown) put(full ? `?${box.unknown}` : '?', '#0C447C');
  if (!full) return out;
  if (box.self) put(say('node.selfCall'), LINE.back);
  if (box.callers) {
    const [here, all] = box.callers, text = all ? say('node.callersOf', { n: here, all }) : say('node.callers', { n: here });
    put(measure(text, size, 700) <= right - left ? text : all ? `${here}/${all}` : `←${here}`, '#24518C');
  }
  if (note) {
    const room = right - left - 4, text = box.fold ? middle(note, (s) => measure(s, size, 400), room) : note, w = measure(text, size, 400);
    if (w <= room) out.push({ op: 'text', x: Math.min(right - w / 2, Math.max(left + w / 2, n.x + n.w / 2)), y, text, size, weight: 400, align: 'center', fill: '#5F5E57' });
  }
  return out;
}

const foldTitle = (f, say) => (f.kind === 'stack' && f.first === 1 && !f.deep ? f.lead : say('fold.count', { n: f.deep || f.kind === 'below' ? f.count : f.first }));
function foldNote(f, say) {
  if (f.kind === 'stack' && !f.deep) return f.count > f.first ? say('fold.deeper', { n: f.count - f.first }) : f.lead;
  return f.step === f.last ? say('steps.n', { n: f.step }) : say('fold.steps', { from: f.step, to: f.last });
}

/** 框下写着名字的调用。一行里的排法由版面定好，这里不再换行，单个太长的省略中间 */
function nameRow(own, x, y, room, { k, measure }) {
  const size = Math.min(12, Math.max(10.5, 6.6 / k)), end = x + room, out = [];
  for (const { text } of own) {
    const cut = middle(text, (s) => measure(s, size, 500), Math.max(24, end - x));
    out.push({ op: 'text', x, y, text: cut, size, weight: 500, fill: '#0C447C' });
    x += measure(cut, size, 500) + 9;
  }
  return out;
}

/** 一条线连同箭头。ink 用来换成别的颜色（新增、选中） */
export function linePaint(points, look, { k = 1, ink = look.ink, width = look.width, head = 9 } = {}) {
  if (!(points?.length > 1)) return [];
  const [p, tip] = points.slice(-2), length = Math.hypot(tip[0] - p[0], tip[1] - p[1]) || 1, dx = (tip[0] - p[0]) / length, dy = (tip[1] - p[1]) / length;
  const size = head + width * 0.6, half = size * 0.48, base = [tip[0] - dx * size, tip[1] - dy * size], stroke = Math.max(width, 0.7 / k);
  // 线停在箭头底边，空心的箭头里面才是空的
  const shaft = length > size ? [...points.slice(0, -1), base] : points;
  const marks = [];
  if (look.deleted) {
    const { x, y } = midAnchor(points), s = Math.min(5 / k, 16);
    for (const dy of [s, -s]) marks.push({ op: 'path', points: [[x - s, y - dy], [x + s, y + dy]], stroke: ink, width: s * 0.44 });
  }
  return [{ op: 'path', points: shaft, stroke: ink, width: stroke, dash: look.dash || [] }, ...marks,
    { op: 'path', points: [tip, [base[0] - dy * half, base[1] + dx * half], [base[0] + dy * half, base[1] - dx * half]], close: true, fill: look.hollow ? '#FFFFFF' : ink, ...(look.hollow && { stroke: ink, width: 1.5 }) }];
}

export const dotPaint = (d, { k = 1 } = {}) => [{ op: 'dot', x: d.x, y: d.y, r: Math.max(3, 1.8 / k), fill: d.ink }];

/** 线上的小字：回边、逆向、调用次序。text 是现成的字，word 是要翻译的键 */
export function markPaint(m, { k = 1, measure, say }) {
  if (m.kind === 'order') return k < FULL ? [] : [{ op: 'text', x: m.x, y: m.y, text: String(m.text), size: 9.5, weight: 700, align: 'center', fill: '#5F5E57', halo: PAPER }];
  if (k < MID) return [];
  const text = m.word ? say(m.word) : String(m.text ?? say(m.kind === 'against' ? 'edge.against' : 'edge.back')), ink = m.kind === 'against' ? LINE.against : LINE.back, w = measure(text, 10.5, 700) + 12;
  return [...(m.lead ? [{ op: 'path', points: [[m.x, m.y], m.lead], stroke: '#8A8880', width: 1, dash: [2, 2] }] : []),
    { op: 'rect', x: m.x - w / 2, y: m.y - 8, w, h: 16, r: 8, fill: '#FFFFFF', stroke: ink, width: 1.3 }, { op: 'text', x: m.x, y: m.y, text, size: 10.5, weight: 700, align: 'center', fill: ink }];
}

// ---------------- 执行 ----------------

export function toCanvas(ctx, steps, font) {
  for (const s of steps) {
    if (s.op === 'text') {
      ctx.font = `${s.weight} ${s.size}px ${font}`;
      ctx.textAlign = s.align || 'left';
      ctx.textBaseline = 'middle';
      if (s.halo) { ctx.strokeStyle = s.halo; ctx.lineWidth = 3; ctx.lineJoin = 'round'; ctx.setLineDash([]); ctx.strokeText(s.text, s.x, s.y); }
      ctx.fillStyle = s.fill;
      ctx.fillText(s.text, s.x, s.y);
      continue;
    }
    ctx.beginPath();
    if (s.op === 'dot') ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
    else if (s.op === 'rect') { if (s.r) ctx.roundRect(s.x, s.y, s.w, s.h, Math.min(s.r, s.w / 2, s.h / 2)); else ctx.rect(s.x, s.y, s.w, s.h); }
    else { s.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); if (s.close) ctx.closePath(); }
    if (s.fill) { ctx.fillStyle = s.fill; ctx.fill(); }
    if (s.stroke) {
      ctx.strokeStyle = s.stroke;
      ctx.lineWidth = s.width;
      ctx.lineJoin = 'miter';
      ctx.lineCap = 'butt';
      ctx.setLineDash(s.dash || []);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
}

/** 线按先后：汇流线垫底，回边和主链在最上面。同一对函数的几次调用只画一次 */
export function linesInOrder(edges) {
  const pairs = new Map();
  for (const e of edges) if (e.points?.length > 1) { const key = `${e.from}\n${e.to}`; if (!pairs.has(key) || e.change === 'added') pairs.set(key, e); }
  return [...pairs.values()].map((e) => {
    const look = lineLook(e.step);
    if (e.change === 'deleted') look.deleted = true;
    return { e, look };
  }).sort((a, b) => a.look.rank - b.look.rank);
}
