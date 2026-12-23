import { isDataEdge, svgEdgeStroke } from '../../web/lib/edge-flow.js';
/**
 * 服务端 SVG 导出：与 web/lib/svg.js 的画布样式保持一致。
 *
 * 为什么不直接复用 web/lib/svg.js：
 * 前端版本依赖 i18n / state / render 的运行时（updateGroups 等 DOM 前置条件），
 * 服务端没有这些。两边的绘制规则（容器→分组→连线→节点，颜色、圆角折线）
 * 必须手工同步——改样式时两个文件都要动，svg.js 顶部也有同样的提醒。
 *
 * 输入是 buildView 的返回值（含 x/y/w/h 坐标、groups、containers、路由折线），
 * 所以 MCP / HTTP 导出的图与界面上看到的是同一份布局。
 */
import { roundedPathD } from './routing.js';
import { frameTitle, isFurther } from './frames.js';
import { stepSvg } from './step-svg.js';
import { t } from '../../web/i18n.js';
import {
  deletedEdgeMarkSvg,
  displayEdgeLabels,
  placeEdgeLabels,
  labelObstacles,
  orderLabeledEdges,
  labelBoxSize,
  estimateTextWidth,
  labelSvg,
} from './labels.js';
import { canvasPeriodBadge, periodBadgeSvg, periodContainerStyle, periodSubtitle } from '../../web/lib/period-text.js';
import { createNamer } from '../../web/lib/short-name.js';
import { nodeTag, nodeTagSvg } from '../../web/lib/node-tag.js';

export function layoutExportEdgeLabels(view) {
  const placed = [];
  const labeled = [];
  for (const e of view.edges || []) {
    const rawLabels = e.labels?.length ? e.labels : e.label ? [e.label] : [];
    const labels = displayEdgeLabels(e, rawLabels, view);
    if (labels.length) labeled.push({ e, labels });
  }
  if (!labeled.length) return placed;
  const index = labelObstacles(view);
  for (const { e, labels } of orderLabeledEdges(labeled)) {
    const rects = placeEdgeLabels({
      items: labels.map(label => ({ label, size: labelBoxSize(label, estimateTextWidth) })),
      pts: e.points || [],
      edge: e,
      index,
    });
    labels.forEach((label, i) => {
      const rect = rects[i];
      if (!rect) return;
      index.placed.insertBox(rect);
      placed.push({ label, rect });
    });
  }
  return placed;
}

const COLORS = {
  added: '#D9303E',
  direct: '#2C2C2A',
  var: '#2C2C2A',
  macro: '#D85A30',
  fnptr: '#7F77DD',
  manual: '#639922',
  unknown: '#C9C7BE',
};

/** 函数框背景色：既存 / 変更 / 追加 / 削除（与 web/lib/state.js 的 CHANGE_FILL 一致） */
const CHANGE_FILL = {
  existing: '#CCFFCC',
  modified: '#FFFF99',
  added: '#FFCCFF',
  deleted: '#BFBFBF',
};

/** 只接受 #RRGGBB：标注里的自定义颜色会被浏览器直接打开，必须挡掉注入 */
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

export function exportNodeFill(node) {
  if (HEX_COLOR.test(node.color || '')) return node.color;
  return node.external ? '#FAFAF7' : CHANGE_FILL[node.change] || CHANGE_FILL.existing;
}

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const shortFile = (f) => {
  if (!f) return '';
  const parts = String(f).split(/[\\/]/);
  return parts.slice(-2).join('/');
};

/** 标题不超出自己的框，规则与画布相同；服务端没有 canvas，宽度按字数估算。 */
const namer = createNamer((c) => estimateTextWidth(c, 1));
function boxTitle(label, width, attrs) {
  const full = String(label), text = namer.fit(full, width / 13);
  return `<text ${attrs}>${text === full ? '' : `<title>${esc(full)}</title>`}${esc(text)}</text>`;
}

/** 与 i18n 的 node.external 对应；服务端不引入 i18n，写死中文 */
const EXTERNAL_LABEL = '外部符号';

