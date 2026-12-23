/**
 * 随机走：打开、改动、撤销、另存、替换、删除、回看、恢复、刷新、重启、AI 组图随意穿插，
 * 每一步之后核对：书签只被指名的那一步改过，没保存的内容一份不少，画布和归属对得上。
 * 固定种子，结果可重现。加长：WALK_SEEDS=1,2,3 WALK_STEPS=200 node --test test/bookmark-walk.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fn, openWorkspace } from './fixtures/workspace.js';

const seeds = (process.env.WALK_SEEDS || '11,31').split(',').map(Number);
const steps = Number(process.env.WALK_STEPS) || 40;
const FUNCTIONS = ['shift_leaf', 'shift_mid', 'shift_top', 'oil_leaf', 'oil_mid', 'oil_top', 'diag_read', 'diag_clear', 'adc_poll'];

function randomFrom(seed) {
  let x = seed;
  const next = () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x / 0x7fffffff; };
  for (let i = 0; i < 5; i++) next();
  return { next, pick: (list) => list[Math.floor(next() * list.length)] };
}

/** 范围写成可比较的一行：入口 | 加入的函数 | 层数 | 分组 | 变量 | 隐藏的变量 */
function line(scope) {
  const ids = (list = []) => [...new Set(list)].map((id) => id.split('::').pop()).sort().join('+');
  return [ids(scope.roots), ids((scope.expansions || []).map((e) => `${e.root}:${e.up || 0}${e.down || 0}`)),
    `${scope.up || 0}/${scope.down || 0}`, scope.groupMode || 'file', ids(scope.vars), ids(scope.hiddenVars)].join(' | ');
}
/** 只有一个入口的未命名画布点一下就能重开，约定不留 */
const reopenable = (scope) => /^[^+|]+ \|  \| [^|]*\| [^|]*\|  \| $/.test(scope);

async function look(ws, u) {
  const canvas = await u.evaluate(`(async () => {
    const { state, currentViewScope, isBookmarkDirty, hasContent } = await import('/lib/state.js');
    return { key: state.canvas.id, id: state.activeBookmark?.id ?? 0, remote: !!state.activeBookmark?.remote, dirty: isBookmarkDirty(), has: hasContent(),
      scope: currentViewScope(), shown: state.view.nodes.filter((n) => n.kind !== 'var').map((n) => n.id) };
  })()`);
  const { list, drafts } = await ws.get('/api/bookmarks'), { page } = await ws.get('/api/page?saved=1');
  return {
    canvas: { ...canvas, line: line(canvas.scope) },
    marks: new Map(list.map((b) => [b.id, { name: b.name, line: line(b) }])),
    drafts: drafts.map((d) => ({ id: d.bookmarkId, line: line(d.scope) })),
    page: { id: page.activeBookmark?.id ?? 0, line: line(page) },
  };
}

/** 没保存的内容：各份草稿和画布。书签没了的，按未命名算 */
const works = ({ canvas, drafts, marks }) => new Set([...drafts, ...(canvas.has && (!canvas.id || canvas.dirty) ? [canvas] : [])]
  .map(({ id, line }) => `${marks.has(id) ? id : 0}§${line}`));

