import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { eventPage } from './fixtures/ai-page.js';
import { shiftId, taskId, threeVehicles, VEHICLES } from './fixtures/ai-tool-bench.js';

const X = shiftId('x223'), FILE = 'vehicle/x223/app/shift.c', BAD = '<img src=x onerror=alert(1)>';
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
const said = (text, more = {}) => ({ role: 'assistant', text, completed: true, ...more });
const asked = { role: 'user', text: '这是什么', sentContext: [{ kind: 'node', id: X, name: 'Shift_Calc', icon: 'fn' }] };
const files = () => ({ ...threeVehicles(), 'common/long.c': Array.from({ length: 900 }, (_, i) => `int g_Long${i};`).join('\n') + '\n',
  'common/tab.c': 'static void Tab_A(void) {}\nstatic void Tab_B(void) {}\nstatic void (* const s_Tab[2])(void) = { Tab_A, Tab_B };\nvoid Task_5ms(int i)\n{\n    s_Tab[i]();\n}\nvoid Tab_Direct(void)\n{\n    Tab_A();\n}\nstatic void (*s_Hook)(void);\nvoid Tab_Hook(void)\n{\n    (*s_Hook)();\n    Tab_A();\n}\n' });
const sym = (name, i = 0) => `[...document.querySelectorAll('.ai-msg-text .sym')].filter(el => el.dataset.name === '${name}')[${i}]`;
const win = "document.querySelector('.low-win')";

test('点名字打开卡片：是哪一个、周期、关系和数目、源码；换一款整张换过去；卡片里能加到画布和带入', async t => {
  const page = await eventPage(t, { files: files(), threads: [{ id: 'one', title: '一', updatedAt: 1, messages: [asked, said(`\`${X}\` 里算比例，写 \`g_Ratio\`，读 \`g_Slip\`。`)] }] });
  if (!page) return;
  const { browser, ev } = page, esc = () => browser.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  await browser.waitFor(`Boolean(${sym('Shift_Calc')})`);
  await ev(`${sym('Shift_Calc')}.focus(); ${sym('Shift_Calc')}.click()`);
  await browser.waitFor("document.querySelectorAll('.card .rel .num').length === 3 && document.querySelector('.card .cl')");
  const card = () => ev("(el => ({ pick: [...el.querySelectorAll('.vs .vb1')].map(b => b.textContent + (b.ariaPressed === 'true' ? '*' : '') + (b.querySelector('.mk.on') ? '+' : '')), name: el.querySelector('.ful').textContent, meta: el.querySelector('.cmeta').innerText.split('\\n').filter(Boolean), rel: [...el.querySelectorAll('.rel > *')].map(r => r.textContent), code: el.querySelector('.cc .cl span')?.textContent, acts: [...el.querySelectorAll('.acts button')].map(b => b.dataset.card || 'copy') }))(document.querySelector('.card'))");
  assert.deepEqual(await card(), { pick: ['x222', 'x223*+', 'x251'], name: 'Shift_Calc()', meta: [FILE + ':4', '10 ms', '在画布上'], rel: ['谁调用了它1', '它调用了谁1', '读写哪些数据3'], code: 'int Shift_Calc(int gear)', acts: ['mark', 'attach', 'source', 'copy'] });
  assert.deepEqual(await ev('__cg.aiOverlay.nodeIds'), [X], '在画布上的同时标出来');
  await ev("document.querySelectorAll('.card .vs .vb1')[2].click()");
  await browser.waitFor("document.querySelectorAll('.card .rel .num').length === 3");
  const other = await card();
  assert.deepEqual([other.pick, other.meta, other.acts], [['x222', 'x223+', 'x251*'], ['vehicle/x251/app/shift.c:4', '10 ms', '不在画布上'], ['add', 'attach', 'source', 'copy']]);
  await ev("document.querySelector('.card [data-card=add]').click()");
  await browser.waitFor(`__cg.view.nodes.some(node => node.id === ${JSON.stringify(shiftId('x251'))}) && document.querySelector('.card [data-card=mark]')`);
  assert.deepEqual(await ev('__cg.aiOverlay.nodeIds'), [shiftId('x251')]);
  await ev("document.querySelector('.card [data-card=attach]').click()");
  assert.deepEqual(await ev("[document.querySelectorAll('.card').length, document.querySelector('.ai-pinned-chip').textContent, document.activeElement.id]"), [0, 'x251Shift_Calc()', 'aiPromptInput']);

  // 变量：谁写谁读。
  await browser.waitFor(`Boolean(${sym('g_Slip')})`);
  await ev(`${sym('g_Slip')}.click()`);
  await browser.waitFor("document.querySelectorAll('.card .acc .vr').length === 4");
  assert.deepEqual(await ev("[...document.querySelectorAll('.card .acc .vr')].map(row => [...row.children].map(el => el.textContent).join(' '))"), ['写 Input_Update() signals.c:5', ...VEHICLES.map(v => `读 ${v}Shift_Calc() shift.c:6`)]);
  await esc();
  assert.equal(await ev(`document.activeElement === ${sym('g_Slip')}`), true);
});

