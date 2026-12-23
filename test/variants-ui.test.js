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
  const srv = await launchServer({ target: writeProject(new Map(Object.entries(files)), t) });
  t.after(() => srv.close());
  const page = await launchCdp({ url: srv.baseUrl, width: 1500, height: 900 });
  t.after(() => page.close());
  const ev = code => page.evaluate(`(async()=>{const {state}=await import('/lib/state.js');const {hooks}=await import('/lib/hooks.js');const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];${code}})()`);
  await page.waitFor(`document.querySelector('#variantPicker select')?.options.length === 5 && !!window.__cg?.view`);
  assert.deepEqual(await ev(`return [...$('#variantPicker select').options].map(o=>o.textContent)`), ['全部车型', 'A88T', 'Z144', 'Z155', '公共 / 其余车型']);
  await ev(`await hooks.loadView(['app/shift.c::Shift_Main'], { up: 0, down: 0 });`);

  const type = async (text, rows) => {
    await ev(`const s=$('#search'); s.value=${JSON.stringify(text)}; s.dispatchEvent(new Event('input'));`);
    await page.waitFor(`document.querySelectorAll('#results li[data-id]').length === ${rows}`);
    return ev(`return $$('#results li[data-id]').map(li=>({ id: li.dataset.id, name: $('.fn',li).textContent.trim(), tag: $('.vtag',li)?.textContent, same: li.classList.contains('same-name'), outside: li.classList.contains('outside') }))`);
  };
  const rows = await type('Cal_Get', 6);
  assert.deepEqual(rows.map(r => [r.tag, r.same]), [['A88T', false], ['Z144', true], ['Z155', true], ['A88T', false], ['Z144', true], ['Z155', true]]);
  assert.deepEqual(rows.filter(r => !r.same).map(r => r.name), ['Cal_GetFillTime', 'Cal_GetShiftPoint']);
  assert.equal(await ev(`const c=$$('#results .vtag').map(x=>[x.textContent, x.style.background]); return new Set(c.filter(x=>x[0]==='Z144').map(x=>x[1])).size * 10 + new Set(c.map(x=>x[1])).size`), 13, '同一车型同色，不同车型异色');

  // 回车先让用户选是哪一份，不直接取第一个；写明车型、完整路径和行号。
  await ev(`$('#search').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await page.waitFor(`document.querySelectorAll('#definitionModal.show [data-pick-definition]').length === 3`);
  assert.deepEqual(await ev(`return $$('[data-pick-definition]').map(b=>[$('.vtag',b).textContent, $('.definition-path',b).textContent])`),
    ['A88T', 'Z144', 'Z155'].map(v => [v, `vehicle/${v}/calib/cal_fill.c:1`]));
  await ev(`$$('[data-pick-definition]')[2].click()`);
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
  const srv = await launchServer({ target: writeProject(new Map([['a.c', 'void A(void) { B(); }\nvoid B(void) {}\n']]), t) });
  t.after(() => srv.close());
  const page = await launchCdp({ url: srv.baseUrl, width: 1200, height: 800 });
  t.after(() => page.close());
  await page.waitFor(`!!window.__cg?.view && !!document.querySelector('#stats .stat-row')`);
  await page.evaluate(`(async()=>{ const {loadVariants}=await import('/lib/variants.js'); await loadVariants(); })()`);
  assert.equal(await page.evaluate(`document.getElementById('variantPicker').hidden`), true);
  assert.equal(await page.evaluate(`document.querySelectorAll('.vtag').length`), 0);
});

/** 离线文件里的页面和数据。文件里存的是压缩后的内容，要先解开才查得出带了什么。 */
const exported = complete => `(async()=>{
  const html=await (await import('/lib/html.js')).buildStandaloneHtml({complete:${complete}});
  const s=html.match(/id="pack">([^<]+)</)[1],bytes=new Uint8Array((s.length-1)*4/5-Number(s[0]));
  for(let i=1,j=0;i<s.length;i+=5){
    let n=0;for(const c of s.slice(i,i+5)) n=n*85+(c==='x'?25:c.charCodeAt(0)-35);
    for(let k=3;k>=0;k--)bytes[j++]=n>>>(8*k);
  }
  const {body,data}=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
  return JSON.stringify([html.replace(/id="pack">[^<]+/,''),body,data]);
})()`;

test('界面：有 Project.def 时车型按文件次序列出，说明来源，三种语言都能显示', async (t) => {
  const def = '[general data]\n#soft\n\n  Z155  F21_557  155  AC\n  z144  F21_555  144  AB  16M\n  Z144  F21_556  144  AB\n  X999  F21_999  999  AD\n';
  const srv = await launchServer({ target: writeProject(new Map([...Object.entries(files), ['cfg/Project.def', def]]), t) });
  t.after(() => srv.close());
  const page = await launchCdp({ url: srv.baseUrl, width: 1500, height: 900 });
  t.after(() => page.close());
  const ev = code => page.evaluate(`(async()=>{const {setLang}=await import('/i18n.js');const s=document.querySelector('#variantPicker select');${code}})()`);
  await page.waitFor(`document.querySelectorAll('#variantPicker optgroup').length === 3 && !!window.__cg?.view`);
  const groups = () => ev(`return [...s.querySelectorAll('optgroup')].map(g=>[g.label, ...[...g.children].map(o=>[o.textContent, o.value, o.disabled])])`);
  await ev(`setLang('zh-CN')`);
  assert.deepEqual(await groups(), [
    ['来自 Project.def', ['Z155 · F21_557 · 155 · AC', 'Z155', false], ['z144 · F21_555 · 144 · AB（2 行）', 'Z144', false]],
    ['未写入 Project.def', ['A88T', 'A88T', false]],
    ['Project.def 中没有源码目录的车型', ['X999 · F21_999 · 999 · AD', 'X999', true]]]);
  assert.equal(await ev(`return s.value`), '', '文件没有写明当前车型，不代为选择');
  assert.equal(await ev(`return s.options[2].title`), 'z144  F21_555  144  AB  16M\nZ144  F21_556  144  AB');
  assert.match(await ev(`return s.title`), /cfg\/Project\.def，共 4 行/);
  // 看得见的是共用浮层：分组标题、提示和禁用状态都要带过去，点击仍对应原来的选项。
  const shown = await ev(`const b=s.closest('.fsel').querySelector('button'); b.click(); const pop=document.querySelector('.fsel-pop');
    return { title: b.title === s.title, rows: [...pop.children].map(x=>[x.className.includes('fsel-group'), x.textContent, x.title, !!x.disabled]) }`);
  assert.equal(shown.title, true);
  assert.deepEqual(shown.rows.filter(r => r[0]).map(r => r[1]), ['来自 Project.def', '未写入 Project.def', 'Project.def 中没有源码目录的车型']);
  assert.deepEqual(shown.rows.filter(r => !r[0]).map(r => [r[1], r[3]]), [['全部车型', false], ['Z155 · F21_557 · 155 · AC', false], ['z144 · F21_555 · 144 · AB（2 行）', false], ['A88T', false], ['X999 · F21_999 · 999 · AD', true], ['公共 / 其余车型', false]]);
  assert.match(shown.rows.at(-1)[2], /X999/, '只写在表里的车型用公共文件');
  assert.equal(shown.rows.find(r => r[1].startsWith('z144'))[2].split('\n').length, 2);
  await ev(`s.closest('.fsel').querySelector('button').click();`);
  await ev(`setLang('ja')`);
  assert.deepEqual((await groups()).map(g => g[0]), ['Project.def より', 'Project.def に記載なし', 'Project.def のうちソースのない機種']);
  await ev(`setLang('en')`);
  assert.deepEqual((await groups()).map(g => g[0]), ['From Project.def', 'Not listed in Project.def', 'In Project.def, no source folder']);
  assert.equal((await groups())[0][2][0], 'z144 · F21_555 · 144 · AB (2 rows)');

  // 选定后标签仍是目录名；提示里列出这个车型的全部行。
  await ev(`s.closest('.fsel').querySelector('button').click(); [...document.querySelectorAll('.fsel-pop [role=option]')].find(b=>b.textContent.startsWith('z144')).click();`);
  await page.waitFor(`document.querySelector('#variantPicker select').title.includes('F21_556') && !document.querySelector('#variantPicker select').disabled`);
  assert.equal(await ev(`return s.value`), 'Z144');
  // 添加窗口的车型按钮同样照文件次序。
  await page.evaluate(`(async()=>{ const {previewAddition}=await import('/lib/expand.js'); await previewAddition({ id: 'app/shift.c::Shift_Main' }, { up: 0, down: 1 }); })()`);
  await page.waitFor(`document.querySelectorAll('[data-pick-variant]').length === 4`);
  assert.deepEqual(await ev(`return [...document.querySelectorAll('[data-pick-variant]')].map(b=>[b.dataset.pickVariant, b.title])`),
    [['Z155', 'Z155 · F21_557 · 155 · AC'], ['Z144', 'z144 · F21_555 · 144 · AB'], ['A88T', ''], ['', '']]);
  // 导出的离线文件不带机种表。
  for (const complete of [false, true]) {
    const packed = await page.evaluate(exported(complete));
    assert.deepEqual(packed.match(/F21_55\d|X999|Project\.def/g), null, complete ? '完整导出' : '轻量导出');
    if (complete) assert.ok(packed.includes('Z144'), '配色要用的车型名还在');
  }
});

test('界面：几十个车型时浮层用足窗口高度，键入名字即可跳到', async (t) => {
  const names = Array.from({ length: 40 }, (_, i) => `X${200 + i * 7}`);
  const many = Object.fromEntries(names.map((name, i) => [`vehicle/${name}/cal/shift.c`, `int Cal_Get(int x) { return ${i}; }\n`]));
  const def = `[general data]\n#soft\n\n${names.map((name, i) => `${name}  F21_${500 + i}  ${200 + i * 7}  AB`).join('\n')}\nX4999  F1  1  AB\n`;
  const srv = await launchServer({ target: writeProject(new Map(Object.entries({ ...many, 'app/m.c': 'void M(void) { Cal_Get(1); }\n', 'Project.def': def })), t) });
  t.after(() => srv.close());
  const page = await launchCdp({ url: srv.baseUrl, width: 1366, height: 768 });
  t.after(() => page.close());
  await page.waitFor(`document.querySelectorAll('#variantPicker optgroup').length === 2 && !!window.__cg?.view`);
  const press = (...keys) => page.evaluate(`(()=>{ const b=document.querySelector('#variantPicker .fsel-btn'); b.focus();
    for (const key of ${JSON.stringify(keys)}) b.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
    const pop=document.querySelector('.fsel-pop'), f=pop.querySelector('.focus'), r=pop.getBoundingClientRect(), q=f?.getBoundingClientRect();
    return { focus: f?.textContent, shown: !!q && q.top >= r.top - 1 && q.bottom <= r.bottom + 1, height: r.height, top: r.top, bottom: r.bottom, button: b.getBoundingClientRect().bottom, value: document.querySelector('#variantPicker select').value }; })()`);
  const pause = () => page.evaluate(`new Promise(resolve => setTimeout(resolve, 1100))`);
  // 收起时直接键入：打开并跳到第一个匹配项。
  const first = await press('x', '4', '0');
  assert.match(first.focus, /^X403 /);
  assert.ok(first.shown);
  assert.ok(first.height > 450 && first.bottom <= 768 && first.top >= first.button, JSON.stringify(first));
  await pause();
  assert.match((await press('x', '3', '1', '9')).focus, /^X319 /);
  await pause();
  assert.match((await press('x', '4', '9', '9')).focus, /^X403 /, '没有源码的 X4999 不能选，停在最后对上的一项');
  await pause();
  assert.match((await press('x')).focus, /^X410 /, '单个字母依次往下');
  await pause();
  assert.match((await press('F', '2', '1', '_', '5', '3', '9')).focus, /^X473 /, '料号也能找到');
  assert.equal((await press('Enter')).value, 'X473');
});

