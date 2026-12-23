import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { compactConversation, estimateMessagesTokens, estimateTokens, promptOverhead, readIntent, runAiAgent } from '../src/core/ai-agent.js';
import { renderToolOutput } from '../src/core/ai-tool-view.js';
import { aiTranslator } from '../src/core/ai-messages.js';
import { historyMessageLimit } from '../web/lib/ai-tokens.js';

const config = { baseUrl: 'http://localhost/v1', model: 'mock', toolMode: 'tools', maxTokens: 2048, contextWindow: 32768 };
const toolCalls = (calls) => Response.json({ choices: [{ message: { role: 'assistant', content: '', tool_calls:
  calls.map(([name, args], i) => ({ id: 'c' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } })) } }] });
const answer = (content = '完成。', extra = {}) => Response.json({ choices: [{ message: { content } }], ...extra });
function random(seed) {
  return () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

test('token 估算与六个常用分词器的平均值相差不超过两成', () => {
  // 参考值：o200k、Qwen3、DeepSeek-V3、GLM-4、Gemma3、Llama3 对同一段文字计数的平均值。
  const samples = [
    [67.3, '换挡控制在 10 毫秒任务里先读取输入轴转速，再根据标定表计算目标油压。若离合器温度超过上限，则进入保护模式并限制扭矩，同时把故障标志写入非易失存储，等待下次上电时由诊断模块读取。'],
    [79.2, '変速制御は 10 ミリ秒タスクで入力軸回転数を読み取り、キャリブレーションテーブルから目標油圧を計算します。クラッチ温度が上限を超えた場合は保護モードに入り、トルクを制限して故障フラグを不揮発メモリに書き込みます。'],
    [50.3, 'The shift controller reads the input shaft speed in the 10 ms task and derives the target line pressure from the calibration table. When the clutch temperature exceeds its limit, it enters protection mode, limits torque and stores a fault flag for the diagnostic module.'],
    [101.2, 'void Shift_CalcLinePress(void)\n{\n    s32 r = 0;\n    if (g_Shift_OilTemp > CAL_TEMP_MAX) {\n        r = Lib_Fixmath_Mul(g_Shift_TargetGear, 0x3FFF);\n    }\n    for (u8 i = 0; i < GEAR_NUM; i++) {\n        s_Pressure[i] = Lib_Table_Lookup(r, i * 128);\n    }\n}\n'],
    [74.3, '{"id":"common/app/shift/shift_ctrl.c::Shift_CalcLinePress","kind":"fn","line":148,"fanIn":3,"fanOut":7},{"id":"vehicle/Z144/calib/cal_shift.c::Cal_GetShiftPoint","kind":"fn","line":12,"fanIn":11,"fanOut":2}'],
  ];
  for (const [expected, text] of samples) {
    const ratio = estimateTokens(text) / expected;
    assert.ok(ratio > 0.8 && ratio < 1.2, `${ratio.toFixed(2)} ${text.slice(0, 20)}`);
  }
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(undefined), 0);
});

test('token 估算：连写长标识符、整行符号、半角片假名和俄文', () => {
  // 参考值是 Qwen3 与 Gemma 分词器计数的平均值。
  const names = ['getoilpressuretarget', 'clutchslipdetectioncounter', 'torqueconverterlockupstate', 'inputshaftspeedfiltered'];
  for (const [expected, text, tolerance] of [
    [8.5, 'calculatetransmissionoutputshaftspeedfiltered', 0.3], [10.5, 'SHIFTSCHEDULEADAPTATIONUPPERLIMIT', 0.2],
    [234, Array.from({ length: 40 }, (_, i) => names[i % 4]).join('\n'), 0.2], [329, Array.from({ length: 40 }, (_, i) => names[i % 4].toUpperCase()).join('\n'), 0.2],
    [17, '/' + '*'.repeat(400) + '/', 0.3], [200, 'ｱｲｳｴｵ'.repeat(40), 0.1], [95, 'Переключение передач управляет давлением'.repeat(10), 0.4],
  ]) {
    const ratio = estimateTokens(text) / expected;
    assert.ok(Math.abs(ratio - 1) <= tolerance, `${ratio.toFixed(2)} ${text.slice(0, 24)}`);
  }
});

