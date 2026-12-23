// 从任何入口选了哪一份定义，画布上就是哪一份。先 281 后 363 与先 363 后 281 各走一遍，用真实的鼠标和键盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchServer } from '../scripts/lib/server.mjs';
import { launchCdp, resolveChromePath } from '../scripts/lib/cdp.mjs';
import { writeProject } from './fixtures/variant-project.js';
import { namesakes } from './fixtures/namesakes.js';

const J = JSON.stringify;

async function open(t, files, options = {}) {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return null; }
  const srv = await launchServer({ target: writeProject(files, t) });
  t.after(() => srv.close());
  if (options.before) await options.before(srv);
  const br = await launchCdp({ url: srv.baseUrl, width: 1500, height: 950 });
  t.after(() => br.close());
  await br.waitFor(`!!window.__cg?.view && !!document.querySelector('#tree .tn.file')`);
  const ev = code => br.evaluate(`(async()=>{const {state,cam}=await import('/lib/state.js');const {hooks}=await import('/lib/hooks.js');const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];${code}})()`);
  await ev(`window.__alerts=[]; window.alert=text=>__alerts.push(String(text));`);
  /** 等元素出现并停稳，确认点到的就是它，再用真实鼠标点。 */
  const click = async (expr, how = 'click') => {
    let last = null;
    await br.waitFor(`(async()=>{const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];const el=${expr};if(!el)return false;el.scrollIntoView({block:'center'});
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const r=el.getClientRects()[0]??el.getBoundingClientRect(),x=r.x+Math.min(40,r.width/2),y=r.y+r.height/2,at=document.elementFromPoint(x,y);
      window.__at=[x,y];return r.width>0&&(at===el||el.contains(at));})()`).catch((error) => { last = error; });
    if (last) throw new Error('点不到：' + expr);
    await br[how](...await ev('return window.__at'));
  };
  const key = (key, vk, modifiers) => br.pressKey({ key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key, vk, modifiers, ...(key === 'Enter' ? { text: '\r' } : {}) });
  const shown = () => ev(`return state.view.nodes.map(n=>n.id)`);
  const until = expr => br.waitFor(`(()=>{const {view}=window.__cg;return ${expr}})()`);
  const has = id => until(`view.nodes.some(n=>n.id===${J(id)})`);
  const start = async (ids = []) => {
    await key('Escape', 27);
    await ev(`$('#search').value=''; $('#search').dispatchEvent(new Event('input')); __alerts.length=0;
      await hooks.loadView(${J(ids)},{up:0,down:0,empty:${!ids.length},expansions:[],vars:[],hiddenVars:[]});`);
    // 上一次的结果清掉以后再输入，免得点到马上要被换掉的旧行。
    await br.waitFor(`!document.querySelector('#results li[data-id]')`);
  };
  const type = async (text) => { await click(`$('#search')`); await ev(`$('#search').select()`); await br.send('Input.insertText', { text }); await br.waitFor(`document.querySelectorAll('#results li[data-id]').length>0`); };
  const rows = () => br.waitFor(`document.querySelector('#definitionModal.show [data-definition]')&&[...document.querySelectorAll('#definitionList [data-definition]')].map(li=>[li.dataset.definition,li.querySelector('.definition-row').textContent.replace(/\\s+/g,' ').trim()])`);
  const choose = id => click(`$$('#definitionList [data-definition]').find(li=>li.dataset.definition===${J(id)})?.querySelector('[data-pick-definition]')`);
  const add = () => click(`$$('#ctxMenu.show button').find(b=>b.textContent.includes('直接加入当前图'))`);
  const title = () => br.waitFor(`document.querySelector('#ctxMenu.show .title')?.textContent`);
  const treeRow = async (id) => {
    const file = id.split('::')[0], row = `$$('#tree .tn.file').find(r=>r.dataset.path===${J(file)})`;
    if (await ev(`return ${row}.getAttribute('aria-expanded')==='false'`)) await click(row);
    return `$$('#tree .tn.fn').find(r=>r.dataset.fnid===${J(id)})`;
  };
  const relation = id => `$$('#edges [data-add-function]').find(b=>b.dataset.addFunction===${J(id)})`;
  /** 在画布上点中这个函数，详情、调用者、被调函数和源码都必须是它自己车型的。 */
  const verify = async (project, v) => {
    const id = project[v], other = v === 363 ? '281' : '363';
    const at = await ev(`(await import('/lib/camera.js')).stopCamAnim();const n=state.view.nodes.find(n=>n.id===${J(id)}),r=$('#cv').getBoundingClientRect();
      Object.assign(cam,{k:1,x:r.width/2-(n.x+n.w/2),y:r.height/2-(n.y+n.h/2)});(await import('/lib/render.js')).draw();return [r.x+r.width/2,r.y+r.height/2]`);
    await br.click(...at);
    const file = id.split('::')[0], line = v === 363 ? 5 : 8;
    await br.waitFor(`document.querySelector('#detail .detail-meta')?.textContent.startsWith(${J(`${file}:${line}`)})`);
    assert.equal(await ev('return state.selected'), id);
    const peers = await ev(`return $$('#edges [data-add-function]').map(b=>b.dataset.addFunction)`);
    assert.deepEqual(peers.filter(peer => peer.includes(other)), [], `${v} 的调用关系里没有 ${other}`);
    assert.ok(peers.includes(file + '::Shift_Calc') && peers.includes(`${file}::Only_${v}`), `${v} 的被调函数`);
    const chart = await (await fetch(srv.baseUrl + '/api/flowchart?id=' + encodeURIComponent(id))).json();
    assert.ok(J(chart.nodes).includes('g_gear = ' + v), `${v} 的流程图`);
    assert.deepEqual(await ev('return __alerts.splice(0)'), []);
  };
  return { srv, br, ev, click, key, shown, until, has, start, type, rows, choose, add, title, treeRow, relation, verify };
}