test('界面：有 Project.def 但没有对上车型目录时说明，三种语言都有', async (t) => {
  const srv = await launchServer({ target: writeProject(new Map([['a.c', 'void A(void) { B(); }\nvoid B(void) {}\n'], ['cfg/Project.def', '[general data]\nX222 F21_555\nX333 F21_556\n']]), t) });
  t.after(() => srv.close());
  assert.deepEqual(await (await fetch(srv.baseUrl + '/api/variants')).json().then(({ dimensions, unmatched }) => [dimensions, unmatched]), [[], 'cfg/Project.def']);
  const page = await launchCdp({ url: srv.baseUrl, width: 1200, height: 800 });
  t.after(() => page.close());
  await page.waitFor(`!!window.__cg?.view && !document.getElementById('variantPicker').hidden`);
  for (const [lang, text] of [['zh-CN', 'Project.def 未对上车型目录'], ['ja', 'Project.def と一致する機種フォルダなし'], ['en', 'Project.def: no matching vehicle folders']]) {
    const shown = await page.evaluate(`(async()=>{ (await import('/i18n.js')).setLang('${lang}'); const p=document.getElementById('variantPicker'); return { text: p.textContent, title: p.firstElementChild.title, selects: p.querySelectorAll('select').length }; })()`);
    assert.equal(shown.text, text);
    assert.match(shown.title, /cfg\/Project\.def/);
    assert.equal(shown.selects, 0);
  }
  for (const complete of [false, true]) assert.ok(!(await page.evaluate(exported(complete))).includes('Project.def'), '离线文件不带');
});