test('同一步的独立查询并行执行，结果仍按原顺序交回', async () => {
  const requests = [];
  let running = 0, peak = 0;
  const started = performance.now();
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const result = await runAiAgent({
    config, prompt: '查一下',
    executeTool: async (_name, args) => {
      peak = Math.max(peak, ++running);
      await sleep(args.query === 'a' ? 120 : 60);
      running--;
      return { ok: true, query: args.query, matches: [] };
    },
    fetchImpl: async (_url, { body }) => {
      requests.push(JSON.parse(body));
      return requests.length === 1 ? toolCalls(names.map(query => ['find_symbols', { query }])) : answer();
    },
  });
  assert.equal(result.answer, '完成。');
  assert.equal(peak, 6);
  assert.ok(performance.now() - started < 360, '六次查询依次执行需要 420 ms 以上');
  const messages = requests[1].messages.filter(m => m.role === 'tool');
  assert.deepEqual(messages.map(m => JSON.parse(m.content).query), names);
  assert.deepEqual(messages.map(m => m.tool_call_id), requests[1].messages.find(m => m.tool_calls).tool_calls.map(c => c.id));
  assert.deepEqual(result.toolLog.map(t => t.arguments.query), names);
});

test('随机组合读写调用：写入从不与其他调用重叠，顺序、配对和重复查询始终正确', async () => {
  const next = random(20261222);
  for (let round = 0; round < 40; round++) {
    const requests = [], active = new Set(), executed = [];
    let version = 0, step = 0;
    const plan = Array.from({ length: 1 + Math.floor(next() * 4) }, () => Array.from({ length: 1 + Math.floor(next() * 6) }, () =>
      next() < 0.25 ? ['add_to_canvas', { functions: ['f' + Math.floor(next() * 3)] }] : ['find_symbols', { query: 'q' + Math.floor(next() * 3) }]));
    const delays = Array.from({ length: 40 }, () => Math.floor(next() * 4));
    const result = await runAiAgent({
      config: { ...config, contextWindow: 131072 }, prompt: '请把这些函数加入画布',
      executeTool: async (name, args) => {
        const write = name === 'add_to_canvas';
        if (write) assert.equal(active.size, 0, '写入前仍有调用在执行');
        else assert.ok(![...active].some(other => other === 'add_to_canvas'), '写入期间启动了查询');
        const key = name; active.add(key + executed.length); const mine = key + executed.length;
        if (write) { active.delete(mine); active.add('add_to_canvas'); }
        executed.push([name, args, version]);
        await sleep(delays[executed.length % delays.length]);
        active.delete(write ? 'add_to_canvas' : mine);
        if (write) version++;
        return { ok: true, name, args, version };
      },
      fetchImpl: async (_url, { body }) => {
        requests.push(JSON.parse(body));
        return step < plan.length ? toolCalls(plan[step++]) : answer();
      },
    });
    assert.equal(result.toolLog.length, plan.flat().length);
    const last = requests.at(-1).messages;
    const turns = last.filter(m => m.tool_calls);
    let expectedVersion = 0;
    for (const [i, message] of turns.entries()) {
      const at = last.indexOf(message);
      for (const [k, call] of message.tool_calls.entries()) {
        const reply = last[at + 1 + k];
        assert.equal(reply.role, 'tool');
        assert.equal(reply.tool_call_id, call.id);
        const output = JSON.parse(reply.content);
        if (plan[i][k][0] === 'add_to_canvas') assert.equal(output.version, ++expectedVersion);
        else if (!output.repeated) {
          assert.deepEqual(output.args, plan[i][k][1]);
          assert.equal(output.version, expectedVersion, '查询读到了错误时刻的画布');
        }
      }
    }
    // 两次写入之间，同一查询只执行一次。
    const reads = executed.filter(([name]) => name === 'find_symbols').map(([, args, at]) => args.query + '@' + at);
    assert.equal(new Set(reads).size, reads.length);
  }
});

