/**
 * 连线标签：浏览器侧的胶水层（测量 / 命中 / 绘制 / 落库）
 *
 * 依赖方向刻意保持单向：
 *   render.js → edge-labels.js → paint.js / scene-index.js → state.js / core/labels.js
 * 所以这里不 import draw()，需要重绘由调用方负责，避免和 render 形成环。
 *
 * 一条连线可以挂多条标签（overlay.edges[edgeKey].labels 数组，旧数据单条 label
 * 由服务端读出来时归成数组）。选中/拖动/删除都指名道姓地操作某一条（label.id），
 * state.selectedLabel 的编码是 `${edgeKey}#${id}`。
 * 连线被删 / 被过滤掉时标签自然一起消失，不需要单独清理。
 */
import { state, edgeKey, FONT, THEME, hexToRgba } from './state.js';
import { Grid, sceneOf } from './scene-index.js';
import { syncLanguage, textWidth } from './paint.js';
import { LOD, pixel } from './visual-states.js';
import { api } from './api.js';
import { t } from '../i18n.js';
import { boundsMeet, routeBounds } from '/core/routing.js';
import {
  LABEL_FONT,
  LABEL_MAX_DIST,
  LABEL_PRESETS,
  CONN_PREFIX,
  labelText,
  normalizeLabel,
  normalizeLabels,
  callOrderForEdge,
  displayEdgeLabels,
  labelBoxSize,
  placeEdgeLabels,
  viewHeaderObstacles,
  orderLabeledEdges,
  clampLabelCenter,
  rectsOverlap,
  midAnchor,
  nextConnNumber,
  freeConnNumbers,
} from '/core/labels.js';

const FONT_SPEC = (size) => `600 ${size}px ${FONT}`;
const labelSizes = new WeakMap();
const layouts = new WeakMap();
/** 标签中心离折线最远这么多（避让时允许的上限），再加半个标签宽就是可能相碰的范围。 */
const LABEL_REACH = 104;

/**
 * 当前画面上真正画出来的标签 [{ item, text, size, rect }]：命中测试只看这一份，看不见的标签不能抢走点击，
 * 缩小后放大显示的标签按看到的大小点。由 render.js 每次重绘时更新。
 */
let shown = { view: null, boxes: [] };
export function setShownLabels(view, boxes) { shown = { view, boxes }; }

/** 文字宽度：用画布测量，和真正绘制时的字体保持一致 */
const measure = (text, font = LABEL_FONT) => textWidth(String(text || ''), font, 600);

export function labelSizeOf(label) {
  const text = labelText(label);
  const lang = syncLanguage();
  const saved = labelSizes.get(label);
  if (saved && saved.text === text && saved.lang === lang) return saved.size;
  const size = labelBoxSize(label, measure);
  labelSizes.set(label, { text, lang, size });
  return size;
}

/** 连线的「线中央」锚点（拖动时把指针位移换算成相对锚点的偏移） */
export function labelAnchor(edge) {
  return midAnchor(edge?.points || []);
}

/** 这条线当前的整组标签（视图数据里服务端已归一，这里再兜一层） */
export function edgeLabels(edge) {
  if (!edge) return [];
  if (!edge.labels) edge.labels = normalizeLabels(edge.label);
  else if (!Array.isArray(edge.labels)) edge.labels = normalizeLabels(edge.labels);
  return edge.labels;
}

/** 这条线在画布和标签面板中可见的整组标签（含自动计算的图中コール順，选中/编辑/拖动时自动转正落库） */
export function visibleEdgeLabels(edge, view = state.view) {
  return displayEdgeLabels(edge, edgeLabels(edge), view);
}

/** 将一条自动コール順标签就地升级为该连线的正式标签（用于点击编辑或拖动定位） */
export function promoteAutoLabel(edge, autoLabel = null, view = state.view) {
  const existing = edgeLabels(edge);
  const found = existing.find((l) => l.preset === 'call');
  if (found) return found;
  const candidate = autoLabel || visibleEdgeLabels(edge, view).find((l) => l.auto);
  if (!candidate) return null;
  const id = freshId(existing);
  const promoted = normalizeLabel({
    id,
    preset: 'call',
    text: candidate.text,
    note: candidate.note,
    border: candidate.border ?? null,
    color: candidate.color || LABEL_PRESETS.call.color,
    dx: candidate.dx || 0,
    dy: candidate.dy || 0,
  });
  if (!promoted) return null;
  applyLabels(edge, [...existing, promoted]);
  return edge.labels.find((l) => l.id === promoted.id) || edge.labels.at(-1);
}

