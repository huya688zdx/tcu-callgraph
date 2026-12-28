import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { launchServer } from '../scripts/lib/server.mjs';
import { writeProject } from './fixtures/variant-project.js';

const vehicle = (name, id) => ({
  [`vehicle/${name}/calib/cal_shift.c`]: `typedef int s32;\ns32 g_mode = ${id};\ns32 Cal_GetShiftPoint(s32 x) { g_mode = x; return Cal_Interp(x); }\ns32 Cal_Interp(s32 x) { return x + ${id}; }\n`,
  [`vehicle/${name}/app/veh_ctrl.c`]: `typedef int s32;\nextern s32 g_mode;\nvoid Veh_Main(void) { Cal_GetShiftPoint(g_mode); Lib_Log(); }\n`,
});
const common = {
  'app/shift.c': 'extern int g_mode;\nvoid Shift_Main(void) { Lib_Log(); Cal_GetShiftPoint(1); Shift_End(); }\nvoid Shift_End(void) { int x = g_mode; }\n',
  'os/task.c': 'void Task_10ms(void) { Shift_Main(); Veh_Main(); }\n', 'lib/log.c': 'void Lib_Log(void) {}\n',
};
const cal = name => `vehicle/${name}/calib/cal_shift.c::Cal_GetShiftPoint`;