test('暂定结果不当作定论：后台算完后用相同参数再次查询会重新执行', async () => {
  let runs = 0, step = 0;
  const outputs = [];
  await runAiAgent({
    config, prompt: '查改动',
    executeTool: async () => (++runs === 1 ? { ok: true, preliminary: '仍在计算', changedFunctions: [] } : { ok: true, snapshotId: 's1' }),
    fetchImpl: async (_url, { body }) => {
      const last = JSON.parse(body).messages.at(-1);
      if (last.role === 'tool') outputs.push(JSON.parse(last.content));
      return step++ < 3 ? toolCalls([['get_git_changes', {}]]) : answer();
    },
  });
  assert.equal(runs, 2);
  assert.deepEqual([outputs[1].snapshotId, outputs[2].repeated], ['s1', true]);
});

test('重复查询沿用前次结果；画布或源码变化、写入、抛错之后重新执行', async () => {
  let runs = 0, state = 1, step = 0, fail = true;
  const outputs = [];
  const steps = [
    [['find_symbols', { query: 'x', kind: 'fn' }], ['find_symbols', { kind: 'fn', query: 'x' }]],
    [['find_symbols', { query: 'x', kind: 'fn' }]],
    [['find_symbols', { query: 'x', kind: 'fn' }]],
    [['read_function', { name: 'flaky' }]],
    [['read_function', { name: 'flaky' }]],
  ];
  const result = await runAiAgent({
    config, prompt: '查一下', readState: () => [state],
    executeTool: async (name) => {
      runs++;
      if (name === 'read_function' && fail) { fail = false; throw new Error('分析线程中断'); }
      return { ok: true, name, matches: [] };
    },
    fetchImpl: async (_url, { body }) => {
      for (const m of JSON.parse(body).messages.filter(m => m.role === 'tool').slice(outputs.length)) outputs.push(JSON.parse(m.content));
      if (step === 2) state = 2;
      return step < steps.length ? toolCalls(steps[step++]) : answer();
    },
  });
  assert.deepEqual(outputs.map(o => Boolean(o.repeated)), [false, true, true, false, false, false]);
  assert.equal(runs, 4);
  assert.equal(outputs[4].ok, false);
  assert.equal(outputs[4].thrown, undefined);
  assert.equal(outputs[5].ok, true);
  assert.equal(result.toolLog.length, 6);
});

test('连续大结果会逐步换成摘要：每次请求都在预算内，调用与返回保持配对，仍能给出回答', async () => {
  const requests = [];
  const row = i => ({ id: `common/app/shift/shift_ctrl.c::Shift_CalcLinePress${i}`, name: `Shift_CalcLinePress${i}`, file: 'common/app/shift/shift_ctrl.c', line: i });
  const result = await runAiAgent({
    config: { ...config, contextWindow: 16384 }, prompt: '逐个检查',
    executeTool: async (_name, args) => ({ ok: true, query: args.query, matches: Array.from({ length: 200 }, (_, i) => row(i)) }),
    fetchImpl: async (_url, { body }) => {
      const request = JSON.parse(body);
      requests.push(request);
      assert.ok(estimateMessagesTokens(request.messages, true) + request.max_tokens <= 16384 + 50);
      return requests.length <= 10 ? toolCalls([['find_symbols', { query: 'q' + requests.length }], ['find_symbols', { query: 'r' + requests.length }]]) : answer('全部检查完毕。');
    },
  });
  assert.equal(result.answer, '全部检查完毕。');
  const { messages } = requests.at(-1);
  const pairs = messages.filter(m => m.tool_calls);
  assert.equal(pairs.length, 10);
  for (const message of pairs) {
    const at = messages.indexOf(message);
    assert.deepEqual(messages.slice(at + 1, at + 3).map(m => m.tool_call_id), message.tool_calls.map(c => c.id));
  }
  const contents = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
  assert.ok(contents[0].omitted && contents[0].digest.includes('Shift_CalcLinePress0'), '最早的结果保留摘要');
  assert.ok(contents.at(-1).matches.length > 5, '最近的结果保留正文');
  assert.ok(contents.at(-1).matchesOmitted > 0 && contents.at(-1).more, '截断要写明数量和续查办法');
});

