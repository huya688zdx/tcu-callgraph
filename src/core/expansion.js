/** 单函数局部展开参数。限制深度和条数，避免误操作展开整个大工程。 */
export function normalizeExpansions(value = []) {
  if (!Array.isArray(value)) throw new Error('局部展开需要数组');
  if (value.filter((item) => item?.up || item?.down).length > 128) throw new Error('非零层局部展开最多支持 128 个函数');
  const result = new Map();
  for (const item of value) {
    if (!item || typeof item.root !== 'string' || !item.root || item.root.length > 2048 ||
        ![item.up, item.down].every((n) => Number.isInteger(n) && n >= 0 && n <= 20)) {
      throw new Error('局部展开需要函数及 0 到 20 的整数层数');
    }
    const previous = result.get(item.root);
    const scope = { root: item.root,
      up: Math.max(previous?.up || 0, item.up), down: Math.max(previous?.down || 0, item.down) };
    // 同一中转函数可以通向多个改动点。主动加入或展开函数时，普通范围优先。
    if (item.taskTargets !== undefined) {
      if (!Array.isArray(item.taskTargets) || item.taskTargets.length > 600 ||
          item.taskTargets.some(id => !id || typeof id !== 'string' || id.length > 2048)) {
        throw new Error('TASK 路径目标需要函数标识数组');
      }
      if (!scope.up && !scope.down && (!previous || previous.taskTargets)) {
        scope.taskTargets = [...new Set([...(previous?.taskTargets || []), ...item.taskTargets])].sort();
        if (scope.taskTargets.length > 600) throw new Error('TASK 路径目标超过画布上限');
      }
    }
    result.set(item.root, scope);
  }
  return [...result.values()];
}
