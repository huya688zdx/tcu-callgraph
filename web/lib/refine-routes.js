/**
 * 松手后的连线精修：端部已经接到新位置，再同其余折线比较，换成更划算的走法。
 * 只读写普通数据，主线程和后台线程（refine-worker.js）用的是同一份，结果相同。
 */
import { RouteBoard, settleRoutes } from '/core/route-board.js';

export function refineRoutes(view, movedIds, affected, board = new RouteBoard(view)) {
  // 两端一起移动的线已经跟着走了，只有一端动过的才重新择优；手工折线和指定端口不改。
  settleRoutes(board, affected.filter((e) => !(movedIds.has(e.from) && movedIds.has(e.to))), { rounds: 1 });
}
