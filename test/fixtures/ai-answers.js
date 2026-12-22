/** 助手的典型回答：多车型同名函数、路径、源码行、表格、代码、列表、引用。流式测试在每个位置切断它们。 */
const file = (tag, path) => `vehicle/${tag}/${path}`;
const RATIO = 'Shift_CalcDownshiftInterruptTorqueCompensationRatio';

export const ANSWERS = [
  `## 结论

\`vehicle/x223/app/shift_ctrl.c::${RATIO}\` 计算**降档时发动机转矩中断的补偿比例**（Q10 定点），每 10 ms 最多执行一次，由 \`vehicle/x223/os/os_task.c::Task_10ms\` 触发。

## 计算步骤

1. 用滑差 \`g_Shift_SlipSpeedRpm\` 按 32 rpm 分格，查标定表 \`Cal_GetTorqueCompMap\`。
2. 油温低于 20 ℃ 时乘以油温系数，见 vehicle/x223/app/shift_ctrl.c:21。
3. 限制到 0–921，写入 \`g_Shift_DownshiftInterruptRatio\`，见 vehicle/x223/app/shift_ctrl.c:29-31。

\`\`\`c
if (g_Tcu_OilTempDegC < SHIFT_TQCOMP_COLD_DEGC) {
    /* 冷机油压响应慢 */

    ratio = (s16)Lib_Fixmath_MulS16Q15(ratio, 3);
}
\`\`\`

| 读取方 | 周期 | 用途 | 位置 |
|---|---:|:-:|---|
| \`Task_10ms\` | 10 ms | 比例大于 0 时限制 \`a|b\` | \`common/app/torque_req.c:14\` |
| \`Can_TxTcuStatus\` | 20 ms | 发到 CAN<br>第 2 字节 | \`common/bsw/can_tx.c:10\` |

> 冷机系数经 \`Lib_Fixmath_MulS16Q15\` 以 Q15 相乘，而比例是 Q10。
> 请核对标定单位。`,
  `三款车型的 \`${RATIO}\` 查表方式相同，**差别在\`查表\`之后的处理**。

- \`vehicle/x251/app/shift_ctrl.c::${RATIO}\` 只限制变化率：
  - 每周期最多变化 32，见 [shift_ctrl.c](vehicle/x251/app/shift_ctrl.c#L21)
  - 没有限幅

  第二段仍属于这一项。
- [x] 已核对 x222
- [ ] 还没核对 *x251*

执行顺序是 \`Task_10ms\` → \`Shift_CtrlMain\` → \`Shift_StateMachineRun\` → \`Shift_ExecDownshift\`，其中先算比例。buf[3] 是 2*3 的结果，char **argv 不是加粗。

> [!WARNING]
> 强制降档的增量来自 \`veh_cfg.h\`。

3. 从三开始
4. 接着四
   \`\`\`c
   int a = 1; // 缩进的代码

   int b;
   \`\`\`
5. 五

参考 [Ollama 文档](https://ollama.com/docs?a=1&b=2)，或 https://example.com/x_y。直接写 Shift_ExecDownshift() 和 os_task.c:9 也认得。

---

### 结束`,
  `The path is \`Shift_CtrlMain\` -> \`Shift_ExecDownshift\`, called every 10 ms.
Second line with ***both*** and ~~old~~ text.

| only |
|---|
| \`Shift_CtrlMain\` |

最後に \`Shift_CtrlMain()\`、\`Task_10ms()\`（10 ms）。`,
];

const fn = (path, name) => ({ id: `${path}::${name}`, kind: 'fn', name, file: path, line: 9, end: 30, tag: /^vehicle\/(\w+)/.exec(path)?.[1] || '' });
const source = path => ({ id: path, kind: 'file', name: path.split('/').pop(), file: path, line: 0, end: 0, tag: /^vehicle\/(\w+)/.exec(path)?.[1] || '' });
const TAGS = ['x222', 'x223', 'x251'];
const each = (path, make) => TAGS.map(tag => make(file(tag, path)));
/** 名册里的定义：名字 → 工程里全部同名的。 */
export const DEFINITIONS = Object.fromEntries(Object.entries({
  ...Object.fromEntries([RATIO, 'Shift_CtrlMain', 'Shift_StateMachineRun', 'Shift_ExecDownshift'].map(name => [name, each('app/shift_ctrl.c', path => fn(path, name))])),
  Task_10ms: each('os/os_task.c', path => fn(path, 'Task_10ms')),
  Cal_GetTorqueCompMap: each('calib/cal_shift.c', path => fn(path, 'Cal_GetTorqueCompMap')),
  Lib_Fixmath_MulS16Q15: [fn('common/lib/fixmath.c', 'Lib_Fixmath_MulS16Q15')],
  Can_TxTcuStatus: [fn('common/bsw/can_tx.c', 'Can_TxTcuStatus')],
  g_Shift_SlipSpeedRpm: [{ ...fn('common/app/signals.c', 'g_Shift_SlipSpeedRpm'), id: 'var::g_Shift_SlipSpeedRpm', kind: 'var' }],
  g_Shift_DownshiftInterruptRatio: [{ ...fn('common/app/signals.c', 'g_Shift_DownshiftInterruptRatio'), id: 'var::g_Shift_DownshiftInterruptRatio', kind: 'var' }],
  'veh_cfg.h': each('inc/veh_cfg.h', source),
  'os_task.c': each('os/os_task.c', source),
  ...Object.fromEntries([...TAGS.map(tag => file(tag, 'app/shift_ctrl.c')), 'common/app/torque_req.c', 'common/bsw/can_tx.c'].map(path => [path, [source(path)]])),
}).map(([name, list]) => [name, { count: list.length, list }]));
