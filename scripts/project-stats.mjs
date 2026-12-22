/**
 * 保密工程的规模统计：node scripts/project-stats.mjs <工程目录>
 *
 * 只输出一份 JSON，值全部是数字。不输出源码，也不输出任何文件、目录、函数、车型的名字或路径。
 * 不联网，不启动服务，不写工程目录；解析缓存放在系统临时目录的一次性数据库里，结束时删除。
 * 「改一个源文件后重开」用临时目录里的一份副本代替原文件，工程本身不动。
 * 出错时只给出步骤编号，因为错误文字里可能带有路径和名字。
 * 随时可以用 Ctrl+C 停止：解析在工作线程里进行，主线程收到信号就结束它、删掉临时数据库，以退出码 1 结束。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

if (isMainThread) await supervise();
else await measure(workerData);

/** 主线程：检查参数、建临时目录、处理信号，依次开线程测量，最后输出结果。 */
async function supervise() {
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
  /** 每次打开各用一个新线程，与重新启动后打开工程一样，代码没有预热过。线程结束时数据库已经关闭。 */
  const run = phase => new Promise((resolve) => {
    if (finished) return;
    let result;
    // 解析过程的提示会带文件名，线程的输出接过来但不显示。
    worker = new Worker(new URL(import.meta.url), { workerData: { root, temporary, phase }, stdout: true, stderr: true });
    worker.on('message', (message) => {
      if (message.step) step = message.step;
      else result = message.result;
    });
    worker.on('error', fail);
    worker.on('exit', () => (result ? resolve(result) : fail()));
  });
  // 步骤 3 到 6：冷打开、缓存打开、统计、改一个源文件后打开。
  const cold = await run('cold'), { openMs, ...counts } = await run('cached'), edited = await run('edited');
  finish({ ...counts, openMs: { cold: cold.openMs, cached: openMs, edited: edited.openMs }, filesReparsedAfterEdit: edited.extracted }, 0);
}

/** 工作线程：打开一次工程，缓存打开之后接着统计。出错时直接抛出，由主线程给出步骤编号。 */
async function measure({ root, temporary, phase }) {
  const { decodeSource, openModel, rebuildIndex, scanSources } = await import('../src/core/index.js');
  const { pack, unpack } = await import('../src/core/pack.js');
  const { FactsCache } = await import('../src/core/parsers/facts-cache.js');
  const { getParser } = await import('../src/core/parsers/registry.js');
  const { parseProjectDef } = await import('../src/core/project-def.js');
  const { cacheKey, openStore } = await import('../src/core/store.js');
  const enter = step => parentPort.postMessage({ step });
  enter({ cold: 3, cached: 4, edited: 6 }[phase]);
  const store = openStore({ dbPath: path.join(temporary, 'stats.db') });

  /** 大小居中的源文件加上一个函数，写到临时目录，扫描到它时换成这一份。 */
  function editedCopy() {
    const sources = scanSources(root).filter(file => !file.isHeader).sort((a, b) => a.bytes - b.bytes);
    const file = sources[sources.length >> 1], abs = path.join(temporary, 'edited');
    if (!file) return null;
    fs.writeFileSync(abs, Buffer.concat([fs.readFileSync(file.abs), Buffer.from('\nvoid cg_stats_added(void)\n{\n    cg_stats_target();\n}\n')]));
    const { size: bytes, mtimeMs, ctimeMs } = fs.statSync(abs);
    return { ...file, abs, bytes, mtimeMs, ctimeMs };
  }

  /** 与服务端打开工程走同样的步骤：列文件、算 key、读缓存，没有就增量解析，打包交给主线程再建索引。 */
  async function open(edited) {
    const started = performance.now(), warnings = [], defs = [];
    const files = scanSources(root, warnings, defs).map(file => (file.rel === edited?.rel ? edited : file));
    const key = cacheKey([...files, ...defs], '', getParser('builtin').cacheKey(root, {}));
    const stored = await store.openCachedModel(key);
    if (stored) return { model: rebuildIndex(stored.model), defs, cached: true, ms: performance.now() - started };
    const cache = new FactsCache(path.join(temporary, 'stats.parse.db'));
    const { model: parsed, extracted, save } = await openModel(root, { files, warnings, defs }, { parserId: 'builtin', cache });
    const model = rebuildIndex(unpack(pack(parsed, { tree: true }))), ms = performance.now() - started;
    // 写缓存不妨碍使用，和服务端一样不计时。
    save();
    cache.close();
    if (!model.warnings.length) store.putCachedModel(key, model);
    return { model, defs, extracted, cached: false, ms };
  }
  const edited = phase === 'edited' ? editedCopy() : null;
  const { model, defs, extracted, cached, ms } = await open(edited);
  const openMs = phase === 'cached' ? (cached ? Math.round(ms) : -1) : phase === 'edited' && !edited ? -1 : Math.round(ms);
  if (phase !== 'cached') {
    store.close();
    return void parentPort.postMessage({ result: { openMs, extracted: edited ? extracted : -1 } });
  }

  // 步骤 5：统计。
  enter(5);
  const { dimensions = [], table } = model.variants || {};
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
    openMs,
  };
  store.close();
  parentPort.postMessage({ result });
}
