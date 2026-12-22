/** 摆放测试共用：给节点定尺寸，检查函数和框的位置关系。 */
import assert from 'node:assert/strict';

export const sized = nodes => nodes.map(n => ({ ...n, w: n.w || Math.min(190, 120 + n.name.length * 3), h: n.h || (n.sub ? 58 : 44) }));
export const apart = (a, b, gap = 0) => a.x + a.w + gap <= b.x + 1e-6 || b.x + b.w + gap <= a.x + 1e-6 || a.y + a.h + gap <= b.y + 1e-6 || b.y + b.h + gap <= a.y + 1e-6;
const inside = (c, p) => c.x > p.x && c.y > p.y && c.x + c.w < p.x + p.w && c.y + c.h < p.y + p.h;

/** 函数互不重叠且留得下一条线，框互不相交，各级归属正确。 */
export function checkBoxes(view, { gap = 11 } = {}) {
  const boxes = [...view.groups, ...view.containers].filter(b => !b.root), byId = new Map(boxes.map(b => [b.id, b]));
  for (let i = 0; i < view.nodes.length; i++) for (let j = i + 1; j < view.nodes.length; j++) {
    assert.ok(apart(view.nodes[i], view.nodes[j], gap), `${view.nodes[i].id} 与 ${view.nodes[j].id} 太近`);
  }
  for (const a of boxes) for (const b of boxes) {
    if (a.id >= b.id || b.id.startsWith(a.id + '/')) continue;
    assert.ok(apart(a, b, gap), `${a.id} 与 ${b.id} 太近`);
  }
  for (const n of view.nodes) {
    const file = byId.get(n.file || 'unknown');
    assert.ok(file && n.group === file.id && inside(n, file), `${n.id} 不在 ${n.file} 里`);
  }
  for (const b of boxes) {
    const slash = b.id.lastIndexOf('/');
    if (slash > 0) assert.ok(inside(b, byId.get(b.id.slice(0, slash))), `${b.id} 不在上级目录里`);
  }
}