async function serve(t, files) {
  // after 按注册顺序执行。先关服务，再让 writeProject 清理目录，避免 Windows 文件占用。
  let srv;
  t.after(() => srv?.close());
  const dir = writeProject(new Map(Object.entries(files)), t);
  srv = await launchServer({ target: dir });
  const request = async (url, body, headers = {}) => {
    const response = await fetch(srv.baseUrl + url, body === undefined ? { headers } : { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const get = async url => (await request(url)).body;
  const post = async (url, body) => (await request(url, body)).body;
  const ids = view => view.nodes.map(n => n.id).sort();
  return { dir, srv, request, get, post, ids };
}

test('车型接口：列出维度、选定车型后展开与搜索只看这个车型，不重新解析', async (t) => {
  const { get, post, request, ids, srv } = await serve(t, { ...common, ...vehicle('Z144', 1), ...vehicle('Z155', 2), ...vehicle('A88T', 3) });
  const info = await get('/api/variants');
  assert.deepEqual(info.dimensions.map(({ id, name, active, values }) => [id, name, active, values.map(v => [v.value, v.functions, v.files])]),
    [['vehicle', 'vehicle', null, [['A88T', 3, 2], ['Z144', 3, 2], ['Z155', 3, 2]]]]);
  assert.deepEqual(info.common, { functions: 4, files: 3 });

  const url = '/api/view?root=app/shift.c::Shift_Main&up=0&down=2';
  const all = await get(url);
  assert.equal(all.nodes.filter(n => n.name === 'Cal_GetShiftPoint').length, 3);
  const node = all.nodes.find(n => n.id === cal('Z144'));
  assert.equal(node.variant, 'Z144');
  assert.equal(node.place, undefined, '车型标签已经足够区分');
  assert.equal(all.nodes.find(n => n.name === 'Lib_Log').variant, undefined, '名字唯一的公共函数不加标签');
  // Lib_Log、Cal_GetShiftPoint、Shift_End 依次是第 1、2、3 个调用，三个车型的实现同为 2。
  assert.deepEqual(all.edges.filter(e => e.from === 'app/shift.c::Shift_Main').map(e => [e.callee, e.callNumbers[0]]).sort(),
    [['Cal_GetShiftPoint', '2'], ['Cal_GetShiftPoint', '2'], ['Cal_GetShiftPoint', '2'], ['Lib_Log', '1'], ['Shift_End', '3']]);
  assert.equal((await get('/api/stats')).stats.maxFanOut, 3);

  const stamp = (await get('/api/stats')).stats.elapsedMs;
  const set = await post('/api/variants', { dimension: 'vehicle', value: 'Z155' });
  assert.equal(set.dimensions[0].active, 'Z155');
  assert.deepEqual(ids(await get(url)), ['app/shift.c::Shift_End', 'app/shift.c::Shift_Main', 'lib/log.c::Lib_Log', 'vehicle/Z155/calib/cal_shift.c::Cal_GetShiftPoint', 'vehicle/Z155/calib/cal_shift.c::Cal_Interp']);
  assert.equal((await get('/api/stats')).stats.elapsedMs, stamp, '切换车型不重新解析');
  const found = await get('/api/search?q=Cal_GetShift');
  assert.deepEqual(found.map(f => f.variant), ['Z155', 'A88T', 'Z144']);
  // 明确打开别的车型时照常显示，并沿那个车型展开。
  assert.deepEqual(ids(await get(`/api/view?root=${encodeURIComponent(cal('Z144'))}&up=0&down=2`)), [cal('Z144'), 'vehicle/Z144/calib/cal_shift.c::Cal_Interp']);
  const detail = await get('/api/node?id=app/shift.c::Shift_Main');
  assert.deepEqual(detail.outEdges.map(e => e.peer.variant).filter(Boolean).sort(), ['A88T', 'Z144', 'Z155']);
  assert.deepEqual((await get('/api/node?id=vehicle/Z155/calib/cal_shift.c::Cal_Interp')).upstreamChains.map(c => c.path.at(-2)), ['vehicle/Z155/calib/cal_shift.c::Cal_GetShiftPoint']);

  assert.equal((await request('/api/variants', { dimension: 'vehicle', value: 'Z999' })).status, 400);
  assert.equal((await request('/api/variants', { dimension: 'nope', value: 'Z155' })).status, 400);
  // 重新打开工程后选择仍在；清除后恢复全部。
  await post('/api/switch', { path: (await get('/api/project')).path });
  assert.equal((await get('/api/variants')).dimensions[0].active, 'Z155');
  assert.equal((await post('/api/variants', { value: null })).dimensions[0].active, null);
  assert.equal((await get(url)).nodes.filter(n => n.name === 'Cal_GetShiftPoint').length, 3);

  // 自动编号和 AI 写入的顺序号都允许各车型的实现共用一个号。
  const { visibleCallOrderMap, displayEdgeLabels } = await import('../src/core/labels.js');
  const orders = visibleCallOrderMap(all, 'app/shift.c::Shift_Main');
  assert.deepEqual([...orders].map(([to, { order }]) => [to.split('::')[1], order]), [['Lib_Log', 1], ['Cal_GetShiftPoint', 2], ['Cal_GetShiftPoint', 2], ['Cal_GetShiftPoint', 2], ['Shift_End', 3]]);
  const alone = { nodes: all.nodes, edges: all.edges.filter(e => e.callee === 'Cal_GetShiftPoint') };
  assert.deepEqual(displayEdgeLabels(alone.edges[0], [], alone), [], '只有一处调用时不编号');

  const rpc = (name, args) => post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const payload = reply => JSON.parse(reply.result.content[0].text);
  assert.deepEqual(payload(await rpc('cg_variants', {})).dimensions[0].values.map(v => v.value), ['A88T', 'Z144', 'Z155']);
  const hits = payload(await rpc('cg_search', { q: 'z144 getshift' }));
  assert.deepEqual([hits.results.map(f => f.id), hits.total], [[cal('Z144')], 1]);
  assert.ok(srv);
});

test('没有变体的工程不出现车型选择', async (t) => {
  const { get, request } = await serve(t, common);
  assert.deepEqual((await get('/api/variants')).dimensions, []);
  assert.equal((await request('/api/variants', { value: 'Z155' })).status, 400);
  const [hit] = await get('/api/search?q=Shift_Main');
  assert.ok(!('variant' in hit) && !('place' in hit));
});

test('添加预览给出可选车型；指定车型后只列这个车型的函数', async (t) => {
  const { get, post } = await serve(t, { ...common, ...vehicle('Z144', 1), ...vehicle('Z155', 2) });
  const preview = variant => get(`/api/view?preview=1&root=app/shift.c::Shift_Main&down=2&up=1${variant ? '&variant=' + variant : ''}`);
  const all = await preview();
  assert.deepEqual(all.recommendations.variantChoices, [{ id: 'vehicle', name: 'vehicle', values: [{ value: 'Z144', functions: 2 }, { value: 'Z155', functions: 2 }] }]);
  assert.equal(all.nodes.filter(n => n.variant).length, 4);
  const one = await preview('Z144');
  assert.deepEqual([...new Set(one.nodes.map(n => n.variant).filter(Boolean))], ['Z144']);
  assert.deepEqual(one.recommendations.callSequence.callees.map(c => [c.name, c.variant, c.callNumbers[0]]),
    [['Lib_Log', undefined, '1'], ['Cal_GetShiftPoint', 'Z144', '2'], ['Shift_End', undefined, '3']]);
  assert.deepEqual(one.recommendations.variantChoices, all.recommendations.variantChoices, '选定后仍能看到其他可选车型');
  // 已选定当前车型时预览默认按它，也可以临时看全部。
  await post('/api/variants', { value: 'Z155' });
  assert.deepEqual([...new Set((await preview()).nodes.map(n => n.variant).filter(Boolean))], ['Z155']);
  assert.equal((await preview('all')).nodes.filter(n => n.variant).length, 4);
});

test('车型目录增减后，变量的标注、隐藏、书签、画布和时间轴继续有效', async (t) => {
  const { dir, get, post, ids } = await serve(t, { ...common, ...vehicle('Z144', 1) });
  const id = (await get('/api/vars')).list.find(v => v.name === 'g_mode').id;
  assert.equal(id, 'var::g_mode');
  await post('/api/overlay', { nodeId: id, data: { note: '模式' } });
  await post('/api/overlay', { edgeKey: 'app/shift.c::Shift_End->var::g_mode:0', data: { note: '公共读' } });
  await post('/api/overlay', { edgeKey: `${cal('Z144')}->var::g_mode:0`, data: { note: 'Z144 写' } });
  const { bookmark: saved } = await post('/api/bookmarks', { name: '模式变量', roots: ['app/shift.c::Shift_End'], up: 0, down: 0, vars: [id], expansions: [] });
  await post('/api/drafts', { canvas: 'draft-1', bookmarkId: saved.id, name: saved.name, baseRevision: saved.revision, scope: { roots: ['app/shift.c::Shift_Main'], up: 0, down: 1, vars: [id], expansions: [] } });
  const project = await get('/api/project');
  await post('/api/view-event', { op: 'view.checkpoint', label: '之前', projectId: project.id, view: { roots: ['app/shift.c::Shift_End'], up: 0, down: 0, vars: [id] } });
  const before = (await get('/api/events')).latest;

  // 新增 Z155 以后 g_mode 分成两个变量。
  for (const [rel, text] of Object.entries(vehicle('Z155', 2))) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  await post('/api/switch', { path: dir });
  const split = ['var::@Z144::g_mode', 'var::@Z155::g_mode'];
  assert.deepEqual((await get('/api/vars')).list.filter(v => v.name === 'g_mode').map(v => v.id), split);
  const [bookmark] = (await get('/api/bookmarks')).list;
  assert.deepEqual(bookmark.vars, split);
  const [draft] = (await get('/api/bookmarks')).drafts;
  assert.deepEqual([draft.scope.vars, draft.baseRevision], [split, bookmark.revision], '没保存的草稿一起换，也不会说书签在别处改过');
  const view = await get(`/api/view?root=app/shift.c::Shift_End&up=0&down=0&vars=${split.map(encodeURIComponent).join(',')}`);
  assert.deepEqual(ids(view), ['app/shift.c::Shift_End', ...split]);
  assert.deepEqual(view.nodes.filter(n => n.kind === 'var').map(n => [n.variant, n.note]).sort(), [['Z144', '模式'], ['Z155', '模式']]);
  const session = await get('/api/session/export');
  assert.deepEqual(Object.keys(session.overlay.edges).sort(), ['app/shift.c::Shift_End->var::@Z144::g_mode:0', 'app/shift.c::Shift_End->var::@Z155::g_mode:0',
    `${cal('Z144')}->var::@Z144::g_mode:0`], '车型自己的函数只连本车型的变量');
  assert.equal((await get('/api/orphans')).total, 0);
  // 旧 id 仍可用于请求，时间轴回看旧快照也能找到变量。
  assert.deepEqual(ids(await get('/api/view?root=app/shift.c::Shift_End&up=0&down=0&vars=var::g_mode')), ['app/shift.c::Shift_End', ...split]);
  const past = await get(`/api/view?at=${before}&useSnapshot=1`);
  assert.deepEqual(past.reviewSnapshot.vars, split);
  assert.ok(past.nodes.filter(n => n.kind === 'var').every(n => n.note === '模式'));

  // 旧会话文件导入同样改到当前 id。
  const old = JSON.parse(JSON.stringify(session).replaceAll('var::@Z144::', 'var::').replaceAll('var::@Z155::', 'var::'));
  old.overlay.nodes = { 'var::g_mode': { note: '导入' } };
  old.bookmarks = [{ ...old.bookmarks[0], name: '导入的书签' }];
  assert.equal((await post('/api/session/import', old)).ok, true);
  const imported = await get('/api/session/export');
  assert.deepEqual(split.map(v => imported.overlay.nodes[v]?.note), ['导入', '导入']);
  assert.deepEqual(imported.bookmarks.find(b => b.name === '导入的书签').vars, split);

  // 删掉 Z155 后回到一个变量，标注不丢。
  fs.rmSync(path.join(dir, 'vehicle/Z155'), { recursive: true });
  await post('/api/switch', { path: dir });
  assert.deepEqual((await get('/api/bookmarks')).list.find(b => b.name === '模式变量').vars, ['var::g_mode']);
  assert.equal((await get('/api/session/export')).overlay.nodes['var::g_mode'].note, '导入');
  assert.equal((await get('/api/orphans')).total, 0);
});

test('AI 工具：重名先报候选和车型，选定车型后直接用这个车型', async (t) => {
  const calls = [], outputs = [];
  const llm = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const last = JSON.parse(raw).messages.findLast(m => m.role === 'tool');
      if (last && outputs.length < calls.length) outputs.push(JSON.parse(last.content));
      const next = calls[outputs.length];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: next
        ? { role: 'assistant', content: '', tool_calls: [{ id: 'c' + outputs.length, type: 'function', function: { name: next[0], arguments: JSON.stringify(next[1]) } }] }
        : { role: 'assistant', content: '完成' } }] }));
    });
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => llm.close(resolve)));
  const { srv, post } = await serve(t, { ...common, ...vehicle('Z144', 1), ...vehicle('Z155', 2) });
  await post('/api/ai/config', { baseUrl: `http://127.0.0.1:${llm.address().port}/v1`, model: 'mock', toolMode: 'tools', maxTokens: 4096 });
  const run = async (prompt, list) => {
    calls.splice(0, calls.length, ...list);
    outputs.length = 0;
    const response = await fetch(srv.baseUrl + '/api/ai/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }) });
    await response.text();
    return [...outputs];
  };
  const page = { roots: ['app/shift.c::Shift_Main', cal('Z144'), cal('Z155')], expansions: [], up: 0, down: 0, vars: [] };
  const project = (await (await fetch(srv.baseUrl + '/api/project')).json()).id;
  await post('/api/page', { ...page, projectId: project });

  const [found, read, removed] = await run('把画布上的 Cal_GetShiftPoint 移除', [['find_symbols', { query: 'Cal_', limit: 2, kind: 'fn' }],
    ['read_function', { name: 'Cal_GetShiftPoint' }], ['remove_from_canvas', { functions: ['Cal_GetShiftPoint'] }]]);
  assert.deepEqual([...new Set(found.matches.map(m => m.name))].sort(), ['Cal_GetShiftPoint', 'Cal_Interp'], '车型数量不占用名字的名额');
  assert.deepEqual(found.matches.filter(m => m.name === 'Cal_Interp').map(m => m.variant), ['Z144', 'Z155']);
  assert.equal(read.ok, false);
  assert.deepEqual(read.ambiguous, [{ query: 'Cal_GetShiftPoint', candidates: [cal('Z144'), cal('Z155')], variants: ['Z144', 'Z155'] }]);
  assert.equal(removed.ok, false);
  assert.equal(removed.needsVehicleChoice, true, '不会把两个车型的同名函数一起移除');

  await post('/api/variants', { value: 'Z155' });
  const [again, gone, trace] = await run('把画布上的 Cal_GetShiftPoint 移除', [['read_function', { name: 'Cal_GetShiftPoint' }],
    ['remove_from_canvas', { functions: ['Cal_GetShiftPoint'] }], ['trace_upstream', { functions: ['Cal_Interp'], direction: 'both' }]]);
  assert.equal(again.id, cal('Z155'));
  assert.deepEqual(gone.removed, [cal('Z155')]);
  assert.deepEqual(trace.functions, ['vehicle/Z155/calib/cal_shift.c::Cal_Interp']);
  assert.ok(!JSON.stringify(trace).includes('Z144'), '追踪结果不掺入别的车型');
});

