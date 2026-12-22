import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 用完即删的临时目录。
 *
 * t.after 按登记的先后执行：建目录时就登记删除，会跑在关服务、浏览器和数据库之前，Windows 上仍被占用的文件
 * 删不掉（EPERM），后面的收尾也不再执行，测试进程便一直不退出。所以占用目录的东西都登记到 opened，后打开的先关，
 * 全部关完再删。刚退出的进程可能还没放开文件，删除时重试一阵。
 * @returns {{dir:string, opened:(close:() => unknown) => void}}
 */
export function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)), closers = [];
  t.after(async () => {
    const failures = [];
    for (const close of closers.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (failures.length) throw failures[0];
  });
  return { dir, opened: close => closers.push(close) };
}
