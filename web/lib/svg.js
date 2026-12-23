import { buildRoundedSvgPath, isDataEdge, svgEdgeStroke, edgeStyle, evidenceColors } from './edge-flow.js';
/**
 * 导出：SVG 构建与下载
 * 注意：这里的样式与 render.js 是两套实现，改动样式时两边都要动
 */
import { t } from '../i18n.js';
import { state, els, FONT, THEME, hexToRgba, esc } from './state.js';
import { nodeSubtitle } from './variant-text.js';
import { labelLayout } from './edge-labels.js';
import { sceneOf } from './scene-index.js';
import { canvasPeriodBadge, periodBadgeSvg, periodContainerStyle, periodSubtitle } from './period-text.js';
import { deletedEdgeMarkSvg, labelSvg } from '/core/labels.js';
import { frameTitle, isFurther } from '/core/frames.js';
import { fitText, namePlan, nodeName, stepInk, stepLook, textWidth } from './paint.js';
import { stepSvg } from '/core/step-svg.js';
import { nodeTag, nodeTagSvg } from './node-tag.js';

/** 只接受 #RRGGBB：n.color 可经 /api/overlay 落库，导出的 SVG 会被浏览器直接打开 */
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function softTintFill(hex) {
  if (!HEX_COLOR.test(hex || '')) return hex;
  const n = parseInt(hex.slice(1), 16);
  const r = Math.round(((n >> 16) & 255) * 0.42 + 255 * 0.58);
  const g = Math.round(((n >> 8) & 255) * 0.42 + 255 * 0.58);
  const b = Math.round((n & 255) * 0.42 + 255 * 0.58);
  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1).toUpperCase()}`;
}

function buildSVG() {
  const v = state.view;
  const labels = labelLayout(v), names = namePlan(sceneOf(v), 1);
  const pad = 24;

  // 实际内容范围（含手动布线 / 侧边车道）
  let minX = 0;
  let minY = 0;
  let maxX = v.width;
  let maxY = v.height;
  for (const n of [...v.nodes, ...(v.groups || []), ...(v.containers || []), ...labels.map((l) => l.rect)]) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.w);
    maxY = Math.max(maxY, n.y + n.h);
  }
  // 与画布一样，标题不超出自己的框：放不下时省略中间，完整名称留在悬停提示里。
  const boxTitle = (label, width, weight, attrs) => {
    const full = String(label), text = fitText(full, 12, width, weight);
    return `<text ${attrs} dominant-baseline="middle" font-size="12" font-weight="${weight}">${text === full ? '' : `<title>${esc(full)}</title>`}${esc(text)}</text>`;
  };
  for (const e of v.edges) {
    for (const p of e.points || []) {
      minX = Math.min(minX, p[0]);
      minY = Math.min(minY, p[1]);
      maxX = Math.max(maxX, p[0]);
      maxY = Math.max(maxY, p[1]);
    }
  }
  const ox = minX - pad;
  const oy = minY - pad;
  const W = maxX - minX + pad * 2;
  const H = maxY - minY + pad * 2;

  const out = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="${ox} ${oy} ${W} ${H}" font-family="${esc(FONT)}">`
  );
  out.push(`<rect x="${ox}" y="${oy}" width="${W}" height="${H}" fill="${THEME.bg}"/>`);
  out.push('<defs>');
  // 与画布一致：箭头跟随调用、变量访问和新增边的颜色。
  for (const [name, c] of [
    ['dark', THEME.edge.call],
    ['var', THEME.edge.var],
    ['red', THEME.edge.added], ...Object.entries(evidenceColors),
  ]) {
    out.push(
      `<marker id="mk-${name}" viewBox="-6 -3.3 6 6.6" refX="0" refY="0" markerWidth="6" markerHeight="6.6" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M0 0L-6 3.3L-6 -3.3Z" fill="${c}"/></marker>`
    );
  }
  out.push('</defs>');

  if (v.steps) {
    out.push(stepSvg(v, { say: t, measure: textWidth, inkOf: stepInk, lookOf: stepLook }));
    for (const { label, rect } of labels) out.push(labelSvg(label, rect, THEME.bg));
    return [...out, '</svg>'].join('\n');
  }

  // 层次与画布一致：框底色 → 连线 → 标题 → 函数框 → 标签，线从标题下面穿过。
  const titles = [];
  if (v.containers) {
    // 浅的先画（外层容器垫底），与画布绘制顺序一致
    for (const c of [...v.containers].sort((a, b) => a.depth - b.depth)) {
      const style = periodContainerStyle(c.kind);
      out.push(
        `<rect x="${c.x.toFixed(1)}" y="${c.y.toFixed(1)}" width="${c.w.toFixed(1)}" height="${c.h.toFixed(1)}" rx="14" fill="${style?.body || hexToRgba(THEME.container.fill, 0.16 + Math.min(0.1, c.depth * 0.04))}" stroke="${style?.border || hexToRgba(THEME.container.stroke, 0.55 + Math.min(0.25, c.depth * 0.08))}" stroke-width="1.4"${style?.dashed ? ' stroke-dasharray="7 5"' : ''}/>`
      );
      const fs = 12, bh = fs * 1.4, width = c.w - 12 - fs;
      const tw = textWidth(fitText(String(c.label), fs, width, 600), fs, 600);
      titles.push(`<rect x="${c.x + 6}" y="${c.y + 4}" width="${tw + fs}" height="${bh}" rx="${bh / 2}" fill="${THEME.bg}"/><rect x="${c.x + 6}" y="${c.y + 4}" width="${tw + fs}" height="${bh}" rx="${bh / 2}" fill="${style?.fill || hexToRgba(THEME.container.stroke, 0.32)}" stroke="${style?.border || hexToRgba(THEME.container.stroke, 0.55)}"/>`);
      titles.push(boxTitle(c.label, width, 600, `x="${c.x + 6 + fs * 0.5}" y="${c.y + 4 + bh / 2 + 0.5}" fill="${style?.ink || '#0C447C'}"`));
    }
  }

  if (v.groups) {
    for (const [index, g] of v.groups.entries()) {
      out.push(
        `<rect x="${g.x.toFixed(1)}" y="${g.y.toFixed(1)}" width="${g.w.toFixed(1)}" height="${g.h.toFixed(1)}" rx="12" fill="${hexToRgba(THEME.container.fill, 0.45)}" stroke="${hexToRgba(THEME.container.stroke, 0.6)}" stroke-width="1.2"${isFurther(g) ? ' stroke-dasharray="7 5"' : ''}/>`
      );
      titles.push(
        `<clipPath id="group-${index}"><rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="12"/></clipPath><rect x="${g.x}" y="${g.y}" width="${g.w}" height="26" fill="${hexToRgba(THEME.container.stroke, 0.5)}" clip-path="url(#group-${index})"/>`
      );
      titles.push(boxTitle(frameTitle(g, t('frame.further')), g.w - 20, 500, `x="${(g.x + 12).toFixed(1)}" y="${(g.y + 14).toFixed(1)}" fill="#0C447C"`));
    }
  }

  for (let i = 0; i < v.edges.length; i++) {
    const e = v.edges[i];
    const d = buildRoundedSvgPath(e.points || [], 0);
    const style = edgeStyle(e);
    const c = evidenceColors[style] || (style === 'added' ? THEME.edge.added : isDataEdge(e) ? THEME.edge.var : THEME.edge.call);
    const mk = 'mk-' + ({ added: 'red', direct: 'dark' }[style] || style);
    out.push(svgEdgeStroke(e, esc(d), c, 1.4, mk, `data-ei="${i}" data-from="${esc(e.from)}" data-to="${esc(e.to)}"`));
    if (e.change === 'deleted') out.push(deletedEdgeMarkSvg(e.points, c));
  }

  out.push(...titles);
  for (const n of v.nodes) {
    const isVar = n.kind === 'var';
    const rx = isVar ? 3 : 8;
    out.push(`<g data-id="${esc(n.id)}">`);
    // 与画布保持一致：按变更分类上色，变量实线框、函数虚线框。
    const custom = HEX_COLOR.test(n.color || '') ? n.color : '';
    const baseFill = n.external ? THEME.node.external : THEME.fill[n.change] || THEME.fill.existing;
    const fill = custom || (THEME.node.tintFill && !n.external ? softTintFill(baseFill) : baseFill);
    out.push(
      `<rect x="${n.x.toFixed(1)}" y="${n.y.toFixed(1)}" width="${n.w}" height="${n.h}" rx="${rx}" fill="${esc(fill)}" stroke="${n.external ? THEME.node.externalBorder : isVar ? THEME.node.varBorder : THEME.node.border}" stroke-width="1"${(isVar ? THEME.node.varDash : THEME.node.fnDash) ? ' stroke-dasharray="5 3"' : ''}/>`
    );
    if (n.note) {
      out.push(`<circle cx="${(n.x + 8).toFixed(1)}" cy="${(n.y + 8).toFixed(1)}" r="3.2" fill="#EF9F27"/>`);
    }
    // 副标题与画布一致，优先显示周期。
    const label = names.get(n).lines.join(''), full = names.get(n).full;
    const period = periodSubtitle(n);
    const sub = n.external
      ? t('node.external')
      : n.manual
      ? (isVar ? n.typeText || t('node.manualVar') : t('node.manualFn'))
      : isVar
      ? n.typeText || t('node.variable')
      : nodeSubtitle(n);
    out.push(
      `<text x="${(n.x + n.w / 2).toFixed(1)}" y="${(n.y + n.h / 2 - 8).toFixed(1)}" text-anchor="middle" dominant-baseline="middle" font-size="12.5" font-weight="500" fill="#2C2C2A">${full ? '' : `<title>${esc(nodeName(n))}</title>`}${esc(label)}</text>`
    );
    out.push(
      `<text x="${(n.x + n.w / 2).toFixed(1)}" y="${(n.y + n.h / 2 + 10).toFixed(1)}" text-anchor="middle" dominant-baseline="middle" ${period ? 'font-size="11" font-weight="600" fill="#124B71"' : 'font-size="10.5" fill="#888780"'}>${esc(period ? nodeSubtitle(n, period) : sub)}</text>`
    );
    const badge = !v.comparison && !period && canvasPeriodBadge(n);
    if (badge) out.push(periodBadgeSvg(n, badge, esc, (text, size) => {
      els.ctx.save();
      els.ctx.font = `600 ${size}px ${FONT}`;
      const width = els.ctx.measureText(text).width;
      els.ctx.restore();
      return width;
    }));
    if (!(period || sub).includes(nodeTag(n))) out.push(nodeTagSvg(n, esc, (text, size) => textWidth(text, size, 600)));
    out.push('</g>');
  }

  // 与画布相同：标签最后绘制，使用相同的测量、避让及颜色。
  for (const { label, rect } of labels) out.push(labelSvg(label, rect, THEME.bg));

  out.push('</svg>');
  return out.join('\n');
}
export { buildSVG };
