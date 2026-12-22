/** 后台线程：收一份视图数据，精修后交回受影响的折线。大图上这一步要几秒，放在页面线程里会让整个界面停住。 */
import { refineRoutes } from './refine-routes.js';

self.onmessage = ({ data: { view, movedIds, affected } }) => {
  const before = view.edges.map((e) => JSON.stringify(e.points));
  refineRoutes(view, new Set(movedIds), affected.map((i) => view.edges[i]));
  const changed = [];
  view.edges.forEach((e, i) => { if (JSON.stringify(e.points) !== before[i]) changed.push([i, e.points]); });
  self.postMessage(changed);
};
