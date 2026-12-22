// 同名不同文件就是不同的函数：从解析、索引到接口，任何一步都不能按名字合并或替用户挑一份。
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchServer } from '../scripts/lib/server.mjs';
import { buildIndex, searchPage, stats, subgraph } from '../src/core/index.js';
import { callNumbers, callSequence } from '../src/core/call-sequence.js';
import { definitionsNamed, findDefinitions } from '../src/core/definitions.js';
import { isAlternative } from '../src/core/variants.js';
import { traceToTasks } from '../src/core/task-trace.js';
import { writeProject } from './fixtures/variant-project.js';
import { NAMESAKES, namesakes } from './fixtures/namesakes.js';
import { detectClang } from '../src/core/parsers/clang-config.js';

// 没有定义的车型另有一条指向外部名字的边，这里只看连到定义的。
const calls = (model, from) => (model._index.outAdj.get(from) || []).filter(e => e.kind !== 'var' && !e.absent);
const targets = (model, from) => calls(model, from).map(e => e.to).filter(to => to.endsWith('::Shift_Main')).sort();

test('各车型自己的调用只链接自己的那一份，公共代码的调用两份都列出', async (t) => {
  for (const kind of ['directories', 'fileNames', 'otherNames']) {
    const project = namesakes(kind), model = await buildIndex(writeProject(project.files, t));
    for (const v of [363, 281]) assert.deepEqual(targets(model, project.task[v]), [project[v]], `${kind}：${v} 的任务`);
    assert.deepEqual(targets(model, project.run), [project[281], project[363]].sort(), `${kind}：公共代码`);
    const both = calls(model, project.run);
    assert.ok(both.every(isAlternative), kind);
    assert.equal(new Set(both.map(e => e.siteId)).size, 1, '同一处调用');
    // 每份定义的调用者里都有公共代码和自己车型的任务，没有别的车型的。
    for (const v of [363, 281]) assert.deepEqual((model._index.inAdj.get(project[v]) || []).filter(e => e.kind !== 'var').map(e => e.from).sort(),
      [project.run, project.task[v]].sort(), `${kind}：${v} 的调用者`);
  }
});

test('车型号只写在文件名里、或两个车型的文件各叫各的名字时也认得出，变量和宏一样分开', async (t) => {
  for (const kind of ['fileNames', 'otherNames']) {
    const project = namesakes(kind);
    project.files.set('cfg/veh_363.h', '#define VEH_FN() Only_363()\n').set('cfg/veh_281.h', '#define VEH_FN() Only_281()\n')
      .set('common/use.c', '#include "veh.h"\nextern int g_gear;\nint Common_Use(void) { VEH_FN(); return g_gear; }\n');
    const model = await buildIndex(writeProject(project.files, t));
    assert.deepEqual(model.variants.dimensions.map(d => d.values), [['281', '363']], kind);
    assert.deepEqual(model.variables.filter(v => v.name === 'g_gear').map(v => v.id).sort(), ['var::@281::g_gear', 'var::@363::g_gear'], kind);
    // 363 的写入只会被 363 和公共代码读到。
    const access = id => model.edges.filter(e => e.kind === 'var' && e.to === id).map(e => e.from).sort();
    assert.deepEqual(access('var::@363::g_gear'), ['common/use.c::Common_Use', project.task[363], project[363]].sort(), kind);
    assert.deepEqual(model.edges.filter(e => e.from === 'common/use.c::Common_Use' && e.kind === 'macro').map(e => [e.to.split('::')[1], e.variants]).sort(),
      [['Only_281', ['281']], ['Only_363', ['363']]], kind);
  }
});

