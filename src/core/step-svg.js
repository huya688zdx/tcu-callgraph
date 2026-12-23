/** 步骤版面的 SVG 片段：把 step-paint.js 的绘制步骤写成标签（服务端 / 浏览器共享，无平台依赖） */
import { boxPaint, columnPaint, dotPaint, framePaint, linePaint, linesInOrder, markPaint } from './step-paint.js';

const n2 = (v) => +v.toFixed(2);
const escapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }, esc = (text) => String(text).replace(/[&<>"]/g, (c) => escapes[c]);
export const toSvg = (steps) => steps.map((s) => {
  const paint = `fill="${s.fill || 'none'}"${s.stroke ? ` stroke="${s.stroke}" stroke-width="${n2(s.width)}"${s.dash?.length ? ` stroke-dasharray="${s.dash.join(' ')}"` : ''}` : ''}`;
  if (s.op === 'rect') return `<rect x="${n2(s.x)}" y="${n2(s.y)}" width="${n2(s.w)}" height="${n2(s.h)}"${s.r ? ` rx="${n2(Math.min(s.r, s.w / 2, s.h / 2))}"` : ''} ${paint}/>`;
  if (s.op === 'dot') return `<circle cx="${n2(s.x)}" cy="${n2(s.y)}" r="${n2(s.r)}" ${paint}/>`;
  if (s.op === 'path') return `<path d="${s.points.map(([x, y], i) => `${i ? 'L' : 'M'}${n2(x)} ${n2(y)}`).join('')}${s.close ? 'Z' : ''}" ${paint}/>`;
  const anchor = { center: 'middle', right: 'end' }[s.align] || 'start';
  return `<text x="${n2(s.x)}" y="${n2(s.y)}" font-size="${n2(s.size)}" font-weight="${s.weight}" text-anchor="${anchor}" dominant-baseline="central"${s.halo ? ` stroke="${s.halo}" stroke-width="3" stroke-linejoin="round" paint-order="stroke"` : ''} fill="${s.fill}">${esc(s.text)}</text>`;
}).join('\n');

/** 整张图的 SVG 片段。inkOf(e) 给出新增、数据线等画布颜色，没有就用线型的颜色；lookOf(n) 给出函数框的底色和边 */
export function stepSvg(view, { say, measure, inkOf = () => null, lookOf = () => ({}) }) {
  const { steps } = view, at = { say, measure, k: 1 }, out = [];
  for (const c of steps.columns) out.push(toSvg(columnPaint(c, steps, at)));
  for (const g of view.groups) if (g.piece) out.push(`<g data-file="${esc(g.path)}">${toSvg(framePaint(g.piece, at))}</g>`);
  for (const { e, look } of linesInOrder(view.edges)) out.push(`<g data-from="${esc(e.from)}" data-to="${esc(e.to)}">${toSvg(linePaint(e.points, look, { ink: inkOf(e) || look.ink }))}</g>`);
  out.push(toSvg(steps.dots.flatMap((d) => dotPaint(d))));
  for (const n of view.nodes) if (n.step) out.push(`<g data-id="${esc(n.id)}"><title>${esc(n.name)}</title>${toSvg(boxPaint(n, n.step, { ...at, look: lookOf(n) }))}</g>`);
  out.push(toSvg(steps.marks.flatMap((m) => markPaint(m, at))));
  return out.join('\n');
}
