import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutElk } from '../src/core/layout-elk.js';
import { openWorkspace } from './fixtures/workspace.js';

test('调用层级按链长排布，共用节点只画一次，候选回调和未知分派可区分', async () => {
  const nodes = ['1ms', '10ms', 'Fast', 'a', 'b', 'c', 'd', 'Filter', 'ext::fnptr::p', 'var::g'].map(id => ({
    id, name: id, kind: id === 'var::g' ? 'var' : 'fn', isTaskEntry: id.endsWith('ms'),
    file: ['Filter','a','10ms'].includes(id) ? 'common.c' : 'drivers/board/app.c',
  }));
  const edges = [
    { from: 'Filter', to: 'Fast', kind: 'fnptr', resolution: 'possible' },
    { from: 'Filter', to: 'ext::fnptr::p', kind: 'fnptr' },
    { from: 'a', to: 'var::g', kind: 'var' },
    ...[['1ms','Fast'],['Fast','Filter'],['10ms','a'],['a','b'],['b','c'],['c','d'],['d','Filter']].map(([from,to]) => ({from, to, kind:'call'})),
  ];
  const view = await layoutElk(nodes, edges, { groupMode:'levels' });
  assert.equal(view.nodes.length, nodes.length);
  assert.equal(view.groups.length, 0);
  const map = new Map(view.nodes.map(n => [n.id, n]));
  assert.equal(map.get('Filter').callLevel, 5);
  assert.equal(map.get('Filter').levelCallers, 2);
  assert.equal(view.edges[0].levelBack, true);
  assert.ok(view.edges[0].points[1][1] < Math.min(...view.nodes.map(n => n.y)), '回程独立走上方');
  assert.equal(view.edges[0].levelEvidence, 'possible');
  assert.equal(view.edges[1].levelEvidence, 'unknown');
  for (const e of view.edges.filter(e => !e.levelBack)) assert.ok(map.get(e.from).x < map.get(e.to).x);
  assert.equal(map.get('1ms').x, map.get('10ms').x);
  assert.equal(map.get('Fast').x, map.get('a').x);
  const repeat = await layoutElk(nodes, edges, { groupMode:'levels' });
  assert.deepEqual(repeat.nodes, view.nodes);
});
test('工具栏仅保留按文件重排，旧调用层级画布仍可重开、增量添加和撤销重排', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  assert.equal(await u.evaluate("!!document.querySelector('#layoutGroupSelect, #groupMode')"), false);
  const mode = () => u.evaluate('window.__cg.view.groupMode');
  assert.equal(await mode(),'file');
  await u.group('levels');
  assert.equal(await mode(),'levels');
  const read = () => u.evaluate("window.__cg.view.nodes.filter(n=>n.name.startsWith('shift_')).map(n=>[n.id,n.callLevel,n.x,n.y]).sort()");
  const before = await read();
  assert.deepEqual(before.map(n=>n[1]),[2,1,0]);
  await u.add('diag_clear');
  assert.deepEqual(await read(),before);
  await u.save();
  await u.open('油压');
  assert.equal(await mode(),'file');
  await u.open('换挡');
  assert.equal(await mode(),'levels');
  assert.deepEqual(await read(),before);
  await u.click('#resetLayout');
  assert.equal(await mode(),'file');
  assert.deepEqual((await read()).map(n=>n[0]),before.map(n=>n[0]));
  await u.undo();
  assert.equal(await mode(),'levels');
  assert.deepEqual(await read(),before);
  await u.alone('adc_poll');
  assert.equal(await mode(),'file');
  assert.deepEqual(await u.evaluate('window.requests.failed'),[]);
});

test('四种布局与导出统一调用实线、数据虚线，按调用点分配顺序', async () => {
  const { exportSvg } = await import('../src/core/export-svg.js');
  const { displayEdgeLabels, labelText } = await import('../src/core/labels.js');
  const nodes = ['Entry', 'A', 'B', 'Common', 'var::x'].map(id => ({ id, name: id, file: 'main.c', kind: id === 'var::x' ? 'var' : 'fn' }));
  const edges = ['A','B','Common','var::x'].map((to, i) => ({ from: 'Entry', to, kind: i === 3 ? 'var' : 'direct', line: 10 + i,
    ...(i < 2 ? { variantBasis: 'ambiguous', siteId: 'entry#1' } : {}) }));
  for (const groupMode of ['file', 'period', 'flat', 'levels']) {
    const view = await layoutElk(nodes, edges, { groupMode, group: !['flat','levels'].includes(groupMode) });
    const svg = exportSvg(view);
    assert.equal((svg.match(/data-evidence="possible"/g) || []).length, 2);
    assert.doesNotMatch(svg, /<path(?=[^>]*data-evidence=)[^>]*stroke-dasharray=/);
    assert.match(svg, /stroke-dasharray="7 4"/);
    const captions = view.edges.flatMap(e => displayEdgeLabels(e, [], view).map(labelText));
    assert.deepEqual(captions.sort(), ['コール順1', 'コール順1', 'コール順2']);
    assert.doesNotMatch(svg, /[?？]\s*コール/);
    assert.equal((svg.match(/stroke="#2C2C2A"[^>]+data-evidence="possible"/g) || []).length, 2);
  }
});

test('文件分组不从入边箭头反向分叉，回调分开走', async () => {
  const nodes = ['Task1ms','Task10ms','Fast','Torque','Limit','Check','Smooth','Filter'].map(id => ({
    id, name: id, kind: 'fn', file: id==='Filter' ? 'Common.c' : ['Fast','Task1ms'].includes(id) ? 'Fast.c' : 'Slow.c',
  }));
  const pairs = [['Task1ms','Fast'],['Fast','Filter'],['Filter','Fast'],['Task10ms','Torque'],['Torque','Limit'],['Limit','Check'],['Check','Smooth'],['Smooth','Filter']];
  const view = await layoutElk(nodes, pairs.map(([from,to])=>({from,to,kind:'direct'})));
  const edge = (name) => view.edges.find(e=>e.from===name);
  assert.notDeepEqual(edge('Check').points.at(-1),edge('Smooth').points[0]);
  assert.notDeepEqual(edge('Fast').points.at(-1),edge('Filter').points[0]);
  assert.equal(view.edges.filter(e=>e.levelBack).length,1);
});

test('平铺和层级通过选中函数加载所在文件变量，无需文件框', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  for (const mode of ['flat','levels']) {
    await u.group(mode);
    assert.equal(await u.evaluate('__cg.view.groups.length'),0);
    const point = await u.evaluate(`(() => {
      const { view,cam }=__cg, n=view.nodes.find(n=>n.name==='shift_mid'), r=cv.getBoundingClientRect();
      return [r.left+cam.x+(n.x+n.w/2)*cam.k,r.top+cam.y+(n.y+n.h/2)*cam.k];
    })()`);
    await u.br.click(...point);
    await u.br.waitFor("__cg.selected.node==='main.c::shift_mid' && document.querySelector('#vars .var-row')");
    assert.match(await u.evaluate("document.getElementById('vars').textContent"), /g_speed/);
  }
});
