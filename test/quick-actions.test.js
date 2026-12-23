import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { openWorkspace } from './fixtures/workspace.js';

const proof = async (u, name) => {
  if (process.env.TCU_AI_PROOF_DIR) await u.br.screenshot(path.join(process.env.TCU_AI_PROOF_DIR, name+'.png'));
};

test('图例始终筛选不改画布，选中后可从详情追踪数据，撤销按钮带回原图', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  const edges = () => u.evaluate("Promise.all([import('/lib/scene-index.js'),import('/lib/state.js')]).then(([m,{state}]) => m.visibleScene(state.view,true,state.lines).view.edges.length)");
  assert.equal(await edges(), 2);
  await u.evaluate("document.getElementById('lg-var').parentElement.focus()");
  await u.br.pressKey({key:'Enter',code:'Enter',vk:13});
  assert.equal(await edges(), 0);
  assert.equal(await u.evaluate("window.__cg.view.edges.length"), 2);
  await u.click('#lg-var');
  assert.equal(await edges(), 2);
  await u.add('diag_clear');
  await u.click('#undoBtn');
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
  await u.click('#undoBtn');
  assert.deepEqual(await types(),['call','task']);
});

test('无标签选线上直接预览与确认 TASK，换线重绘保留文字和备注', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  await ws.srv.close();
  fs.writeFileSync(path.join(ws.one,'tasks.c'), 'void Tick(void) {}\nvoid Task_10ms(void) { Tick(); }\nvoid Entry(void) {Task_10ms();}\n');
  await ws.start();
  await ws.post('/api/bookmarks',{name:'TASK',roots:['tasks.c::Entry'],up:0,down:2,groupMode:'levels'});
  const u=await ws.window({width:1480,height:860});
  await u.open('TASK');
  const point = await u.evaluate(`(()=>{
    const edge=__cg.view.edges.find(e=>e.from.endsWith('::Entry'));
    const [a,b]=edge.points,{x,y,k}=__cg.cam,r=cv.getBoundingClientRect();
    return {x:r.left+x+(a[0]+b[0])*k/2, y:r.top+y+(a[1]+b[1])*k/2};
  })()`);
  const labels=()=>u.evaluate("__cg.view.edges.find(e=>e.from.endsWith('::Entry')).labels||[]");
  await u.br.click(point.x,point.y);
  await u.settle();
  assert.ok(await u.evaluate("lblDetect.getBoundingClientRect().bottom<innerHeight"));
  assert.deepEqual(await labels(),[]);
  await u.click('#lblDetect');
  assert.deepEqual(await labels(),[]);
  assert.equal(await u.evaluate("document.querySelector('.dt-item .lbl-demo').textContent"),'TASK:10ms');
  await proof(u,'label-task');
  await u.click('#dtApply');
  assert.equal((await labels())[0].text,'TASK:10ms');
  await u.click('#labelPanel .lbl-demo.task');
  await u.evaluate("lblNote.value='10ms 复核済';lblNote.dispatchEvent(new Event('input',{bubbles:true}));lblNote.dispatchEvent(new Event('change',{bubbles:true}));");
  await u.settle();
  await u.click('#labelPanel [data-add=free]');
  await u.evaluate(`(async ()=>{
    const {state}=await import('/lib/state.js');
    const {renderLabelPanel}=await import('/lib/label-panel.js');
    for (const [input,value] of [[lblText,'定时触发']]) {
      input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));
    }
    state.selectedEdge=state.view.edges.find(e=>e.from.endsWith('::Task_10ms'));
    state.selectedLabel=null;
    renderLabelPanel();
  })()`);
  await u.settle();
  await u.go();
  const restored=await labels();
  const manual=restored.find(l=>l.preset==='free');
  assert.equal(manual.text,'定时触发');
  assert.equal(restored.find(l=>l.preset==='task').note,'10ms 复核済');
  assert.equal(restored.find(l=>l.preset==='task').text,'TASK:10ms');
});

test('锁定节点拖动只提示解锁，定位新增在移出视图后重置', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  const point = await u.evaluate(`(() => {
    const n = __cg.view.nodes[0], r = cv.getBoundingClientRect(), c = __cg.cam;
    return [r.left + c.x + c.k * (n.x + n.w / 2), r.top + c.y + c.k * (n.y + n.h / 2)];
  })()`);
  const coords = () => u.evaluate('__cg.view.nodes.map(n => [n.id, n.x, n.y])');
  const before = await coords();
  await u.br.drag(...point, point[0] + 17, point[1] + 10, { steps: 5 });
  assert.match(await u.evaluate("document.querySelector('#dragUnlockHint:not([hidden])').textContent"), /双击/);
  await proof(u,'guide-drag');
  assert.deepEqual(await coords(), before);
  await u.evaluate("import('/lib/hooks.js').then(async ({hooks}) => { await hooks.addFunction('main.c::oil_top'); })");
  assert.equal(await u.evaluate('locateAdded.hidden'), false);
  await proof(u,'guide-locate');
  await u.click('#locateAdded');
  assert.ok(await u.evaluate("__cg.view.nodes.some(n => n.name === 'oil_top')"));
  await u.open('油压');
  assert.equal(await u.evaluate('locateAdded.hidden'), true);
});