const operations = {
  open: [14, ({ marks }, { pick }) => { const [id, { name }] = pick([...marks]); return { label: name, id, run: (u) => u.open(name) }; }],
  openDraft: [6, ({ drafts }) => drafts.length > 0 && { run: (u, { next }) => u.panel().then(() => u.evaluate("document.querySelectorAll('.bm-older').forEach((el) => { el.open = true; })"))
    .then(() => u.evaluate("document.querySelectorAll('.bm-draft .bm-open').length"))
    .then((n) => (n ? u.click(`(document.querySelectorAll('.bm-draft .bm-open')[${Math.floor(next() * n)}])`) : u.closePanel())) }],
  add: [14, ({ canvas }, { pick }) => { const name = pick(FUNCTIONS.filter((f) => !canvas.shown.includes(fn(f)))); return name && { label: name, run: (u) => u.add(name) }; }],
  remove: [6, ({ canvas }, { pick }) => { const id = pick(canvas.shown); return id && { label: id, run: (u) => u.hook(`hooks.removeFunction(${JSON.stringify(id)})`) }; }],
  group: [8, ({ canvas }, { pick }) => { const mode = pick(['file', 'period', 'flat'].filter((m) => m !== canvas.scope.groupMode)); return { label: mode, run: (u) => u.group(mode) }; }],
  alone: [4, (now, { pick }) => { const name = pick(FUNCTIONS); return { label: name, run: (u) => u.hook(`hooks.openFunctionAlone(${JSON.stringify(fn(name))})`) }; }],
  undo: [12, () => ({ run: (u) => u.undo() })],
  // 书签在别的画布上存过新版时，保存会打开面板让用户选
  save: [6, ({ canvas }) => canvas.id && { run: (u) => u.save().then(u.closePanel) }],
  saveAs: [3, ({ canvas, marks }, { next }) => canvas.has && marks.size < 6 && { run: (u) => u.saveAs('n' + Math.floor(next() * 1e6)).then(u.closePanel) }],
  replace: [2, ({ canvas, marks }, { pick }) => {
    const target = pick([...marks].filter(([id, m]) => id !== canvas.id && m.line !== canvas.line));
    return canvas.has && target && { label: target[1].name, id: target[0], run: (u) => u.row(target[1].name, '.bm-replace')
      .then(() => u.click('.confirm-modal [data-ok]')).then(u.closePanel) };
  }],
  remove_bookmark: [2, ({ marks }, { pick }) => { const [id, { name }] = pick([...marks]); return marks.size > 1 && { label: name, id, run: (u) => u.row(name, '.bm-delete').then(u.closePanel) }; }],
  clear: [2, ({ canvas }) => canvas.shown.length > 0 && { run: (u) => u.click('#clearCanvas') }],
  discard: [2, ({ canvas }) => canvas.id && canvas.dirty && !canvas.remote && { run: async (u) => { await u.click('#bookmarkDiscard'); await u.click('.confirm-modal [data-ok]'); } }],
  detach: [1, ({ canvas }) => canvas.id && { run: (u) => u.panel()
    .then(() => u.click("([...document.querySelectorAll('#bookmarkSummary button')].find((b) => b.textContent === '脱离书签'))")).then(u.closePanel) }],
  review: [3, (now, { pick }, events) => { const event = pick(events); return event && { label: event.id, run: (u) => u.review(event.id).then(() => u.click('#reviewExit')) }; }],
  restore: [4, (now, { pick }, events) => { const event = pick(events); return event && { label: event.id, event, run: (u) => u.review(event.id).then(() => u.click('#reviewRestore')) }; }],
  refresh: [5, () => ({ run: (u) => u.go() })],
  restart: [1, () => ({ run: null })],
  aiAdd: [2, ({ canvas }, { pick }) => { const name = pick(FUNCTIONS.filter((f) => !canvas.shown.includes(fn(f)))); return name && canvas.has && { label: name, compose: { mode: 'add', functionIds: [fn(name)] } }; }],
  aiReplace: [2, (now, { pick }) => { const name = pick(FUNCTIONS); return { label: name, compose: { mode: 'replace', roots: [fn(name)], down: 0 } }; }],
};
const bag = Object.entries(operations).flatMap(([kind, [weight]]) => Array(weight).fill(kind));
/** 这些操作就是改画布上这一份，改之前的样子不用留；在同一份画布上撤销也是 */
const EDITS = new Set(['add', 'remove', 'group', 'aiAdd', 'discard', 'save', 'saveAs', 'replace', 'detach', 'remove_bookmark']);

