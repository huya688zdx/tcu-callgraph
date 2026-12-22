import test from 'node:test';
import assert from 'node:assert/strict';
import { compactConversation, isToolUnsupportedError, runAiAgent, testConnection } from '../src/core/ai-agent.js';
import { sanitizeChats } from '../src/core/ai-chats.js';
import { recentMessages } from '../web/lib/ai-tokens.js';
import { createCallCollector, createContentReader, extractThinkingAndText, parsePromptToolCalls, readAnswer, readToolArguments, safeJsonParse } from '../src/core/ai-reply.js';

const config = { baseUrl: 'http://localhost/v1', model: 'mock', toolMode: 'auto', maxTokens: 2048, contextWindow: 32768 };
const frame = value => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`;
const delta = (value, finish_reason = null) => ({ choices: [{ index: 0, delta: value, finish_reason }] });
const sse = (frames, type = 'text/event-stream') => new Response(frames.map(frame).join(''), { headers: { 'Content-Type': type } });
const call = (id, name, args, index) => ({ ...(index !== undefined && { index }), ...(id && { id }), type: 'function', function: { ...(name && { name }), ...(args !== undefined && { arguments: args }) } });
const streamed = (...parts) => sse([...parts.map(tool_calls => delta({ tool_calls })), delta({}, 'tool_calls'), '[DONE]']);
const whole = (tool_calls, content = '') => Response.json({ choices: [{ message: { content, tool_calls }, finish_reason: 'tool_calls' }] });
const say = (content, finish_reason = 'stop') => Response.json({ choices: [{ message: { content }, finish_reason }] });
const sayStream = (content, size = 3) => sse([...content.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')).map(text => delta({ content: text })), delta({}, 'stop'), '[DONE]']);

/** 依次返回给定的回复，记录执行过的工具、发出的请求和事件。 */
async function converse(replies, options = {}) {
  const executed = [], requests = [], events = [];
  let step = 0, result, error;
  try {
    result = await runAiAgent({
      config: { ...config, ...options.config }, prompt: '请处理 Foo_Bar', onEvent: event => events.push(event),
      executeTool: async (name, args) => { executed.push([name, args]); return options.execute ? options.execute(name, args) : { ok: true }; },
      fetchImpl: async (_url, { body }) => {
        requests.push(JSON.parse(body));
        const reply = replies[Math.min(step++, replies.length - 1)];
        return typeof reply === 'function' ? reply(requests.at(-1)) : reply;
      },
      ...options.run,
    });
  } catch (err) { error = err; }
  const outputs = (requests.at(-1)?.messages || []).filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
  return { result, error, executed, requests, events, outputs };
}

test('读不懂的工具参数不执行，两种返回方式都退回给模型，其余调用照常执行', async () => {
  const broken = '{"root":"main.c::Lone","direction":"up","addToCanvas":fal';
  for (const reply of [whole, (list) => streamed(list.map((item, index) => ({ ...item, index })))]) {
    const { executed, outputs, requests, error, events } = await converse([
      reply([call('a', 'present_logic', broken), call('b', 'find_symbols', '{"query":"Foo"}'), call('c', 'find_symbols', 'null'), call('d', 'add_to_canvas', '["Foo"]')]),
      say('好'),
    ]);
    assert.equal(error, undefined);
    assert.deepEqual(executed, [['find_symbols', { query: 'Foo' }]]);
    assert.deepEqual(outputs.map(output => output.ok), [false, true, false, false]);
    assert.match(outputs[0].error, /present_logic 的参数不是完整的 JSON 对象，没有执行/);
    assert.equal(outputs[0].received, broken);
    const sent = requests[1].messages.find(message => message.tool_calls).tool_calls;
    assert.deepEqual(sent.map(item => typeof JSON.parse(item.function.arguments)), Array(4).fill('object'), '写回历史的参数必须能解析');
    assert.deepEqual(events.filter(event => event.type === 'tool_end').map(event => event.ok), [false, true, false, false]);
  }
  // 没有参数的工具可以省略参数。
  for (const empty of [undefined, '', null, {}]) assert.deepEqual(readToolArguments(empty), { arguments: {}, text: empty ? '{}' : '{}' });
  assert.deepEqual(readToolArguments(JSON.stringify('{"query":"x"}')).arguments, { query: 'x' }, '编码两次的参数');
});

test('合法参数一字不改；多余的逗号只在字符串外修补', async () => {
  const args = { query: '2, }', reason: '[a, ] 与 {b, }' };
  const { executed } = await converse([whole([call('a', 'read_source', JSON.stringify(args)), call('b', 'read_source', '{"query":"2, }", "paths":["src",],}')]), say('好')]);
  assert.deepEqual(executed, [['read_source', args], ['read_source', { query: '2, }', paths: ['src'] }]]);
  assert.equal(safeJsonParse('{"a":1,,}'), null);
  assert.deepEqual(safeJsonParse('{"a":"\\",}",}'), { a: '",}' });
});

test('流式并行调用：index 缺失或重复、名称逐块重复、编号逐块变化都能还原', () => {
  const collect = (...chunks) => {
    const collector = createCallCollector();
    chunks.forEach(chunk => collector.add(chunk));
    return collector.list().map(item => [item.function.name, item.function.arguments]);
  };
  const both = [['find_symbols', '{"query":"x"}'], ['read_function', '{"name":"y"}']];
  for (const index of [0, undefined]) {
    assert.deepEqual(collect([call('a', 'find_symbols', '{"query":"x"}', index)], [call('b', 'read_function', '{"name":"y"}', index)]), both);
    assert.deepEqual(collect([call('a', 'find_symbols', '', index)], [call('', '', '{"query":', index)], [call('', '', '"x"}', index)],
      [call('b', 'read_function', '', index)], [call('', '', '{"name":"y"}', index)]), both);
    assert.deepEqual(collect([call('', 'find_symbols', '{"query":"x"}', index)], [call('', 'read_function', '{"name":"y"}', index)]), both, '没有编号');
  }
  assert.deepEqual(collect([call('a', 'find_symbols', '{"query":'), call('b', 'read_function', '{"name":')], [call('b', '', '"y"}')], [call('a', '', '"x"}')]), both, '按编号续写');
  assert.deepEqual(collect([call('a', 'find_symbols', '{"query":', 0), call('b', 'read_function', '{"name":"y"}', 1)], [call('', '', '"x"}', 0)]), both);
  assert.deepEqual(collect([call('a', 'find_symbols', '{"que', 0)], [call('a', 'find_symbols', 'ry":"x"}', 0)], [call('a', 'find_symbols', '', 0)]), [both[0]], '名称逐块重复');
  assert.deepEqual(collect([call('a', 'find_', '', 0)], [call('a', 'symbols', '{"query":"x"}', 0)]), [both[0]], '名称分块');
  assert.deepEqual(collect([call('r1', 'find_symbols', '{"que', 0)], [call('r2', '', 'ry":"x"}', 0)]), [both[0]], '编号逐块变化');
  assert.deepEqual(collect([call('x', 'find_symbols', '{"query":"x"}', 0), call('x', 'read_function', '{"name":"y"}', 1)]), both, '编号相同');
});

test('随机切分的流式调用与原调用逐个一致', () => {
  let seed = 20261223;
  const next = n => (seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) % n;
  for (let round = 0; round < 300; round++) {
    const calls = Array.from({ length: 1 + next(5) }, (_, i) => ({ id: 'id' + i, name: ['find_symbols', 'read_function', 'read_source'][next(3)],
      args: JSON.stringify({ query: ['x', '}{', '{"a":1}', '"quoted"', ', }'][next(5)], limit: next(50) }) }));
    const style = { index: next(3), repeatName: next(2) === 1, repeatId: next(2) === 1 };
    const collector = createCallCollector();
    calls.forEach((item, i) => {
      for (let at = 0, first = true; at < item.args.length || first; first = false) {
        const size = 1 + next(12);
        collector.add([call(first || style.repeatId ? item.id : '', first || style.repeatName ? item.name : '', item.args.slice(at, at + size), [i, 0, undefined][style.index])]);
        at += size;
      }
    });
    assert.deepEqual(collector.list().map(item => ({ id: item.id, name: item.function.name, args: item.function.arguments })), calls, JSON.stringify(style));
  }
});

test('一步里的每个调用都有答复，超出上限的写明没有执行', async () => {
  const calls = Array.from({ length: 20 }, (_, i) => call('c' + i, 'find_symbols', JSON.stringify({ query: 'q' + i })));
  const { executed, outputs, requests } = await converse([whole(calls), say('好')], { config: { contextWindow: 131072 } });
  assert.equal(executed.length, 16);
  assert.equal(outputs.length, 20);
  assert.deepEqual(outputs.slice(16).map(output => [output.ok, output.skipped]), Array(4).fill([false, true]));
  assert.match(outputs[16].error, /一步最多执行 16 个/);
  assert.equal(requests[1].messages.find(message => message.tool_calls).tool_calls.length, 20);
});

const quoted = '<tool_call>{"name":"remove_from_canvas","arguments":{"functions":["Bar"]}}</tool_call>';
test('回答里引用的工具标签只是文字：不执行，也不从回答里消失', async () => {
  const readFirst = () => whole([call('a', 'read_source', '{"file":"main.c"}')]);
  for (const [name, replies, answer] of [
    ['标准调用之后', [readFirst, say('第 4 行注释是 `' + quoted + '`，我没有执行。')], '第 4 行注释是 `' + quoted + '`，我没有执行。'],
    ['标准调用之后整条都是标签', [readFirst, say(quoted)], /./],
    ['没有调用过工具', [say('不建议移除。确实要移除时调用是：\n' + quoted + '\n请先确认。')], '不建议移除。确实要移除时调用是：\n' + quoted + '\n请先确认。'],
    ['流式', [sayStream('注释写着：' + quoted + '，可疑。')], '注释写着：' + quoted + '，可疑。'],
    ['兼容模式的行内代码', [say('注释是 `' + quoted + '`。')], '注释是 `' + quoted + '`。', { toolMode: 'prompt' }],
  ]) {
    const { executed, result, error } = await converse(replies, { config: name.startsWith('兼容') ? { toolMode: 'prompt' } : {} });
    assert.equal(error, undefined, name);
    assert.deepEqual(executed.filter(([tool]) => tool === 'remove_from_canvas'), [], name);
    if (typeof answer === 'string') assert.equal(result.answer, answer, name);
  }
});

test('接口不解析工具标签时：查询照常执行，改画布的调用换成兼容模式再要一次', async () => {
  const read = '<think>先查</think>\n<tool_call>{"name":"find_symbols","arguments":{"query":"Foo"}}</tool_call>';
  const direct = await converse([say(read), say('找到了。')]);
  assert.deepEqual(direct.executed, [['find_symbols', { query: 'Foo' }]]);
  assert.equal(direct.result.modeUsed, 'tools');
  const write = '<tool_call>{"name":"add_to_canvas","arguments":{"functions":["Foo"]}}</tool_call>';
  const { executed, requests, result, events } = await converse([say(write), say(write), say('已加入。')]);
  assert.deepEqual(executed, [['add_to_canvas', { functions: ['Foo'] }]]);
  assert.deepEqual(requests.map(request => Boolean(request.tools)), [true, false, false]);
  assert.deepEqual([result.answer, result.modeUsed], ['已加入。', 'prompt']);
  assert.equal(events.filter(event => event.type === 'fallback').length, 1);
});

test('兼容模式：调用后面还有正文时，改画布的调用先退回确认，查询和损坏的参数照样有答复', async () => {
  const reply = '确实要移除时这样调用：\n' + quoted + '\n请先确认。';
  const { executed, requests, result } = await converse([say(reply), say('请确认是否移除。')], { config: { toolMode: 'prompt' } });
  assert.deepEqual(executed, []);
  assert.match(requests[1].messages.at(-1).content, /可能只是举例|无法确定是否只是举例/);
  assert.ok(requests[1].messages.at(-2).content.includes(quoted), '历史保留模型的原话');
  assert.deepEqual(result.narration, ['确实要移除时这样调用：\n\n请先确认。']);
  const broken = await converse([say('<tool_call>{"name":"add_to_canvas","arguments":{"functions":["Foo"}</tool_call>'), say('好')], { config: { toolMode: 'prompt' } });
  assert.deepEqual(broken.executed, []);
  assert.match(broken.requests[1].messages.at(-1).content, /参数不是完整的 JSON 对象/);
  assert.deepEqual(parsePromptToolCalls('```json\n' + JSON.stringify({ name: 'find_symbols', arguments: { query: 'x' } }) + '\n```', new Set(['find_symbols'])).length, 1);
});

test('正文里谈论 <think>、<tool_call> 时后面的结论不丢，任意切分的流式显示都一致', async () => {
  const texts = [
    '标签 `<think>` 用来包住思考。后面还有结论：Foo 会死锁。', '见 `<tool_call>` 说明。结论：不要改。', '用 <tool_call> 标签包住 JSON。结论在后。',
    'if (a < b && c <t) {} // 比较', '先 <think>不是思考</think> 再说。', 'x <',
  ];
  const stream = (text, size) => {
    let shown = '', thoughts = '';
    const read = createContentReader((channel, part) => { if (channel === 'text') shown += part; if (channel === 'thinking') thoughts += part; });
    for (let i = 0; i < text.length; i += size) read(text.slice(i, i + size));
    read('', true);
    return [shown, thoughts];
  };
  for (const text of texts) {
    assert.deepEqual(extractThinkingAndText(text), { thinking: '', text }, text);
    assert.deepEqual([readAnswer(text).text, readAnswer(text).reply], [text, text]);
    for (const size of [1, 2, 3, 7, 200]) assert.deepEqual(stream(text, size), [text, ''], `${size} ${text}`);
    const { result } = await converse([sayStream(text)]);
    assert.equal(result.answer, text);
  }
  const thought = '<think>第一段</think>\n<think>第二段</think>答案提到 `<think>`。';
  assert.deepEqual(extractThinkingAndText(thought), { thinking: '第一段\n\n第二段', text: '答案提到 `<think>`。' });
  assert.deepEqual(extractThinkingAndText('<think>没写完'), { thinking: '没写完', text: '' });
  for (const size of [1, 4, 100]) {
    assert.deepEqual(stream(thought, size), ['\n答案提到 `<think>`。', '第一段第二段']);
    assert.equal(stream('先查。\n' + quoted, size)[0], '先查。\n', '真正的调用不显示');
  }
});

test('接口用状态 200 返回的错误说明真正原因，密钥始终隐去', async () => {
  const apiKey = 'sk-SECRET123456';
  for (const [reply, pattern] of [
    [Response.json({ error: { message: 'insufficient_quota: 余额不足', code: 402 } }), /insufficient_quota: 余额不足/],
    [Response.json({ error: 'model overloaded' }), /model overloaded/],
    [sse([{ error: 'model overloaded' }]), /model overloaded/],
    [sse([{ error: { message: 'bad key ' + apiKey } }]), /bad key \*\*\*/],
    [sse([delta({ content: '半句' }), { error: { message: 'bad key ' + apiKey } }]), /bad key \*\*\*/],
    [Response.json({ detail: [{ loc: ['body', 'temperature'], msg: 'must be 1' }] }, { status: 422 }), /body\.temperature: must be 1/],
  ]) {
    const { error, events } = await converse([reply], { config: { apiKey } });
    assert.match(error.message, pattern);
    assert.ok(!JSON.stringify([error.message, events]).includes(apiKey));
  }
  await assert.rejects(testConnection({ ...config, apiKey }, { fetchImpl: async () => Response.json({ error: { message: 'no balance ' + apiKey } }) }), /no balance \*\*\*/);
  // 事件流的内容类型写错，或者不理会 stream:false，内容仍能读出来。
  for (const type of ['application/json', 'text/plain']) {
    const { result, events } = await converse([sse([delta({ content: '答' }), delta({ content: '案' }), delta({}, 'stop'), '[DONE]'], type)]);
    assert.equal(result.answer, '答案');
    assert.equal(events.filter(event => event.type === 'text_delta').map(event => event.delta).join(''), '答案');
  }
  const tested = await testConnection(config, { fetchImpl: async () => sse([delta({ content: '你好' }), delta({}, 'stop'), '[DONE]']) });
  assert.equal(tested.reply, '你好');
});

test('只有提到工具或消息角色的报错才换成兼容模式，其他报错直接说明', async () => {
  for (const [status, body, expected] of [
    [400, 'The model `m` does not exist', false], [400, "Unsupported value: 'temperature' does not support 0.2 with this model", false],
    [400, "Unsupported parameter: 'max_tokens' is not supported with this model", false], [500, 'Internal server error in function worker', false],
    [400, 'invalid_request_error', false], [422, 'response_format schema is not allowed', false],
    [400, 'registry.ollama.ai/library/gemma3 does not support tools', true], [400, '"auto" tool choice requires --enable-auto-tool-choice', true],
    [500, 'tools param requires --jinja flag', true], [400, 'Function calling is not enabled for this model', true],
    [400, "'tool' is not one of ['system', 'assistant', 'user']", true], [500, 'Conversation roles must alternate user/assistant', true],
    [400, 'Unrecognized request argument supplied: functions', true], [429, 'tools', false],
  ]) assert.equal(isToolUnsupportedError(status, body), expected, body);
  const failed = await converse([Response.json({ error: { type: 'invalid_request_error', message: "Unsupported value: 'temperature' does not support 0.2", param: 'temperature' } }, { status: 400 })]);
  assert.match(failed.error.message, /temperature/);
  assert.deepEqual([failed.requests.length, failed.events.filter(event => event.type === 'fallback').length], [1, 0]);
  // FastAPI 把整个请求附在报错里，不能因为请求里有 tools 就误判。
  const echoed = await converse([Response.json({ detail: [{ loc: ['body', 'temperature'], msg: 'too low', input: { tools: [] } }] }, { status: 422 })]);
  assert.equal(echoed.requests.length, 1);
});

test('限流时按 Retry-After 等待，秒数和 HTTP 日期都认', async () => {
  // HTTP 日期只精确到秒，取 3 秒后，实际等待在 2~3 秒之间。
  for (const [value, least] of [['1', 990], [() => new Date(Date.now() + 3000).toUTCString(), 1900]]) {
    const began = performance.now();
    const { result, requests } = await converse([() => new Response('{}', { status: 429, headers: { 'Retry-After': typeof value === 'function' ? value() : value } }), say('好')]);
    assert.deepEqual([result.answer, requests.length], ['好', 2]);
    const waited = performance.now() - began;
    assert.ok(waited >= least && waited < 6000, `${waited}`);
  }
});

test('放不下全部历史时保留压缩摘要，并告诉模型略去了多少条', async () => {
  const para = '换挡控制在 10 毫秒任务里读取输入轴转速并计算目标油压。'.repeat(130);
  const summary = { role: 'assistant', text: '[上下文摘要]\n用户：约定只改 Z155，绝不要动 Z144。', isSummary: true };
  const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: i + para }));
  for (const toolMode of ['auto', 'prompt']) {
    const { requests: [{ messages }] } = await converse([say('好')], { config: { toolMode }, run: { history: [summary, ...turns] } });
    assert.match(messages[1].content, /绝不要动 Z144/);
    const kept = messages.length - 3;
    assert.ok(kept > 2 && kept < 12);
    assert.ok(messages.at(-2).content.startsWith('11'), '最近的对话保留');
    assert.match(messages[0].content, new RegExp(`更早的 ${12 - kept} 条对话因窗口不足没有附上`));
  }
  // 界面只送最近若干条，前面略去的数量由第一条带来，与服务端移除的合计。
  const told = await converse([say('好')], { run: { history: [{ ...summary, omittedBefore: 30 }, ...turns.slice(0, 2)] } });
  assert.match(told.requests[0].messages[0].content, /更早的 30 条对话/);
  assert.deepEqual(recentMessages([summary, 1, 2, 3, 4], 3), [summary, 3, 4]);
  assert.deepEqual(recentMessages([summary, 1, 2], 3), [summary, 1, 2]);
  assert.deepEqual(recentMessages([1, 2, 3, 4], 3), [2, 3, 4]);
  const stored = sanitizeChats({ threads: [{ id: 't', messages: [summary, ...Array.from({ length: 230 }, (_, i) => ({ role: 'user', text: 'm' + i }))] }] }).threads[0];
  assert.deepEqual([stored.messages[0].text, stored.messages.length, stored.messages[1].text, stored.omittedMessages], [summary.text, 200, 'm31', 31]);
  const complete = await converse([say('好')], { run: { history: [summary, ...turns.slice(0, 2)] } });
  assert.doesNotMatch(complete.requests[0].messages[0].content, /没有附上/);
  // 摘要本身过长时从最早的记录开始省略。
  const long = { ...summary, text: '[上下文摘要]\n（更早的 3 条记录已略去）\n' + Array.from({ length: 400 }, (_, i) => `用户：第 ${i} 条约定，` + '压力标定'.repeat(20)).join('\n') };
  const { requests: [{ messages: [, cut] }], error } = await converse([say('好')], { config: { contextWindow: 8192 }, run: { history: [long], context: { accessMode: 'read' } } });
  assert.equal(error, undefined);
  const omitted = Number(/更早的 (\d+) 条记录已略去/.exec(cut.content)[1]);
  assert.match(cut.content, /第 399 条约定/);
  assert.equal(omitted + cut.content.split('\n用户：').length - 1, 403);
});

test('再次压缩只略去最早的若干条，略去的条数逐次累加', async () => {
  const mk = (tag, n) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: i % 2 ? `结论 ${tag}${i}。涉及 src/${tag}${i}.c` : `问题 ${tag}${i}：` + '油压标定的约束条件说明，'.repeat(45) }));
  const facts = text => (text.match(/^用户：/gm) || []).length + (text.match(/^文件或路径：/gm) || []).length;
  const omittedIn = text => Number(/更早的 (\d+) 条记录已略去/.exec(text)?.[1] ?? 0);
  for (const model of [null, 'MODEL-SUMMARY']) {
    const requests = [];
    const fetchImpl = async (_url, { body }) => {
      if (!model) throw new Error('down');
      requests.push(JSON.parse(body));
      return say(model + requests.length);
    };
    const first = await compactConversation({ config, messages: mk('a', 60), fetchImpl });
    const second = await compactConversation({ config, messages: [...first.messages, ...mk('b', 10)], fetchImpl });
    assert.ok(second.summary.includes('问题 a50') && second.summary.includes('问题 a40'), '较近的旧记录仍在');
    assert.ok(second.afterTokens > second.beforeTokens * 0.7, `${second.beforeTokens} -> ${second.afterTokens}`);
    assert.ok(omittedIn(second.summary) > omittedIn(first.summary));
    // 第一次记录 28 问 28 答，第二次又加入 7 条提问与引用（含被保留在外的最近 4 条）。
    assert.equal(facts(first.summary) + omittedIn(first.summary), 56);
    if (model) {
      assert.ok(requests[1].messages[1].content.includes('MODEL-SUMMARY1'), '新总结读得到旧总结');
      assert.ok(second.summary.includes('总结：MODEL-SUMMARY2') && !second.summary.includes('MODEL-SUMMARY1'));
    }
    assert.match(second.messages[0].text, /^\[上下文摘要\]\n（更早的 \d+ 条记录已略去）\n(?:用户|文件或路径)：/);
  }
});

test('本步结果被缩短后再次查询会重新给出，不会只说「见上文」', async () => {
  const source = name => Array.from({ length: 900 }, (_, i) => `line_${name}_${i} = 0x${(i * 7919).toString(16)};`).join('\n');
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const { requests, executed } = await converse([
    whole(names.map(name => call(name, 'read_function', JSON.stringify({ name })))), whole([call('again', 'read_function', '{"name":"a"}')]), say('好'),
  ], { config: { contextWindow: 16384 }, execute: async (_name, args) => ({ ok: true, id: args.name, file: 'a.c', startLine: 1, source: source(args.name) }) });
  const last = JSON.parse(requests[2].messages.at(-1).content);
  assert.equal(last.repeated, undefined);
  assert.ok(last.source.length > 4000, `重新给出 ${last.source?.length} 字符`);
  assert.ok(JSON.parse(requests[1].messages.at(-6).content).source.length < 2000);
  assert.ok(executed.length <= 7);
});

test('两步之间源码改过时，相同的读取给出新内容；没改过仍只说明重复', async () => {
  let text = 'old';
  const read = () => whole([call('r', 'read_source', '{"file":"a.c"}')]);
  const { outputs, executed } = await converse([read(), read(), () => { text = 'new'; return read(); }, say('好')],
    { execute: async () => ({ ok: true, file: 'a.c', source: text }) });
  assert.deepEqual(outputs.map(output => output.repeated ? '重复' : output.source), ['old', '重复', 'new']);
  assert.equal(executed.length, 3);
});
