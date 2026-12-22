import test from 'node:test';
import assert from 'node:assert/strict';
import { forgetNames, learnNames, shorten, shortName, words } from '../web/lib/ai-names.js';
import { choose, createSymbolBook, readRef } from '../web/lib/ai-symbols.js';

const LONG = 'Shift_CalcDownshiftInterruptTorqueCompensationRatio';

test('名字按单词断开，拼回去不变', () => {
  assert.deepEqual(words(LONG), ['Shift_', 'Calc', 'Downshift', 'Interrupt', 'Torque', 'Compensation', 'Ratio']);
  assert.deepEqual(words('g_u16TcuOilTempDegC'), ['g_', 'u16', 'Tcu', 'Oil', 'Temp', 'Deg', 'C']);
  assert.deepEqual(words('CAN_ISRHandler2'), ['CAN_', 'ISR', 'Handler2']);
  for (const name of [LONG, '__attribute__', 'Lib_Fixmath_MulS16Q15', '換算_係数Ab', 'a', '']) assert.equal(words(name).join(''), name);
});

test('短写法保留开头的完整单词和最后一个词，只省略一次', () => {
  forgetNames();
  assert.equal(shortName(LONG, 60), LONG);
  assert.equal(shortName(LONG, 32), 'Shift_CalcDownshift…Ratio');
  assert.equal(shortName(LONG, 20), 'Shift_Calc…Ratio');
  assert.equal(shortName(LONG, 5), 'Shift_…Ratio', '再窄也不少于开头和结尾');
  for (let limit = 1; limit < 60; limit++) {
    const short = shortName(LONG, limit);
    assert.ok((short.match(/…/g) || []).length <= 1, short);
    if (short !== LONG) assert.ok(LONG.startsWith(short.split('…')[0]) && LONG.endsWith(short.split('…')[1]), short);
  }
});

test('工程里两个不同的名字，在任何宽度下都不会写成一样', () => {
  let seed = 7;
  const next = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  const parts = ['Calc', 'Downshift', 'Upshift', 'Interrupt', 'Torque', 'Compensation', 'Limit', 'Get', 'Map', 'Ratio', 'Filter'];
  const names = new Set([LONG, 'Shift_CalcDownshiftTorqueRatio', 'Shift_CalcDownshiftRatio']);
  while (names.size < 1200) names.add(['Shift_', 'Torque_', 'g_'][next(3)] + Array.from({ length: 1 + next(7) }, () => parts[next(parts.length)]).join(''));
  forgetNames();
  let asked = 0;
  learnNames(() => { asked++; return names; });
  assert.equal(shortName('Abc', 10), 'Abc');
  assert.equal(asked, 0, '没有要缩短的名字时不去取整个工程的名字');
  for (const limit of [10, 14, 18, 22, 26, 30, 34, 40, 50]) {
    const seen = new Map();
    for (const name of names) {
      const short = shortName(name, limit);
      assert.ok(!seen.has(short), `${limit}: ${name} 和 ${seen.get(short)} 都写成 ${short}`);
      seen.set(short, name);
    }
  }
  assert.equal(asked, 1);
  assert.notEqual(shorten('Shift_CalcTorqueRatioMap', 18, ['Shift_CalcTorqueLimitMap']), shorten('Shift_CalcTorqueLimitMap', 18, ['Shift_CalcTorqueRatioMap']));
  forgetNames();
});

test('分清源码位置、完整编号、文件和名字，其他文字不算指代', () => {
  const ref = text => { const r = readRef(text); return r && [r.type, ...r.keys, ...(r.type === 'line' ? [r.line, r.end] : [])]; };
  assert.deepEqual(ref('vehicle/x223/app/shift_ctrl.c:21'), ['line', 'vehicle/x223/app/shift_ctrl.c', 21, 0]);
  assert.deepEqual(ref('shift_ctrl.c:L21-L29'), ['line', 'shift_ctrl.c', 21, 29]);
  assert.deepEqual(ref('app/a.c#L7'), ['line', 'app/a.c', 7, 0]);
  assert.deepEqual(ref('vehicle/x223/app/shift_ctrl.c::Shift_CtrlMain()'), ['symbol', 'vehicle/x223/app/shift_ctrl.c::Shift_CtrlMain', 'Shift_CtrlMain']);
  assert.deepEqual(ref('src/变速/a.cpp::Gear::Set'), ['symbol', 'src/变速/a.cpp::Gear::Set', 'Gear::Set']);
  assert.deepEqual(ref('var::app/a.c::s_ratio'), ['symbol', 'var::app/a.c::s_ratio', 's_ratio']);
  assert.deepEqual(ref('veh_cfg.h'), ['file', 'veh_cfg.h']);
  assert.deepEqual(ref('Shift_CtrlMain()'), ['name', 'Shift_CtrlMain']);
  for (const text of ['', 'a b', 'Shift_Calc(gear)', 'x = 1', '10 ms', '0x1A3', '<img src=x>', '../', '::', 'http://a.b/c.c', 'x'.repeat(500)]) assert.equal(readRef(text), null, text);
});

