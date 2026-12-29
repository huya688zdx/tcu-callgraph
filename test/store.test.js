import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, fingerprintFiles, importLegacyOverlay, resolveDbPath } from '../src/core/store.js';

/** 每个用例一个独立临时库，互不干扰，也不碰用户真实的 userData 库 */
function tmpStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-store-'));
  const store = openStore({ dbPath: path.join(dir, 'callgraph.db') });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

const PROJ_A = 'C:/proj/alpha';
const PROJ_B = 'C:/proj/beta';

test('store：建库后 user_version 落在当前版本', (t) => {
  const store = tmpStore(t);
  assert.ok(fs.existsSync(store.file));
  const row = store.db.prepare('PRAGMA user_version').get();
  assert.ok(Number(row.user_version) >= 1);
});

test('store：同一路径重复 upsert 返回同一个 id', (t) => {
  const store = tmpStore(t);
  const a = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  const b = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  assert.equal(a.id, b.id);
  assert.equal(a.isNew, true);
  assert.equal(b.isNew, false);
  assert.equal(store.listProjects().length, 1);
});

test('store：两个工程用同一个 node id 时标注互不影响', (t) => {
  const store = tmpStore(t);
  const a = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  const b = store.upsertProject({ path: PROJ_B, name: 'beta' });

  store.setAnnotation(a.id, 'node', 'main.c::main', { change: 'added' });

  assert.equal(store.loadOverlay(a.id).nodes['main.c::main'].change, 'added');
  assert.deepEqual(store.loadOverlay(b.id).nodes, {});

  store.setAnnotation(b.id, 'node', 'main.c::main', { change: 'deleted' });
  assert.equal(store.loadOverlay(a.id).nodes['main.c::main'].change, 'added');
  assert.equal(store.loadOverlay(b.id).nodes['main.c::main'].change, 'deleted');
});

test('store：标注按字段合并，写 null 等于清除该字段', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });

  store.setAnnotation(p.id, 'node', 'x.c::f', { change: 'added', note: '待确认' });
  const merged = store.setAnnotation(p.id, 'node', 'x.c::f', { tag: '风险' });

  assert.equal(merged.change, 'added');
  assert.equal(merged.note, '待确认');
  assert.equal(merged.tag, '风险');
  assert.ok(merged.updatedAt);

  const cleared = store.setAnnotation(p.id, 'node', 'x.c::f', { note: null });
  assert.equal(cleared.note, undefined);
  assert.equal(cleared.change, 'added');
});

test('store：删除与恢复只影响对应工程', (t) => {
  const store = tmpStore(t);
  const a = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  const b = store.upsertProject({ path: PROJ_B, name: 'beta' });

  const c1 = store.setDeleted(a.id, { nodes: ['x.c::f'], edges: ['x.c::f->y.c::g:3'] });
  assert.deepEqual(c1, { nodes: 1, edges: 1 });
  assert.deepEqual(store.loadOverlay(a.id).deleted.nodes, { 'x.c::f': 1 });
  assert.deepEqual(store.loadOverlay(b.id).deleted.nodes, {});

  const c2 = store.setDeleted(a.id, { nodes: ['x.c::f'] }, true);
  assert.deepEqual(c2, { nodes: 0, edges: 1 });

  store.clearDeleted(a.id);
  assert.deepEqual(store.loadOverlay(a.id).deleted, { nodes: {}, edges: {} });
});

test('store：布局按 view_key + mode 分槽，clear 只清自己的槽位', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });

  store.saveLayout(p.id, 'main.c::main', 'group', { nodes: { 'main.c::main': { x: 10, y: 20 } } });
  store.saveLayout(p.id, 'main.c::main', 'flat', { nodes: { 'main.c::main': { x: 1, y: 2 } } });
  store.saveLayout(p.id, 'main.c::main+adc.c::Adc_Read', 'group', { manual: [{ from: 'a', to: 'b' }] });

  const ov = store.loadOverlay(p.id);
  assert.deepEqual(ov.layout['main.c::main::group'].nodes, { 'main.c::main': { x: 10, y: 20 } });
  assert.deepEqual(ov.layout['main.c::main::flat'].nodes, { 'main.c::main': { x: 1, y: 2 } });
  assert.equal(ov.layout['main.c::main+adc.c::Adc_Read::group'].manual.length, 1);

  // 合并语义：后写的只覆盖传进来的键
  store.saveLayout(p.id, 'main.c::main', 'group', { nodes: { 'other.c::h': { x: 5, y: 5 } } });
  const g = store.loadOverlay(p.id).layout['main.c::main::group'];
  assert.deepEqual(g.nodes['main.c::main'], { x: 10, y: 20 });
  assert.deepEqual(g.nodes['other.c::h'], { x: 5, y: 5 });

  store.saveLayout(p.id, 'main.c::main', 'group', { clear: true });
  assert.equal(store.loadOverlay(p.id).layout['main.c::main::group'], undefined);
  assert.ok(store.loadOverlay(p.id).layout['main.c::main::flat']);
});

