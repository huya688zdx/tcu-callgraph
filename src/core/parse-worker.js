/**
 * 打开工程的线程：扫描、解析、链接都在这里完成，主线程只接收打包好的结果。
 * 每次打开用一个新线程，做完就退出，解析期间占用的内存随之归还。
 *
 * 先发回文件清单。主线程据此查整份模型的缓存，命中就结束本线程，否则发来解析参数；
 * 等待期间先加载解析模块，并按默认选项预读上次的逐文件事实。
 */
import os from 'node:os';
import { once } from 'node:events';
import { parentPort, workerData } from 'node:worker_threads';
import { scanSources } from './source-files.js';

const request = once(parentPort, 'message');
const { root, cacheFile } = workerData;
const warnings = [], defs = [];
const scan = { files: scanSources(root, warnings, defs), warnings, defs };
parentPort.postMessage({ scan });

async function prepare() {
  const [index, { pack }, { FactsCache }, { builtinParser }] = await Promise.all([
    import('./index.js'), import('./pack.js'), import('./parsers/facts-cache.js'), import('./parsers/builtin-parser.js')]);
  let cache = null, prefetched = null;
  try {
    if (cacheFile) cache = new FactsCache(cacheFile);
    prefetched = cache && await builtinParser.prefetch(root, scan, cache);
  } catch (error) {
    // 磁盘已满、目录只读等：没有增量缓存仍可完整解析。
    console.warn('[解析] 增量缓存不可用：', error.message);
  }
  return { ...index, pack, cache, prefetched };
}
const early = os.availableParallelism() > 1 ? prepare() : null;

const [{ target, parserId, parserOptions, threads }] = await request;
const { openModel, rebuildIndex, stats, pack, cache, prefetched } = await (early ?? prepare());
const { model, extracted, threads: used, save } = await openModel(target, scan, {
  parserId, parserOptions, cache, prefetched, threads,
  onProgress: progress => parentPort.postMessage({ progress }),
});
const bytes = pack(model, { tree: true });
parentPort.postMessage({ opened: { bytes, extracted, threads: used } }, [bytes.buffer]);
// 以下不影响首屏，等模型交出去之后再做。
parentPort.postMessage({ stats: stats(rebuildIndex(model)) });
try {
  save();
} catch (error) {
  console.warn('[解析] 增量缓存写入失败：', error.message);
}
cache?.close();
