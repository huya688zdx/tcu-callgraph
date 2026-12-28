// 空串指向对象本身，null 表示路径已无法确定，后续访问按整个对象保守处理。
export const appendMember = (field, name) => field === null || !name ? field : field ? field + '.' + name : name;

/** 同一对象的不同成员是不同的指针目标。对递归转传限制路径深度，保证迭代能收敛。 */
export function addPointerTargets(bindings, key, targets) {
  if (!targets.length) return false;
  if (!bindings.has(key)) bindings.set(key, new Map());
  const entries = bindings.get(key);
  const size = entries.size;
  for (const target of targets) {
    const field = target.field?.split('.').length > 16 ? null : target.field;
    entries.set(JSON.stringify([target.id, field]), { id: target.id, field });
  }
  return entries.size !== size;
}
