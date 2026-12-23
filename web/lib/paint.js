/**
 * 画布笔法：框、连线、函数框、状态外框怎么画。只认传进来的 ctx 和缩放比 k，不读镜头和选中状态。
 * 状态对应的样式在 visual-states.js，谁处于什么状态由 relation-focus.js 决定，图层与重绘时机在 render.js。
 */
import { t, getLang } from '../i18n.js';
import { els, THEME, FONT, hexToRgba } from './state.js';
import { isDataEdge, edgeDirection, EDGE_DASH, dashSegments, edgeEvidence, evidenceColors, evidenceDash } from './edge-flow.js';
import { canvasPeriodBadge, periodBadgeBox, periodContainerStyle, PERIOD_COLORS, periodSubtitle } from './period-text.js';
import { midAnchor } from '/core/labels.js';
import { frameTitle, isFurther } from '/core/frames.js';
import { boxPaint, columnPaint, dotPaint, framePaint, frameRim, linePaint, linesInOrder, markPaint, toCanvas } from '/core/step-paint.js';
import { mixHex } from './relation-focus.js';
import { createNamer } from './short-name.js';
import { nodeTag, nodeTagBox, TAG_COLORS } from './node-tag.js';
import { nodeSubtitle as placeText } from './variant-text.js';
import {
  NODE_STATES, LOD, pixel, BASE_LINE, BASE_ARROW, markRadius, CALLER_COLOR, CALLEE_COLOR, BIDIR_COLOR, NEUTRAL_COLOR, RECENT_COLOR,
} from './visual-states.js';

export function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, Math.max(0, Math.min(r, w / 2, h / 2)));
}

// ---------------- 文字测量 ----------------

/**
 * 离屏画布要挂在文档里（不显示）：游离的画布拿不到页面语言，中日文界面下会选到另一种备用字体，
 * 同一个函数名在位图里和直接画出来的字形、宽度就会不同。
 */
const shelf = document.createElement('div');
shelf.hidden = true;
shelf.setAttribute('aria-hidden', 'true');
els.cv.after(shelf);
export function offscreenCanvas() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 0;
  shelf.append(canvas);
  return canvas;
}

const measureCtx = offscreenCanvas().getContext('2d');
const widthCache = new Map();
let measuredLang = null, namer = null;
/** 界面语言决定备用字体，切换后宽度全部重测。 */
export function syncLanguage() {
  const { lang } = document.documentElement;
  if (lang === measuredLang) return lang;
  measuredLang = lang;
  measureCtx.font = '1px serif'; // 字体字符串不变时画布沿用旧语言解析出的字体，先换掉再设回来
  widthCache.clear();
  namer = createNamer((c) => textWidth(c, 1));
  return lang;
}

/** 文字宽度，按 100px 测一次后按比例换算；同一段文字不重复测量。 */
export function textWidth(text, size, weight = 500) {
  syncLanguage();
  const key = weight + text;
  let w = widthCache.get(key);
  if (w === undefined) {
    if (widthCache.size > 20000) widthCache.clear();
    measureCtx.font = `${weight} 100px ${FONT}`;
    widthCache.set(key, w = measureCtx.measureText(text).width / 100);
  }
  return w * size;
}

/** 单行文字放不下时省略中间。 */
export function fitText(text, size, width, weight = 500) {
  if (textWidth(text, size, weight) <= width) return text;
  return namer.fit(text, width / size / (weight > 500 ? 1.06 : 1));
}

/** 文字的布局随缩放连续变化，按约 6% 一档向下取整（宽度只会算少），滚轮缩放时多数帧直接复用。 */
const zoomStep = (k) => Math.floor(Math.log2(k) * 12 + 1e-9);
const stepZoom = (step) => 2 ** (step / 12);

/** 与场景内容、缩放档位绑定的缓存。语言变化会改副标题但不影响名称。 */
const plans = { name: new WeakMap(), title: new WeakMap() };
function planOf(scene, kind, k, build) {
  let store = plans[kind].get(scene);
  syncLanguage();
  const stamp = [scene.idRev, kind === 'name' ? scene.sizeRev : scene.boxRev, scene.lookRev, measuredLang].join('/');
  if (!store || store.stamp !== stamp) plans[kind].set(scene, store = { stamp, items: new Map() });
  const key = zoomStep(k);
  let value = store.items.get(key);
  if (!value) {
    if (store.items.size > 40) store.items.clear();
    store.items.set(key, value = build(stepZoom(zoomStep(k))));
  }
  return value;
}

export const nodeName = (n) => (n.kind === 'var' ? n.name || n.id : n.displayName || n.name || n.id);

const dirOf = (group) => String(group || '').slice(0, Math.max(0, String(group || '').lastIndexOf('/')));