test('清单窗口：候选单独在最前，不知道是谁的调用写在上面；能搜能分组；打开源码再退回还在原处；关掉回到原文', async t => {
  const names = ['common/tab.c::Tab_A', 'common/tab.c::Task_5ms', 'common/lib.c::Lib_Sat'];
  const page = await eventPage(t, { files: files(), threads: [{ id: 'one', title: '一', updatedAt: 1, messages: [{ role: 'user', text: '看看' }, said(names.map(id => `\`${id}\``).join('，') + '。\n\n' + '说明一段。\n\n'.repeat(30))] }] });
  if (!page) return;
  const { browser, ev } = page, esc = () => browser.pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
  const open = async (name, kind) => {
    await ev(`${sym(name)}.focus(); ${sym(name)}.click()`);
    await browser.waitFor(`Boolean(document.querySelector('.card [data-rel=${kind}]'))`);
    await ev(`document.querySelector('.card [data-rel=${kind}]').click()`);
    await browser.waitFor("Boolean(document.querySelector('#aiListWin .cnt').textContent)");
  };
  const rows = () => ev("[...document.querySelectorAll('#aiListWin .lst > *')].map(el => el.matches('.lg') ? '# ' + el.textContent : [...el.querySelectorAll('.tag, .nm, .via, .f, .pd')].map(part => part.textContent).filter(Boolean).join(' '))");
  const choose = (i, value) => ev(`(s => { s.value = '${value}'; s.dispatchEvent(new Event('change')); })(document.querySelectorAll('#aiListWin select')[${i}])`);
  await browser.waitFor(`Boolean(${sym('Tab_A')})`);
  await open('Tab_A', 'callers');
  assert.deepEqual([await ev("document.querySelector('#aiListWin .swh b').textContent"), await ev("document.querySelector('#aiListWin .cnt').textContent"), await rows()], ['谁调用了 Tab_A()', '3 个', ['# 只是候选，运行时才定1', 'Task_5ms() s_Tab[i] tab.c:6 5 ms', '# 共用2', 'Tab_Direct() tab.c:10 –', 'Tab_Hook() tab.c:16 –']]);
  assert.equal(await ev('document.activeElement.type'), 'search');
  await choose(0, 'none');
  assert.equal((await rows())[0], '# 只是候选，运行时才定1', '怎样分组都在最前');

  await ev("(s => { s.focus(); s.value = 'tab hook'; s.dispatchEvent(new Event('input')); s.id = 'same'; })(document.querySelector('#aiListWin input'))");
  assert.deepEqual([await rows(), await ev("[document.querySelector('#aiListWin .cnt').textContent, document.activeElement.id]")], [['Tab_Hook() tab.c:16 –'], ['1 / 3 个', 'same']], '输入框没有重建');
  await ev("document.querySelector('#aiListWin .src').click()");
  await browser.waitFor("document.querySelector('#aiSourceWin .cl.on')");
  assert.equal(await ev("document.querySelector('#aiSourceWin .cl.on').textContent"), '16    Tab_A();');
  await esc();
  assert.deepEqual([await rows(), await ev("document.querySelector('#aiListWin input').value")], [['Tab_Hook() tab.c:16 –'], 'tab hook']);
  // 从清单里点名字还是那张卡片。
  await ev("document.querySelector('#aiListWin .sym').click()");
  assert.equal(await ev("document.querySelector('.card .ful').textContent"), 'Tab_Hook()');
  await browser.waitFor("Boolean(document.querySelector('.card [data-rel=callees]'))");
  await ev("document.querySelector('.card [data-rel=callees]').click()");
  await browser.waitFor("/另有 1 处调用不知道是谁/.test(document.querySelector('#aiListWin .swn')?.textContent)");
  assert.match(await ev("document.querySelector('#aiListWin .swn').textContent"), /tab\.c:15 \(\*s_Hook\)$/);
  await esc();
  await esc();
  assert.deepEqual(await ev(`[${win}, document.activeElement === ${sym('Tab_A')}, aiMessages.scrollTop]`), [null, true, 0]);

  await open('Lib_Sat', 'callers');
  assert.deepEqual(await rows(), VEHICLES.flatMap(v => [`# ${v}1`, 'Shift_Calc() shift.c:7 10 ms']));
  await ev("document.querySelector('#aiListWin .lg').click()");
  assert.equal((await rows()).length, 5, '一组收起来');
  await ev("document.querySelector('#aiListWin [data-keep=big]').focus(); document.querySelector('#aiListWin [data-keep=big]').click()");
  assert.equal(await ev("document.activeElement.dataset.keep + aiMessages.clientHeight"), 'big0');
  await esc();
  assert.ok(await ev('aiMessages.clientHeight > 300'));
});

