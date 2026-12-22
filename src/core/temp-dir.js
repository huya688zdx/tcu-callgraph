import { rm } from 'node:fs/promises';

const leftovers = new Set();
const firstRetryMs = 5_000, lastRetryMs = 3_600_000;
let timer;

/**
 * 删除分析用的临时目录，删不掉时只提示、不报错。
 * Windows 上杀毒软件或刚退出的子进程仍占着文件时会拒绝删除（EPERM / EBUSY）。调用方都在 finally 里，
 * 抛出来就会把已经算好的结果换成一条报错。目录里有工程源码，因此记下来稍后再删，不留在磁盘上。
 */
export async function removeTempDir(dir) {
  const earlier = [...leftovers];
  await remove(dir);
  void Promise.all(earlier.map(remove));
  retryLater(firstRetryMs);
}

async function remove(dir) {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    leftovers.delete(dir);
  } catch (err) {
    if (!leftovers.has(dir)) console.warn('[临时目录] 暂时删不掉，稍后再试：' + err.message);
    leftovers.add(dir);
  }
}

/** 间隔逐次拉长；一直删不掉的留到下次清理时再试。 */
function retryLater(delay) {
  clearTimeout(timer);
  if (!leftovers.size || delay > lastRetryMs) return;
  timer = setTimeout(async () => {
    await Promise.all([...leftovers].map(remove));
    retryLater(delay * 6);
  }, delay);
  timer.unref();
}
