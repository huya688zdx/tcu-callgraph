import test from 'node:test';
import assert from 'node:assert/strict';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp } from '../scripts/lib/cdp.mjs';
import { writeProject } from './fixtures/variant-project.js';
import { nodePlace, nodeSubtitle, variantColor } from '../web/lib/variant-text.js';
import { exportSvg } from '../src/core/export-svg.js';

const vehicle = (name, id) => ({
  [`vehicle/${name}/calib/cal_shift.c`]: `int Cal_GetShiftPoint(int x) { return Cal_Interp(x); }\nint Cal_Interp(int x) { return x + ${id}; }\n`,
  [`vehicle/${name}/calib/cal_fill.c`]: `int Cal_GetFillTime(int x) { return ${id}; }\n`,
});
const files = {
  'app/shift.c': 'void Shift_Main(void) { Shift_Begin(); Cal_GetShiftPoint(1); Shift_End(); }\nvoid Shift_Begin(void) {}\nvoid Shift_End(void) { Cal_GetFillTime(1); }\n',
  'os/task.c': 'void Task_10ms(void) { Shift_Main(); }\n', ...vehicle('A88T', 1), ...vehicle('Z144', 2), ...vehicle('Z155', 3),
};

test('副标题带车型，显示周期时也保留；同一维度内颜色互不相同', () => {
  const node = { file: 'vehicle/Z144/calib/cal_shift.c', line: 6, variant: 'Z144' };
  assert.equal(nodeSubtitle(node), 'Z144 · cal_shift.c:6');
  assert.equal(nodeSubtitle(node, '10ms'), 'Z144 · 10ms');
  assert.equal(nodeSubtitle({ file: 'a/b/c.c', line: 3 }), 'b/c.c:3');
  assert.equal(nodeSubtitle({ file: 'a/b/x/c.c', place: 'b/x/c.c', line: 3 }), 'b/x/c.c:3');
  assert.equal(nodePlace({ file: 'shift/z144/map.c', variant: 'z144' }), 'map.c', '标签已经写出车型，路径不重复');
  assert.equal(nodePlace({ file: 'vehicle/Z144/calib/cal_z144/map.c', variant: 'Z144' }), 'map.c');
  assert.equal(nodePlace(node), 'calib/cal_shift.c');
  const order = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  assert.equal(new Set(order.map(v => variantColor(v, order).join())).size, 8);
  assert.deepEqual(variantColor('Z144'), variantColor('Z144'), '没有清单时按名字固定');
  // 每一组底色与文字都要看得清。
  const luminance = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  for (const value of order) {
    const [fill, ink] = variantColor(value, order).map(luminance);
    assert.ok((fill + 0.05) / (ink + 0.05) >= 4.5, value);
  }
  const svg = exportSvg({ width: 200, height: 100, edges: [], nodes: [{ ...node, id: 'x', name: 'F', kind: 'fn', x: 10, y: 10, w: 150, h: 44, change: 'existing' }] });
  assert.match(svg, /Z144 · cal_shift\.c:6/);
});

