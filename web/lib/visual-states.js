/**
 * 画布状态样式：一张表管住全部强调效果（无 DOM 依赖）。
 *
 * 原则
 *   1. 函数框本体只表达事实：底色=变更分类，圆角/直角=函数/变量，竖条=TASK 入口。任何状态都不改这些。
 *   2. 状态画在本体之外：外框说明「多重要」，左上角标记说明「是什么关系」。去掉颜色只看灰度图也能分清。
 *   3. 有焦点时整张底图统一退淡，相关对象按原样重画在上面；无关标签不画。
 *   4. 只有方向相反的线共用干线时才加角色色外沿，「新增」保留红色，数据流保留虚线，「删除」保留中央 X；方向由箭头表示。
 *
 * 状态          | 外框（屏幕 px）            | 左上角标记 | 连线                      | 背景
 * --------------|----------------------------|------------|---------------------------|------
 * 普通          | 无                         | 无         | 细线                      | 原样
 * 悬停          | 1.6 实线 + 浅晕            | 无         | 2.2                       | 原样
 * 选中          | 3.2 粗框 + 白缝 + 晕（唯一）| 名牌：名称 ↑n ↓n | —                   | 退淡
 * 调用方        | 2 实线 玫红                | ↑          | 2.2，箭头指向选中         | 退淡
 * 被调用        | 2 实线 蓝                  | ↓          | 2.2，箭头离开选中         | 退淡
 * 互相          | 2 实线 青                  | ↕          | 按各条线的方向            | 退淡
 * 方向不明      | 2 实线 灰                  | •          | 2.2                        | 退淡
 * 连线两端      | 2.4 实线 深色              | 起 ○ 终 ▸  | 3.2 深色 + 留白边         | 退淡
 * 多选          | 2.4 实线 深色              | ✓          | 两端都选中的线 2.2 深色   | 退淡
 * 两点追踪      | 2.4 实线 深色，途经 1.6    | 1 / 2      | 路径色外沿，单向路径带流动 | 退淡
 * AI 强调       | 2.4 实线 紫 + 宽晕（荧光笔）| 序号或 AI | 原线 + 6px 紫色荧光带     | 分步/聚光时退淡
 *   同时有别的状态 | 原外框外再加紫圈和宽晕  | 关系标记旁加 AI 或序号 | 同上       | 同那个状态
 * 刚加入        | 2 实线 天蓝 + 一次扩散     | 右上 NEW   | 天蓝荧光带                | 原样
 * 可拖动        | 选中框外再加一圈流动虚线   | 同选中     | 选中线上出现方/圆手柄     | 退淡
 * 连线落点      | 2.6 实线 绿 + 浅晕         | +          | 绿色虚线预览              | 原样
 * 选中的文件框  | 2.4 实线 深色，标题反白    | —          | —                         | 原样
 * 无关          | —                          | —          | 随底图退淡，标签隐藏      | —
 *
 * 调用方和被调用的线走在同一段上时，两种颜色错开并排画，箭头也不重叠，谁也不盖住谁。
 *
 * 流动只用于单条选中线、关系很少的函数（见 FLOW_LIMIT）、鼠标指着的那条关系，以及用户主动播放的路径；
 * 系统开启「减少动态效果」时全部静止。
 */
export const CALLER_COLOR = '#9D3673';
export const CALLEE_COLOR = '#185FA5';
// 互相调用用青色：原来的紫色和 AI 强调撞色，色弱用户还会把它看成被调用的蓝色。
export const BIDIR_COLOR = '#0F766E';
export const NEUTRAL_COLOR = '#6B6A64';
export const AI_COLOR = '#7C3AED';
export const RECENT_COLOR = '#0284C7';

/** ink 为 'selected' / 'hover' / 'manual' 时取当前主题色。rank 大的盖过小的。 */
export const NODE_STATES = {
  hover: { rank: 1, ring: 1.6, halo: 5, ink: 'hover' },
  recent: { rank: 2, ring: 2, halo: 0, ink: RECENT_COLOR },
  ai: { rank: 3, ring: 2.4, halo: 7, ink: AI_COLOR, mark: 'text', text: 'AI' },
  onpath: { rank: 4, ring: 1.6, halo: 0, ink: 'selected' },
  neutral: { rank: 5, ring: 2, halo: 0, ink: NEUTRAL_COLOR, mark: 'dot' },
  callee: { rank: 5, ring: 2, halo: 0, ink: CALLEE_COLOR, mark: 'down' },
  caller: { rank: 5, ring: 2, halo: 0, ink: CALLER_COLOR, mark: 'up' },
  both: { rank: 5, ring: 2, halo: 0, ink: BIDIR_COLOR, mark: 'updown' },
  from: { rank: 6, ring: 2.4, halo: 0, ink: 'selected', mark: 'ring' },
  to: { rank: 6, ring: 2.4, halo: 0, ink: 'selected', mark: 'play' },
  endpoint: { rank: 6, ring: 2.4, halo: 0, ink: 'selected', mark: 'updown' },
  multi: { rank: 7, ring: 2.4, halo: 0, ink: 'selected', mark: 'check' },
  pair: { rank: 8, ring: 2.4, halo: 0, ink: 'selected', mark: 'text' },
  selected: { rank: 9, ring: 3.2, halo: 8, ink: 'selected', gap: 2, plate: true },
  drop: { rank: 10, ring: 2.6, halo: 6, ink: 'manual', mark: 'plus' },
};

export const EDGE_STATES = {
  /** 图例上只看这一种线：样子不变，别的线退淡 */
  kept: { rank: 0, width: 0 },
  hover: { rank: 1, width: 2.2 },
  recent: { rank: 2, width: 0, band: RECENT_COLOR },
  ai: { rank: 3, width: 0, band: AI_COLOR },
  multi: { rank: 4, width: 2.2 },
  relation: { rank: 5, width: 2.2 },
  trace: { rank: 6, width: 2.4 },
  selected: { rank: 7, width: 3.2, casing: 2 },
};

/**
 * 底图退淡的程度：线和框淡得多，函数框与标题仍要读得出来，用来保持方位感。
 * over 取 0.55 时，函数名和它的框的对比度约 3.2:1；原来的 0.42 只有 2.4:1，看上去像被移走或停用了。
 */
export const DIM = { under: 0.32, over: 0.55 };

/** 关系不超过这么多条时，选中函数后沿线流动；再多就只流动鼠标指着的那条。 */
export const FLOW_LIMIT = 3;

/** 屏幕上的 1px 折合多少世界单位；放大到 100% 以上时随画面一起变粗。 */
export const pixel = (k) => Math.max(1, 1 / k);

/** 普通连线与箭头：随画面一起变细。整图预览里线最密，保最低宽度只会让成束的线糊成黑条。 */
export const BASE_LINE = 1.4;
export const BASE_ARROW = 6;
/** 强调线的箭头不能长过入框前的短引线。 */
export const focusArrow = (k, width) => Math.min(20, (4.6 + width * 1.5) * pixel(k));

/** 缩放分级：文字读不出来就不画，避免缩小后满屏灰噪声。 */
export const LOD = {
  name: 0.2, // 函数名
  subtitle: 0.62, // 文件:行号
  label: 0.5, // 连线标签全文；更小时相关标签只画序号
};

/** 左上角标记的半径（世界单位）。框很小时跟着缩小，不把名称全部盖住。 */
export function markRadius(node, k) {
  return Math.max(4, Math.min(7, node.h * k * 0.32)) * pixel(k);
}