function rectGrid(rects) {
  const grid = new Grid();
  rects.forEach((r, i) => grid.insert(i, r.x, r.y, r.x + r.w, r.y + r.h));
  return grid;
}

/** 上一次摆放时用到的全部数值和结果。附近什么都没变的线直接沿用，移动一个函数不必重排整张图。 */
const placements = new WeakMap();
const sameNumbers = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

/** 只把折线附近的对象交给摆放算法；范围只多不少，结果与检查整张图完全一致。 */
function placeOne(ctx, e, labels) {
  const items = labels.map((label) => ({ label, size: labelSizeOf(label) }));
  const points = e.points || [];
  const reach = LABEL_REACH + Math.max(0, ...items.map(({ size }) => Math.max(size.w, size.h))) / 2;
  const bounds = routeBounds(points);
  const { scene, headers, headerGrid, placed, placedGrid, paths } = ctx;
  const { nodes, segments, owners, starts } = scene.grids();
  const otherPaths = [];
  for (const s of segments.near(points, reach)) {
    const { edge: other, bounds: box } = paths[owners[s]];
    // 与服务端导出相同的取舍：外接矩形相距 120 以上的线不参与避让。
    if (other !== e && boundsMeet(bounds, box, 120)) otherPaths.push([other.points[starts[s]], other.points[starts[s] + 1]]);
  }
  const boxes = [nodes.near(points, reach).map((i) => scene.view.nodes[i]), headerGrid.near(points, reach).map((i) => headers[i]),
    placedGrid.near(points, reach).map((i) => placed[i])];
  const inputs = [points.length, ...points.flat(), items.length];
  for (const { label, size } of items) inputs.push(size.w, size.h, label.dx || 0, label.dy || 0, Number(label.preset === 'task'));
  for (const list of boxes) { inputs.push(list.length); for (const r of list) inputs.push(r.x, r.y, r.w, r.h); }
  for (const [p, q] of otherPaths) inputs.push(p[0], p[1], q[0], q[1]);
  const saved = placements.get(e);
  if (saved && sameNumbers(saved.inputs, inputs)) return saved.rects;
  const rects = placeEdgeLabels({ items, pts: points, nodes: boxes[0], headers: boxes[1], others: boxes[2], otherPaths });
  placements.set(e, { inputs, rects });
  return rects;
}

/** 编号只和调用方自己的几条线有关，按调用方查一次即可。 */
function callerView(scene) {
  const cache = new Map();
  return (e) => {
    let own = cache.get(e.from);
    if (!own) cache.set(e.from, own = { edges: scene.callsFrom(e.from).filter((call) => scene.node(call.to)) });
    return own;
  };
}

/**
 * 算出当前视图里所有标签的矩形，写回 edge._lbs 供命中测试复用。
 * 同一条线的多条标签优先分放两侧，并避开节点与已放标签；不同线之间先放的矩形参与后者的避让。
 * 视图内容没变就直接复用。reuse：拖动过程中即使位置变了也沿用旧结果，松手后再重算。
 * only：只重新摆放这一条线（拖标签时每帧用），其余标签保持不动。
 */
export function labelLayout(view = state.view, reuse = false, only = null) {
  if (!view) return [];
  const scene = sceneOf(view, false);
  const cached = layouts.get(view);
  const stamp = `${scene.geomRev}/${scene.lookRev}/${scene.labelRev}/${syncLanguage()}`;
  if (cached && !only && (cached.stamp === stamp || reuse)) return cached.items;

  const viewOf = callerView(scene);
  const headers = viewHeaderObstacles(view);
  const kept = only && cached ? cached.items.filter((item) => item.edge !== only) : [];
  const ctx = { scene, headers, headerGrid: rectGrid(headers), placed: kept.map((item) => item.rect), placedGrid: null,
    paths: view.edges.map((edge) => ({ edge, bounds: routeBounds(edge.points) })) };
  ctx.placedGrid = rectGrid(ctx.placed);
  const out = [...kept];
  const labeled = [];
  for (const e of only ? [only] : view.edges) {
    e._lbs = null;
    const labels = visibleEdgeLabels(e, viewOf(e));
    if (labels.length) labeled.push({ e, labels });
  }
  for (const { e, labels } of orderLabeledEdges(labeled)) {
    const rects = placeOne(ctx, e, labels);
    const own = [];
    labels.forEach((label, i) => {
      const rect = rects[i];
      if (!rect) return;
      own.push({ id: label.id, rect });
      ctx.placedGrid.insert(ctx.placed.length, rect.x, rect.y, rect.x + rect.w, rect.y + rect.h);
      ctx.placed.push(rect);
      out.push({ edge: e, label, rect });
    });
    if (own.length) e._lbs = own;
  }
  layouts.set(view, { stamp: only ? null : stamp, items: out });
  return out;
}

