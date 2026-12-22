/**
 * 增量解析：复用没有失效的事实，只提取其余文件，再整体链接。
 *
 * 文件是否改动先看大小和时间戳，不同再比对内容散列，单纯 touch 或切换分支再切回来不会重新提取。
 * 内容没变的文件是否失效由 factSteps 按它用过的宏和枚举判断。
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { codeStamp } from '../code-stamp.js';
import { readSource } from './builtin-extract.js';
import { SourceChanged, gatherFacts, localRunner } from './builtin-facts.js';
import { chunked, decodeFacts, packChunk, packPart } from './builtin-facts-codec.js';
import { extractPool, poolSize } from './extract-pool.js';

const sameStat = (file, entry) => file.bytes === entry.bytes && file.mtimeMs === entry.mtimeMs && file.ctimeMs === entry.ctimeMs;

/** 从缓存取出上次的事实，分成内容未变的和需要用来比较的旧头文件。 */
function restore(files, cache, scope, stamp) {
  const { entries, chunks } = cache?.files(scope, stamp) ?? { entries: new Map(), chunks: new Map() };
  const previous = new Map(), retired = new Map();
  if (!entries.size) return { entries, chunks, previous, retired };
  const facts = new Map(), uses = new Map();
  const load = (memory, prefix, { chunk, index }) => {
    if (!memory.has(chunk)) memory.set(chunk, cache.read(scope, prefix + chunk));
    return memory.get(chunk)[index];
  };
  const present = new Set(files.map(file => file.rel));
  for (const file of files) {
    const entry = entries.get(file.rel);
    if (!entry) continue;
    const factsOf = () => decodeFacts(load(facts, 'c', entry));
    if (entry.isHeader === file.isHeader && (sameStat(file, entry) || readSource(file).hash === entry.hash)) {
      previous.set(file.rel, { rel: file.rel, hash: entry.hash, entry, facts: factsOf(), get uses() { return load(uses, 'u', entry); } });
    } else if (entry.isHeader) retired.set(file.rel, factsOf());
  }
  for (const entry of entries.values()) {
    if (entry.isHeader && !present.has(entry.rel)) retired.set(entry.rel, decodeFacts(load(facts, 'c', entry)));
  }
  return { entries, chunks, previous, retired };
}

/** 只写新块和清单。旧块多数内容已失效时，把剩下的并入新块。 */
function persist({ files, items, cache, scope, stamp, chunks }) {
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
  cache.save(scope, stamp, parts, new Set([...sizes.keys()].flatMap(chunk => ['c' + chunk, 'u' + chunk])));
}

/**
 * @param {string} root
 * @param {Array} files 先头文件后源文件，带大小与时间戳
 * @param {object} options 提取选项
 * @param {object} [settings]
 * @param {import('./facts-cache.js').FactsCache|null} [settings.cache]
 * @param {number} [settings.threads] 提取线程数；默认按待提取的字节数和处理器核数决定
 * @returns {Promise<{facts:Array, extracted:number, threads:number, save:() => void}>}
 */
export async function loadFacts(root, files, options, { cache = null, threads } = {}) {
  const stamp = codeStamp(new URL('./builtin-loader.js', import.meta.url));
  const scope = createHash('sha1').update(JSON.stringify([path.resolve(root), options])).digest('base64url');
  for (let attempt = 1; ; attempt++) {
    const { chunks, previous, retired } = restore(files, cache, scope, stamp);
    const pending = files.filter(file => !previous.has(file.rel));
    const count = threads ?? poolSize(pending.reduce((sum, file) => sum + file.bytes, 0));
    let runner = localRunner(options), items;
    try {
      if (count > 1) runner = extractPool(count, options);
      items = await gatherFacts(files, runner, previous, retired);
    } catch (error) {
      if (error instanceof SourceChanged && attempt < 4) continue;
      // 线程起不来或内存不足时，在本线程慢慢做完。
      if (count === 1 || error instanceof SourceChanged) throw error;
      console.warn('[解析] 多线程提取失败，改用单线程：', error.message);
      threads = 1;
      continue;
    } finally {
      runner.close?.();
    }
    const fresh = items.filter(item => !item.entry && !item.facts.warning);
    // 链接会改写事实，须在交出之前打包。
    if (cache) for (const group of chunked(fresh.filter(item => !item.chunk), item => item.facts.bytes)) {
      const chunk = packChunk(group);
      group.forEach((item, index) => Object.assign(item, { chunk, index }));
    }
    const facts = items.map(item => item.facts);
    const saved = items.map(({ rel, hash, entry, chunk, index, facts: { warning } }) => ({ rel, hash, entry, chunk, index, facts: { warning } }));
    return { facts, extracted: fresh.length, threads: count, save: () => cache && persist({ files, items: saved, cache, scope, stamp, chunks }) };
  }
}