test('改动 Project.def 后重新打开工程，车型随之更新；没改时照用解析缓存', async (t) => {
  const table = (...rows) => `[general data]\n#soft\n\n${rows.join('\n')}\n`;
  const x222 = 'X222      F21_555       222   AB', x333 = 'x333      F21_556       333   AC';
  const { dir, srv, get, post, request } = await serve(t, { 'v/x222/map.c': 'int g_mode = 1;\nint Map222(void) { return g_mode; }\n', 'v/x333/ctrl.c': 'int g_mode = 2;\nint Ctrl333(void) { return g_mode; }\n',
    'app/main.c': 'int main(void) { return Map222() + Ctrl333(); }\n', 'v/Project.def': table(x222) });
  let log = '';
  srv.child.stdout.on('data', chunk => { log += chunk; });
  const reopen = async ({ cached }) => {
    log = '';
    await post('/api/switch', { path: dir });
    const info = await get('/api/variants');
    assert.equal(/\[就绪\].*解析缓存/.test(log), cached, log);
    return info;
  };
  assert.deepEqual((await get('/api/variants')).dimensions, [], '表里只有一个车型，另一个目录看不出是车型');
  assert.deepEqual((await get('/api/vars')).list.map(v => v.id), ['var::g_mode']);
  await post('/api/overlay', { nodeId: 'var::g_mode', data: { note: '模式' } });

  fs.writeFileSync(path.join(dir, 'v/Project.def'), table(x333, x222, 'X999 F21_999 999 AD'));
  const { dimensions: [vehicle] } = await reopen({ cached: false });
  assert.deepEqual(vehicle.values.map(v => [v.value, v.label]), [['x333', 'x333 · F21_556 · 333 · AC'], ['x222', 'X222 · F21_555 · 222 · AB']]);
  assert.deepEqual([vehicle.active, vehicle.source, vehicle.absent.map(v => v.name)], [null, { file: 'v/Project.def', section: 'general data', rows: 3 }, ['X999']]);
  // 变量随车型分开，标注跟着迁移。
  const split = ['var::@x222::g_mode', 'var::@x333::g_mode'];
  assert.deepEqual((await get('/api/vars')).list.filter(v => v.name === 'g_mode').map(v => v.id).sort(), split);
  const { overlay } = await get('/api/session/export');
  assert.deepEqual(split.map(v => overlay.nodes[v]?.note), ['模式', '模式']);
  assert.equal((await post('/api/variants', { value: 'x222' })).dimensions[0].active, 'x222');
  assert.equal((await request('/api/variants', { value: 'X999' })).status, 400, '没有目录的车型不能选');
  // 未改动时命中缓存，选择仍在。
  const again = await reopen({ cached: true });
  assert.equal(again.dimensions[0].active, 'x222');
  assert.deepEqual(again.dimensions[0].values, vehicle.values);
  const listed = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cg_variants', arguments: {} } });
  assert.equal(JSON.parse(listed.result.content[0].text).dimensions[0].values[1].label, 'X222 · F21_555 · 222 · AB');

  fs.writeFileSync(path.join(dir, 'v/Project.def'), table(x222));
  assert.deepEqual((await reopen({ cached: false })).dimensions, [], '从表里删掉后恢复原样');
});

