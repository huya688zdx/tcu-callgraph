import test from 'node:test';
import assert from 'node:assert/strict';
import { openWorkspace } from './fixtures/workspace.js';

test('图例始终筛选不改画布，选中后可从详情追踪数据，撤销按钮带回原图', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  const edges = () => u.evaluate("import('/lib/scene-index.js').then(m => m.visibleScene(window.__cg.view).view.edges.length)");
  assert.equal(await edges(), 2);
  await u.evaluate("document.getElementById('lg-var').parentElement.focus()");
  await u.br.pressKey({key:'Enter',code:'Enter',vk:13});
  assert.equal(await edges(), 0);
  assert.equal(await u.evaluate("window.__cg.view.edges.length"), 2);
  await u.click('#lg-var');
  assert.equal(await edges(), 2);
  await u.add('diag_clear');
  await u.click('#canvasUndo');
  assert.equal(await u.shown(), 'shift_leaf+shift_mid+shift_top');
  const p = await u.evaluate(`(() => {
    const n=window.__cg.view.nodes.find(n=>n.name==='shift_mid'),r=document.getElementById('cv').getBoundingClientRect(),{x,y,k}=window.__cg.cam;
    return { x:r.left+x+(n.x+n.w/2)*k, y:r.top+y+(n.y+n.h/2)*k };
  })()`);
  await u.br.click(p.x,p.y);
  await u.settle();
  assert.deepEqual(await u.evaluate("Array.from(document.querySelectorAll('[data-quick]'), b=>b.textContent)"), ['谁调用了它 1','它调用了谁 1']);
  await u.click('#lg-call');
  assert.ok(await u.evaluate("document.querySelector('#addFunctionsModal.show') === null"));
  assert.ok(await u.evaluate("document.querySelector('#lg-call').parentElement.getAttribute('aria-pressed')==='true'"));
  await u.click('#lg-var');
  assert.equal(await edges(), 0);
  await u.click('#clearLegend');
  assert.equal(await edges(), 2);
  await u.click('.quick-actions button:last-child');
  assert.equal(await u.evaluate("document.getElementById('right').dataset.mode"),'dataflow');
});
test('选线添加顺序、周期与结合点，编号规则折叠，画布按钮撤销最后一次添加', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.group('levels');
  const p = await u.evaluate(`(() => {
    const pts=window.__cg.view.edges[0].points, a=pts[0], b=pts[1], {x,y,k}=window.__cg.cam, r=document.getElementById('cv').getBoundingClientRect();
    return { x:r.left+x+(a[0]+b[0])*k/2, y:r.top+y+(a[1]+b[1])*k/2 };
  })()`);
  await u.br.click(p.x,p.y);
  await u.settle();
  for (const type of ['call','task','conn']) await u.click('#labelPanel [data-add="'+type+'"]');
  if (await u.evaluate("!!document.querySelector('#labelPanel [data-num]')")) await u.click('#labelPanel [data-num]');
  const types = () => u.evaluate("window.__cg.view.edges[0].labels.map(l=>l.preset).sort()");
  assert.deepEqual(await types(),['call','conn','task']);
  assert.equal(await u.evaluate("document.querySelector('details.lbl-mode').open"),false);
  await u.click('#canvasUndo');
  assert.deepEqual(await types(),['call','task']);
});
