import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { launchServer } from '../scripts/lib/server.mjs';
import { displayEdgeLabels, normalizeLabels } from '../src/core/labels.js';
import { callCountChange, edgeDirection, isDataEdge } from '../web/lib/edge-flow.js';
import { EDGE_FIELDS, NODE_FIELDS, outsideCounts, packView, undrawnRelations, unpackView } from '../web/lib/light-view.js';
import { nodeTag } from '../web/lib/node-tag.js';
import { tellApart } from '../web/lib/same-name.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (url) => fs.readFileSync(path.join(root, url.startsWith('/core/') ? 'src' : 'web', url), 'utf8');

/** 可重复的随机数。 */
function random(seed) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** 随机画布：同名函数、三种读写方向、同一对函数的多条线、标签、说明、比较颜色和车型都会出现。 */
function randomView(rnd) {
  const pick = (list) => list[Math.floor(rnd() * list.length)], some = (p, value) => (rnd() < p ? value : {});
  const at = () => Math.round(rnd() * 30000) / 10, files = Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_, i) => `vehicle/V${i % 3}/app/file_${i}.c`);
  const nodes = Array.from({ length: 1 + Math.floor(rnd() * 40) }, (_, i) => {
    const isVar = rnd() < 0.3, name = `${isVar ? 'g_sig' : 'Shift_Update'}${Math.floor(i / 2)}`, file = files[i % files.length];
    return { id: isVar ? `var::${file}::${name}${i}` : rnd() < 0.8 ? `${file}::${name}` + (i > files.length ? i : '') : `${file}::${name}@${i}`, name, file, line: 1 + Math.floor(rnd() * 900),
      x: at(), y: at(), w: 120 + at() / 30, h: 44, kind: isVar ? 'var' : 'fn', group: rnd() < 0.9 ? file : null, change: pick(['existing', 'existing', 'added', 'modified', 'deleted']),
      ...some(0.3, { note: `注意 <b>${i}</b> & "引号"` }), ...some(0.2, { variant: { label: 'Z144' } }), ...some(0.2, { color: '#ABCDEF' }), ...some(0.2, { params: ['a', 'b'] }),
      ...some(0.2, { displayName: `Alias_${i}` }), ...some(0.2, { taskEntry: true }), ...some(0.3, { taskPeriods: [{ task: `os.c::Task_${i % 4}`, us: pick([0, 1000, 10000]), kind: pick(['task', 'isr']), source: '循环任务' }] }),
      ...some(0.1, { previousTaskPeriods: [] }), ...(isVar && rnd() < 0.5 ? { typeText: 'uint16_t', crossPeriod: { writerUs: [1000], readerUs: [10000, 20000], hasIsr: rnd() < 0.5, protected: rnd() < 0.5 } } : {}) };
  });
  const edges = Array.from({ length: Math.floor(rnd() * 80) }, () => {
    const from = pick(nodes), vars = nodes.filter((n) => n.kind === 'var'), data = vars.length && rnd() < 0.4, to = data ? pick(vars) : pick(nodes);
    return { from: from.id, to: to.id, line: Math.floor(rnd() * 500), points: Array.from({ length: 2 + Math.floor(rnd() * 6) }, () => [at(), at()]),
      ...(data ? { kind: pick(['var', 'var', 'dataflow']), via: pick(['读', '写', '读写', '变量']) } : { kind: pick(['direct', 'direct', 'macro', 'fnptr', 'manual']) }),
      change: pick(['existing', 'added', 'deleted']), ...some(0.5, { callNumbers: [String(1 + Math.floor(rnd() * 9))] }), ...some(0.2, { resolution: 'possible', cond: 'MODE == 1' }),
      ...some(0.2, { calls: [{ line: 10 }, { line: 20, cond: 'A' }] }),
      ...some(0.3, { labels: normalizeLabels([{ preset: 'task', text: 'TASK:10ms', note: '说明', dx: 12, dy: -8 }, { preset: 'conn', num: 3 }, { preset: 'free', text: '看这里', border: null }].slice(Math.floor(rnd() * 3))) }) };
  });
  return { nodes, edges, width: 3000, height: 3000, root: nodes[0].id, roots: [nodes[0].id], comparison: rnd() < 0.3 ? { changePoints: [], projectPath: 'C:/Users/me/x' } : null, groupMode: 'file',
    groups: files.map((id, i) => ({ id, label: id.split('/').pop(), x: i, y: i, w: 100, h: 80, depth: 4, layoutDirection: 'RIGHT' })),
    containers: [{ id: '', label: 'proj', root: true, depth: 1, x: 0, y: 0, w: 9, h: 9 }, { id: 'vehicle', label: 'vehicle', depth: 2, x: 1, y: 1, w: 5.25, h: 5, kind: 'period-lane' }] };
}

