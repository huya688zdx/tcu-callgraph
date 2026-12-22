// 布线、整理和拖动的耗时与画面指标，不含摆放和绘制。
//   node scripts/bench-routes.mjs [80,300,600]           合成画面，数字是函数个数
//   node scripts/bench-routes.mjs --view 画面.json …      /api/view 返回的真实画面
// 首次耗时含即时编译，中位数是预热后的水平；拖动取相连关系最多的函数，逐帧移动 3px。
import fs from 'node:fs';
import { RouteBoard, followMove, routeView, settleRoutes } from '../src/core/route-board.js';
import { routeLengthAndCrossings, routeScore } from '../src/core/layout-metrics.js';
import { validLayout } from '../src/core/layout-elk.js';
import { routeScene } from './lib/route-scene.mjs';

const args = process.argv.slice(2), files = args[0] === '--view' ? args.slice(1) : null;
const scenes = files ? files.map((file) => [file, JSON.parse(fs.readFileSync(file, 'utf8'))])
  : (args[0] || '80,300,600').split(',').map((n) => [n, routeScene(Number(n))]);
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1], ms = (v) => Math.round(v * 10) / 10;
const timed = (fn) => { const start = performance.now(); fn(); return performance.now() - start; };

for (const [name, scene] of scenes) {
  const lay = [], settle = [];
  let view;
  for (let run = 0; run < 9; run++) {
    view = structuredClone(scene);
    lay.push(timed(() => routeView(view)));
    settle.push(timed(() => settleRoutes(new RouteBoard(view), view.edges)));
  }
  const total = lay.map((v, i) => v + settle[i]), lines = routeLengthAndCrossings(view.edges);
  const score = Math.round(routeScore(view.edges)), valid = files ? undefined : validLayout(view);

  const degree = new Map();
  for (const e of view.edges) for (const id of [e.from, e.to]) degree.set(id, (degree.get(id) || 0) + 1);
  const hub = view.nodes.reduce((a, b) => (degree.get(b.id) || 0) > (degree.get(a.id) || 0) ? b : a);
  const related = view.edges.filter((e) => e.from === hub.id || e.to === hub.id), paths = related.map((e) => structuredClone(e.points));
  const board = new RouteBoard(view), frames = [], restore = () => related.forEach((e, i) => { e.points = structuredClone(paths[i]); });
  for (let i = 0; i < 40; i++) {
    hub.x += 3;
    frames.push(timed(() => { restore(); followMove(board, related); }));
  }
  restore();
  const release = timed(() => {
    const last = new RouteBoard(view);
    followMove(last, related);
    settleRoutes(last, related, { rounds: 1 });
  });
  console.log(JSON.stringify({ scene: name, nodes: view.nodes.length, edges: view.edges.length,
    routeFirstMs: ms(total[0]), routeMs: ms(median(total)), layMs: ms(median(lay)), settleMs: ms(median(settle)),
    hubEdges: related.length, dragFrameMs: ms(median(frames)), dragWorstMs: ms(Math.max(...frames)), releaseMs: ms(release),
    score, crossings: lines.crossings, bendsPerEdge: ms(lines.bends / view.edges.length),
    shortPorts: Math.round(lines.shortPorts), clash: lines.styleOverlapLength, valid }));
}
