import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';

async function fixture(t) {
  try { resolveChromePath(); } catch (err) { t.skip(err.message); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-df-relation-'));
  let srv, br;
  t.after(async () => {
    try { await br?.close(); } finally {
      await srv?.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  fs.writeFileSync(path.join(dir, 'flow.c'), [
    'int Signal;',
    'void Hidden(void) {}',
    'void Side(void) {}',
    'void Writer(void) { Signal = 3; Side(); }',
    'void Task(void) { Writer(); }',
    'int Reader(void) { Hidden(); return Signal; }',
    'int Caller(void) { return Reader(); }',
  ].join('\n') + '\n');
  srv = await launchServer({ target: dir });
  br = await launchCdp({ url: srv.baseUrl });
  await br.waitFor('Boolean(window.__cg?.view)');
  await br.evaluate(`(async () => {
    window.S = (await import('/lib/state.js')).state;
    window.H = (await import('/lib/hooks.js')).hooks;
    window.D = await import('/lib/df.js');
  })()`);
  const toggle = async (id, adding = true) => {
    await br.evaluate('D.analyseDataflow(' + JSON.stringify(id) + ')');
    await br.evaluate(`(() => {
      const row = [...document.querySelectorAll('.df-relation')].find(r => r.querySelector('.df-peer-name').textContent === 'Reader');
      row.querySelector('input').click();
      document.querySelector('#dataflow [data-df=toggle]').click();
    })()`);
    await br.waitFor(`document.querySelector('.df-relation.selected')?.dataset.added === '${adding}' && !document.querySelector('#dataflow [data-df=toggle]').disabled`);
  };
  const names = () => br.evaluate('S.view.nodes.map(n => n.name).sort()');
  return { br, toggle, names };
}

test('数据流单条加入只补所选关系，保留原有展开，移出和撤销不带出旁支', async t => {
  const bench = await fixture(t);
  if (!bench) return;
  const { br, toggle, names } = bench;
  await br.evaluate("H.loadView(['flow.c::Task'], { up: 1, down: 1, expansions: [], vars: [] }).then(() => true)");
  assert.deepEqual(await names(), ['Task', 'Writer']);
  await toggle('flow.c::Writer');
  const expected = ['Reader', 'Signal', 'Task', 'Writer'];
  assert.deepEqual(await names(), expected);
  assert.deepEqual(await br.evaluate('[S.roots, S.up, S.down, S.expansions]'),
    [['flow.c::Task'], 1, 1, [{ root: 'flow.c::Reader', up: 0, down: 0 }]]);
  const refs = () => br.evaluate("S.view.edges.filter(e => e.kind === 'var').map(e => [e.from,e.to,e.via]).sort()");
  const both = [['flow.c::Reader', 'var::Signal', '读'], ['flow.c::Writer', 'var::Signal', '写']];
  assert.deepEqual(await refs(), both);
  await toggle('flow.c::Writer', false);
  assert.deepEqual(await refs(), both.slice(1));
  // 同工程的另一张图没有本地移出记录，两个读写关系应当都在。
  const other = await br.evaluate(`(async () => {
    const { api } = await import('/lib/api.js');
    const view = await api.view({ roots: ['flow.c::Reader', 'flow.c::Writer'], up: 0, down: 0, vars: ['var::Signal'] });
    return view.edges.filter(e => e.kind === 'var').map(e => [e.from, e.to, e.via]).sort();
  })()`);
  assert.deepEqual(other, both);
  await br.evaluate('H.undo()');
  await br.waitFor("S.view.edges.filter(e => e.kind === 'var').length === 2");
  assert.deepEqual(await refs(), both);
  assert.deepEqual(await names(), expected);
  await br.evaluate('H.undo(true)');
  await br.waitFor("S.view.edges.filter(e => e.kind === 'var').length === 1");
  await toggle('flow.c::Writer');
  assert.deepEqual(await refs(), both);
  assert.deepEqual(await br.evaluate('S.omitted'), []);
  assert.deepEqual(await names(), expected);
});

test('从变量添加一条读关系不把变量当入口，只恢复选中的局部移出项', async t => {
  const bench = await fixture(t);
  if (!bench) return;
  const { br, toggle, names } = bench;
  await br.evaluate(`H.loadView([], { empty: true, up: 1, down: 1, expansions: [], vars: [],
    omitted: ['n:flow.c::Reader', 'n:var::Signal', 'n:flow.c::Writer'] }).then(() => true)`);
  await toggle('var::Signal');
  assert.deepEqual(await names(), ['Reader', 'Signal']);
  assert.deepEqual(await br.evaluate('[S.roots, S.omitted]'), [[], ['n:flow.c::Writer']]);
});

test('文件树分析的两个函数都不在图中时只补两个端点，保留已指定的局部深度', async t => {
  const bench = await fixture(t);
  if (!bench) return;
  const { br, toggle, names } = bench;
  await br.evaluate(`H.loadView([], { up: 1, down: 1, vars: [],
    expansions: [{ root: 'flow.c::Side', up: 0, down: 2 }] }).then(() => true)`);
  await toggle('flow.c::Writer');
  assert.deepEqual(await names(), ['Reader', 'Side', 'Signal', 'Writer']);
  assert.deepEqual(await br.evaluate('S.expansions'), [
    { root: 'flow.c::Side', up: 0, down: 2 },
    { root: 'flow.c::Writer', up: 0, down: 0 },
    { root: 'flow.c::Reader', up: 0, down: 0 },
  ]);
});
