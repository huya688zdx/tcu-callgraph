/**
 * 函数框右下角的常驻小标签（车型 / 变体），画布与三种 SVG 导出共用文字、位置和颜色（无 DOM 依赖）。
 * 右下角专门留给它：左上角是状态标记，右上角是周期与 NEW。标签挂在下边框外，只压住框内 2px，不碰函数名和副标题。
 */
export const TAG_COLORS = { fill: '#FFFFFF', border: '#7A6A3C', ink: '#5B4B1E' };

/** 标签文字。node.variant 可以是字符串，也可以是 { label }；没有就不画。 */
export function nodeTag(node) {
  const { variant } = node;
  return typeof variant === 'string' ? variant : variant?.label || '';
}

export function nodeTagBox(node, textWidth, size) {
  const h = size * 1.35, w = Math.min(node.w * 0.6, textWidth + size * 0.9);
  return { x: node.x + node.w - w - 5, y: node.y + node.h - 2, w, h };
}

export function nodeTagSvg(node, escape, measure) {
  const text = nodeTag(node), size = 9.5;
  if (!text) return '';
  const { x, y, w, h } = nodeTagBox(node, measure(text, size), size);
  return `<g data-node-tag="${escape(text)}"><rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="${(h / 3).toFixed(1)}" fill="${TAG_COLORS.fill}" stroke="${TAG_COLORS.border}"/>` +
    `<text x="${(x + w / 2).toFixed(1)}" y="${(y + h / 2 + 0.5).toFixed(1)}" text-anchor="middle" dominant-baseline="middle" font-size="${size}" font-weight="600" fill="${TAG_COLORS.ink}">${escape(text)}</text></g>`;
}
