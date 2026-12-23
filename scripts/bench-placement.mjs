/**
 * 摆放基准：速度、走线、占地、新增一个函数的代价，以及缓存命中。
 *
 *   node scripts/bench-placement.mjs [函数数,函数数…] [--route] [--json]
 *
 * 默认 40,80,120,300,600。只算矩形；--route 再布线一次，给出真实走线和交叉（大图较慢）。
 * 每项先预热，再取多次的中位数；同样的参数得到同样的图，前后两次的质量指标可以直接比较。
 */
import { LayoutCache, layoutKey } from '../src/core/layout-cache.js';
import { layoutElk, validLayout } from '../src/core/layout-elk.js';
import { insertIntoLayout, priceOf } from '../src/core/layout-insert.js';
import { routeLengthAndCrossings, textWidth } from '../src/core/layout-metrics.js';
import { placeCanvas } from '../src/core/placement.js';
import { tcuGraph } from './lib/tcu-graph.mjs';

const args = process.argv.slice(2), route = args.includes('--route'), json = args.includes('--json');
const sizes = (args.find(a => /^\d/.test(a)) || '40,80,120,300,600').split(',').map(Number);
const sized = nodes => nodes.map(n => ({ ...n, w: Math.min(190, Math.max(120, textWidth(n.name) + 44)), h: 44 }));
const median = list => list.sort((a, b) => a - b)[list.length >> 1];
const timed = (run, rounds) => { const list = []; for (let i = 0; i < rounds; i++) { const t = performance.now(); run(); list.push(performance.now() - t); } return median(list); };

for (const functions of sizes) {
  const all = tcuGraph({ functions: functions + 1 }), nodes = sized(all.nodes), ids = new Set(nodes.slice(0, functions).map(n => n.id));
  const base = nodes.slice(0, functions), edges = all.edges.filter(e => ids.has(e.from) && ids.has(e.to));
  const first = performance.now();
  let view = placeCanvas(base, edges);
  const cold = performance.now() - first, rounds = functions > 200 ? 9 : 25;
  timed(() => { view = placeCanvas(base, edges); }, rounds);
  const placeMs = timed(() => { view = placeCanvas(base, edges); }, rounds);
  view.layoutBase = { n: functions, price: priceOf(view) };

  const at = new Map(view.nodes.map(n => [n.id, n]));
  const wire = edges.reduce((sum, e) => {
    const a = at.get(e.from), b = at.get(e.to);
    return sum + Math.abs(a.x + a.w / 2 - b.x - b.w / 2) + Math.abs(a.y + a.h / 2 - b.y - b.h / 2);
  }, 0) / edges.length;
  const ahead = edges.filter(e => { const a = at.get(e.from), b = at.get(e.to); return b.x >= a.x + a.w || b.y >= a.y + a.h; }).length / edges.length;
  const row = { functions, calls: edges.length, placeMs: +placeMs.toFixed(2), coldMs: +cold.toFixed(1), width: Math.round(view.width), height: Math.round(view.height),
    aspect: +(view.width / view.height).toFixed(2), fill: +(view.nodes.reduce((sum, n) => sum + n.w * n.h, 0) / view.width / view.height).toFixed(3), avgDistance: Math.round(wire), callersFirst: +ahead.toFixed(3) };

  let grown;
  const insert = () => { grown = insertIntoLayout(view, nodes, all.edges, { fresh: () => placeCanvas(nodes, all.edges) }); };
  timed(insert, rounds);
  row.insertMs = +timed(insert, rounds).toFixed(2);
  row.moved = grown.moved;

  const cache = new LayoutCache(), options = { rootLabel: 'bench' }, laid = { ...view, edges: edges.map(e => ({ ...e, points: [[0, 0], [9, 0], [9, 9], [18, 9]] })) };
  cache.set(layoutKey(base, edges, options), base, edges, laid);
  const hit = () => cache.get(layoutKey(base, edges, options), base, edges);
  timed(hit, 60);
  row.cacheMs = +timed(hit, 60).toFixed(3);

  if (route) {
    const t = performance.now(), full = await layoutElk(base, edges, options), m = routeLengthAndCrossings(full.edges);
    Object.assign(row, { fullMs: Math.round(performance.now() - t), avgWire: Math.round(m.rawLength / edges.length), crossings: m.crossings, bends: +(m.bends / edges.length).toFixed(2), valid: validLayout(full) });
  }
  console.log(json ? JSON.stringify(row) : Object.entries(row).map(([k, v]) => `${k} ${v}`).join('  '));
}
