import { CHANGE_FILL, EDGE_COLORS, NODE_BORDER, EXTERNAL_FILL, isHexColor } from './graph-colors.js';
import { CALLER_COLOR, CALLEE_COLOR, BIDIR_COLOR } from './visual-states.js';
import { normalizeMode } from './layout-mode.js';
import { shortFile } from './variant-text.js';

/**
 * 全局状态与常量：画布 DOM 引用、视图状态、配色、小工具函数
 * 所有模块共享同一个 state / cam 对象（引用可变，不做整体替换）
 */
const els = {
  cv: document.getElementById('cv'),
  ctx: document.getElementById('cv').getContext('2d'),
  search: document.getElementById('search'),
  resetLayout: document.getElementById('resetLayout'),
  parserSelect: document.getElementById('parserSelect'),
  stats: document.getElementById('stats'),
  results: document.getElementById('results'),
  detail: document.getElementById('detail'),
  edges: document.getElementById('edges'),
  rootName: document.getElementById('rootName'),
  tooltip: document.getElementById('tooltip'),
  ctxMenu: document.getElementById('ctxMenu'),
  vars: document.getElementById('vars'),
  secDetail: document.getElementById('secDetail'),
  secEdges: document.getElementById('secEdges'),
  secVars: document.getElementById('secVars'),
  secLabel: document.getElementById('secLabel'),
  labelPanel: document.getElementById('labelPanel'),
};

const state = {
  view: null,
  /** 当前入口函数（多选时是第一个） */
  root: null,
  /** 当前所有入口函数（文件树多选时会有多个） */
  roots: [],
  /** 右键按函数添加的局部查找范围，独立于顶部默认层数。 */
  expansions: [],
  /** 上面的范围里当前代码找不到的函数和变量。它们仍留在范围里，换回分支就会重新出现。 */
  missing: [],
  /** 新添加函数的调用关系查找层数，不改动已有画布范围。 */
  addDepths: { up: 1, down: 1 },
  /** 右侧变量面板的范围：{ kind:'file'|'dir', id, of }。of 为带出它的函数；没有 of 才是用户点选了这个框 */
  ctxBox: null,
  /** 手动勾选要显示在图里的全局变量 id */
  vars: new Set(),
  /** 手动取消勾选（即使视图里有函数引用它也不显示） */
  hiddenVars: new Set(),
  omitted: [],
  memberIds: undefined,
  /** 互斥的车型目录与当前选择（/api/variants），没有变体时 dimensions 为空 */
  variants: null,
  /** 时间轴回看：0 表示看当前状态，>0 表示看这个事件之后的历史状态 */
  at: 0,
  /** 当前绑定的书签：{ id, name, revision, baseFingerprint }，未绑定为 null */
  activeBookmark: null,
  /** 画布上是哪一份画布：{ id, from, created, browsed, orphan, left }，见 drafts.js 的 installCanvas */
  canvas: { id: null },
  selected: null,
  /** 选中函数上按下的那句话：{ id, kind: 'in'|'out'|'data'|'writers'|'readers' }，画布只标出这一种关系 */
  ask: null,
  /** 图例上按下的线型：'call' 只看函数调用，'data' 只看数据流向 */
  lines: null,
  hover: null,
  /** 鼠标指着的连线（共线时有多条）；没有点选时加粗，选中函数时只突出这条关系。 */
  hoverEdges: null,
  /** 右侧详情面板悬停某条调用/变量关系时高亮画布对应连线：{ peerId, dir } */
  hoverRelation: null,
  down: 1,
  up: 1,
  group: true,
  groupMode: 'file',
  selectedEdge: null,
  /** 选中的连线标签（存连线 key，与 selectedEdge 并存：标签属于连线） */
  selectedLabel: null,
  /** Ctrl+A 选择同类型、同样式的组件，保存匹配的节点 / 连线 / 标签集合。 */
  multiSelection: null,
  /** Ctrl 点选的两个端点及当前画布的连线路径，不写入工程模型。 */
  pairFlow: null,
  /** 双击后才允许移动节点、层级或调整连线；普通单击不解锁。 */
  moveTarget: null,
  dragSeg: null,
  dragEnd: null,
  dragNode: null,
  dragNodeGuides: [],
  dragBox: null,
  resizeBox: null,
  dragLabel: null,
  dragStart: null,
  dragMoved: false,
  panning: false,
  /** 本次拖拽是否已经产生位移（用于区分「点击」和「拖动」） */
  panMoved: false,
  /** 平移时上一次 pointer 的客户端坐标 { x, y }（clientX/clientY） */
  last: null,
  linkFrom: null,
  linkPos: null,
  linkMode: null,
  /** 点击标题后的短暂高亮：{ box, until, dur } */
  flash: null,
  /** 本次新加入的节点和连线，呼吸提示到期后自动清除。 */
  recent: null,
  /** AI 叠加层高亮/漫游与双向悬停状态（纯只读视觉层，不修改用户选区） */
  aiOverlay: null,
  presentation: null,
  aiHover: null,
};