test('回答里的长表格和清单在窗口里列全，按列排序，不改对话；内容不当成标记', async t => {
  const table = `按文件\n\n### 各文件\n\n| 文件 | 数量 |\n|---|--:|\n${Array.from({ length: 12 }, (_, i) => `| \`vehicle/x22${i % 2 + 2}/app/shift.c:${i + 1}\` | ${(i * 7) % 12} |`).join('\n')}\n\n| 名 |\n|---|\n${Array.from({ length: 9 }, (_, i) => `| ${i} ${BAD} |`).join('\n')}`;
  const list = Array.from({ length: 10 }, (_, i) => `- \`common/marks.c:${i + 1}\` 第 ${i} 处`).join('\n');
  const page = await eventPage(t, { threads: [{ id: 'one', title: '一', updatedAt: 1, messages: [{ role: 'user', text: '看看' }, said(`${table}\n\n${list}`)] }] });
  if (!page) return;
  const { browser, ev, settled } = page;
  await browser.waitFor("document.querySelectorAll('.ai-msg-text .all').length === 3");
  await settled();
  const height = await ev('aiMessages.scrollHeight');
  await ev("document.querySelectorAll('.ai-msg-text .all')[0].click()");
  const cells = n => ev(`[...document.querySelectorAll('#aiListWin tbody tr')].map(tr => tr.children[${n}]?.textContent).filter(Boolean)`);
  assert.deepEqual([await ev("[document.querySelector('#aiListWin .swh b').textContent, document.querySelector('#aiListWin .cnt').textContent]"), (await cells(1)).length], [['各文件', '12 行'], 12]);
  assert.ok(await ev('aiMessages.scrollHeight') <= height, '对话没有变长');
  await ev("document.querySelectorAll('#aiListWin th button')[1].click()");
  assert.deepEqual((await cells(1)).slice(0, 4), ['0', '1', '2', '3']);
  await ev("document.querySelectorAll('#aiListWin th button')[1].click()");
  assert.deepEqual([(await cells(1))[0], await ev("[document.querySelectorAll('#aiListWin th')[1].ariaSort, document.activeElement.textContent]")], ['11', ['descending', '数量']]);
  await ev("(s => { s.value = 'tag'; s.dispatchEvent(new Event('change')); })(document.querySelector('#aiListWin select'))");
  assert.deepEqual(await ev("[...document.querySelectorAll('#aiListWin .lg')].map(el => el.textContent)"), ['x2226', 'x2236']);
  await ev("document.querySelectorAll('.ai-msg-text .all')[1].click()");
  assert.deepEqual([(await cells(0)).length, (await cells(0))[8], await ev("document.querySelectorAll('.low-win img').length")], [9, `8 ${BAD}`, 0]);
  await ev("document.querySelectorAll('.ai-msg-text .all')[2].click()");
  assert.deepEqual(await ev("[document.querySelector('#aiListWin .cnt').textContent, document.querySelectorAll('#aiListWin .lr .src').length, document.querySelectorAll('.ai-msg-text li').length]"), ['10 项', 10, 11]);
});