test('界面：车型选择、分组搜索、回车选车型和添加窗口', async (t) => {
  let srv;
  t.after(() => srv?.close());
  srv = await launchServer({ target: writeProject(new Map(Object.entries(files)), t) });
  const page = await launchCdp({ url: srv.baseUrl, width: 1500, height: 900 });
  t.after(() => page.close());
  const ev = code => page.evaluate(`(async()=>{const {state}=await import('/lib/state.js');const {hooks}=await import('/lib/hooks.js');const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];${code}})()`);
  await page.waitFor(`document.querySelector('#variantPicker select')?.options.length === 4 && !!window.__cg?.view`);
  await ev(`await hooks.loadView(['app/shift.c::Shift_Main'], { up: 0, down: 0 });`);

  const type = async (text, rows) => {
    await ev(`const s=$('#search'); s.value=${JSON.stringify(text)}; s.dispatchEvent(new Event('input'));`);
    await page.waitFor(`document.querySelectorAll('#results li[data-id]').length === ${rows}`);
    return ev(`return $$('#results li[data-id]').map(li=>({ id: li.dataset.id, name: $('.fn',li).textContent.trim(), tag: $('.vtag',li)?.textContent, same: li.classList.contains('same-name'), outside: li.classList.contains('outside') }))`);
  };
  const rows = await type('Cal_Get', 6);
  assert.deepEqual(rows.map(r => [r.tag, r.same]), [['A88T', false], ['Z144', true], ['Z155', true], ['A88T', false], ['Z144', true], ['Z155', true]]);
  assert.deepEqual(rows.map(r => r.name), [...Array(3).fill('Cal_GetFillTime'), ...Array(3).fill('Cal_GetShiftPoint')]);
  assert.equal(await ev(`const c=$$('#results .vtag').map(x=>[x.textContent, x.style.background]); return new Set(c.filter(x=>x[0]==='Z144').map(x=>x[1])).size * 10 + new Set(c.map(x=>x[1])).size`), 13, '同一车型同色，不同车型异色');

  // 回车先让用户选车型，不直接取第一个。
  await ev(`$('#search').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  assert.deepEqual(await ev(`return $$('#ctxMenu button').map(b=>b.textContent)`), ['A88T · calib/cal_fill.c', 'Z144 · calib/cal_fill.c', 'Z155 · calib/cal_fill.c']);
  await ev(`$$('#ctxMenu button')[2].click()`);
  assert.match(await ev(`return $('#ctxMenu .title').textContent`), /Cal_GetFillTime · Z155/);
  await ev(`(await import('/lib/ctxmenu.js')).hideMenu();`);

  // 画布上还没有任何车型：列出全部但不预先勾选。
  const dialog = () => ev(`return { picks: $$('#addFunctionsList input').map(i=>[i.dataset.functionId, i.checked]), pressed: $$('[data-pick-variant][aria-pressed="true"]').map(b=>b.dataset.pickVariant),
    options: $$('[data-pick-variant]').map(b=>b.dataset.pickVariant), apply: $('#addFunctionsApply').disabled }`);
  const settle = () => page.waitFor(`!!document.querySelector('#addFunctionsList .function-pick-group input')`);
  await ev(`const {previewAddition}=await import('/lib/expand.js'); await previewAddition({ id: 'app/shift.c::Shift_Main' }, { up: 0, down: 1 });`);
  await settle();
  const open = await dialog();
  assert.deepEqual(open.options, ['A88T', 'Z144', 'Z155', '']);
  assert.deepEqual(open.pressed, []);
  assert.deepEqual(Object.fromEntries(open.picks), { 'app/shift.c::Shift_Begin': true, 'app/shift.c::Shift_End': true,
    'vehicle/A88T/calib/cal_shift.c::Cal_GetShiftPoint': false, 'vehicle/Z144/calib/cal_shift.c::Cal_GetShiftPoint': false, 'vehicle/Z155/calib/cal_shift.c::Cal_GetShiftPoint': false });
  await ev(`$('[data-pick-variant="Z144"]').click()`);
  await page.waitFor(`document.querySelectorAll('#addFunctionsList .function-pick-group input').length === 3`);
  const picked = await dialog();
  assert.deepEqual(picked.pressed, ['Z144']);
  assert.ok(picked.picks.every(([, checked]) => checked));
  await ev(`$('#addFunctionsApply').click()`);
  await page.waitFor(`window.__cg.view.nodes.length === 4`);
  assert.deepEqual(await ev(`return state.view.nodes.filter(n=>n.variant).map(n=>[n.id, n.variant])`), [['vehicle/Z144/calib/cal_shift.c::Cal_GetShiftPoint', 'Z144']]);

  // 画布上已经以 Z144 为主：下一次默认就是它。
  await ev(`const {previewAddition}=await import('/lib/expand.js'); await previewAddition({ id: 'app/shift.c::Shift_End' }, { up: 0, down: 1 });`);
  await settle();
  const usual = await dialog();
  assert.deepEqual(usual.pressed, ['Z144']);
  assert.deepEqual(usual.picks, [['vehicle/Z144/calib/cal_fill.c::Cal_GetFillTime', true]]);
  await ev(`$('#addFunctionsCancel').click()`);

  // 选定当前车型：搜索先列它并淡化其余，画布上明确加入的 Z144 保留，向下展开只剩 Z155。
  await ev(`const s=$('#variantPicker select'); s.value='Z155'; s.dispatchEvent(new Event('change',{bubbles:true}));`);
  await page.waitFor(`(document.querySelector('#results li[data-id] .vtag')||{}).textContent === 'Z155'`);
  const active = await type('Cal_GetShift', 3);
  assert.deepEqual(active.map(r => [r.tag, r.outside]), [['Z155', false], ['A88T', true], ['Z144', true]]);
  assert.equal(await ev(`return state.view.nodes.some(n=>n.variant==='Z144')`), true);
  await ev(`await hooks.loadView(['app/shift.c::Shift_Main'], { up: 0, down: 2 });`);
  assert.deepEqual(await ev(`return [...new Set(state.view.nodes.map(n=>n.variant).filter(Boolean))]`), ['Z155']);
  // 详情里的被调函数同样标出车型，一处调用只算一次。
  await ev(`await hooks.renderDetail('app/shift.c::Shift_Main');`);
  assert.match(await ev(`return $('#edges .call-group-heading.out').textContent`), /3/);
  assert.deepEqual(await ev(`return $$('#edges .edge-item').map(e=>[$('.vtag',e)?.textContent, e.classList.contains('outside')]).filter(x=>x[0])`), [['A88T', true], ['Z144', true], ['Z155', false]]);
});

test('界面：没有车型目录时不出现选择框，也没有标签', async (t) => {
  let srv;
  t.after(() => srv?.close());
  srv = await launchServer({ target: writeProject(new Map([['a.c', 'void A(void) { B(); }\nvoid B(void) {}\n']]), t) });
  const page = await launchCdp({ url: srv.baseUrl, width: 1200, height: 800 });
  t.after(() => page.close());
  await page.waitFor(`!!window.__cg?.view && !!document.querySelector('#stats .stat-row')`);
  await page.evaluate(`(async()=>{ const {loadVariants}=await import('/lib/variants.js'); await loadVariants(); })()`);
  assert.equal(await page.evaluate(`document.getElementById('variantPicker').hidden`), true);
  assert.equal(await page.evaluate(`document.querySelectorAll('.vtag').length`), 0);
});

for (const [first, second] of [['363', '281'], ['281', '363']]) {
  test(`同名路径 ${first} 后 ${second}：真实回车、文件树、源码、移出重加、书签与调用方向`, async t => {
    const { openWorkspace } = await import('./fixtures/workspace.js');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const ws = await openWorkspace(t, { bookmarks: false });
    if (!ws) return;
    const fn = d => `FS/${d}/ctrl.c::Ctrl`;
    for (const d of [first, second]) {
      fs.mkdirSync(path.join(ws.two, 'FS', d), { recursive: true });
      fs.writeFileSync(path.join(ws.two, 'FS', d, 'ctrl.c'), `void Leaf${d}(void) {}\nvoid Ctrl(void) { Leaf${d}(); }\nvoid Task${d}(void) { Ctrl(); }`);
    }
    const u = await ws.window();
    await u.openProject(ws.two);
    await u.hook("hooks.loadView('main.c::oil_top', { up: 0, down: 0 })");
    const ids = () => u.evaluate('window.__cg.view.nodes.map(n=>n.id).sort()');
    const key = (key, code, vk) => u.br.pressKey({ key, code, vk });
    const result = d => `#results [data-id="${fn(d)}"]`;
    const checkSource = async d => {
      await u.click(result(d) + ' [data-definition]');
      const source = await u.br.waitFor("document.querySelector('#definitionPreview [aria-current] code')?.textContent");
      assert.equal(source, `void Ctrl(void) { Leaf${d}(); }`);
      assert.equal(await u.evaluate("document.querySelector('#definitionPreview strong').textContent"), `Ctrl · FS/${d}/ctrl.c:2`);
      await key('Escape', 'Escape', 27);
      await u.br.waitFor("document.getElementById('definitionPreview').hidden");
    };
    await u.type('#search', 'Ctrl');
    await u.br.waitFor("document.querySelectorAll('#results [data-definition$=\"::Ctrl\"]').length===2");
    await key('Enter', 'Enter', 13);
    await u.settle();
    assert.deepEqual(await ids(), ['main.c::oil_top']);
    assert.equal(await u.evaluate("document.querySelectorAll('#ctxMenu button').length"), 2);
    await u.click(`([...document.querySelectorAll('#ctxMenu button')].find(b=>b.textContent.includes('${first}')))`);
    await u.click('#ctxMenu button[data-i="0"]');
    assert.deepEqual(await ids(), [fn(first),'main.c::oil_top']);
    await checkSource(first);
    await u.type('#search', '');
    await u.click(`#tree [data-path="FS/${second}/ctrl.c"]`);
    await u.click(`#tree [data-fnid="${fn(second)}"] [data-add-function]`);
    await u.click('#ctxMenu button[data-i="0"]');
    const both = [fn(first),fn(second),'main.c::oil_top'].sort();
    assert.deepEqual(await ids(), both);
    await u.type('#search', 'Ctrl');
    await checkSource(second);
    await u.click(result(first) + ' [data-add-function]');
    await u.click('#ctxMenu button[data-i="2"]');
    await u.br.waitFor(`!__cg.view.nodes.some(n=>n.id==='${fn(first)}')`, {timeoutMs:1500});
    assert.deepEqual(await ids(), [fn(second),'main.c::oil_top']);
    await u.click(result(first) + ' [data-add-function]');
    await u.click('#ctxMenu button[data-i="1"]');
    const row = `#addFunctionsList [data-function-id="${fn(first)}"]`;
    await u.br.waitFor(`document.querySelector('${row}')?.checked`);
    // 这次只要目标，取消预选的上下游，核对剩余的完整定义。
    await u.evaluate(`document.querySelectorAll('#addFunctionsList [data-function-id]:checked').forEach(el => { if (el.dataset.functionId!=='${fn(first)}') el.click(); })`);
    await u.click('#addFunctionsApply');
    await u.br.waitFor("!document.querySelector('#addFunctionsModal.show')");
    assert.deepEqual(await ids(), both);
    await u.saveAs('Scope');
    await u.go();
    await u.open('Scope');
    assert.deepEqual(await ids(), both);
    await u.click(`#tree [data-path="FS/${second}/ctrl.c"]`);
    await u.click(`#tree [data-fnid="${fn(second)}"] [data-add-function]`);
    await u.click('#ctxMenu button[data-i="1"]');
    await u.click('#addFunctionsControls [data-scope-direction="both"]');
    const peers = await u.evaluate("Array.from(document.querySelectorAll('#addFunctionsList [data-function-id]'),e=>e.dataset.functionId)");
    assert.ok(peers.some(id=>id.endsWith('::Leaf' + second)),JSON.stringify(peers));
    assert.ok(peers.some(id=>id.endsWith('::Task' + second)));
    assert.ok(peers.every(id=>id.startsWith('FS/' + second + '/')));
    await u.click('#addFunctionsCancel');
    await u.hook(`hooks.loadView('FS/${first}/ctrl.c::Task${first}', { up: 0, down: 1 })`);
    await u.type('#search', 'Ctrl');
    await u.click(result(first) + ' [data-add-function]');
    await u.click('#ctxMenu button[data-i="2"]');
    assert.equal((await ws.get('/api/node?id='+encodeURIComponent(fn(first)))).hidden, false);
    assert.ok(!(await ids()).includes(fn(first)));
    await u.click(result(first) + ' [data-add-function]');
    await u.click('#ctxMenu button[data-i="1"]');
    await u.br.waitFor(`document.querySelector('${row}')?.checked`);
    assert.ok((await u.evaluate("document.getElementById('addFunctionsMessage').textContent")).includes('此前已移出'));
    await u.click('#addFunctionsApply');
    assert.equal((await ws.get('/api/node?id='+encodeURIComponent(fn(first)))).hidden, false);
    assert.ok((await ids()).includes(fn(first)));
    assert.deepEqual(await u.alerts(), []);
  });
}