test('轻量导出的画布数据：节点、连线方向、顺序、标签、说明和分组与原图一致', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const view = randomView(random(seed)), back = unpackView(JSON.parse(JSON.stringify(packView(view))));
    const nodeFacts = (v) => v.nodes.map((n) => ({ id: n.id, name: n.name, displayName: n.displayName, file: n.file, line: n.line, box: [n.x, n.y, n.w, n.h].map((x) => Math.round(x * 1e4)), kind: n.kind, group: n.group,
      change: n.change, note: n.note, color: n.color, tag: nodeTag(n), params: n.params, typeText: n.typeText, taskEntry: Boolean(n.taskEntry), taskPeriods: n.taskPeriods || [], prior: n.previousTaskPeriods, cross: n.crossPeriod }));
    const edgeFacts = (v) => v.edges.map((e) => ({ from: e.from, to: e.to, line: e.line, kind: e.kind, direction: edgeDirection(e), data: isDataEdge(e), change: e.change, resolution: e.resolution, cond: e.cond,
      points: e.points.flat().map((x) => Math.round(x * 1e4)), labels: displayEdgeLabels(e, normalizeLabels(e.labels), v) }));
    const boxes = (v) => [v.groups, v.containers].map((list) => list.map(({ id, label, x, y, w, h, kind, depth, root: top }) => ({ id, label, x, y, w, h, kind, depth, top })));
    assert.deepEqual(nodeFacts(back), nodeFacts(view), `seed ${seed}`);
    assert.deepEqual(edgeFacts(back), edgeFacts(view), `seed ${seed}`);
    assert.deepEqual(boxes(back), boxes(view), `seed ${seed}`);
    assert.equal(back.root, view.root);
    assert.equal(Boolean(back.comparison), Boolean(view.comparison));
  }
});

test('画布会画出来的字段都在轻量导出里登记过', () => {
  const look = source('/lib/scene-index.js').split('function lookValues')[1].split('\nfunction ')[0];
  const fields = (name) => new Set([...look.matchAll(new RegExp(`\\b${name}\\.(\\w+)`, 'g'))].map((m) => m[1]));
  // 这些字段换了写法：位置列、文件表、任务表和标签单独存放。
  const stored = { n: ['name', 'file', 'line', 'group', 'variant', 'taskPeriods', 'previousTaskPeriods', 'crossPeriod'], e: ['from', 'to', 'line', 'callNumbers'] };
  assert.deepEqual([...fields('n')].filter((f) => !NODE_FIELDS.includes(f) && !stored.n.includes(f)), []);
  assert.deepEqual([...fields('e')].filter((f) => !EDGE_FIELDS.includes(f) && !stored.e.includes(f)), []);
});

test('图外的数量按函数和变量分别去重，同一对函数多处调用只算一个', () => {
  const view = { nodes: [{ id: 'a.c::f' }, { id: 'var::g', kind: 'var' }], edges: [] };
  const call = (from, to, kind = 'direct') => ({ from, to, kind });
  const more = outsideCounts(view, [['a.c::f', { inEdges: [call('b.c::x', 'a.c::f'), call('b.c::x', 'a.c::f'), call('b.c::y', 'a.c::f')], outEdges: [call('a.c::f', 'var::g', 'var'), call('a.c::f', 'c.c::z')] }]],
    [{ id: 'var::g', writers: ['a.c::f', { id: 'b.c::x' }], readers: ['b.c::x', 'b.c::y'] }, { id: 'var::h', writers: ['a.c::f'], readers: ['a.c::f'] }]);
  assert.deepEqual([...more], [['a.c::f', [2, 1, 1, 1]], ['var::g', [0, 0, 1, 2]]]);
});

test('同名对象的位置：平时末两级，撞了才往上写，直到分得开', () => {
  assert.equal(tellApart('a/b/c.c', []), 'b/c.c');
  assert.equal(tellApart('a/b/c.c', ['a/x/c.c']), 'b/c.c');
  const files = ['FS/X3-6/app/ctrl.c', 'FS/X2-8-1/app/ctrl.c', 'app/ctrl.c'];
  assert.deepEqual(files.map((f) => tellApart(f, files)), ['X3-6/app/ctrl.c', 'X2-8-1/app/ctrl.c', 'app/ctrl.c']);
  assert.equal(tellApart('FS/X3-6/src/app/ctrl.c', ['FS/X5-1/src/app/ctrl.c']), 'X3-6/…/ctrl.c');
  assert.equal(tellApart('A/x/y/c.c', ['B/x/y/c.c', 'A/z/y/c.c']), 'A/x/y/c.c'); // 写成 A/…/c.c 会对上两个文件
  assert.equal(tellApart('FS\\X3\\app\\c.c', ['FS\\X2\\app\\c.c']), 'X3/app/c.c');
  const rnd = random(11), pick = (list) => list[Math.floor(rnd() * list.length)];
  for (let i = 0; i < 300; i++) {
    const all = [...new Set(Array.from({ length: 6 }, () => [...Array.from({ length: Math.floor(rnd() * 5) }, () => pick(['a', 'b', 'c'])), 'f.c'].join('/')))];
    assert.equal(new Set(all.map((f) => tellApart(f, all))).size, all.length, all.join(' '));
  }
});

