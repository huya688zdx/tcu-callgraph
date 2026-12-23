/**
 * 书签与时间轴用例共用：一个小工程、真实服务、真实浏览器。
 * 所有操作都走鼠标和键盘，断言读页面状态和服务端存档。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchCdp, resolveChromePath } from '../../scripts/lib/cdp.mjs';
import { launchServer } from '../../scripts/lib/server.mjs';

export const fn = (name) => 'main.c::' + name;
const short = (ids = []) => ids.map((id) => id.split('::').pop()).join('+');

const SOURCE = `
int g_speed; int g_press; int g_temp;
void shift_leaf(void) { g_speed = 1; }
void shift_mid(void) { shift_leaf(); g_press = g_speed; }
void shift_top(void) { shift_mid(); }
void oil_leaf(void) { g_temp = 2; }
void oil_mid(void) { oil_leaf(); g_press = g_temp; }
void oil_top(void) { oil_mid(); }
void diag_read(void) { }
void diag_clear(void) { }
void adc_poll(void) { }
`;

/** 画布范围的一行写法：入口 / 加入的函数 / 分组，有勾选的变量时再加一段 */
export const scopeText = (v) => [short(v.roots), short((v.expansions || []).map((e) => e.root)), v.groupMode,
  ...(v.vars?.length ? [short(v.vars)] : [])].join(' / ');

/** 没装 Chrome 时跳过用例并返回 null */
/** extra：第一个工程里另外放的文件 { 文件名: 内容 } */
export async function openWorkspace(t, { bookmarks = true, extra = {} } = {}) {
  try { resolveChromePath(); } catch (error) { t.skip(error.message); return null; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-workspace-'));
  const [one, two] = ['one', 'two'].map((name) => {
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.c'), SOURCE);
    return root;
  });
  for (const [name, text] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(one, name)), { recursive: true });
    fs.writeFileSync(path.join(one, name), text);
  }
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ws = { dir, one, two };
  ws.start = async () => {
    const srv = await launchServer({ target: one, dbPath: path.join(dir, 'callgraph.db') });
    closers.push(srv.close);
    ws.srv = srv;
  };
  await ws.start();
  ws.get = (route) => fetch(ws.srv.baseUrl + route).then((r) => r.json());
  ws.post = (route, body) => fetch(ws.srv.baseUrl + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  /** 服务端的书签：{ 名字: 'r版本 范围' } */
  ws.marks = async () => Object.fromEntries((await ws.get('/api/bookmarks')).list.map((b) => [b.name, `r${b.revision} ${scopeText(b)}`]));
  /** 只看范围，不管存过几次 */
  ws.scopes = async () => Object.fromEntries((await ws.get('/api/bookmarks')).list.map((b) => [b.name, scopeText(b)]));
  /** 服务端存下的最近画布：'书签 | 范围' */
  ws.page = async () => {
    const { page } = await ws.get('/api/page?saved=1');
    return `${page.activeBookmark?.name ?? '-'} | ${scopeText(page)}`;
  };
  /** 等最近画布存成某个样子，存档可能晚一步 */
  ws.pageBecomes = async (expected) => {
    const deadline = Date.now() + 15_000;
    while (await ws.page() !== expected && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await ws.page(), expected);
  };
  /** 服务端存着的草稿：{ 书签名（未命名为空串）: 范围 }，同一个名下有几份时按新旧用分号连起来 */
  ws.drafts = async () => (await ws.get('/api/bookmarks')).drafts.reduce((all, { name, scope }) => (
    { ...all, [name]: [all[name], scopeText(scope)].filter(Boolean).join(' ; ') }), {});
  ws.events = async () => (await ws.get('/api/events?limit=100&detail=1')).events;
  if (bookmarks) {
    for (const [name, root] of [['换挡', 'shift_top'], ['油压', 'oil_top']]) {
      ws[name] = (await ws.post('/api/bookmarks', { name, roots: [fn(root)], up: 0, down: 2 })).bookmark;
    }
    await ws.post('/api/page', { roots: [fn('diag_read')], up: 0, down: 0 });
  }
  ws.window = async (options) => {
    const page = await openPage(ws, options);
    closers.push(page.close);
    return page;
  };
  return ws;
}

