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