/** 命中最上层的标签（标签画在节点之上，所以倒序找）；优先命中当前已选连线的标签，防止共线处被别的标签抢走点击。 */
export function hitLabel(p, view = state.view) {
  let best = null;
  if (shown.view !== view) return null;
  for (const { item, rect: r } of shown.boxes) {
    // 不向外放宽：标签常常离线只有两像素，放宽后会点不到旁边的线。
    if (p.x < r.x || p.x > r.x + r.w || p.y < r.y || p.y > r.y + r.h) continue;
    if (!best || best.edge !== state.selectedEdge || item.edge === state.selectedEdge) best = item;
  }
  return best;
}

/** 缩小后放不下整段文字：调用顺序只留序号。 */
function compactText(label) {
  if (label.preset !== 'call') return labelText(label);
  return /(\d+)\s*$/.exec(labelText(label))?.[1] || labelText(label);
}

const overviewBoxes = new WeakMap();
/**
 * 当前缩放下要画的标签，以及画多大、写什么。edges 为焦点对象的连线，null 表示没有焦点；titles 为框标题的矩形。
 *   50% 以上      全部按原大小
 *   20%–50%       有焦点时相关的标签放大到能读；没有焦点时只画用户自己放的，自动算出的调用顺序省去
 *   20% 以下      不画
 */
export function labelBoxes(scene, items, k, edges, titles) {
  if (k < LOD.name) return [];
  const full = ({ label, rect }) => ({ text: labelText(label), size: LABEL_FONT, rect });
  if (edges) {
    const near = items.filter((item) => edges.has(item.edge));
    return k < LOD.label ? enlarge(scene, near, k, titles, (item) => readable(item, k)) : near.map((item) => ({ item, ...full(item) }));
  }
  const stamp = `${scene.geomRev}/${k < LOD.label ? k : 'full'}`, saved = overviewBoxes.get(scene);
  if (saved?.items === items && saved.stamp === stamp) return saved.boxes;
  let boxes;
  if (k >= LOD.label) boxes = items.map((item) => ({ item, ...full(item) }));
  // 放大后找不到空位时保持原大小，至少看得出这条线上有标签。
  else boxes = enlarge(scene, items.filter(({ label }) => !label.auto), k, titles, full);
  overviewBoxes.set(scene, { items, stamp, boxes });
  return boxes;
}

/** 缩小时保住能读的字号，底框相应放大。grow 为 -1 / 0 / 1：朝左（上）、四周、朝右（下）放大。 */
function readable({ label, rect: r }, k, growX = 0, growY = 0) {
  const text = compactText(label), size = Math.max(LABEL_FONT, Math.min(r.h * 1.15, 9 / k)), w = textWidth(text, size, 600) + size, h = size * 1.5;
  return { text, size, rect: { x: r.x + (r.w - w) / 2 * (1 - growX), y: r.y + (r.h - h) / 2 * (1 - growY), w, h } };
}

const GROW = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
/** 逐个放大，朝不压住函数框、标题和别的标签的方向长；都不行时用 fallback。 */
function enlarge(scene, items, k, titles, fallback) {
  const rects = [...items.map((item) => item.rect), ...titles], taken = rectGrid(rects);
  const clear = (r, self) => !scene.nodesIn({ left: r.x, top: r.y, right: r.x + r.w, bottom: r.y + r.h }).length &&
    !taken.query(r.x, r.y, r.x + r.w, r.y + r.h).some((i) => i !== self && rectsOverlap(r, rects[i]));
  return items.map((item, i) => {
    const [gx, gy] = GROW.find((grow) => clear(readable(item, k, ...grow).rect, i)) || [];
    if (gx === undefined) return { item, ...fallback(item) };
    const big = readable(item, k, gx, gy);
    taken.insert(i, big.rect.x, big.rect.y, big.rect.x + big.rect.w, big.rect.y + big.rect.h);
    rects[i] = big.rect;
    return { item, ...big };
  });
}

