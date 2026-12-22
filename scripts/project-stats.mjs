/**
 * 保密工程的规模统计：node scripts/project-stats.mjs <工程目录>
 *
 * 只输出一份 JSON，值全部是数字。不输出源码，也不输出任何文件、目录、函数、车型的名字或路径。
 * 不联网，不启动服务，不写工程目录；解析缓存放在系统临时目录的一次性数据库里，结束时删除。
 * 出错时只给出步骤编号，因为错误文字里可能带有路径和名字。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeSource, loadModel, rebuildIndex, scanSources } from '../src/core/index.js';
import { getParser } from '../src/core/parsers/registry.js';
import { parseProjectDef } from '../src/core/project-def.js';
import { cacheKey, openStore } from '../src/core/store.js';

const write = data => fs.writeSync(1, JSON.stringify(data, null, 2) + '\n');
// 解析过程的提示会带文件名，一律不显示。
for (const name of ['log', 'info', 'warn', 'error', 'debug']) console[name] = () => {};
process.removeAllListeners('warning');

let step = 1, temporary = '', store = null;
const cleanup = () => {
  try { store?.close(); } catch { /* 已关闭 */ }
  store = null;
  if (temporary) fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5 });
  temporary = '';
};
const fail = () => {
  cleanup();
  write({ error: step });
  process.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, fail);

// 步骤 1：参数是不是一个能读的目录。
const root = path.resolve(process.argv[2] || '');
if (!process.argv[2] || !fs.statSync(root).isDirectory()) fail();

// 步骤 2：临时数据库。
step = 2;
temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stats-'));
store = openStore({ dbPath: path.join(temporary, 'stats.db') });

/** 与服务端打开工程走同样的步骤：列文件、算 key、读缓存，没有就解析并写入缓存。 */
async function open() {
  const started = performance.now(), warnings = [], defs = [];
  const files = scanSources(root, warnings, defs);
  const key = cacheKey([...files, ...defs], '', getParser('builtin').cacheKey(root, {}));
  const cached = store.getCachedModel(key);
  const model = cached ? rebuildIndex(cached) : await loadModel(root, { files, warnings, defs }, { parserId: 'builtin' });
  if (!cached && !model.warnings.length) store.putCachedModel(key, model);
  return { model, defs, cached: !!cached, ms: Math.round(performance.now() - started) };
}
// 步骤 3、4：冷打开与缓存打开。
step = 3;
const cold = await open();
step = 4;
const warm = await open();

// 步骤 5：统计。
step = 5;
const { model, defs } = warm, { dimensions = [], table } = model.variants || {};
const rows = table?.rows || [], matched = rows.filter(row => row.directory);
const listed = new Set(rows.flatMap(row => row.directories ?? [row.directory]));
const home = dimensions.findIndex(({ entries }) => entries.some(([dir]) => listed.has(dir)));
/** 维度里没有任何目录写进表的取值 */
const unlisted = ({ values, entries }) => values.filter((_, i) => !entries.some(([dir, at]) => at === i && listed.has(dir)));
const sections = defs.flatMap(({ abs }) => parseProjectDef(decodeSource(fs.readFileSync(abs))));
const targets = new Map();
for (const edge of model.edges) if (edge.kind !== 'var' && edge.variants) {
  if (!targets.has(edge.siteId)) targets.set(edge.siteId, new Set());
  targets.get(edge.siteId).add(edge.to);
}
const result = {
  files: model.files.length,
  functions: model.functions.length,
  duplicateFunctionNames: [...model._index.byName.values()].filter(list => list.length > 1).length,
  unreadFiles: model.warnings.length,
  vehicleDimensions: dimensions.length,
  // 每个维度各有多少个取值有目录
  vehiclesByDirectory: dimensions.map(({ values }) => values.length),
  projectDef: {
    files: defs.length,
    sections: sections.length,
    // 全部节的数据行、其中属于机种表的行、对上目录的行
    rowsInFile: sections.reduce((sum, section) => sum + section.rows.length, 0),
    vehicleRows: rows.length,
    rowsWithDirectory: matched.length,
    // 从 0 数起；没有认出机种表时为 -1
    keyColumn: table ? table.column : -1,
    columns: rows.reduce((max, { cells }) => Math.max(max, cells.length), 0),
    // 机种表对应 vehiclesByDirectory 的第几个维度，-1 表示没有
    dimension: home,
    directoriesNotListed: home < 0 ? 0 : unlisted(dimensions[home]).length,
  },
  // 同一处调用在不同车型下各有各的目标
  callsWithTargetPerVehicle: [...targets.values()].filter(set => set.size > 1).length,
  openMs: { cold: cold.ms, cached: warm.cached ? warm.ms : -1 },
};
cleanup();
write(result);
