import test from 'node:test';
import assert from 'node:assert/strict';
import { compactConversation, runAiAgent } from '../src/core/ai-agent.js';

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