/** 画出 labelBoxes 给出的标签。isSelected 判断哪些标签处于选中状态。 */
export function drawEdgeLabels(ctx, boxes, k, isSelected = null) {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  for (const { item: { edge, label }, text, size, rect } of boxes) {
    const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2 + size * 0.04;
    const selected = isSelected?.(`${edgeKey(edge)}#${label.id}`);
    if (label.border || selected) {
      ctx.beginPath();
      ctx.roundRect(rect.x, rect.y, rect.w, rect.h, 4);
      ctx.fillStyle = label.border ? '#FFFFFF' : THEME.bg;
      ctx.fill();
      ctx.strokeStyle = label.border || THEME.node.selected;
      ctx.lineWidth = label.border ? 1.5 : 1;
      ctx.stroke();
    }
    ctx.font = FONT_SPEC(size);
    if (!label.border && !selected) {
      // 无边框预设：只给文字垫一圈画布底色，保证压在线条上也看得清，但不画框
      ctx.lineWidth = size / 4;
      ctx.strokeStyle = hexToRgba(THEME.bg, 0.95);
      ctx.strokeText(text, cx, cy);
    }
    ctx.fillStyle = label.color || '#2C2C2A';
    ctx.fillText(text, cx, cy);
    if (selected) {
      const gap = 2.5 * Math.max(1, 0.5 / k);
      ctx.beginPath();
      ctx.roundRect(rect.x - gap, rect.y - gap, rect.w + gap * 2, rect.h + gap * 2, 6);
      ctx.lineWidth = 2.2 * pixel(k);
      ctx.strokeStyle = THEME.node.selected;
      ctx.stroke();
    }
  }
  ctx.lineJoin = 'miter';
}

/** 给新标签分配一个组内不冲突的 id */
function freshId(labels) {
  const used = new Set(labels.map((l) => l.id).filter(Boolean));
  let n = labels.length;
  let id = 'a' + n;
  while (used.has(id)) id = 'a' + ++n;
  return id;
}

/**
 * 按预设造一条新标签。
 * 结合点编号：给了 num 用 num（固定排序模式下面板让用户挑），
 * 没给则取当前画面最小未占用值（重排模式 / AI 自动路径）。
 */
export function makeLabel(preset, edge, { num } = {}) {
  const labels = edgeLabels(edge);
  const id = freshId(labels);
  if (preset === 'conn') {
    const used = (state.view?.edges || []).flatMap((e) => edgeLabels(e));
    const n = Number.isFinite(Number(num)) && Number(num) > 0
      ? Math.trunc(Number(num))
      : nextConnNumber(used.filter((l) => l !== null));
    return normalizeLabel({
      id,
      preset: 'conn',
      num: n,
      border: LABEL_PRESETS.conn.border,
      color: LABEL_PRESETS.conn.color,
    });
  }
  if (preset === 'call') {
    const order = (Number.isFinite(Number(num)) && Number(num) > 0 ? Math.trunc(Number(num)) : null) ||
      (edge?.from && state.view ? callOrderForEdge(state.view, edge) : null) ||
      (edge?.callNumbers?.length ? parseInt(edge.callNumbers[0], 10) : null) ||
      1;
    return normalizeLabel({
      id,
      preset: 'call',
      text: `${LABEL_PRESETS.call.text}${order}`,
      border: null,
      color: LABEL_PRESETS.call.color,
    });
  }
  if (preset === 'free') {
    return normalizeLabel({
      id,
      preset: 'free',
      text: t('label.freeDefault'),
      border: LABEL_PRESETS.free.border,
      color: LABEL_PRESETS.free.color,
    });
  }
  return normalizeLabel({
    id,
    preset: 'task',
    text: LABEL_PRESETS.task.text,
    border: LABEL_PRESETS.task.border,
    color: LABEL_PRESETS.task.color,
  });
}

/** 固定排序模式下新增结合点可选的编号：空缺号 + 下一个号 */
export function connChoices(view = state.view, edge = null) {
  const used = (view?.edges || [])
    .filter((e) => e !== edge)
    .flatMap((e) => edgeLabels(e))
    .filter(Boolean);
  return freeConnNumbers(used, 6);
}

