-- 由 cb554b0 的服务写出的库，user_version = 6；解析缓存未导出
CREATE TABLE annotation (
  project_id  INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  data        TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, target_kind, target_id)
);
CREATE TABLE bookmark (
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
  revision    INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (project_id, name)
);
CREATE TABLE deleted (
  project_id  INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  PRIMARY KEY (project_id, target_kind, target_id)
);
CREATE TABLE event (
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
CREATE TABLE layout (
  project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  view_key   TEXT NOT NULL,
  mode       TEXT NOT NULL,
  nodes      TEXT NOT NULL DEFAULT '{}',
  edges      TEXT NOT NULL DEFAULT '{}',
  manual     TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, view_key, mode)
);
CREATE TABLE parse_cache (
  fingerprint TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL,
  stats       TEXT,
  model       BLOB
);
CREATE TABLE project (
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
CREATE TABLE setting (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE snapshot (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  ts         INTEGER NOT NULL,
  label      TEXT,
  kind       TEXT NOT NULL DEFAULT 'auto',
  event_id   INTEGER,
  state      BLOB NOT NULL
);
CREATE TABLE view_state (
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
INSERT INTO annotation (project_id, target_kind, target_id, data, updated_at) VALUES (1, 'node', 'gear.c::Gear_Apply', '{"note":"旧库里的备注","change":"modified","updatedAt":"2026-12-22T11:22:23.398Z"}', 1797938543398);
INSERT INTO bookmark (id, project_id, name, roots, up, down, grouped, group_mode, vars, hidden_vars, expansions, revision, created_at, updated_at) VALUES (1, 1, '换挡', '["gear.c::Gear_Apply"]', 1, 3, 1, 'period', '["var::adc.c::g_adcRaw"]', '["var::g_ops_4at"]', '[{"root":"main.c::main","up":0,"down":1}]', 2, 1797938543284, 1797938543326);
INSERT INTO bookmark (id, project_id, name, roots, up, down, grouped, group_mode, vars, hidden_vars, expansions, revision, created_at, updated_at) VALUES (2, 1, '油压控制', '["main.c::main"]', 0, 1, 0, 'flat', '[]', '[]', '[]', 2, 1797938543312, 1797938543352);
INSERT INTO deleted (project_id, target_kind, target_id) VALUES (1, 'node', 'main.c::SysTick_Handler');
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (1, 1, 1797938543093, 0, 'system', 'baseline', 'open', NULL, '{"nodes":{},"edges":{},"notes":[],"deleted":{"nodes":{},"edges":{}},"layout":{},"manualNodes":{}}', NULL);
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (2, 1, 1797938543285, 0, 'user', 'bookmark.save', '换挡', NULL, '{"name":"换挡","roots":["gear.c::Gear_Apply"],"up":1,"down":2,"group":true,"groupMode":"period","vars":["var::adc.c::g_adcRaw"],"hiddenVars":["var::g_ops_4at"],"expansions":[{"root":"main.c::main","up":0,"down":1}],"view":{"roots":["gear.c::Gear_Apply"],"expansions":[{"root":"main.c::main","up":0,"down":1}],"up":1,"down":2,"group":true,"groupMode":"period","vars":["var::adc.c::g_adcRaw"],"hiddenVars":["var::g_ops_4at"],"empty":false}}', '{"bookmarkId":1,"bookmarkName":"换挡","revision":1,"action":"create","milestone":true}');
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (3, 1, 1797938543312, 0, 'user', 'bookmark.save', '油压', NULL, '{"name":"油压","roots":["main.c::main"],"up":0,"down":1,"group":false,"vars":[],"expansions":[],"view":{"roots":["main.c::main"],"expansions":[],"up":0,"down":1,"group":false,"groupMode":"flat","vars":[],"hiddenVars":[],"empty":false}}', '{"bookmarkId":2,"bookmarkName":"油压","revision":1,"action":"create","milestone":true}');
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (4, 1, 1797938543328, 0, 'user', 'bookmark.save', '换挡', '{"name":"换挡","roots":["gear.c::Gear_Apply"],"up":1,"down":2,"group":true,"groupMode":"period","vars":["var::adc.c::g_adcRaw"],"hiddenVars":["var::g_ops_4at"],"expansions":[{"root":"main.c::main","up":0,"down":1}]}', '{"name":"换挡","roots":["gear.c::Gear_Apply"],"up":1,"down":3,"group":true,"groupMode":"period","vars":["var::adc.c::g_adcRaw"],"hiddenVars":["var::g_ops_4at"],"expansions":[{"root":"main.c::main","up":0,"down":1}],"view":{"roots":["gear.c::Gear_Apply"],"expansions":[{"root":"main.c::main","up":0,"down":1}],"up":1,"down":3,"group":true,"groupMode":"period","vars":["var::adc.c::g_adcRaw"],"hiddenVars":["var::g_ops_4at"],"empty":false}}', '{"bookmarkId":1,"bookmarkName":"换挡","action":"update","milestone":true,"diffSummary":"深度 ↑1↓3"}');
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (5, 1, 1797938543352, 0, 'user', 'bookmark.save', '油压控制', '{"name":"油压","roots":["main.c::main"],"up":0,"down":1,"group":false,"vars":[],"expansions":[]}', '{"name":"油压控制","roots":["main.c::main"],"up":0,"down":1,"group":false,"vars":[],"expansions":[]}', '{"bookmarkId":2,"bookmarkName":"油压控制","action":"rename","milestone":true}');
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (6, 1, 1797938543367, 0, 'user', 'bookmark.save', '已删', NULL, '{"name":"已删","roots":["main.c::main"],"up":1,"down":1,"group":true,"vars":[],"expansions":[],"view":{"roots":["main.c::main"],"expansions":[],"up":1,"down":1,"group":true,"groupMode":"file","vars":[],"hiddenVars":[],"empty":false}}', '{"bookmarkId":3,"bookmarkName":"已删","revision":1,"action":"create","milestone":true}');
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (7, 1, 1797938543381, 0, 'user', 'bookmark.delete', '已删', '{"name":"已删","roots":["main.c::main"],"up":1,"down":1,"group":true,"vars":[],"expansions":[]}', NULL, '{"bookmarkId":3,"bookmarkName":"已删","action":"delete","milestone":true}');
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (8, 1, 1797938543399, 0, 'user', 'node.annotate', 'gear.c::Gear_Apply', '{"note":null,"change":null}', '{"note":"旧库里的备注","change":"modified"}', NULL);
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (9, 1, 1797938543419, 0, 'user', 'delete', 'main.c::SysTick_Handler', NULL, '{"nodes":["main.c::SysTick_Handler"],"edges":[]}', NULL);
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (10, 1, 1797938543436, 0, 'user', 'layout.save', 'main.c::main::group', '{"nodes":{"main.c::main":null},"edges":{},"manual":[]}', '{"nodes":{"main.c::main":{"x":10,"y":20}},"edges":{},"manual":[{"from":"main.c::main","to":"gear.c::Gear_Apply"}]}', NULL);
INSERT INTO event (id, project_id, ts, seq, actor, op, target, before, after, ctx) VALUES (11, 1, 1797938543475, 0, 'user', 'view.checkpoint', '旧检查点', NULL, '{"view":{"roots":["gear.c::Gear_Apply"],"expansions":[],"up":0,"down":0,"group":true,"groupMode":"file","vars":[],"hiddenVars":[],"empty":false}}', '{"bookmarkId":1,"bookmarkName":"换挡","checkpointName":"旧检查点","diffSummary":"+1 个函数（Gear_Apply），-1 个函数，深度 ↑0↓0","milestone":1}');
INSERT INTO layout (project_id, view_key, mode, nodes, edges, manual, updated_at) VALUES (1, 'main.c::main', 'group', '{"main.c::main":{"x":10,"y":20}}', '{}', '[{"from":"main.c::main","to":"gear.c::Gear_Apply"}]', 1797938543435);
INSERT INTO project (id, path, name, fingerprint, git_remote, git_commit, created_at, opened_at, pinned, note, cover) VALUES (1, '/work/samples/tcu', 'tcu', 'f0244855db75a3cebc4f8d3698724cd13799163e', NULL, NULL, 1797938543076, 1797938543076, 0, NULL, NULL);
INSERT INTO setting (key, value) VALUES ('ui.last-view.1', '{"roots":["gear.c::Gear_Apply","main.c::main"],"expansions":[],"up":1,"down":3,"group":true,"groupMode":"file","vars":[],"hiddenVars":[],"empty":false,"projectId":1,"activeBookmark":{"id":1,"name":"换挡","revision":2},"selected":null,"selectedEdge":null,"reviewing":false,"at":0,"ts":1797938543461,"revision":0,"cam":{"x":5,"y":6,"k":1},"ctxBox":null}');
UPDATE sqlite_sequence SET seq = 1 WHERE name = 'project';
UPDATE sqlite_sequence SET seq = 11 WHERE name = 'event';
UPDATE sqlite_sequence SET seq = 3 WHERE name = 'bookmark';
CREATE INDEX bookmark_by_project ON bookmark(project_id, updated_at DESC);
CREATE INDEX event_by_project ON event(project_id, ts, seq);
CREATE INDEX event_by_project_id ON event(project_id, id DESC);
PRAGMA user_version = 6;