const cam = { x: 0, y: 0, k: 1 };

/**
 * 主题色：样式设置面板（appearance.js）直接改这里的值，改完 draw() 即生效。
 * 画布 render.js、图例、SVG 导出、离线导出全部读这一份，保证所见即所得。
 * 新增可调颜色时：这里加默认值 + appearance.js 的 SECTIONS 加一行。
 */
export const THEME = {
  /** 画布背景（body 背景 + 导出底色） */
  bg: '#F7F6F2',
  edge: {
    call: EDGE_COLORS.direct, // 函数调用
    fnptr: '#7F77DD', // 函数指针调用
    var: EDGE_COLORS.var, // 变量访问
    added: EDGE_COLORS.added, // 新增边
    manual: '#639922', // 手动连线预览
    selPulse: true, // 选中线柔光呼吸（样式面板可关）
  },
  node: {
    border: NODE_BORDER, // 函数框描边
    varBorder: NODE_BORDER, // 变量框描边
    externalBorder: '#D3D1C7', // 外部符号描边
    external: EXTERNAL_FILL, // 外部符号底色
    selected: '#0B2E6B', // 选中外框；要比各角色色都深，灰度下也最显眼
    hover: '#378ADD', // 悬停高亮
    fnDash: true, // 函数框虚线（关 = 实线）
    varDash: false, // 变量框虚线（开 = 虚线）
    tintFill: false, // 节点柔色卡片背景
  },
  canvas: {
    gridDots: true, // 画布点阵网格
  },
  /** 变更分类底色：既存 / 变更 / 追加 / 删除（画布右键分类菜单与图例同源） */
  fill: { ...CHANGE_FILL },
  /** 分组容器 / 手动分组框的底色与描边（画布按深度加透明度） */
  container: {
    fill: '#E6F1FB',
    stroke: '#6BA3E0',
  },
};

