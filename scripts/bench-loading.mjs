/**
 * 打开工程的性能测量，结果记录在 docs/大工程加载性能验证.md。
 *
 *   node scripts/bench-loading.mjs [--modules 60] [--vehicles 6] [--vehicle-files 0] [--project-def] [--dir <现有工程>] [--runs 3] [--quick] [--repo <另一份代码>]
 *
 * 依次测量：冷启动、未改动重开、只改时间戳、改一个源文件、改一个头文件、改一个车型的宏、改一行机种一览表（有 --project-def 时），再测首次出图、搜索和文件树。
 * 每次都启动新的服务进程，从起进程开始计时。--dir 的工程先复制到临时目录，不改动原文件。
 * --quick 只测冷启动、未改动重开和改一个源文件。
 * --repo 指向另一份代码（如改动前的检出），用同一份工程比较前后。
 */
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf('--' + name); return i < 0 ? fallback : args[i + 1]; };
const repo = path.resolve(option('repo', path.join(HERE, '..')));
const runs = Number(option('runs', 3));
const entry = ['src/launch.js', 'src/server.js'].map(file => path.join(repo, file)).find(file => fs.existsSync(file));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-bench-'));
const root = path.join(work, 'src'), db = path.join(work, 'callgraph.db');
process.once('exit', () => fs.rmSync(work, { recursive: true, force: true }));
if (option('dir')) fs.cpSync(path.resolve(option('dir')), root, { recursive: true, filter: file => path.basename(file) !== '.git' });
else execFileSync(process.execPath, [path.join(HERE, 'gen-tcu.mjs'), root, '--modules', option('modules', '60'), '--files', '16', '--fns', '10',
  '--vehicles', option('vehicles', '6'), '--vehicle-files', option('vehicle-files', '0'), ...(args.includes('--project-def') ? ['--project-def'] : [])]);

const listed = fs.readdirSync(root, { recursive: true }).filter(file => /\.(?:c|h|cc|cpp|hh|hpp)$/i.test(file)).sort();
const sizeOf = file => fs.statSync(path.join(root, file)).size;
const middle = list => list.sort((a, b) => sizeOf(a) - sizeOf(b))[Math.floor(list.length / 2)];
const source = middle(listed.filter(file => /\.(?:c|cc|cpp)$/i.test(file)));
const header = middle(listed.filter(file => /\.(?:h|hh|hpp)$/i.test(file)));

