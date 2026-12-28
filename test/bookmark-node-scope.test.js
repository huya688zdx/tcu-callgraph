/**
 * 书签节点级隔离验收测试（独立临时工程，不改动仓库示例）。
 *
 * 覆盖场景：
 * 1. 共用入口 Task(A, B) 的书签甲（Task+A）、乙（Task+B）、丙（A）切换、刷新、追加、局部移出互不污染；
 * 2. 工程级隐藏（POST /api/delete）保持全局语义，跨书签生效，恢复后各自回归；
 * 3. 显式 0 层节点集在源码新增调用 D 重扫后不自动扩散；
 * 4. 携带 memberIds 的书签在源码新增调用 D 后不得漏出 D，清空 omitted 不得放回未声明的 B；
 * 5. 未携带 memberIds 的原始 scope 兼容读取，且新保存书签自动固化 memberIds 快照；
 * 6. POST /api/view 支持从 JSON body 读取 up/down；
 * 7. 原成员局部移出后保存再重开清除 omitted，仍仅恢复原成员，不带回 B/D。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchServer } from '../scripts/lib/server.mjs';

const fn = (name) => 'main.c::' + name;
const nodeNames = (view) => view.nodes.map((n) => n.id.split('::').pop()).sort();

const INITIAL_SOURCE = `
void A(void) {}
void B(void) {}
void C(void) {}
void Task(void) { A(); B(); }
`;

const WITH_D_SOURCE = `
void A(void) {}
void B(void) {}
void C(void) {}
void D(void) {}
void Task(void) { A(); B(); D(); }
`;

/** 启动隔离的临时 C 工程服务并绑定清理函数 */
async function openScopeProject(t, source = INITIAL_SOURCE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-bm-scope-'));
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, 'main.c'), source);
  const dbPath = path.join(dir, 'callgraph.db');

  let srv;
  t.after(async () => {
    await srv?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  srv = await launchServer({ target: proj, dbPath });

  const makeApi = (baseUrl) => {
    const request = async (p, options) => {
      const response = await fetch(baseUrl + p, options);
      assert.ok(response.ok, (options?.method || 'GET') + ' ' + p + ' HTTP ' + response.status);
      return response.json();
    };
    const get = (p) => request(p);
    const post = (p, body) =>
      request(p, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    // 与前端 web/lib/api.js 一致：up/down/groupMode 放在 query string
    const viewOf = (scope) => {
      const q = new URLSearchParams({
        up: String(scope.up ?? 1),
        down: String(scope.down ?? 1),
        groupMode: scope.groupMode || 'file',
      });
      return post('/api/view?' + q.toString(), {
        roots: scope.roots || [],
        vars: scope.vars || [],
        hiddenVars: scope.hiddenVars || [],
        expansions: scope.expansions || [],
        omitted: scope.omitted || [],
        ...(scope.memberIds !== undefined && { memberIds: scope.memberIds }),
      });
    };
    return { get, post, viewOf };
  };

  let api = makeApi(srv.baseUrl);
  return {
    get api() { return api; },
    async recode(nextSource) {
      await srv.close();
      srv = null;
      fs.writeFileSync(path.join(proj, 'main.c'), nextSource);
      srv = await launchServer({ target: proj, dbPath });
      api = makeApi(srv.baseUrl);
    },
  };
}

/** 创建甲（Task+A）、乙（Task+B）、丙（A）三个共享节点的书签 */
async function seedBookmarks(api) {
  const rA = await api.post('/api/bookmarks', {
    name: '甲', roots: [fn('Task')], up: 0, down: 1, omitted: ['n:' + fn('B')],
  });
  const rB = await api.post('/api/bookmarks', {
    name: '乙', roots: [fn('Task')], up: 0, down: 1, omitted: ['n:' + fn('A')],
  });
  const rC = await api.post('/api/bookmarks', {
    name: '丙', roots: [fn('A')], up: 0, down: 0, omitted: [],
  });
  return { bmA: rA.bookmark, bmB: rB.bookmark, bmC: rC.bookmark };
}

test('切换、刷新、追加和局部移出 A 均不影响乙和丙的节点集合', async (t) => {
  const ctx = await openScopeProject(t);
  const { bmA, bmB, bmC } = await seedBookmarks(ctx.api);

  // 初始切换
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmA)), ['A', 'Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmB)), ['B', 'Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmC)), ['A']);

  // 模拟保存页面并刷新恢复甲
  const project = await ctx.api.get('/api/project');
  const saveRes = await ctx.api.post('/api/page', {
    projectId: project.id,
    roots: bmA.roots, up: bmA.up, down: bmA.down,
    group: true, groupMode: 'file', vars: [], hiddenVars: [],
    expansions: [], omitted: bmA.omitted, empty: false,
    ...(bmA.memberIds !== undefined && { memberIds: bmA.memberIds }),
    activeBookmark: { id: bmA.id, name: bmA.name, revision: bmA.revision },
  });
  assert.equal(saveRes.ok, true);
  const { page: savedA } = await ctx.api.get('/api/page?saved=1');
  assert.deepEqual(savedA.omitted, ['n:' + fn('B')]);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(savedA)), ['A', 'Task']);

  // 在甲追加 C（0 层局部展开）并局部移出 A，乙和丙不应受影响
  const bmAPlusC = { ...bmA, expansions: [{ root: fn('C'), up: 0, down: 0 }] };
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmAPlusC)), ['A', 'C', 'Task']);
  const bmAWithoutA = { ...bmAPlusC, omitted: [...bmAPlusC.omitted, 'n:' + fn('A')] };
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmAWithoutA)), ['C', 'Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmB)), ['B', 'Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmC)), ['A']);
});