test('选定构建配置后不划分车型，也不说 Project.def 没有对上', async (t) => {
  const { get, post } = await serve(t, { 'v/x222/map.c': 'int Map222(void) { return 1; }\n', 'v/x333/ctrl.c': 'int Ctrl333(void) { return 2; }\n', 'app/main.c': 'int main(void) { return Map222(); }\n',
    Makefile: 'all:\n\tcc -c app/main.c v/x222/map.c\n', 'Project.def': '[general data]\nY901 F21_901\nY902 F21_902\n' });
  const info = async () => { const { dimensions, unmatched } = await get('/api/variants'); return [dimensions, unmatched]; };
  assert.deepEqual(await info(), [[], 'Project.def']);
  assert.equal((await post('/api/build-configs', { profileId: 'make::Makefile', parserId: 'builtin' })).ok, true);
  assert.deepEqual(await info(), [[], undefined]);
});

/** 五种真实放法，各写明公共调用者在每个车型里连到哪一份；null 表示这个车型没有定义。 */
const entry = 'void Entry(void) { Ctrl(); }\nvoid Task_10ms(void) { Entry(); }\n', ctrl = tag => `static void Step(void) { int ${tag}; }\nvoid Ctrl(void) { Step(); }\n`;
const LAYOUTS = {
  两个车型各有一份: { files: { 'FS/X3-6/ctrl.c': ctrl('a'), 'FS/X2-8-1/ctrl.c': ctrl('b') }, Ctrl: { 'X3-6': 'FS/X3-6/ctrl.c', 'X2-8-1': 'FS/X2-8-1/ctrl.c', 其余车型: null } },
  一个车型顶替公共文件: { files: { 'FS/ctrl.c': ctrl('c'), 'FS/X3-6/ctrl.c': ctrl('a') }, Ctrl: { 'X3-6': 'FS/X3-6/ctrl.c', 其余车型: 'FS/ctrl.c' } },
  另有车型只建了别的文件: { files: { 'FS/ctrl.c': ctrl('c'), 'FS/X3-6/ctrl.c': ctrl('a'), 'FS/X2-8-1/ctrl.c': ctrl('b'), 'FS/X5-1/only51.c': 'void Only51(void) {}\n' },
    Ctrl: { 'X3-6': 'FS/X3-6/ctrl.c', 'X2-8-1': 'FS/X2-8-1/ctrl.c', 'X5-1': 'FS/ctrl.c', 其余车型: 'FS/ctrl.c' } },
  只有一个车型才有的函数: { files: { 'FS/X3-6/ctrl.c': ctrl('a'), 'FS/X2-8-1/ctrl.c': ctrl('b'), 'FS/X3-6/extra.c': 'void Extra(void) {}\n', 'FS/call.c': 'void Fs_Extra(void) { Extra(); }\n' },
    Extra: { 'X3-6': 'FS/X3-6/extra.c', 'X2-8-1': null, 其余车型: null } },
  别的模块里的同名目录: { files: { 'FS/ctrl.c': ctrl('c'), 'FS/X3-6/ctrl.c': ctrl('a'), 'BSW/can/can.c': 'void Can(void) { Can_Cfg(); }\n', 'BSW/can/X3-6/cfg.c': 'void Can_Cfg(void) {}\n' },
    Can_Cfg: { 'X3-6': 'BSW/can/X3-6/cfg.c', 其余车型: null } },
};

