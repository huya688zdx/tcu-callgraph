import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchServer } from '../../scripts/lib/server.mjs';

/**
 * 启动服务和一个按脚本返回工具调用的模型，run 返回模型收到的工具结果。
 * reply(body, res) 返回非空值时由它决定这次回复；prepare(dir) 在服务启动前调整工程目录。
 */
export async function toolBench(t, files, { reply, prepare } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ai-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  prepare?.(dir);
  let calls = [], requests = [];
  const llm = http.createServer(async (req, res) => {
    if (req.method === 'GET') return void res.end(JSON.stringify({ data: [{ id: 'mock' }] })); // 页面打开助手时会问有哪些模型
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    if (reply?.(body, res)) return;
    const message = body.messages.at(-1).role === 'tool' || !calls.length ? { content: '完成。' }
      : { tool_calls: calls.map(([name, args], i) => ({ id: 'c' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } })) };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { llm.closeAllConnections(); llm.close(resolve); }));
  const srv = await launchServer({ target: dir });
  t.after(srv.close);
  const post = (route, body, options) => fetch(srv.baseUrl + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...options });
  await post('/api/ai/config', { baseUrl: 'http://127.0.0.1:' + llm.address().port, model: 'mock', toolMode: 'tools' });
  const run = async (next, options = {}) => {
    calls = next; requests = [];
    const events = (await (await post('/api/ai/chat', { prompt: '请检查', ...options })).text()).trim().split('\n').map(JSON.parse);
    const outputs = (requests.at(-1)?.messages || []).filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    return { events, outputs, requests };
  };
  return { dir, srv, post, run, setCalls: next => { calls = next; requests = []; } };
}

export const VEHICLES = ['x222', 'x223', 'x251'];
const markers = n => Array.from({ length: n }, (_, i) => `/* MARK ${i} */`).join('\n');
/** 三款车型各有一套同名文件和函数，公共层被三款共用。 */
export function threeVehicles() {
  const files = {
    'common/signals.c': 'int g_Slip;\nint g_Unused;\nvoid Input_Update(int raw)\n{\n    g_Slip = raw;\n}\n',
    'common/lib.c': `int Lib_Sat(int x)\n{\n    return x > 10 ? 10 : x;\n}\nint Lib_Long(int x)\n{\n${Array.from({ length: 300 }, (_, i) => `    x += ${i};`).join('\n')}\n    return x;\n}\n`,
    'common/dispatch.c': 'static void Disp_A(void) {}\nstatic void Disp_B(void) {}\nstatic void (*const s_DispTab[2])(void) = { Disp_A, Disp_B };\nvoid Disp_Run(int i)\n{\n    s_DispTab[i]();\n}\nvoid Disp_Lonely(void) {}\n',
    'common/fan.c': `${Array.from({ length: 8 }, (_, i) => `void Fan_Leaf${i}(void) {}`).join('\n')}\nvoid Fan_Root(void)\n{\n${Array.from({ length: 8 }, (_, i) => `    Fan_Leaf${i}();`).join('\n')}\n}\n`,
    'common/marks.c': `${markers(60)}\nvoid Marks_Fn(void) {}\n`,
    'build/opts.mk': Array.from({ length: 40 }, (_, i) => `OPT_${i} = -DMARK_${i}`).join('\n') + '\n',
  };
  VEHICLES.forEach((v, i) => {
    files[`vehicle/${v}/app/shift.c`] = `int g_Slip;\nint Lib_Sat(int x);\nint g_Ratio;\nint Shift_Calc(int gear)\n{\n    g_Ratio = g_Slip + gear + ${i};\n    return Lib_Sat(g_Ratio);\n}\nvoid Shift_Main(void)\n{\n    Shift_Calc(${i});\n}\n`.replace('int g_Slip;', 'extern int g_Slip;');
    files[`vehicle/${v}/os/os.c`] = 'void Shift_Main(void);\n/* 周期 10ms */\nvoid Task_10ms(void)\n{\n    Shift_Main();\n}\n';
  });
  return files;
}
export const shiftId = (vehicle, name = 'Shift_Calc') => `vehicle/${vehicle}/app/shift.c::${name}`;
export const taskId = vehicle => `vehicle/${vehicle}/os/os.c::Task_10ms`;