/** 换预设：保留手动位置与说明；结合点重新分配编号（原编号不重复用） */
export function switchPreset(label, preset, edge) {
  if (!label) return null;
  const next = makeLabel(preset, edge);
  if (!next) return null;
  next.id = label.id; // 就地换型：id 不变，选中状态与面板定位都不丢
  next.dx = label.dx || 0;
  next.dy = label.dy || 0;
  if (label.note && preset !== 'call' && preset !== 'free') next.note = label.note;
  // 同预设来回切保留用户填的文字
  if (preset === 'task' && label.preset === 'task' && label.text) next.text = label.text;
  if (preset === 'call' && label.preset === 'call' && label.text) next.text = label.text;
  if (preset === 'free' && (label.preset === 'free' || label.preset === 'custom') && label.text) next.text = label.text;
  if (preset === 'conn' && label.preset === 'conn' && label.num) {
    next.num = label.num;
    next.text = CONN_PREFIX + label.num;
  }
  return next;
}

/**
 * 立即把整组标签挂到连线上（规整后写回 edge.labels），不发请求。
 * 面板 / 拖动先调它 + draw()，再调 persistLabels()，避免等一次往返才看到效果。
 */
export function applyLabels(edge, labels) {
  edge.labels = normalizeLabels(labels);
  edge.label = edge.labels[0] || null;
  edge._lbs = null;
  return edge.labels;
}

/** 落库：labels 为 null / 空组时服务端会删掉这个键（整组清除） */
export async function persistLabels(edge, projectId = state.view?.projectId) {
  if (!projectId) throw new Error(t('project.retryAfterSwitch'));
  const result = await api.overlay({ edgeKey: edgeKey(edge), data: { labels: edge.labels || null }, projectId });
  if (!result?.ok) throw new Error(result?.error === 'review-mode' ? t('timeline.blocked') : result?.error || t('label.failed'));
  return edge.labels || null;
}

/** 一步到位：先生效再落库 */
export async function saveLabels(edge, labels = edge.labels) {
  applyLabels(edge, labels);
  return persistLabels(edge);
}

/** 当前画面里全部结合点（重排与编号选择都要用） */
export function connEntries(view = state.view) {
  const out = [];
  for (const e of view?.edges || []) {
    for (const l of edgeLabels(e)) {
      if (l.preset === 'conn') out.push({ key: edgeKey(e), edge: e, id: l.id, num: l.num });
    }
  }
  return out;
}

/**
 * 删除一个结合点后按当前模式收尾：
 * renumber → 剩余结合点升序紧凑成 1..n（返回重排差异项，由调用方提交 /api/labels/renumber）
 * fixed → 什么都不动（编号保留，空位留给以后手动挑）
 */
export async function afterConnDelete(view = state.view) {
  const cfg = await api.labelConfig().catch(() => ({ mode: 'fixed' }));
  if (cfg.mode !== 'renumber') return [];
  const entries = connEntries(view)
    .map(({ key, id, num }) => ({ key, id, num }))
    .sort((a, b) => a.num - b.num);
  const changes = entries
    .map((x, i) => (x.num !== i + 1 ? { edgeKey: x.key, id: x.id, num: i + 1 } : null))
    .filter(Boolean);
  return changes;
}

/**
 * 拖动标签：把目标中心点夹在「线附近 + 不压节点」的合法范围里。
 * 返回是否真的移动了（放不下就不动，宁可跟手差一点也不要叠在函数框上）。
 */
export function dragLabelTo(edge, label, center) {
  if (!label) return false;
  if (label.auto) {
    const promoted = promoteAutoLabel(edge, label);
    if (promoted) {
      Object.assign(label, promoted);
      delete label.auto;
      if (state.selectedLabel === `${edgeKey(edge)}#auto`) {
        state.selectedLabel = `${edgeKey(edge)}#${promoted.id}`;
      }
    }
  }
  const anchor = labelAnchor(edge);
  if (!anchor) return false;
  const view = state.view;
  const others = [];
  for (const e of view.edges) {
    if (e === edge || !e._lbs) continue;
    for (const { rect } of e._lbs) others.push(rect);
  }
  for (const { id, rect } of edge._lbs || []) {
    if (id !== label.id) others.push(rect);
  }
  const c = clampLabelCenter(center, {
    size: labelSizeOf(label),
    pts: edge.points || [],
    nodes: view.nodes,
    others,
    maxDist: LABEL_MAX_DIST,
  });
  if (!c) return false;
  label.dx = Math.round(c.x - anchor.x);
  label.dy = Math.round(c.y - anchor.y);
  edge._lbs = null;
  return true;
}