test('暂时性故障自动重试，已收到正文后断开则交给界面处理', async () => {
  for (const failure of ['status', 'reset']) {
    const events = [];
    let sent = 0;
    const result = await runAiAgent({
      config, prompt: '你好', onEvent: e => events.push(e),
      fetchImpl: async () => {
        if (++sent > 1) return answer();
        if (failure === 'status') return new Response('busy', { status: 503, headers: { 'retry-after': '0.05' } });
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      },
    });
    assert.equal(result.answer, '完成。');
    assert.equal(sent, 2);
    assert.ok(events.some(e => e.type === 'status' && /重试（1\/2）/.test(e.text)));
  }
  let sent = 0;
  await assert.rejects(runAiAgent({
    config, prompt: '你好',
    fetchImpl: async () => {
      sent++;
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"前半"}}]}\n\n')); },
        pull(controller) { controller.error(Object.assign(new Error('terminated'), { cause: { code: 'UND_ERR_SOCKET' } })); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  }));
  assert.equal(sent, 1);
  let failures = 0;
  await assert.rejects(runAiAgent({ config, prompt: '你好', fetchImpl: async () => { failures++; return new Response('{"error":{"message":"坏了"}}', { status: 500 }); } }), /HTTP 500.*坏了\n.*日志/s);
  assert.equal(failures, 1, 'HTTP 500 不重试');
});

test('连不上模型服务时，三种语言都说明下一步', async () => {
  const server = http.createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  for (const [language, pattern] of [['zh-CN', /启动本地模型服务/], ['ja', /起動/], ['en', /Start the model service/]]) {
    await assert.rejects(runAiAgent({ config: { ...config, baseUrl: 'http://127.0.0.1:' + port }, prompt: 'hi', context: { language } }),
      error => { assert.match(error.message, pattern); assert.match(error.message, new RegExp('127\\.0\\.0\\.1:' + port)); return true; });
  }
  for (const [status, key] of [[401, 'api.hintKey'], [404, 'api.hintNotFound'], [429, 'api.hintRate']]) {
    await assert.rejects(runAiAgent({ config, prompt: 'hi', context: { language: 'en' },
      fetchImpl: async () => new Response('{}', { status, headers: { 'retry-after': '0.01' } }) }),
    error => { assert.ok(error.message.includes(aiTranslator('en')(key)), error.message); return true; });
  }
});

test('服务端窗口小于配置值时缩短较早内容后重试，仍放不下时说明怎样调整', async () => {
  const history = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `第${i}条 ` + '温度'.repeat(700) }));
  const sizes = [];
  const overflow = () => new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: "This model's maximum context length is 16384 tokens" } }), { status: 400 });
  const run = accept => runAiAgent({
    config: { ...config, toolMode: 'auto' }, prompt: '继续', history,
    fetchImpl: async (_url, { body }) => {
      const request = JSON.parse(body);
      assert.ok(request.tools, '窗口不足不能误判成不支持工具');
      sizes.push(request.messages.length);
      return accept(sizes.length) ? answer() : overflow();
    },
  });
  assert.equal((await run(n => n === 3)).answer, '完成。');
  assert.ok(sizes[2] < sizes[0]);
  sizes.length = 0;
  await assert.rejects(run(() => false), /32768.*压缩对话/);
  assert.equal(sizes.length, 3);
});

test('历史不论多长都能放进窗口：写明省略几条的那句话也算在内', async () => {
  for (let size = 400; size < 1200; size += 25) {
    const history = Array.from({ length: 14 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: '温度'.repeat(size) }));
    assert.equal((await runAiAgent({ config, prompt: '继续', history, fetchImpl: async () => answer() })).answer, '完成。', String(size));
  }
});

