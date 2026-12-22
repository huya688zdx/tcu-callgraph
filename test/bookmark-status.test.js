/** 工具栏和面板要说清：画布现在是什么状态、保存会写进哪里、改了什么。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fn, openWorkspace } from './fixtures/workspace.js';

const panelText = (u) => u.evaluate("document.getElementById('bookmarkSummary').innerText.replace(/\\s+/g, ' ')");

test('工具栏按状态说明画布归属和保存去向，三种语言一致', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  assert.equal(await u.toolbar(), '🔖 未命名画布 | 另存为…');
  await u.open('换挡');
  assert.equal(await u.toolbar(), '🔖 换挡 · 已保存');
  await u.save();
  assert.match(await u.toast(), /「换挡」没有需要保存的改动/);
  assert.equal((await ws.marks()).换挡, 'r1 shift_top /  / file', '没有改动时不产生新版本');

  await u.add('diag_clear');
  await u.group('period');
  assert.equal(await u.toolbar(), '🔖 换挡 · 未保存 | 更新「换挡」 | 放弃改动');
  assert.equal(await u.evaluate("document.getElementById('bookmarkQuickSave').title"),
    '把画布存进「换挡」：+1 个函数（diag_clear），分组→周期泳道（Ctrl+S）');
  await u.panel();
  assert.match(await panelText(u), /换挡 · 未保存 改动：\+1 个函数（diag_clear），分组→周期泳道/);
  assert.match(await u.evaluate("document.getElementById('bookmarkModal').innerText"), /拖动的位置不保存/);
  for (const [lang, toolbar, change] of [
    ['ja', '🔖 换挡 · 未保存 | 「换挡」を更新 | 変更を破棄', /変更：関数 \+1（diag_clear）、グループ→周期レーン/],
    ['en', '🔖 换挡 · unsaved | Update “换挡” | Discard changes', /Changes: functions \+1 \(diag_clear\), grouping → Period lanes/],
  ]) {
    await u.evaluate(`import('/i18n.js').then((m) => m.setLang('${lang}'))`);
    await u.settle();
    assert.equal(await u.toolbar(), toolbar);
    assert.match(await panelText(u), change);
  }
  await u.evaluate("import('/i18n.js').then((m) => m.setLang('zh-CN'))");
  await u.closePanel();

  await u.click('#clearCanvas');
  assert.equal(await u.toolbar(), '🔖 书签');
  await u.save();
  assert.match(await u.toast(), /画布是空的/);
  assert.equal((await ws.scopes()).换挡, 'shift_top /  / file');
});

test('回看时显示历史快照而不是未保存的书签，写操作看得出不可用并说明原因', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.review((await ws.events()).find((e) => e.ctx?.bookmarkName === '油压').id);
  assert.equal(await u.toolbar(), '🔖 历史快照（只读）');
  const hint = await u.evaluate("document.getElementById('reviewBar').innerText");
  assert.match(hint, /整个工程的标注、标签和隐藏项/);
  assert.match(hint, /画布将归书签「油压」/);
  await u.save();
  assert.ok(await u.evaluate("document.getElementById('reviewBar').classList.contains('blocked')"), 'Ctrl+S 要有反馈');

  await u.panel();
  assert.match(await panelText(u), /历史快照（只读） 正在回看历史，只读/);
  const controls = await u.evaluate(`[...document.querySelectorAll('#bookmarkModal button:not(.modal-close), #bookmarkModal input')].map((el) => {
    const css = getComputedStyle(el);
    return { id: el.id || el.className || el.textContent, ok: el.disabled && Number(css.opacity) < 1 && css.cursor === 'default' };
  })`);
  assert.ok(controls.length > 8);
  assert.deepEqual(controls.filter((c) => !c.ok), []);
  await u.closePanel();
  // 横幅说的归属跟着书签的现状走
  const barSays = (text) => u.br.waitFor(`document.getElementById('reviewBar').innerText.includes(${JSON.stringify(text)})`);
  await ws.post('/api/bookmarks/rename', { id: ws.油压.id, name: '油压-新名' });
  await barSays('画布将归书签「油压-新名」');
  await ws.post('/api/bookmarks/delete', { id: ws.油压.id });
  await barSays('画布将是未命名画布');
  await u.click('#reviewExit');
  assert.equal(await u.toolbar(), '🔖 换挡 · 已保存');
  assert.equal(await u.canvas(), '换挡 r1 | shift_top /  / file');
});

test('保存时工程已被切走，不能误报成名称已存在', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.panel();
  await u.type('#bookmarkName', '从未用过的名字');
  // 切换广播还没到、保存请求已经发出的时刻
  await u.evaluate(`(async () => {
    const { api, clientId } = await import('/lib/api.js'), save = api.saveBookmark;
    api.saveBookmark = async (body) => {
      await fetch('/api/switch', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Callgraph-Client': clientId },
        body: JSON.stringify({ path: ${JSON.stringify(ws.two)} }) });
      return save(body);
    };
  })()`);
  await u.click('#bookmarkSave');
  await u.br.waitFor("document.getElementById('bookmarkFeedback').textContent");
  assert.match(await u.feedback(), /工程已切换/);
  assert.deepEqual(await ws.marks(), {});
});

test('书签名很长时，更新按钮只写动作，不留半个名字', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const name = 'CalibrationReview_TransmissionHydraulicPressureCompensation_変速制御校正';
  await ws.post('/api/bookmarks', { name, roots: [fn('adc_poll')] });
  const u = await ws.window();
  await u.open(name);
  await u.add('diag_read');
  for (const [lang, label] of [['zh-CN', '更新'], ['ja', '更新'], ['en', 'Update']]) {
    await u.evaluate(`import('/i18n.js').then((m) => m.setLang('${lang}'))`);
    await u.settle();
    assert.equal(await u.button(), label);
    assert.ok(await u.evaluate(`(() => {
      const b = document.getElementById('bookmarkQuickSave');
      return b.scrollWidth <= b.clientWidth && b.title.includes(${JSON.stringify(name)});
    })()`), lang);
  }
});

test('窄窗口里提示用足宽度，不挤成一列', async (t) => {
  const ws = await openWorkspace(t);
  if (!ws) return;
  const u = await ws.window();
  await u.open('换挡');
  await u.group('period');
  await u.open('油压');
  await u.open('换挡');
  assert.match(await u.toast(), /上次没保存的改动/);
  await u.br.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  const box = await u.evaluate(`(() => {
    const el = [...document.querySelectorAll('body > [role=status]')].find((el) => el.textContent.includes('上次没保存的改动'));
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, text: el.firstChild.getBoundingClientRect().height };
  })()`);
  assert.ok(box.left >= 0 && box.right <= 390 && box.text < 40, JSON.stringify(box));
});
