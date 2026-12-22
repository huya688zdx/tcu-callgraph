import { createHash } from 'node:crypto';
import fs from 'node:fs';

const stamps = new Map();

/**
 * 一个模块及其静态依赖的源码指纹，用作缓存版本。
 * 手工维护版本号时，改了词法或提取规则却忘记加一，用户会一直读到旧结果。
 */
export function codeStamp(entry) {
  const start = String(entry);
  if (stamps.has(start)) return stamps.get(start);
  const seen = new Set([start]);
  const hash = createHash('sha1');
  for (const url of seen) {
    const text = fs.readFileSync(new URL(url), 'utf8');
    hash.update(text);
    for (const [, target] of text.matchAll(/^(?:import|export)\s(?:[^'"=;]*\sfrom\s+)?['"](\.[^'"]+\.js)['"]/gm)) seen.add(new URL(target, url).href);
  }
  stamps.set(start, hash.digest('base64url'));
  return stamps.get(start);
}
