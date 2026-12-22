/**
 * 记住每个工程最后一次的画布。
 *
 * 重新打开时先显示它，不必等分析；分析完成后同一张图直接沿用这份排版，画面不会跳动，
 * 图变过才以它为起点增量排版。只存服务端给出的排版结果，标注等仍以数据库为准。
 */
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { codeStamp } from './code-stamp.js';
import { pack, unpack } from './pack.js';

const settingKey = projectId => 'ui.last-canvas.' + projectId;
const seal = value => gzipSync(pack(value, { tree: true }), { level: 1 }).toString('base64');
const open = text => unpack(gunzipSync(Buffer.from(text, 'base64')));
const layoutStamp = () => codeStamp(new URL('./layout-elk.js', import.meta.url));

/** 排版的全部输入。相同则排版结果可以沿用。 */
export const canvasGraph = (nodes, edges, options) =>
  createHash('sha1').update(layoutStamp()).update(pack([nodes, edges, options], { tree: true })).digest('base64url');

export function createCanvasMemory(store, { delay = 1500 } = {}) {
  let pending = null, timer = null;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    if (!pending) return;
    const { projectId, view, layout } = pending;
    pending = null;
    store.setSetting(settingKey(projectId), { stamp: layoutStamp(), view: seal(view), ...(layout && { layout: seal(layout) }) });
  };
  const read = (projectId, field) => {
    if (pending?.projectId === projectId) flush();
    const saved = store.getSetting(settingKey(projectId));
    try { return saved?.[field] ? { stamp: saved.stamp, value: open(saved[field]) } : null; }
    catch { return null; }
  };
  return {
    /** 视图是页面收到的完整结果，layout 是 { graph, laid }。连续切换时只存最后一次。 */
    remember(projectId, view, layout = null) {
      pending = { projectId, view, layout };
      clearTimeout(timer);
      timer = setTimeout(() => {
        try { flush(); } catch (error) { console.warn('[画布] 未能保存最近的画布：', error.message); }
      }, delay);
      timer.unref?.();
    },
    view: projectId => read(projectId, 'view')?.value ?? null,
    /** 排版规则变过的结果不再沿用。 */
    layout(projectId) {
      const saved = read(projectId, 'layout');
      return saved?.stamp === layoutStamp() ? saved.value : null;
    },
    flush,
  };
}