test('文件名里的编号只有在外部函数互相冲突时才算车型', async (t) => {
  const dimensions = async files => (await buildIndex(writeProject(new Map(files), t))).variants?.dimensions.map(d => d.values) ?? null;
  const drivers = n => [[`drv/uart${n}.c`, `void Uart${n}_Init(void) {}`], [`drv/can_10${n}.c`, `void Can10${n}_Init(void) {}`], [`app/task_10${n}.c`, `void Task_10${n}(void) { Can10${n}_Init(); }`]];
  assert.equal(await dimensions([...drivers(1), ...drivers(2), ...drivers(3)]), null, '各自的函数名不同，会一起编译');
  assert.equal(await dimensions([['lib/crc16.c', 'int Crc_Init(void) { return 1; }\nint Crc_Calc(void) { return 1; }'], ['lib/crc32.c', 'int Crc_Init(void) { return 2; }\nint Crc_Calc(void) { return 2; }']]), null, '只有一个文件的编号是二选一的实现');
  const layer = (n, other) => [[`net/layer_10${n}.c`, `void Send_${n}(void) { Send_${other}(); Recv_${other}(); }\nvoid Reset(void) {}`], [`net/recv_10${n}.c`, `void Recv_${n}(void) {}`]];
  assert.equal(await dimensions([...layer(1, 2), ...layer(2, 1)]), null, '互相调用的编号是模块');
  // 已有车型目录时，公共目录里按车型分开的文件归入同一维度。
  const vehicle = v => [[`vehicle/${v}/a.c`, `int Cal(void) { return ${v.length}; }`], [`common/map_${v}.c`, `int Map(void) { return ${v.length}; }`]];
  assert.deepEqual(await dimensions([...vehicle('Z144'), ...vehicle('Z155'), ['common/run.c', 'int Run(void) { return Cal() + Map(); }']]), [['Z144', 'Z155']]);
  // 整个工程放在带年份的目录里，这个编号什么也区分不了。
  const files = [...namesakes('fileNames').files].map(([rel, text]) => ['TCU2024/' + rel, text]);
  assert.deepEqual(await dimensions(files), [['281', '363']]);
});

test('编号只有一个文件时不当成车型，仍凭编号链接到同一套', async (t) => {
  const model = await buildIndex(writeProject(new Map([['cal/cal_363.c', 'int Cal(void) { return 363; }'], ['cal/cal_281.c', 'int Cal(void) { return 281; }'],
    ['app/if_363.c', 'int If_363(void) { return Cal(); }'], ['app/run.c', 'int Run(void) { return Cal(); }']]), t));
  assert.equal(model.variants ?? null, null);
  assert.deepEqual(calls(model, 'app/if_363.c::If_363').map(e => [e.to, !!e.ambiguous]), [['cal/cal_363.c::Cal', false]]);
  assert.deepEqual(calls(model, 'app/run.c::Run').map(e => [e.to, !!e.ambiguous]).sort(), [['cal/cal_281.c::Cal', true], ['cal/cal_363.c::Cal', true]]);
});

test('没有任何依据时列出全部候选并标明，不按内容多少或路径先后挑一份', async (t) => {
  const project = namesakes('noHint'), model = await buildIndex(writeProject(project.files, t));
  for (const from of [project.run, project.task[363], project.task[281]]) {
    assert.deepEqual(targets(model, from), [project[363], project[281]].sort(), from);
    assert.ok(calls(model, from).filter(e => e.to.endsWith('::Shift_Main')).every(e => e.ambiguous), from);
  }
  assert.deepEqual(calls(model, project.task[363]).filter(e => e.callee === 'Gear_Set').map(e => [e.to, e.ambiguous]), [['a/one.c::Gear_Set', undefined]], '自己文件里的不受影响');
});

test('一处调用的几个候选共用序号，追到任务时注明不确定', async (t) => {
  const files = new Map([['new/a.c', 'void Step(void) { int a = 1; }\n'], ['old/b.c', 'void Step(void) { Leaf(); Leaf(); }\nvoid Leaf(void) {}\n'],
    ['os/task.c', 'void Before(void) {}\nvoid After(void) {}\nvoid Task_10ms(void) { Before(); Step(); After(); }\n']]);
  const model = await buildIndex(writeProject(files, t)), task = 'os/task.c::Task_10ms';
  assert.deepEqual(Object.fromEntries(callNumbers(callSequence(model, task))),
    { 'os/task.c::Before': ['1'], 'new/a.c::Step': ['2'], 'old/b.c::Step': ['2'], 'os/task.c::After': ['3'] });
  assert.equal(stats(model).calls, 5, 'Step 只算一处');
  const view = subgraph(model, task, { down: 1 });
  assert.deepEqual(view.edges.filter(e => e.ambiguous).map(e => e.to).sort(), ['new/a.c::Step', 'old/b.c::Step']);
  assert.ok(!view.edges.find(e => e.callee === 'Before').ambiguous);
  const [chain] = traceToTasks(model, 'new/a.c::Step').upstreamChains;
  assert.equal(chain.edges[0].ambiguous, true);
});