/** 每个函数框在当前缩放下的名称写法：{ lines, size, full }。整张图一起定，保证同一目录里不同的名称写出来仍不同。 */
export function namePlan(scene, k) {
  return planOf(scene, 'name', Math.min(k, 0.66), (at) => {
    const single = Math.max(12.5, 8 / at);
    const { nodes } = scene.view;
    const two = nodes.map((n) => {
      const size = Math.min(single, (n.h - 3) / 2.06);
      return at < LOD.subtitle && size * at >= 6.9 ? size : 0;
    });
    const lines = namer.plan(nodes.map((n, i) => {
      const size = two[i] || single;
      return { name: nodeName(n), scope: dirOf(n.group), suffix: n.kind === 'var' ? '' : '()', width: (n.w - Math.min(18, 9 / at)) / size, tight: (n.w - 4) * 1.08 / size, lines: two[i] ? 2 : 1 };
    }));
    const out = new Map();
    nodes.forEach((n, i) => {
      // 一行就放得下时用正常字号，不必迁就两行。
      const wide = lines[i].length === 1 && textWidth(lines[i][0], single) <= n.w - Math.min(18, 9 / at);
      out.set(n, { lines: lines[i], size: wide || !two[i] ? single : two[i], full: lines[i].join('').replace(/\(\)$/, '') === nodeName(n) });
    });
    return out;
  });
}

// ---------------- 文件框与目录容器 ----------------

/**
 * 标题的位置和文字。标题只能用框自己留出的空间：宽不超过框，高不压到里面的第一层内容。
 * 缩得很小时目录名改为骑在边框上的小标签，外层优先；上边框的左端被外层占了就往右让，再不行放到下边框，
 * 都放不下而它又是唯一的下级时，并进外层的标签写成「vehicle/A88T」。绘制和点击共用这一份。
 */
export function titlePlan(scene, k) {
  return planOf(scene, 'title', k, (at) => {
    const out = new Map(), { view } = scene;
    const overview = 20 * at < 6.5;
    for (const g of view.groups || []) {
      if (g.piece) { // 步骤版面的标题连同框一起画，这里只登记位置，标签和铭牌好让开它
        const left = g.piece.rects.reduce((a, b) => (b.x < a.x ? b : a));
        out.set(g, { text: g.label, size: 12, x: left.x, y: left.y, w: left.w, h: 24 });
        continue;
      }
      // 缩小后字占满标题栏；再小就读不出来了，由选中时的文件标签补上（见 fileTags）。
      const size = Math.min(overview ? 24 : 20, Math.max(12, 11 / at));
      if (size * at >= 4.8) out.set(g, { text: fitText(frameTitle(g, t('frame.further')), size, g.w - 20), size, x: g.x, y: g.y, w: g.w, h: 26 });
    }
    const { room, parents, children } = nesting(view), placed = [];
    // 右对齐和底边同样要给胶囊留出间距，否则字体略窄时相邻目录会挤成一行。
    const gap = 3 / at;
    const free = (box) => !placed.some((p) => meets({ ...box, x: box.x - gap, w: box.w + 2 * gap }, p));
    for (const c of [...(view.containers || [])].sort((a, b) => a.depth - b.depth)) {
      if (overview && c.root) continue; // 工程名在工具栏里已有，把位置让给目录名
      const wanted = overview ? 10 / at : Math.min(22, Math.max(12, 11 / at), Math.max(12, ((room.get(c) ?? 32) - 6) / 1.4));
      const size = Math.min(wanted, (c.w - 16) / 3);
      const text = fitText(String(c.label), size, c.w - 12 - size, 600);
      const w = textWidth(text, size, 600) + size, h = size * 1.4;
      const box = { text, size, x: c.x + 6, y: overview ? c.y - h / 2 : c.y + 4, w, h };
      if (!overview) { out.set(c, box); continue; }
      if (c.w * at < 24) continue;
      const top = (x) => ({ ...box, x }), foot = (x) => ({ ...box, x, y: c.y + c.h - h / 2 }), right = c.x + c.w - w - 6;
      const spots = [box, ...placed.filter((p) => meets(box, p)).map((p) => top(p.x + p.w + gap)).filter((b) => b.x <= right), top(right),
        ...[foot(c.x + 6), foot(right)].filter((b) => !scene.nodesIn({ left: b.x, top: b.y, right: b.x + w, bottom: b.y + h }).length)];
      const spot = spots.find(free);
      const cut = text !== String(c.label) && text.length < 4; // 只剩一两个字母的不如并进外层
      if (spot && !cut) { placed.push(spot); out.set(c, spot); continue; }
      const parent = parents.get(c), outer = out.get(parent);
      if (!outer || children.get(parent) !== 1) continue;
      const joined = `${outer.text}/${c.label}`, wide = textWidth(joined, outer.size, 600) + outer.size, before = { ...outer };
      Object.assign(outer, { text: joined, w: wide });
      if (outer.x + wide > parent.x + parent.w || placed.some((p) => p !== outer && meets(outer, p))) Object.assign(outer, before);
    }
    return out;
  });
}

