import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchServer } from '../../scripts/lib/server.mjs';

/**
 * 启动服务和一个按脚本返回工具调用的模型。run 返回事件和模型收到的工具结果。
 * next 是一步里的调用列表；steps 是多步，每步一个列表，或在模型思考时执行的函数。
 */
export async function toolBench(t, files, { config = {}, prepare } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ai-tools-'));
  // Windows 下先等待服务释放 Git 文件监听，再清理临时工程。即使清理失败也不能留下监听端口。
  let srv, llm;
  t.after(async () => {
    try {
      await srv?.close();
    } finally {
      if (llm?.listening) await new Promise(resolve => llm.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const write = entries => {
    for (const [rel, text] of Object.entries(entries)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
  };
  write(files);
  prepare?.(dir);
  let steps = [], requests = [];
  llm = http.createServer(async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'mock' }] }));
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    let calls = steps[requests.length - 1];
    if (typeof calls === 'function') calls = await calls();
    const message = !calls?.length ? { content: '完成。' }
      : { tool_calls: calls.map(([name, args], i) => ({ id: `c${requests.length}_${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  srv = await launchServer({ target: dir });
  const post = (route, body) => fetch(srv.baseUrl + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const get = async route => (await fetch(srv.baseUrl + route)).json();
  await post('/api/ai/config', { baseUrl: 'http://127.0.0.1:' + llm.address().port, model: 'mock', toolMode: 'tools', ...config });
  // 浏览器测试也能使用同一组模型响应，由真实的界面发起对话。
  const prepareSteps = next => {
    steps = next; requests = [];
    return requests;
  };
  const runSteps = async (next, options = {}) => {
    prepareSteps(next);
    const events = (await (await post('/api/ai/chat', { prompt: '请检查', ...options })).text()).trim().split('\n').map(JSON.parse);
    const outputs = (requests.at(-1)?.messages || []).filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    return { events, outputs, requests, changeset: events.find(event => event.type === 'changeset')?.changesetId,
      summaries: events.filter(event => event.type === 'tool_end').map(event => event.summary) };
  };
  return { dir, srv, post, get, write, prepareSteps, runSteps, run: (next, options) => runSteps([next], options),
    one: async (name, args, options) => (await runSteps([[[name, args]]], options)).outputs[0] };
}
