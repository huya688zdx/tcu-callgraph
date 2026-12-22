/**
 * 把松手后的连线精修交给后台线程。画面先用已经接好、避开函数框的折线，精修完再换上。
 * 期间画面又被改过（再次拖动、撤销、换视图）时结果作废：折线是按旧位置算的，硬套上去会接错地方。
 */
import { state } from './state.js';
import { sceneOf } from './scene-index.js';
import { refineRoutes } from './refine-routes.js';

let running = null;

/** 受影响的线数 × 全图线数超过它才值得转到后台，小图当场算完只要几毫秒。 */
export const REFINE_LATER = 3000;
export const canRefineLater = () => typeof Worker === 'function' && !window.__EXPORT; // 离线页面的模块不能给后台线程用

export function cancelRefine() {
  running?.worker.terminate();
  running = null;
}

/** 正在精修而还没换上结果的函数；再次拖动时要一并处理。 */
export const pendingRefine = (view) => (running?.view === view ? running : null);

export function refineLater(view, movedIds, affected, done) {
  cancelRefine();
  const worker = new Worker('/lib/refine-worker.js', { type: 'module' });
  const { geomRev } = sceneOf(view), index = new Map(view.edges.map((e, i) => [e, i]));
  const job = running = { view, movedIds, affected: affected.map((e) => index.get(e)), worker };
  worker.onerror = (event) => {
    if (running !== job) return;
    console.warn('[连线精修] 后台线程不可用，改为当场完成：', event.message || event);
    cancelRefine();
    if (state.view !== view || sceneOf(view).geomRev !== geomRev) return;
    refineRoutes(view, movedIds, affected);
    done();
  };
  worker.onmessage = ({ data }) => {
    if (running !== job) return;
    cancelRefine();
    if (state.view !== view || sceneOf(view).geomRev !== geomRev) return;
    for (const [i, points] of data) view.edges[i].points = points;
    done();
  };
  const plain = (list) => list?.map(({ _lbs, ...item }) => item);
  worker.postMessage({ view: { nodes: view.nodes, edges: plain(view.edges), groups: view.groups, containers: view.containers, width: view.width, height: view.height },
    movedIds: [...movedIds], affected: job.affected });
}