test('store：事件按时间倒序返回，同毫秒内 seq 递增', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });

  store.appendEvent(p.id, { op: 'node.annotate', target: 'a', after: { change: 'added' } });
  store.appendEvent(p.id, { op: 'node.annotate', target: 'b', after: { change: 'deleted' } });
  store.appendEvent(p.id, { op: 'layout.save', target: 'main::group' });

  const list = store.listEvents(p.id);
  assert.equal(list.length, 3);
  assert.equal(list[0].op, 'layout.save');
  assert.equal(list[2].target, 'a');
  assert.deepEqual(list[2].after, { change: 'added' });
});

test('store：事件按工程隔离', (t) => {
  const store = tmpStore(t);
  const a = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  const b = store.upsertProject({ path: PROJ_B, name: 'beta' });
  store.appendEvent(a.id, { op: 'delete', target: 'x' });
  assert.equal(store.listEvents(a.id).length, 1);
  assert.equal(store.listEvents(b.id).length, 0);
});

test('store：旧 overlay 导入一次，重复调用不会覆盖已有数据', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });

  const legacy = {
    nodes: { 'main.c::main': { change: 'existing', note: '旧备注' } },
    edges: { 'main.c::main->adc.c::Adc_Read:12': { change: 'added' } },
    notes: [],
    deleted: { nodes: { 'old.c::gone': 1 }, edges: {} },
    layout: { 'main.c::main::group': { nodes: { 'main.c::main': { x: 7, y: 8 } }, edges: {}, manual: [] } },
  };

  const r1 = importLegacyOverlay(store, p.id, legacy);
  assert.equal(r1.imported, true);
  assert.equal(r1.annotations, 2);

  const ov = store.loadOverlay(p.id);
  assert.equal(ov.nodes['main.c::main'].note, '旧备注');
  assert.equal(ov.edges['main.c::main->adc.c::Adc_Read:12'].change, 'added');
  assert.deepEqual(ov.deleted.nodes, { 'old.c::gone': 1 });
  assert.deepEqual(ov.layout['main.c::main::group'].nodes, { 'main.c::main': { x: 7, y: 8 } });

  // 用户后来改了标注，再跑一次导入不应该被旧数据盖回去
  store.setAnnotation(p.id, 'node', 'main.c::main', { note: '新备注' });
  const r2 = importLegacyOverlay(store, p.id, legacy);
  assert.equal(r2.imported, false);
  assert.equal(r2.reason, 'exists');
  assert.equal(store.loadOverlay(p.id).nodes['main.c::main'].note, '新备注');
});

test('store：空 overlay 导入直接跳过', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  const r = importLegacyOverlay(store, p.id, { nodes: {}, edges: {}, notes: [] });
  assert.equal(r.imported, false);
});

test('store：指纹对文件顺序不敏感，对字节数敏感', () => {
  const files = [
    { rel: 'b.c', bytes: 20, isHeader: false },
    { rel: 'a.h', bytes: 10, isHeader: true },
  ];
  const f1 = fingerprintFiles(files);
  const f2 = fingerprintFiles([...files].reverse());
  assert.equal(f1, f2);

  const f3 = fingerprintFiles([{ rel: 'b.c', bytes: 21, isHeader: false }, files[1]]);
  assert.notEqual(f1, f3);
});