test('都在图中却没有连线的关系单独带走，次数变化随比较画布带走', () => {
  const call = (from, to, kind = 'direct') => ({ from, to, kind });
  const view = { comparison: {}, nodes: ['a.c::f', 'a.c::g', 'b.c::h', 'var::v', 'var::w'].map((id) => ({ id, name: id.split('::').at(-1), file: 'a.c', x: 0, y: 0, w: 1, h: 1, kind: id.startsWith('var') ? 'var' : 'fn' })),
    edges: [{ ...call('a.c::f', 'a.c::g'), beforeCalls: [{}], afterCalls: [{}, {}, {}], points: [] }, { ...call('a.c::f', 'var::v', 'var'), via: '写', points: [], beforeCalls: [], afterCalls: [{}] }] };
  const details = [['a.c::f', { inEdges: [call('x.c::far', 'a.c::f')], outEdges: [call('a.c::f', 'a.c::g'), call('a.c::f', 'b.c::h'), call('a.c::f', 'b.c::h', 'macro')] }], ['b.c::h', { inEdges: [call('a.c::f', 'b.c::h')] }]];
  const undrawn = undrawnRelations(view, details, [{ id: 'var::v', writers: ['a.c::f'], readers: [{ id: 'a.c::g' }, 'x.c::far'] }, { id: 'var::gone', writers: ['a.c::f'], readers: [] }]);
  assert.deepEqual(Object.fromEntries(undrawn), { 'a.c::f': [[], ['b.c::h'], [], []], 'b.c::h': [['a.c::f'], [], [], []], 'var::v': [[], [], [], ['a.c::g']], 'a.c::g': [[], [], [], ['var::v']] });
  view.nodes.forEach((n) => { if (n.kind === 'var') n.id = `var::${n.name}`; });
  const back = unpackView(JSON.parse(JSON.stringify(packView(view, new Map(), undrawn))));
  assert.deepEqual(back.nodes[0].undrawn, [[], ['b.c::h'].map(() => back.nodes[2].id), [], []]);
  assert.deepEqual(back.edges.map((e) => e.count), [[1, 3], undefined]);
  assert.deepEqual(callCountChange({ kind: 'direct', locations: { before: { line: 1 }, after: null } }), [1, 0]);
});

// ---------------- 浏览器 ----------------