const meets = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** 目录之间的包含关系。room：容器顶边到里面第一层内容的距离；children：直接下级（目录和文件）的个数。 */
function nesting(view) {
  const byId = new Map((view.containers || []).map((c) => [c.id, c])), room = new Map(), parents = new Map(), children = new Map();
  const root = (view.containers || []).find((c) => c.root);
  for (const b of [...(view.groups || []), ...(view.containers || [])]) {
    if (b.root) continue;
    let parent = null;
    const id = String(b.id);
    for (let at = id.lastIndexOf('/'); at > 0 && !parent; at = id.lastIndexOf('/', at - 1)) parent = byId.get(id.slice(0, at));
    parent ||= root;
    if (!parent) continue;
    parents.set(b, parent);
    children.set(parent, (children.get(parent) || 0) + 1);
    if (b.y >= parent.y) room.set(parent, Math.min(room.get(parent) ?? Infinity, b.y - parent.y));
  }
  return { room, parents, children };
}

/**
 * 整图预览里文件标题小得读不出来：给相关函数所在的文件挂一个按屏幕大小写字的标签，放不下的不画。
 * files 按重要程度排好序；taken 是不能盖住的矩形（目录标签、相关函数、连线标签），visible 为看得见的范围。
 * others(rect) 判断有没有盖住无关的函数；给了它就允许离边框远一些，宁可远一点也不盖住别的文件里的函数。
 */
export function fileTags(files, taken, k, visible, others = null) {
  const out = new Map(), used = [...taken], size = 9.5 / k, h = size * 1.35;
  for (const g of files) {
    const text = fitText(String(g.label), size, 150 / k), w = textWidth(text, size) + size * 0.9;
    const row = (y) => [0, 1, 0.33, 0.67].map((at) => [g.x + (g.w - w) * at, y]), sides = (y) => [[g.x - w, y], [g.x + g.w, y]];
    const spots = [...row(g.y + 13 - h), ...row(g.y + g.h),
      ...(others ? [...sides(g.y), ...sides(g.y + g.h - h), ...row(g.y + 13 - h * 2.1), ...row(g.y + g.h + h * 1.1), ...row(g.y + 13 - h * 3.2), ...row(g.y + g.h + h * 2.2)] : [])]
      .map(([x, y]) => ({ text, size, x, y, w, h }))
      .filter((box) => box.x >= visible.left && box.y >= visible.top && box.x + w <= visible.right && box.y + h <= visible.bottom && !used.some((b) => meets(box, b)));
    const spot = (others && spots.find((box) => !others(box))) || spots[0];
    if (spot) { used.push(spot); out.set(g, spot); }
  }
  return out;
}

export function drawFileTag(ctx, tag) {
  roundRect(ctx, tag.x, tag.y, tag.w, tag.h, tag.h / 4);
  ctx.fillStyle = mixHex(THEME.bg, THEME.container.stroke, 0.5);
  ctx.fill();
  ctx.fillStyle = '#0C447C';
  ctx.font = `500 ${tag.size}px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(tag.text, tag.x + tag.w / 2, tag.y + tag.h / 2 + tag.size * 0.05);
}

/** behind：正在往已有画面的后面垫，先描边后填色，叠出来的上下关系才和正常画时一样。 */
export function drawBoxBody(ctx, box, container, k, behind = false) {
  if (box.piece) { if (!behind) toCanvas(ctx, framePaint(box.piece, { k, measure: textWidth }), FONT); return; }
  const style = container && periodContainerStyle(box.kind);
  roundRect(ctx, box.x, box.y, box.w, box.h, container ? 14 : 12);
  ctx.fillStyle = style?.body || hexToRgba(THEME.container.fill, container ? 0.16 + Math.min(0.1, (box.depth || 0) * 0.04) : 0.45);
  if (!behind) ctx.fill();
  ctx.strokeStyle = style?.border || hexToRgba(THEME.container.stroke, container ? 0.55 + Math.min(0.25, (box.depth || 0) * 0.08) : 0.6);
  ctx.lineWidth = Math.max(container ? 1.4 : 1.2, Math.min(0.7 / k, 5));
  const dashed = style?.dashed || (!container && isFurther(box)); // 同一个文件的另一个框
  if (dashed) ctx.setLineDash([7, 5]);
  ctx.stroke();
  if (dashed) ctx.setLineDash([]);
  if (behind) ctx.fill();
}

/** 文件框的标题栏或目录（container）的标题胶囊。active：该框被点选，标题反白。 */
export function drawBoxTitle(ctx, box, container, title, active = false) {
  if (box.piece) return; // 步骤版面的标题连同框一起画，见 drawStepRim
  const style = container && periodContainerStyle(box.kind);
  const accent = THEME.node.selected;
  if (!container) {
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, Math.min(26, box.h), [12, 12, 0, 0]);
    ctx.fillStyle = active ? accent : hexToRgba(THEME.container.stroke, 0.5);
    ctx.fill();
  }
  if (!title) return;
  if (container) {
    roundRect(ctx, title.x, title.y, title.w, title.h, title.h / 2);
    // 先垫画布底色：标题下面有连线穿过时文字仍然干净。
    ctx.fillStyle = active ? accent : THEME.bg;
    ctx.fill();
    if (!active) {
      ctx.fillStyle = style?.fill || hexToRgba(THEME.container.stroke, 0.32);
      ctx.fill();
      ctx.strokeStyle = style?.border || hexToRgba(THEME.container.stroke, 0.55);
      ctx.lineWidth = title.size / 12;
      ctx.stroke();
    }
  }
  ctx.fillStyle = active ? '#FFFFFF' : style?.ink || '#0C447C';
  ctx.font = `${container ? 600 : 500} ${title.size}px ${FONT}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(title.text, title.x + (container ? title.size / 2 : 12), title.y + title.h / 2 + title.size * 0.05);
}