test('store：CALLGRAPH_DB 环境变量优先于 userData', () => {
  const prev = process.env.CALLGRAPH_DB;
  try {
    process.env.CALLGRAPH_DB = 'D:/tmp/x.db';
    assert.equal(resolveDbPath({ userData: 'C:/Users/x/AppData' }), path.resolve('D:/tmp/x.db'));
    delete process.env.CALLGRAPH_DB;
    assert.equal(
      resolveDbPath({ userData: 'C:/Users/x/AppData' }),
      path.join(path.resolve('C:/Users/x/AppData'), 'callgraph.db')
    );
  } finally {
    if (prev === undefined) delete process.env.CALLGRAPH_DB;
    else process.env.CALLGRAPH_DB = prev;
  }
});

test('store：listAllTargets 汇总标注、删除记录与布局槽位', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  store.setAnnotation(p.id, 'node', 'x.c::f', { note: 'n' });
  store.setAnnotation(p.id, 'edge', 'x.c::f->y.c::g:3', { change: 'added' });
  store.setDeleted(p.id, { nodes: ['z.c::h'] });
  store.saveLayout(p.id, 'x.c::f', 'group', { nodes: { 'x.c::f': { x: 1, y: 2 } } });

  const all = store.listAllTargets(p.id);
  assert.equal(all.annotations.length, 2);
  assert.deepEqual(
    all.annotations.map((a) => `${a.kind}:${a.id}`).sort(),
    ['edge:x.c::f->y.c::g:3', 'node:x.c::f']
  );
  assert.deepEqual(all.deleted, [{ kind: 'node', id: 'z.c::h' }]);
  assert.equal(all.layouts.length, 1);
  assert.deepEqual(all.layouts[0].nodes, { 'x.c::f': { x: 1, y: 2 } });
});

test('store：purgeTargets 只删传进来的条目', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  store.setAnnotation(p.id, 'node', 'keep.c::f', { note: '保留' });
  store.setAnnotation(p.id, 'node', 'gone.c::g', { note: '删掉' });
  store.setDeleted(p.id, { nodes: ['gone.c::g'] });
  store.saveLayout(p.id, 'gone.c::g', 'group', { nodes: { 'gone.c::g': { x: 1, y: 1 } } });

  const removed = store.purgeTargets(p.id, {
    annotations: [{ kind: 'node', id: 'gone.c::g' }],
    deleted: [{ kind: 'node', id: 'gone.c::g' }],
    layoutSlots: [{ viewKey: 'gone.c::g', mode: 'group' }],
  });
  assert.deepEqual(removed, { annotations: 1, deleted: 1, layoutSlots: 1, layoutNodes: 0 });

  const ov = store.loadOverlay(p.id);
  assert.deepEqual(Object.keys(ov.nodes), ['keep.c::f']);
  assert.deepEqual(ov.deleted.nodes, {});
  assert.deepEqual(ov.layout, {});
});

test('store：purgeTargets 清掉槽位里最后一个节点时整个槽位一起删', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  store.saveLayout(p.id, 'x.c::f', 'flat', {
    nodes: { 'keep.c::f': { x: 0, y: 0 }, 'gone.c::g': { x: 1, y: 1 } },
  });

  store.purgeTargets(p.id, { layoutNodes: [{ viewKey: 'x.c::f', mode: 'flat', ids: ['gone.c::g'] }] });
  assert.deepEqual(store.loadOverlay(p.id).layout['x.c::f::flat'].nodes, { 'keep.c::f': { x: 0, y: 0 } });

  store.purgeTargets(p.id, { layoutNodes: [{ viewKey: 'x.c::f', mode: 'flat', ids: ['keep.c::f'] }] });
  assert.equal(store.loadOverlay(p.id).layout['x.c::f::flat'], undefined, '空槽位应被删掉');
});

test('store：书签按工程隔离，同名保存覆盖而不是新增', (t) => {
  const store = tmpStore(t);
  const a = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  const b = store.upsertProject({ path: PROJ_B, name: 'beta' });

  const r1 = store.saveBookmark(a.id, { name: '换挡链路', roots: ['gear.c::Gear_Apply'], up: 1, down: 2 });
  assert.equal(r1.overwritten, false);
  assert.deepEqual(r1.bookmark.roots, ['gear.c::Gear_Apply']);

  const r2 = store.saveBookmark(a.id, { name: '换挡链路', roots: ['gear.c::Gear_Apply'], up: 0, down: 5 });
  assert.equal(r2.overwritten, true);
  assert.equal(r2.bookmark.id, r1.bookmark.id, '同名保存应复用同一条记录');
  assert.equal(r2.bookmark.down, 5);

  assert.equal(store.listBookmarks(a.id).length, 1);
  assert.equal(store.listBookmarks(b.id).length, 0, '别的工程看不到');
});

