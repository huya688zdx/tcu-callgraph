import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadModel, dataflowOf } from '../src/core/index.js';
import { buildDataflowIndex, dataflowFor, listGlobals } from '../src/core/dataflow.js';
import { pairDataflow } from '../src/core/pair-dataflow.js';
import { detectClang } from '../src/core/parsers/clang-parser.js';
import { launchServer } from '../scripts/lib/server.mjs';

function project(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-member-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
  return dir;
}

const sources = {
  'state.h': `typedef struct { int rpm, status; } Gear;
typedef struct { struct { Gear gear; } left, right; } Car;
typedef Gear *GearRef;
extern Car *current;
void update(GearRef p);
#define RPM(x) ((x)->rpm)
`,
  // 本文件只有变量定义。取得地址后应始终访问这份 static 对象。
  'data.c': `#include "state.h"
static Car car;
Car *current = &car;
`,
  'ops.c': `#include "state.h"
static Car car;
int other_file(void) { return car.left.gear.rpm; }
void update(GearRef p) {
  Gear *q = p;
  RPM(q) += 1;
}
`,
  'main.c': `#include "state.h"
static Gear *sensor;
int read_rpm(void) { return (*sensor).rpm; }
void write_rpm(void) { current->left.gear.rpm = 1; }
void relay(Car *s) { update(&s->left.gear); }
void run(void) { relay(current); }
int read_status(void) { const Gear *p = &current->left.gear; return p->status; }
int other_side(void) { return current->right.gear.rpm; }
void init(void) { sensor = &current->left.gear; }
void shadow(void) { Car local; Car *current = &local; current->left.gear.rpm = 3; }
`,
};

const clang = detectClang();
for (const parserId of ['builtin', 'clang-ast']) {
  test(parserId + '：全局结构体指针跨文件、取成员地址转传，读写回到实际对象及完整成员路径',
    { skip: parserId === 'clang-ast' && !clang.ok ? clang.reason : false }, async t => {
      const model = await loadModel(project(t, sources), { parserId });
      const df = await buildDataflowIndex(model);
      const car = 'var::data.c::car', writer = 'main.c::write_rpm', reader = 'main.c::read_rpm', update = 'ops.c::update';
      const access = id => df.fnAccess.get(id);
      for (const [fn, mode, line] of [[writer, 'writes', 4], [reader, 'reads', 3], [update, 'reads', 6], [update, 'writes', 6]]) {
        const rec = access(fn)[mode].get(car);
        assert.deepEqual([...rec.fields], ['left.gear.rpm']);
        assert.equal(rec.whole, false);
        assert.ok(rec.indirect);
        assert.deepEqual([...rec.lines], [line]);
      }
      assert.ok(access(writer).reads.has('var::current'));
      assert.deepEqual([...access(writer).writes.keys()], [car], '只写目标成员，不改写指针本身');
      assert.ok(!access(writer).reads.has(car), '普通赋值左值不读旧值');
      for (const fn of ['relay', 'run', 'init', 'shadow']) {
        assert.ok(!access('main.c::' + fn).reads.has(car) && !access('main.c::' + fn).writes.has(car), fn);
      }
      assert.deepEqual([...df.writers.get(car)].sort(), [writer, update]);
      const flow = await dataflowFor(model, writer, 'out');
      assert.deepEqual(flow.vars.map(v => [v.name, v.fields, v.indirect]), [['car', ['left.gear.rpm'], true]]);
      assert.deepEqual(flow.vars[0].peers.map(p => p.id).sort(), [reader, update]);
      assert.deepEqual(dataflowOf(model, writer).filter(e => e.varId === car).map(e => e.to).sort(), [reader, update]);
      assert.deepEqual((await dataflowFor(model, reader, 'in')).vars.find(v => v.id === car).peers.map(p => p.id).sort(), [writer, update]);
      assert.deepEqual((await pairDataflow(model, writer, reader)).paths[0].edges.map(e => e.fields), [['left.gear.rpm'], ['left.gear.rpm']]);
      for (const other of ['main.c::read_status', 'main.c::other_side', 'ops.c::other_file']) {
        assert.equal((await pairDataflow(model, writer, other)).paths.length, 0, other);
      }
      const item = (await listGlobals(model)).find(v => v.id === car);
      assert.deepEqual(item.writers.map(f => f.id).sort(), [writer, update]);
      assert.ok(model.edges.some(e => e.from === update && e.to === car && e.via === '读写'));
    });
}