for (const seed of seeds) {
  test(`随机走 ${steps} 步，书签不被误改，没保存的内容一份不丢（种子 ${seed}）`, async (t) => {
    const ws = await openWorkspace(t);
    if (!ws) return;
    const random = randomFrom(seed), trail = [];
    const access = () => ws.post('/api/mcp-config', { level: 'readwrite' });
    await access();
    let u = await ws.window(), was = await look(ws, u);
    /** 刚由一步操作凭空建出来、还没改过的画布：撤销那一步、或点一下就能重开的，不用留 */
    let disposable = null;
    for (let i = 0; i < steps; i++) {
      const kind = random.pick(bag);
      const events = (await ws.events()).filter((e) => e.after?.view).slice(0, 35);
      const step = operations[kind][1](was, random, events);
      if (!step) { i--; continue; }
      trail.push([kind, step.label].filter(Boolean).join(' '));
      const fail = (text) => assert.fail(`${text}\n第 ${i + 1} 步，最近几步：${trail.slice(-9).join(' > ')}`);
      if (kind === 'restart') {
        await ws.srv.close();
        await u.close();
        await ws.start();
        await access();
        u = await ws.window();
      } else if (step.compose) {
        await ws.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cg_compose_view', arguments: step.compose } });
        const { page } = await ws.get('/api/page?saved=1');
        await u.br.waitFor(`import('/lib/live.js').then((m) => !m.isNewerPage(${JSON.stringify({ revision: page.revision })}))`);
      } else await step.run(u, random).catch((error) => fail(error.message));
      await u.settle();
      let now = await look(ws, u);
      // 有的变化由每 0.8 秒一次的定时存档带走，机器忙时更晚
      for (let tries = 0; tries < 10 && (now.page.line !== now.canvas.line || now.page.id !== now.canvas.id); tries++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        now = await look(ws, u);
      }
      assert.deepEqual(await u.alerts(), [], trail.at(-1));
      if (now.page.line !== now.canvas.line || now.page.id !== now.canvas.id) fail(`最近画布和屏幕不一致：${now.page.id} ${now.page.line}`);

      for (const [id, mark] of was.marks) {
        const after = now.marks.get(id);
        if (!after ? !(kind === 'remove_bookmark' && step.id === id)
          : after.line !== mark.line && !((id === step.id || (kind === 'save' && id === was.canvas.id)) && after.line === was.canvas.line)) {
          fail(`书签「${mark.name}」被改动：${mark.line} -> ${after?.line}`);
        }
      }
      if (kind === 'save' && was.canvas.dirty && !was.canvas.remote && was.canvas.has && now.marks.get(was.canvas.id).line !== was.canvas.line) fail('保存没有写进书签');

      const kept = works(now), here = `${was.canvas.id}§${was.canvas.line}`;
      for (const work of works(was)) {
        const [id, scope] = work.split('§');
        if (kept.has(work) || (now.canvas.line === scope && now.canvas.id === Number(id))) continue;
        if ([...now.marks].some(([mark, { line: saved }]) => saved === scope && (id === '0' || mark === Number(id)))) continue;
        if (kept.has(`0§${scope}`) && !now.marks.has(Number(id))) continue; // 书签被删，改动转到它名下的草稿或未命名画布
        if (work === here && (EDITS.has(kind) || (kind === 'undo' && now.canvas.key === was.canvas.key) || (id === '0' && (reopenable(scope) || disposable === scope)))) continue;
        fail(`没保存的内容丢了：${was.marks.get(Number(id))?.name ?? '未命名'} ${scope}\n现在 ${now.canvas.id} ${now.canvas.line}，草稿 ${JSON.stringify(now.drafts)}`);
      }

      const same = now.canvas.id === was.canvas.id && now.canvas.line === was.canvas.line;
      if (['refresh', 'restart', 'review'].includes(kind) && !same) fail(`画布变了：${was.canvas.id} ${was.canvas.line} -> ${now.canvas.id} ${now.canvas.line}`);
      if (['add', 'remove', 'group', 'aiAdd', 'save', 'discard'].includes(kind) && now.canvas.id !== was.canvas.id) fail('改动不该换归属');
      if (kind === 'open') {
        const wanted = was.canvas.id === step.id && was.canvas.dirty ? was.canvas.line
          : was.drafts.find((d) => d.id === step.id)?.line ?? was.marks.get(step.id).line;
        if (now.canvas.id !== step.id || now.canvas.line !== wanted) fail(`打开的不是想要的那份：${wanted} 得到 ${now.canvas.id} ${now.canvas.line}`);
      }
      if (kind === 'restore') {
        const id = step.event.ctx?.bookmarkId ?? step.event.ctx?.canvasBookmarkId ?? 0;
        if (now.canvas.id !== (was.marks.has(id) ? id : 0) || now.canvas.line !== line(step.event.after.view)) fail(`恢复出来的不对：${now.canvas.id} ${now.canvas.line}`);
      }
      const created = ['alone', 'aiReplace'].includes(kind) || (kind === 'remove_bookmark' && was.canvas.id === step.id && !was.canvas.dirty);
      if (created) disposable = now.canvas.line;
      else if (!same) disposable = null;
      was = now;
    }
  });
}
