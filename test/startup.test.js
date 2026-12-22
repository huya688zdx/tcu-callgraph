/** 启动顺序：端口先开、工程在后台打开；期间不给出半成品，重开沿用上次的画布。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchCdp } from '../scripts/lib/cdp.mjs';

const REPO = path.resolve(import.meta.dirname, '..');

/** 足够大的工程，保证服务监听之后还要解析一阵。 */
function largeProject(t, files = 500) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-startup-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'src');
  for (let i = 0; i < files; i++) {
    const dir = path.join(root, `m${i % 20}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `f${i}.c`), Array.from({ length: 12 }, (_, k) =>
      `void Fn${i}_${k}(int x)\n{\n    int r = x;\n    Fn${i}_${k + 1}(r);\n    Fn${(i + 1) % files}_0(r + ${k});\n}\n`).join('\n'));
  }
  fs.writeFileSync(path.join(root, 'main.c'), 'void Fn0_0(int);\nint main(void)\n{\n    Fn0_0(1);\n    return 0;\n}\n');
  return { root, db: path.join(base, 'cg.db') };
}

async function start(t, { root, db }, entry = 'src/launch.js') {
  const child = fork(path.join(REPO, entry), [root, '0'], { cwd: REPO, env: { ...process.env, CALLGRAPH_DB: db }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const messages = [], exit = once(child, 'exit');
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log += data; });
  child.on('message', message => messages.push(message));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await exit; } });
  const until = async (key) => {
    while (!messages.some(message => key in message)) {
      const [event] = await Promise.race([once(child, 'message'), exit.then(() => ['exit'])]);
      if (event === 'exit' && !messages.some(message => key in message)) throw new Error(`服务提前退出\n${log}`);
    }
    return messages.find(message => key in message);
  };
  const { port } = await until('ready');
  const url = `http://127.0.0.1:${port}`;
  const get = async (route) => { const res = await fetch(url + route); return { status: res.status, body: await res.json() }; };
  const post = (route, body) => fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(res => res.json());
  // 与 Electron 相同：断开 IPC 让服务自己收尾。
  const stop = async () => { child.disconnect(); await exit; };
  return { child, url, get, post, until, exit, stop, messages, log: () => log };
}

test('端口先开：页面与进度立即可用，依赖工程的接口等解析完才回答完整结果', async (t) => {
  const project = largeProject(t);
  for (const entry of ['src/launch.js', 'src/server.js']) {
    fs.rmSync(project.db, { force: true });
    fs.rmSync(project.db.replace('.db', '.parse.db'), { force: true });
    const srv = await start(t, project, entry);
    const first = (await srv.get('/api/startup?canvas=1')).body;
    assert.equal(first.ready, false, '此时工程还没有打开');
    assert.equal(first.canvas, undefined, '第一次打开没有上次的画布');
    assert.equal(first.project.path, project.root);
    assert.equal((await fetch(srv.url + '/')).status, 200);
    assert.equal((await fetch(srv.url + '/lib/startup.js')).status, 200);
    const pending = Promise.all(['/api/stats?summary=1', '/api/tree', '/api/project', '/api/view?root=main.c::main&up=0&down=1'].map(srv.get));
    const write = srv.post('/api/overlay', { nodeId: 'main.c::main', data: { note: '解析期间提交' } });
    const phases = new Set();
    for (let state = first; !state.ready; state = (await srv.get('/api/startup')).body) {
      phases.add(state.phase);
      assert.ok(state.done <= state.total, '进度不会超过总数');
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.ok(phases.has('extract'), `进度来自实际解析：${[...phases]}`);
    const [stats, tree, info, view] = await pending;
    assert.equal(stats.body.stats.functions, 500 * 12 + 1);
    assert.equal(stats.body.stats.files, 501);
    assert.equal(tree.body.children.length, 21);
    assert.equal(info.body.path, project.root);
    assert.deepEqual(view.body.nodes.map(node => node.name).sort(), ['Fn0_0', 'main']);
    assert.equal((await write).ok, true, '等到工程就绪后正常写入');
    assert.equal((await srv.get('/api/view?root=main.c::main&up=0&down=0')).body.nodes[0].note, '解析期间提交');
    assert.deepEqual(srv.messages.map(message => Object.keys(message)[0]), ['ready', 'opened']);
    await srv.stop();
  }
});

test('重开后显示上次的画布，内容没变时沿用原排版，图变了才重排', async (t) => {
  const project = largeProject(t, 60);
  let srv = await start(t, project);
  await srv.until('opened');
  const id = (await srv.get('/api/project')).body.id;
  const base = await srv.post('/api/view?up=0&down=1&canvas=show', { projectId: id, roots: ['main.c::main'] });
  // 逐步添加得到的排版与从头排版不同，重开必须看到前者。
  const expansions = [{ root: 'm0/f0.c::Fn0_3', up: 0, down: 2 }];
  const { nodes, edges, width, height, layoutDirection, groupMode, groups, containers, layoutSlots } = base;
  const grown = await srv.post('/api/view?up=0&down=1&canvas=show', { projectId: id, roots: ['main.c::main'], expansions,
    previous: { projectId: id, nodes, edges, width, height, layoutDirection, groupMode, groups, containers, layoutSlots } });
  assert.ok(grown.nodes.length > base.nodes.length);
  await srv.get('/api/view?root=m1/f1.c::Fn1_0&up=0&down=1');
  await srv.stop();

  srv = await start(t, project);
  const { canvas } = (await srv.get('/api/startup?canvas=1')).body;
  // 工程小，读到时可能已经就绪，那时不再附带预览。
  if (canvas) assert.deepEqual(canvas, grown, '只记主画布，不含别处查询的视图');
  const again = await srv.post('/api/view?up=0&down=1&canvas=restore', { projectId: id, roots: ['main.c::main'], expansions });
  assert.deepEqual(again, grown);
  await srv.stop();

  fs.appendFileSync(path.join(project.root, 'm0/f0.c'), '\nvoid Extra(void)\n{\n    Fn0_3(0);\n}\n');
  srv = await start(t, project);
  const same = await srv.post('/api/view?up=0&down=1&canvas=restore', { projectId: id, roots: ['main.c::main'], expansions });
  assert.deepEqual(same, grown, '改动不涉及画布上的函数');
  await srv.stop();

  const file = path.join(project.root, 'm0/f0.c');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Fn0_4(r);', 'Fn0_4(r);\n    Renamed(r);'));
  srv = await start(t, project);
  const changed = await srv.post('/api/view?up=0&down=2&canvas=restore', { projectId: id, roots: ['main.c::main'], expansions });
  assert.notDeepEqual(changed.edges, grown.edges);
  assert.match(srv.log(), /重新提取 1 个文件/);
  await srv.stop();
});

test('工程打不开时说明原因并以失败退出，等待中的请求不会悬空', async (t) => {
  const project = largeProject(t, 1);
  const srv = await start(t, { ...project, root: path.join(project.root, 'missing') });
  const waiting = srv.get('/api/stats').catch(() => null);
  assert.match((await srv.until('failed')).failed, /路径不存在/);
  const reply = await waiting;
  if (reply) assert.deepEqual([reply.status, reply.body.ok], [503, false]);
  assert.equal((await srv.exit)[0], 1);
  assert.ok(!srv.messages.some(message => message.opened));
});

test('页面先画上次的画布并标明状态，就绪后原位换成正式结果', async (t) => {
  const project = largeProject(t);
  const open = async (srv, probe) => {
    const page = await launchCdp({ url: 'about:blank', width: 1200, height: 800, timeoutMs: 60000 });
    t.after(() => page.close());
    await page.send('Page.enable');
    if (probe) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: probe });
    await page.send('Page.navigate', { url: srv.url });
    await page.waitFor(`(async () => { const { state } = await import('/lib/state.js'); return !!state.view && document.getElementById('openingBar').hidden; })()`, { timeoutMs: 60000 });
    return page;
  };
  let srv = await start(t, project);
  let page = await open(srv);
  await page.evaluate(`(async () => {
    const { hooks } = await import('/lib/hooks.js'), { cam } = await import('/lib/state.js');
    await hooks.loadView(['main.c::main'], { up: 0, down: 3 });
    Object.assign(cam, { x: 140, y: 90, k: 0.75 });
    await (await import('/lib/live.js')).savePage(true);
  })()`);
  await page.close();
  await srv.stop();

  // 让服务有解析可做，预览才会停留。
  for (let i = 0; i < 20; i++) for (const name of fs.readdirSync(path.join(project.root, `m${i}`))) fs.appendFileSync(path.join(project.root, `m${i}`, name), '\n/* 改动 */\n');
  srv = await start(t, project);
  page = await open(srv, `document.addEventListener('DOMContentLoaded', async () => {
    window.seen = [];
    const { state, cam } = await import('/lib/state.js');
    const look = () => {
      const opening = document.body.classList.contains('opening');
      if (state.view) {
        const n = state.view.nodes.find(node => node.id === 'main.c::main');
        const entry = JSON.stringify([opening, state.view.nodes.length, n && [n.x * cam.k + cam.x, n.y * cam.k + cam.y].map(Math.round)]);
        if (window.seen.at(-1) !== entry) window.seen.push(entry);
        if (opening) window.bar = [document.getElementById('openingText').textContent, document.querySelector('header').inert];
      }
      requestAnimationFrame(look);
    };
    look();
  });`);
  await new Promise(resolve => setTimeout(resolve, 300));
  const seen = (await page.evaluate('window.seen')).map(entry => JSON.parse(entry));
  assert.deepEqual(seen.map(([opening]) => opening), [true, false], '先预览，后正式');
  assert.deepEqual(seen[1].slice(1), seen[0].slice(1), '同一组节点，屏幕位置不变');
  const [text, inert] = await page.evaluate('window.bar');
  assert.match(text, /上次的画布/);
  assert.equal(inert, true, '预览期间不能编辑');
  assert.equal(await page.evaluate(`document.querySelector('header').inert`), false);
});