test('结构体数组的下标、强转、指针改绑与取地址转义按实际的成员区分', async t => {
  const model = loadModel(project(t, { 'main.c': `typedef struct { int a, b; } State;
State list[4], spare;
int index;
void inc(void) {
  State *p;
  p = (State *)&list[index];
  p->a++;
  p = &spare;
  (*p).b = 2;
  p = 0;
}
void relay(int *p) { *p = 7; }
void call(void) { State *p = list; relay(&p[index].a); }
void escape(void) { unknown(&list[index].b); }
` }));
  const df = await buildDataflowIndex(model);
  const { reads, writes } = df.fnAccess.get('main.c::inc');
  assert.deepEqual([...writes.get('var::list').fields], ['a']);
  assert.deepEqual([...reads.get('var::list').lines], [7]);
  assert.deepEqual([...reads.get('var::index').lines], [6]);
  assert.ok(!reads.has('var::spare'));
  assert.deepEqual([...writes.get('var::spare').fields], ['b']);
  const call = df.fnAccess.get('main.c::call');
  assert.deepEqual([...call.reads.keys()], ['var::index']);
  assert.equal(call.writes.size, 0);
  assert.deepEqual([...df.fnAccess.get('main.c::relay').writes.get('var::list').fields], ['a']);
  const escape = df.fnAccess.get('main.c::escape');
  for (const mode of ['reads', 'writes']) assert.deepEqual([...escape[mode].get('var::list').fields], ['b']);
});

test('条件分支和指针偏移保留所有可达对象，改绑前的地址不伪造写入', async t => {
  const model = loadModel(project(t, { 'main.c': `typedef struct { int v; } Item, *ItemPtr;
Item left[2], right[2], other;
int index, flag;
void store(void) {
  ItemPtr p = &other;
  if (flag) { p = left + index; } else { p = &right[index]; }
  p->v = 8;
}` }));
  const df = await buildDataflowIndex(model);
  const { reads, writes } = df.fnAccess.get('main.c::store');
  assert.deepEqual([...reads.keys()].sort(), ['var::flag', 'var::index']);
  assert.deepEqual([...writes.keys()].sort(), ['var::left', 'var::right']);
  for (const rec of writes.values()) assert.deepEqual([...rec.fields], ['v']);
});

test('按需加载与重开缓存后，画布、变量清单、数据流 API 都保留结构体成员间接读写', async t => {
  // 先关闭服务再删除临时工程，避免 Windows 下仍有文件占用。
  let srv;
  t.after(() => srv?.close());
  const dir = project(t, { 'main.c': `typedef struct { int rpm, mode; } Gear;
Gear gear;
Gear *p = &gear;
void write_rpm(void) { p->rpm = 1; }
int read_rpm(void) { Gear *q = p; return q->rpm; }
int read_mode(void) { return (*p).mode; }
void write_mode(void) { (*p).mode = 2; }
int main(void) { write_rpm(); return read_rpm() + read_mode(); }
` });
  srv = await launchServer({ target: dir });
  const request = async (url, options) => {
    const res = await fetch(srv.baseUrl + url, options);
    assert.equal(res.status, 200, url);
    return res.json();
  };
  for (const reopen of [false, true]) {
    if (reopen) await request('/api/switch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: dir }) });
    const view = await request('/api/view?root=main.c::main&down=1&vars=var::gear');
    assert.deepEqual(view.edges.filter(e => e.to === 'var::gear').map(e => [e.from, e.via]).sort(), [
      ['main.c::read_mode', '读'], ['main.c::read_rpm', '读'], ['main.c::write_rpm', '写'],
    ]);
    const item = (await request('/api/vars')).list.find(v => v.id === 'var::gear');
    assert.deepEqual(item.writers.map(f => f.name).sort(), ['write_mode', 'write_rpm']);
    const flow = await request('/api/dataflow?fn=main.c::write_rpm&dir=out');
    assert.deepEqual(flow.vars[0].fields, ['rpm']);
    assert.equal(flow.vars[0].others, 0, '写 mode 的函数不计入 rpm 的写入者');
    assert.deepEqual(flow.edges.map(e => e.fields), [['rpm'], ['rpm']]);
    assert.deepEqual(flow.vars[0].peers.map(f => f.name), ['read_rpm']);
  }
});