test('store：书签名称不能为空，删除按工程校验', (t) => {
  const store = tmpStore(t);
  const a = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  const b = store.upsertProject({ path: PROJ_B, name: 'beta' });

  assert.throws(() => store.saveBookmark(a.id, { name: '   ', roots: [] }), /名称不能为空/);

  const { bookmark } = store.saveBookmark(a.id, { name: 'x', roots: ['a::b'] });
  assert.equal(store.deleteBookmark(b.id, bookmark.id), false, '不能删别的工程的书签');
  assert.equal(store.deleteBookmark(a.id, bookmark.id), true);
  assert.equal(store.listBookmarks(a.id).length, 0);
});

test('store：v1 老库能自动补出 bookmark 表且数据不丢', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mig-'));
  const file = path.join(dir, 'callgraph.db');
  let second = null;
  // 清理必须在 close 之后：WAL 文件被占用时 rm 会 EBUSY
  t.after(() => {
    try {
      second?.close();
    } catch {
      /* 已关闭 */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 临时目录删不掉不影响结论 */
    }
  });

  // 造一个「v1 结构」的库：有标注、没有 bookmark 表
  const first = openStore({ dbPath: file });
  const p = first.upsertProject({ path: PROJ_A, name: 'alpha' });
  first.setAnnotation(p.id, 'node', 'x.c::f', { note: '老数据' });
  first.db.exec('DROP TABLE bookmark');
  first.db.exec('PRAGMA user_version = 1');
  first.close();

  // 再用新代码打开，应自动补表
  second = openStore({ dbPath: file });
  assert.ok(second.version >= 2);
  const hasTable = !!second.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bookmark'")
    .get();
  assert.equal(hasTable, true);
  assert.equal(second.loadOverlay(p.id).nodes['x.c::f'].note, '老数据');
  assert.deepEqual(second.listBookmarks(p.id), []);
});

test('store：时间轴分页不重不漏，游标按 id 往回翻', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  for (let i = 0; i < 25; i++) {
    store.appendEvent(p.id, { op: 'node.annotate', target: `x.c::f${i}`, after: { note: `第 ${i} 条` } });
  }
  store.appendEvent(p.id, { op: 'layout.save', target: 'x.c::f::group', after: { nodes: { a: 1 } } });

  const page1 = store.listEventsPage(p.id, { limit: 10 });
  assert.equal(page1.length, 10);
  assert.equal(store.countEvents(p.id), 26);

  const cursor = page1[page1.length - 1].id;
  const page2 = store.listEventsPage(p.id, { limit: 10, beforeId: cursor });
  assert.equal(page2.length, 10);
  assert.ok(page2.every((e) => e.id < cursor), '第二页必须全在游标之前');
  const ids = [...page1, ...page2].map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, '两页不能有重复');

  const all = store.listEventsPage(p.id, { limit: 100 });
  assert.equal(all.length, 26);
});

test('store：时间轴列表只给 brief，不给完整载荷', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  store.appendEvent(p.id, { op: 'node.annotate', target: 'x.c::f', after: { change: 'added', note: '备注内容' } });

  const [e] = store.listEventsPage(p.id, { limit: 10 });
  assert.equal(e.after, undefined, '默认不该带完整载荷');
  assert.equal(e.before, undefined);
  assert.equal(e.brief.change, 'added');
  assert.equal(e.brief.note, '备注内容');

  const [full] = store.listEventsPage(p.id, { limit: 10, withPayload: true });
  assert.deepEqual(full.after, { change: 'added', note: '备注内容' });
});

