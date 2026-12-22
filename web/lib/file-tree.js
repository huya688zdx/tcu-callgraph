/** 还原 compact 文件树：目录为 [名字, 子项]，文件为 [名字, 函数, 0]，函数平铺成名字、行号，特殊的另成一组。 */
export function expandTree([name, content, file], parent = null) {
  const path = parent === null ? '' : parent ? `${parent}/${name}` : name;
  if (file === undefined) return { name, type: 'dir', path, children: content.map(child => expandTree(child, path)) };
  const functions = [];
  for (let i = 0; i < content.length; i++) {
    if (Array.isArray(content[i])) {
      const [id, fn, line, manual] = content[i];
      functions.push({ id, name: fn, line, ...(manual ? { manual: true } : {}) });
    } else functions.push({ id: `${path}::${content[i]}`, name: content[i], line: content[++i] });
  }
  return { name, type: 'file', path, functions };
}
