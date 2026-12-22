import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens } from '../src/core/ai-agent.js';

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