test('store：时间轴按类型和关键词过滤', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  store.appendEvent(p.id, { op: 'node.annotate', target: 'gear.c::Gear_Apply', after: { note: '换挡' } });
  store.appendEvent(p.id, { op: 'node.annotate', target: 'adc.c::Adc_Read', after: { note: '采集' } });
  store.appendEvent(p.id, { op: 'layout.save', target: 'gear.c::Gear_Apply::group', after: { nodes: { a: 1 } } });

  const onlyLayout = store.listEventsPage(p.id, { ops: ['layout.save', 'layout.clear'] });
  assert.equal(onlyLayout.length, 1);
  assert.equal(store.countEvents(p.id, { ops: ['layout.save'] }), 1);

  const byTarget = store.listEventsPage(p.id, { q: 'Gear_Apply' });
  assert.equal(byTarget.length, 2, 'target 命中两条');
  assert.equal(store.countEvents(p.id, { q: 'Gear_Apply' }), 2);

  const byNote = store.listEventsPage(p.id, { q: '换挡' });
  assert.equal(byNote.length, 1, 'after 里的备注也能搜到');
});

test('store：导出的事件按 id 升序且带完整载荷', (t) => {
  const store = tmpStore(t);
  const p = store.upsertProject({ path: PROJ_A, name: 'alpha' });
  store.appendEvent(p.id, { op: 'node.annotate', target: 'a', after: { change: 'added' } });
  store.appendEvent(p.id, { op: 'node.annotate', target: 'b', after: { change: 'deleted' } });

  const dump = store.dumpEvents(p.id);
  assert.equal(dump.length, 2);
  assert.ok(dump[0].id < dump[1].id, '导出必须按 id 升序，导入方才能按序重放');
  assert.deepEqual(dump[0].after, { change: 'added' });
});

test('store：busy_timeout 已设置，撞写锁会等而不是立刻 SQLITE_BUSY', (t) => {
  const s = tmpStore(t);
  const ms = s.db.prepare('PRAGMA busy_timeout').get().timeout;
  assert.equal(ms, 5000);
});

test('store：transaction 可嵌套，外层回滚会连同内层一起撤销', (t) => {
  const s = tmpStore(t);
  const p = s.upsertProject({ path: PROJ_A, name: 'alpha' });

  // 嵌套提交：内层的 setAnnotation 自己开了事务，外层包一层不应报
  // "cannot start a transaction within a transaction"
  s.transaction(() => {
    s.setAnnotation(p.id, 'node', 'a.c::f', { note: '外层' });
    s.transaction(() => {
      s.setAnnotation(p.id, 'node', 'b.c::g', { note: '内层' });
    });
  });
  assert.equal(s.loadOverlay(p.id).nodes['a.c::f'].note, '外层');
  assert.equal(s.loadOverlay(p.id).nodes['b.c::g'].note, '内层');

  // 外层抛错 → 内层写入也必须一起回滚，不能留下半截状态
  assert.throws(() =>
    s.transaction(() => {
      s.setAnnotation(p.id, 'node', 'c.c::h', { note: '该被撤销' });
      s.transaction(() => s.setAnnotation(p.id, 'node', 'd.c::i', { note: '也该被撤销' }));
      throw new Error('boom');
    })
  );
  const ov = s.loadOverlay(p.id);
  assert.equal(ov.nodes['c.c::h'], undefined, '外层写入应回滚');
  assert.equal(ov.nodes['d.c::i'], undefined, '内层写入应随外层回滚');
  assert.equal(ov.nodes['a.c::f'].note, '外层', '回滚不应影响之前已提交的数据');
});

test('store：同一路径不同大小写认成同一个工程（Windows 大小写不敏感）', (t) => {
  const s = tmpStore(t);
  const a = s.upsertProject({ path: 'C:/Proj/Alpha', name: 'alpha' });
  const b = s.upsertProject({ path: 'c:/proj/alpha', name: 'alpha' });
  assert.equal(b.id, a.id, '大小写不同不应新建工程');
  assert.equal(s.listProjects().length, 1, '工程表里只应有一条');
});

