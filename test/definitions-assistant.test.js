/** 助手按名字取函数时同样不替用户挑：移出过画布不改变名字指的是谁，结果截断和说不准的地方都要写明。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchServer } from '../scripts/lib/server.mjs';
import { namesakes } from './fixtures/namesakes.js';
import { writeProject } from './fixtures/variant-project.js';

/** 让模型依次调用给出的工具，返回每次工具的回答。 */
async function assistant(t, srv, calls) {
  const answers = [];
  let turn = 0;
  const model = http.createServer((req, res) => {
    let body = '';
    req.on('data', part => { body += part; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
      const { stream, messages } = JSON.parse(body);
      if (stream) { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'stream not supported' } })); }
      if (turn) answers.push(JSON.parse(messages.findLast(message => message.role === 'tool').content));
      const call = calls[turn++];
      res.end(JSON.stringify({ choices: [{ message: call ? { role: 'assistant', content: '', tool_calls: [{ id: `c${turn}`, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
        : { role: 'assistant', content: 'done' } }] }));
    });
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }));
  const post = async (url, body, headers = {}) => fetch(srv.baseUrl + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.ok((await post('/api/ai/config', { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, model: 'fixture', apiKey: 'k', toolMode: 'native' })).ok);
  const session = (await fetch(srv.baseUrl + '/api/view?root=x')).headers.get('X-Callgraph-Session');
  await (await post('/api/ai/chat', { prompt: '把 Shift_Main 加进来' }, { 'X-Callgraph-Session': session })).text();
  assert.equal(answers.length, calls.length, '每次工具都有回答');
  return answers;
}
async function serve(t, files) {
  const srv = await launchServer({ target: writeProject(files, t) });
  t.after(() => srv.close());
  const send = async (url, body) => (await fetch(srv.baseUrl + url, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  return { srv, send };
}

test('363 从画布移出过以后，裸名字仍有歧义，完整 id 仍读得到、加得回来', async (t) => {
  const project = namesakes('directories'), { srv, send } = await serve(t, project.files), both = [project[281], project[363]];
  await send('/api/page', { roots: [project.run], expansions: [], vars: [], hiddenVars: [], up: 0, down: 1 });
  assert.equal((await send('/api/delete', { nodes: [project[363]] })).ok, true);
  const [found, bare, exact, traced, added, restored] = await assistant(t, srv, [['find_symbols', { query: 'Shift_Main' }], ['read_function', { name: 'Shift_Main' }], ['read_function', { name: project[363] }],
    ['trace_upstream', { functions: ['Shift_Main'] }], ['add_to_canvas', { functions: ['Shift_Main'] }], ['add_to_canvas', { functions: [project[363]] }]]);
  assert.deepEqual(found.matches.map(match => [match.id, !!match.removedFromCanvas]), [[project[281], false], [project[363], true]]);
  for (const answer of [bare, traced, added]) {
    assert.equal(answer.ok, false);
    assert.deepEqual([answer.ambiguous[0].candidates, answer.ambiguous[0].removedFromCanvas], [both, [project[363]]]);
  }
  assert.match(exact.source, /g_gear = 363/);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal((await send('/api/node?id=' + encodeURIComponent(project[363]))).hidden, false, '加回来就不再是移出状态');
});

test('结果截断时给出真实总数并说明；一处调用的几个候选不会写成都会调用', async (t) => {
  const files = new Map(Array.from({ length: 47 }, (_, i) => [`m${String(i).padStart(2, '0')}/x.c`, `static void Shift_Main(void) {}\nvoid Start_${i}(void) { Shift_Main(); }`]));
  const many = await serve(t, files), [cut, whole] = await assistant(t, many.srv, [['find_symbols', { query: 'Shift_Main' }], ['find_symbols', { query: 'Shift_Main', limit: 50 }]]);
  assert.deepEqual([cut.matches.length, cut.total, cut.truncated, whole.matches.length, whole.total, whole.truncated], [20, 47, true, 47, 47, undefined]);
  assert.match(cut.note, /27/);

  const project = namesakes('noHint'), { srv } = await serve(t, project.files), [read, traced] = await assistant(t, srv, [['read_function', { name: 'Common_Run' }], ['trace_upstream', { functions: [project[363]] }]]);
  assert.deepEqual(read.calls.map(call => [call.to, call.ambiguous]).sort(), [[project[363], true], [project[281], true]].sort());
  assert.ok(read.callsNote);
  assert.ok(traced.traces[0].directCallers.every(call => call.ambiguous));
  // 只有一个车型才有的函数：写明在哪些车型没有定义，以及定义在哪里。
  const layered = await serve(t, new Map([['FS/ctrl.c', 'void Ctrl(void) {}'], ['FS/X3-6/ctrl.c', 'void Ctrl(void) {}'], ['FS/X3-6/extra.c', 'void Extra(void) {}'], ['app/run.c', 'void Run(void) { Extra(); }']]));
  const [run] = await assistant(t, layered.srv, [['read_function', { name: 'Run' }]]);
  assert.deepEqual(run.calls.map(({ to, variants, absent, definedIn }) => [to, variants, absent, definedIn]),
    [['FS/X3-6/extra.c::Extra', ['X3-6'], undefined, undefined], ['ext::Extra', ['其余车型'], true, ['FS/X3-6/extra.c::Extra']]]);
});