test('取消时立即结束等待中的查询，写入仍等它完成', async () => {
  for (const [name, args, waits] of [['find_symbols', { query: 'x' }, false], ['add_to_canvas', { functions: ['f'] }, true]]) {
    const abort = new AbortController();
    let finished = false;
    const began = performance.now();
    await assert.rejects(runAiAgent({
      config, prompt: '请加入画布', signal: abort.signal,
      executeTool: async () => { setTimeout(() => abort.abort(new Error('已取消')), 20); await sleep(300); finished = true; return { ok: true }; },
      fetchImpl: async () => toolCalls([[name, args]]),
    }), /已取消/);
    assert.equal(finished, waits);
    assert.equal(performance.now() - began >= 290, waits);
  }
});

test('三种语言都能区分只问解释和明确要求改图', () => {
  const cases = [
    ['为什么 main 连接到 leaf？', true, false], ['解释一下这个函数，然后把它的上游加入画布', true, true], ['说明一下这条线是否应该删除，不要改图', true, false],
    ['把 leaf 加入画布', false, true], ['这个函数为什么没有连上，请补全调用链', true, true],
    ['この関数を説明して', true, false], ['この関数は何をしていますか？', true, false], ['この関数を説明して、呼び出し元を図に追加してください', true, true],
    ['なぜ接続されているのか教えて。変更はしないで', true, false], ['leaf をキャンバスに追加してください', false, true],
    ['What does Shift_Main do?', true, false], ['Explain Shift_Main and add its callers to the canvas', true, true], ['Why was this edge removed? Do not remove anything', true, false],
    ['Please add leaf to the canvas', false, true], ['How does main connect to leaf', true, false],
  ];
  for (const [text, explaining, edit] of cases) assert.deepEqual(readIntent(text), { explaining, hasEditIntent: edit }, text);
});

test('较长的过程说明随回复保留，过渡短句和纯工具指令不保留', async () => {
  const long = '先说明结论：' + 'Shift_Main 由 10ms 任务触发，随后依次调用三个子函数。'.repeat(6);
  const say = (content, call) => Response.json({ choices: [{ message: { content, tool_calls: [{ id: 'c', type: 'function', function: { name: 'find_symbols', arguments: JSON.stringify({ query: call }) } }] } }] });
  let step = 0;
  const result = await runAiAgent({
    config, prompt: '说明一下', executeTool: async () => ({ ok: true, matches: [] }),
    fetchImpl: async () => [say(long, 'a'), say('我再查一下。', 'b'), answer('已核对。')][step++],
  });
  assert.deepEqual(result.narration, [long]);
  assert.equal(result.answer, '已核对。');
  step = 0;
  const raw = await runAiAgent({
    config: { ...config, toolMode: 'prompt' }, prompt: '说明一下', executeTool: async () => ({ ok: true, matches: [] }),
    fetchImpl: async () => [answer(JSON.stringify({ name: 'find_symbols', arguments: { query: 'x'.repeat(300) } })), answer('好')][step++],
  });
  assert.equal(raw.narration, undefined);
});

test('只读轮次的工具说明不含写入工具，误发的写入仍由执行端拦截', async () => {
  const names = tools => tools.map(tool => tool.function.name);
  const seen = [];
  for (const accessMode of ['read', 'edit']) {
    const executed = [];
    let sent = 0;
    await runAiAgent({
      config, prompt: '请加入画布', context: { accessMode },
      executeTool: async (name) => { executed.push(name); return { ok: false, blocked: true, error: '本轮只读' }; },
      fetchImpl: async (_url, { body }) => { if (!sent++) seen.push(JSON.parse(body)); return sent === 1 ? toolCalls([['add_to_canvas', { functions: ['f'] }]]) : answer(); },
    });
    assert.deepEqual(executed, ['add_to_canvas']);
  }
  const writes = ['add_call_edge', 'add_to_canvas', 'apply_labels', 'remove_from_canvas'];
  assert.ok(writes.every(name => !names(seen[0].tools).includes(name)));
  assert.ok(writes.every(name => names(seen[1].tools).includes(name)));
  const arrange = seen[0].tools.find(tool => tool.function.name === 'arrange_canvas').function.parameters;
  assert.deepEqual(arrange.properties.action.enum, ['inspect']);
  for (const language of ['zh-CN', 'ja', 'en']) {
    const { read, edit } = promptOverhead(language);
    assert.ok(read < edit * 0.75, `${language} ${read}/${edit}`);
  }
});

