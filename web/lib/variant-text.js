/** 车型标签和定位文字的公共写法，界面、画布与服务端 SVG 导出共用，不依赖 DOM。 */

// [底色, 文字]：相邻颜色拉开色相，文字与底色对比度都在 4.5 以上。
import { nodeTag } from './node-tag.js';
const PALETTE = [
  ['#E0EEFC', '#0B4F8A'], ['#FFE8D4', '#8A3F06'], ['#E1F4E4', '#1E6B2E'], ['#F1E4FA', '#6B2C91'],
  ['#FFF1BF', '#6E4E00'], ['#FCE1EA', '#9B1C4A'], ['#D9F3F1', '#0B5F5A'], ['#E9E6DD', '#4F4B40'],
];

/** 颜色按取值在维度里的位置分配；拿不到维度清单时（离线文件）按名字固定。 */
export function variantColor(label, order = []) {
  let index = order.indexOf(label);
  if (index < 0) index = [...String(label)].reduce((sum, ch) => (sum * 31 + ch.codePointAt(0)) >>> 0, 7);
  return PALETTE[index % PALETTE.length];
}

export const shortFile = (file) => String(file || '').split(/[\\/]/).slice(-2).join('/');

/** 能与同名节点区分开的最短路径；服务端没给时就是文件末两级。车型标签已经写出的目录不再重复。 */
export function nodePlace(node) {
  const place = node?.place || shortFile(node?.file);
  if (!node?.variant) return place;
  // X3-6 是一个完整的名字，不能拆成 X3 和 6 去比。
  const key = text => `_${text.toLowerCase().split(/[_\-. ]+/).join('_')}_`;
  const labels = node.variant.split('/').map(key), parts = place.split('/'), name = parts.pop();
  return [...parts.filter(part => !labels.some(label => key(part).includes(label))), name].join('/');
}

/** 画布副标题：车型在前，文件名在后；显示周期时车型仍保留。 */
export function nodeSubtitle(node, period = '') {
  const variant = nodeTag(node);
  const tag = variant ? variant + ' · ' : '';
  if (period) return tag + period;
  return `${tag}${tag ? String(node.file || '').split(/[\\/]/).at(-1) : nodePlace(node)}:${node.line}`;
}