async function pages(t, target) {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return null; }
  const server = await launchServer({ target });
  t.after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-html-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = await launchCdp({ url: server.baseUrl, width: 1500, height: 900 }), offline = await launchCdp({ width: 1500, height: 900 });
  t.after(() => Promise.all([app.close(), offline.close()]));
  // 布局可能要算很久，不占着一次调用等，算完再取结果。
  const run = async (code) => {
    await app.evaluate(`window.__run=null;(async()=>{const {state,cam,THEME}=await import('/lib/state.js'),{hooks}=await import('/lib/hooks.js'),{draw}=await import('/lib/render.js'),{applySelection}=await import('/lib/selection-state.js'),{fit,stopCamAnim}=await import('/lib/camera.js');${code}})().then(value=>{window.__run={value}},error=>{window.__run={error:String(error.stack||error)}});0`);
    await app.waitFor('window.__run', { timeoutMs: 120000, interval: 50 });
    const { value, error } = await app.evaluate('window.__run');
    if (error) throw new Error(error);
    return value;
  };
  await app.waitFor('window.__cg?.view', { timeoutMs: 30000 });
  let count = 0;
  const open = async (options = '{}') => {
    const html = await run(`return (await import('/lib/html.js')).buildStandaloneHtml(${options});`), file = path.join(dir, `${++count}.html`);
    fs.writeFileSync(file, html);
    await offline.send('Page.navigate', { url: pathToFileURL(file).href });
    await offline.waitFor('window.__cg?.view');
    return html;
  };
  /**
   * 两边用同样大小的画布、同样的镜头和点选各画一次，返回是否相同。
   * 应用左下角是一排按钮，离线页把数量和缩放写在画布上。比较的是图本身，应用这一侧也照离线页的写法画。
   */
  const same = async (target, zoom) => {
    const pick = `const v=window.__cg.view,step=${JSON.stringify(target)},n=step?.node!=null&&v.nodes[step.node],to=step&&(n?{node:n.id,group:n.group}:{edge:v.edges[step.edge]});`;
    const [image, camera, size] = await run(`${pick} hooks.painted.length=0; stopCamAnim(); state.hover=state.hoverEdges=state.recent=state.flash=null; applySelection(state,to); fit();
      if(${zoom}){const at=n||v.nodes[0];Object.assign(cam,{k:${zoom},x:Math.round(300-at.x*${zoom}),y:Math.round(300-at.y*${zoom})});} draw({repaint:true}); await new Promise(r=>setTimeout(r,60)); draw({repaint:true}); return [cv.toDataURL(),{...cam},[cv.clientWidth,cv.clientHeight]];`);
    const shown = await offline.evaluate(`(async()=>{${pick} Object.assign(document.querySelector('main').style,{position:'fixed',left:0,top:0,width:'${size[0]}px',height:'${size[1]}px'}); await new Promise(r=>setTimeout(r,60));
      const c=window.__cg; c.select(to||null); Object.assign(c.cam,${JSON.stringify(camera)}); c.state.hover=c.state.hoverEdges=null; c.draw({repaint:true}); await new Promise(r=>setTimeout(r,60)); c.draw({repaint:true}); return cv.toDataURL();})()`);
    return image === shown;
  };
  const click = async (id) => {
    const [x, y] = await offline.evaluate(`(()=>{const n=__cg.view.nodes.find(n=>n.id===${JSON.stringify(id)}),c=__cg.cam,r=cv.getBoundingClientRect();return [r.x+c.x+(n.x+n.w/2)*c.k,r.y+c.y+(n.y+n.h/2)*c.k]})()`);
    await offline.click(x, y);
    await offline.waitFor(`__cg.state.selected===${JSON.stringify(id)}`);
  };
  /** 右侧现在的文字，每行一条。 */
  const detail = () => offline.evaluate(`[...document.querySelectorAll('#detail :is(h2,h3,p,button)')].map(e=>e.textContent.trim())`);
  return { server, app, offline, run, open, same, click, detail, dir, target: path.resolve(root, target) };
}

/** 临时工程：{ 相对路径: 源码 }。 */
function project(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-html-src-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  return dir;
}

test('轻量导出离线打开后与应用画布逐像素相同，不联网，也不带本机路径', async (t) => {
  const p = await pages(t, 'samples/tcu');
  if (!p) return;
  await p.run(`const all=[...new Set((await (await fetch('/api/vars')).json()).list.map(v=>v.id))].slice(0,8); await hooks.loadView(['main.c::main'],{up:0,down:4,vars:all});`);
  const facts = `v=>JSON.stringify({nodes:v.nodes.map(n=>[n.id,n.change,n.note||null]),edges:v.edges.map(e=>[e.from,e.to,e.kind,e.via||null,e.change]),groups:v.groups?.map(g=>g.id),dirs:v.containers?.map(c=>c.id)})`;
  for (let seed = 1; seed <= 4; seed++) {
    // 在真实画布上随机改动：位置、折线、分类、说明、标签、车型、把握程度。
    await p.run(`let s=${seed * 7919};const rnd=()=>(s=(s*16807)%2147483647)/2147483647,pick=l=>l[Math.floor(rnd()*l.length)];
      ${seed === 4 ? `await hooks.loadView(state.roots,{groupMode:'period'});` : ''}
      const v=state.view; for(const n of v.nodes){n.x+=Math.round(rnd()*60)/10;n.change=pick(['existing','existing','added','modified','deleted']);if(rnd()<.3)n.note='说明 <'+n.name+'>';if(rnd()<.3)n.variant='Z144';if(rnd()<.2)n.color='#AACCEE';}
      for(const e of v.edges){e.change=pick(['existing','existing','added','deleted']);if(rnd()<.3)e.labels=[{id:'a0',preset:'task',text:'TASK:'+Math.ceil(rnd()*20)+'ms',border:'#2C2C2A',color:'#2C2C2A',dx:0,dy:Math.round(rnd()*20),note:'说明'}];if(e.kind==='fnptr')e.resolution='possible';}
      ${seed === 2 ? `v.comparison={};` : seed === 3 ? `v.comparison=null;(await import('/lib/state.js')).setThemeColor('edge.var','#447788');` : ''} draw();`);
    const html = await p.open();
    assert.equal(await p.offline.evaluate(`(${facts})(__cg.view)`), await p.run(`return (${facts})(state.view);`));
    const [nodes, edges] = await p.run('return [state.view.nodes.length,state.view.edges.length];');
    assert.ok(nodes > 10 && edges > 10);
    for (const [target, zoom] of [[null, 0], [null, 1], [{ node: seed }, 0], [{ node: nodes - seed }, 0.8], [{ edge: seed }, 0], [{ edge: edges - seed }, 1]]) assert.ok(await p.same(target, zoom), `seed ${seed} ${JSON.stringify(target)} ${zoom}`);
    assert.ok(!html.includes(p.target) && !html.includes(os.homedir()));
    const pack = await p.offline.evaluate(`JSON.stringify([window.__VIEW, document.body.innerHTML.replace(/<script[^]*?<\\/script>/g,''), [...document.scripts].at(-1).textContent])`);
    for (const text of [p.target, os.homedir(), JSON.stringify(os.homedir()).slice(1, -1), 'https://', 'http://', 'fetch(', 'XMLHttpRequest', 'import(']) assert.ok(!pack.includes(text), text);
    assert.deepEqual(await p.offline.evaluate(`performance.getEntriesByType('resource').map(r=>r.name).filter(n=>!n.startsWith('blob:'))`), []);
  }
});