test('测试桩和只差一个代号的路径是依据；目录远近、碰巧相同的周期和序号不是', async (t) => {
  const model = await buildIndex(writeProject(new Map([
    ['app/near/x.c', 'void Same(void) { int near = 1; }\nvoid Main_A(void) { Same(); }'], ['app/near/run.c', 'void Main_B(void) { Same(); }'],
    ['lib/x.c', 'void Same(void) { int a, b, c, d, e; }'], ['tests/stub.c', 'void Hw_Read(void) {}'], ['drv/hw.c', 'void Hw_Read(void) { int r = 0; }'],
    ['app/read.c', 'void Main_C(void) { Hw_Read(); }'], ['can/can1.c', 'void Can_Send(void) {}'], ['can/can2.c', 'void Can_Send(void) {}'], ['if/can2_if.c', 'void Main_D(void) { Can_Send(); }'],
    ['cal/shift_10ms.c', 'void Shift(void) {}'], ['map/shift_ctl.c', 'void Shift(void) {}'], ['os/task_10ms.c', 'void Main_E(void) { Shift(); }'],
    ['trcv/tja1043.c', 'void Trcv(void) {}'], ['trcv/tja1145.c', 'void Trcv(void) {}'], ['if/tja1043_if.c', 'void Main_F(void) { Trcv(); }'],
  ]), t));
  const to = from => calls(model, from).map(e => [e.to, !!e.ambiguous]);
  // 远处的那一份在工程里没有别的调用者，只凭近就定下来会让它再也找不到。
  assert.deepEqual(to('app/near/run.c::Main_B'), [['app/near/x.c::Same', true], ['lib/x.c::Same', true]]);
  assert.deepEqual(to('app/read.c::Main_C'), [['drv/hw.c::Hw_Read', false]]);
  assert.deepEqual(to('if/can2_if.c::Main_D'), [['can/can1.c::Can_Send', true], ['can/can2.c::Can_Send', true]]);
  assert.deepEqual(to('os/task_10ms.c::Main_E'), [['cal/shift_10ms.c::Shift', true], ['map/shift_ctl.c::Shift', true]]);
  assert.deepEqual(to('if/tja1043_if.c::Main_F'), [['trcv/tja1043.c::Trcv', false]]);
  assert.deepEqual(calls(model, 'if/tja1043_if.c::Main_F')[0].setAside, { by: 'code', count: 1 }, '注明另有一份没有列出');
});

test('近处的一份只在两边各成一套程序时才定下来，并注明另有几份', async (t) => {
  const demo = name => [[`demo/${name}/led_${name}.c`, `void Led_Set(void) { int ${name}; }`], [`demo/${name}/main.c`, `void Run_${name}(void) { Led_Set(); }`]];
  const files = new Map([...demo('a'), ...demo('b')]), edges = async () => calls(await buildIndex(writeProject(files, t)), 'demo/a/main.c::Run_a').map(e => [e.to, !!e.ambiguous, e.setAside?.by]);
  assert.deepEqual(await edges(), [['demo/a/led_a.c::Led_Set', false, 'near']]);
  // b 用到了 a 里的函数，两边会链接进同一个程序，远近就说明不了什么。
  files.set('demo/b/extra.c', 'void Extra_b(void) { Run_a(); }');
  assert.deepEqual(await edges(), [['demo/a/led_a.c::Led_Set', true, undefined], ['demo/b/led_b.c::Led_Set', true, undefined]]);
});

test('强定义顶替弱定义；备份目录里的一份仍是候选，不替用户排除', async (t) => {
  const model = await buildIndex(writeProject(new Map([['common/hook.c', '__attribute__((weak)) void Hook(void) {}\n__weak void Idle(void) {}\nvoid Run(void) { Hook(); Idle(); Step(); }'],
    ['veh363/shift_363.c', 'void Hook(void) { int v = 363; }'], ['app/step.c', 'void Step(void) {}'], ['app/step_old/step.c', 'void Step(void) {}']]), t));
  assert.deepEqual(calls(model, 'common/hook.c::Run').map(e => [e.to, !!e.ambiguous]).sort(), [['app/step.c::Step', true], ['app/step_old/step.c::Step', true], ['common/hook.c::Idle', false], ['veh363/shift_363.c::Hook', false]]);
});