const orders = [[281, 363], [363, 281]];

// 认得出车型和路径里没有任何线索各一种；车型写在文件名里的走下一项。
for (const kind of ['directories', 'noHint']) test(`两个车型先后加入，互不顶替：${kind}`, async (t) => {
  const project = namesakes(kind), page = await open(t, project.files);
  if (!page) return;
  const { start, treeRow, click, add, title, has, shown, type, key, rows, choose, relation, ev, br, verify } = page;
  /** 每个入口都是「选中 v 这一份并加入」。 */
  const entries = {
    async 文件树(v) { await click(await treeRow(project[v])); assert.ok((await title()).includes(project[v].split('::')[0]), '菜单写明文件'); await add(); },
    async 搜索点击(v) { await type('Shift_Main'); await click(`$('#results li[data-id="${project[v]}"]')`); await add(); },
    async 搜索回车(v) {
      await type('Shift_Main');
      await key('Enter', 13);
      const offered = await rows();
      assert.deepEqual(offered.map(([id]) => id).sort(), [project[363], project[281]].sort());
      assert.equal(new Set(offered.map(([, text]) => text)).size, 2, '两行文字能区分');
      for (const [id, text] of offered) assert.ok(text.includes(id.split('::')[0] + ':'), text);
      // 打开时没有预先停在第一份上，只按回车不会加入任何东西。
      await key('Enter', 13);
      assert.ok(await ev(`return $('#definitionModal').classList.contains('show')`));
      for (let i = 0; i <= offered.findIndex(([id]) => id === project[v]); i++) await key('ArrowDown', 40);
      await key('Enter', 13);
      assert.ok((await title()).includes(project[v].split('::')[0]));
      await add();
    },
    async 被调函数(v) {
      await ev(`(await import('/lib/menu.js')).selectNode(${J(project.run)})`);
      await br.waitFor(`[...document.querySelectorAll('#edges [data-add-function]')].some(b=>b.dataset.addFunction===${J(project[v])})`);
      const texts = await ev(`return $$('#edges .edge-item').filter(e=>/Shift_Main/.test(e.textContent)).map(e=>e.textContent)`);
      assert.equal(new Set(texts).size, 2, '两行写明各自的路径');
      assert.match(await ev(`return $('#edges .call-group-heading.out').textContent`), /1/, '一处调用');
      await click(relation(project[v]));
      await add();
    },
    async 层级窗口(v) {
      await ev(`void (await import('/lib/expand.js')).previewAddition({ id: ${J(project.run)} }, { up: 0, down: 1 })`);
      const input = `$$('#addFunctionsList input').find(i=>i.dataset.functionId===${J(project[v])})`;
      const listed = `[...document.querySelectorAll('#addFunctionsList input')].some(i=>i.dataset.functionId===${J(project[v])})`;
      await br.waitFor(`${listed}||document.querySelector('#addFunctionsVariants .detail-meta')`);
      // 识别出车型、画布上又以另一个车型为主时先列那一个，窗口写明依据，点一下就换过来。
      if (!await ev(`return ${listed}`)) {
        assert.match(await ev(`return $('#addFunctionsVariants').textContent`), /画布上以它为主/);
        await click(`$('[data-pick-variant="${v}"]')`);
        await br.waitFor(listed);
      } else assert.equal(await ev(`return ${input}.checked`), false, '几份里不替用户预先勾选');
      if (!await ev(`return ${input}.checked`)) await click(input);
      await click(`$('#addFunctionsApply')`);
    },
    async 选中函数的其他同名定义(v) {
      const other = v === 363 ? 281 : 363;
      if (!(await shown()).includes(project[other])) await ev(`await hooks.addFunction(${J(project[other])})`);
      await ev(`(await import('/lib/menu.js')).selectNode(${J(project[other])})`);
      await click(`$('[data-node-namesakes]')`);
      await rows();
      await choose(project[v]);
      if (!(await shown()).includes(project[v])) await add();
    },
    async 手工添加(v) {
      await click(`$$('#tree .tn.file').find(r=>r.dataset.path==='common/run.c')`, 'rightClick');
      await click(`$$('#ctxMenu.show button').find(b=>b.textContent.includes('添加手工函数'))`);
      await click(`$('#manualNodeName')`);
      await br.send('Input.insertText', { text: 'Shift_Main' });
      await click(`$('#manualNodeKnown button')`);
      await rows();
      await choose(project[v]);
      await add();
    },
  };
  for (const [entry, run] of Object.entries(entries)) for (const [first, second] of orders) {
    await start([project.run]);
    await run(first);
    await has(project[first]);
    if (entry !== '选中函数的其他同名定义') assert.ok(!(await shown()).includes(project[second]), `${entry}：只加入 ${first}`);
    await run(second);
    await has(project[second]);
    assert.deepEqual((await shown()).filter(id => id.endsWith('::Shift_Main')).sort(), [project[363], project[281]].sort(), `${entry}：${first} 之后 ${second}`);
  }
  // 路径里没有线索时公共调用者两份都挂着，只核对说得清的两种放法。
  if (kind !== 'noHint') for (const v of [363, 281]) await verify(project, v);
  // 画布上两份各有自己的文字，连线各归各的定义。
  const labels = await ev(`const {nodeSubtitle}=await import('/lib/variant-text.js');return state.view.nodes.filter(n=>n.name==='Shift_Main').map(n=>nodeSubtitle(n))`);
  assert.equal(new Set(labels).size, 2, labels.join(' | '));
  assert.deepEqual((await ev(`return state.view.edges.filter(e=>e.from===${J(project.run)}).map(e=>e.to)`)).sort(), [project[363], project[281]].sort());
  // 名字唯一时回车只打开菜单：同一次按键不会顺带按下第一项「直接加入」。
  await start([project.run]);
  await type('Only_363');
  await key('Enter', 13);
  assert.match(await title(), /^Only_363 · /);
  await br.waitFor(`new Promise(done => setTimeout(() => done(true), 400))`);
  assert.deepEqual(await shown(), [project.run]);
  assert.match(await title(), /^Only_363 · /, '菜单仍开着');
});

