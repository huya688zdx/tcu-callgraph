/**
 * 单文件 HTML 导出，双击即可离线打开。
 *   默认（看图）：只带这张图和看图用得到的代码，见 light-view.js、viewer.js、bundle.js。
 *   complete（完整）：带上变量清单、逐个函数的详情和应用的全部编辑模块，离线也能继续调整布局、再导出图片。
 */
import { state, cam, els, esc, THEME } from './state.js';
import { api } from './api.js';
import { getLang, t } from '../i18n.js';
import { bundle, stringsIn } from './bundle.js';
import { outsideCounts, packView, undrawnRelations } from './light-view.js';

/** 机种表列着整个工程的车型，是内部资料；离线文件只带标签和配色要用的取值清单。 */
const withoutTable = data => data && { ...data, unmatched: undefined, dimensions: data.dimensions.map(({ source, absent, values, ...dimension }) =>
  ({ ...dimension, values: values.map(({ label, rows, ...value }) => value) })) };

export async function buildStandaloneHtml({ complete = false } = {}) {
  const view = structuredClone(state.view);
  const [content, project] = await Promise.all([(complete ? completePage : lightPage)(view), api.project()]);
  if (state.view?.projectId !== view.projectId || project.id !== view.projectId) {
    throw new Error('导出过程中工程已切换，请重新导出');
  }
  const roots = view.roots?.length ? view.roots : [view.root];
  const title = (view.nodes.find((n) => n.id === roots[0])?.name || roots[0] || project.name) + (roots.length > 1 ? ` +${roots.length - 1}` : '');
  return shell(title, content(title, project));
}

async function source(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('读取导出模块失败：' + url);
  return response.text();
}

const legend = () => {
  const copy = document.getElementById('legend').cloneNode(true);
  copy.querySelector('#clearLegend')?.remove();
  for (const el of copy.querySelectorAll('[role=button]')) {
    for (const attr of ['role', 'tabindex', 'aria-pressed', 'title']) el.removeAttribute(attr);
  }
  for (const el of copy.querySelectorAll('*')) for (const { name } of [...el.attributes]) if (name.startsWith('data-i18n')) el.removeAttribute(name);
  // 导出的页面没有服务端也没有这些开关，图例只作说明
  for (const button of copy.querySelectorAll('button')) {
    const span = document.createElement('span');
    span.append(...button.childNodes);
    button.replaceWith(span);
  }
  return copy.outerHTML;
};

// ---------------- 看图用 ----------------

// 窄屏上下排；又窄又矮时上下排放不下，横向够宽就仍左右排，再小就整页滚动：右侧在任何窗口大小下都够得着。
const LIGHT_CSS = `
#view { display:grid; height:100vh; overflow:auto; grid-template:auto minmax(8rem,1fr) / minmax(0,1fr) min(340px,34vw); grid-template-areas:"top top" "main side"; }
#view header { display:flex; flex-wrap:wrap; align-items:center; gap:6px 12px; padding:8px 12px; }
#view header :is(b,span) { min-width:0; overflow-wrap:anywhere; }
#view header .hint { flex:1 1 300px; white-space:normal; }
#side { grid-area:side; padding:10px; border-left:1px solid #DEDDD6; overflow-wrap:anywhere; }
#side #find { width:100%; }
#side h2 { margin:12px 0 4px; font-size:15px; }
#side h3 { margin:14px 0 4px; font-size:12px; color:#5F5E5A; }
#side p { margin:4px 0; font-size:12px; color:#5F5E5A; line-height:1.6; }
#side code { display:block; margin:6px 0; font-size:12px; }
#side button { display:block; width:100%; height:auto; padding:4px 6px; border:0; border-radius:6px; text-align:left; white-space:normal; }
#side button:is(:hover,:focus-visible) { background:#E6F1FB; }
#side small { display:inline-block; margin-left:8px; color:#888780; }
#side u { margin-right:6px; font-weight:700; text-decoration:none; }
#side summary { cursor:pointer; font-size:12px; color:#5F5E5A; }
#side em { margin-right:5px; font-style:normal; color:#185FA5; font-size:11px; }
#side i { margin-left:4px; padding:0 5px; border-radius:5px; font-style:normal; font-weight:400; font-size:11px; color:#5F5E5A; background:#F0F0EB; }
#side i.tag { color:#5B4B1E; background:#FFF; box-shadow:inset 0 0 0 1px #7A6A3C; }
#side i.added { color:#B4232F; background:#FDECEE; } #side i.modified { color:#7A5B00; background:#FFF6C9; } #side i.deleted { background:#DADAD6; }
#side blockquote { margin:6px 0; padding:4px 8px; border-left:3px solid #EF9F27; font-size:12px; background:#FFFAF0; }
#cv { touch-action:none; }
@media (max-height:34rem) { #view header { padding:4px 12px; } #view header .hint { display:none; } }
@media (max-width:720px) and (min-height:34.01rem), (max-width:30rem) { #view { grid-template:auto minmax(10rem,56fr) minmax(8rem,44fr) / minmax(0,1fr); grid-template-areas:"top" "main" "side"; } #side { border:0; } #view header .hint { order:1; flex-basis:100%; } }`;

