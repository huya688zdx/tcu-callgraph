import { usesGroups, normalizeMode as resolveGroupMode } from '../../web/lib/layout-mode.js';
/**
 * 本地持久化层：单个 SQLite 库，按工程隔离。
 *
 * 为什么不是 JSON 文件：
 * - 一个 overlay.json 装不下多个工程，节点 id 又是「文件::函数」，换个工程同名文件就串味；
 * - 时间轴需要按 (project, ts) 翻页查询，JSON 每次都得全量解析。
 *
 * 为什么用 node:sqlite 而不是 better-sqlite3：
 * 内置模块零依赖，不需要按 Electron ABI 重编译原生模块。
 *
 * 数据分层原则（见 docs/superpowers/specs/2026-10-22-persistence-design.md）：
 * 只存「输入」——标注、删除、手工布局、视图参数、操作事件；
 * 不存「派生」——自动布局坐标、路由折线、文件框几何都由这些输入算出来。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { packModel, unpackModel } from './model-cache.js';
import { unpack } from './pack.js';
import { codeStamp } from './code-stamp.js';
import { externalDependenciesCurrent } from './parsers/clang-config.js';
import { analysisJob } from './analysis-jobs.js';
import { DatabaseSync } from 'node:sqlite';
import { normalizeExpansions } from './expansion.js';
import { resolveDbPath } from './data-dir.js';
export { resolveDbPath };

import { normalizePositions, positionFields, omittedFields, memberFields } from './positions.js';

const SCHEMA_VERSION = 11;

const MIN_RELIABLE_TS = Date.UTC(2000, 0, 1);
const validTimestamp = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= MIN_RELIABLE_TS ? Math.trunc(v) : null);
const isReliableCreated = (createdAt, updatedAt, flag = 1) => {
  if (flag === 0) return false;
  const c = validTimestamp(createdAt);
  if (c === null) return false;
  const u = validTimestamp(updatedAt);
  return u === null || c <= u + 60_000;
};
const cleanDescription = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '').trimEnd();

export { resolveGroupMode };

/**
 * v2 新增的表：书签。
 * 单独抽成常量，SCHEMA（新库全量建）和 migrate 的 v1→v2 分支（老库补差量）
 * 都引用同一份 DDL——两处各写一遍，改表时漏掉一边就会出现
 * 「新库能用、老库报 no such table」，这类错只有老用户会踩到。
 */
const BOOKMARK_DDL = `
CREATE TABLE IF NOT EXISTS bookmark (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  roots       TEXT NOT NULL DEFAULT '[]',
  up          INTEGER NOT NULL DEFAULT 1,
  down        INTEGER NOT NULL DEFAULT 1,
  grouped     INTEGER NOT NULL DEFAULT 1,
  group_mode  TEXT,
  vars        TEXT NOT NULL DEFAULT '[]',
  hidden_vars TEXT NOT NULL DEFAULT '[]',
  expansions  TEXT NOT NULL DEFAULT '[]',
  positions   TEXT NOT NULL DEFAULT '[]',
  omitted     TEXT NOT NULL DEFAULT '[]',
  member_ids  TEXT,
  description TEXT NOT NULL DEFAULT '',
  created_at_reliable INTEGER NOT NULL DEFAULT 1,
  revision    INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (project_id, name)
);
CREATE INDEX IF NOT EXISTS bookmark_by_project ON bookmark(project_id, updated_at DESC);
`;

/**
 * v7 新增的表：离开画布时没保存的改动，每份画布一行，canvas 是画布的编号。
 * 同一个书签可以有几份（恢复过历史、几个窗口各改各的），谁也不顶掉谁。bookmark_id = 0 是未命名画布；
 * 它不设外键：书签删掉后草稿仍要留着，name 用来说明它原来属于谁。base_* 是改动所依据的书签版本。
 * copy_of：另一个窗口接着那份画布、自己没改过，这一行只是它的副本。
 */