test('书签、刷新、只看这个函数、撤销都带着完整 id', async (t) => {
  const project = namesakes('fileNames'), page = await open(t, project.files);
  if (!page) return;
  const { start, treeRow, click, add, has, shown, key, ev, br, until, verify } = page;
  for (const [first, second] of orders) {
    await start([project.run]);
    await click(await treeRow(project[first]));
    await add();
    await has(project[first]);
    const saved = await ev(`const {currentViewScope}=await import('/lib/state.js');return await (await fetch('/api/bookmarks',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'b${first}',...currentViewScope(),projectId:state.view.projectId})})).json()`);
    await click(await treeRow(project[second]));
    await add();
    await has(project[second]);
    await ev(`document.activeElement?.blur()`);
    await key('z', 90, 2);
    await until(`!view.nodes.some(n=>n.id===${J(project[second])})`);
    assert.ok((await shown()).includes(project[first]), '撤销只收回后加入的那一份');
    await start([project[second]]);
    await ev(`await hooks.applyBookmark(${J(saved.bookmark ?? saved)})`);
    assert.deepEqual((await shown()).filter(id => id.endsWith('::Shift_Main')), [project[first]], '书签');
    await br.waitFor(`fetch('/api/page').then(r=>r.json()).then(p=>JSON.stringify(p).includes(${J(project[first])}))`);
    await br.send('Page.reload');
    await br.waitFor(`!!window.__cg?.view && !!document.querySelector('#tree .tn.file')`);
    await ev(`window.__alerts=[]; window.alert=text=>__alerts.push(String(text));`);
    assert.deepEqual((await shown()).filter(id => id.endsWith('::Shift_Main')), [project[first]], '刷新');
    await click(await treeRow(project[second]));
    await click(`$$('#ctxMenu.show button').find(b=>b.textContent.includes('仅看此函数'))`);
    await until(`view.root===${J(project[second])}`);
    await verify(project, second);
  }
});

