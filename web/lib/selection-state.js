/**
 * 点选状态的转移规则（无 DOM 依赖）。所有入口都走 applySelection：先整体清空，再写入新的一类，
 * 不会出现「换了选中对象，上一次的共线分支 / 移动解锁还留着」。
 *
 * 操作               | 结果
 * -------------------|----------------------------------------------------------------
 * 点函数 / 变量      | 只选中它。它原来是不是选中函数的邻居、是否已经选中，结果都一样
 * 再点已选中的对象   | 保持选中，不会取消，也不会切到别的对象（双击才解锁移动）
 * 点单条连线         | 选中这条线
 * 点共线干线         | 第一次选中全部分支，继续点依次为 第 1 条 → 第 2 条 … → 全部
 * 点共线分支的端点   | 依次为 经过它的全部分支 → 各条分支 → 选中这个函数本身
 * 点标签             | 选中标签和它所在的线
 * 点框标题 / 框内空白 | 选中这个文件框或目录，作为右侧变量的范围
 * 点画布空白         | 清空一切点选（含多选和两点追踪）；拖动平移不算点击，不改变点选
 * Shift+点函数       | 加入 / 移出多选；多选为空时清空点选
 * Ctrl+点两个函数    | 两点追踪；第一次点的函数再点一次即取消
 * Esc                | 每按一次退一层：进行中的拖拽 → 移动解锁 → AI 导览 → 两点追踪 → 点选
 */

const NONE = {
  selected: null, selectedEdge: null, selectedLabel: null, multiSelection: null, moveTarget: null,
  hoverRelation: null, trunkHits: null, prevTrunkHits: null, trunkFocusNode: null, directPairEdge: false, ctxBox: null,
};

const edgeId = (e) => `${e.from}->${e.to}:${e.line}`;

/**
 * 写入新的点选。target：
 *   null                                  清空
 *   { node, group }                       函数 / 变量，group 为它所在的文件框
 *   { nodes: Set }                        多选函数
 *   { box: { kind, id, path } }           文件框 / 目录；path 是文件路径，与 id 相同时可以不给
 *   { edge, labelId, trunkHits, trunkGroup, focusNode, directPair }  连线、标签或共线分支
 */
export function applySelection(s, target) {
  Object.assign(s, NONE);
  if (!target) return s;
  if (target.node) {
    s.selected = target.node;
    if (target.group) {
      const path = s.view?.groups?.find((g) => g.id === target.group)?.path;
      s.ctxBox = { kind: 'file', id: target.group, ...(path && { path }), of: target.node };
    }
  } else if (target.nodes) {
    if (target.nodes.size) s.multiSelection = { kind: 'nodes', nodes: target.nodes, view: s.view };
  } else if (target.box) {
    s.ctxBox = { ...target.box };
  } else if (target.edge) {
    const { edge, labelId = null, trunkHits = null, trunkGroup = null, focusNode = null, directPair = false } = target;
    s.selectedEdge = edge;
    s.selectedLabel = labelId ? `${edgeId(edge)}#${labelId}` : null;
    s.trunkHits = s.prevTrunkHits = trunkHits;
    s.trunkFocusNode = focusNode;
    s.directPairEdge = Boolean(directPair);
    if (trunkGroup?.length > 1) {
      s.multiSelection = { kind: 'edge', anchor: edge, view: s.view, edges: new Set(trunkGroup.map(edgeId)), trunk: true, hits: trunkGroup };
    }
  }
  return s;
}

/** 用户自己点选的文件框 / 目录。随函数带出的框（of）只是右侧变量清单的范围，不算选中。 */
export const pickedBox = (s) => (s.ctxBox && !s.ctxBox.of ? s.ctxBox : null);

/**
 * 画布上的对象换了一批（撤销、删除、换入口）：放下点选的函数、连线、标签和多选。
 * 变量清单的范围保留，删掉的变量才能在原来的清单里重新勾上。
 */
export function dropObjectSelection(s) {
  const { ctxBox } = s;
  applySelection(s, null);
  s.ctxBox = ctxBox;
  return s;
}

/** 按存档恢复点选（刷新页面、退出历史回看）。存档里的函数已经不在时，它附带的框仍只作范围。 */
export function restoreSelection(s, saved) {
  const node = s.view.nodes.find((n) => n.id === saved.selected), edge = s.view.edges.find((e) => edgeId(e) === saved.selectedEdge);
  applySelection(s, node ? { node: node.id } : edge ? { edge } : null);
  s.ctxBox = saved.ctxBox && (saved.selected ? { ...saved.ctxBox, of: saved.selected } : saved.ctxBox) || null;
  return s;
}

/** 按 Esc 时应当退出哪一层；没有可退的返回 null。 */
export function escapeLayer(s) {
  if (s.marquee || s.dragBox || s.resizeBox || s.dragNode || s.dragSeg || s.dragEnd || s.dragLabel || s.linkFrom) return 'gesture';
  if (s.moveTarget) return 'move';
  if (s.presentation || s.aiOverlay) return 'guide';
  if (s.pairFlow) return 'pair';
  return s.selected || s.selectedEdge || s.selectedLabel || s.multiSelection || pickedBox(s) ? 'selection' : null;
}

/** 共线处重复点击的下一步：返回 { edge, group }，group 为 null 表示只选这一条。 */
export function nextTrunkPick(hits, { selectedEdge, group, continuing }) {
  if (!continuing) return { edge: hits[0], group: hits };
  const next = group ? (group.length === hits.length ? hits[0] : null) : hits[hits.indexOf(selectedEdge) + 1];
  return next ? { edge: next, group: null } : { edge: hits[0], group: hits };
}

/** 共线分支端点的下一步；轮完一圈返回 null，由调用方选中函数本身。 */
export function nextEndpointPick(hits, id, { selectedEdge, group, focusNode }) {
  const own = [...hits.filter((e) => e.from === id), ...hits.filter((e) => e.to === id && e.from !== id)];
  if (!own.length) return null;
  if (focusNode !== id) return { edge: own[0], group: own.length > 1 ? own : null };
  if (group) return { edge: own[0], group: null };
  const next = own[own.indexOf(selectedEdge) + 1];
  return next ? { edge: next, group: null } : null;
}