test('store：旧版本写出的 v6 库升级后一行不少，并可存草稿', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-v6-'));
  const file = path.join(dir, 'callgraph.db');
  let store;
  t.after(() => { store?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const old = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  old.exec(fs.readFileSync(new URL('./fixtures/store-v6.sql', import.meta.url), 'utf8'));
  const tables = old.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  const dump = (db) => Object.fromEntries(tables.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
  const before = dump(old);
  assert.equal(old.prepare('PRAGMA user_version').get().user_version, 6);
  assert.ok(before.bookmark.length && before.event.length && before.setting.length);
  old.close();

  store = openStore({ dbPath: file });
  assert.equal(store.version, 11);
  for (const row of before.bookmark) {
    Object.assign(row, {
      positions: '[]',
      omitted: '[]',
      member_ids: null,
      description: '',
      created_at_reliable: row.created_at < Date.UTC(2000, 0, 1) || (row.updated_at >= Date.UTC(2000, 0, 1) && row.created_at > row.updated_at + 60_000) ? 0 : 1,
    });
  }
  assert.deepEqual(dump(store.db), before);
  const id = before.project[0].id;
  assert.deepEqual(store.listDrafts(id), []);
  const [bookmark] = store.listBookmarks(id).filter((b) => b.name === '换挡');
  assert.deepEqual([bookmark.groupMode, bookmark.revision, bookmark.hiddenVars], ['period', 2, ['var::g_ops_4at']]);
  assert.equal(store.viewAt(id, store.latestEventId(id)).roots[0], 'gear.c::Gear_Apply');

  const scope = { roots: ['a.c::f'], expansions: [], up: 0, down: 1, groupMode: 'period', vars: [], hiddenVars: [] };
  store.saveDraft(id, { canvas: 'c1', bookmarkId: bookmark.id, name: bookmark.name, scope, baseRevision: 2, baseFingerprint: '{}', cam: { x: 1, y: 2, k: 1 } });
  store.close();
  store = openStore({ dbPath: file });
  const { updatedAt, ...draft } = store.getDraft(id, 'c1');
  assert.deepEqual(draft, { canvas: 'c1', bookmarkId: bookmark.id, name: '换挡', scope, baseRevision: 2, baseFingerprint: '{}', cam: { x: 1, y: 2, k: 1 }, copyOf: null });
  assert.deepEqual(dump(store.db), before, '再次打开不重复迁移');
});

test('store：草稿按画布存，互不顶替；删除书签后草稿仍在，删除工程时一起清掉', (t) => {
  const store = tmpStore(t);
  const a = store.upsertProject({ path: PROJ_A, name: 'alpha' }), b = store.upsertProject({ path: PROJ_B, name: 'beta' });
  const { bookmark } = store.saveBookmark(a.id, { name: '换挡', roots: ['a.c::f'] });
  const scope = { roots: ['a.c::g'] };
  store.saveDraft(a.id, { canvas: 'c1', bookmarkId: bookmark.id, name: '换挡', scope });
  store.saveDraft(a.id, { canvas: 'c2', bookmarkId: bookmark.id, name: '换挡', scope });
  store.saveDraft(a.id, { canvas: 'c3', scope });
  store.saveDraft(b.id, { canvas: 'c3', scope });
  store.saveDraft(a.id, { canvas: 'c3', scope: { roots: ['a.c::h'] } });
  assert.deepEqual(store.getDraft(a.id, 'c3').scope.roots, ['a.c::h'], '同一份画布只留最近的样子');
  assert.deepEqual(store.getDraft(b.id, 'c3').scope.roots, ['a.c::g'], '按工程隔离');
  assert.deepEqual(store.listDrafts(a.id).map((d) => d.canvas), ['c3', 'c2', 'c1'], '最近的在前');
  store.renameBookmark(a.id, bookmark.id, '换挡-新名');
  store.deleteBookmark(a.id, bookmark.id);
  assert.deepEqual(['c1', 'c2'].map((id) => store.getDraft(a.id, id).name), ['换挡-新名', '换挡-新名'], '按删除时的名字认');
  assert.equal(store.deleteDraft(a.id, 'c1'), true);
  store.db.prepare('DELETE FROM project WHERE id = ?').run(a.id);
  assert.deepEqual([store.listDrafts(a.id).length, store.listDrafts(b.id).length], [0, 1]);
});

test('store：v6 书签支持 hiddenVars / revision 乐观锁与 milestone / bookmarkId 事件过滤', (t) => {
  const s = tmpStore(t);
  assert.equal(s.version, 11);
  const p = s.upsertProject({ path: PROJ_A, name: 'alpha' });
  const r1 = s.saveBookmark(p.id, { name: '链路A', roots: ['a.c::f1'], hiddenVars: ['var::v1'], vars: ['var::v2'] });
  assert.equal(r1.bookmark.revision, 1);
  assert.deepEqual(r1.bookmark.hiddenVars, ['var::v1']);

  const u1 = s.updateBookmarkById(p.id, r1.bookmark.id, { roots: ['a.c::f1', 'a.c::f2'], hiddenVars: [] }, 1);
  assert.equal(u1.conflict, false);
  assert.equal(u1.bookmark.revision, 2);
  assert.deepEqual(u1.bookmark.roots, ['a.c::f1', 'a.c::f2']);
  assert.deepEqual(u1.bookmark.hiddenVars, []);

  const conflict = s.updateBookmarkById(p.id, r1.bookmark.id, { roots: ['a.c::f3'] }, 1);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.current.revision, 2);

  s.appendEvent(p.id, { op: 'node.annotate', target: 'a.c::f1', after: { note: '细粒度改动' } });
  s.appendEvent(p.id, {
    op: 'view.checkpoint',
    target: '确认初版',
    after: { view: { roots: ['a.c::f1'], expansions: [], up: 1, down: 1, group: true, groupMode: 'file', vars: [], hiddenVars: [] } },
    ctx: { bookmarkId: r1.bookmark.id, bookmarkName: '链路A', checkpointName: '确认初版', milestone: 1 },
  });
  const milestones = s.listEventsPage(p.id, { level: 'milestone' });
  assert.equal(milestones.length, 1);
  assert.equal(milestones[0].op, 'view.checkpoint');
  assert.equal(milestones[0].ctx?.checkpointName, '确认初版');
  const scoped = s.listEventsPage(p.id, { bookmarkId: r1.bookmark.id });
  assert.equal(scoped.length, 1);
  assert.equal(s.countEvents(p.id, { level: 'milestone', bookmarkId: r1.bookmark.id }), 1);
});

test('旧 AI 撤销点继承本工程当时的手工定义，显式空快照仍会清空', t => {
  const store = tmpStore(t);
  for (const [path, typeText] of [[PROJ_A, 'long'], [PROJ_B, 'short']]) {
    const project = store.upsertProject({ path });
    const definition = { id: 'var::main.c::planned', file: 'main.c', kind: 'var', name: 'planned', typeText };
    const append = (op, target, after) => store.appendEvent(project.id, { op, target, after, actor: 'user' });
    append('manual.node.add', definition.id, definition);
    const snapshot = { nodes: {}, edges: {}, layout: {}, deleted: { nodes: {}, edges: {} } };
    const legacy = append('restore_point', 'ai-undo#12345678', snapshot);
    assert.deepEqual(store.overlayAt(project.id, legacy).manualNodes, { [definition.id]: definition });
    const empty = append('restore_point', 'ai-undo#87654321', { ...snapshot, manualNodes: {} });
    assert.deepEqual(store.overlayAt(project.id, empty).manualNodes, {});
    append('manual.node.add', definition.id, definition);
    const normal = append('restore_point', 'event#1', snapshot);
    assert.deepEqual(store.overlayAt(project.id, normal).manualNodes, {});
  }
});

test('store：v9 升级保留旧书签的动态范围，成员列表区分缺省、固定和空集', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-v9-'));
  const dbPath = path.join(dir, 'old.db');
  let s = openStore({ dbPath });
  t.after(() => { s.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); });
  const { id } = s.upsertProject({ path: PROJ_A, name: 'alpha' });
  const { bookmark } = s.saveBookmark(id, { name: '甲', roots: ['Task'], up: 0, down: 1, omitted: ['n:B'] });
  s.db.exec('ALTER TABLE bookmark DROP COLUMN member_ids; PRAGMA user_version = 9');
  s.close();
  s = openStore({ dbPath });
  assert.equal(s.version, 11);
  assert.deepEqual(s.getBookmark(id, bookmark.id), bookmark);
  const updated = s.updateBookmarkById(id, bookmark.id, { memberIds: ['Task', 'A', 'Task'] }, 1).bookmark;
  assert.deepEqual(updated.memberIds, ['A', 'Task']);
  assert.deepEqual(s.updateBookmarkById(id, bookmark.id, { name: '乙' }, 2).bookmark.memberIds, updated.memberIds);
  s.deleteBookmark(id, bookmark.id);
  assert.deepEqual(s.restoreDeletedBookmark(id, updated, 3).memberIds, updated.memberIds);
  assert.deepEqual(s.updateBookmarkById(id, bookmark.id, { memberIds: [] }, 4).bookmark.memberIds, []);
});