test('只有名字的入口：链接不到的调用、助手里的名字先问是哪一份，完整写法直接用它自己', async (t) => {
  const project = namesakes('statics');
  const page = await open(t, project.files, { before: async ({ baseUrl }) => {
    const post = (url, body) => fetch(baseUrl + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: J(body) });
    await post('/api/ai/config', { baseUrl: baseUrl + '/v1', model: 'fixture' });
    await post('/api/ai/chats', { activeId: 'names', threads: [{ id: 'names', messages: [
      { role: 'assistant', text: '先看 `Shift_Main`，再看 `' + project[363] + '`' }] }] });
  } });
  if (!page) return;
  const { start, click, key, rows, choose, add, title, has, shown, ev, relation, br, verify } = page;
  for (const [first, second] of orders) {
    await start([project.run]);
    for (const v of [first, second]) {
      await ev(`(await import('/lib/menu.js')).selectNode(${J(project.run)})`);
      await click(relation('ext::Shift_Main'));
      assert.equal((await rows()).length, 2);
      await choose(project[v]);
      assert.ok((await title()).includes(project[v].split('::')[0]));
      await add();
      await has(project[v]);
    }
  }
  await verify(project, 363);
  // 层级窗口同样说明有这处调用，并让用户指明。
  await start([project.run]);
  await ev(`void (await import('/lib/expand.js')).previewAddition({ id: ${J(project.run)} }, { up: 0, down: 1 })`);
  await click(`$('#addFunctionsList [data-pick-name="Shift_Main"]')`);
  await rows();
  await choose(project[363]);
  await has(project[363]);
  assert.ok(!(await shown()).includes(project[281]));
  // 选择之前可以先看源码。
  await ev(`void (await import('/lib/definitions.js')).chooseDefinition('Shift_Main',{pick(){}})`);
  await rows();
  await click(`$$('#definitionList [data-definition]').find(li=>li.dataset.definition===${J(project[281])}).querySelector('[data-definition-source]')`);
  assert.match(await br.waitFor(`document.querySelector('#definitionList pre:not([hidden]) span[data-line="8"]')&&document.querySelector('#definitionList pre:not([hidden])').textContent`), /g_gear = 281/);

  await key('Escape', 27);
  const link = async (sym) => {
    if (!await ev(`return $('#aiDrawer').classList.contains('show')`)) await click(`$('#aiBtn')`);
    await ev(`(await import('/lib/menu.js')).selectNode(null);`);
    await click(`$('#aiMessages [data-ai-sym=${J(sym)}]')`);
  };
  /** 助手里点名字打开的函数卡：选定以后写着它的文件。 */
  const cardPlace = () => br.waitFor(`document.querySelector('.card .cmeta .pth')?.textContent`);
  await start([project[281], project[363]]);
  await link('Shift_Main');
  const offered = await br.waitFor(`(()=>{const ids=[...document.querySelectorAll('.card .pickl [data-id]')].map(b=>b.dataset.id);return ids.length&&ids})()`);
  assert.deepEqual(offered.sort(), [project[281], project[363]].sort(), '画布上有两份时也不取第一份');
  assert.equal(await ev(`return $$('.card .cc, .card [aria-pressed=true]').length`), 0, '没选之前不给出哪一份的源码');
  await click(`$$('.card .pickl [data-id]').find(b=>b.dataset.id===${J(project[363])})`);
  assert.ok((await cardPlace()).includes('363/app/shift.c'));
  await br.waitFor(`String(window.__cg.aiOverlay?.nodeIds)===${J(project[363])}`);
  await key('Escape', 27);
  await start([project[281]]);
  await link(project[363]);
  assert.ok((await cardPlace()).includes('363/app/shift.c'), '不在画布上的完整写法不会退回按名字搜索');
  await click(`$('.card [data-card=add]')`);
  await has(project[363]);
  assert.ok((await shown()).includes(project[281]));
});

