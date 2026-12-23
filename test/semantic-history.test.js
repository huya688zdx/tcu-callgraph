import test from 'node:test';
import assert from 'node:assert/strict';
import { openWorkspace } from './fixtures/workspace.js';

test('撤销和重做保留 TASK、跨周期信息、候选证据和状态来源，换图结束旧定位闪烁', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  const result = await u.evaluate(`(async () => {
    const { state } = await import('/lib/state.js');
    const { restoreHistory, pushHistory, undo, redo } = await import('/lib/history.js');
    const { locateNode } = await import('/lib/locate.js');
    const { hooks } = await import('/lib/hooks.js');
    const v = state.view, node = v.nodes[0], x = node.x;
    const meta = { isTaskEntry: true, taskEntry: true, taskPeriods: [{ task: node.id, us: 10000 }],
      previousTaskPeriods: [{ task: node.id, us: 1000 }], multiRate: true, crossPeriod: { writerUs: [1000], readerUs: [10000] },
      isIsr: true, statusSource: 'manual', isStatic: true, isConst: false, params: 'int n',
      periods: [10000], step: 2, versions: ['A'], context: true };
    const evidence = { ambiguous: true, inferred: true, absent: false, orderGroup: 3, statusSource: 'manual',
      reason: 'candidate', setAside: false, named: true, step: 1, color: '#857162' };
    Object.assign(node, meta);
    Object.assign(v.edges[0], evidence);
    const has = (obj, attrs) => Object.keys(attrs).every(k => JSON.stringify(obj[k]) === JSON.stringify(attrs[k]));
    const valid = () => has(v.nodes[0], meta) && has(v.edges[0], evidence);
    restoreHistory(null);
    node.x += 12;
    pushHistory();
    const undone = undo() && valid() && v.nodes[0].x === x;
    const redone = redo() && valid() && v.nodes[0].x === x + 12;
    await locateNode(node.id);
    const flashed = state.flash?.box === v.nodes[0];
    state.flash.until = Infinity; // 即使慢机器上切图超过 1.5 秒，也不能靠定时器通过
    await hooks.loadView(state.roots, { groupMode: 'flat', nav: false });
    return [undone, redone, flashed, state.view !== v, state.flash === null];
  })()`);
  assert.deepEqual(result, [true, true, true, true, true]);
});

test('变量详情在中日英三种界面均保留双向读写箭头和关系标记', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  const rows = await u.evaluate(`(async () => {
    const { state } = await import('/lib/state.js');
    const { setLang, SUPPORTED_LANGS } = await import('/i18n.js');
    const { renderDetail } = await import('/lib/panels.js');
    const v = state.view, edge = v.edges[0], target = v.nodes.find(n => n.id === edge.to);
    target.kind = 'var';
    edge.kind = 'var';
    edge.via = '读写';
    const results = [];
    for (const lang of SUPPORTED_LANGS) {
      setLang(lang);
      await renderDetail(target.id);
      results.push(document.querySelector('#detail [data-rel-dir="both"] .rel-dir.both')?.textContent);
    }
    return results;
  })()`);
  assert.deepEqual(rows, ['↔', '↔', '↔']);
});