test('跨文件的数据流：在离线页里从写入端点到变量，再点到读取端', async (t) => {
  const p = await pages(t, 'samples/shared-state');
  if (!p) return;
  const chain = await p.run(`const list=(await (await fetch('/api/vars')).json()).list,id=x=>x.id||x,file=x=>x.split('::')[0];
    for(const v of list)for(const w of v.writers.map(id))for(const r of v.readers.map(id))if(file(w)!==file(r)&&!v.writers.map(id).includes(r)&&!v.readers.map(id).includes(w)){await hooks.loadView([w],{up:0,down:0,expansions:[{root:r,up:0,down:0}],vars:[v.id]});return {w,v:v.id,r};}`);
  assert.ok(chain, '样例工程里有跨文件的读写');
  await p.open();
  await p.offline.evaluate(`document.getElementById('offlineFit').click()`);
  const { click } = p;
  /** 右侧某一组里列出的对象和箭头。 */
  const listed = (title) => p.offline.evaluate(`(()=>{const h=[...document.querySelectorAll('#detail h3')].find(h=>h.textContent.startsWith(${JSON.stringify(title)}));const out=[];for(let e=h?.nextElementSibling;e?.tagName==='BUTTON';e=e.nextElementSibling)out.push([e.dataset.id,e.querySelector('u').textContent]);return out})()`);
  await click(chain.w);
  assert.ok((await listed('写入的变量')).some(([id, sign]) => id === chain.v && sign === '→'));
  await click(chain.v);
  assert.deepEqual((await listed('谁写入它')).find(([id]) => id === chain.w), [chain.w, '←']);
  assert.deepEqual((await listed('谁读取它')).find(([id]) => id === chain.r), [chain.r, '→']);
  await click(chain.r);
  assert.ok((await listed('读取的变量')).some(([id, sign]) => id === chain.v && sign === '←'));
  // 不看画布，只点右侧的名字也能走回写入端。
  for (const id of [chain.v, chain.w]) {
    await p.offline.evaluate(`document.querySelector('#detail [data-id=${JSON.stringify(id)}]').click()`);
    assert.equal(await p.offline.evaluate('__cg.state.selected'), id);
  }
  // 查找、Esc、点空白。
  await p.offline.evaluate(`(()=>{const f=document.getElementById('find');f.value='consumer';f.dispatchEvent(new Event('input'))})()`);
  assert.ok(await p.offline.evaluate(`document.querySelectorAll('#detail button').length>0`));
  await p.offline.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  assert.equal(await p.offline.evaluate('__cg.state.selected'), null);
});

