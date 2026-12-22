/** 多线程提取。各文件的事实只取决于自身内容和头文件宏表、枚举值，分给谁做、谁先做完都不影响结果。 */
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import { pack, unpack } from '../pack.js';
import { CHUNK_BYTES, chunked, decodeFacts, decodeOutline, encodeMacros } from './builtin-facts-codec.js';

const MAX_THREADS = 8;
/** 每个线程都要重新加载和预热解析代码，约合两三兆源码的提取时间。源码不多时单线程更快。 */
const BYTES_PER_THREAD = 3 * 1024 * 1024;
/** 每个线程有自己的堆，实测各多占 150 到 300 MB，再留一倍余量。内存紧张时少开几个，换页比单线程还慢。 */
const MEMORY_PER_THREAD = 512 * 1024 * 1024;

export function poolSize(bytes, cores = os.availableParallelism(), memory = os.freemem()) {
  // 超线程的逻辑核成对共用运算单元，实测超过一半以后反而变慢。
  const size = Math.min(MAX_THREADS, Math.ceil(cores / 2), Math.floor(bytes / BYTES_PER_THREAD), Math.floor(memory / MEMORY_PER_THREAD));
  return size > 1 ? size : 1;
}

const shared = (bytes) => {
  const copy = new Uint8Array(new SharedArrayBuffer(bytes.length));
  copy.set(bytes);
  return copy;
};

export function extractPool(size, options, onDone = () => {}) {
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
  const announced = new Set(), outlined = new Set();
  const announce = (exports) => {
    const news = exports.filter(([rel, values]) => values?.size && !announced.has(rel));
    for (const [rel] of news) announced.add(rel);
    if (news.length) tellAll('enums', shared(pack(news)));
  };
  const extractPart = async (part) => {
    const { facts, uses, items } = await run('extract', part);
    onDone(items.length);
    const chunk = { facts, uses };
    const decoded = facts && unpack(gunzipSync(facts)).map(decodeFacts);
    return items.map(({ rel, hash, warning }, i) => (warning ? { rel, facts: warning } : { rel, hash, facts: decoded[i], chunk, index: i }));
  };
  return {
    async outline(files) {
      const jobs = chunked(files, file => file.bytes).map(group => run('outline', group));
      const packed = await Promise.all(jobs);
      // 宏表可能有十几万条，原样转发打包好的轮廓，不必重新编码。
      for (const bytes of packed) tellAll('outlines', shared(bytes));
      const outlines = packed.flatMap(bytes => unpack(bytes).map(decodeOutline));
      for (const { rel } of outlines) outlined.add(rel);
      return outlines;
    },
    prepare(_, __, orderOf, outlines) {
      const known = [...orderOf.keys()].filter(rel => !outlined.has(rel));
      if (known.length) tellAll('outlines', shared(pack(known.map(rel => encodeMacros(outlines.get(rel))))));
      tellAll('order', shared(pack([...orderOf.keys()])));
    },
    async extract(groups, exportsOf, exported) {
      announce([...exported]);
      return (await Promise.all(chunked(groups, sizeOf).map(extractPart))).flat();
    },
    /**
     * 头文件组等到它包含的组给出枚举值就开始，不按轮次整批等待；源文件等全部枚举值。
     * 有别的文件在等的先做，其次是一个文件就够一块的，免得最后只剩一个线程在忙。
     * 其余按原来的次序凑块：同目录的文件内容相近，放在一起缓存只有打乱时的一半大。
     */
    async extractAll(groups, sources) {
      const results = [], ready = [], blocked = new Map(), dependents = new Map();
      let running = 0, enumsLeft = 0;
      const all = Promise.withResolvers();
      let sorted = false;
      const release = (group) => { ready.push(group); sorted = false; };
      for (const group of groups) {
        if (group.enums) enumsLeft++;
        blocked.set(group.key, group.waits.length);
        for (const wait of group.waits) {
          if (!dependents.has(wait)) dependents.set(wait, []);
          dependents.get(wait).push(group);
        }
        if (!group.waits.length) release(group);
      }
      const rest = sources.map(file => ({ files: [file] }));
      const place = new Map([...groups, ...rest].map((group, i) => [group, i]));
      const rank = group => (dependents.has(group.key) ? 3 : group.enums ? 2 : sizeOf(group.files) >= CHUNK_BYTES ? 1 : 0);
      const start = () => {
        if (!enumsLeft) for (const group of rest.splice(0)) release(group);
        if (!sorted) ready.sort((a, b) => rank(a) - rank(b) || place.get(b) - place.get(a));
        sorted = true;
        while (ready.length && running < size) {
          const part = [];
          for (let bytes = 0; ready.length && bytes < CHUNK_BYTES; bytes += sizeOf(part.at(-1).files)) part.push(ready.pop());
          running++;
          extractPart(part.map(group => group.files)).then((items) => {
            running--;
            for (const item of items) results.push(item);
            announce(items.filter(item => item.facts.isHeader).map(item => [item.rel, item.facts.enums]));
            for (const group of part) {
              if (group.enums) enumsLeft--;
              for (const next of dependents.get(group.key) || []) {
                blocked.set(next.key, blocked.get(next.key) - 1);
                if (!blocked.get(next.key)) release(next);
              }
            }
            start();
          }).catch(all.reject);
        }
        if (!running && !ready.length && !rest.length) all.resolve(results);
      };
      start();
      return all.promise;
    },
    close() { for (const { worker } of workers) void worker.terminate(); },
  };
}