/** 应用样式里对这份页面起作用的那些规则。图例、画布背景、按钮因此始终和应用一致。 */
function matchingCss(body) {
  const page = new DOMParser().parseFromString(`<html lang="${getLang()}"><body>${body}</body></html>`, 'text/html');
  const keep = (rules) => [...rules].map((rule) => {
    if (rule.selectorText) {
      try { return page.querySelector(rule.selectorText.replace(/::[\w-]+|:(?:hover|focus-visible|focus|active)/g, '')) ? rule.cssText : ''; } catch { return ''; }
    }
    const inner = rule instanceof CSSMediaRule ? keep(rule.cssRules) : '';
    return inner && `@media ${rule.conditionText}{${inner}}`;
  }).join('');
  return [...document.styleSheets].map((sheet) => keep(sheet.cssRules)).join('');
}

async function lightPage(view) {
  const functions = view.nodes.filter((n) => n.kind !== 'var');
  const [variables, details, code] = await Promise.all([api.vars(), Promise.all(functions.map(async (n) => [n.id, await api.node(n.id)])),
    bundle('/lib/viewer.js', async (url) => (url === '/i18n.js' ? TEXTS : source(url)))]);
  if (!variables.list) throw new Error(variables.error || '读取变量清单失败');
  const texts = Object.fromEntries([...stringsIn(code)].map((key) => [key, t(key)]).filter(([key, text]) => text !== key));
  const selected = view.nodes.findIndex((n) => n.id === state.selected);
  const data = { language: getLang(), texts, theme: structuredClone(THEME), selected: selected < 0 ? null : selected,
    cam: [cam.x, cam.y, cam.k, els.cv.clientWidth, els.cv.clientHeight], view: packView(view, outsideCounts(view, details, variables.list), undrawnRelations(view, details, variables.list)) };
  return (title, project) => {
    const counts = t('offline.counts', { f: functions.length, v: view.nodes.length - functions.length, e: view.edges.length });
    const body = `<div id="view"><header><b>${esc(title)}</b><span>${esc(project.name)} · ${esc(counts)}</span><span class="hint">${esc(t('offline.lightHint'))}</span>` +
      `<button id="zoomOut" aria-label="${esc(t('offline.zoomOut'))}">−</button><button id="zoomIn" aria-label="${esc(t('offline.zoomIn'))}">＋</button><button id="offlineFit">${esc(t('help.fit'))}</button></header>` +
      `<main><canvas id="cv"></canvas><div class="canvas-status">${legend()}</div><div id="tooltip"></div></main>` +
      `<aside id="side"><input id="find" type="search" placeholder="${esc(t('offline.find'))}" aria-label="${esc(t('offline.find'))}"><div id="detail"></div></aside></div>`;
    return { css: matchingCss(body) + LIGHT_CSS, body, name: '__VIEW', data, code: `'use strict';{${code}}` };
  };
}

/** 导出只带当前语言用得到的词条，代替整张多语言表。 */
const TEXTS = `const { texts, language } = window.__VIEW;
export const getLang = () => language;
export const t = (key, vars = {}) => (texts[key] ?? key).replace(/\\{(\\w+)\\}/g, (match, name) => vars[name] ?? match);`;

// ---------------- 完整 ----------------