test('不同车型目录下的同名函数：右侧的清单、连线两端和共线清单都分得开', async (t) => {
  const vehicles = ['X3-6', 'X2-8-1', 'X5-1'], body = (v) => `extern int g_mode; int Get(int);\nvoid Ctrl(void){ g_mode = ${v.length}; Get(1); }\n`;
  const p = await pages(t, project(t, { ...Object.fromEntries(vehicles.map((v) => [`FS/${v}/app/ctrl.c`, body(v)])),
    'FS/common/sig.c': 'int g_mode;\nint Get(int x){ return x; }\nvoid Read_Mode(void){ int m = g_mode; Get(m); }\n' }));
  if (!p) return;
  const ctrl = vehicles.map((v) => `FS/${v}/app/ctrl.c::Ctrl`), get = 'FS/common/sig.c::Get';
  await p.run(`await hooks.loadView(['${ctrl[0]}'],{up:0,down:0,expansions:${JSON.stringify([...ctrl.slice(1), get, 'FS/common/sig.c::Read_Mode'])}.map(root=>({root,up:0,down:0})),vars:['var::g_mode']});`);
  await p.open();
  await p.offline.evaluate(`document.getElementById('offlineFit').click()`);
  for (const id of ['var::g_mode', get]) {
    await p.click(id);
    const rows = (await p.detail()).filter((text) => text.includes('Ctrl'));
    assert.equal(rows.length, 3);
    for (const v of vehicles) assert.equal(rows.filter((text) => text.includes(`${v}/`)).length, 1, `${id} ${v}: ${rows}`);
  }
  // 单独一条线：两端写得出是哪个车型；几条线合在一起时，清单逐条分得开。
  const at = await p.offline.evaluate(`__cg.view.edges.findIndex(e=>e.from===${JSON.stringify(ctrl[1])}&&e.to===${JSON.stringify(get)})`);
  await p.offline.evaluate(`__cg.select({edge:__cg.view.edges[${at}]})`);
  assert.ok((await p.detail()).some((text) => text.includes('Ctrl') && text.includes('X2-8-1/')));
  await p.offline.evaluate(`__cg.select({edge:__cg.view.edges[${at}],trunkHits:__cg.view.edges})`);
  const branches = await p.offline.evaluate(`[...document.querySelectorAll('[data-branch]')].map(b=>[b.textContent,b.title])`);
  assert.equal(new Set(branches.map(([text]) => text)).size, branches.length, JSON.stringify(branches));
  assert.ok(branches.every(([, title]) => title.includes('FS/')));
});

test('没画出来的连线和中断上下文在右侧说明，不让数目看起来是齐全的', async (t) => {
  const p = await pages(t, 'samples/tcu');
  if (!p) return;
  const load = `await hooks.loadView(['main.c::main'],{up:0,down:5,vars:['var::g_gearCtx']});`, from = 'main.c::Task_10ms', to = 'can.c::Can_GetRpm';
  await p.run(`${load} const {edgeKey}=await import('/lib/state.js'),hit=(f,t)=>edgeKey(state.view.edges.find(e=>e.from===f&&e.to===t));
    await fetch('/api/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({projectId:state.view.projectId,edges:[hit('${from}','${to}'),hit('gear.c::Gear_Init','var::g_gearCtx')]})}); ${load}`);
  assert.equal(await p.run(`return state.view.edges.some(e=>e.from==='${from}'&&e.to==='${to}');`), false);
  await p.open();
  /** 「连线没有画出」下面列出的对象。 */
  const undrawn = (id) => p.offline.evaluate(`(__cg.select({node:${JSON.stringify(id)}}),[...document.querySelectorAll('#detail p')].filter(e=>e.textContent.includes('连线没有画出')).flatMap(e=>{const out=[];while((e=e.nextElementSibling)?.tagName==='BUTTON')out.push(e.querySelector('u').textContent+e.dataset.id);return out}))`);
  assert.deepEqual(await undrawn(from), ['→' + to]);
  assert.deepEqual(await undrawn(to), ['←' + from]);
  assert.deepEqual(await undrawn('gear.c::Gear_Init'), ['→var::g_gearCtx']);
  assert.deepEqual(await undrawn('var::g_gearCtx'), ['←gear.c::Gear_Init']);
  assert.ok((await p.detail()).includes('包含 ISR 中断上下文'));
  assert.deepEqual(await undrawn('main.c::Task_100ms'), []);
});

test('任何窗口大小都够得着右侧，画布也留得下', async (t) => {
  const p = await pages(t, 'samples/tcu');
  if (!p) return;
  await p.run(`await hooks.loadView(['main.c::main'],{up:0,down:2});`);
  await p.open();
  for (const [width, height] of [[1500, 900], [700, 357], [667, 317], [683, 384], [640, 557], [390, 844], [360, 480], [341, 192], [568, 320], [1000, 300]]) {
    await p.offline.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await p.offline.evaluate(`document.getElementById('view').scrollTop=0`);
    const [x, y] = await p.offline.evaluate(`(()=>{const r=document.querySelector('header').getBoundingClientRect();return [r.x+30,r.y+Math.min(r.height,innerHeight)/2]})()`);
    for (let i = 0; i < 3; i++) await p.offline.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: 400 });
    await p.offline.waitFor(`(()=>{const r=document.getElementById('side').getBoundingClientRect();return r.bottom<=innerHeight+1&&r.right<=innerWidth+1&&r.height>=110&&r.width>=110})()`, { timeoutMs: 4000 }).catch(() => assert.fail(`${width}x${height}`));
    assert.ok(await p.offline.evaluate('cv.clientHeight>=120&&cv.clientWidth>=200'), `${width}x${height}`);
  }
});

