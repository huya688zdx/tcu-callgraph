import test from 'node:test';
import assert from 'node:assert/strict';
import { compactConversation, estimateMessagesTokens, estimateTokens } from '../src/core/ai-agent.js';
import { renderToolOutput } from '../src/core/ai-tool-view.js';

const config = { baseUrl: 'http://localhost/v1', model: 'mock', toolMode: 'tools', maxTokens: 2048, contextWindow: 32768 };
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

test('压缩对话：记录放得进模型窗口，摘要有上限并注明略去的条数', async () => {
  const messages = Array.from({ length: 120 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `第${i}条，检查 common/app/f${i}.c。` + '说明内容'.repeat(300) }));
  let request;
  const result = await compactConversation({
    config: { ...config, contextWindow: 8192 }, messages,
    fetchImpl: async (_url, { body }) => { request = JSON.parse(body); return answer('模型摘要'); },
  });
  assert.equal(result.byModel, true);
  assert.ok(estimateMessagesTokens(request.messages) + request.max_tokens <= 8192);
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