test('被挡住的函数要说明原因并给出路：移出过、仅看已加入、构建配置之外', async (t) => {
  const project = namesakes('directories');
  project.files.set('Makefile', 'CC = gcc\nCFLAGS = -Icommon\nSOURCES = 281/app/shift.c 281/app/gear.c common/run.c\ntcu:\n\t$(CC) $(CFLAGS) -c $(SOURCES)\n');
  const page = await open(t, project.files);
  if (!page) return;
  const { srv, start, treeRow, click, has, type, ev, br, key } = page;
  await start([project.run, project[363]]);
  await ev(`const {api}=await import('/lib/api.js');await api.del({nodes:[${J(project[363])}],projectId:state.view.projectId});await hooks.reloadKeepCam();`);
  await click(await treeRow(project[363]));
  await click(`$$('#ctxMenu.show button').find(b=>b.textContent.includes('挑选它的上下游'))`);
  await br.waitFor(`document.querySelector('.function-pick-target input:checked')`);
  assert.match(await ev(`return $('.function-pick-target').textContent`), /之前移出过/);
  await click(`$('#addFunctionsApply')`);
  await has(project[363]);

  await start([project[281]]);
  await click(`$('#shownFunctions')`);
  await type('Shift_Main');
  await click(`$('[data-search-all]')`);
  await br.waitFor(`!!document.querySelector('#results li[data-id="${project[363]}"]')`);

  const post = async (url, body) => (await fetch(srv.baseUrl + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: J(body) })).json();
  const { profiles } = await (await fetch(srv.baseUrl + '/api/build-configs')).json();
  assert.equal((await post('/api/build-configs', { profileId: profiles.find(p => p.activeFileCount === 3).id })).ok, true);
  await br.send('Page.reload');
  await br.waitFor(`document.querySelector('#tree .tree-outside')?.textContent.includes('363/app/shift.c')`);
  await type('Shift_Main');
  await click(`$('[data-search-outside]')`);
  await br.waitFor(`document.querySelector('#results [data-outside]')?.textContent.includes('363/app/shift.c:5')`);
  await click(`$('#results [data-open-build-config]')`);
  await br.waitFor(`document.getElementById('buildConfigModal').classList.contains('show')`);
  await key('Escape', 27);
});

