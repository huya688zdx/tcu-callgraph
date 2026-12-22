import { parentPort, workerData } from 'node:worker_threads';
import { pack, unpack } from '../pack.js';
import { extractGroup, openEnvironment, outlineHeader } from './builtin-facts.js';
import { packChunk } from './builtin-facts-codec.js';

const { options } = workerData;
const exported = new Map();
let context;

const setup = {
  environment(data) { context = { ...openEnvironment(data), options, exportsOf: rel => exported.get(rel) }; },
  enums(list) { for (const [rel, values] of list) exported.set(rel, values); },
};

const jobs = {
  outline: files => ({ data: pack(files.map(outlineHeader), { tree: true }) }),
  extract(groups) {
    const items = groups.flatMap(group => extractGroup(group, context));
    // 有警告的文件没有事实，排在后面以免打乱序号。
    const done = items.filter(item => !item.facts.warning), failed = items.filter(item => item.facts.warning);
    return { data: { ...(done.length && packChunk(done)),
      items: [...done.map(({ rel, hash }) => ({ rel, hash })), ...failed.map(({ rel, facts }) => ({ rel, warning: facts }))] } };
  },
};

parentPort.on('message', ({ setup: news, kind, args }) => {
  try {
    for (const item of news) setup[item.kind](unpack(item.bytes));
    parentPort.postMessage(jobs[kind](args));
  } catch (error) {
    parentPort.postMessage({ error: error.stack || String(error) });
  }
});