async function completePage(view) {
  if (view.comparison) { // 比较目录在本机的位置不写进文件
    for (const key of ['projectPath', 'beforePath', 'afterPath', 'mappings']) delete view.comparison[key];
    view.comparison.git = Boolean(view.comparison.git);
  }
  const snapshot = { view, cam: { ...cam }, width: els.cv.clientWidth, height: els.cv.clientHeight,
    selected: state.selected, ctxBox: state.ctxBox && { ...state.ctxBox },
    vars: [...state.vars], hiddenVars: [...state.hiddenVars],
    theme: structuredClone(THEME), language: getLang(), variants: structuredClone(withoutTable(state.variants)) };
  const right = document.getElementById('right').cloneNode(true);
  right.removeAttribute('data-mode');
  right.querySelectorAll('.fsel').forEach(wrap => wrap.replaceWith(wrap.querySelector('select')));
  right.querySelectorAll('#secLabel, #pairFlowBar').forEach(panel => panel.remove());

  // 只收集此离线入口实际依赖的现有模块；统一模块地址，避免 file:// 下的相对导入和跨域限制。
  const sources = {};
  async function collect(url) {
    if (Object.hasOwn(sources, url)) return;
    sources[url] = '';
    const dependencies = [];
    sources[url] = (await source(url)).replace(
      /^((?:import|export)\s+(?:[^'";]+?\sfrom\s*)?)['"]([^'"\r\n]+)['"]/gm,
      (match, prefix, spec) => {
        const dep = new URL(spec, location.origin + url).pathname;
        dependencies.push(dep);
        return prefix + JSON.stringify('https://callgraph.invalid' + dep);
      });
    await Promise.all(dependencies.map(collect));
  }
  const [, variables, details] = await Promise.all([
    collect('/lib/offline.js'), api.vars(),
    Promise.all(view.nodes.filter((n) => n.kind !== 'var').map(async (n) => [n.id, await api.node(n.id)])),
  ]);
  if (!variables.list) throw new Error(variables.error || '读取变量清单失败');
  snapshot.variables = variables.list;
  snapshot.details = Object.fromEntries(details);
  return (title, project) => {
    // 工程在本机的位置不写进要发给别人的文件；保存图片时记目录用工程名区分即可。
    snapshot.project = { id: project.id, name: project.name, path: project.name };
    const css = [...document.querySelectorAll('style')].map((s) => s.textContent).join('\n') + `
#app { grid-template-columns: minmax(0, 1fr) 310px; grid-template-areas: "top top" "main right"; }
.offline-bar { display:flex; align-items:center; flex-wrap:wrap; gap:12px; padding:10px 14px; }
.offline-bar > span { min-width:0; overflow-wrap:anywhere; }
.offline-bar .hint { white-space:normal; }
@media (max-width:720px) {
  #app { grid-template-columns:minmax(0, 1fr); grid-template-areas:"top" "main" "right";
    grid-template-rows:auto minmax(18rem, 56vh) minmax(16rem, 1fr); }
}`;
    const body = `<div id="app">
<header class="offline-bar"><b>${esc(t('app.title'))}</b><span>${esc(title)}</span><button id="offlineFit">${esc(t('help.fit'))}</button>
<button id="offlinePng">${esc(t('offline.png'))}</button><button id="offlineSvg">${esc(t('btn.svg'))}</button>
<span class="hint">${esc(t('offline.hint'))}</span></header>
<main><canvas id="cv"></canvas><div class="canvas-status">${legend()}</div><div id="tooltip"></div><div id="ctxMenu" class="ctx-menu"></div></main>
${right.outerHTML}
</div><div hidden><input id="search"><ul id="results"></ul></div>`;
    return { css, body, name: '__EXPORT', data: { snapshot, sources }, code: `{
const imports = {}, add = (type, text) => { const script = document.createElement('script'); script.type = type; script.textContent = text; document.body.append(script); };
for (const [url, source] of Object.entries(__EXPORT.sources)) imports['https://callgraph.invalid' + url] = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
const blocked = [];
addEventListener('securitypolicyviolation', (e) => blocked.push(e.violatedDirective + ' ' + e.blockedURI));
add('importmap', JSON.stringify({ imports }));
add('module', 'import "https://callgraph.invalid/lib/offline.js"; document.getElementById("fallback").remove();');
document.body.lastElementChild.onerror = () => { document.getElementById('fallback').textContent = ${JSON.stringify(t('offline.blocked'))} + (blocked.length ? ' (' + blocked[0] + ')' : ''); };
}` };
  };
}

// ---------------- 外壳 ----------------

async function squeeze(text) {
  const bytes = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  // 每 4 字节编码成 5 个 ASCII 字符。避开 <，压缩数据绝不可能截断 script 标签。
  const pad = (4 - bytes.length % 4) % 4;
  const codes = new Uint8Array(5 * (bytes.length + pad) / 4);
  for (let i = 0, k = 0; i < bytes.length; i += 4, k += 5) {
    let n = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
    for (let j = 4; j >= 0; j--) {
      const digit = 35 + n % 85;
      codes[k + j] = digit === 60 ? 120 : digit;
      n = Math.floor(n / 85);
    }
  }
  return pad + new TextDecoder().decode(codes);
}

/**
 * 样式、页面、数据和代码压成一段文字，打开时由浏览器自带的解压还原，不联网也不需要服务。
 * 打不开时（浏览器太旧、脚本被禁）一秒后显示说明，正常打开看不到它。
 */
async function shell(title, content) {
  return `<!doctype html>
<html lang="${getLang()}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · ${esc(t('offline.title'))}</title>
<style>#fallback{font:15px/1.8 sans-serif;padding:15vh 10vw;opacity:0;animation:late 0s 1s forwards}@keyframes late{to{opacity:1}}</style></head><body>
<p id="fallback">${esc(t('offline.unsupported'))}</p>
<script type="text/plain" id="pack">${await squeeze(JSON.stringify(content))}</script>
<script>
addEventListener('error', (e) => document.getElementById('fallback')?.append(' (' + e.message + ')'));
(async () => {
  const s = document.getElementById('pack').textContent;
  const bytes = new Uint8Array((s.length - 1) / 5 * 4 - Number(s[0]));
  for (let i = 1, k = 0; i < s.length; k += 4) {
    let n = 0;
    for (let j = 0; j < 5; j++) {
      const c = s.charCodeAt(i++);
      n = n * 85 + (c === 120 ? 60 : c) - 35;
    }
    for (let j = 3; j >= 0; j--) { bytes[k + j] = n; n >>>= 8; }
  }
  const { css, body, name, data, code } = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
  document.head.append(Object.assign(document.createElement('style'), { textContent: css }));
  document.body.insertAdjacentHTML('beforeend', body);
  window[name] = data;
  document.body.append(Object.assign(document.createElement('script'), { textContent: code }));
})().catch((error) => document.getElementById('fallback').append(' (' + error.message + ')'));
</script></body></html>`;
}