test('手快或网络慢时，生效的仍是最后一次选的那一份', async (t) => {
  const project = namesakes('directories'), page = await open(t, project.files);
  if (!page) return;
  const { start, treeRow, click, type, key, rows, title, add, has, shown, ev, br } = page;
  const insert = async (text) => { await ev(`$('#search').focus(); $('#search').select()`); await br.send('Input.insertText', { text }); };
  // 结果还没跟上就按回车：作用在框里的词上，不是上一次的结果。
  for (const [before, now] of [['Only_363', 'Only_281'], ['Shift_Main', 'Only_363']]) {
    await start([project.run]);
    await type(before);
    await insert(now);
    await key('Enter', 13);
    assert.ok((await title()).startsWith(now), `${before} → ${now}：${await title()}`);
    await key('Escape', 27);
  }
  // 先点的名字回答得慢，不能顶掉后点的那一个。
  await start([project.run]);
  await ev(`const {api}=await import('/lib/api.js'), ask=api.definitions; let slow=true; api.definitions=async name=>{ const answer=await ask(name); if(name==='Only_363'&&slow){ slow=false; await new Promise(r=>setTimeout(r,700)); window.__late=true; } return answer; };
    const {openNamedFunction}=await import('/lib/panels.js'); void openNamedFunction('Only_363',$('#search')); void openNamedFunction('Only_281',$('#search'));`);
  assert.match(await title(), /^Only_281/);
  await br.waitFor('window.__late === true');
  assert.match(await title(), /^Only_281/, '晚到的回答不算数');
  await key('Escape', 27);
  // 上一个还在排版就加下一个：两个都到，先后次序都一样。
  for (const [first, second] of orders) {
    await start([project.run]);
    await ev(`const {api}=await import('/lib/api.js'); api.__view??=api.view; api.view=async(...args)=>{ const view=await api.__view(...args); await new Promise(r=>setTimeout(r,500)); return view; };`);
    const buttons = [await treeRow(project[first]), await treeRow(project[second])];
    for (const row of buttons) { await click(row); await add(); }
    await has(project[first]);
    await has(project[second]);
    assert.deepEqual(await ev('return __alerts.splice(0)'), []);
    await ev(`const {api}=await import('/lib/api.js'); api.view=api.__view;`);
  }
  // 「仅看已加入」时回车同样不替用户挑；双击一份定义，菜单仍然开着。
  await start([project.run, project[363], project[281]]);
  await click(`$('#shownFunctions')`);
  await type('Shift_Main');
  await key('Enter', 13);
  assert.equal((await rows()).length, 2);
  await key('Escape', 27);
  await click(`$('#shownFunctions')`);
  await start([project.run]);
  await type('Shift_Main');
  await key('Enter', 13);
  await rows();
  const at = await ev(`const r=$$('#definitionList [data-definition]').find(li=>li.dataset.definition===${J(project[363])}).querySelector('[data-pick-definition]').getBoundingClientRect(); return [r.x+60,r.y+r.height/2]`);
  for (const clickCount of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await br.send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount });
  assert.ok((await title()).includes(project[363].split('::')[0]));
  await add();
  await has(project[363]);
  assert.ok(!(await shown()).includes(project[281]));
});

test('还没指明的名字、挪走了文件的函数，留到用户选定或放弃为止', async (t) => {
  const fs = await import('node:fs'), path = await import('node:path');
  const project = namesakes('noHint'), page = await open(t, project.files);
  if (!page) return;
  const { srv, click, rows, choose, has, shown, ev, br } = page;
  const label = () => ev(`return $('#ambiguousName').hidden ? '' : $('#ambiguousName').textContent`);
  const reload = async () => { await br.send('Page.reload'); await br.waitFor(`!!window.__cg?.view && !!document.querySelector('#tree .tn.file')`); await ev(`window.__alerts=[]; window.alert=text=>__alerts.push(String(text));`); };
  await ev(`await hooks.loadView([${J(project.run)}],{up:0,down:0,expansions:[{root:'ext::Shift_Main',up:0,down:0}],vars:[],hiddenVars:[]})`);
  assert.match(await label(), /Shift_Main/);
  await reload();
  assert.match(await label(), /指明是哪一个 Shift_Main/, '重新打开以后仍在');
  await click(`$('#ambiguousName')`);
  await rows();
  await choose(project[363]);
  await has(project[363]);
  assert.equal(await label(), '');
  await reload();
  assert.equal(await label(), '', '选定以后不再提示');

  // 文件挪了地方：说明原来在哪里，仍从同名定义里选。
  const { path: dir } = await (await fetch(srv.baseUrl + '/api/project')).json();
  fs.mkdirSync(path.join(dir, 'veh'), { recursive: true });
  fs.renameSync(path.join(dir, 'new'), path.join(dir, 'veh/new'));
  await fetch(srv.baseUrl + '/api/switch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: J({ path: dir }) });
  await reload();
  assert.match(await label(), /原来的 Shift_Main 找不到了/);
  assert.match(await ev(`return $('#ambiguousName').title`), /new\/ctl\.c/);
  assert.ok(!(await shown()).includes(project[281]), '不拿另一份顶上');
  await click(`$('#ambiguousName')`);
  await rows();
  await choose('veh/' + project[363]);
  await has('veh/' + project[363]);
  await ev(`await hooks.loadView([${J(project.run)}],{up:0,down:0,expansions:[{root:'ext::Shift_Main',up:0,down:0}],vars:[],hiddenVars:[]})`);
  await click(`$('#ambiguousDismiss')`);
  assert.equal(await label(), '');
  await reload();
  assert.equal(await label(), '', '放弃以后不再提示');
});