test('store：v7 升级保留范围和版本，坐标独立保存、覆盖、清空', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-v7-'));
  const dbPath = path.join(dir, 'old.db');
  let s = openStore({ dbPath });
  t.after(() => { s.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { id } = s.upsertProject({ path: PROJ_A, name: 'alpha' });
  const { bookmark } = s.saveBookmark(id, { name: '换挡', roots: ['a.c::f1'] });
  s.db.exec('ALTER TABLE bookmark DROP COLUMN positions; PRAGMA user_version = 7');
  s.close();
  s = openStore({ dbPath });
  assert.equal(s.version, 11);
  assert.deepEqual(s.listBookmarks(id), [bookmark]);
  const positions = [['a.c::f1', 200.5, 301]];
  const write = (patch, rev) => s.updateBookmarkById(id, bookmark.id, patch, rev).bookmark;
  assert.deepEqual(write({ positions: [...positions, ['bad', NaN, 3]] }, 1).positions, positions);
  assert.deepEqual(write({ up: 2 }, 2).positions, positions);
  assert.equal(write({ positions: [] }, 3).positions, undefined);
  s.db.exec('ALTER TABLE bookmark DROP COLUMN omitted; PRAGMA user_version = 8');
  s.close();
  s = openStore({ dbPath });
  assert.equal(s.version, 11);
  assert.equal(s.listBookmarks(id)[0].omitted, undefined);
  const omitted = ['e:a->b:5', 'n:a.c::b'];
  assert.deepEqual(write({ omitted }, 4).omitted, omitted);
  assert.deepEqual(write({ up: 3 }, 5).omitted, omitted);
  assert.equal(write({ omitted: [] }, 6).omitted, undefined);
});

test('store：v10 升级到 v11 固化异常 created_at，改名/更新/覆盖/导入均不洗白', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-v10-'));
  const dbPath = path.join(dir, 'old.db');
  let s = openStore({ dbPath });
  t.after(() => { s.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); });
  const { id } = s.upsertProject({ path: PROJ_A, name: 'alpha' });
  const tBase = Date.UTC(2025, 5, 1, 10, 0);
  const { bookmark: odd } = s.saveBookmark(id, { name: '异常时间', roots: ['a.c::f1'] });
  s.db.prepare('UPDATE bookmark SET created_at = ?, updated_at = ? WHERE id = ?').run(tBase + 10 * 60_000, tBase, odd.id);
  s.db.exec('ALTER TABLE bookmark DROP COLUMN description; ALTER TABLE bookmark DROP COLUMN created_at_reliable; PRAGMA user_version = 10');
  s.close();

  s = openStore({ dbPath });
  assert.equal(s.version, 11);
  assert.equal(s.db.prepare('SELECT created_at_reliable FROM bookmark WHERE id = ?').get(odd.id).created_at_reliable, 0);
  assert.equal(s.getBookmark(id, odd.id).createdAt, null);
  const renamed = s.renameBookmark(id, odd.id, '异常时间_改名', '改简介');
  assert.equal(renamed.createdAt, null);
  const updated = s.updateBookmarkById(id, odd.id, { roots: ['a.c::f2'] }, renamed.revision).bookmark;
  assert.equal(updated.createdAt, null);
  const overwritten = s.saveBookmark(id, { name: '异常时间_改名', roots: ['a.c::f3'] }).bookmark;
  assert.equal(overwritten.createdAt, null);
  const imported = s.saveBookmark(id, {
    name: '导入异常时间',
    roots: ['a.c::f4'],
    createdAt: tBase + 10 * 60_000,
    updatedAt: tBase,
    fromImport: true,
  }).bookmark;
  assert.equal(imported.createdAt, null);
});
