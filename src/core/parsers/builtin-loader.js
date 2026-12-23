/**
 * 增量解析：复用没有失效的事实，只提取其余文件，再整体链接。
 *
 * 文件是否改动先看大小和时间戳，不同再比对内容散列，单纯 touch 或切换分支再切回来不会重新提取。
 * 内容没变的文件是否失效由 factSteps 按它用过的宏和枚举判断。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { codeStamp } from '../code-stamp.js';
import { sourceHash } from './builtin-extract.js';
import { SourceChanged, gatherFacts, localRunner } from './builtin-facts.js';
import { chunked, decodeFacts, decodeLayers, encodeLayers, packChunk, packPart } from './builtin-facts-codec.js';
import { extractPool, poolSize } from './extract-pool.js';

/** 内容与缓存时相同。快照文件没有可比的时间戳，直接比内容。 */
function unchanged(file, entry) {
  if (file.bytes === entry.bytes && file.mtimeMs === entry.mtimeMs && file.ctimeMs === entry.ctimeMs) return true;
  try { return sourceHash(fs.readFileSync(file.abs)) === entry.hash; }
  catch { return false; }
}

const stampOf = () => codeStamp(new URL('./builtin-loader.js', import.meta.url));
const scopeOf = (root, options) => createHash('sha1').update(JSON.stringify([path.resolve(root), options])).digest('base64url');

/**
 * 从缓存取出上次的事实，分成内容未变的（previous）和需要用来比较的旧头文件（retired），
 * 以及整个工程的概况（project，见 factSteps）。只能用一次，链接会改写它。
 */
export async function restoreFacts(root, files, options, cache) {
  const scope = scopeOf(root, options), previous = new Map(), retired = new Map();
  const { entries, chunks } = cache?.files(scope, stampOf()) ?? { entries: new Map(), chunks: new Map() };
  if (!entries.size) return { scope, chunks: new Map(), previous, retired, project: null };
  const contents = await cache.readAll(scope, ['project', 'layers', ...new Set([...entries.values()].map(entry => 'c' + entry.chunk))]);
  // 用过的外部条件只在头文件有变化时才需要核对。
  const load = ({ chunk, index }, prefix = 'c') => {
    if (!contents.has(prefix + chunk)) contents.set(prefix + chunk, cache.read(scope, prefix + chunk));
    return contents.get(prefix + chunk)[index];
  };
  const present = new Set(files.map(file => file.rel));
  for (const file of files) {
    const entry = entries.get(file.rel);
    if (!entry) continue;
    if (entry.isHeader === file.isHeader && unchanged(file, entry)) {
      previous.set(file.rel, { rel: file.rel, hash: entry.hash, entry, facts: decodeFacts(load(entry)), get uses() { return load(entry, 'u'); } });
    } else if (entry.isHeader) retired.set(file.rel, decodeFacts(load(entry)));
  }
  for (const entry of entries.values()) {
    if (entry.isHeader && !present.has(entry.rel)) retired.set(entry.rel, decodeFacts(load(entry)));
  }
  return { scope, chunks, previous, retired, project: { ...contents.get('project'), headers: decodeLayers(contents.get('layers')) } };
}

/** 只写新块和清单。旧块多数内容已失效时，把剩下的并入新块。 */
function persist({ files, items, project, before, cache, scope, stamp, chunks }) {
  const parts = new Map(), sizes = new Map(), rows = [];
  let next = Math.max(-1, ...chunks.keys()) + 1;
  const add = ({ facts, uses }, size) => {
    parts.set('c' + next, facts);
    parts.set('u' + next, uses);
    sizes.set(next, size);
    return next++;
  };
  const live = new Map();
  for (const { entry } of items) if (entry) live.set(entry.chunk, (live.get(entry.chunk) || 0) + 1);
  const sparse = new Map();
  for (const [chunk, count] of live) {
    if (count * 2 >= chunks.get(chunk)) sizes.set(chunk, chunks.get(chunk));
    else sparse.set(chunk, { facts: cache.read(scope, 'c' + chunk), uses: cache.read(scope, 'u' + chunk) });
  }
  const moved = new Map();
  for (const group of chunked(items.filter(({ entry }) => entry && sparse.has(entry.chunk)), ({ entry }) => entry.bytes)) {
    const column = part => packPart(group.map(({ entry }) => sparse.get(entry.chunk)[part][entry.index]));
    const chunk = add({ facts: column('facts'), uses: column('uses') }, group.length);
    group.forEach(({ rel }, index) => moved.set(rel, { chunk, index }));
  }
  const members = new Map(); // 新提取的块 → 编号
  for (const { chunk } of items) if (chunk) members.set(chunk, (members.get(chunk) || 0) + 1);
  for (const [chunk, size] of members) members.set(chunk, add(chunk, size));
  files.forEach((file, i) => {
    const item = items[i];
    if (item.facts.warning) return;
    const spot = moved.get(item.rel) ?? item.entry ?? { chunk: members.get(item.chunk), index: item.index };
    rows.push([file.rel, file.bytes, file.mtimeMs, file.ctimeMs, item.hash, file.isHeader, spot.chunk, spot.index]);
  });
  parts.set('files', packPart({ rows, sizes }));
  // 改源文件不影响宏的求值记录，寄存器头文件多的工程里它有几兆，不必跟着重写。
  const { headers, ...division } = project;
  if (project !== before) parts.set('project', packPart(division));
  if (!before || headers !== before.headers) parts.set('layers', packPart(encodeLayers(headers)));
  cache.save(scope, stamp, parts, new Set(['project', 'layers', ...[...sizes.keys()].flatMap(chunk => ['c' + chunk, 'u' + chunk])]));
}

