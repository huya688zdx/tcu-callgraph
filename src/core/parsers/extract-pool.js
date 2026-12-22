/** 多线程提取。各文件的事实只取决于自身内容和头文件宏表、枚举值，分给谁做、谁先做完都不影响结果。 */
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import { pack, unpack } from '../pack.js';
import { chunked, decodeFacts, decodeOutline, encodeMacros } from './builtin-facts-codec.js';

const MAX_THREADS = 8;
/** 线程启动和预热约需一两百毫秒，待提取的源码不多时单线程更快。 */
const BYTES_PER_THREAD = 600 * 1024;

export function poolSize(bytes, cores = os.availableParallelism()) {
  // 留一个核给发起方拆包和界面。
  const size = Math.min(MAX_THREADS, cores - 1, Math.floor(bytes / BYTES_PER_THREAD));
  return size > 1 ? size : 1;
}

const shared = (value) => {
  const bytes = pack(value), copy = new Uint8Array(new SharedArrayBuffer(bytes.length));
  copy.set(bytes);
  return copy;
};

export function extractPool(size, options) {
  const queue = [];
  let failure = null;
  const workers = Array.from({ length: size }, () => {
    const worker = new Worker(new URL('./extract-worker.js', import.meta.url), { execArgv: [], workerData: { options } });
    const slot = { worker, job: null, setup: [] };
    worker.on('message', (reply) => {
      const { job } = slot;
      slot.job = null;
      if (reply.error) job.reject(new Error(reply.error));
      else job.resolve(reply.data);
      next(slot);
    });
    const fail = (error) => {
      failure ??= error;
      slot.job?.reject(error);
      for (const job of queue.splice(0)) job.reject(error);
    };
    worker.on('error', fail);
    worker.on('exit', code => { if (code) fail(new Error(`提取线程中断（${code}）`)); });
    return slot;
  });
  const next = (slot) => {
    if (slot.job || !queue.length) return;
    slot.job = queue.shift();
    slot.worker.postMessage({ setup: slot.setup.splice(0), kind: slot.job.kind, args: slot.job.args });
  };
  const run = (kind, args) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    queue.push({ kind, args, resolve, reject });
    for (const slot of workers) if (!slot.job) { next(slot); break; }
  });
  // 先随下一个任务捎给每个线程，不为此多等一个来回。
  const tellAll = (kind, bytes) => { for (const slot of workers) slot.setup.push({ kind, bytes }); };
  const sizeOf = files => files.reduce((sum, file) => sum + file.bytes, 0);
  const announced = new Set();
  return {
    async outline(files) {
      const jobs = chunked(files, file => file.bytes).map(group => run('outline', group));
      return (await Promise.all(jobs)).flatMap(bytes => unpack(bytes).map(decodeOutline));
    },
    prepare(_, __, orderOf, outlines) {
      tellAll('macros', shared([...orderOf.keys()].map(rel => encodeMacros(outlines.get(rel)))));
    },
    async extract(groups, exportsOf, exported) {
      const news = [...exported].filter(([rel]) => !announced.has(rel));
      for (const [rel] of news) announced.add(rel);
      if (news.length) tellAll('enums', shared(news));
      const jobs = chunked(groups, sizeOf).map(async (part) => {
        const { facts, uses, items } = await run('extract', part);
        const chunk = { facts, uses };
        const decoded = facts && unpack(gunzipSync(facts)).map(decodeFacts);
        return items.map(({ rel, hash, warning }, i) => (warning ? { rel, facts: warning } : { rel, hash, facts: decoded[i], chunk, index: i }));
      });
      return (await Promise.all(jobs)).flat();
    },
    close() { for (const { worker } of workers) void worker.terminate(); },
  };
}
