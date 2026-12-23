/**
 * 撤销和重做的次序：一条时间线，没有时间限制。
 *
 * 加入、移出、勾选变量、换分组、换图这些步骤，各记下动手之前的整张画布（记录由调用方给出，step 是这一步的名字）。
 * 拖动、标签这些画面内的改动记在 history.js，跟着它所在的那张画布走：先退画面内的，再退整张画布；
 * 退回去以后，那张画布上原来拖动过的还能接着退。
 */
const LIMIT = 100;
/** 最近几步留着整张图，退回时位置一个像素都不变；更早的只留范围，退回时重新取图。 */
const WITH_VIEW = 30;

export function createUndoList(changed = () => {}) {
  const back = [], forward = [];
  const trim = (list) => {
    if (list.length > LIMIT) list.shift();
    const old = list.at(-1 - WITH_VIEW);
    if (old) delete old.view;
  };
  return {
    /** 做了新的一步：原来退掉的那些不能再重做。 */
    push(entry) { back.push(entry); trim(back); forward.length = 0; changed(); },
    /** 画面内又动了一下，同样断了重做的路。 */
    branch() { if (!forward.length) return; forward.length = 0; changed(); },
    has: (entry) => back.includes(entry),
    next: (redoing) => (redoing ? forward : back).at(-1),
    /** 已经到了 next(redoing) 那张画布；here 是出发时的画布，走反方向就回到它。 */
    moved(redoing, here) {
      const [from, to] = redoing ? [forward, back] : [back, forward];
      from.pop();
      to.push(here);
      trim(to);
      changed();
    },
    save: () => ({ back: [...back], forward: [...forward] }),
    load({ back: saved = [], forward: undone = [] } = {}) {
      back.splice(0, back.length, ...saved);
      forward.splice(0, forward.length, ...undone);
      changed();
    },
  };
}

const NODE_NOTES = ['note', 'color', 'change', 'tag', 'name', 'displayName', 'nameMode', 'nameModeOverride'];
const EDGE_NOTES = ['labels', 'change', 'callNumbers'];

/**
 * 把记下的画面拿回来用：位置、连线照旧，备注、状态、标签这些随时会改的内容以现在的为准，
 * 免得撤销一次加入，把后来写的备注也退掉。
 */
export function withPresentNotes(view, present, edgeKey) {
  const copy = (target, source, fields) => {
    for (const field of fields) if (field in source) target[field] = source[field]; else delete target[field];
  };
  const nodes = new Map(present.nodes.map((node) => [node.id, node])), edges = new Map(present.edges.map((edge) => [edgeKey(edge), edge]));
  for (const node of view.nodes) if (nodes.has(node.id)) copy(node, nodes.get(node.id), NODE_NOTES);
  for (const edge of view.edges) if (edges.has(edgeKey(edge))) copy(edge, edges.get(edgeKey(edge)), EDGE_NOTES);
  return view;
}