test('同一个文件里按 #if / #else 各写一遍：两份都列出行号和条件，各自调用的函数都有调用者', async (t) => {
  const source = (first, second) => `extern int g;\nint Only_363(void) { return 1; }\nint Only_281(void) { return 2; }\n${first}\nint Shift_Main(int x)\n{\n  g = 363;\n  return Only_363();\n}\n${second}\nint Shift_Main(int x)\n{\n  g = 281;\n  return Only_281();\n}\n#endif\n`;
  for (const [first, second, conds] of [['#if defined(VEH_363)', '#else', ['defined(VEH_363)', '!(defined(VEH_363))']], ['#if VEH == 363', '#elif VEH == 281', ['VEH == 363', 'VEH == 281']]]) {
    const { get } = await serve(t, new Map([['app/shift.c', source(first, second)], ['run.c', 'void Run(void) { Shift_Main(1); }\n']])), id = 'app/shift.c::Shift_Main';
    const { definitions } = await get('/api/definitions?name=Shift_Main');
    assert.deepEqual(definitions.map(item => [item.id, item.line, item.cond, item.namesakes]), [[id, 5, conds[0], 2], [id, 11, conds[1], 2]], first);
    for (const [line, text] of [[5, 'g = 363'], [11, 'g = 281']]) assert.match((await get(`/api/definitions?id=${q(id)}&line=${line}`)).lines.join('\n'), new RegExp(text));
    const { node, outEdges } = await get('/api/node?id=' + q(id));
    assert.equal(node.namesakes, 2);
    assert.deepEqual(outEdges.map(e => [e.callee, e.cond]).sort(), [['Only_281', conds[1]], ['Only_363', conds[0]]], '两份里的调用都在，各带自己的条件');
    assert.equal((await get('/api/search?q=Shift_Main')).length, 1, '图上仍是一个节点');
  }
  // 条件里的宏随车型变化时，每个车型只剩自己编译的那一份。
  const files = new Map([['app/shift.c', '#include "veh.h"\n' + source('#if VEH == 363', '#else')]]);
  for (const v of [363, 281]) files.set(`veh/${v}/veh.h`, `#define VEH ${v}\n#define VEH_NAME ${v}\n`).set(`veh/${v}/cal.c`, `int Cal(void) { return ${v}; }\n`);
  const { get } = await serve(t, files);
  assert.deepEqual((await get('/api/node?id=app/shift.c::Shift_Main')).outEdges.map(e => [e.callee, e.variants]).sort(), [['Only_281', ['281', '其余车型']], ['Only_363', ['363', '其余车型']]]);
  assert.deepEqual((await get('/api/definitions?name=Shift_Main')).definitions.find(item => item.branch).variants, ['363', '其余车型'], '其余车型没有 VEH，两份都可能');
});

test('C++ 重载不是条件编译的两份，照旧只取第一份', async (t) => {
  const model = await buildIndex(writeProject(new Map([['m.cpp', 'int A(int x) { return x; }\nint B(int x) { return x; }\nint Get(int x) { return A(x); }\nint Get(char x) { return B(x); }\n']]), t));
  const get = model._index.byId.get('m.cpp::Get');
  assert.equal(get.branches, undefined);
  assert.deepEqual(calls(model, get.id).map(e => e.callee), ['A']);
});

const clang = detectClang();
test('同名的分派表和结构体各在一个文件里：没有依据时几张表里的函数都是候选，不当成确定的调用', async (t) => {
  const project = (a, b) => new Map([['inc/ops.h', 'typedef void (*Fn)(void);\ntypedef struct { Fn run; } Ops;\nextern const Fn g_handlers[1];\nextern const Ops g_ops;\nvoid Shift_363(void);\nvoid Shift_281(void);\n'],
    ...[[a, 363], [b, 281]].map(([file, v]) => [file, `#include "../inc/ops.h"\nvoid Shift_${v}(void) {}\nconst Fn g_handlers[1] = { Shift_${v} };\nconst Ops g_ops = { .run = Shift_${v} };\n`]),
    ['common/run.c', '#include "../inc/ops.h"\nvoid Run_Table(int i) { g_handlers[i](); }\nvoid Run_Exact(void) { g_handlers[0](); }\nvoid Run_Ops(void) { g_ops.run(); }\n']]);
  for (const parserId of ['builtin', ...(clang.ok ? ['clang-ast'] : [])]) for (const [a, b] of [['new/cal.c', 'old/cal2.c'], ['old/cal.c', 'new/cal2.c'], ['cal/cal_363.c', 'cal/cal_281.c']]) {
    const model = await buildIndex(writeProject(project(a, b), t), null, null, { parserId }), at = `${parserId} ${a}`;
    for (const from of ['Run_Table', 'Run_Exact', 'Run_Ops']) {
      const list = calls(model, `common/run.c::${from}`);
      assert.deepEqual(list.map(e => e.to).sort(), [`${a}::Shift_363`, `${b}::Shift_281`].sort(), `${at} ${from}`);
      assert.ok(list.every(e => isAlternative(e) && (e.variants || e.resolution !== 'exact')), `${at} ${from}：${JSON.stringify(list)}`);
    }
  }
});