/** 线程数按待提取的源码量决定。头文件改动可能牵连大半个工程，到提取那一步再看一次，值得时才开线程。 */
function adaptiveRunner(options, pending, onDone, threads) {
  const sizeOf = files => files.reduce((sum, file) => sum + (file.bytes ?? 0), 0);
  const local = localRunner(options, onDone);
  let count = threads ?? poolSize(sizeOf(pending)), environment;
  let pool = count > 1 ? extractPool(count, options, onDone) : null;
  return {
    get threads() { return count; },
    outline: files => (pool ?? local).outline(files),
    symbols: files => (pool ?? local).symbols(files),
    prepare(given) {
      environment = given;
      (pool ?? local).prepare(given);
    },
    extract(groups, exportsOf, exported) {
      if (!pool && threads === undefined && (count = poolSize(sizeOf(groups.flat()))) > 1) {
        pool = extractPool(count, options, onDone);
        pool.prepare(environment);
      }
      return (pool ?? local).extract(groups, exportsOf, exported);
    },
    extractAll: pool?.extractAll,
    close: () => pool?.close(),
  };
}

/**
 * @param {string} root
 * @param {Array} files 先头文件后源文件，带大小与时间戳
 * @param {object} options 提取选项
 * @param {object} [settings]
 * @param {import('./facts-cache.js').FactsCache|null} [settings.cache]
 * @param {object} [settings.prefetched] 提前调用 restoreFacts 的结果，选项不符时忽略
 * @param {object|null} [settings.variants] 给定的车型划分，不给则自行识别
 * @param {Array<{rel:string,abs:string}>} [settings.defs] 工程里的 Project.def，自行识别时用
 * @param {number} [settings.threads] 提取线程数；默认按待提取的字节数和处理器核数决定
 * @param {(progress:{phase:string,done:number,total:number}) => void} [settings.onProgress]
 * @returns {Promise<{facts:Array, variants:object|null, space:object, table:object, warnings:Array, extracted:number, threads:number, save:() => void}>}
 */
export async function loadFacts(root, files, options, { cache = null, prefetched = null, variants, defs, threads, onProgress = () => {} } = {}) {
  const stamp = stampOf(), scope = scopeOf(root, options);
  for (let attempt = 1; ; attempt++) {
    const { chunks, previous, retired, project } = attempt === 1 && prefetched?.scope === scope ? prefetched : await restoreFacts(root, files, options, cache);
    const pending = files.filter(file => !previous.has(file.rel));
    let done = 0, reported = 0;
    const advance = (files) => {
      done += files;
      // 头文件改动可能牵连更多文件，总数随之增加。
      if (Date.now() - reported < 50) return;
      reported = Date.now();
      onProgress({ phase: 'extract', done, total: Math.max(done, pending.length) });
    };
    onProgress({ phase: 'extract', done, total: pending.length });
    const runner = adaptiveRunner(options, pending, advance, threads);
    let gathered;
    try {
      gathered = await gatherFacts(files, runner, { previous, retired, project, variants, defs });
    } catch (error) {
      if (error instanceof SourceChanged && attempt < 4) continue;
      // 线程起不来或内存不足时，在本线程慢慢做完。
      if (runner.threads === 1 || error instanceof SourceChanged) throw error;
      console.warn('[解析] 多线程提取失败，改用单线程：', error.message);
      threads = 1;
      continue;
    } finally {
      runner.close();
    }
    const { items, space, table, warnings } = gathered;
    const fresh = items.filter(item => !item.entry && !item.facts.warning);
    // 链接会改写事实，须在交出之前打包。
    if (cache) for (const group of chunked(fresh.filter(item => !item.chunk), item => item.facts.bytes)) {
      const chunk = packChunk(group);
      group.forEach((item, index) => Object.assign(item, { chunk, index }));
    }
    const facts = items.map(item => item.facts);
    const saved = items.map(({ rel, hash, entry, chunk, index, facts: { warning } }) => ({ rel, hash, entry, chunk, index, facts: { warning } }));
    return { facts, variants: gathered.project.variants, space, table, warnings, extracted: fresh.length, threads: runner.threads,
      save: () => cache && persist({ files, items: saved, project: gathered.project, before: project, cache, scope, stamp, chunks }) };
  }
}