const DRAFT_DDL = `
CREATE TABLE IF NOT EXISTS view_draft (
  project_id    INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  canvas        TEXT NOT NULL,
  bookmark_id   INTEGER NOT NULL DEFAULT 0,
  scope         TEXT NOT NULL,
  name          TEXT,
  base_scope    TEXT,
  base_revision INTEGER,
  cam           TEXT,
  copy_of       TEXT,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (project_id, canvas)
);
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS project (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  path        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  fingerprint TEXT,
  git_remote  TEXT,
  git_commit  TEXT,
  created_at  INTEGER NOT NULL,
  opened_at   INTEGER NOT NULL,
  pinned      INTEGER NOT NULL DEFAULT 0,
  note        TEXT,
  cover       TEXT
);

CREATE TABLE IF NOT EXISTS annotation (
  project_id  INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  data        TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, target_kind, target_id)
);

CREATE TABLE IF NOT EXISTS deleted (
  project_id  INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  PRIMARY KEY (project_id, target_kind, target_id)
);

CREATE TABLE IF NOT EXISTS layout (
  project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  view_key   TEXT NOT NULL,
  mode       TEXT NOT NULL,
  nodes      TEXT NOT NULL DEFAULT '{}',
  edges      TEXT NOT NULL DEFAULT '{}',
  manual     TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, view_key, mode)
);

CREATE TABLE IF NOT EXISTS view_state (
  project_id INTEGER PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
  roots      TEXT,
  up         INTEGER,
  down       INTEGER,
  grouped    INTEGER,
  zoom       REAL,
  pan_x      REAL,
  pan_y      REAL,
  selected   TEXT,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS event (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  ts         INTEGER NOT NULL,
  seq        INTEGER NOT NULL DEFAULT 0,
  actor      TEXT NOT NULL DEFAULT 'user',
  op         TEXT NOT NULL,
  target     TEXT,
  before     TEXT,
  after      TEXT,
  ctx        TEXT
);
CREATE INDEX IF NOT EXISTS event_by_project ON event(project_id, ts, seq);
CREATE INDEX IF NOT EXISTS event_by_project_id ON event(project_id, id DESC);

CREATE TABLE IF NOT EXISTS snapshot (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  ts         INTEGER NOT NULL,
  label      TEXT,
  kind       TEXT NOT NULL DEFAULT 'auto',
  event_id   INTEGER,
  state      BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS parse_cache (
  fingerprint TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL,
  stats       TEXT,
  model       BLOB
);

${BOOKMARK_DDL}
${DRAFT_DDL}

CREATE TABLE IF NOT EXISTS setting (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const nowMs = () => Date.now();

/** 空 overlay：与旧 out/overlay.json 结构保持一致，前端和 buildView 都不用改 */
export const emptyOverlay = () => ({
  nodes: {},
  edges: {},
  notes: [],
  deleted: { nodes: {}, edges: {} },
  layout: {},
});

/**
 * 工程内容指纹：文件清单 + 字节数的 hash。
 * 不用 mtime 是因为它会被 git checkout / 复制目录整体刷新，误报太多；
 * 不读文件内容是因为大工程每次启动全量读一遍代价太高。
 * 纯注释改动不会改变指纹——那种改动本来也不改变调用图。
 */
export function fingerprintFiles(files = []) {
  const h = createHash('sha1');
  const list = [...files].filter((f) => !f.manual).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const f of list) {
    h.update(`${f.rel}\u0000${f.bytes}\u0000${f.isHeader ? 1 : 0}\n`);
  }
  return h.digest('hex');
}

/**
 * 解析缓存的 key。
 * 和工程指纹分开：用完整的 mtime 和 ctime 区分等长改写及恢复 mtime 的文件。
 * 工程指纹不带时间戳，是为了避免 git checkout 之类的
 * 时间戳抖动让界面上一直挂个「代码已变更」的星号。
 */
export function cacheKey(files = [], focus = '', parserKey = 'builtin') {
  const h = createHash('sha1');
  // 解析代码本身也算进去，改了提取或链接规则不必再手工改版本号。
  h.update(`model\0${codeStamp(new URL('./index.js', import.meta.url))}\0`);
  if (parserKey !== 'builtin') h.update(`parser\u0000${parserKey}\n`);
  const list = [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const f of list) {
    h.update(`${f.rel}\u0000${f.bytes}\u0000${f.mtimeMs ?? 0}\u0000${f.ctimeMs ?? 0}\u0000${f.isHeader ? 1 : 0}\n`);
  }
  if (focus) h.update(`focus\u0000${focus}\n`);
  return h.digest('hex');
}

const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

const str = (s) => JSON.stringify(s ?? null);

const encodeMembers = ids => ids == null ? null : str(memberFields(ids).memberIds);
const toBookmark = (r) => {
  const updatedAt = validTimestamp(r.updated_at);
  const rawCreated = validTimestamp(r.created_at);
  // 旧库迁移或导入缺失/异常的时间戳不冒充真实创建时间，交前端明确显示「未知」。
  const reliable = isReliableCreated(r.created_at, r.updated_at, r.created_at_reliable);
  return {
    id: r.id,
    name: r.name,
    description: String(r.description || ''),
    roots: parse(r.roots, []),
    up: r.up,
    down: r.down,
    group: !!r.grouped,
    groupMode: resolveGroupMode(r.group_mode, !!r.grouped),
    vars: parse(r.vars, []),
    hiddenVars: parse(r.hidden_vars, []),
    expansions: parse(r.expansions, []),
    ...positionFields(parse(r.positions, [])),
    ...omittedFields(parse(r.omitted, [])),
    ...memberFields(parse(r.member_ids, null)),
    revision: Number(r.revision) || 1,
    createdAt: reliable ? rawCreated : null,
    updatedAt,
  };
};

const toDraft = (r) => ({
  canvas: r.canvas,
  bookmarkId: r.bookmark_id,
  name: r.name || '',
  scope: parse(r.scope, {}),
  baseFingerprint: r.base_scope,
  baseRevision: r.base_revision,
  cam: parse(r.cam, null),
  copyOf: r.copy_of,
  updatedAt: r.updated_at,
});

const toEvent = (r) => ({
  id: r.id,
  ts: r.ts,
  seq: r.seq,
  actor: r.actor,
  op: r.op,
  target: r.target,
  before: parse(r.before, null),
  after: parse(r.after, null),
  ctx: parse(r.ctx, null),
});

const cnt = (v) => (Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 0);

/**
 * 时间轴一行的轻量摘要。
 * 前端拿它渲染「main.c::main → 追加 · 备注「…」」这种文案，
 * 不需要完整的 before/after——那才是列表卡顿的来源。
 */
function briefOf(e) {
  const a = e.after || {};
  const brief = {};
  if ((e.op === 'view.snapshot' || e.op === 'view.clear' || e.op === 'view.checkpoint') && a.view) {
    const { roots = [], expansions = [], vars = [], empty } = a.view;
    return {
      count: new Set([...roots, ...expansions.map(({ root }) => root)]).size,
      roots: roots.length,
      vars: vars.length,
      empty: !!empty,
      label: e.ctx?.checkpointName || e.ctx?.label || '',
      ...(e.op === 'view.checkpoint' && e.ctx?.bookmarkName && { bookmarkName: e.ctx.bookmarkName }),
      ...(e.op === 'view.checkpoint' && e.ctx?.diffSummary && { diffSummary: e.ctx.diffSummary }),
    };
  }
  // 会话导入的 after 是整份 overlay（回放要用），直接数节点会得出
  // 「导入后一共有多少个节点」，那不是用户想看的；改用随事件带的 summary
  if (e.op === 'session.import') {
    const s = a.summary || {};
    brief.import = {
      annotations: Number(s.annotations) || 0,
      layout: Number(s.layout) || 0,
      bookmarks: Number(s.bookmarks) || 0,
    };
    if (s.sameCode === false) brief.codeMismatch = 1;
    return brief;
  }
  if (a.change !== undefined) brief.change = a.change;
  if (a.note !== undefined) brief.note = String(a.note).slice(0, 80);
  if (a.tag !== undefined) brief.tag = String(a.tag).slice(0, 40);
  if (a.color !== undefined) brief.color = 1;
  const n = cnt(a.nodes);
  const m = cnt(a.edges);
  if (n) brief.nodes = n;
  if (m) brief.edges = m;
  if (Array.isArray(a.manual) && a.manual.length) brief.manual = a.manual.length;
  if (a.clear) brief.clear = 1;
  if (e.op === 'orphan.purge') {
    brief.total =
      cnt(a.annotations) +
      cnt(a.deleted) +
      cnt(a.layoutSlots) +
      (a.layoutNodes || []).reduce((s, x) => s + cnt(x.ids), 0);
  }
  if (e.op === 'bookmark.save') {
    if (Array.isArray(a.roots)) brief.roots = a.roots.length;
    if (a.revision) brief.revision = a.revision;
    if (e.ctx?.action) brief.action = e.ctx.action;
    if (e.ctx?.diffSummary) brief.diffSummary = e.ctx.diffSummary;
  }
  return brief;
}

function clearArrangedPositions(nodes, groupMode) {
  for (const [id, position] of Object.entries(nodes)) {
    if (position?.arrangedFor === groupMode) delete nodes[id];
  }
}

/** 把一条事件应用到 overlay 上（时间轴回放的唯一入口，必须和写接口一一对应） */
function applyEvent(ov, e) {
  const after = e.after || {};
  switch (e.op) {
    // 携带全量状态的节点：直接整体替换
    case 'view.checkpoint': // 普通检查点只记范围；恢复前的检查点还携带完整现场。
    case 'baseline':
    case 'restore_point':
    case 'manual.variable.bind':
    case 'variable.rebind':
    case 'import':
    // 会话导入同样是「把这一刻的整个状态钉下来」：它的 after 里带着导入后的
    // 全量 overlay，不回放的话 at=这一刻 会显示成导入前的样子，
    // restore 还会把导入进来的标注一起抹掉
    case 'session.import': {
      if (!after.nodes && !after.layout && !after.deleted) return;
      ov.nodes = { ...(after.nodes || {}) };
      ov.edges = { ...(after.edges || {}) };
      ov.deleted = {
        nodes: { ...((after.deleted || {}).nodes || {}) },
        edges: { ...((after.deleted || {}).edges || {}) },
      };
      ov.layout = { ...(after.layout || {}) };
      // 旧版 AI 撤销不修改手工定义，但快照漏记了它们，须沿用此前回放到的定义。
      const legacyUndo = e.op === 'restore_point' && e.target?.startsWith('ai-undo#') && !Object.hasOwn(after, 'manualNodes');
      const definitions = legacyUndo ? ov.manualNodes : after.manualNodes;
      ov.manualNodes = definitions && typeof definitions === 'object' ? { ...definitions } : {};
      return;
    }
    case 'node.annotate':
    case 'edge.annotate': {
      const bucket = e.op === 'node.annotate' ? ov.nodes : ov.edges;
      const { view, ...annotation } = after;
      const merged = { ...(bucket[e.target] || {}), ...annotation };
      for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
      if (Object.keys(merged).length) bucket[e.target] = merged;
      else delete bucket[e.target];
      return;
    }
    case 'labels.renumber': {
      // after = { edgeKey: 重排后的整组 labels }，与 edge.annotate 同一套键级合并
      for (const [k, labels] of Object.entries(after)) {
        if (!Array.isArray(labels)) continue;
        const merged = { ...(ov.edges[k] || {}), labels, label: null };
        for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
        if (Object.keys(merged).length) ov.edges[k] = merged;
        else delete ov.edges[k];
      }
      return;
    }
    case 'delete': {
      for (const id of after.nodes || []) ov.deleted.nodes[id] = 1;
      for (const k of after.edges || []) ov.deleted.edges[k] = 1;
      return;
    }
    case 'delete.restore': {
      for (const id of after.nodes || []) delete ov.deleted.nodes[id];
      for (const k of after.edges || []) delete ov.deleted.edges[k];
      return;
    }
    case 'delete.clear': {
      ov.deleted = { nodes: {}, edges: {} };
      return;
    }
    case 'layout.save':
    case 'layout.clear': {
      for (const key of after.clearedLegacyManual || []) {
        if (ov.layout[key]) ov.layout[key].manual = [];
      }
      if (e.op === 'layout.clear' && !after.resetPositions) {
        delete ov.layout[e.target];
        return;
      }
      const slot = ov.layout[e.target] || { nodes: {}, edges: {}, manual: [] };
      if (after.resetPositions) clearArrangedPositions(slot.nodes, after.resetPositions);
      if (after.nodes) Object.assign(slot.nodes, after.nodes);
      if (after.edges) Object.assign(slot.edges, after.edges);
      if (after.manual) slot.manual = after.manual;
      ov.layout[e.target] = slot;
      return;
    }
    case 'manual.node.add': {
      ov.manualNodes = ov.manualNodes || {};
      if (e.target && after && typeof after === 'object') {
        ov.manualNodes[e.target] = {
          id: e.target,
          kind: after.kind === 'var' ? 'var' : 'fn',
          file: after.file || '',
          name: after.name || '',
          typeText: after.typeText || '',
        };
      }
      return;
    }
    case 'manual.node.delete': {
      ov.manualNodes = ov.manualNodes || {};
      delete ov.manualNodes[e.target];
      if (!after?.keptSourceSymbol) {
        delete ov.nodes[e.target];
        delete ov.deleted.nodes[e.target];
        for (const slot of Object.values(ov.layout || {})) {
          if (Array.isArray(slot?.manual)) {
            slot.manual = slot.manual.filter((m) => m.from !== e.target && m.to !== e.target);
          }
        }
      }
      return;
    }
    case 'orphan.purge': {
      for (const a of after.annotations || []) {
        delete (a.kind === 'node' ? ov.nodes : ov.edges)[a.id];
      }
      for (const d of after.deleted || []) {
        delete (d.kind === 'node' ? ov.deleted.nodes : ov.deleted.edges)[d.id];
      }
      for (const s of after.layoutSlots || []) delete ov.layout[`${s.viewKey}::${s.mode}`];
      for (const n of after.layoutNodes || []) {
        const slot = ov.layout[`${n.viewKey}::${n.mode}`];
        if (slot) for (const id of n.ids) delete slot.nodes[id];
      }
      return;
    }
    default:
      // view.switch 之类的浏览事件不改变状态
      return;
  }
}

/**
 * 版本化迁移。
 * 新库直接跑全量 SCHEMA（永远是最新结构）；老库按版本号逐级补差量。
 * 每次加表都要：把 DDL 抽成常量（SCHEMA 与补差量分支共用）、补一条版本分支、
 * SCHEMA_VERSION 加一。
 *
 * 整段包在事务里：SQLite 的 DDL 是事务性的，中途失败会整体回滚，
 * user_version 不会被提前改写，下次启动还能从原版本重来。表都用
 * IF NOT EXISTS，所以就算不包事务也是幂等的，但事务能保证「要么全成、要么全无」。
 */
function migrate(db) {
  const row = db.prepare('PRAGMA user_version').get() || {};
  const cur = Number(row.user_version ?? 0);
  if (cur >= SCHEMA_VERSION) return cur;

  db.exec('BEGIN');
  try {
    if (cur < 1) {
      db.exec(SCHEMA); // 全量建表，含最新加的表
    } else {
      // v1 → v2：书签
      if (cur < 2) db.exec(BOOKMARK_DDL);
    }
    // v2 → v3：时间轴按 id 倒序翻页的索引。
    // 原来的 (project_id, ts, seq) 对「id < ? ORDER BY id DESC」帮不上忙，
    // 多工程共用一库时会退化成扫全表。
    // 放在 else 外面：cur=0 时 SCHEMA 已建过（IF NOT EXISTS 是空操作），
    // cur=1/2 的老库靠这一句补上。
    if (cur < 3) {
      db.exec('CREATE INDEX IF NOT EXISTS event_by_project_id ON event(project_id, id DESC);');
    }
    if (cur < 4 && !db.prepare('PRAGMA table_info(bookmark)').all().some((c) => c.name === 'expansions')) {
      db.exec("ALTER TABLE bookmark ADD COLUMN expansions TEXT NOT NULL DEFAULT '[]'");
    }
    if (cur < 5 && !db.prepare('PRAGMA table_info(bookmark)').all().some(c => c.name === 'group_mode')) {
      db.exec('ALTER TABLE bookmark ADD COLUMN group_mode TEXT');
    }
    if (cur < 6) {
      const cols = new Set(db.prepare('PRAGMA table_info(bookmark)').all().map(c => c.name));
      if (!cols.has('hidden_vars')) db.exec("ALTER TABLE bookmark ADD COLUMN hidden_vars TEXT NOT NULL DEFAULT '[]'");
      if (!cols.has('revision')) db.exec('ALTER TABLE bookmark ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
    }
    if (cur < 7) db.exec(DRAFT_DDL);
    if (cur < 8 && !db.prepare('PRAGMA table_info(bookmark)').all().some(c => c.name === 'positions')) {
      db.exec("ALTER TABLE bookmark ADD COLUMN positions TEXT NOT NULL DEFAULT '[]'");
    }
    if (cur < 9 && !db.prepare('PRAGMA table_info(bookmark)').all().some(c => c.name === 'omitted')) {
      db.exec("ALTER TABLE bookmark ADD COLUMN omitted TEXT NOT NULL DEFAULT '[]'");
    }
    if (cur < 10 && !db.prepare('PRAGMA table_info(bookmark)').all().some(c => c.name === 'member_ids')) {
      db.exec('ALTER TABLE bookmark ADD COLUMN member_ids TEXT');
    }
    if (cur < 11) {
      const cols = new Set(db.prepare('PRAGMA table_info(bookmark)').all().map(c => c.name));
      if (!cols.has('description')) db.exec("ALTER TABLE bookmark ADD COLUMN description TEXT NOT NULL DEFAULT ''");
      if (!cols.has('created_at_reliable')) db.exec('ALTER TABLE bookmark ADD COLUMN created_at_reliable INTEGER NOT NULL DEFAULT 1');
      db.exec(`UPDATE bookmark SET created_at_reliable = 0
        WHERE created_at < ${MIN_RELIABLE_TS} OR (updated_at >= ${MIN_RELIABLE_TS} AND created_at > updated_at + 60000)`);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 回滚失败时保留原始异常 */
    }
    throw err;
  }
  return SCHEMA_VERSION;
}

export function openStore({ dbPath, userData } = {}) {
  const file = resolveDbPath({ explicit: dbPath, userData });
  fs.mkdirSync(path.dirname(file), { recursive: true });

  const db = new DatabaseSync(file);
  // WAL：读写不互相阻塞，进程被强杀时也不会留下半截事务
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  // 默认 busy_timeout 是 0——撞上写锁立刻抛 SQLITE_BUSY 而不是等一等。
  // Electron 切工程时会「杀旧子进程 → 立刻起新进程」，两个进程短暂同时持有库，
  // 没有这个等待窗口就是启动即崩。5s 足够覆盖一次正常写入。
  db.exec('PRAGMA busy_timeout = 5000');
  const version = migrate(db);

  /**
   * 事务包装：回调抛错就回滚，避免事件写了而状态没写这种半截状态。
   * 可重入——已经在事务里时直接执行，由最外层提交。这样调用方可以放心把
   * 「改状态 + 记事件」包成一个事务，而不必关心内部方法自己是否也开了事务。
   */
  let txDepth = 0;
  const tx = (fn) => {
    if (txDepth > 0) return fn();
    txDepth++;
    db.exec('BEGIN');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 回滚失败时保留原始异常 */
      }
      throw err;
    } finally {
      txDepth--;
    }
  };

  // 动态 SQL（时间轴过滤条件组合太多，没法全写成固定语句），按 SQL 文本缓存 prepare 结果
  const stmtCache = new Map();
  const prep = (sql) => {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  };

  const buildEventQuery = (kind, projectId, { beforeId = 0, ops = [], q: query = '', level = '', bookmarkId = null, limit = 50 } = {}) => {
    const where = ['project_id = ?'];
    const params = [projectId];
    // 游标和 limit 都在这里再兜一次：调用方传进 NaN 的话，绑定到 SQL 里会变成
    // datatype mismatch（500），或者被当成 NULL 变成「不限条数」
    const cursor = Number(beforeId);
    if (kind === 'select' && Number.isFinite(cursor) && cursor > 0) {
      where.push('id < ?');
      params.push(cursor);
    }
    if (ops.length) {
      where.push(`op IN (${ops.map(() => '?').join(',')})`);
      params.push(...ops);
    }
    if (level === 'milestone') {
      where.push(
        "(op IN ('baseline','restore_point','session.import','bookmark.save','bookmark.delete','view.checkpoint','view.compose','view.clear') OR json_extract(ctx, '$.milestone') = 1)"
      );
    }
    if (bookmarkId !== null && bookmarkId !== undefined && bookmarkId !== '') {
      where.push("CAST(json_extract(ctx, '$.bookmarkId') AS TEXT) = ?");
      params.push(String(bookmarkId));
    }
    if (query) {
      where.push('(target LIKE ? OR after LIKE ? OR ctx LIKE ?)');
      params.push(`%${query}%`, `%${query}%`, `%${query}%`);
    }
    const body = where.join(' AND ');
    const safeLimit = Number.isFinite(Number(limit)) ? Math.max(1, Math.trunc(Number(limit))) : 50;
    if (kind === 'count') {
      return { sql: `SELECT COUNT(*) AS c FROM event WHERE ${body}`, params };
    }
    return {
      sql: `SELECT * FROM event WHERE ${body} ORDER BY id DESC LIMIT ?`,
      params: [...params, safeLimit],
    };
  };

  const q = {
    projectByPath: db.prepare('SELECT * FROM project WHERE path = ? COLLATE NOCASE'),
    projectById: db.prepare('SELECT * FROM project WHERE id = ?'),
    projectByFingerprint: db.prepare('SELECT * FROM project WHERE fingerprint = ? ORDER BY opened_at DESC'),
    projectInsert: db.prepare(
      `INSERT INTO project (path, name, fingerprint, git_remote, git_commit, created_at, opened_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ),
    projectTouch: db.prepare('UPDATE project SET opened_at = ?, fingerprint = COALESCE(?, fingerprint) WHERE id = ?'),
    projectList: db.prepare('SELECT * FROM project WHERE opened_at > 0 ORDER BY pinned DESC, opened_at DESC LIMIT ?'),
    projectRename: db.prepare('UPDATE project SET name = ? WHERE id = ?'),
    projectRemove: db.prepare('UPDATE project SET opened_at = 0 WHERE id = ?'),

    annList: db.prepare('SELECT target_id, data FROM annotation WHERE project_id = ? AND target_kind = ?'),
    annAll: db.prepare('SELECT target_kind, target_id, data FROM annotation WHERE project_id = ?'),
    annGet: db.prepare(
      'SELECT data FROM annotation WHERE project_id = ? AND target_kind = ? AND target_id = ?'
    ),
    annPut: db.prepare(
      `INSERT INTO annotation (project_id, target_kind, target_id, data, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, target_kind, target_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    ),
    annDel: db.prepare('DELETE FROM annotation WHERE project_id = ? AND target_kind = ? AND target_id = ?'),

    delList: db.prepare('SELECT target_id FROM deleted WHERE project_id = ? AND target_kind = ?'),
    delAll: db.prepare('SELECT target_kind, target_id FROM deleted WHERE project_id = ?'),
    delPut: db.prepare(
      'INSERT OR IGNORE INTO deleted (project_id, target_kind, target_id) VALUES (?, ?, ?)'
    ),
    delDel: db.prepare('DELETE FROM deleted WHERE project_id = ? AND target_kind = ? AND target_id = ?'),
    delClear: db.prepare('DELETE FROM deleted WHERE project_id = ?'),

    layoutList: db.prepare('SELECT view_key, mode, nodes, edges, manual FROM layout WHERE project_id = ?'),
    layoutGet: db.prepare('SELECT nodes, edges, manual FROM layout WHERE project_id = ? AND view_key = ? AND mode = ?'),
    layoutPut: db.prepare(
      `INSERT INTO layout (project_id, view_key, mode, nodes, edges, manual, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, view_key, mode) DO UPDATE SET
         nodes = excluded.nodes, edges = excluded.edges, manual = excluded.manual, updated_at = excluded.updated_at`
    ),
    layoutDel: db.prepare('DELETE FROM layout WHERE project_id = ? AND view_key = ? AND mode = ?'),

    eventInsert: db.prepare(
      `INSERT INTO event (project_id, ts, seq, actor, op, target, before, after, ctx)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),
    changeHistory: db.prepare(
      `SELECT op, target, actor, json_extract(ctx, '$.changesetId') AS turn,
              json_extract(before, '$.change') AS prior, json_extract(after, '$.change') AS current
       FROM event WHERE project_id = ? AND op IN ('node.annotate', 'edge.annotate')
         AND target IN (SELECT value FROM json_each(?))
         AND json_extract(before, '$.change') IS NOT json_extract(after, '$.change')
       ORDER BY id DESC`
    ),
    edgeLabelHistory: db.prepare(
      `SELECT target, actor, before, after FROM event
       WHERE project_id = ? AND op = 'edge.annotate' AND target IN (SELECT value FROM json_each(?))
       ORDER BY id DESC`
    ),
    eventList: db.prepare('SELECT * FROM event WHERE project_id = ? ORDER BY ts DESC, seq DESC LIMIT ?'),
    eventUpTo: db.prepare('SELECT * FROM event WHERE project_id = ? AND id <= ? ORDER BY id ASC'),
    eventViewsUpTo: db.prepare(
      `SELECT json_extract(after, '$.view') AS view FROM event
       WHERE project_id = ? AND id <= ? AND json_type(after, '$.view') = 'object' ORDER BY id ASC`
    ),
    eventCanvasBookmark: db.prepare(
      `SELECT COALESCE(json_extract(ctx, '$.bookmarkId'), json_extract(ctx, '$.canvasBookmarkId')) AS bookmark FROM event
       WHERE project_id = ? AND id <= ? AND json_type(after, '$.view') = 'object' ORDER BY id DESC LIMIT 1`
    ),
    eventMax: db.prepare('SELECT MAX(id) AS id FROM event WHERE project_id = ?'),
    eventExists: db.prepare('SELECT 1 FROM event WHERE project_id = ? AND id = ?'),
    eventGet: db.prepare('SELECT * FROM event WHERE project_id = ? AND id = ?'),
    eventMark: db.prepare(`UPDATE event SET ctx = json_set(COALESCE(ctx, '{}'), '$.changesetId', ?)
      WHERE project_id = ? AND id > ? AND actor = 'ai' AND json_extract(ctx, '$.changesetId') IS NULL
      AND (? IS NULL OR json_extract(ctx, '$.bookmarkId') = ?)`),
    // 早先的撤销记录只在 target 里留有编号的前 8 位。
    changesetUndone: db.prepare(`SELECT 1 FROM event WHERE project_id = ? AND op = 'restore_point' AND target = ?
      AND COALESCE(json_extract(ctx, '$.changesetId'), ?) = ? LIMIT 1`),
    canvasEventMax: db.prepare(`SELECT MAX(id) AS id FROM event WHERE project_id = ?
      AND op NOT IN ('bookmark.save', 'bookmark.delete', 'view.checkpoint', 'view.snapshot')
      AND (op != 'restore_point' OR COALESCE(json_extract(ctx, '$.canvasChanged'), 1) != 0)`),
    eventAnchor: db.prepare("SELECT id FROM event WHERE project_id = ? AND op = 'baseline' LIMIT 1"),
    eventDump: db.prepare('SELECT * FROM event WHERE project_id = ? ORDER BY id ASC LIMIT ?'),

    settingGet: db.prepare('SELECT value FROM setting WHERE key = ?'),
    settingPut: db.prepare(
      'INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ),

    cacheGet: db.prepare('SELECT model, stats FROM parse_cache WHERE fingerprint = ?'),
    cachePut: db.prepare(
      // 同毫秒内刷新同一份缓存也获得新的 rowid，供裁剪按实际写入先后排序。
      'INSERT OR REPLACE INTO parse_cache (fingerprint, created_at, stats, model) VALUES (?, ?, ?, ?)'
    ),
    cacheDel: db.prepare('DELETE FROM parse_cache WHERE fingerprint = ?'),
    cachePrune: db.prepare(
      'DELETE FROM parse_cache WHERE fingerprint NOT IN (SELECT fingerprint FROM parse_cache ORDER BY created_at DESC, rowid DESC LIMIT ?)'
    ),

    bmList: db.prepare('SELECT * FROM bookmark WHERE project_id = ? ORDER BY updated_at DESC'),
    bmById: db.prepare('SELECT * FROM bookmark WHERE project_id = ? AND id = ?'),
    bmByName: db.prepare('SELECT * FROM bookmark WHERE project_id = ? AND name = ?'),
    bmUpsert: db.prepare(
      `INSERT INTO bookmark (project_id, name, roots, up, down, grouped, group_mode, vars, hidden_vars, expansions, positions, omitted, member_ids, description, created_at_reliable, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(project_id, name) DO UPDATE SET
         roots = excluded.roots, up = excluded.up, down = excluded.down,
         grouped = excluded.grouped, group_mode = excluded.group_mode, vars = excluded.vars,
         hidden_vars = excluded.hidden_vars, expansions = excluded.expansions, positions = excluded.positions, omitted = excluded.omitted, member_ids = excluded.member_ids,
         description = CASE WHEN excluded.description != '' THEN excluded.description ELSE bookmark.description END,
         created_at_reliable = CASE
           WHEN bookmark.created_at_reliable = 0
             OR bookmark.created_at < ${MIN_RELIABLE_TS}
             OR (bookmark.updated_at >= ${MIN_RELIABLE_TS} AND bookmark.created_at > bookmark.updated_at + 60000)
           THEN 0
           ELSE bookmark.created_at_reliable
         END,
         revision = bookmark.revision + 1, updated_at = excluded.updated_at`
    ),
    bmRestore: db.prepare(
      `INSERT INTO bookmark (id, project_id, name, roots, up, down, grouped, group_mode, vars, hidden_vars,
        expansions, positions, omitted, member_ids, description, created_at_reliable, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
    ),
    bmUpdateById: db.prepare(
      `UPDATE bookmark
       SET name = ?, roots = ?, up = ?, down = ?, grouped = ?, group_mode = ?,
           vars = ?, hidden_vars = ?, expansions = ?, positions = ?, omitted = ?, member_ids = ?, description = ?, created_at_reliable = ?, revision = revision + 1, updated_at = ?
       WHERE project_id = ? AND id = ? RETURNING *`
    ),
    bmRename: db.prepare('UPDATE bookmark SET name = ?, description = ?, created_at_reliable = ?, revision = revision + 1, updated_at = ? WHERE project_id = ? AND id = ? RETURNING *'),
    bmDelete: db.prepare('DELETE FROM bookmark WHERE project_id = ? AND id = ?'),

    draftList: db.prepare('SELECT * FROM view_draft WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC'),
    draftGet: db.prepare('SELECT * FROM view_draft WHERE project_id = ? AND canvas = ?'),
    draftPut: db.prepare(
      `INSERT OR REPLACE INTO view_draft (project_id, canvas, bookmark_id, scope, name, base_scope, base_revision, cam, copy_of, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
    ),
    draftName: db.prepare('UPDATE view_draft SET name = ? WHERE project_id = ? AND bookmark_id = ?'),
    draftDelete: db.prepare('DELETE FROM view_draft WHERE project_id = ? AND canvas = ?'),
  };

  function writePackedModel(key, packed, keep, stats = null) {
    const { data, ...result } = packed;
    if (data) {
      q.cachePut.run(key, nowMs(), stats && JSON.stringify(stats), data);
      q.cachePrune.run(keep);
    }
    return result;
  }

  let seqInMs = 0;
  let lastTs = 0;

  const api = {
    file,
    version,
    db,
    /**
     * 把多个写操作合成一个事务（可嵌套）。
     * 调用方用它保证「状态 + 事件」同时落库：否则进程在两次提交之间退出，
     * 状态进了库、事件没进，回放出来的历史就和现状对不上，restore 会静默丢改动。
     */
    transaction: tx,

    /** 同一毫秒内的多条事件用 seq 排先后，保证时间轴顺序稳定 */
    nextStamp() {
      const ts = nowMs();
      seqInMs = ts === lastTs ? seqInMs + 1 : 0;
      lastTs = ts;
      return { ts, seq: seqInMs };
    },

    upsertProject({ path: projectPath, name, fingerprint, gitRemote, gitCommit }) {
      const abs = path.resolve(projectPath);
      // Windows 路径大小写不敏感，但 TEXT 的 UNIQUE 区分大小写：
      // 用户从资源管理器（S:\）和命令行（s:\）各打开一次，会得到两个工程、两套标注。
      // 查已有工程时用 COLLATE NOCASE 认成同一个，避免重复入库。
      const existing = q.projectByPath.get(abs);
      const ts = nowMs();
      if (existing) {
        q.projectTouch.run(ts, fingerprint ?? null, existing.id);
        return {
          ...existing,
          fingerprint: fingerprint ?? existing.fingerprint,
          opened_at: ts,
          isNew: false,
          // 上次会话记录的指纹：用来判断「代码在你上次打开之后变过没有」
          prevFingerprint: existing.fingerprint,
        };
      }
      const info = q.projectInsert.run(
        abs,
        name || path.basename(abs),
        fingerprint ?? null,
        gitRemote ?? null,
        gitCommit ?? null,
        ts,
        ts
      );
      return { ...q.projectById.get(info.lastInsertRowid), isNew: true, prevFingerprint: null };
    },

    getProject(id) {
      return q.projectById.get(id) || null;
    },

    getProjectByPath(dir) {
      return q.projectByPath.get(path.resolve(dir)) || null;
    },

    /** 路径变了但内容没变时用来认亲（第一阶段只提供查询，UI 后续接） */
    findByFingerprint(fp) {
      return fp ? q.projectByFingerprint.all(fp) : [];
    },

    listProjects(limit = 50) {
      return q.projectList.all(limit);
    },

    renameProject(id, name) {
      const clean = typeof name === 'string' ? name.trim() : '';
      if (!clean || clean.length > 80 || /[\x00-\x1f\x7f]/.test(clean)) throw new Error('工程名需为 1～80 个字符，不能含控制字符');
      q.projectRename.run(clean, id);
      return api.getProject(id);
    },

    /** opened_at 为 0 表示移出最近列表；再次打开路径时恢复，标注和历史全部保留。 */
    removeProject(id) {
      q.projectRemove.run(id);
    },

    loadOverlay(projectId) {
      const ov = emptyOverlay();
      for (const r of q.annList.all(projectId, 'node')) ov.nodes[r.target_id] = parse(r.data, {});
      for (const r of q.annList.all(projectId, 'edge')) ov.edges[r.target_id] = parse(r.data, {});
      for (const r of q.delList.all(projectId, 'node')) ov.deleted.nodes[r.target_id] = 1;
      for (const r of q.delList.all(projectId, 'edge')) ov.deleted.edges[r.target_id] = 1;
      for (const r of q.layoutList.all(projectId)) {
        ov.layout[`${r.view_key}::${r.mode}`] = {
          nodes: parse(r.nodes, {}),
          edges: parse(r.edges, {}),
          manual: parse(r.manual, []),
        };
      }
      return ov;
    },

    /** 读单条标注（库里没有就是空对象）。写事件时用它取真实的 before，别信内存镜像 */
    /** 只在旧编号与画布不同时回查一次。改颜色、拖位置等不改变文字的操作不改变编号来源。 */
    aiCallLabels(projectId, texts) {
      const pending = new Map(texts), ai = new Set();
      if (!pending.size) return ai;
      const callText = raw => {
        const data = parse(raw, null);
        return (data?.labels ?? [data?.label]).find(l => l?.preset === 'call')?.text;
      };
      for (const row of q.edgeLabelHistory.iterate(projectId, str([...pending.keys()]))) {
        if (!pending.has(row.target)) continue;
        const after = callText(row.after);
        if (after === callText(row.before)) continue;
        if (row.actor === 'ai' && after === pending.get(row.target)) ai.add(row.target);
        pending.delete(row.target);
        if (!pending.size) break;
      }
      return ai;
    },

    /** 追溯本地助手自动写入的差分分类。只撤回连续的自动分类，不改人工颜色、备注或连线标签。 */
    priorGitChanges(projectId, entries) {
      const pending = new Map(entries.map(item => [item.target, item]));
      const restored = new Map();
      if (!pending.size) return [];
      const undone = new Map();
      for (const row of q.changeHistory.iterate(projectId, str([...pending.keys()]))) {
        const item = pending.get(row.target);
        if (!item || row.op !== item.kind + '.annotate') continue;
        if (row.turn && !undone.has(row.turn)) undone.set(row.turn, this.changesetUndone(projectId, row.turn));
        if (undone.get(row.turn)) continue;
        // 只有本地助手的画布写入会登记 changesetId，手工标注与独立的 MCP 标注都要保留。
        if (row.actor !== 'ai' || !row.turn || item.change !== row.current) {
          pending.delete(row.target);
        } else {
          const prior = { ...item, change: row.prior };
          restored.set(row.target, prior);
          if (row.prior == null) pending.delete(row.target);
          else pending.set(row.target, prior);
        }
        if (!pending.size) break;
      }
      return [...restored.values()];
    },

    getAnnotation(projectId, kind, targetId) {
      return parse((q.annGet.get(projectId, kind, targetId) || {}).data, {});
    },

    /**
     * 写节点/边标注。data 里传 null 的字段表示清除该字段，
     * 传 undefined 表示不动——与旧接口「只 merge 传进来的键」保持一致。
     */
    setAnnotation(projectId, kind, targetId, data) {
      return tx(() => {
        const prev = parse((q.annGet.get(projectId, kind, targetId) || {}).data, {});
        const merged = { ...prev, ...data };
        for (const k of Object.keys(merged)) {
          if (merged[k] === null) delete merged[k];
        }
        merged.updatedAt = new Date().toISOString();
        q.annPut.run(projectId, kind, targetId, str(merged), nowMs());
        return merged;
      });
    },

    /** 删除 / 恢复函数与连线：只记 id，不动源码 */
    setDeleted(projectId, { nodes = [], edges = [] }, restore = false) {
      return tx(() => {
        for (const id of nodes) {
          if (restore) q.delDel.run(projectId, 'node', id);
          else q.delPut.run(projectId, 'node', id);
        }
        for (const k of edges) {
          if (restore) q.delDel.run(projectId, 'edge', k);
          else q.delPut.run(projectId, 'edge', k);
        }
        return {
          nodes: q.delList.all(projectId, 'node').length,
          edges: q.delList.all(projectId, 'edge').length,
        };
      });
    },

    clearDeleted(projectId) {
      q.delClear.run(projectId);
    },

    /** 读一个布局槽位；不存在时返回空槽，调用方不用判空 */
    getLayout(projectId, viewKey, mode) {
      const r = q.layoutGet.get(projectId, viewKey, mode);
      if (!r) return { nodes: {}, edges: {}, manual: [] };
      return { nodes: parse(r.nodes, {}), edges: parse(r.edges, {}), manual: parse(r.manual, []) };
    },

    /**
     * 写布局槽位。clear=true 清空该槽位，resetPositions 只清指定分组模式的 AI 坐标；其余按字段合并。
     * manual 是整体替换（它表示「当前视图里所有手工边」的完整集合）。
     */
    saveLayout(projectId, viewKey, mode, patch = {}) {
      return tx(() => {
        const slot = api.getLayout(projectId, viewKey, mode);
        if (patch.clear) {
          q.layoutDel.run(projectId, viewKey, mode);
          return { nodes: {}, edges: {}, manual: [] };
        }
        if (patch.resetPositions) clearArrangedPositions(slot.nodes, patch.resetPositions);
        if (patch.nodes) Object.assign(slot.nodes, patch.nodes);
        if (patch.edges) Object.assign(slot.edges, patch.edges);
        if (patch.manual) slot.manual = patch.manual;
        q.layoutPut.run(projectId, viewKey, mode, str(slot.nodes), str(slot.edges), str(slot.manual), nowMs());
        return slot;
      });
    },

    appendEvent(projectId, { op, target = null, before = null, after = null, ctx = null, actor = 'user' }) {
      const { ts, seq } = api.nextStamp();
      const info = q.eventInsert.run(
        projectId,
        ts,
        seq,
        actor,
        op,
        target,
        before === null ? null : str(before),
        after === null ? null : str(after),
        ctx === null ? null : str(ctx)
      );
      return Number(info.lastInsertRowid);
    },

    listEvents(projectId, limit = 200) {
      return q.eventList.all(projectId, limit).map(toEvent);
    },

    /**
     * 时间轴列表：分页 + 按类型/关键词过滤，默认**不返回 before/after**。
     *
     * 之前一次性返回 300 条完整事件，每条都带布局坐标这种几 KB 的载荷，
     * 服务端要 JSON.parse 全部再序列化发出去，操作一多面板就卡。
     * 现在只回一个 brief（变更分类、备注、条数这类几十字节的摘要），
     * 需要完整载荷时（回放）走 eventsUpTo。
     */
    listEventsPage(projectId, { limit = 50, beforeId = 0, ops = [], q: query = '', level = '', bookmarkId = null, withPayload = false } = {}) {
      const { sql, params } = buildEventQuery('select', projectId, { beforeId, ops, q: query, level, bookmarkId, limit });
      return prep(sql)
        .all(...params)
        .map((r) => {
          const e = toEvent(r);
          return {
            id: e.id,
            ts: e.ts,
            seq: e.seq,
            actor: e.actor,
            op: e.op,
            target: e.target,
            brief: briefOf(e),
            ...(e.ctx ? { ctx: e.ctx } : {}),
            ...(withPayload ? { before: e.before, after: e.after } : {}),
          };
        });
    },

    countEvents(projectId, { ops = [], q: query = '', level = '', bookmarkId = null } = {}) {
      const { sql, params } = buildEventQuery('count', projectId, { ops, q: query, level, bookmarkId });
      const r = prep(sql).get(...params);
      return Number(r?.c || 0);
    },

    /** 导出会话用：按 id 升序取全部事件（含完整载荷） */
    dumpEvents(projectId, limit = 5000) {
      return q.eventDump.all(projectId, limit).map(toEvent);
    },

    /** 时间轴回放用：按 id 升序取到某个事件为止 */
    eventsUpTo(projectId, eventId) {
      return q.eventUpTo.all(projectId, eventId).map(toEvent);
    },

    hasEvent(projectId, eventId) {
      return !!q.eventExists.get(projectId, eventId);
    },

    getEvent(projectId, eventId) {
      const r = q.eventGet.get(projectId, Number(eventId) || 0);
      return r ? toEvent(r) : null;
    },

    /** 助手的一次提问写下的事件带上这次提问的编号，时间轴据此找回是哪一问改的。after：这次写入之前最后一条的编号。 */
    markEvents(projectId, after, changesetId, bookmarkId = null) {
      q.eventMark.run(changesetId, projectId, after, bookmarkId, bookmarkId);
    },

    changesetUndone(projectId, id) {
      return !!q.changesetUndone.get(projectId, `ai-undo#${id.slice(0, 8)}`, id, id);
    },

    latestCanvasEventId(projectId) {
      return Number(q.canvasEventMax.get(projectId).id || 0);
    },

    latestEventId(projectId) {
      const r = q.eventMax.get(projectId);
      return Number(r?.id || 0);
    },

    /** 有没有「可信起点」：只有 baseline 保证携带全量状态（import 的载荷可能只是摘要） */
    hasAnchor(projectId) {
      return !!q.eventAnchor.get(projectId);
    },

    /**
     * 把 overlay 重放到指定事件之后的状态。
     * 从空状态开始按 id 顺序应用，遇到 baseline / restore_point / import 这类
     * 携带全量状态的节点就整体替换——它们标志着一份「可信起点」。
     * 比它更早的事件在语义上已经被覆盖，所以不需要特殊处理。
     */
    overlayAt(projectId, eventId) {
      const ov = emptyOverlay();
      for (const e of api.eventsUpTo(projectId, eventId)) applyEvent(ov, e);
      return ov;
    },

    /** 取指定事件及其之前最近一次记录的画布参数。 */
    viewAt(projectId, eventId) {
      let view = null;
      for (const row of q.eventViewsUpTo.iterate(projectId, eventId)) view = row.view;
      const snapshot = parse(view, null);
      if (!snapshot) return null;
      const groupMode = resolveGroupMode(snapshot.groupMode, snapshot.group);
      return { ...snapshot, groupMode, group: usesGroups(groupMode) };
    },

    /** viewAt 那份画布记录时属于哪个书签；当时未命名、没有记录或书签已删除时为 null。 */
    bookmarkAt(projectId, eventId) {
      const id = q.eventCanvasBookmark.get(projectId, eventId)?.bookmark;
      return id ? api.getBookmark(projectId, id) : null;
    },

    /** 整体替换：恢复到此 / 导入时用。写库和事件分开，调用方决定要不要记事件 */
    replaceOverlay(projectId, next) {
      return tx(() => {
        db.prepare('DELETE FROM annotation WHERE project_id = ?').run(projectId);
        db.prepare('DELETE FROM deleted WHERE project_id = ?').run(projectId);
        db.prepare('DELETE FROM layout WHERE project_id = ?').run(projectId);
        const ts = nowMs();
        for (const [id, data] of Object.entries(next.nodes || {})) {
          q.annPut.run(projectId, 'node', id, str(data), ts);
        }
        for (const [k, data] of Object.entries(next.edges || {})) {
          q.annPut.run(projectId, 'edge', k, str(data), ts);
        }
        for (const id of Object.keys((next.deleted || {}).nodes || {})) q.delPut.run(projectId, 'node', id);
        for (const k of Object.keys((next.deleted || {}).edges || {})) q.delPut.run(projectId, 'edge', k);
        for (const [key, slot] of Object.entries(next.layout || {})) {
          const idx = key.lastIndexOf('::');
          if (idx < 0) continue;
          q.layoutPut.run(
            projectId,
            key.slice(0, idx),
            key.slice(idx + 2),
            str(slot.nodes || {}),
            str(slot.edges || {}),
            str(slot.manual || []),
            ts
          );
        }
      });
    },

    getSetting(key, fallback = null) {
      const r = q.settingGet.get(key);
      return r ? parse(r.value, fallback) : fallback;
    },

    setSetting(key, value) {
      q.settingPut.run(key, str(value));
    },

    /** 书签：把「入口集合 + 深度 + 模式」存成一个名字，一键跳回去 */
    listBookmarks(projectId) {
      return q.bmList.all(projectId).map(toBookmark);
    },

    /** 按 id 取书签 */
    getBookmark(projectId, id) {
      const r = q.bmById.get(projectId, Number(id));
      return r ? toBookmark(r) : null;
    },

    /** 按名字找书签：保存时用来取「覆盖前」的旧值，写进时间轴的 before */
    findBookmark(projectId, name) {
      const r = q.bmByName.get(projectId, String(name || '').trim());
      return r ? toBookmark(r) : null;
    },

    /**
     * 保存书签。同名视为覆盖（UNIQUE(project_id,name) + upsert），
     * 用户不用先删再存；返回是否覆盖，前端据此提示。
     */
    saveBookmark(projectId, { name, roots = [], up = 1, down = 1, group = true, groupMode, vars = [], hiddenVars = [], expansions = [], positions = [], omitted = [], memberIds, description = '', createdAt, updatedAt, createdAtReliable, fromImport = false }) {
      const clean = String(name || '').trim();
      if (!clean) throw new Error('书签名称不能为空');
      if (!Array.isArray(roots)) throw new Error('roots 必须是数组');
      const existed = !!q.bmByName.get(projectId, clean);
      const ts = nowMs();
      const useProvidedTime = fromImport || createdAt !== undefined;
      const reliable = useProvidedTime ? (isReliableCreated(createdAt, updatedAt, createdAtReliable === false ? 0 : 1) ? 1 : 0) : 1;
      const createdTs = reliable ? (useProvidedTime ? validTimestamp(createdAt) : ts) : 0;
      groupMode = resolveGroupMode(groupMode, group);
      q.bmUpsert.run(
        projectId,
        clean,
        str(roots),
        Number(up) || 0,
        Number(down) || 0,
        !usesGroups(groupMode) ? 0 : 1,
        groupMode,
        str(Array.isArray(vars) ? vars : []),
        str(Array.isArray(hiddenVars) ? hiddenVars : []),
        str(normalizeExpansions(expansions)),
        str(normalizePositions(positions)),
        str(omittedFields(omitted).omitted || []),
        encodeMembers(memberIds),
        cleanDescription(description),
        reliable,
        createdTs,
        ts
      );
      return { bookmark: toBookmark(q.bmByName.get(projectId, clean)), overwritten: existed };
    },

    /** 按 id 原地更新书签作用域/名称（支持乐观锁 expectedRevision） */
    updateBookmarkById(projectId, id, patch = {}, expectedRevision = null) {
      const numId = Number(id);
      if (!Number.isFinite(numId) || numId <= 0) throw new Error('id 必须是正整数');
      const current = api.getBookmark(projectId, numId);
      if (!current) return null;
      if (expectedRevision !== null && expectedRevision !== undefined && Number(expectedRevision) !== current.revision) {
        return { conflict: true, current };
      }
      const nextName = patch.name !== undefined ? String(patch.name || '').trim() : current.name;
      if (!nextName) throw new Error('书签名称不能为空');
      const nextRoots = patch.roots !== undefined ? patch.roots : current.roots;
      if (!Array.isArray(nextRoots)) throw new Error('roots 必须是数组');
      const nextUp = patch.up !== undefined ? (Number(patch.up) || 0) : current.up;
      const nextDown = patch.down !== undefined ? (Number(patch.down) || 0) : current.down;
      const nextGroupMode = resolveGroupMode(
        patch.groupMode !== undefined ? patch.groupMode : current.groupMode,
        patch.group !== undefined ? patch.group : current.group
      );
      const nextVars = patch.vars !== undefined ? (Array.isArray(patch.vars) ? patch.vars : []) : current.vars;
      const nextHiddenVars = patch.hiddenVars !== undefined
        ? (Array.isArray(patch.hiddenVars) ? patch.hiddenVars : [])
        : current.hiddenVars;
      const nextExpansions = patch.expansions !== undefined
        ? normalizeExpansions(patch.expansions)
        : current.expansions;
      try {
        const row = q.bmUpdateById.get(
          nextName,
          str(nextRoots),
          nextUp,
          nextDown,
          !usesGroups(nextGroupMode) ? 0 : 1,
          nextGroupMode,
          str(nextVars),
          str(nextHiddenVars),
          str(nextExpansions),
          str(normalizePositions(patch.positions === undefined ? current.positions : patch.positions)),
          str(omittedFields(patch.omitted ?? current.omitted).omitted || []),
          encodeMembers(patch.memberIds === undefined ? current.memberIds : patch.memberIds),
          cleanDescription(patch.description === undefined ? current.description : patch.description),
          current.createdAt !== null ? 1 : 0,
          nowMs(),
          projectId,
          numId
        );
        return row ? { conflict: false, bookmark: toBookmark(row), prev: current } : null;
      } catch (err) {
        if (err.errcode === 2067) throw new Error('已存在同名书签，请换一个名称');
        throw err;
      }
    },

    restoreDeletedBookmark(projectId, before, lastRevision) {
      const created = validTimestamp(before.createdAt);
      const reliable = created !== null ? 1 : 0;
      const row = q.bmRestore.get(before.id, projectId, before.name, str(before.roots), before.up, before.down,
        before.group ? 1 : 0, before.groupMode, str(before.vars), str(before.hiddenVars), str(before.expansions),
        str(normalizePositions(before.positions)), str(before.omitted || []), encodeMembers(before.memberIds),
        cleanDescription(before.description), reliable, lastRevision + 1, created ?? 0, nowMs());
      return toBookmark(row);
    },

    renameBookmark(projectId, id, newName, description) {
      // 与输入框的长度限制一致，截断时保留完整字符。
      const clean = String(newName ?? '').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
      if (!clean) throw new Error('书签名称不能为空');
      const current = q.bmById.get(projectId, Number(id));
      if (!current) return null;
      const nextDesc = description === undefined ? String(current.description || '') : cleanDescription(description);
      // 刷新 updated_at 前按原始时间对固化不可靠标记，避免改名把异常时间洗白。
      const nextReliable = isReliableCreated(current.created_at, current.updated_at, current.created_at_reliable) ? 1 : 0;
      try {
        const row = q.bmRename.get(clean, nextDesc, nextReliable, nowMs(), projectId, Number(id));
        return row ? toBookmark(row) : null;
      } catch (err) {
        // SQLITE_CONSTRAINT_UNIQUE：同一工程内已存在此名称。
        if (err.errcode === 2067) throw new Error('已存在同名书签，请换一个名称');
        throw err;
      }
    },

    deleteBookmark(projectId, id) {
      // 草稿要留下来，今后只能靠名字认出它，书签可能改过名。
      const gone = q.bmById.get(projectId, Number(id));
      if (gone) q.draftName.run(gone.name, projectId, gone.id);
      const r = q.bmDelete.run(projectId, Number(id));
      return r.changes > 0;
    },

    /** 没保存的画布改动，最近的在前。bookmarkId = 0 是未命名画布。 */
    listDrafts(projectId) {
      return q.draftList.all(projectId).map(toDraft);
    },

    getDraft(projectId, canvas) {
      const r = q.draftGet.get(projectId, canvas);
      return r ? toDraft(r) : null;
    },

    saveDraft(projectId, { canvas, bookmarkId = 0, scope, name = '', baseFingerprint = null, baseRevision = null, cam = null, copyOf = null, updatedAt = nowMs() }) {
      return toDraft(q.draftPut.get(projectId, canvas, Number(bookmarkId) || 0, str(scope), name, baseFingerprint, baseRevision,
        cam && str(cam), copyOf, updatedAt));
    },

    deleteDraft(projectId, canvas) {
      return q.draftDelete.run(projectId, canvas).changes > 0;
    },

    /**
     * 取解析缓存。命中时返回「纯数据模型」，_index 需要调用方 rebuildIndex 重建。
     * 读不出来（损坏 / 老版本格式）就当没命中，顺手删掉这条坏记录。
     */
    getCachedModel(key) {
      const r = q.cacheGet.get(key);
      if (!r || !r.model) return null;
      try {
        return unpackModel(r.model);
      } catch {
        q.cacheDel.run(key);
        return null;
      }
    },

    /**
     * 缓存完整分析结果，原生保留 Map / Set。按压缩后的落盘大小限制，
     * 避免大工程仅因展开后的 token 较大就永远无法命中缓存。
     */
    putCachedModel(key, model, { maxBytes = 40 * 1024 * 1024, keep = 12 } = {}) {
      return writePackedModel(key, packModel(model, maxBytes), keep);
    },

    /** 打开工程用：连同统计一起取回，省掉重算。统计缺失时为 null，由调用方计算。 */
    async openCachedModel(key) {
      const row = q.cacheGet.get(key);
      if (!row?.model) return null;
      try {
        const model = unpack(await promisify(gunzip)(row.model));
        return externalDependenciesCurrent(model) ? { model, stats: parse(row.stats, null) } : null;
      } catch {
        q.cacheDel.run(key);
        return null;
      }
    },

    /** 解析线程已经打包好的模型直接压缩落盘，不必再序列化一遍。 */
    async saveOpenedModel(key, packed, stats, { maxBytes = 40 * 1024 * 1024, keep = 12 } = {}) {
      const data = await promisify(gzip)(packed, { level: 1 });
      if (data.length > maxBytes) return { cached: false, reason: 'too-large', bytes: data.length };
      return writePackedModel(key, { cached: true, rawBytes: packed.length, gzBytes: data.length, data }, keep, stats);
    },

    async putCachedModelAsync(key, model, { maxBytes = 40 * 1024 * 1024, keep = 12 } = {}) {
      const packed = await analysisJob('cache', () => {
        const { _index, _dfPending, scheduleConfig, ...data } = model;
        return { model: data, maxBytes };
      });
      return writePackedModel(key, packed, keep);
    },

    pruneCache(keep = 12) {
      q.cachePrune.run(keep);
    },

    deleteAnnotation(projectId, kind, id) {
      q.annDel.run(projectId, kind, id);
    },

    /** 全量导出本工程存下来的目标，供孤儿标注检测使用 */
    listAllTargets(projectId) {
      return {
        annotations: q.annAll
          .all(projectId)
          .map((r) => ({ kind: r.target_kind, id: r.target_id, data: parse(r.data, {}) })),
        deleted: q.delAll.all(projectId).map((r) => ({ kind: r.target_kind, id: r.target_id })),
        layouts: q.layoutList.all(projectId).map((r) => ({
          viewKey: r.view_key,
          mode: r.mode,
          nodes: parse(r.nodes, {}),
          manual: parse(r.manual, []),
        })),
      };
    },

    /**
     * 删除失效条目。只删传进来的这些，不做「顺手清理」——
     * 判断哪些该删是调用方（服务端按当前模型算）的事，存储层不猜。
     */
    purgeTargets(projectId, { annotations = [], deleted = [], layoutSlots = [], layoutNodes = [] } = {}) {
      return tx(() => {
        for (const a of annotations) q.annDel.run(projectId, a.kind, a.id);
        for (const d of deleted) q.delDel.run(projectId, d.kind, d.id);
        for (const s of layoutSlots) q.layoutDel.run(projectId, s.viewKey, s.mode);
        for (const n of layoutNodes) {
          const slot = api.getLayout(projectId, n.viewKey, n.mode);
          let touched = false;
          for (const id of n.ids) {
            if (Object.prototype.hasOwnProperty.call(slot.nodes, id)) {
              delete slot.nodes[id];
              touched = true;
            }
          }
          if (!touched) continue;
          // 节点全清空且没有手工边时，整个槽位没意义了
          if (!Object.keys(slot.nodes).length && !slot.manual.length) {
            q.layoutDel.run(projectId, n.viewKey, n.mode);
          } else {
            q.layoutPut.run(projectId, n.viewKey, n.mode, str(slot.nodes), str(slot.edges), str(slot.manual), nowMs());
          }
        }
        return {
          annotations: annotations.length,
          deleted: deleted.length,
          layoutSlots: layoutSlots.length,
          layoutNodes: layoutNodes.reduce((s, n) => s + n.ids.length, 0),
        };
      });
    },

    close() {
      try {
        db.close();
      } catch {
        /* 已关闭时忽略 */
      }
    },
  };

  return api;
}

