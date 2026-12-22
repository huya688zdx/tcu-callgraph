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