/** 服务进程连同子进程此刻占用的物理内存（MB），仅 Linux 可读。有的版本在子进程里解析，只看服务进程会漏掉。 */
function treeMemory(pid) {
  const pids = [pid];
  let kb = 0;
  for (const id of pids) {
    try {
      kb += Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${id}/status`, 'utf8'))[1]);
      for (const task of fs.readdirSync(`/proc/${id}/task`)) {
        pids.push(...fs.readFileSync(`/proc/${id}/task/${task}/children`, 'utf8').split(' ').filter(Boolean).map(Number));
      }
    } catch { /* 读取时恰好退出 */ }
  }
  return Math.round(kb / 1024);
}

async function open(inspect) {
  const started = performance.now(), at = {};
  const child = fork(entry, [root, '0'], { cwd: repo, env: { ...process.env, CALLGRAPH_DB: db }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let log = '', memory = 0;
  const sampling = setInterval(() => { memory = Math.max(memory, treeMemory(child.pid)); }, 25);
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log += data; });
  const exit = once(child, 'exit');
  const port = await new Promise((resolve, reject) => {
    let port;
    child.on('message', (message) => {
      if (message.ready) {
        at.listen = performance.now() - started;
        port = message.port;
        // 改动前的版本解析完才监听，没有 opened 消息。
        if (!entry.endsWith('launch.js')) at.opened = at.listen;
      }
      if (message.opened) at.opened = performance.now() - started;
      if (at.opened) resolve(port);
    });
    void exit.then(() => reject(new Error(`服务提前退出\n${log}`)));
  });
  const result = { listen: Math.round(at.listen), opened: Math.round(at.opened),
    extracted: /重新提取 (\d+) 个文件/.exec(log)?.[1], ...(inspect && await inspect(`http://127.0.0.1:${port}`)) };
  // 等缓存落盘后再结束，下一轮才是真正的重开。落盘占用的内存也算在内。
  await new Promise(resolve => setTimeout(resolve, 1500));
  clearInterval(sampling);
  result.memory = memory;
  child.disconnect();
  await exit;
  return result;
}

const median = (list, key) => list.map(item => item[key]).sort((a, b) => a - b)[Math.floor(list.length / 2)];
const rows = [];
async function measure(name, prepare, times = runs) {
  const results = [];
  for (let i = 0; i < times; i++) {
    prepare?.(i);
    results.push(await open());
  }
  rows.push({ 场景: name, '开始监听 ms': median(results, 'listen'), '工程就绪 ms': median(results, 'opened'),
    重新提取的文件: results.at(-1).extracted ?? '', '峰值内存 MB': median(results, 'memory') || '' });
}
const append = (file, text) => fs.appendFileSync(path.join(root, file), text);
const reset = () => { for (const file of fs.readdirSync(work)) if (file !== 'src') fs.rmSync(path.join(work, file), { recursive: true, force: true }); };

await measure('冷启动', reset, Math.min(runs, 2));
await measure('未改动重开', null);
const quick = args.includes('--quick');
if (!quick) await measure('只改时间戳', () => fs.utimesSync(path.join(root, source), new Date(), new Date()));
await measure(`改一个源文件 ${source}`, i => append(source, `\nvoid Bench_Added${i}(void)\n{\n    Bench_Target();\n}\n`));
if (!quick) await measure(`改一个头文件 ${header}`, i => append(header, `\n#define BENCH_ADDED_${i} 1\n`));
// 合成工程的车型头文件：改掉公共代码也在用的宏，牵连用到它的文件。
const vehicleHeader = !option('dir') && listed.find(file => /veh_cfg\.h$/.test(file));
if (vehicleHeader) await measure(`改一个车型的宏 ${vehicleHeader}`, (i) => {
  const file = path.join(root, vehicleHeader);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/(#define SHIFT_LOOKUP\(x\) )\w+/, `$1Bench_Lookup${i}`));
});

const table = path.join(root, 'cfg/Project.def');
if (fs.existsSync(table)) await measure('改一行机种一览表', i => fs.appendFileSync(table, `    Y90${i}      F21_90${i}       90${i}   ZZ\n`));

const queries = await open(async (url) => {
  const timed = async (route) => {
    const from = performance.now(), body = await (await fetch(url + route)).text();
    return { ms: Math.round((performance.now() - from) * 10) / 10, kb: Math.round(body.length / 1024), body };
  };
  const { stats } = JSON.parse((await timed('/api/stats?summary=1')).body);
  const view = await timed('/api/view?up=0&down=1'), again = await timed('/api/view?up=0&down=1');
  const tree = await timed('/api/tree?compact=1'), found = [];
  for (const q of ['get', 'main', 'zzzz']) found.push(await timed('/api/search?q=' + q));
  return { stats, view, again, tree, search: Math.max(...found.map(item => item.ms)) };
});

console.log(`${repo}\nNode.js ${process.version}，${os.availableParallelism()} 核，${listed.length} 个文件，${queries.stats.functions} 个函数，` +
  `${queries.stats.edges} 条关系，${queries.stats.macros} 个宏，源码 ${(listed.reduce((sum, file) => sum + sizeOf(file), 0) / 1048576).toFixed(1)} MB`);
console.table(rows);
console.table([{ '首次出图 ms': queries.view.ms, '再次出图 ms': queries.again.ms, '文件树 ms': queries.tree.ms, '文件树 KB': queries.tree.kb, '搜索最慢 ms': queries.search }]);
