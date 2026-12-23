/**
 * 跨模块回调钩子
 * 用来打断「面板/交互 → 入口」的循环依赖：入口模块启动时把实现填进来
 */
export const hooks = {
  /** 画布每次重画之后要跟着更新的东西（左下角的按钮、函数旁边的几句话、图例） */
  painted: [],
  /** 以某个函数为入口重新加载视图（支持传入多个 id） */
  loadView: () => {},
  /** 保留当前画布，只加入指定函数（支持标识数组）。 */
  addFunction: async () => {},
  /** 移出画布，沿用删除与撤销流程，不改源码。 */
  removeFunction: async () => {},
  /** 刷新右侧节点详情 */
  renderDetail: () => {},
  /** 勾选 / 取消勾选一个全局变量 */
  toggleVar: () => {},
  /** 换工程之前：有事没做完时先问用户，返回 false 表示不换。 */
  leaveProject: async () => true,
  /** 当前车型变化后刷新画布、搜索和详情 */
  variantChanged: async () => {},
  /** 换工程后整体重载（统计 / 文件树 / 变量 / 视图） */
  reloadAll: async () => {},
  /** 在原图中加入明确选中的比较结果。 */
  applyComparison: async () => {},
  restoreComparison: async () => {},
  syncComparison: () => {},
  /** 打开助手，回到改动画布的那一问。id：那次改动的编号。 */
  showTurn: () => {},
  /** 打开书签，有草稿就打开草稿；{ discard: true } 放弃草稿，回到书签保存的样子 */
  applyBookmark: async () => {},
  /** 打开指定的一份草稿，第二个参数是它所属的书签 */
  openDraft: async () => {},
  /** 按画布编号回到刚离开的那份草稿 */
  reopenDraft: async () => {},
};