/** #RRGGBB → rgba(r,g,b,a)（容器按深度叠透明度用，带轻量缓存避免每帧重复解析） */
const rgbaCache = new Map();
export function hexToRgba(hex, a) {
  const key = `${hex}|${a}`;
  let cached = rgbaCache.get(key);
  if (cached !== undefined) return cached;
  if (rgbaCache.size > 256) rgbaCache.clear();
  const n = parseInt(hex.slice(1), 16);
  cached = `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  rgbaCache.set(key, cached);
  return cached;
}

/** THEME 里的图例小色块与页面背景，改主题后同步一次 */
function syncThemeSideEffects() {
  const style = document.body.style;
  style.background = THEME.bg;
  for (const [key, color] of Object.entries(THEME.fill)) style.setProperty('--cg-fill-' + key, color);
  style.setProperty('--cg-call', THEME.edge.call);
  style.setProperty('--cg-caller', CALLER_COLOR);
  style.setProperty('--cg-callee', CALLEE_COLOR);
  style.setProperty('--cg-both', BIDIR_COLOR);
  const chip = (id, c) => {
    const el = document.getElementById(id);
    if (el) el.style.borderTopColor = c;
  };
  chip('lg-call', THEME.edge.call);
  chip('lg-var', THEME.edge.var);
  chip('lg-added', THEME.edge.added);
  // 删除边沿用调用色、中央带 X：图例里画的是 SVG，所以走 color 而不是 border
  const delChip = document.getElementById('lg-del');
  if (delChip) delChip.style.color = THEME.edge.call;
  document.querySelector('main')?.classList.toggle('no-grid', !THEME.canvas?.gridDots);
}

/** 设置单个颜色（'fill.existing' 这类路径）。非法值拒绝，返回是否成功 */
export function setThemeColor(path, value) {
  if (!isHexColor(value)) return false;
  const keys = path.split('.');
  let obj = THEME;
  for (let i = 0; i < keys.length - 1; i++) {
    obj = obj[keys[i]];
    if (!obj || typeof obj !== 'object') return false;
  }
  const last = keys[keys.length - 1];
  if (typeof obj[last] !== 'string') return false;
  obj[last] = value.toLowerCase();
  syncThemeSideEffects();
  return true;
}

/** 设置布尔型主题项（框/线的虚实开关）。类型不符拒绝，返回是否成功 */
export function setThemeFlag(path, value) {
  const keys = path.split('.');
  let obj = THEME;
  for (let i = 0; i < keys.length - 1; i++) {
    obj = obj[keys[i]];
    if (!obj || typeof obj !== 'object') return false;
  }
  const last = keys[keys.length - 1];
  if (typeof obj[last] !== 'boolean' || typeof value !== 'boolean') return false;
  obj[last] = value;
  syncThemeSideEffects();
  return true;
}

/** 批量应用（启动恢复 / 离线快照）：颜色与布尔开关各走各的校验，缺项保持默认 */
export function applyTheme(saved = {}, prefix = '') {
  for (const [key, value] of Object.entries(saved || {})) {
    const path = prefix + key;
    if (value && typeof value === 'object') applyTheme(value, path + '.');
    else if (typeof value === 'boolean') setThemeFlag(path, value);
    else setThemeColor(path, value);
  }
}

if (document.body?.style?.setProperty) syncThemeSideEffects();

const FONT = '-apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// 基于视图对象的节点索引缓存，避免高频点击与面板渲染重复线性扫描 nodes 数组
const nodeIndexCache = new WeakMap();
function getNodeIndex(view) {
  const nodes = view.nodes;
  if (!Array.isArray(nodes) || !nodes.length) return null;
  const len = nodes.length;
  const first = nodes[0];
  const last = nodes[len - 1];
  const cached = nodeIndexCache.get(view);
  if (cached && cached.nodes === nodes && cached.len === len && cached.first === first && cached.last === last) {
    return cached.map;
  }
  const map = new Map();
  // 保持与 Array.prototype.find 一致：重复 id 时保留最先出现的节点
  for (let i = 0; i < len; i++) {
    const n = nodes[i];
    if (n && !map.has(n.id)) map.set(n.id, n);
  }
  nodeIndexCache.set(view, { nodes, len, first, last, map });
  return map;
}

const nodeById = (id) => {
  const v = state.view;
  if (!v || !id) return null;
  const map = getNodeIndex(v);
  if (map) {
    const hit = map.get(id);
    if (hit) return hit;
  }
  // 兜底：若数组被原地替换中间元素，find 保持 100% 语义一致并回填索引
  const found = v.nodes?.find((n) => n.id === id) || null;
  if (found && map) map.set(id, found);
  return found;
};

const edgeKey = (e) => `${e.from}->${e.to}:${e.line}`;
const currentViewScope = () => ({
  ...(state.view?.keepPositions && !state.view.comparison ? {
    positions: state.view.savedPositions ?? [
      ...state.view.nodes.map(n => [n.id, n.x, n.y]), ...(state.view.missingPositions || []),
    ].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  } : {}),
  roots: [...state.roots],
  up: state.up,
  down: state.down,
  group: state.group,
  groupMode: state.groupMode,
  vars: [...state.vars],
  hiddenVars: [...state.hiddenVars],
  omitted: [...state.omitted],
  ...(state.memberIds && { memberIds: [...state.memberIds] }),
  expansions: state.expansions || [],
});

/** 画布上有东西可存：入口、直接加入的函数或单独放上去的变量，任一种都算。 */
const hasContent = ({ roots, expansions, vars } = currentViewScope()) => roots.length + expansions.length + vars.length > 0;

const sortUnique = (arr) => [...new Set((Array.isArray(arr) ? arr : []).filter((v) => typeof v === 'string' && v))].sort();

const scopeFingerprint = (scope = {}) => {
  const s = scope && typeof scope === 'object' ? scope : {};
  const gm = normalizeMode(s.groupMode, s.group);
  const exps = [...(Array.isArray(s.expansions) ? s.expansions : [])]
    .filter((e) => e && typeof e.root === 'string' && e.root)
    .map((e) => ({ root: e.root, up: Number(e.up) || 0, down: Number(e.down) || 0,
      ...(Array.isArray(e.taskTargets) && { taskTargets: sortUnique(e.taskTargets) }) }))
    .sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
  return JSON.stringify({
    roots: sortUnique(s.roots),
    up: Math.max(0, Number(s.up) || 0),
    down: Math.max(0, Number(s.down) || 0),
    groupMode: gm,
    vars: sortUnique(s.vars),
    hiddenVars: sortUnique(s.hiddenVars),
    ...(s.omitted?.length && { omitted: sortUnique(s.omitted) }),
    ...(s.memberIds && { memberIds: sortUnique(s.memberIds) }),
    expansions: exps,
    ...(s.positions?.length && { positions: s.positions }),
  });
};

/** 书签对应的画布绑定。baseFingerprint 是保存过的范围，画布和它不同就是有未保存改动。 */
const bindingFor = (b) => (b?.id
  ? { id: b.id, name: b.name, revision: b.revision || 1, baseFingerprint: scopeFingerprint(b) }
  : null);

const differsFromBookmark = (scope) => {
  const saved = state.activeBookmark?.baseFingerprint;
  return !!saved && scopeFingerprint(scope) !== saved;
};

/** 回看时画布是历史，不是对书签的改动。 */
const isBookmarkDirty = () => !state.at && differsFromBookmark(currentViewScope());

/**
 * 离开后会丢东西的画布：和书签保存的范围不同，或还没起名。移空的画布没有东西可留，
 * 点一下就能重开的（仅看此函数、单独打开文件）没改过也不算。
 */
const isUnsaved = (scope) => hasContent(scope) && (state.activeBookmark ? differsFromBookmark(scope)
  : !(state.canvas.browsed && state.canvas.created === scopeFingerprint(scope)));

export {
  els,
  state,
  cam,
  FONT,
  shortFile,
  esc,
  nodeById,
  edgeKey,
  currentViewScope,
  hasContent,
  scopeFingerprint,
  bindingFor,
  isUnsaved,
  isBookmarkDirty,
};
