/**
 * 松手后的连线精修：给换了位置的线重新选出入面，并进附近的干线。
 * 只读写普通数据，主线程和后台线程（refine-worker.js）用的是同一份，结果相同。
 */
import { improveEdgeRoutes, mergeSharedRoutes } from '/core/layout-metrics.js';

export function refineRoutes(view, movedIds, affected) {
  // 只替换确实更好的边界连线；手工折线和指定端口不改。
  improveEdgeRoutes(view, affected, (e) => movedIds.has(e.from) !== movedIds.has(e.to));
  mergeSharedRoutes(view, affected);
}