test('历史条数随窗口增加，被截断的长回答带标记，压缩摘要不再截断', async () => {
  assert.deepEqual([4096, 32768, 131072, 1048576].map(historyMessageLimit), [20, 20, 80, 200]);
  const requests = [];
  await runAiAgent({
    config, prompt: '继续', history: [
      { role: 'assistant', isSummary: true, text: '[上下文摘要]\n' + '要点。'.repeat(2000) },
      { role: 'user', text: '上一问' }, { role: 'assistant', text: '长回答' + 'x'.repeat(5000) + '尾' },
    ],
    fetchImpl: async (_url, { body }) => { requests.push(JSON.parse(body)); return answer(); },
  });
  const [, summary, , reply] = requests[0].messages;
  assert.equal(summary.content.length, 6000 + '[上下文摘要]\n'.length);
  assert.match(reply.content, /后面 \d+ 个字符未发送/);
});

test('压缩对话：记录放得进模型窗口，摘要有上限并注明略去的条数', async () => {
  const messages = Array.from({ length: 120 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `第${i}条，检查 common/app/f${i}.c。` + '说明内容'.repeat(300) }));
  let request;
  const result = await compactConversation({
    config: { ...config, contextWindow: 8192 }, messages,
    fetchImpl: async (_url, { body }) => { request = JSON.parse(body); return answer('模型摘要'); },
  });
  assert.equal(result.byModel, true);
  assert.ok(estimateMessagesTokens(request.messages) + request.max_tokens <= 8192);
  assert.ok(result.beforeTokens > 100_000, '按保存的正文计数');
  assert.ok(result.afterTokens < result.beforeTokens / 5, `${result.beforeTokens} -> ${result.afterTokens}`);
  assert.match(result.summary, /更早的 \d+ 条记录已略去/);
  assert.match(result.summary, /模型摘要/);
  assert.deepEqual(result.messages.slice(1), messages.slice(-4));
});

test('工具结果整理：任意结构都得到合法 JSON，不超上限，丢失内容必有说明', () => {
  const next = random(7);
  const word = () => 'w' + Math.floor(next() * 1e6).toString(36);
  const value = depth => {
    const r = next();
    if (depth > 2 || r < 0.25) return next() < 0.15 ? '源码行 ' + 'x'.repeat(Math.floor(next() * 3000)) : word();
    if (r < 0.35) return Math.floor(next() * 1000);
    if (r < 0.7) return Array.from({ length: Math.floor(next() * 40) }, () => value(depth + 1));
    const file = word() + '.c', name = word();
    return { ...(next() < 0.5 && { id: file + '::' + name, name, file }), ...Object.fromEntries(Array.from({ length: Math.floor(next() * 6) }, () => [word(), value(depth + 1)])) };
  };
  const strings = (item, out = new Set()) => {
    if (typeof item === 'string') out.add(item);
    else if (item && typeof item === 'object') Object.values(item).forEach(v => strings(v, out));
    return out;
  };
  for (let i = 0; i < 200; i++) {
    const output = { ok: true, ...Object.fromEntries(Array.from({ length: 1 + Math.floor(next() * 5) }, () => [word(), value(0)])) };
    const maxChars = 1500 + Math.floor(next() * 12000);
    const text = renderToolOutput('find_symbols', output, { maxChars, hint: '续查' });
    const parsed = JSON.parse(text);
    assert.ok(text.length <= maxChars, `${text.length} > ${maxChars}`);
    assert.equal(parsed.ok, true);
    if (!parsed.truncated) {
      const visible = [...strings(parsed)];
      for (const item of strings(output)) assert.ok(visible.some(v => v === item || v.includes(item)), '未标记截断却丢失 ' + item.slice(0, 40));
    } else assert.equal(parsed.more, '续查');
  }
});

