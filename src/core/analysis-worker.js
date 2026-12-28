import { parentPort } from 'node:worker_threads';
// 每种任务各有一个线程，只加载自己要用的模块。扫描线程因此能在几毫秒内开始工作。

async function restoreModel(model) {
  if (model._sourceBuffers) {
    const { SnapshotBuffers } = await import('./git-compare.js');
    const { repoRoot, entries } = model._sourceBuffers;
    model._sourceBuffers = new SnapshotBuffers(repoRoot, entries);
  }
  return (await import('./index.js')).rebuildIndex(model);
}

let flowModels = [];
let taskModel;
const jobs = {
  async scan(root) {
    const { scanSources } = await import('./source-files.js');
    const warnings = [], defs = [];
    return { files: scanSources(root, warnings, defs), warnings, defs };
  },
  /** 构建配置编译了 inside 里的源文件：它们属于哪些车型。识别要看没有编译的那些文件，所以按整个工程重来一遍。 */
  async vehicles({ root, inside }) {
    const { scanSources } = await import('./source-files.js');
    const { detectProjectVariants, variantIndex } = await import('./variants.js');
    const defs = [], files = scanSources(root, [], defs), variants = detectProjectVariants(files, { defs }), space = variantIndex(variants);
    const compiled = new Set(inside);
    const used = new Set(files.filter(file => !file.isHeader && compiled.has(file.rel)).flatMap(file => space.tag(file.rel).split('/')));
    return { total: (variants?.dimensions ?? []).reduce((n, { values }) => n + values.length, 0), rest: space.rests[0] ?? '',
      vehicles: (variants?.dimensions ?? []).flatMap(({ values }) => values.filter(value => used.has(value))) };
  },
  async outside({ files, query }) {
    const { findDefinitions } = await import('./definitions.js');
    return findDefinitions(files, query);
  },
  async compare(args) {
    const { compareProjects } = await import('./compare.js');
    const result = await compareProjects(...args);
    for (const model of [result.model, result.beforeModel, result.afterModel]) delete model._index;
    return result;
  },
  async dataflow(model) {
    const { buildDataflowIndex } = await import('./dataflow.js');
    return buildDataflowIndex(await restoreModel(model));
  },
  async layout([nodes, edges, options]) {
    const { cachedLayout } = await import('./layout-cache.js');
    return cachedLayout(nodes, edges, options, { share: true });
  },
  async cache({ model, maxBytes }) {
    const { packModel } = await import('./model-cache.js');
    return packModel(model, maxBytes);
  },
  async task({ model, from, onlyIds, callOrders, headerId }) {
    const { detectTasks, readFunctionHeaderComment } = await import('./detect-tasks.js');
    if (model) taskModel = await restoreModel(model);
    return headerId ? readFunctionHeaderComment(taskModel, taskModel._index.byId.get(headerId))
      : detectTasks(taskModel, from, { onlyIds, callOrders });
  },
  async flowchart({ models, id, opts, cachedHash }) {
    const { buildFlowchart, flowchartCacheHash } = await import('./flowchart.js');
    flowModels = await Promise.all(models.map((model, i) => model === undefined ? flowModels[i] : model && restoreModel(model)));
    const [model, otherModel] = flowModels;
    const fn = model._index.byId.get(id);
    const options = { ...opts, otherModel, otherFn: otherModel?._index.byId.get(id) };
    const hash = flowchartCacheHash(model, fn, options);
    if (hash === cachedHash) return { hash };
    return { hash, data: await buildFlowchart(model, fn, options) };
  },
};

parentPort.on('message', async ({ kind, args }) => {
  try {
    parentPort.postMessage({ data: await jobs[kind](args) });
  } catch (error) {
    parentPort.postMessage({ error: error.message || String(error) });
  }
});
