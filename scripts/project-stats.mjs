/**
 * 保密工程的规模统计：node scripts/project-stats.mjs <工程目录>
 *
 * 只输出一份 JSON，值全部是数字。不输出源码，也不输出任何文件、目录、函数、车型的名字或路径。
 * 不联网，不启动服务，不写工程目录；解析缓存放在系统临时目录的一次性数据库里，结束时删除。
 * 出错时只给出步骤编号，因为错误文字里可能带有路径和名字。
 * 随时可以用 Ctrl+C 停止：解析在工作线程里进行，主线程收到信号就结束它、删掉临时数据库，以退出码 1 结束。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

if (isMainThread) supervise();
else await measure(workerData);

/** 主线程：检查参数、建临时目录、处理信号，最后输出结果。 */
function supervise() {
  let step = 1, temporary = '', worker = null, finished = false;
  const finish = async (data, code) => {
    if (finished) return;
    finished = true;
    // 先结束线程，Windows 上数据库文件关闭以后才能删除。
    await worker?.terminate().catch(() => {});
    try { if (temporary) fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 留给系统清理临时目录 */ }
    fs.writeSync(1, JSON.stringify(data, null, 2) + '\n');
    process.exit(code);
  };
  const fail = () => finish({ error: step }, 1);
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, fail);

  // 步骤 1：参数是不是一个能读的目录。
  const root = path.resolve(process.argv[2] || '');
  if (!process.argv[2] || !fs.statSync(root).isDirectory()) return void fail();

  // 步骤 2：临时目录。
  step = 2;
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stats-'));
  // 解析过程的提示会带文件名，线程的输出接过来但不显示。
  worker = new Worker(new URL(import.meta.url), { workerData: { root, temporary }, stdout: true, stderr: true });
  worker.on('message', (message) => {
    if (message.step) step = message.step;
    else finish(message.result, 0);
  });
  worker.on('error', fail);
  worker.on('exit', fail);
}

/** 工作线程：打开两次工程并统计。出错时直接抛出，由主线程给出步骤编号。 */
async function measure({ root, temporary }) {
  const { decodeSource, loadModel, rebuildIndex, scanSources } = await import('../src/core/index.js');
  const { getParser } = await import('../src/core/parsers/registry.js');
  const { parseProjectDef } = await import('../src/core/project-def.js');
  const { cacheKey, openStore } = await import('../src/core/store.js');
  const enter = step => parentPort.postMessage({ step });
  const store = openStore({ dbPath: path.join(temporary, 'stats.db') });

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
  enter(3);
  const cold = await open();
  enter(4);
  const warm = await open();

  // 步骤 5：统计。
  enter(5);
  const { model, defs } = warm, { dimensions = [], table } = model.variants || {};
  const rows = table?.rows || [], matched = rows.filter(row => row.directory);
  const listed = new Set(rows.flatMap(row => row.directories ?? [row.directory]));
  const home = dimensions.findIndex(({ entries }) => entries.some(([dir]) => listed.has(dir)));
  /** 维度里没有任何目录写进表的取值 */
  const unlisted = ({ values, entries }) => values.filter((_, i) => !entries.some(([dir, at]) => at === i && listed.has(dir)));
  // 读不出来的已计入 unreadFiles。
  const sections = defs.flatMap(({ abs }) => { try { return parseProjectDef(decodeSource(fs.readFileSync(abs))); } catch { return []; } });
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
  store.close();
  parentPort.postMessage({ result });
}