test('源码窗口：长文件往两头滚接着取，行不跳；引用的几行、别的车型、改动前后；读过之后又改了写明是哪一行', async t => {
  const evidence = [{ file: FILE, startLine: 4, endLine: 8, source: 'int Shift_Calc(int gear)\n{\n    g_Ratio = g_Slip + gear + 3;\n    return Lib_Sat(g_Ratio);\n}' }];
  const page = await eventPage(t, { files: files(), prepare: (root) => {
    git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
    const file = path.join(root, FILE);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('g_Slip + gear + 1;', 'g_Slip + gear + 7;'));
  }, threads: [{ id: 'one', title: '一', updatedAt: 1, messages: [asked, said(`见 \`${FILE}:6\` 和 \`${FILE}:7\`，整个文件 \`${FILE}\`，还有 \`common/long.c:450\`。`, { evidence, readComplete: true })] }] });
  if (!page) return;
  const { browser, ev } = page, src = i => `document.querySelectorAll('.ai-msg-text .src')[${i}]`;
  await browser.waitFor(`Boolean(${src(3)})`);
  // 一两行就地展开，再放大到窗口。
  await ev(`${src(0)}.click()`);
  await browser.waitFor("document.querySelector('.ex .cl.on')");
  await ev("[...document.querySelectorAll('.ex .exh .ib')].at(-2).click()");
  await browser.waitFor("document.querySelector('#aiSourceWin .cl.on')");
  const code = () => ev("[...document.querySelectorAll('#aiSourceWin .cl:is(.del, .ins, .on)')].map(el => el.className + ' ' + el.textContent.trim())");
  assert.deepEqual([await ev("document.querySelectorAll('.ex').length"), await code()], [0, ['cl del 6    g_Ratio = g_Slip + gear + 1;', 'cl ins on 6    g_Ratio = g_Slip + gear + 7;']]);
  assert.match(await ev("document.querySelector('#aiSourceWin .swn.warn').textContent"), /第 6 行和当时不同/);
  const segments = () => ev("[...document.querySelectorAll('#aiSourceWin .seg')].map(seg => [...seg.children].map(b => b.textContent + (b.ariaPressed === 'true' ? '*' : '')).join(' '))");
  assert.deepEqual(await segments(), ['6* 7', '当时 改动前 现在 差异*']);
  await ev("document.querySelector('#aiSourceWin [data-seg=was]').click()");
  await browser.waitFor("/gear \\+ 1;/.test(document.querySelector('#aiSourceWin .cl.on')?.textContent)");
  await ev("document.querySelector('#aiSourceWin [data-seg=then]').click()");
  assert.match(await ev("document.querySelector('#aiSourceWin .cl.on').textContent"), /gear \+ 3;/);
  await ev("document.querySelector('#aiSourceWin [data-seg=\"7\"]').click()");
  await browser.waitFor("/return Lib_Sat/.test(document.querySelector('#aiSourceWin .cl.on')?.textContent)");

  // 换成另一款车、逐行对照。
  await ev("document.querySelector('#aiSourceWin [aria-haspopup=menu]').click()");
  assert.deepEqual(await ev("[...document.querySelectorAll('.pop .mi')].map(el => el.textContent)"), ['x222', 'x251', 'x223 ↔ x222', 'x223 ↔ x251']);
  await ev("document.querySelectorAll('.pop .mi')[3].click()");
  await browser.waitFor("document.querySelector('.cmp .da')");
  assert.deepEqual(await ev("[document.querySelector('.low-win .cnt').textContent, ...[...document.querySelectorAll('.cmp :is(.da, .db)')].map(el => el.className + ' ' + el.textContent.trim())]"), ['1 行不同', 'dl da x2236    g_Ratio = g_Slip + gear + 7;', 'dl db x2516    g_Ratio = g_Slip + gear + 2;']);
  await ev("document.querySelector('.low-win .ib').click()");
  assert.equal(await ev("document.querySelector('.low-win .p').textContent"), 'x223shift.c:7');

  // 900 行的文件：先取一段，滚到哪里取到哪里，眼前的行不动。
  await ev(`${src(3)}.click()`);
  await ev("[...document.querySelectorAll('.ex .exh .ib')].at(-2)?.click()");
  await browser.waitFor("document.querySelector('#aiSourceWin .cl.on')?.textContent.startsWith('450')", { timeoutMs: 5000 }).catch(async () => { await browser.waitFor("document.querySelector('.ex .cl.on')"); await ev("[...document.querySelectorAll('.ex .exh .ib')].at(-2).click()"); await browser.waitFor("document.querySelector('#aiSourceWin .cl.on')?.textContent.startsWith('450')"); });
  const count = "document.querySelectorAll('#aiSourceWin .cl').length";
  assert.ok(await ev(count) < 420);
  const jump = await ev(`(async () => { const box = document.querySelector('#aiSourceWin .swc'), mark = [...box.querySelectorAll('.cl')].find(el => el.firstChild.textContent === '360'), n = box.children.length; box.scrollTop = mark.offsetTop - 20; await new Promise(resolve => requestAnimationFrame(resolve)); const y = mark.getBoundingClientRect().top; for (let i = 0; i < 60 && box.children.length === n; i++) await new Promise(resolve => setTimeout(resolve, 50)); return [box.children.length > n, Math.abs(mark.getBoundingClientRect().top - y) < 2]; })()`);
  assert.deepEqual(jump, [true, true]);
  for (let i = 0; i < 12 && await ev(count) < 900; i++) await ev("(async () => { const box = document.querySelector('#aiSourceWin .swc'); box.scrollTop = box.scrollTop < 700 ? 0 : 0; await new Promise(resolve => setTimeout(resolve, 150)); box.scrollTop = 1e7; await new Promise(resolve => setTimeout(resolve, 250)); })()");
  assert.deepEqual(await ev("(rows => [rows.length, rows.every((el, i) => el.firstChild.textContent === String(i + 1))])([...document.querySelectorAll('#aiSourceWin .cl')])"), [900, true]);
});