test('工程级隐藏 A 保持全局语义，恢复后各书签回到原有节点', async (t) => {
  const ctx = await openScopeProject(t);
  const { bmA, bmB, bmC } = await seedBookmarks(ctx.api);

  await ctx.api.post('/api/delete', { nodes: [fn('A')] });
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmA)), ['Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmB)), ['B', 'Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmC)), []);

  await ctx.api.post('/api/delete', { nodes: [fn('A')], restore: true });
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmA)), ['A', 'Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmB)), ['B', 'Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmC)), ['A']);
});

test('显式 0 层节点集在源码新增调用 D 重扫后不自动扩散', async (t) => {
  const ctx = await openScopeProject(t);
  const { bookmark } = await ctx.api.post('/api/bookmarks', {
    name: '甲精确',
    roots: [fn('Task')],
    up: 0,
    down: 0,
    expansions: [{ root: fn('A'), up: 0, down: 0 }],
    omitted: [],
  });
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bookmark)), ['A', 'Task']);

  await ctx.recode(WITH_D_SOURCE);
  const { list } = await ctx.api.get('/api/bookmarks');
  const reloaded = list.find((b) => b.name === '甲精确');
  assert.deepEqual(nodeNames(await ctx.api.viewOf(reloaded)), ['A', 'Task']);
});

test('携带 memberIds 的书签在源码新增 D 后不扩散，且显式追加 C 仍可用', async (t) => {
  const ctx = await openScopeProject(t);
  const rA = await ctx.api.post('/api/bookmarks', {
    name: '甲固定', roots: [fn('Task')], up: 0, down: 1, omitted: [], memberIds: [fn('Task'), fn('A')],
  });
  const rB = await ctx.api.post('/api/bookmarks', {
    name: '乙固定', roots: [fn('Task')], up: 0, down: 1, omitted: [], memberIds: [fn('Task'), fn('B')],
  });
  assert.deepEqual(rA.bookmark.memberIds, [fn('A'), fn('Task')]);
  assert.deepEqual(rB.bookmark.memberIds, [fn('B'), fn('Task')]);

  // 源码新增 Task->D 重扫后仍限定在 memberIds
  await ctx.recode(WITH_D_SOURCE);
  const { list } = await ctx.api.get('/api/bookmarks');
  const bmA = list.find((b) => b.name === '甲固定');
  const bmB = list.find((b) => b.name === '乙固定');
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmA)), ['A', 'Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmB)), ['B', 'Task']);

  // 刷新透传 memberIds 后仍不漏出 D / B
  const project = await ctx.api.get('/api/project');
  await ctx.api.post('/api/page', {
    projectId: project.id,
    roots: bmA.roots, up: bmA.up, down: bmA.down,
    group: true, groupMode: 'file', vars: [], hiddenVars: [],
    expansions: [], omitted: bmA.omitted, memberIds: bmA.memberIds, empty: false,
    activeBookmark: { id: bmA.id, name: bmA.name, revision: bmA.revision },
  });
  const { page: savedA } = await ctx.api.get('/api/page?saved=1');
  assert.deepEqual(savedA.memberIds, [fn('A'), fn('Task')]);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(savedA)), ['A', 'Task']);

  // 显式追加 C 仍可用，且局部移出 A 再清空 omitted 不放回未声明的 B/D
  const withC = { ...bmA, expansions: [{ root: fn('C'), up: 0, down: 0 }] };
  assert.deepEqual(nodeNames(await ctx.api.viewOf(withC)), ['A', 'C', 'Task']);
  const withoutA = { ...withC, omitted: ['n:' + fn('A')] };
  assert.deepEqual(nodeNames(await ctx.api.viewOf(withoutA)), ['C', 'Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf({ ...withoutA, omitted: [] })), ['A', 'C', 'Task']);
});