// ---------------- 连线 ----------------

// 选中高亮仍保留虚线区别；候选、回边的含义不能因聚焦而消失。
export const edgeInk = (e, focus = null) => e.change === 'added' ? THEME.edge.added :
  e.levelBack ? evidenceColors.back : edgeEvidence(e) ? evidenceColors.candidate : focus || (isDataEdge(e) ? THEME.edge.var : THEME.edge.call);

export function tracePath(path, pts) {
  let started = false, px = 0, py = 0;
  for (const [x, y] of pts || []) {
    if (started && Math.hypot(x - px, y - py) < 0.01) continue;
    if (started) path.lineTo(x, y);
    else path.moveTo(x, y);
    started = true;
    px = x; py = y;
  }
}

/** 同一样式的线合成一批，一次描边：共用干线上叠了多少条，看到的都是一条均匀的线。 */
export class EdgeBatch {
  constructor() {
    this.solid = null;
    this.candidates = null;
    this.dashes = []; // 虚线段：起点、终点（坐标递增）
    this.ends = []; // 箭头：尖端 x, y 与方向 dx, dy
    this.deleted = [];
    this.arrows = new Map();
  }

  /** back：两端函数框外框的厚度，箭头相应后退，不被外框盖住尖端。 */
  add(e, back = { from: 0, to: 0 }, pts = e.points) {
    if (!pts || pts.length < 2) return;
    if (edgeEvidence(e)) tracePath(this.candidates ||= new Path2D(), pts);
    else if (isDataEdge(e)) for (const { start, end } of dashSegments(pts)) this.dashes.push(start[0], start[1], end[0], end[1]);
    else tracePath(this.solid ||= new Path2D(), pts);
    const direction = edgeDirection(e);
    if (direction === 'forward' || direction === 'both') this.end(pts.at(-2), pts.at(-1), back.to);
    if (direction === 'reverse' || direction === 'both') this.end(pts[1], pts[0], back.from);
    if (e.change === 'deleted') this.deleted.push(pts);
  }

  end(a, b, back) {
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
    this.ends.push(b[0] - dx / len * back, b[1] - dy / len * back, dx / len, dy / len);
  }

  stroke(ctx, area, k) {
    if (this.solid) ctx.stroke(this.solid);
    if (this.candidates) {
      ctx.setLineDash(evidenceDash.map(v => v / Math.min(1, Math.max(0.15, k))));
      ctx.stroke(this.candidates);
      ctx.setLineDash([]);
    }
    const { dashes } = this;
    if (!dashes.length) return;
    // 缩得很小时成倍放大虚线图案，仍看得出是虚线，也不会切出几万个不足一像素的小段。
    const scale = k >= 0.25 ? 1 : 2 ** Math.ceil(Math.log2(0.25 / k));
    const pattern = EDGE_DASH.map((v) => v * scale), period = pattern[0] + pattern[1];
    // 相位按世界坐标对齐，重叠的虚线间隔才对得上；半像素以内的差别合为一档，一次描边。
    const phases = new Map();
    for (let i = 0; i < dashes.length; i += 4) {
      let x0 = dashes[i], y0 = dashes[i + 1], x1 = dashes[i + 2], y1 = dashes[i + 3];
      if (Math.max(x0, x1) < area.left || Math.min(x0, x1) > area.right || y1 < area.top && y0 < area.top || y0 > area.bottom && y1 > area.bottom) continue;
      // 长线只切视口内的一段：画布会为看不见的部分也逐段计算虚线，一条上万像素的线就能拖慢整帧。
      // 从起点跳过整数个周期，无论切在哪里，虚线的位置都不变。
      if (y0 === y1) { x0 += Math.max(0, Math.floor((area.left - x0) / period)) * period || 0; x1 = Math.min(x1, area.right); }
      else if (x0 === x1) { y0 += Math.max(0, Math.floor((area.top - y0) / period)) * period || 0; y1 = Math.min(y1, area.bottom); }
      const at = x0 === x1 ? y0 : x0;
      const phase = Math.round((((at % period) + period) % period) * 2) / 2;
      let path = phases.get(phase);
      if (!path) phases.set(phase, path = new Path2D());
      path.moveTo(x0, y0);
      path.lineTo(x1, y1);
    }
    ctx.setLineDash(pattern);
    for (const [phase, path] of phases) { ctx.lineDashOffset = phase; ctx.stroke(path); }
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
  }