/**
 * 旧 out/overlay.json 一次性导入。
 * 只在库里还没有该工程任何标注时执行，避免反复覆盖用户后来的修改。
 */
export function importLegacyOverlay(store, projectId, legacy) {
  if (!legacy || typeof legacy !== 'object') return { imported: false, reason: 'empty' };
  const hasData =
    Object.keys(legacy.nodes || {}).length ||
    Object.keys(legacy.edges || {}).length ||
    Object.keys((legacy.deleted || {}).nodes || {}).length ||
    Object.keys((legacy.deleted || {}).edges || {}).length ||
    Object.keys(legacy.layout || {}).length;
  if (!hasData) return { imported: false, reason: 'nothing' };

  const current = store.loadOverlay(projectId);
  const already =
    Object.keys(current.nodes).length ||
    Object.keys(current.edges).length ||
    Object.keys(current.deleted.nodes).length ||
    Object.keys(current.deleted.edges).length ||
    Object.keys(current.layout).length;
  if (already) return { imported: false, reason: 'exists' };

  // 整段导入放一个事务：中途失败就整体回滚。
  // 以前是逐条提交，失败后库里留下半份数据，下次再进来 `already` 判定为真，
  // 于是永远停在「导入了一半」的状态，而且源文件也不会被改名留底。
  return store.transaction(() => {
    let n = 0;
    for (const [id, data] of Object.entries(legacy.nodes || {})) {
      store.setAnnotation(projectId, 'node', id, data);
      n++;
    }
    for (const [k, data] of Object.entries(legacy.edges || {})) {
      store.setAnnotation(projectId, 'edge', k, data);
      n++;
    }
    const delNodes = Object.keys((legacy.deleted || {}).nodes || {});
    const delEdges = Object.keys((legacy.deleted || {}).edges || {});
    if (delNodes.length || delEdges.length) store.setDeleted(projectId, { nodes: delNodes, edges: delEdges });
    for (const [key, slot] of Object.entries(legacy.layout || {})) {
      const idx = key.lastIndexOf('::');
      if (idx < 0) continue;
      store.saveLayout(projectId, key.slice(0, idx), key.slice(idx + 2), {
        nodes: slot.nodes || {},
        edges: slot.edges || {},
        manual: slot.manual || [],
      });
    }
    // 事件里带上全量状态：时间轴回放要靠它确定「可信起点」，
    // 只记「导入了 2 条」是无法重建当时画面的
    store.appendEvent(projectId, {
      op: 'import',
      target: 'out/overlay.json',
      after: store.loadOverlay(projectId),
      actor: 'system',
    });
    return { imported: true, annotations: n, deletedNodes: delNodes.length, deletedEdges: delEdges.length };
  });
}