/**
 * 生成整张视图的 SVG 文本。
 * @param {object} view buildView 的返回值（nodes / edges / groups / containers / width / height）
 * @param {object} [opts]
 * @param {string} [opts.title] 左上角标题（通常为工程名 / 入口函数），空则不画
 */
export function exportSvg(view, { title = '' } = {}) {
  const v = view || {};
  const pad = 24;

  // 实际内容范围（含手动布线 / 侧边车道），与前端导出同一套兜底
  let minX = 0;
  let minY = 0;
  let maxX = v.width || 480;
  let maxY = v.height || 260;
  for (const n of v.nodes || []) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.w);
    maxY = Math.max(maxY, n.y + n.h);
  }
  for (const e of v.edges || []) {
    for (const p of e.points || []) {
      minX = Math.min(minX, p[0]);
      minY = Math.min(minY, p[1]);
      maxX = Math.max(maxX, p[0]);
      maxY = Math.max(maxY, p[1]);
    }
  }
  // 连线标签：先算位置（与画布同一套规则，一线多条交替放两侧），再把它们计入画布范围
  const labelRects = layoutExportEdgeLabels(v);
  for (const { rect } of labelRects) {
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.w);
    maxY = Math.max(maxY, rect.y + rect.h);
  }
  const ox = minX - pad;
  const oy = minY - pad;
  const W = maxX - minX + pad * 2;
  const H = maxY - minY + pad * 2;

  const out = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="${ox} ${oy} ${W} ${H}" font-family="Segoe UI, Microsoft YaHei, sans-serif">`
  );
  out.push(`<rect x="${ox}" y="${oy}" width="${W}" height="${H}" fill="#F7F6F2"/>`);
  out.push('<defs>');
  for (const [k, c] of Object.entries(COLORS)) {
    out.push(
      `<marker id="mk-${k}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M2 1L8 5L2 9" fill="none" stroke="${c}" stroke-width="1.5" stroke-linecap="round"/></marker>`
    );
  }
  out.push('</defs>');

  if (title) {
    out.push(
      `<text x="${(ox + 4).toFixed(1)}" y="${(oy + 18).toFixed(1)}" font-size="14" font-weight="600" fill="#0C447C">${esc(title)}</text>`
    );
  }

  if (v.steps) {
    out.push(stepSvg(v, { say: t, measure: (text, size) => estimateTextWidth(text, size), inkOf: (e) => (e.change === 'added' ? COLORS.added : null),
      lookOf: (n) => ({ fill: exportNodeFill(n), border: '#3A3A36', dash: [5, 3] }) }));
    for (const { label, rect } of labelRects) out.push(labelSvg(label, rect));
    return [...out, '</svg>'].join('\n');
  }

  // 层次与画布一致：框底色 → 连线 → 标题 → 函数框 → 标签，线从标题下面穿过。
  const titles = [];
  if (v.containers) {
    // 浅的先画（外层容器垫底），与画布绘制顺序一致
    for (const c of [...v.containers].sort((a, b) => a.depth - b.depth)) {
      const style = periodContainerStyle(c.kind);
      const fill = style?.body || `rgba(230,241,251,${(0.16 + Math.min(0.1, c.depth * 0.04)).toFixed(2)})`;
      const stroke = style?.border || `rgba(107,163,224,${(0.55 + Math.min(0.25, c.depth * 0.08)).toFixed(2)})`;
      out.push(
        `<rect x="${c.x.toFixed(1)}" y="${c.y.toFixed(1)}" width="${c.w.toFixed(1)}" height="${c.h.toFixed(1)}" rx="14" fill="${fill}" stroke="${stroke}" stroke-width="1.4"${style?.dashed ? ' stroke-dasharray="7 5"' : ''}/>`
      );
      if (style) {
        const width = Math.min(c.w - 12, [...String(c.label)].length * 13 + 12);
        titles.push(`<rect x="${c.x + 6}" y="${c.y + 4}" width="${width}" height="19" rx="9.5" fill="${style.fill}" stroke="${stroke}"/>`);
      }
      titles.push(boxTitle(c.label, c.w - 24, `x="${(c.x + 12).toFixed(1)}" y="${(c.y + 18).toFixed(1)}" font-size="13" font-weight="600" fill="${style?.ink || '#0C447C'}"`));
    }
  }

  if (v.groups) {
    for (const g of v.groups) {
      out.push(
        `<rect x="${g.x.toFixed(1)}" y="${g.y.toFixed(1)}" width="${g.w.toFixed(1)}" height="${g.h.toFixed(1)}" rx="12" fill="rgba(230,241,251,0.45)" stroke="#B5D4F4" stroke-width="1.2"${isFurther(g) ? ' stroke-dasharray="7 5"' : ''}/>`
      );
      titles.push(boxTitle(frameTitle(g, '续'), g.w - 20, `x="${(g.x + 12).toFixed(1)}" y="${(g.y + 14).toFixed(1)}" font-size="13" font-weight="500" fill="#0C447C"`));
    }
  }

  for (const e of v.edges || []) {
    if (!Array.isArray(e.points) || e.points.length < 2) continue;
    const d = roundedPathD(e.points, 0);
    const style = e.change === 'added' ? 'added' : isDataEdge(e) ? 'var' : 'direct';
    const c = COLORS[style];
    out.push(svgEdgeStroke(e, esc(d), c, 1.3, `mk-${style}`, `data-from="${esc(e.from)}" data-to="${esc(e.to)}"`));
    if (e.change === 'deleted') out.push(deletedEdgeMarkSvg(e.points, c));
  }

  out.push(...titles);
  // 与画布相同：函数名不超出自己的框，放不下时取一段认得出的词，完整名称留在悬停提示里。
  const names = namer.plan((v.nodes || []).map((n) => ({ name: String(n.displayName || n.name || n.id), scope: String(n.group || '').split('/').slice(0, -1).join('/'), width: (n.w - 14) / 12.5 })));
  for (const [index, n] of (v.nodes || []).entries()) {
    const period = periodSubtitle(n), name = String(n.displayName || n.name || n.id);
    out.push(`<g data-id="${esc(n.id)}">`);
    const fill = exportNodeFill(n);
    out.push(
      `<rect x="${n.x.toFixed(1)}" y="${n.y.toFixed(1)}" width="${n.w}" height="${n.h}" rx="${n.kind === 'var' ? 3 : 8}" fill="${esc(fill)}" stroke="#3A3A36" stroke-width="1"${n.kind === 'var' ? '' : ' stroke-dasharray="5 3"'}/>`
    );
    out.push(
      `<text x="${(n.x + n.w / 2).toFixed(1)}" y="${(n.y + n.h / 2 - 7).toFixed(1)}" text-anchor="middle" dominant-baseline="middle" font-size="12.5" font-weight="500" fill="#2C2C2A">${name === names[index][0] ? '' : `<title>${esc(name)}</title>`}${esc(names[index][0])}</text>`
    );
    const subtitle = period || (n.external
      ? EXTERNAL_LABEL
      : n.manual
      ? (n.kind === 'var' ? (n.typeText || '手工变量') : '手工函数')
      : n.kind === 'var'
      ? (n.typeText || '变量')
      : `${shortFile(n.file)}:${n.line}`);
    out.push(
      `<text x="${(n.x + n.w / 2).toFixed(1)}" y="${(n.y + n.h / 2 + 10).toFixed(1)}" text-anchor="middle" dominant-baseline="middle" ${period ? 'font-size="11" font-weight="600" fill="#124B71"' : 'font-size="10.5" fill="#888780"'}>${esc(subtitle)}</text>`
    );
    const badge = !v.comparison && !period && canvasPeriodBadge(n);
    if (badge) out.push(periodBadgeSvg(n, badge, esc));
    if (!subtitle.includes(nodeTag(n))) out.push(nodeTagSvg(n, esc, estimateTextWidth));
    out.push('</g>');
  }
  for (const { label, rect } of labelRects) out.push(labelSvg(label, rect));

  out.push('</svg>');
  return out.join('\n');
}