// 真实工程的放法：FS 里 X3-6、X2-8-1 各有自己的整份文件，X5-1 只有另一个文件，其余车型用公共的；Extra 只有 X3-6 才有。
const layered = {
  'src/app/entry.c': 'void Entry(void) { Ctrl(); Extra(); Fs_Tick(); }\nvoid Task_10ms(void) { Entry(); }\n', 'src/FS/tick.c': 'void Fs_Tick(void) { Ctrl(); }\n',
  'src/FS/ctrl.c': '/* common */\nvoid Ctrl(void) { Step(); }\nvoid Step(void) {}\n', 'src/FS/X3-6/ctrl.c': '/* X3-6 */\n\nvoid Ctrl(void) { Step(); }\nvoid Step(void) {}\n',
  'src/FS/X2-8-1/ctrl.c': '/* X2-8-1 */\n\n\nvoid Ctrl(void) { Step(); }\nvoid Step(void) {}\n', 'src/FS/X3-6/extra.c': 'void Extra(void) {}\n', 'src/FS/X5-1/own.c': 'void Own51(void) { Ctrl(); }\n',
};

test('界面：公共的一份归「其余车型」，每个车型只看到自己的一份，没有定义的地方写明', async (t) => {
  const srv = await launchServer({ target: writeProject(new Map(Object.entries(layered)), t) });
  t.after(() => srv.close());
  const page = await launchCdp({ url: srv.baseUrl, width: 1500, height: 900 });
  t.after(() => page.close());
  const ev = code => page.evaluate(`(async()=>{const {state}=await import('/lib/state.js');const {hooks}=await import('/lib/hooks.js');const {setLang}=await import('/i18n.js');const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];${code}})()`);
  await page.waitFor(`document.querySelector('#variantPicker select')?.options.length === 5 && !!window.__cg?.view`);
  assert.deepEqual(await ev(`return [...$('#variantPicker select').options].map(o=>o.textContent)`), ['全部车型', 'X2-8-1', 'X3-6', 'X5-1', '公共 / 其余车型']);
  for (const [lang, rest] of [['ja', '共通 / その他の機種'], ['en', 'Common / other vehicles'], ['zh-CN', '公共 / 其余车型']]) assert.equal(await ev(`setLang('${lang}'); return $('#variantPicker select').options[4].textContent`), rest);
  assert.match(await ev(`return $('#variantPicker select').title`), /由目录推断/, '写明是推断，不是构建配置选定');

  const choose = async (value) => {
    await ev(`const s=$('#variantPicker select'); s.value=${JSON.stringify(value)}; s.dispatchEvent(new Event('change',{bubbles:true}));`);
    await page.waitFor(`document.querySelector('#variantPicker select').value === ${JSON.stringify(value)} && !document.querySelector('#variantPicker select').disabled`);
    await ev(`await hooks.loadView(['src/app/entry.c::Entry'], { up: 0, down: 2 });`);
    await ev(`await hooks.renderDetail('src/app/entry.c::Entry');`);
    return ev(`return { ctrl: state.view.nodes.filter(n=>n.name==='Ctrl').map(n=>n.file).sort(), extra: state.view.nodes.some(n=>n.name==='Extra'),
      calls: $$('#edges .edge-item').map(e=>[$('b',e).textContent, $('.vtag',e)?.textContent ?? '', $$('.chip',e).map(c=>c.textContent).join('|')]) }`);
  };
  const own = 'src/FS/X3-6/ctrl.c', other = 'src/FS/X2-8-1/ctrl.c', common = 'src/FS/ctrl.c';
  const all = await choose('');
  assert.deepEqual([all.ctrl, all.extra], [[other, own, common], true], '整个工程三份都在');
  assert.deepEqual(all.calls.filter(([name]) => name === 'Ctrl').map(([, tag]) => tag).sort(), ['X2-8-1', 'X3-6', '公共 / 其余车型']);
  assert.deepEqual(all.calls.filter(([name]) => name === 'Extra').map(([, ...rest]) => rest), [['X3-6', '候选，未确认'], ['', 'X2-8-1、X5-1、公共 / 其余车型没有定义|1 份同名定义']]);
  assert.deepEqual(await choose('X3-6').then(({ ctrl, extra }) => [ctrl, extra]), [[own], true]);
  assert.deepEqual(await choose('X2-8-1').then(({ ctrl, extra }) => [ctrl, extra]), [[other], false]);
  const without = await choose('X5-1');
  assert.deepEqual([without.ctrl, without.extra], [[common], false], 'X5-1 没有自己的一份，用公共的');
  assert.deepEqual(without.calls.find(([name, , chips]) => name === 'Extra' && chips), ['Extra', '', 'X5-1没有定义|1 份同名定义']);
  assert.deepEqual(await choose('其余车型').then(({ ctrl, extra }) => [ctrl, extra]), [[common], false]);

  // 添加窗口：没有选定车型时几份都列出、都不预先勾选，「其余车型」也是一个选项。
  await choose('');
  await ev(`await hooks.loadView(['src/FS/tick.c::Fs_Tick'], { up: 0, down: 0 }); const {previewAddition}=await import('/lib/expand.js'); await previewAddition({ id: 'src/FS/tick.c::Fs_Tick' }, { up: 0, down: 1 });`);
  const picks = () => ev(`return { options: $$('[data-pick-variant]').map(b=>b.textContent.trim()), rows: $$('#addFunctionsList .function-pick-group.down input').map(i=>[i.dataset.functionId, i.checked]) }`);
  await page.waitFor(`document.querySelectorAll('#addFunctionsList .function-pick-group.down input').length === 3`);
  const open = await picks();
  assert.deepEqual(open.options, ['X2-8-1 (1)', 'X3-6 (1)', '公共 / 其余车型', '全部车型']);
  assert.ok(open.rows.every(([, checked]) => !checked), '不替用户选车型');
  await ev(`$('[data-pick-variant="其余车型"]').click()`);
  await page.waitFor(`document.querySelectorAll('#addFunctionsList .function-pick-group.down input').length === 1`);
  assert.deepEqual((await picks()).rows, [[`${common}::Ctrl`, true]]);
  await ev(`$('#addFunctionsApply').click()`);
  await page.waitFor(`window.__cg.view.nodes.length === 2`);
  // 公共的一份打开的是公共文件的源码，沿用它的只有没有自己那一份的车型。
  const source = await ev(`return (await (await fetch('/api/definitions?id=' + encodeURIComponent('${common}::Ctrl'))).json())`);
  assert.deepEqual([source.file, source.line], [common, 2]);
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
      await u.click(result(d) + ' [data-open-definition]');
      const source = await u.br.waitFor("document.querySelector('#definitionPreview [aria-current] code')?.textContent");
      assert.equal(source, `void Ctrl(void) { Leaf${d}(); }`);
      assert.equal(await u.evaluate("document.querySelector('#definitionPreview strong').textContent"), `Ctrl · FS/${d}/ctrl.c:2`);
      assert.ok(await u.evaluate("canvasBar.getBoundingClientRect().bottom <= definitionPreview.getBoundingClientRect().top"), '画布工具栏不能盖住源码');
      assert.ok(await u.evaluate("(() => { const bar = document.getElementById('multiSelectBar'), hidden = bar.hidden; bar.hidden = false; try { const rect = bar.getBoundingClientRect(); return rect.height > 0 && rect.bottom <= definitionPreview.getBoundingClientRect().top; } finally { bar.hidden = hidden; } })()"), '多选操作和源码预览同时显示时不能重叠');
      await key('Escape', 'Escape', 27);
      await u.br.waitFor("document.getElementById('definitionPreview').hidden");
    };
    await u.type('#search', 'Ctrl');
    await u.br.waitFor("document.querySelectorAll('#results [data-open-definition$=\"::Ctrl\"]').length===2");
    await key('Enter', 'Enter', 13);
    await u.settle();
    assert.deepEqual(await ids(), ['main.c::oil_top']);
    assert.equal(await u.evaluate("document.querySelectorAll('#definitionList [data-pick-definition]').length"), 2);
    await u.click(`#definitionList [data-definition="${fn(first)}"] [data-pick-definition]`);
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