async function openPage(ws, { width = 1500, height = 900, language = 'zh-CN' } = {}) {
  const br = await launchCdp({ url: 'about:blank', width, height });
  await br.send('Page.enable');
  // 记下在途请求，用来等页面真正静下来；hold 指定的接口收到回复后先扣住，stall 指定的先不发出，failing 指定的断网。
  await br.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('callgraph.language', '${language}');
    window.alerts = []; window.alert = (text) => window.alerts.push(text);
    window.requests = { open: 0, at: 0, hold: null, stall: null, failing: null, held: [], failed: [] };
    const send = window.fetch;
    window.fetch = async (url, init) => {
      const route = String(url).split('?')[0], log = window.requests;
      log.open++; log.at = performance.now();
      const wait = async () => {
        log.open--;
        await new Promise((release) => log.held.push(release));
        log.open++;
      };
      try {
        if (log.stall === route) await wait();
        if (log.failing === route) throw new TypeError('Failed to fetch');
        const response = await send(url, init);
        // 正文读完才算这次请求结束：机器忙时读正文也要一阵，早一步就会拿还没换上的画布去核对
        if (route !== '/api/ai/chat') await response.clone().arrayBuffer().catch(() => {});
        if (init?.method === 'POST' && !response.ok) log.failed.push(route + ' ' + response.status);
        if (log.hold === route) await wait();
        return response;
      } finally { log.open--; log.at = performance.now(); }
    };` });
  const settle = () => br.waitFor('window.__cg?.view && !window.requests.open && performance.now() - window.requests.at > 120',
    { interval: 30, timeoutMs: 30_000 }); // 机器忙时首屏会超过默认的 10 秒
  const point = (target) => br.waitFor(`(() => {
    const el = ${target.startsWith('(') ? target : `document.querySelector(${JSON.stringify(target)})`};
    if (!el || el.disabled || !el.getClientRects().length) return null;
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`, { interval: 30 });
  const u = {
    br, settle,
    close: () => br.close(),
    evaluate: (code) => br.evaluate(code),
    go: async (url = ws.srv.baseUrl) => {
      await br.send('Page.navigate', { url });
      await br.waitFor('document.readyState === "complete" && window.requests');
      await settle();
    },
    click: async (target) => {
      const { x, y } = await point(target);
      await br.click(x, y);
      await settle();
    },
    type: async (target, text) => {
      await u.click(target);
      await br.evaluate(`document.querySelector(${JSON.stringify(target)}).select()`);
      if (text) await br.send('Input.insertText', { text });
      else await br.pressKey({ key: 'Backspace', code: 'Backspace', vk: 8 });
    },
    /** 关掉页面但保留窗口，模拟书签在页面不在时被改动 */
    leave: async () => {
      await br.send('Page.navigate', { url: 'about:blank' });
      await br.waitFor("location.href === 'about:blank'");
    },
    key: async (key, code, vk, modifiers = 0) => {
      await br.evaluate('document.activeElement.blur()');
      await br.pressKey({ key, code, vk, modifiers });
      await settle();
    },
    save: () => u.key('s', 'KeyS', 83, 2),
    undo: () => u.key('z', 'KeyZ', 90, 2),
    panel: async () => { if (!await br.evaluate("!!document.querySelector('#bookmarkModal.show')")) await u.click('#bookmarkBtn'); },
    closePanel: async () => { if (await br.evaluate("!!document.querySelector('#bookmarkModal.show')")) await u.click('#bookmarkModal .modal-close'); },
    /** 书签面板里某一行的按钮 */
    row: async (name, button) => {
      await u.panel();
      await u.click(`([...document.querySelectorAll('.bm')].find((r) => r.querySelector('.nm').firstChild.textContent.trim() === ${JSON.stringify(name)})?.querySelector('${button}'))`);
    },
    open: (name) => u.row(name, '.bm-open'),
    saveAs: async (name) => { await u.panel(); await u.type('#bookmarkName', name); await u.click('#bookmarkSave'); },
    feedback: () => br.evaluate("document.getElementById('bookmarkFeedback').textContent"),
    /** 搜索函数后从它的菜单里选一项 */
    functionMenu: async (name, label) => {
      await u.type('#search', name);
      const row = `#results li[data-id="${fn(name)}"]`;
      await br.waitFor(`document.querySelector('${row}')`);
      await u.click(`${row} [data-add-function]`);
      await u.click(`([...document.querySelectorAll('#ctxMenu button')].find((b) => b.textContent.includes(${JSON.stringify(label)})))`);
      await u.type('#search', '');
      await settle();
    },
    /** 不经界面直接调用入口模块的操作，窄窗口里点不到菜单时用 */
    hook: async (code) => {
      await br.evaluate(`import('/lib/hooks.js').then(({ hooks }) => ${code}).then(() => null)`);
      await settle();
    },
    add: (name) => u.functionMenu(name, '直接加入'),
    alone: (name) => u.functionMenu(name, '仅看此函数'),
    remove: (name) => u.functionMenu(name, '移出'),
    group: async (mode) => {
      await br.evaluate(`(() => { const el = document.getElementById('layoutGroupSelect'); el.value = '${mode}'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await settle();
    },
    /** 点文件框标题，在右侧变量清单里勾选或取消一个变量 */
    toggleVar: async (name) => {
      const { x, y } = await br.evaluate(`(() => {
        const box = window.__cg.view.groups[0], { x, y, k } = window.__cg.cam, r = document.getElementById('cv').getBoundingClientRect();
        return { x: r.left + x + (box.x + 15) * k, y: r.top + y + (box.y + 12) * k };
      })()`);
      await br.click(x, y);
      await settle();
      if (await br.evaluate("!!document.querySelector('#vars [data-load-vars]')")) await u.click('#vars [data-load-vars]');
      if (await br.evaluate("!!document.querySelector('[data-var-mode=\"all\"]')")) await u.click('[data-var-mode="all"]');
      await u.click(`#vars .var-row[data-id="var::${name}"] input`);
    },
    openProject: async (root) => {
      const before = await br.evaluate('window.__cg.view.projectId');
      await u.click('#projectBtn');
      await u.type('#projectPath', root);
      await u.click('#projectOpen');
      await br.waitFor(`window.__cg.view?.projectId && window.__cg.view.projectId !== ${before} && !document.querySelector('.modal.show')`);
      await settle();
    },
    review: async (id) => {
      await u.click('#timelineBtn');
      await u.click('#tlChips button[data-level=""][data-ops=""]');
      await u.click(`.ev[data-id="${id}"] .ev-review`);
      await br.waitFor(`window.__cg.at === ${id} && !document.getElementById('reviewRestore').disabled`);
      await settle();
    },
    hold: (route) => br.evaluate(`window.requests.hold = ${JSON.stringify(route)}`),
    stall: (route) => br.evaluate(`window.requests.stall = ${JSON.stringify(route)}`),
    failing: (route) => br.evaluate(`window.requests.failing = ${JSON.stringify(route)}`),
    held: () => br.waitFor('window.requests.held.length', { interval: 20 }),
    release: async () => {
      await br.evaluate('window.requests.hold = window.requests.stall = null; window.requests.held.splice(0).forEach((release) => release())');
      await settle();
    },
    /** 画布属于哪个书签、有没有未保存改动、范围：'换挡 r1 * | 入口 / 加入 / 分组' */
    canvas: () => br.evaluate(`(async () => {
      const { state, isBookmarkDirty, currentViewScope } = await import('/lib/state.js');
      const short = (ids) => ids.map((id) => id.split('::').pop()).join('+');
      const bm = state.activeBookmark, scope = currentViewScope();
      return (bm ? bm.name + ' r' + bm.revision + (isBookmarkDirty() ? ' *' : '') : '-') + ' | ' +
        [short(scope.roots), short(scope.expansions.map((e) => e.root)), scope.groupMode, ...(scope.vars.length ? [short(scope.vars)] : [])].join(' / ');
    })()`),
    shown: () => br.evaluate("window.__cg.view.nodes.filter((n) => n.kind !== 'var').map((n) => n.name).sort().join('+')"),
    alerts: () => br.evaluate('window.alerts.splice(0)'),
    /** 工具栏上书签一栏现在能点的按钮；变灰的不算 */
    toolbar: () => br.evaluate("[...document.querySelectorAll('#bookmarkSplit > button')].filter((b) => b.checkVisibility() && !b.disabled).map((b) => b.innerText.replace(/\\s+/g, ' ').trim() || b.ariaLabel).join(' | ')"),
    toast: () => br.evaluate("[...document.querySelectorAll('[role=status]')].map((el) => el.textContent).join(' ')"),
    button: () => br.evaluate("(() => { const b = document.getElementById('bookmarkQuickSave'); return b.checkVisibility() && !b.disabled ? b.textContent : ''; })()"),
  };
  await u.go();
  return u;
}
