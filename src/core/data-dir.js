import os from 'node:os';
import path from 'node:path';

/**
 * 默认数据目录：跟 Electron 的 app.getPath('userData') 对齐。
 * 两边必须指向同一个地方，否则 `npm run serve` 和 `npm start` 会各自读写一份库，
 * 症状是「命令行里标的注，桌面版打开就没了」。
 */
function defaultDataDir() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'tcu-callgraph');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'tcu-callgraph');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'tcu-callgraph');
}

/**
 * 库文件位置，优先级：
 *   1. 显式传参 / CALLGRAPH_DB
 *   2. Electron 主进程注入的 userData 目录（CALLGRAPH_USER_DATA）
 *   3. 平台默认数据目录（与 Electron userData 同一位置）
 */
export function resolveDbPath({ explicit, userData } = {}) {
  if (explicit) return path.resolve(explicit);
  if (process.env.CALLGRAPH_DB) return path.resolve(process.env.CALLGRAPH_DB);
  const dir = userData || process.env.CALLGRAPH_USER_DATA;
  if (dir) return path.join(path.resolve(dir), 'callgraph.db');
  return path.join(defaultDataDir(), 'callgraph.db');
}

/** 逐文件事实的缓存库，与主库放在一起。 */
export const factsCachePath = dbFile => dbFile.replace(/\.db$/i, '') + '.parse.db';
