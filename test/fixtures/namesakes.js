/**
 * 两个车型 363 与 281 各有一个 Shift_Main 的小工程，几种放法。
 * 每份定义都写自己的车型号，取到哪一份一看源码就知道；281 的行号比 363 大 3，两份不会凑巧同行。
 */
const shift = (v, { isStatic = false } = {}) => `/* ${v} */\n${v === 281 ? '\n\n\n' : ''}extern int g_gear;
static int Shift_Calc(int x) { return x + ${v}; }
int Only_${v}(void) { return ${v}; }
${isStatic ? 'static ' : ''}int Shift_Main(int x)
{
  g_gear = ${v};
  return Shift_Calc(x) + Only_${v}();
}
${isStatic ? `void Own_${v}(void) { Shift_Main(1); }\n` : ''}`;
const gear = v => `int g_gear = 0;\nint Gear_Set(int x) { return x * ${v}; }\nvoid Task_${v}(void) { Shift_Main(1); Gear_Set(g_gear); }\n`;
const common = {
  'common/run.c': '#include "shift.h"\nvoid Common_Run(void) { Shift_Main(2); }\nvoid Task_10ms(void) { Common_Run(); }\n',
  'common/shift.h': 'int Shift_Main(int x);\nint Gear_Set(int x);\n',
};

/** 名字 → { files, 363: 该车型 Shift_Main 的 id, 281: … } */
export const NAMESAKES = {
  /** 车型目录在最上层，相对文件相同：能识别出车型。 */
  directories: { 363: '363/app/shift.c', 281: '281/app/shift.c', gears: ['363/app/gear.c', '281/app/gear.c'] },
  /** 车型只写在文件名里。 */
  fileNames: { 363: 'shift/shift_363.c', 281: 'shift/shift_281.c', gears: ['gear/gear_363.c', 'gear/gear_281.c'] },
  /** 两个车型的目录里文件名也不同。 */
  otherNames: { 363: '363/app/shift_control.c', 281: '281/ctl/gearshift.c', gears: ['363/app/gear_363.c', '281/ctl/gears.c'] },
  /** 路径里没有任何线索。 */
  noHint: { 363: 'new/ctl.c', 281: 'old/ctl2.c', gears: ['a/one.c', 'b/two.c'] },
  /** 两份都是 static，公共代码只写了名字，链接不到任何一份。 */
  statics: { 363: '363/app/shift.c', 281: '281/app/shift.c', gears: ['363/app/gear.c', '281/app/gear.c'], isStatic: true },
};

export function namesakes(kind) {
  const { gears, isStatic, ...at } = NAMESAKES[kind], files = { ...common };
  for (const [i, v] of [363, 281].entries()) {
    files[at[v]] = shift(v, { isStatic });
    files[gears[i]] = isStatic ? gear(v).replace('Shift_Main(1); ', '') : gear(v);
  }
  return { files: new Map(Object.entries(files)), 363: at[363] + '::Shift_Main', 281: at[281] + '::Shift_Main',
    task: { 363: gears[0] + '::Task_363', 281: gears[1] + '::Task_281' }, run: 'common/run.c::Common_Run' };
}
