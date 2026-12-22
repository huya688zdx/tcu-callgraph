/**
 * 同名对象的位置写法（无 DOM 依赖）：平时只写末两级，和同名的别处撞了才往上多写几级，直到分得开。
 * 车型目录下整份复制的文件，末两级常常一模一样，差别在更上面的车型那一级。
 */
export function tellApart(file, others) {
  const split = (path) => String(path || '').split(/[\\/]/), tail = (parts, n) => parts.slice(-n).join('/');
  const parts = split(file), rest = others.filter((other) => other !== file).map(split);
  let depth = 2;
  while (depth < parts.length && rest.some((other) => tail(other, depth) === tail(parts, depth))) depth++;
  const head = parts.at(-depth);
  // 中间几级很长时省掉，前提是剩下的写法仍只对得上这一个文件。
  return depth > 3 && !rest.some((other) => other.includes(head)) ? `${head}/…/${parts.at(-1)}` : tail(parts, depth);
}