test('真实放法：公共调用者在每个车型里只连自己的那一份，没有定义的如实说明，换车型时调用者不变', async (t) => {
  for (const [label, { files, ...expected }] of Object.entries(LAYOUTS)) {
    const { get, post } = await serve(t, { 'app/entry.c': entry, ...files });
    const [name] = Object.keys(expected), caller = { Ctrl: 'app/entry.c::Entry', Extra: 'FS/call.c::Fs_Extra', Can_Cfg: 'BSW/can/can.c::Can' }[name];
    const { dimensions: [dimension] } = await get('/api/variants');
    assert.deepEqual([...dimension.values.map(v => v.value), dimension.rest.value].sort(), Object.keys(expected[name]).sort(), label);
    assert.ok(dimension.values.every(v => v.evidence === 'directory'), '只有目录可以作证时写明是推断');
    for (const [vehicle, file] of Object.entries(expected[name])) {
      assert.equal((await post('/api/variants', { value: vehicle })).dimensions[0].active, vehicle);
      const view = await get(`/api/view?up=0&down=1&root=${encodeURIComponent(caller)}`);
      assert.deepEqual(view.nodes.filter(n => n.name === name).map(n => n.id), file ? [`${file}::${name}`] : [], `${label} ${vehicle}`);
      assert.ok(view.nodes.some(n => n.id === caller), '公共的调用者一直在');
      const { outEdges } = await get('/api/node?id=' + encodeURIComponent(caller)), missing = outEdges.find(e => e.to === `ext::${name}`);
      assert.deepEqual([!!missing, missing?.absentIn], file ? [false, undefined] : [true, [vehicle]], `${label} ${vehicle}：没有定义要写明`);
      if (!file) assert.deepEqual((await get(`/api/view?preview=1&up=0&down=1&root=${encodeURIComponent(caller)}`)).recommendations.unlinked, [{ name, definitions: Object.values(expected[name]).filter(Boolean).length, absentIn: [vehicle] }]);
      // 只有名字的旧入口也不拿别的车型的代替。
      const bare = await get(`/api/view?up=0&down=0&root=ext::${name}`);
      assert.deepEqual([bare.nodes.map(n => n.file), bare.ambiguousNames], file ? [[file], undefined] : [[], [name]], `${label} ${vehicle}`);
    }
    await post('/api/variants', { value: null });
    const whole = await get(`/api/view?up=0&down=1&root=${encodeURIComponent(caller)}`);
    assert.deepEqual(whole.nodes.filter(n => n.name === name).map(n => n.file).sort(), [...new Set(Object.values(expected[name]).filter(Boolean))].sort(), `${label}：不选车型时全部可见`);
  }
});