test('比较画布：连线写出调用次数的变化，被调函数按显示的编号排', async (t) => {
  const code = (body) => `void Leaf(int x){ (void)x; }\nvoid Old(void){}\nvoid Mid(void){\n${body}}\nint main(void){ Mid(); return 0; }\n`, after = code('\n\n\n  Leaf(1); Leaf(2); Leaf(3);\n');
  const dir = project(t, { 'before/m.c': code('  Leaf(1);\n  Old();\n'), 'after/m.c': after, 'project/m.c': after }), p = await pages(t, path.join(dir, 'project'));
  if (!p) return;
  const post = (url, body) => fetch(p.server.baseUrl + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const { preview } = await post('/api/compare', { beforePath: path.join(dir, 'before'), afterPath: path.join(dir, 'after') });
  assert.equal((await post('/api/compare/apply', { previewId: preview.id, selectedIds: preview.candidates.map((n) => n.id) })).ok, true);
  await p.app.send('Page.reload');
  await p.app.waitFor('window.__cg?.view?.comparison && window.__cg.view.nodes.length > 1', { timeoutMs: 30000 });
  await p.open();
  const lineText = (to) => p.offline.evaluate(`(__cg.select({edge:__cg.view.edges.find(e=>e.from==='m.c::Mid'&&e.to==='m.c::${to}')}),document.getElementById('detail').textContent)`);
  assert.match(await lineText('Leaf'), /调用次数：1 → 3 次/);
  assert.match(await lineText('Old'), /调用次数：1 → 0 次/);
  await p.offline.evaluate(`__cg.select({node:'m.c::Mid'})`);
  const orders = await p.offline.evaluate(`[...document.querySelectorAll('#detail button em')].map(e=>e.textContent)`);
  assert.deepEqual(orders, ['コール順1', 'コール順2']);
});

test('比较画布：变更颜色、影响角色和原因带得走，比较目录的位置不带', async (t) => {
  const p = await pages(t, 'samples/diff/project');
  if (!p) return;
  const post = (url, body) => fetch(p.server.baseUrl + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const { preview } = await post('/api/compare', { beforePath: path.join(root, 'samples/diff/before'), afterPath: path.join(root, 'samples/diff/after') });
  assert.equal((await post('/api/compare/apply', { previewId: preview.id, selectedIds: preview.candidates.map((n) => n.id) })).ok, true);
  await p.app.send('Page.reload');
  await p.app.waitFor('window.__cg?.view?.comparison && window.__cg.view.nodes.length > 1', { timeoutMs: 30000 });
  const changed = await p.run('return state.view.nodes.findIndex(n=>n.change!=="existing"&&n.reasons?.length);');
  assert.ok(changed >= 0);
  for (const mode of ['{}', '{ complete: true }']) {
    await p.open(mode);
    const data = await p.offline.evaluate('JSON.stringify(window.__VIEW || window.__EXPORT)');
    assert.ok(!data.includes(root) && !data.includes(os.homedir()), mode);
  }
  await p.open();
  for (const target of [null, { node: changed }]) assert.ok(await p.same(target, 0));
  const [reason, change] = await p.run(`const n=state.view.nodes[${changed}];return [String(n.reasons[0]),n.change];`);
  const shown = await p.offline.evaluate(`document.getElementById('detail').innerHTML`);
  assert.ok(shown.includes(`class="${change}"`) && shown.includes(reason.slice(0, 6)), shown);
});

test('体积：固定部分和每个节点、每条线的增量都有上限', async (t) => {
  const p = await pages(t, 'samples/tcu');
  if (!p) return;
  await p.run(`await hooks.loadView(['main.c::main'],{up:0,down:4});`);
  const size = async () => (await p.open()).length;
  // 把画布复制成大图，名字、位置和连线都各不相同，压缩占不到便宜。
  const [n, e] = await p.run(`const v=state.view,src=[...v.nodes],es=[...v.edges];let s=5;const r=()=>(s=(s*16807)%2147483647)/2147483647;
    for(let i=1;v.nodes.length<200;i++){for(const x of src)v.nodes.push({...x,id:x.file+'::'+x.name+i,name:x.name+i,x:x.x+Math.floor(r()*4000),y:x.y+Math.floor(r()*4000),line:Math.floor(r()*3000)});for(const x of es)v.edges.push({...x,from:x.from+i,to:x.to+i,_lbs:null,line:Math.floor(r()*3000),points:x.points.map(()=>[Math.floor(r()*4000),Math.floor(r()*4000)])});}
    const ids=new Set(v.nodes.map(n=>n.id));v.edges=v.edges.filter(e=>ids.has(e.from)&&ids.has(e.to));window.__big=v;return [v.nodes.length,v.edges.length];`);
  const big = await size();
  await p.run(`const v=window.__big;state.view={...v,nodes:v.nodes.slice(0,1),edges:[],groups:v.groups.slice(0,1),containers:v.containers.slice(0,1)};draw();`);
  const small = await size();
  t.diagnostic(`空图 ${small} 字节；${n} 个节点、${e} 条线 ${big} 字节，平均每个 ${((big - small) / (n + e)).toFixed(1)} 字节`);
  // 超出时先看新加的东西看图的人用不用得到，确有必要再调高。
  // 步骤版面的画法（文件框、第二行、箭头、标记）看图的人一打开就要用，因此从 76000 调到 82000。
  assert.ok(small < 82000, `固定部分 ${small}`);
  assert.ok((big - small) / (n + e) < 40, `每个节点或连线 ${(big - small) / (n + e)}`);
});

test('完整导出仍可用，也不带本机路径；浏览器不支持时显示说明', async (t) => {
  const p = await pages(t, 'samples/tcu');
  if (!p) return;
  await p.run(`await hooks.loadView(['main.c::main'],{up:0,down:1});`);
  await p.open('{ complete: true }');
  assert.ok(await p.offline.evaluate(`document.getElementById('offlinePng') && __EXPORT.snapshot.variables.length > 0 && Object.keys(__EXPORT.snapshot.details).length > 0`));
  const text = await p.offline.evaluate('JSON.stringify(__EXPORT)');
  assert.ok(!text.includes(p.target) && !text.includes(os.homedir()));
  // 安全策略不许 blob: 脚本时说清原因，并指向不受影响的看图版。
  const policy = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'">', file = path.join(p.dir, 'policy.html');
  await p.offline.send('Page.enable');
  const openWithPolicy = async (options) => {
    fs.writeFileSync(file, (await p.run(`return (await import('/lib/html.js')).buildStandaloneHtml(${options});`)).replace('<head>', '<head>' + policy));
    await p.offline.send('Page.navigate', { url: pathToFileURL(file).href });
  };
  await openWithPolicy('{ complete: true }');
  await p.offline.waitFor(`/blob:.*看图.*script-src/s.test(document.getElementById('fallback')?.textContent)`);
  await openWithPolicy('{}');
  await p.offline.waitFor(`window.__cg?.view && !document.getElementById('fallback')`);
  await p.open('{ complete: true }');
  await p.offline.send('Page.addScriptToEvaluateOnNewDocument', { source: 'delete window.DecompressionStream' });
  await p.offline.send('Page.reload');
  await p.offline.waitFor(`document.getElementById('fallback')?.textContent.includes('DecompressionStream')`);
  assert.match(await p.offline.evaluate('document.body.innerText'), /Chrome.*Firefox/);
  assert.equal(await p.offline.evaluate(`getComputedStyle(document.getElementById('fallback')).display`), 'block');
});

test('轻量离线页调用清单和连线详情不加候选标记和问号', async t => {
  const p = await pages(t, project(t, { 'demo.c': 'void A(void){}\nvoid B(void){}\nvoid Run(void){\n A();\n B();\n}\n' }));
  if (!p) return;
  await p.run(`
    await hooks.loadView(['demo.c::Run'], { up: 0, down: 1, groupMode: 'flat' });
    state.view.edges.find(e => e.to === 'demo.c::A').levelEvidence = 'possible';
  `);
  await p.open();
  const ev = code => p.offline.evaluate(code);
  await ev("__cg.select({ node: 'demo.c::Run' })");
  const labels = await ev("[...document.querySelectorAll('#detail em')].map(el => el.textContent)");
  assert.equal(labels.length, 2);
  assert.deepEqual(labels, ['コール順1', 'コール順2']);
  assert.doesNotMatch(await ev("document.querySelector('#detail').textContent"), /候选|候補|Candidate/);
  await ev("__cg.select({ edge: __cg.view.edges.find(e => e.to === 'demo.c::A') })");
  assert.equal(await ev("document.querySelector('#detail blockquote').textContent"), labels[0]);
  assert.doesNotMatch(await ev("document.querySelector('#detail').textContent"), /候选|候補|Candidate/);
});