test('X3-6、X2-8-1 是完整的名字：写在文件名里、或各车型的文件各叫各的名字时也只有一个维度，带序号的公共文件不归谁', async (t) => {
  const common = [['common/run.c', 'void Common_Run(void) { Shift_Main(); Gear_Main(); Pump6(); Pump8(); }'], ['common/pump_6.c', 'void Pump6(void) {}'], ['common/pump_8.c', 'void Pump8(void) {}']];
  const shift = v => `void Shift_Main(void) { int v = ${v}; }`, gear = v => `void Gear_Main(void) { int v = ${v}; }`;
  const layouts = {
    各叫各的名字: [['FS/X3-6/ctrl_a.c', shift(1)], ['FS/X2-8-1/ctl_b.c', shift(2)], ['GR/X3-6/gear_a.c', gear(1)], ['GR/X2-8-1/gr_b.c', gear(2)]],
    写在文件名里: [['FS/ctrl_X3-6.c', shift(1)], ['FS/ctrl_X2-8-1.c', shift(2)], ['GR/gear_X3-6.c', gear(1)], ['GR/gear_X2-8-1.c', gear(2)]],
  };
  for (const [name, own] of Object.entries(layouts)) {
    const model = await buildIndex(writeProject(new Map([...common, ...own]), t)), names = ['X2-8-1', 'X3-6'];
    assert.deepEqual(model.variants?.dimensions.map(d => d.values), [names], name);
    const list = calls(model, 'common/run.c::Common_Run');
    assert.deepEqual(list.filter(e => e.callee === 'Shift_Main').map(e => [e.to, e.variants]).sort(), [[`${own[0][0]}::Shift_Main`, [names[1]]], [`${own[1][0]}::Shift_Main`, [names[0]]]].sort(), name);
    assert.deepEqual(list.filter(e => /^Pump/.test(e.callee)).map(e => [e.to, e.variants]), [['common/pump_6.c::Pump6', undefined], ['common/pump_8.c::Pump8', undefined]], name);
  }
});

test('同名函数超过上限时照样全部列出，其余名字给出总数', async (t) => {
  const files = new Map(Array.from({ length: 47 }, (_, i) => [`m${String(i).padStart(2, '0')}/x.c`, `static void Init(void) {}\nvoid Start_${i}(void) { Init(); }`]));
  files.set('z/y.c', 'void Init_Late(void) {}');
  const model = await buildIndex(writeProject(files, t));
  const page = searchPage(model, 'Init', 40);
  assert.equal(page.list.filter(fn => fn.name === 'Init').length, 47, '一个名字不会只列一半');
  assert.equal(page.total, 48);
  assert.equal(searchPage(model, 'Init', Infinity).list.length, 48);
  assert.equal(definitionsNamed(model, 'Init').length, 47);
  assert.equal(new Set(definitionsNamed(model, 'Init').map(item => item.file)).size, 47);
});