test('构建配置编译了哪个车型就只看它，并写明这是构建配置选定的', async (t) => {
  const { get, post } = await serve(t, { 'app/entry.c': entry, 'FS/ctrl.c': ctrl('c'), 'FS/X3-6/ctrl.c': ctrl('a'), 'FS/X2-8-1/ctrl.c': ctrl('b'),
    'x36.mk': 'CC = gcc\nSOURCES = app/entry.c FS/X3-6/ctrl.c\ntcu:\n\t$(CC) -c $(SOURCES)\n' });
  assert.equal((await get('/api/variants')).build, undefined);
  const { profiles } = await get('/api/build-configs'), profile = profiles.find(p => p.activeFileCount === 2);
  assert.ok(profile, JSON.stringify(profiles));
  assert.equal((await post('/api/build-configs', { profileId: profile.id })).ok, true);
  const { build, dimensions } = await get('/api/variants');
  assert.deepEqual([build.vehicles, build.evidence, dimensions], [['X3-6'], 'build', []]);
  const view = await get('/api/view?up=0&down=1&root=app/entry.c::Entry');
  assert.deepEqual(view.edges.filter(e => e.callee === 'Ctrl').map(e => [e.to, e.variants, e.ambiguous]), [['FS/X3-6/ctrl.c::Ctrl', undefined, undefined]], '构建配置选定的只有一份，不带车型条件');
});