test('窗口和卡片在 320 到 1024 px、三种语言下不溢出；矮窗口里也打得开', async t => {
  const page = await eventPage(t, { files: files(), threads: [{ id: 'one', title: '一', updatedAt: 1, messages: [{ role: 'user', text: '看看' }, said(`\`common/lib.c::Lib_Sat\` 见 \`${FILE}:6\`，三款都有 \`Shift_Main\`。`)] }] });
  if (!page) return;
  const { browser, ev, size } = page;
  await browser.waitFor(`Boolean(${sym('Lib_Sat')})`);
  const spill = root => ev(`(root => { const r = root.getBoundingClientRect(); return [...root.querySelectorAll('button, input, .ful, .cmeta > *, .swn')].filter(el => el.getClientRects().length && !el.closest('.cc, .swc')).filter(el => { const b = el.getBoundingClientRect(); return b.right > r.right + 1 || b.left < r.left - 1; }).map(el => el.textContent.slice(0, 30)); })(${root})`);
  for (const [width, height, lang] of [[1400, 900, 'zh-CN'], [1024, 700, 'ja'], [390, 844, 'en'], [320, 640, 'ja'], [320, 360, 'en']]) {
    await size(width, height);
    await ev(`import('/i18n.js').then(m => m.setLang('${lang}'))`);
    await ev(`${sym('Lib_Sat')}.click()`);
    await browser.waitFor("document.querySelectorAll('.card .rel .num').length === 1 && document.querySelector('.card .cl')");
    const at = `${width}×${height} ${lang}`;
    assert.deepEqual(await spill("document.querySelector('.card')"), [], at);
    const seen = await ev("(b => { const el = document.querySelector('.card [data-card]'); el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })()");
    assert.equal(seen, true, at);
    await ev("document.querySelector('.card [data-rel=callers]').click()");
    await browser.waitFor("document.querySelectorAll('#aiListWin .lr').length === 3");
    assert.deepEqual([await spill(win), await ev(`${win}.scrollWidth <= ${win}.clientWidth + 1`)], [[], true], at);
    await ev("document.querySelector('#aiListWin .src').click()");
    await browser.waitFor("document.querySelector('#aiSourceWin .cl.on')");
    assert.deepEqual(await spill(win), [], at);
    await ev("[...document.querySelectorAll('.low-win .swh .ib')].at(-1).click()");
  }
});
