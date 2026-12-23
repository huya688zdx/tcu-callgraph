/**
 * 文件框（服务端 / 浏览器共享，无平台依赖）
 *
 * 框的编号 id 和它代表的文件路径 path 是两回事：一个文件可以有几个框，编号各不相同，路径相同。
 * 没有 path 的框（目录框、原有画布）编号就是路径。编号以所在目录加 / 开头，按前缀找上级的代码照常可用。
 */
export const pathOf = (box) => box.path ?? box.id;

/** 同一个文件的第 n 个框的编号；第一个就是路径本身 */
export const frameId = (path, n = 1) => n > 1 ? `${path}#${n}` : path;

/** 编号对应的框，找不到时按路径找它的第一个框 */
export const frameOf = (boxes, id) => boxes?.find((b) => b.id === id) || boxes?.find((b) => pathOf(b) === id) || null;

/** 同一个文件的全部框，含它自己 */
export const framesOf = (boxes, box) => (boxes || []).filter((b) => pathOf(b) === pathOf(box));

/** 不是这个文件的第一个框 */
export const isFurther = (box) => pathOf(box) !== box.id;

/** 框的标题；另外的框末尾注明是续框 */
export const frameTitle = (box, further) => isFurther(box) ? `${box.label} · ${further}` : String(box.label);

/** 目录的颜色和上边的花纹。花纹单独也分得清：灰度打印、色弱时照样能读 */
export const FAMILIES = [
  { color: '#2F6FB5', dash: [] }, { color: '#C98A00', dash: [10, 4] }, { color: '#1E6B52', dash: [3, 3] }, { color: '#D9739A', dash: [14, 3, 3, 3] },
  { color: '#6C6A64', dash: [6, 6] }, { color: '#3FA9D6', dash: [2, 5] }, { color: '#7A4A1E', dash: [18, 4] }, { color: '#93AD2B', dash: [8, 2, 2, 2, 2, 2] },
];
