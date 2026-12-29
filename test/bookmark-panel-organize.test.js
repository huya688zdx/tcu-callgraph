/**
 * 任务 10（TCU-010）：书签页面简洁整理、简介、真实创建时间/更新时间分离、
 * 旧记录不可靠时间显式标「未知」、检索排序、长名/窄屏及三语验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fn, openWorkspace } from './fixtures/workspace.js';

const rowsInfo = (u) => u.evaluate(`[...document.querySelectorAll('#bookmarkList .bm:not(.bm-draft)')].map((row) => ({
  id: Number(row.dataset.id),
  name: row.querySelector('.bm-title')?.textContent?.trim() ?? '',
  desc: row.querySelector('.bm-desc')?.textContent?.trim() ?? '',
  hasDesc: Boolean(row.querySelector('.bm-desc')),
  hasMeta: Boolean(row.querySelector('.meta')),
  created: row.querySelector('.bm-created')?.textContent?.trim() ?? '',
  createdUnknown: Boolean(row.querySelector('.bm-created.is-unknown')),
  updated: row.querySelector('.bm-updated')?.textContent?.trim() ?? '',
}))`);

test('极简书签列表：底部无简介框，空简介不渲染占位，编辑可维护简介且不改真实创建时间', async (t) => {
  const ws = await openWorkspace(t, { bookmarks: false });
  if (!ws) return;
  await ws.post('/api/page', { roots: [fn('shift_top')], up: 0, down: 2 });
  const u = await ws.window({ width: 1280, height: 800 });
  await u.panel();
  assert.equal(await u.evaluate("Boolean(document.getElementById('bookmarkDesc'))"), false);
  await u.type('#bookmarkName', '换挡主链路');
  await u.click('#bookmarkSave');
  await u.br.waitFor("document.querySelectorAll('#bookmarkList .bm').length === 1");

  const first = (await ws.get('/api/bookmarks')).list[0];
  assert.equal(first.description, '');
  assert.equal(typeof first.createdAt, 'number');

  // 新建第二条书签
  await u.type('#bookmarkName', 'ADC采集');
  await u.click('#bookmarkSave');
  await u.br.waitFor("document.querySelectorAll('#bookmarkList .bm').length === 2");

  const items = await rowsInfo(u);
  const shiftRow = items.find((r) => r.name === '换挡主链路');
  const adcRow = items.find((r) => r.name === 'ADC采集');
  assert.equal(shiftRow.hasDesc, false);
  assert.equal(shiftRow.hasMeta, false);
  assert.equal(adcRow.hasDesc, false);
  assert.equal(adcRow.hasMeta, false);
  assert.match(shiftRow.created, /^创建：\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(shiftRow.createdUnknown, false);
  const listText = await u.evaluate("document.getElementById('bookmarkList').innerText");
  assert.doesNotMatch(listText, /暂无简介|入口：|范围项|简短说明这张图的用途/);

  // 通过行内编辑改名与添加简介后，createdAt 必须保持原值不变
  await u.row('换挡主链路', '.bm-rename');
  await u.type('.bm-rename-input', '换挡主链路V2');
  await u.type('.bm-desc-input', '核对升挡、降挡与油压时序');
  await u.click('.bm-rename-save');
  await u.br.waitFor("[...document.querySelectorAll('.bm-title')].some(e => e.textContent === '换挡主链路V2')");

  const afterRename = (await ws.get('/api/bookmarks')).list.find((b) => b.id === first.id);
  assert.equal(afterRename.name, '换挡主链路V2');
  assert.equal(afterRename.description, '核对升挡、降挡与油压时序');
  assert.equal(afterRename.createdAt, first.createdAt);
  assert.ok(afterRename.updatedAt >= first.updatedAt);

  // 通过 API 更新范围后，createdAt 仍保持原值不变
  const updated = await ws.post('/api/bookmarks/update', { id: first.id, expectedRevision: afterRename.revision, roots: [fn('oil_top')] });
  assert.equal(updated.ok, true);
  assert.equal(updated.bookmark.createdAt, first.createdAt);
  assert.equal(updated.bookmark.description, '核对升挡、降挡与油压时序');
});

test('旧记录不可靠创建时间及缺时间戳导入书签均返回 null 并显示「未知」，绝不冒充', async (t) => {
  const ws = await openWorkspace(t, { bookmarks: false });
  if (!ws) return;
  const u = await ws.window({ width: 1280 });
  const t1 = Date.UTC(2025, 4, 10, 8, 30);
  const t2 = Date.UTC(2025, 6, 20, 14, 15);
  const projId = (await ws.get('/api/page')).page.projectId;
  const db = new DatabaseSync(path.join(ws.dir, 'callgraph.db'));
  try {
    const insert = db.prepare(`INSERT INTO bookmark (project_id, name, roots, up, down, grouped, group_mode, vars, hidden_vars, expansions, positions, omitted, description, created_at_reliable, revision, created_at, updated_at)
      VALUES (?, ?, ?, 0, 1, 1, 'file', '[]', '[]', '[]', '[]', '[]', ?, ?, 1, ?, ?)`);
    insert.run(projId, '可靠早期书签', JSON.stringify([fn('shift_top')]), '真实早期时间', 1, t1, t2);
    insert.run(projId, '零时间戳旧书签', JSON.stringify([fn('oil_top')]), '', 1, 0, t2);
    insert.run(projId, '标记不可靠旧书签', JSON.stringify([fn('diag_read')]), '', 0, t1, t2);
    insert.run(projId, '创建晚于更新异常', JSON.stringify([fn('diag_clear')]), '', 1, t2 + 10 * 60_000, t2);
  } finally {
    db.close();
  }

  // 会话导入缺少 createdAt 或携带异常时间对（createdAt > updatedAt）的旧书签，均不得冒充
  const imp = await ws.post('/api/session/import', {
    format: 'tcu-callgraph-session',
    version: 1,
    bookmarks: [
      { name: '旧会话导入无时间', roots: [fn('adc_poll')], up: 0, down: 0 },
      { name: '导入异常时间对', roots: [fn('adc_poll')], up: 0, down: 0, createdAt: t2 + 10 * 60_000, updatedAt: t2 },
    ],
  });
  assert.equal(imp.ok, true);

  const list = (await ws.get('/api/bookmarks')).list;
  const byName = Object.fromEntries(list.map((b) => [b.name, b]));
  assert.equal(byName['可靠早期书签'].createdAt, t1);
  assert.equal(byName['零时间戳旧书签'].createdAt, null);
  assert.equal(byName['标记不可靠旧书签'].createdAt, null);
  assert.equal(byName['创建晚于更新异常'].createdAt, null);
  assert.equal(byName['旧会话导入无时间'].createdAt, null);
  assert.equal(byName['导入异常时间对'].createdAt, null);

  // 对「创建晚于更新异常」依次执行改名、原地更新、同名覆盖，绝不可因 updated_at 被刷新而洗白
  const oddId = byName['创建晚于更新异常'].id;
  const renamedOdd = await ws.post('/api/bookmarks/rename', { id: oddId, name: '创建晚于更新异常_改名', description: '仍应未知' });
  assert.equal(renamedOdd.ok, true);
  assert.equal(renamedOdd.bookmark.createdAt, null);
  const updatedOdd = await ws.post('/api/bookmarks/update', { id: oddId, expectedRevision: renamedOdd.bookmark.revision, roots: [fn('diag_read')] });
  assert.equal(updatedOdd.ok, true);
  assert.equal(updatedOdd.bookmark.createdAt, null);
  const overwrittenOdd = await ws.post('/api/bookmarks', { name: '创建晚于更新异常_改名', roots: [fn('shift_top')], up: 0, down: 0 });
  assert.equal(overwrittenOdd.ok, true);
  assert.equal(overwrittenOdd.bookmark.createdAt, null);

  const checkDb = new DatabaseSync(path.join(ws.dir, 'callgraph.db'));
  try {
    assert.equal(checkDb.prepare('SELECT created_at_reliable FROM bookmark WHERE id = ?').get(oddId).created_at_reliable, 0);
    assert.equal(checkDb.prepare('SELECT created_at_reliable FROM bookmark WHERE name = ?').get('导入异常时间对').created_at_reliable, 0);
  } finally {
    checkDb.close();
  }

  await u.panel();
  const rows = await rowsInfo(u);
  const uiByName = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.equal(uiByName['可靠早期书签'].createdUnknown, false);
  for (const name of ['零时间戳旧书签', '标记不可靠旧书签', '创建晚于更新异常_改名', '旧会话导入无时间', '导入异常时间对']) {
    assert.equal(uiByName[name].created, '创建：未知', name);
    assert.equal(uiByName[name].createdUnknown, true, name);
  }
});

test('支持按标题/简介/入口检索、清空筛选，按创建时间排序时未知时间稳定排在后面', async (t) => {
  const ws = await openWorkspace(t, { bookmarks: false });
  if (!ws) return;
  const u = await ws.window({ width: 1280 });
  const projId = (await ws.get('/api/page')).page.projectId;
  const tOld = Date.UTC(2024, 0, 10, 9, 0);
  const tNew = Date.UTC(2026, 2, 5, 11, 0);
  const db = new DatabaseSync(path.join(ws.dir, 'callgraph.db'));
  try {
    const insert = db.prepare(`INSERT INTO bookmark (project_id, name, roots, up, down, grouped, group_mode, vars, hidden_vars, expansions, positions, omitted, description, created_at_reliable, revision, created_at, updated_at)
      VALUES (?, ?, ?, 0, 0, 1, 'file', '[]', '[]', '[]', '[]', '[]', ?, ?, 1, ?, ?)`);
    insert.run(projId, 'Beta_未知时间', JSON.stringify([fn('diag_read')]), '待核查', 0, 0, tNew + 5000);
    insert.run(projId, 'Gamma_较早', JSON.stringify([fn('shift_top')]), '油压基线', 1, tOld, tNew + 1000);
    insert.run(projId, 'Alpha_最新', JSON.stringify([fn('oil_top')]), '热保护逻辑', 1, tNew, tNew + 2000);
  } finally {
    db.close();
  }

  await u.panel();
  const names = async () => (await rowsInfo(u)).map((r) => r.name);

  // 最近创建：最新 -> 较早 -> 未知
  await u.evaluate("(() => { const s = document.getElementById('bookmarkSort'); s.value = 'created_desc'; s.dispatchEvent(new Event('change')); })()");
  assert.deepEqual(await names(), ['Alpha_最新', 'Gamma_较早', 'Beta_未知时间']);

  // 最早创建：较早 -> 最新 -> 未知
  await u.evaluate("(() => { const s = document.getElementById('bookmarkSort'); s.value = 'created_asc'; s.dispatchEvent(new Event('change')); })()");
  assert.deepEqual(await names(), ['Gamma_较早', 'Alpha_最新', 'Beta_未知时间']);

  // 名称 A-Z
  await u.evaluate("(() => { const s = document.getElementById('bookmarkSort'); s.value = 'name_asc'; s.dispatchEvent(new Event('change')); })()");
  assert.deepEqual(await names(), ['Alpha_最新', 'Beta_未知时间', 'Gamma_较早']);

  // 按简介搜索
  await u.type('#bookmarkFilter', '热保护');
  assert.deepEqual(await names(), ['Alpha_最新']);
  assert.equal(await u.evaluate("document.getElementById('bookmarkCount').textContent"), '显示 1 / 3 个');

  // 按入口函数名搜索
  await u.type('#bookmarkFilter', 'shift_top');
  assert.deepEqual(await names(), ['Gamma_较早']);

  // 无匹配时可一键清空筛选
  await u.type('#bookmarkFilter', '不存在的关键词');
  assert.match(await u.evaluate("document.getElementById('bookmarkList').textContent"), /没有匹配的书签/);
  await u.click('.bm-clear-filter');
  assert.equal((await names()).length, 3);
  assert.equal(await u.evaluate("document.getElementById('bookmarkCount').textContent"), '共 3 个');
});

test('桌面 1280 与窄屏 390px 列表空间充足、无 144px 空白、无横向溢出且三语文案完整', async (t) => {
  const ws = await openWorkspace(t, { bookmarks: false });
  if (!ws) return;
  const longName = '超长书签名称_变速箱油压控制与升挡降挡全链路排查_V2026_测试专用';
  const a = (await ws.post('/api/bookmarks', { name: longName, roots: [fn('shift_top')], up: 0, down: 1 })).bookmark;
  const b = (await ws.post('/api/bookmarks', { name: '短名', description: '对照书签', roots: [fn('oil_top')], up: 0, down: 1 })).bookmark;
  for (let i = 1; i <= 4; i++) {
    await ws.post('/api/bookmarks', { name: `示例书签_${i}`, roots: [fn('diag_read')], up: 0, down: 0 });
  }

  for (const [width, height] of [[1280, 800], [390, 844]]) {
    const u = await ws.window({ width, height });
    await u.panel();
    const geom = await u.evaluate(`(() => {
      const m = document.getElementById('bookmarkModal');
      const l = document.getElementById('bookmarkList');
      const f = m.querySelector('.modal-foot');
      return {
        modalOverflow: m.scrollWidth - m.clientWidth,
        listOverflow: l.scrollWidth - l.clientWidth,
        listHeight: l.clientHeight,
        footHeight: f.offsetHeight,
        rows: l.querySelectorAll('.bm').length,
      };
    })()`);
    assert.ok(geom.modalOverflow <= 2, `${width}px 弹窗横向溢出: ${geom.modalOverflow}`);
    assert.ok(geom.listOverflow <= 2, `${width}px 列表横向溢出: ${geom.listOverflow}`);
    assert.ok(geom.listHeight >= 180, `${width}px 列表可视高度过小: ${geom.listHeight}`);
    assert.ok(geom.footHeight <= 90, `${width}px 底部保存栏过高: ${geom.footHeight}`);
    assert.equal(geom.rows, 6);
  }

  const u = await ws.window({ width: 390, height: 844 });
  await u.panel();
  // 切换打开 A、再打开 B，不删不改任何已有书签元数据
  await u.row(longName, '.bm-open');
  await u.panel();
  await u.row('短名', '.bm-open');
  const after = (await ws.get('/api/bookmarks')).list;
  assert.equal(after.length, 6);
  const byId = Object.fromEntries(after.map((item) => [item.id, item]));
  assert.deepEqual([byId[a.id].name, byId[a.id].description, byId[a.id].createdAt], [a.name, a.description, a.createdAt]);
  assert.deepEqual([byId[b.id].name, byId[b.id].description, byId[b.id].createdAt], [b.name, b.description, b.createdAt]);

  // 三语切换验证（不出现「暂无简介/No description/説明なし」）
  await u.panel();
  for (const [lang, expected, forbidden] of [
    ['ja', /作成：/, /説明なし|入口：/],
    ['en', /Created:/, /No description|Entry points:/],
    ['zh-CN', /创建：/, /暂无简介|入口：/],
  ]) {
    await u.evaluate(`import('/i18n.js').then((m) => m.setLang('${lang}'))`);
    await u.settle();
    const text = await u.evaluate("document.getElementById('bookmarkList').innerText");
    assert.match(text, expected, lang);
    assert.doesNotMatch(text, forbidden, lang);
  }
});
