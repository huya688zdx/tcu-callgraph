import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
  const dir = writeProject(new Map(Object.entries(files)), t);
  const srv = await launchServer({ target: dir });
  t.after(() => srv.close());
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

test('车型目录增减后，变量的标注、隐藏、书签、画布和时间轴继续有效', async (t) => {
  const { dir, get, post, ids } = await serve(t, { ...common, ...vehicle('Z144', 1) });
  const id = (await get('/api/vars')).list.find(v => v.name === 'g_mode').id;
  assert.equal(id, 'var::g_mode');
  await post('/api/overlay', { nodeId: id, data: { note: '模式' } });
  await post('/api/overlay', { edgeKey: 'app/shift.c::Shift_End->var::g_mode:0', data: { note: '公共读' } });
  await post('/api/overlay', { edgeKey: `${cal('Z144')}->var::g_mode:0`, data: { note: 'Z144 写' } });
  await post('/api/bookmarks', { name: '模式变量', roots: ['app/shift.c::Shift_End'], up: 0, down: 0, vars: [id], expansions: [] });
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
  const view = await get(`/api/view?root=app/shift.c::Shift_End&up=0&down=0&vars=${split.map(encodeURIComponent).join(',')}`);
  assert.deepEqual(ids(view), ['app/shift.c::Shift_End', ...split]);
  assert.deepEqual(view.nodes.filter(n => n.kind === 'var').map(n => n.note), ['模式', '模式']);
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