test('画布布局和连线摘要成行发送，信息不减少', () => {
  const nodes = Array.from({ length: 60 }, (_, i) => ({ id: `common/app/f${i % 7}.c::Fn_${i < 2 ? 'Same' : i}`, name: `Fn_${i < 2 ? 'Same' : i}`, file: `common/app/f${i % 7}.c`, kind: 'fn', x: i * 10, y: i * 7, w: 90, h: 28 }));
  const edges = nodes.slice(1).map((node, i) => ({ from: nodes[i].id, to: node.id, kind: i % 9 ? 'direct' : 'var' }));
  const output = { ok: true, action: 'inspect', mode: 'group', nodes, groups: [{ id: 'common/app/f1.c', x: 1, y: 2, w: 3, h: 4 }], containers: [], edges };
  const text = renderToolOutput('arrange_canvas', output, { maxChars: 72000 });
  const view = JSON.parse(text);
  assert.ok(text.length < JSON.stringify(output).length * 0.45, `${text.length}`);
  assert.deepEqual(view.nodes, nodes.map(({ id, x, y, w, h }) => [id, x, y, w, h]));
  assert.equal(view.edges.length, edges.length);
  assert.equal(view.edges[0], `${nodes[0].id} -> ${nodes[1].id} (var)`, '重名节点仍写完整 ID');
  assert.equal(view.edges[5], 'Fn_5 -> Fn_6');
  const clipped = JSON.parse(renderToolOutput('arrange_canvas', output, { maxChars: 3000 }));
  assert.equal(clipped.nodes.length + clipped.omitted.nodes, 60);
  assert.equal(clipped.truncated, true);
});

test('工具结果整理：去掉界面专用字段，保留完整 ID、车型前缀和源码续读行号', () => {
  const id = 'common/app/shift/shift_ctrl.c::Shift_Calc';
  const steps = Array.from({ length: 5 }, (_, i) => ({ title: '层 ' + i, summary: 's'.repeat(300), nodeIds: [id + i], edgeKeys: [`${id}->${id}${i}:3`, 'shared:1'] }));
  const present = JSON.parse(renderToolOutput('present_logic', { ok: true, title: '导览', presentation: { id: 'p', steps }, chains: steps.map(s => ({ steps: [s] })), canvasOverlay: { nodeIds: [id] } }));
  assert.equal(present.chains, undefined);
  assert.equal(present.canvasOverlay, undefined);
  assert.deepEqual(present.layers.map(l => l.nodeIds), steps.map(s => s.nodeIds));
  assert.equal(present.edgeKeys.filter(key => key === 'shared:1').length, 1);
  assert.equal(present.truncated, undefined);

  const source = Array.from({ length: 900 }, (_, i) => `    line_${i}();`).join('\n');
  const read = JSON.parse(renderToolOutput('read_function', { ok: true, id, name: 'Shift_Calc', file: 'common/app/shift/shift_ctrl.c', startLine: 41, endLine: 940, source }, { maxChars: 6000, hint: '续读' }));
  const shown = read.source.slice(0, read.source.lastIndexOf('\n…[')).split('\n');
  assert.equal(shown.at(-1), `    line_${read.keptEndLine - 41}();`, 'keptEndLine 指向最后一行完整代码');
  assert.equal(read.more, '续读');

  const choice = JSON.parse(renderToolOutput('add_to_canvas', { ok: false, needsVehicleChoice: true, error: '请选择', ambiguous: Array.from({ length: 400 }, (_, i) => ({ query: 'f' + i, candidates: [id, id + '2'] })),
    pathBranches: ['Z144', 'Z155'].map(prefix => ({ prefix: 'vehicle/' + prefix, sampleFunctions: Array(8).fill(id) })) }, { maxChars: 5000 }));
  assert.deepEqual(choice.pathBranches, [{ prefix: 'vehicle/Z144' }, { prefix: 'vehicle/Z155' }]);
  assert.equal(choice.error, '请选择');
  assert.equal(choice.ambiguous.length + choice.ambiguousOmitted, 400);
});