test('未携带 memberIds 的原始 scope 保持兼容读取，新保存书签自动固化快照', async (t) => {
  const ctx = await openScopeProject(t);
  // 省略 memberIds 直接调 /api/view：兼容旧规则
  assert.deepEqual(
    nodeNames(await ctx.api.viewOf({ roots: [fn('Task')], up: 0, down: 1, omitted: ['n:' + fn('B')] })),
    ['A', 'Task']
  );
  assert.deepEqual(
    nodeNames(await ctx.api.viewOf({ roots: [fn('Task')], up: 0, down: 1, omitted: ['n:' + fn('A')] })),
    ['B', 'Task']
  );
  // 新 POST /api/bookmarks 即使未传 memberIds，也会按当前有效范围自动生成快照
  const { bmA, bmB } = await seedBookmarks(ctx.api);
  assert.deepEqual(bmA.memberIds, [fn('A'), fn('Task')]);
  assert.deepEqual(bmB.memberIds, [fn('B'), fn('Task')]);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmA)), ['A', 'Task']);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(bmB)), ['B', 'Task']);
});

test('POST /api/view 应尊重 JSON body 中的 up/down 层数', async (t) => {
  const ctx = await openScopeProject(t);
  const view = await ctx.api.post('/api/view', {
    roots: [fn('A')], up: 0, down: 0, expansions: [], omitted: [],
  });
  assert.deepEqual(nodeNames(view), ['A']);
});

test('原成员局部移出 A 后保存、重扫并重开清除 omitted，仅恢复 A 不带回 B/D', async (t) => {
  const ctx = await openScopeProject(t);
  const created = await ctx.api.post('/api/bookmarks', {
    name: '甲保留原成员',
    roots: [fn('Task')],
    up: 0,
    down: 1,
    expansions: [{ root: fn('C'), up: 0, down: 0 }],
    omitted: ['n:' + fn('B')],
    memberIds: [fn('Task'), fn('A'), fn('C')],
  });
  const bm = created.bookmark;
  assert.deepEqual(bm.memberIds, [fn('A'), fn('C'), fn('Task')]);

  // 局部移出 A 后原地更新保存（模拟前端 currentViewScope 透传原 memberIds 与新 omitted）
  const updated = await ctx.api.post('/api/bookmarks/update', {
    id: bm.id,
    expectedRevision: bm.revision,
    roots: bm.roots,
    up: bm.up,
    down: bm.down,
    groupMode: bm.groupMode,
    vars: bm.vars,
    hiddenVars: bm.hiddenVars,
    expansions: bm.expansions,
    memberIds: bm.memberIds,
    omitted: ['n:' + fn('B'), 'n:' + fn('A')],
  });
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.bookmark.memberIds, [fn('A'), fn('C'), fn('Task')]);

  // 源码新增调用 D 后重扫并重开
  await ctx.recode(WITH_D_SOURCE);
  const { list } = await ctx.api.get('/api/bookmarks');
  const reopened = list.find((b) => b.id === bm.id);
  assert.deepEqual(nodeNames(await ctx.api.viewOf(reopened)), ['C', 'Task']);

  // 清除 omitted 恢复：只找回原成员 A，不得带回 B/D
  assert.deepEqual(nodeNames(await ctx.api.viewOf({ ...reopened, omitted: [] })), ['A', 'C', 'Task']);
});