test('车型目录增加以后维度改名，原来的选择仍然有效，也清得掉', async (t) => {
  const { dir, get, post } = await serve(t, { 'app/entry.c': entry, 'FS/ctrl.c': ctrl('c'), 'FS/X3-6/ctrl.c': ctrl('a') });
  assert.equal((await post('/api/variants', { value: 'X3-6' })).dimensions[0].id, 'FS');
  for (const [rel, text] of [['GR/gear.c', 'void Gear(void) {}\n'], ['GR/X3-6/gear.c', 'void Gear(void) {}\n']]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  await post('/api/switch', { path: dir });
  const [dimension] = (await get('/api/variants')).dimensions;
  assert.notEqual(dimension.id, 'FS');
  assert.equal(dimension.active, 'X3-6');
  assert.equal((await post('/api/variants', { value: null })).dimensions[0].active, null);
  assert.equal((await get('/api/variants')).dimensions[0].active, null);
});

test('旧书签里只有一个车型的函数时，公共的变量名只换成这个车型的那一份', async (t) => {
  const { variableRemapper } = await import('../src/core/remap-symbols.js');
  const { buildIndex } = await import('../src/core/index.js');
  const files = Object.fromEntries(['363', '281'].map(v => [`${v}/app/shift.c`, `int g_gear = 0;\nvoid Shift_Main(void) { g_gear = ${v}; }\n`]));
  const { page } = variableRemapper(await buildIndex(writeProject(new Map(Object.entries({ ...files, 'common/run.c': 'void Run(void) { Shift_Main(); }\n' })), t)));
  const vars = roots => page({ roots, expansions: [], vars: ['var::g_gear'], hiddenVars: [] }).vars.sort();
  assert.deepEqual(vars(['363/app/shift.c::Shift_Main']), ['var::@363::g_gear']);
  assert.deepEqual(vars(['281/app/shift.c::Shift_Main']), ['var::@281::g_gear']);
  assert.deepEqual(vars(['common/run.c::Run', '363/app/shift.c::Shift_Main']), ['var::@281::g_gear', 'var::@363::g_gear'], '画布上有公共代码时两份都可能用到');
});
