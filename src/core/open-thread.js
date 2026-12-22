import { Worker } from 'node:worker_threads';
import { unpack } from './pack.js';

const TIMEOUT = 300_000;

/**
 * 打开工程的线程（parse-worker.js）。建立后立即扫描文件清单，并预读 cacheFile 里的逐文件事实；
 * 查到现成的模型就 close，否则 parse 一次。
 */
export function openThread(root, cacheFile) {
  const worker = new Worker(new URL('./parse-worker.js', import.meta.url), { execArgv: [], workerData: { root, cacheFile } });
  const scan = Promise.withResolvers(), opened = Promise.withResolvers(), stats = Promise.withResolvers(), closed = Promise.withResolvers();
  for (const { promise } of [scan, opened, stats]) promise.catch(() => {}); // 由取用者处理，未取用的不算漏网异常
  let onProgress = () => {}, timer;
  const fail = (error) => {
    clearTimeout(timer);
    for (const { reject } of [scan, opened, stats]) reject(error);
  };
  worker.on('message', (message) => {
    if (message.scan) scan.resolve(message.scan);
    else if (message.progress) onProgress(message.progress);
    else if (message.stats) stats.resolve(message.stats);
    else {
      clearTimeout(timer);
      // 之后只剩写缓存，不妨碍进程退出。
      worker.unref();
      try { opened.resolve({ ...message.opened, model: unpack(message.opened.bytes), stats: stats.promise }); }
      catch (error) { fail(error); }
    }
  });
  worker.once('error', fail);
  worker.once('exit', (code) => {
    closed.resolve();
    fail(new Error(`源码解析中断（${code}）`));
  });
  return {
    root, cacheFile,
    scan: () => scan.promise,
    /** 线程结束，增量缓存已经写完。 */
    closed: closed.promise,
    /** 返回 { model, bytes, stats, extracted, threads }。bytes 是打包好的模型，可直接落盘；stats 稍后算完。 */
    parse(args, progress) {
      onProgress = progress ?? onProgress;
      timer = setTimeout(() => {
        fail(new Error('源码解析超时'));
        void worker.terminate();
      }, TIMEOUT);
      worker.postMessage(args);
      return opened.promise;
    },
    close: () => { void worker.terminate(); },
  };
}

let early = null;
/** 服务本身的模块还在加载时，就先开始扫描要打开的工程（见 src/launch.js）。 */
export function openEarly(root, cacheFile) { early = openThread(root, cacheFile); }

/** 取用提前开好的线程；目录或缓存位置不同则另开一个。 */
export function takeOpenThread(root, cacheFile) {
  const thread = early;
  early = null;
  if (thread?.root === root && thread.cacheFile === cacheFile) return thread;
  thread?.close();
  return openThread(root, cacheFile);
}