  heads(ctx, size) {
    const key = Math.round(size * 2) / 2;
    let path = this.arrows.get(key);
    if (!path) {
      if (this.arrows.size > 8) this.arrows.clear();
      this.arrows.set(key, path = new Path2D());
      const half = key * 0.5, { ends } = this;
      for (let i = 0; i < ends.length; i += 4) {
        const x = ends[i], y = ends[i + 1], dx = ends[i + 2], dy = ends[i + 3];
        path.moveTo(x, y);
        path.lineTo(x - key * dx - half * dy, y - key * dy + half * dx);
        path.lineTo(x - key * dx + half * dy, y - key * dy - half * dx);
        path.closePath();
      }
    }
    ctx.fill(path);
  }

  crosses(ctx, k) {
    if (!this.deleted.length) return;
    const s = Math.min(5 / k, 16); // 缩得很小时跟着变小，不让满屏的 X 盖过函数框
    ctx.beginPath();
    for (const pts of this.deleted) {
      const { x, y } = midAnchor(pts);
      ctx.moveTo(x - s, y - s); ctx.lineTo(x + s, y + s);
      ctx.moveTo(x + s, y - s); ctx.lineTo(x - s, y + s);
    }
    ctx.lineWidth = s * 0.44;
    ctx.stroke();
  }
}

/** 按颜色分批。新增线放最后，保持红色在最上面。 */
export function batchEdges(edges, inkOf = edgeInk) {
  const batches = new Map();
  for (const e of edges) {
    const ink = inkOf(e);
    let batch = batches.get(ink);
    if (!batch) batches.set(ink, batch = new EdgeBatch());
    batch.add(e);
  }
  return [...batches].sort(([a], [b]) => Number(a === THEME.edge.added) - Number(b === THEME.edge.added));
}

export function strokeLines(ctx, ink, batch, { width, casing = 0, band = null, k, area }) {
  ctx.lineJoin = 'miter';
  ctx.lineCap = 'butt';
  if (band) {
    ctx.strokeStyle = hexToRgba(band, 0.45);
    ctx.lineWidth = Math.max(6 * pixel(k), width + 3 * pixel(k));
    batch.stroke(ctx, area, k);
  }
  if (casing) {
    ctx.strokeStyle = THEME.bg;
    ctx.lineWidth = width + casing * 2;
    batch.stroke(ctx, area, k);
  }
  ctx.strokeStyle = ink;
  ctx.lineWidth = width;
  batch.stroke(ctx, area, k);
}

export function strokeHeads(ctx, ink, batch, { arrow, k }) {
  ctx.lineJoin = 'miter';
  ctx.lineCap = 'butt';
  ctx.strokeStyle = ctx.fillStyle = ink;
  batch.heads(ctx, arrow);
  batch.crosses(ctx, k);
}

export function strokeBatch(ctx, ink, batch, options) {
  strokeLines(ctx, ink, batch, options);
  strokeHeads(ctx, ink, batch, options);
}

/** 底图的普通连线。 */
export function drawPlainEdges(ctx, batches, k, area) {
  for (const [ink, batch] of batches) strokeBatch(ctx, ink, batch, { width: BASE_LINE, arrow: BASE_ARROW, k, area });
}

// ---------------- 函数框 ----------------

