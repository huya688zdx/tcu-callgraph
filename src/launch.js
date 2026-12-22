/**
 * 启动入口。参数与 server.js 相同，只是让打开工程的线程先跑起来：
 * 加载服务模块要一两百毫秒，这段时间足够扫描完文件清单。
 */
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';

// 缓存编译结果，下次启动少编译一遍。目录不可写时自动失效，不影响启动。
module.enableCompileCache?.();

const target = path.resolve(process.argv[2] || 'samples/tcu');
const stat = fs.statSync(target, { throwIfNoEntry: false });
if (stat && !/\.(dot|gv)$/i.test(target)) {
  const [{ openEarly }, { factsCachePath, resolveDbPath }] = await Promise.all([import('./core/open-thread.js'), import('./core/data-dir.js')]);
  openEarly(stat.isFile() ? path.dirname(target) : target, factsCachePath(resolveDbPath()));
}
await import('./server.js');
