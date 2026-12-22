/** 在已索引的源码里做全文检索。逐个文件读取和解码是大工程里最慢的一步，所以并行读取，并先在原始字节上排除。 */
import { sourceDecoder } from './source-files.js';

const READERS = 16;
const isAscii = text => /^[\x20-\x7e]*$/.test(text);

/**
 * 按 files 的顺序返回匹配，最多 limit 条；total 是全部匹配行数，超过 limit 时仍继续计数。
 * readBytes(rel) 返回文件内容；读不到的文件计入 unreadable。
 */
export async function searchSources({ files, readBytes, query, limit = 25, encoding = 'auto', check = () => {} }) {
  const needle = query.toLowerCase(), ascii = isAscii(needle);
  const found = new Array(files.length);
  let cursor = 0, unreadable = 0;
  const scan = (raw) => {
    // CP932 的双字节可能包含 ASCII 码位，只会误报、不会漏报；UTF-16 等带 BOM 的文件直接解码。
    if (ascii && raw[0] < 0xf0 && !raw.latin1Slice().toLowerCase().includes(needle)) return null;
    const decoder = sourceDecoder(raw, encoding);
    const text = decoder.decode(raw.subarray(decoder.bomLength));
    if (!text.toLowerCase().includes(needle)) return null;
    const lines = text.split(/\r\n|\r|\n/), hits = [];
    for (let i = 0; i < lines.length; i++) if (lines[i].toLowerCase().includes(needle)) hits.push(i);
    return hits.length ? { lines, hits } : null;
  };
  const reader = async () => {
    while (cursor < files.length) {
      const index = cursor++;
      check();
      try { found[index] = scan(await readBytes(files[index])); } catch { check(); unreadable++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READERS, files.length) }, reader));
  const matches = [];
  let total = 0, matchedFiles = 0;
  for (const [index, file] of files.entries()) {
    if (!found[index]) continue;
    matchedFiles++;
    const { lines, hits } = found[index];
    total += hits.length;
    for (const at of hits) {
      if (matches.length >= limit) break;
      const first = Math.max(0, at - 1), last = Math.min(lines.length, at + 2);
      matches.push({ file, line: at + 1, text: lines[at].trim().slice(0, 220),
        context: lines.slice(first, last).map((line, k) => `${first + k + 1}: ${line.slice(0, 180)}`).join('\n') });
    }
  }
  return { matches, total, matchedFiles, ...(unreadable && { unreadable }) };
}