function drawTag(ctx, n, text, k) {
  const size = Math.max(9.5, Math.min(7.5 / k, 16));
  const { x, y, w, h } = nodeTagBox(n, textWidth(text, size, 600), size);
  roundRect(ctx, x, y, w, h, h / 3);
  ctx.fillStyle = TAG_COLORS.fill;
  ctx.fill();
  ctx.strokeStyle = TAG_COLORS.border;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = TAG_COLORS.ink;
  ctx.font = `600 ${size}px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + w / 2, y + h / 2 + size * 0.05, w - size * 0.5);
}

export function nodeFill(n) {
  if (n.color) return n.color;
  if (n.external) return THEME.node.external;
  const fill = THEME.fill[n.change] || THEME.fill.existing;
  return THEME.node.tintFill ? mixHex('#FFFFFF', fill, 0.42) : fill;
}

const STEP_NAMES = 0.42; // 缩到这里以下，函数名改用两行写法
/** 步骤版面里函数框的底色和边，沿用画布的规则 */
export const stepLook = (n, changed = false) => ({ fill: nodeFill(n), border: changed ? '#8A490E' : n.external ? THEME.node.externalBorder : THEME.node.border, dash: !changed && THEME.node.fnDash ? [5, 3] : [] });

/** 步骤版面里函数框以下的一切：各列、文件框、线、圆点。only 为拖动时跳过的对象 */
export function drawStepsUnder(ctx, view, k, { boxVisible, pathVisible, area, skip }) {
  const { steps } = view, tools = { k, measure: textWidth, say: t };
  for (const c of steps.columns) if (c.x <= area.right && c.x + c.w >= area.left) toCanvas(ctx, columnPaint(c, steps, tools), FONT);
  for (const g of view.groups || []) if (boxVisible(g, area)) drawBoxBody(ctx, g, false, k);
  for (const { e, look } of linesInOrder(view.edges)) {
    if (skip?.has(e) || !pathVisible(e.points, area)) continue;
    toCanvas(ctx, linePaint(e.points, look, { k, ink: stepInk(e) || look.ink }), FONT);
  }
  for (const d of steps.dots) toCanvas(ctx, dotPaint(d, { k }), FONT);
}
export const drawStepRim = (ctx, box, k, strong) => toCanvas(ctx, frameRim(box.piece, { k, measure: textWidth, strong }), FONT);
/** 新增的线始终是红的，其余用线型自己的颜色 */
export const stepInk = (e) => (e.change === 'added' ? THEME.edge.added : null);
export const drawStepMarks = (ctx, view, k) => { for (const m of view.steps.marks) toCanvas(ctx, markPaint(m, { k, measure: textWidth, say: t }), FONT); };

/** 副标题：比较时优先周期变化，其余为来源位置。 */
export function nodeSubtitle(n) {
  if (n.external) return t('node.external');
  if (n.manual) return n.kind === 'var' ? n.typeText || t('node.manualVar') : t('node.manualFn');
  if (n.kind === 'var') return n.typeText || t('node.variable');
  const file = placeText(n);
  if (n.callLevel == null) return file;
  return ['L' + n.callLevel, file, n.levelCallers > 1 && t('levels.shared', { n: n.levelCallers })].filter(Boolean).join(' · ');
}

export function drawNodeBody(ctx, n, k, { names, comparing = false, recent = false, framed = false } = {}) {
  const { x, y, w, h } = n;
  const isVar = n.kind === 'var', radius = isVar ? 3 : 8, thin = pixel(k);
  const period = periodSubtitle(n, comparing);
  const changed = comparing && n.change && n.change !== 'existing';
  const impacted = comparing && !changed && (n.macroImpact || n.impactRole === 'macro_lsb_impact' || n.periodImpact || period.includes('→') ||
    n.impact || n.impactRole === 'dataflow_impact' || n.impactRole === 'caller_impact');
  if (n.step) {
    toCanvas(ctx, boxPaint(n, n.step, { k, measure: textWidth, say: t, framed, name: k < STEP_NAMES ? names?.get(n) : null, look: stepLook(n, changed) }), FONT);
    return;
  }
  roundRect(ctx, x, y, w, h, radius);
  ctx.fillStyle = nodeFill(n);
  ctx.fill();
  ctx.strokeStyle = changed ? '#8A490E' : n.external ? THEME.node.externalBorder : isVar ? THEME.node.varBorder : THEME.node.border;
  ctx.lineWidth = changed ? Math.min(10, 2.3 * thin) : Math.max(1, Math.min(0.7 / k, 2.5));
  const dash = impacted ? [7 * thin, 4 * thin] : !changed && k >= 0.3 && (isVar ? THEME.node.varDash : THEME.node.fnDash) ? [5, 3] : null;
  // 有状态外框时不再画自己的普通描边，避免两道框叠在一起；比较结果的描边是事实，始终保留。
  if (!framed || changed || impacted) {
    if (dash) ctx.setLineDash(dash);
    ctx.stroke();
    if (dash) ctx.setLineDash([]);
  }

  if (changed || (!isVar && (n.isTaskEntry || n.taskEntry))) {
    const thickness = changed ? Math.min(10, 3.4 * thin) : Math.min(6, 2.6 * thin);
    ctx.fillStyle = changed ? '#8A490E' : '#0E7490';
    roundRect(ctx, x + 4, y + (changed ? 6 : 7), thickness, h - (changed ? 12 : 14), thickness / 2);
    ctx.fill();
  }
  if (n.note) {
    // 旧数据里还留着备注的节点：只保留一个小圆点做提示（备注面板已下线）
    ctx.beginPath();
    ctx.arc(x + 8, y + 8, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = '#EF9F27';
    ctx.fill();
  }
  if (k < LOD.name) return;

  const name = names?.get(n) || { lines: [nodeName(n)], size: 12.5 };
  const subtitle = k >= LOD.subtitle || (period && k >= 0.4 && h * k >= 18 && name.lines.length === 1);
  const cx = x + w / 2;
  ctx.fillStyle = '#2C2C2A';
  ctx.font = `500 ${name.size}px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // 右下角有标签时两行名称略微上移，下伸的笔画不碰标签。
  const tag = k >= 0.35 && nodeTag(n), lift = tag && name.lines.length > 1 ? 1.5 : 0;
  const top = y + (subtitle ? h / 2 - 8 : h / 2) - lift - (name.lines.length - 1) * name.size * 0.51;
  name.lines.forEach((line, i) => ctx.fillText(line, cx, top + i * name.size * 1.02, w - 4));
  const caption = !subtitle ? '' : period ? placeText(n, period) : nodeSubtitle(n);
  if (subtitle) {
    ctx.font = period ? `600 ${Math.max(11, 7 / k)}px ${FONT}` : `10.5px ${FONT}`;
    ctx.fillStyle = period ? '#124B71' : '#888780';
    ctx.fillText(caption, cx, y + h / 2 + 10, w - 18);
  }

  const badge = !comparing && k >= 0.4 && canvasPeriodBadge(n);
  if (badge) {
    const size = Math.max(10.5, 7.5 / k);
    const box = periodBadgeBox(n, textWidth(badge.text, size, 600), size, recent);
    if (box) {
      const { fill, ink } = PERIOD_COLORS[badge.tier];
      roundRect(ctx, box.x, box.y, box.w, box.h, box.h / 2);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = ink;
      ctx.font = `600 ${size}px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badge.text, box.x + box.w / 2, y, box.w - 10);
    }
  }
  // 副标题里已经写了车型时不再重复；缩小到副标题隐藏后由它补上。
  if (tag && !caption.includes(tag)) drawTag(ctx, n, tag, k);
}

// ---------------- 状态外框与标记 ----------------

const inkOf = (ink) => (ink === 'selected' ? THEME.node.selected : ink === 'hover' ? THEME.node.hover : ink === 'manual' ? THEME.edge.manual : ink);

/** AI 强调和别的状态同时存在：在那个状态的外框之外再加一圈紫色，两种信息都看得见。 */
const alsoAi = (item) => Boolean(item.ai) && item.state !== 'ai';

/** 外框的尺寸（世界单位）：gap 留缝、ring 线宽、extra 外加的 AI 圈、halo 晕、reach 总外扩量。 */
export function frameSize(box, item, k) {
  const style = NODE_STATES[item.state], p = pixel(k);
  const ring = (item.quiet ? 1.2 : item.hover && style.rank > 1 ? style.ring + 0.8 : style.ring) * p;
  // 缩到几像素时仍给选中框留一个看得见的最小尺寸。
  const grow = style.plate ? Math.max(0, 14 * p - box.w, 9 * p - box.h) / 2 : 0;
  const gap = grow + ((style.gap || 0) + (item.recent && k < 0.35 ? 1 : 0)) * p;
  const extra = alsoAi(item) ? 1.8 * p : 0;
  return { gap, ring, extra, halo: (extra ? NODE_STATES.ai.halo : style.halo || (item.hover ? 5 : 0)) * p, reach: gap + ring + extra };
}

const outline = (ctx, box, offset, radius) =>
  roundRect(ctx, box.x - offset, box.y - offset, box.w + offset * 2, box.h + offset * 2, radius + offset);

/** 晕单独先画，不会罩到旁边已经画好的函数框上。 */
export function drawHalo(ctx, box, item, k, radius) {
  const { halo, reach } = frameSize(box, item, k);
  if (!halo) return;
  outline(ctx, box, reach + halo / 2, radius);
  ctx.strokeStyle = alsoAi(item) ? hexToRgba(NODE_STATES.ai.ink, 0.3) : hexToRgba(inkOf(NODE_STATES[item.state].ink), 0.2);
  ctx.lineWidth = halo;
  ctx.stroke();
}

export function drawFrame(ctx, box, item, k, radius) {
  const style = NODE_STATES[item.state], { gap, ring, extra, reach } = frameSize(box, item, k);
  if (extra) {
    outline(ctx, box, gap + ring + extra / 2, radius);
    ctx.strokeStyle = NODE_STATES.ai.ink;
    ctx.lineWidth = extra;
    ctx.stroke();
  }
  outline(ctx, box, gap + ring / 2, radius);
  if (style.gap) { ctx.fillStyle = '#FFFFFF'; ctx.fill(); }
  ctx.strokeStyle = inkOf(style.ink);
  ctx.lineWidth = ring;
  ctx.stroke();
  return reach;
}

/** 标记里的图形用路径画，不依赖字体，缩小后也不发虚。r 为圆半径。 */
function glyph(ctx, mark, x, y, r) {
  const s = r * 0.62;
  ctx.beginPath();
  const tip = (dir) => {
    ctx.moveTo(x, y + dir * s);
    ctx.lineTo(x - s * 0.85, y - dir * s * 0.1);
    ctx.lineTo(x - s * 0.3, y - dir * s * 0.1);
    ctx.lineTo(x - s * 0.3, y - dir * s);
    ctx.lineTo(x + s * 0.3, y - dir * s);
    ctx.lineTo(x + s * 0.3, y - dir * s * 0.1);
    ctx.lineTo(x + s * 0.85, y - dir * s * 0.1);
    ctx.closePath();
  };
  if (mark === 'up') tip(-1);
  else if (mark === 'down') tip(1);
  else if (mark === 'updown') {
    for (const dir of [-1, 1]) {
      ctx.moveTo(x, y + dir * s * 1.1);
      ctx.lineTo(x - s * 0.8, y + dir * s * 0.18);
      ctx.lineTo(x + s * 0.8, y + dir * s * 0.18);
      ctx.closePath();
    }
  } else if (mark === 'dot') ctx.arc(x, y, s * 0.5, 0, Math.PI * 2);
  else if (mark === 'play') { ctx.moveTo(x + s, y); ctx.lineTo(x - s * 0.7, y - s * 0.9); ctx.lineTo(x - s * 0.7, y + s * 0.9); ctx.closePath(); }
  else {
    // 描边类：勾、加号、空心圆
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = r * 0.3;
    ctx.lineJoin = 'round';
    if (mark === 'check') { ctx.moveTo(x - s * 0.8, y); ctx.lineTo(x - s * 0.15, y + s * 0.65); ctx.lineTo(x + s * 0.85, y - s * 0.65); }
    else if (mark === 'plus') { ctx.moveTo(x - s, y); ctx.lineTo(x + s, y); ctx.moveTo(x, y - s); ctx.lineTo(x, y + s); }
    else ctx.arc(x, y, s * 0.7, 0, Math.PI * 2);
    ctx.stroke();
    ctx.lineJoin = 'miter';
    return;
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
}

function drawDisc(ctx, x, y, r, ink, mark, text = '') {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = ink;
  ctx.fill();
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = r * 0.2;
  ctx.stroke();
  if (!text) { glyph(ctx, mark, x, y, r); return; }
  ctx.fillStyle = '#FFFFFF';
  ctx.font = `700 ${r * (text.length > 1 ? 1.05 : 1.4)}px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y + r * 0.08);
}

/** 左上角标记；AI 标记或分步的序号排在关系标记右边，两者可以并存。 */
export function drawMarks(ctx, n, item, k) {
  const style = NODE_STATES[item.state], r = markRadius(n, k);
  let x = n.x + r * 0.15;
  const y = n.y + r * 0.1;
  const own = item.state === 'ai' && item.step;
  if (style.mark && !own && !item.quiet) {
    drawDisc(ctx, x, y, r, inkOf(style.ink), style.mark, style.mark === 'text' ? item.text || style.text : '');
    x += r * 2.1;
  }
  if (item.step || alsoAi(item)) drawDisc(ctx, x, y, r, NODE_STATES.ai.ink, 'text', String(item.step || NODE_STATES.ai.text));
  if (item.recent && k >= 0.35) {
    const size = Math.max(9, 7 / k), w = size * 2.7, h = size * 1.5;
    roundRect(ctx, n.x + n.w - w - 2, n.y - h / 2, w, h, h / 2);
    ctx.fillStyle = RECENT_COLOR;
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `700 ${size}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('NEW', n.x + n.w - w / 2 - 2, n.y + size * 0.05);
  }
}

/** 名牌的大小与各段文字：框里认不出完整名称时补全名，再加调用方 / 被调用的个数。maxWidth 为能占的最大宽度（世界单位）。 */
export function plateContent(n, counts, k, name, maxWidth) {
  const p = pixel(k), size = 11 * p, pad = 5 * p, segments = [];
  for (const [role, sign, ink] of [['in', '↑', CALLER_COLOR], ['out', '↓', CALLEE_COLOR], ['both', '↕', BIDIR_COLOR], ['neutral', '•', NEUTRAL_COLOR]]) {
    if (counts?.[role]) segments.push({ text: sign + counts[role], ink });
  }
  const measure = (s) => textWidth(s.text, size, 600) + pad * 2;
  const named = k < LOD.name || !name?.full;
  if (named) {
    const room = Math.min(260 * p, maxWidth) - segments.reduce((sum, s) => sum + measure(s), 0) - pad * 2;
    segments.unshift({ text: fitText(nodeName(n) + (n.kind === 'var' ? '' : '()'), size, room, 600), ink: THEME.node.selected });
  }
  const widths = segments.map(measure);
  return { segments, size, widths, named, w: widths.reduce((a, b) => a + b, 0), h: 16 * p };
}

export function drawPlate(ctx, { segments, size, widths, w, h }, at) {
  let { x } = at;
  const { y } = at, r = h * 0.28;
  ctx.font = `600 ${size}px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  roundRect(ctx, x - size * 0.12, y - size * 0.12, w + size * 0.24, h + size * 0.24, r * 1.3);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  segments.forEach((s, i) => {
    const first = i === 0, last = i === segments.length - 1;
    ctx.beginPath();
    ctx.roundRect(x, y, widths[i], h, [first ? r : 0, last ? r : 0, last ? r : 0, first ? r : 0]);
    ctx.fillStyle = s.ink;
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(s.text, x + widths[i] / 2, y + h / 2 + size * 0.06);
    x += widths[i];
  });
}

/** 主题与语言会改变底图内容，但不在视图数据里，单独作为重绘依据。 */
export function appearanceStamp() {
  let stamp = getLang();
  for (const section of Object.values(THEME)) {
    if (typeof section !== 'object') stamp += '|' + section;
    else for (const value of Object.values(section)) stamp += '|' + value;
  }
  return stamp;
}
