import test from 'node:test';
import assert from 'node:assert/strict';
import { openWorkspace } from './fixtures/workspace.js';
import { geometryFields } from '../src/core/positions.js';

test('手调几何只接受有界矩形和正交折线，永不恢复旧调用内容', () => {
  const edge = { id: 'a->b:1', points: [[1, 0], [1, 42]], fromSide: 'top', toSide: 'bottom' };
  const saved = { groupMode: 'flat', nodes: [['a', 0, 0, 40, 30]], edges: [edge] };
  const value = { ...saved, text: 'old', edges: [
    { ...edge, custom: true, labels: ['old'] }, null, { ...edge, points: [[0, 0], [1, 1]] },
    { ...edge, points: [[0, Infinity], [0, 0]] }, { ...edge, points: Array(257).fill([0, 0]) },
  ] };
  assert.deepEqual(geometryFields(value), { manualGeometry: saved });
  assert.deepEqual(geometryFields({ ...value, nodes: [['a', 0, 0, -1, 30]] }), {});
});

test('鼠标手调节点、框和折点后，重新排版能撤销，刷新保留原几何', async t => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u=await ws.window({width:1680,height:1000});
  await u.open('换挡');
  const snap=()=>u.evaluate(`(({nodes,groups,containers,edges})=>({
  nodes:nodes.map(({id,x,y})=>[id,x,y]).sort(),
  groups:[...groups,...(containers||[])].map(({id,x,y,w,h})=>[id,x,y,w,h]).sort(),
  edges:edges.filter(e=>e.custom).map(e=>[e.from,e.to,e.points])}))(__cg.view)`);
  const point=xy=>u.evaluate(`(()=>{const v=__cg.view,b=v.groups[0],n=v.nodes.find(i=>i.name==='shift_mid'),e=v.edges[0],p=e.points[0],q=e.points[1],r=cv.getBoundingClientRect(),c=__cg.cam,[x,y]=${xy};return {x:r.x+c.x+x*c.k,y:r.y+c.y+y*c.k}})()`);
  const unlock=async xy=>{
    const p=await point(xy);
    await u.br.click(p.x,p.y);
    for(const type of ['mousePressed','mouseReleased']) await u.br.send('Input.dispatchMouseEvent',{type,...p,button:'left',clickCount:2});
  };
  const drag=async(xy,dx,dy)=>{
    const p=await point(xy);
    await u.br.drag(p.x,p.y,p.x+dx,p.y+dy,{steps:7});await u.settle();
  };
  const start=await snap();
  const center='[n.x+n.w/2,n.y+n.h/2]';
  await unlock(center);await drag(center,0,22);
  const moved=await snap();
  assert.notDeepEqual(moved.nodes,start.nodes);
  await unlock('[b.x+30,b.y+11]');await drag('[b.x+b.w/2,b.y+b.h]',0,38);
  const resized=await snap();
  assert.notDeepEqual(resized.groups,moved.groups);
  const edge='[(p[0]+q[0])/2,(p[1]+q[1])/2]';
  await unlock(edge);await drag(edge,24,0);
  const expected=await snap();
  assert.equal(expected.edges.length,1);
  await u.click('#resetLayout');
  assert.notDeepEqual(await snap(),expected);
  await u.undo();
  assert.deepEqual(await snap(),expected);
  await u.go();
  assert.deepEqual(await snap(),expected);
});