test('同名时只有这一问的对象恰好指向一个车型才算确定，否则给出全部候选', () => {
  const at = tag => ({ id: `vehicle/${tag}/app/s.c::Shift_Calc`, kind: 'fn', name: 'Shift_Calc', file: `vehicle/${tag}/app/s.c`, tag });
  const list = [at('x222'), at('x223'), at('x251')];
  assert.equal(choose([list[0]], []), list[0]);
  assert.equal(choose(list, []), null);
  assert.equal(choose(list, ['vehicle/x223/os/task.c::Task_10ms', 'common/lib/fix.c::Lib_Mul']), list[1], '公共代码不属于任何车型');
  assert.equal(choose(list, ['var::vehicle/x251/app/s.c::s_a']), list[2]);
  assert.equal(choose(list, ['vehicle/x223']), list[1], '带入的是目录');
  assert.equal(choose(list, ['vehicle/x222/a.c::A', 'vehicle/x223/a.c::A']), null);
  assert.equal(choose(list, ['common/lib/fix.c::Lib_Mul']), null);
  assert.equal(choose([...list, { ...at('x223'), id: 'vehicle/x223/old/s.c::Shift_Calc' }], ['vehicle/x223/a.c::A']), null, '这个车型里有两个也不算确定');
});

test('名册把同一批名字合成一次询问，分清还没问到、没有和有几个', async () => {
  const calls = [];
  let clock = 0, fail = false;
  const fn = id => ({ id, kind: 'fn', name: 'Calc', file: id.split('::')[0], tag: id[0] });
  const book = createSymbolBook(async (keys) => {
    calls.push(keys);
    if (fail) throw new Error('断开');
    const all = { Calc: { count: 40, list: [fn('a/s.c::Calc'), fn('b/s.c::Calc')] }, 'z/s.c::Calc': { count: 1, list: [fn('z/s.c::Calc')] } };
    return { found: Object.fromEntries(keys.filter(key => all[key]).map(key => [key, all[key]])) };
  }, { now: () => clock });
  const answered = [];
  book.onAnswer(keys => answered.push([...keys].sort()));
  const name = readRef('Calc'), missing = readRef('Absent');
  assert.equal(book.find(name), undefined);
  book.want(['Calc', 'One']);
  assert.equal(book.waiting(name), true);
  clock = 5000;
  assert.equal(book.waiting(name), false, '等太久就不再扣住文字');
  clock = 0;
  const [listed, short, wrong] = ['z/s.c::Calc', 's.c::Calc', 'q.c::Calc'].map(readRef);
  await book.want(['Absent', 'Calc', ...listed.keys, ...short.keys, ...wrong.keys]);
  assert.deepEqual(calls, [['Calc', 'One', 'Absent', 'z/s.c::Calc', 's.c::Calc', 'q.c::Calc']]);
  assert.deepEqual(answered, [[...calls[0]].sort()]);
  assert.equal(book.find(missing), null);
  assert.deepEqual([book.find(name).one, book.find(name).count], [null, 40]);
  assert.equal(book.find(name, ['b/x.c::Y']).one.id, 'b/s.c::Calc');
  assert.equal(book.find(listed).one.id, 'z/s.c::Calc', '候选太多没有列全时，完整编号仍然是它自己');
  assert.deepEqual([book.find(short).one, book.find(short).count], [null, 2], '目录写短了，符合的都给出');
  assert.equal(book.find(short, ['a/x.c::Y']).one.id, 'a/s.c::Calc');
  assert.equal(book.find(wrong), null, '工程里没有的编号不当成链接');
  assert.equal(book.find(readRef('Calc()')).count, 40);

  fail = true;
  await book.want(['Later']);
  assert.equal(book.find(readRef('Later')), undefined);
  fail = false;
  await book.want(['Later']);
  assert.equal(book.find(readRef('Later')), null, '没问成的下次再问');
  const late = book.want(['Old']);
  book.clear();
  await late;
  assert.equal(book.find(readRef('Old')), undefined, '换了工程，旧工程的答案作废');
});

test('变量还没分析完时先当作普通文字，分析完再补上；提前打听的名字不为它启动分析', async () => {
  let release;
  const waited = [], calls = [];
  const item = { count: 1, list: [{ id: 'var::g_Slip', kind: 'var', name: 'g_Slip', file: 'a.c', tag: '' }] };
  const book = createSymbolBook(async (keys) => {
    calls.push(keys);
    return { found: {}, rest: open => { waited.push(open); return new Promise(resolve => { release = () => resolve({ g_Slip: item }); }); } };
  });
  const told = [];
  book.onAnswer(keys => told.push([...keys]));
  await book.want(['g_Slip', 'CFG_MAX'], { ahead: true });
  assert.deepEqual([waited, book.find(readRef('g_Slip'))], [[], undefined], '还不能断定没有');
  await book.want(['g_Slip', 'CFG_MAX']);
  assert.deepEqual([calls.length, waited, book.find(readRef('g_Slip'))], [2, [['g_Slip', 'CFG_MAX']], null]);
  release();
  await new Promise(resolve => setTimeout(resolve));
  assert.equal(book.find(readRef('g_Slip')).one.id, 'var::g_Slip');
  assert.equal(book.find(readRef('CFG_MAX')), null);
  assert.deepEqual(told.at(-1), ['g_Slip'], '只通知有了新答案的名字');
});