async function serve(t, files) {
  const srv = await launchServer({ target: writeProject(files, t) });
  t.after(() => srv.close());
  const request = async (url, body) => (await fetch(srv.baseUrl + url, body === undefined ? {} : { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  return { srv, get: request, post: request };
}
const q = encodeURIComponent;

test('接口：每份定义各有路径、行号和源码；只有名字的入口不取第一份', async (t) => {
  for (const kind of Object.keys(NAMESAKES)) {
    const project = namesakes(kind), { get } = await serve(t, project.files);
    const { definitions } = await get('/api/definitions?name=Shift_Main');
    assert.deepEqual(definitions.map(item => item.id).sort(), [project[363], project[281]].sort(), kind);
    assert.ok(definitions.every(item => item.namesakes === 2), kind);
    for (const v of [363, 281]) {
      assert.equal(definitions.find(item => item.id === project[v]).line, v === 363 ? 5 : 8, `${kind} ${v}`);
      const source = await get('/api/definitions?id=' + q(project[v]));
      assert.match(source.lines.join('\n'), new RegExp(`^(static )?int Shift_Main[\\s\\S]*g_gear = ${v};[\\s\\S]*Only_${v}`), `${kind} ${v}`);
      const view = await get(`/api/view?up=1&down=1&root=${q(project[v])}`);
      const other = v === 363 ? '281' : '363';
      assert.deepEqual(view.nodes.filter(n => kind !== 'noHint' && n.id.includes(other)).map(n => n.id), [], `${kind}：${v} 的上下游`);
    }
    const bare = await get('/api/view?up=0&down=0&root=ext::Shift_Main');
    if (kind !== 'noHint') assert.equal(bare.nodes.length, 2, '识别出车型时每个车型一份');
    else {
      assert.deepEqual(bare.nodes, [], kind);
      assert.deepEqual(bare.ambiguousNames, ['Shift_Main'], kind);
    }
  }
});

test('接口：链接不到的调用写明工程里有几份同名定义，移出过的函数在挑选窗口里照常列出', async (t) => {
  const project = namesakes('statics'), { get, post } = await serve(t, project.files);
  const { outEdges } = await get('/api/node?id=' + q(project.run));
  assert.deepEqual(outEdges.map(e => [e.to, e.peer.namesakes]), [['ext::Shift_Main', 2]]);

  const { recommendations } = await get(`/api/view?preview=1&up=0&down=1&root=${q(project.run)}`);
  assert.deepEqual(recommendations.unlinked, [{ name: 'Shift_Main', definitions: 2 }]);

  assert.equal((await post('/api/delete', { nodes: [project[363]] })).ok, true);
  const url = `/api/view?preview=1&up=0&down=1&root=${q(project[363])}`;
  assert.ok(!(await get(url)).nodes.some(n => n.id === project[363]), '普通预览照旧不含已移出的函数');
  const picker = await get(url + '&picker=1');
  assert.equal(picker.nodes.find(n => n.id === project[363]).hidden, true);
  assert.equal((await get('/api/definitions?name=Shift_Main')).definitions.find(item => item.id === project[363]).hidden, true);
});

test('接口：构建配置之外的定义能查到在哪里，没有选配置时不提示', async (t) => {
  const project = namesakes('directories');
  project.files.set('Makefile', 'CC = gcc\nCFLAGS = -Icommon\nSOURCES = 281/app/shift.c 281/app/gear.c common/run.c\ntcu:\n\t$(CC) $(CFLAGS) -c $(SOURCES)\n');
  const { get, post } = await serve(t, project.files);
  assert.deepEqual(await get('/api/definitions/outside?q=Shift_Main').then(({ active, files, total }) => [active, files, total]), [false, 0, 0]);
  const { profiles } = await get('/api/build-configs');
  const profile = profiles.find(p => p.activeFileCount === 3);
  assert.ok(profile, JSON.stringify(profiles));
  assert.equal((await post('/api/build-configs', { profileId: profile.id })).ok, true);
  assert.deepEqual((await get('/api/definitions?name=Shift_Main')).definitions.map(item => item.id), [project[281]]);
  const all = await get('/api/definitions/outside');
  assert.deepEqual(all.paths, ['363/app/gear.c', '363/app/shift.c']);
  const found = await get('/api/definitions/outside?q=shift_ma');
  assert.equal(found.config, profile.label);
  assert.deepEqual(found.matches, [{ name: 'Shift_Main', file: '363/app/shift.c', line: 5 }]);
});

test('在没有解析的文件里查找时只看函数定义，读不出的文件单独计数', async (t) => {
  const path = await import('node:path');
  const dir = writeProject(new Map([['a.c', '/* Shift_Main */\nvoid Other(void) { Shift_Main(1); }\n'], ['b.c', 'static int\nShift_Main(int x)\n{ return x; }\n']]), t);
  const files = ['a.c', 'b.c', 'gone.c'].map(rel => ({ rel, abs: path.join(dir, rel) }));
  assert.deepEqual(await findDefinitions(files, 'SHIFT_main'), { matches: [{ name: 'Shift_Main', file: 'b.c', line: 2, isStatic: true }], total: 1, unread: 1 });
});
