import { t } from '../i18n.js';
import { api } from './api.js';
import { closeModal, esc, openModal } from './modal.js';
import { saveExport } from './export.js';
import { state, THEME } from './state.js';
import { deletedEdgeMarkSvg } from '/core/labels.js';
import { captureView, centreNode, isVisible, keepInside, keepShown, markNode, openingView, overview, READABLE,
  remaining, resumeView, reveal, sameNode, screenBox, shownPart, zoomAround, zoomLimits } from './flowchart-view.js';

const branchColors = { ON: ['#dcfce7', '#15803d'], OFF: ['#fef3c7', '#b45309'] };

let culling = null; // 大图只让画面附近的元素参与绘制：{ parts: [{ el, x, y, r, b }], region }
let layer = null; // 当前画好的图层对应的视角和四周多画的范围
let ui, context, graph, trail = [], expand = false, request = 0, drag, suppressNextClick = false;
let chartRequest, opener;
let camera = { x: 0, y: 0, zoom: 1 };
/** home = 打开时的视角还没动过，all = 正在看全图，free = 用户自己选的位置。前两种随窗口重算。 */
let mode = 'home';
let size = { w: 0, h: 0 };
let frame = { x: 0, y: 0 }; // 画面左上角相对窗口中心的位置
let resized = null; // 用户上次停下时的视角和画面；连续改大小都从它算起，改回来就回到原处
let shown = null; // 画面上这张图属于哪个函数 / 版本 / 宏选项
let selected = null, followed = null; // 选中的方框、刚沿着走过来的连线
let visited = []; // 沿分支走过的位置，可逐步退回
let beforeAll = null; // 看全图之前的位置
let glide = null, spaceHeld = false, ctrlHeld = false;
let scroll = { at: -Infinity, smooth: false }; // 正在进行的一次滚动
const touches = new Map(); // 屏幕上的手指
let tabbing = false, pointed = null; // 焦点是不是 Tab 走过来的；鼠标点到的调用框
let refused = false; // 左上角正说明某个选项画不出来
/** 每个函数上次看到哪里；同一次使用中关闭再打开、换版本、展开宏、下钻返回都从这里接上。 */
const memory = new Map();
const MEMORY_MAX = 200;

export const canOpenFlowchart = node => !!ui && !node.external && !node.manual && node.kind !== 'var' && !node.headerSymbol;

function macroText(macro) {
  const params = macro.params ? `(${macro.params.join(', ')})` : '';
  return `#define ${macro.name}${params}${macro.raw ? ' ' + macro.raw : ''}`;
}

function nodeColors(node) {
  // 与调用关系图共享同一套变更分类颜色（既存绿 / 变更黄 / 追加粉 / 删除灰）和描边色
  const fill = THEME.fill[node.change] || THEME.fill.existing;
  const stroke = THEME.node.border;
  return [fill, stroke];
}

function svgFor(data, interactive) {
  const nodes = data.nodes.map(node => {
    const { id, kind, w, h, x, y } = node;
    const [fill, stroke] = nodeColors(node);
    const definition = kind === 'preproc_decision';
    const diamond = definition || kind === 'decision' || kind === 'switch';
    const terminal = ['start', 'end', 'return'].includes(kind);
    const call = kind === 'call';
    const dash = definition ? ' stroke-dasharray="6 4"' : (!diamond && !terminal && THEME.node.fnDash ? ' stroke-dasharray="5 3"' : '');
    const shape = diamond
      ? `<polygon points="${w / 2},0 ${w},${h / 2} ${w / 2},${h} 0,${h / 2}"${dash}/>`
      : `<rect width="${w}" height="${h}" rx="${terminal ? h / 2 : 8}"${dash}/>`;
    const title = [`${data.fn.file}:${node.line}${node.endLine > node.line ? '–' + node.endLine : ''}`,
      node.code, ...node.macros.map(macroText),
      ...(call ? [t('flowchart.callees') + ' ' + node.callees.map(item => item.name).join(', ')] : []),
    ].filter(Boolean).join('\n\n');
    const renderNodeLine = (line, i, total) => {
      const yPos = h / 2 + (i - (total - 1) / 2) * 18;
      const weight = terminal ? ' font-weight="700"' : '';
      if (node.change === 'modified' && Array.isArray(node.diffLines) && Array.isArray(node.diffLines[i])) {
        const spans = node.diffLines[i].map(seg => {
          const text = esc(seg.text ?? '');
          if (seg.op === 'add') return `<tspan fill="#CC0000" font-weight="600">${text}</tspan>`;
          if (seg.op === 'del') return `<tspan fill="#CC0000" text-decoration="line-through">${text}</tspan>`;
          return `<tspan>${text}</tspan>`;
        }).join('');
        return `<text x="${w / 2}" y="${yPos}"${weight}>${spans}</text>`;
      }
      return `<text x="${w / 2}" y="${yPos}"${weight}>${esc(line)}</text>`;
    };
    const lineCount = (node.change === 'modified' && Array.isArray(node.diffLines) && node.diffLines.length)
      ? node.diffLines.length : node.lines.length;
    const lines = (node.change === 'modified' && Array.isArray(node.diffLines) && node.diffLines.length)
      ? node.diffLines.map((_, i) => renderNodeLine('', i, lineCount)).join('')
      : node.lines.map((line, i) => renderNodeLine(line, i, lineCount)).join('');
    const badge = definition ? `<text x="${w / 2}" y="18" fill="${stroke}">#</text>`
      : call ? `<text x="${w - 13}" y="12" fill="${THEME.node.selected}">↗</text>` : '';
    const action = !interactive ? '' : ` data-node="${id}"` +
      (call ? ` data-call="${id}" tabindex="0" role="button" aria-label="${esc(title)}"` : '');
    // 角上的箭头本身只有几个像素，垫一块透明区域才点得中。
    const open = interactive && call ? `<g data-open="${id}"><title>${esc(t('flowchart.open', { name: node.callees.map(item => item.name).join(', ') }))}</title>
      <rect x="${w - 30}" y="-4" width="34" height="28" fill="transparent" stroke="none"/>${badge}</g>` : badge;
    return `<g transform="translate(${x} ${y})"${action}><title>${esc(title)}</title>
      <g fill="${fill}" stroke="${stroke}" stroke-width="1.3">${shape}</g>${lines}${open}</g>`;
  }).join('');
  const paths = data.edges.map(edge => {
    const added = edge.change === 'added';
    const color = added ? THEME.edge.added : THEME.edge.call;
    const mk = added ? 'flowchart-arrow-added' : 'flowchart-arrow';
    const line = `<polyline points="${edge.points.map(pos => pos.join(',')).join(' ')}" stroke="${color}" marker-end="url(#${mk})"/>`;
    const drawn = edge.change === 'deleted' ? line + deletedEdgeMarkSvg(edge.points, color) : line;
    return interactive ? `<g>${drawn}<polyline data-edge="${edge.id}" class="flowchart-hit" points="${edge.points.map(pos => pos.join(',')).join(' ')}" stroke="transparent"/></g>` : drawn;
  }).join('');
  const labels = data.edges.filter(edge => edge.label).map(({ id, label, branch, labelX, labelY }) => {
    const [fill, stroke] = branchColors[branch] || ['#f1f5f9', '#475569'];
    const w = Math.max(36, label.length * 8 + 12);
    return `<g transform="translate(${labelX} ${labelY})"${interactive ? ` data-edge="${id}"` : ''}><rect x="${-w / 2}" y="-10" width="${w}" height="20" rx="10" fill="${fill}" stroke="#fff" stroke-width="1.5"/>
      <text fill="${stroke}" font-size="12" font-weight="700">${esc(label)}</text></g>`;
  }).join('');
  const frame = interactive ? '' : ` width="${data.width}" height="${data.height}"`;
  const background = interactive ? '' : `<rect width="${data.width}" height="${data.height}" fill="${THEME.bg}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg"${frame} viewBox="0 0 ${data.width} ${data.height}" preserveAspectRatio="none">
    <title>${esc(data.fn.name)} · ${esc(t('flowchart.title'))}</title>
    <defs>
      <marker id="flowchart-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
        <path d="M 0 0 L 10 5 L 0 10 Z" fill="${THEME.edge.call}"/></marker>
      <marker id="flowchart-arrow-added" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
        <path d="M 0 0 L 10 5 L 0 10 Z" fill="${THEME.edge.added}"/></marker>
    </defs>
    ${background}
    <g class="flowchart-lines" fill="none" stroke="${THEME.edge.call}" stroke-width="1.5" stroke-linejoin="round">${paths}</g>
    ${interactive ? '<g id="flowchartFocus" fill="none" stroke-linejoin="round"></g>' : ''}
    <g fill="#2C2C2A" font-family="Consolas, monospace" font-size="13" text-anchor="middle" dominant-baseline="central">${nodes}${labels}</g>
  </svg>`;
}

function visible() {
  return ui.modal.classList.contains('show');
}

function setStatus(message) {
  ui.status.textContent = message;
  ui.status.hidden = !message;
  refused = false;
}

const short = (text, max = 26) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
};
const nodeText = node => node.kind === 'start' ? 'START' : node.text;
const nodeOf = id => graph?.nodes.find(node => node.id === id);
const currentKey = () => JSON.stringify([context.projectId, context.comparisonId ?? null, trail.at(-1).id]);
const optionsKey = () => `${trail.at(-1).version}|${expand ? 1 : 0}`;

function refreshControls() {
  const ready = !!graph;
  ui.expandLabel.textContent = t('flowchart.expand', { n: graph?.macrosUsed.length ?? 0 });
  ui.versionLabel.hidden = !(graph?.fn.hasBefore && graph?.fn.hasAfter);
  ui.version.value = trail.at(-1).version;
  ui.back.hidden = trail.length < 2;
  ui.macros.hidden = !graph?.macrosUsed.length;
  ui.expand.disabled = !ready;
  for (const button of [ui.fit, ui.actual, ui.zoomIn, ui.zoomOut]) button.disabled = !ready;
  // 换选项还没画好时，画面和选项不是一回事，先不让导出。
  ui.export.disabled = !ready || shown.key !== currentKey() || shown.options !== optionsKey();
  ui.crumbs.replaceChildren();
  for (const [index, item] of trail.entries()) {
    const current = index === trail.length - 1;
    const part = document.createElement(current ? 'span' : 'button');
    part.textContent = (item.name || item.id) + '()';
    if (index > 0) ui.crumbs.append('›');
    if (current) part.setAttribute('aria-current', 'page');
    else {
      part.type = 'button';
      part.addEventListener('click', () => backTo(index));
    }
    ui.crumbs.append(part);
  }
  // 几份同名函数的流程图标题一样，写明画的是哪个文件里的那一份。
  if (graph) ui.crumbs.append(Object.assign(document.createElement('small'), { textContent: `${graph.fn.file}:${graph.fn.line}` }));
}

// ---------------- 记住与接回位置 ----------------

function remember() {
  if (!graph || !shown || size.w <= 0) return;
  stopGlide(true);
  const entry = { mode, options: shown.options, visited, place: captureView(graph, camera, size, selected),
    selected: selected && markNode(graph, selected), part: selected ? shownPart(selected, camera, size) : 0,
    beforeAll: mode === 'all' ? beforeAll : null };
  memory.delete(shown.key);
  memory.set(shown.key, entry);
  if (memory.size > MEMORY_MAX) memory.delete(memory.keys().next().value);
}

/** 新图装好后把视角接回去：停在入口的重算起始视角，其余按原来那条语句对回原处；认不准就不选中。 */
function resume(saved) {
  measure();
  selected = saved?.selected ? sameNode(graph, saved.selected) : null;
  followed = null;
  visited = saved?.visited ?? [];
  beforeAll = saved?.beforeAll ?? null;
  mode = saved?.mode ?? 'home';
  if (mode === 'all') { camera = overview(graph, size); return; }
  const inPlace = mode === 'free' || (selected && saved.part);
  camera = inPlace ? resumeView(graph, saved.place, size) : openingView(graph, size);
  if (selected) camera = keepShown(camera, selected, graph, size, saved.part);
}

function installChart(result, options) {
  const key = currentKey();
  remember();
  graph = result;
  shown = { key, options };
  trail.at(-1).name = graph.fn.name;
  ui.macroList.replaceChildren(...graph.macrosUsed.map(macro => {
    const row = document.createElement('div');
    const location = document.createElement('small');
    const code = document.createElement('pre');
    location.textContent = `${macro.file}:${macro.line}`;
    code.textContent = macroText(macro);
    row.append(location, code);
    return row;
  }));
  ui.viewport.style.background = THEME.bg;
  ui.canvas.innerHTML = svgFor(graph, true);
  layer = null;
  collectParts();
  setStatus('');
  refreshControls();
  resume(memory.get(key));
  drawMap();
  drawSelection();
  drawCamera();
  // 焦点原来在旧图的方框上，随旧图一起没了。
  if (document.activeElement === document.body) ui.viewport.focus({ preventScroll: true });
}

function clearChart() {
  remember();
  stopGlide();
  graph = shown = selected = followed = null;
  visited = [];
  ui.canvas.replaceChildren();
  culling = null;
  ui.map.hidden = true;
  ui.more.textContent = '';
  ui.what.replaceChildren();
  refreshControls();
}

/** 换选项时旧图一直留着，新图到了原地替换；换函数时等得久才清掉旧图。 */
async function loadChart({ quiet = false } = {}) {
  const current = trail.at(-1);
  const ticket = ++request;
  chartRequest?.abort();
  const controller = new AbortController();
  chartRequest = controller;
  const options = optionsKey();
  const sameFunction = shown?.key === currentKey();
  ui.calls.hidden = true;
  if (!sameFunction || shown.options !== options) ui.export.disabled = true;
  if (!quiet) setStatus(t('flowchart.loading'));
  if (!shown) clearChart();
  const leave = sameFunction ? 0 : setTimeout(() => { if (ticket === request) clearChart(); }, 200);
  try {
    const result = await api.flowchart(current.id, { ...context, expandMacros: expand, version: current.version, signal: controller.signal });
    if (ticket !== request || !visible()) return;
    if (!sameContext()) {
      closeModal();
      return;
    }
    if (!result.ok) throw new Error(result.error);
    if (quiet && sameFunction && JSON.stringify([result.nodes, result.edges, result.macrosUsed]) ===
        JSON.stringify([graph.nodes, graph.edges, graph.macrosUsed])) return;
    installChart(result, options);
  } catch (error) {
    if (ticket !== request || !visible()) return;
    if (sameFunction && graph && shown.options !== options) return refuse(error);
    clearChart();
    setStatus(`${t('flowchart.error')} ${error.message}`);
  } finally {
    clearTimeout(leave);
    if (chartRequest === controller) chartRequest = null;
  }
}

/** 选了一个画不出来的版本或选项：图留在原处，选项退回到和图一致，并说明原因。 */
function refuse(error) {
  const [version, expanded] = shown.options.split('|'), current = trail.at(-1);
  const what = current.version !== version ? t('flowchart.' + current.version) : t('flowchart.expand', { n: graph.macrosUsed.length });
  current.version = version;
  expand = ui.expand.checked = expanded === '1';
  refreshControls();
  setStatus(t('flowchart.refused', { what, reason: error.message }));
  refused = true;
}

const sameContext = () => state.view?.projectId === context.projectId && state.view?.comparison?.id === context.comparisonId;

export function openFlowchart(id) {
  const view = state.view;
  if (!ui || !view) return;
  const current = view.nodes.find(node => node.id === id);
  context = { projectId: view.projectId, comparisonId: view.comparison?.id };
  const version = view.comparison && current?.locations?.before && !current.locations.after ? 'before' : 'after';
  trail = [{ id, name: current?.name, version }];
  const [lastVersion, lastExpand] = memory.get(currentKey())?.options.split('|') ?? [];
  if (lastVersion && view.comparison) trail[0].version = lastVersion;
  expand = ui.expand.checked = lastExpand === '1';
  ui.macros.open = false;
  opener = document.activeElement;
  openModal('flowchartModal');
  ui.viewport.focus({ preventScroll: true });
  return loadChart();
}

/** 画布换了内容：工程或比较版本变了就收起；同一工程只核对这张图有没有变，位置不动。 */
export function syncFlowchart() {
  if (!ui || !visible() || !state.view) return;
  if (!sameContext()) closeModal();
  else if (shown && !chartRequest) void loadChart({ quiet: true });
}

function backTo(index) {
  trail = trail.slice(0, index + 1);
  return loadChart();
}

function openCallee(callee) {
  trail.push({ ...callee, version: trail.at(-1).version });
  return loadChart();
}

// ---------------- 视角 ----------------

function measure() {
  const { clientWidth: w, clientHeight: h } = ui.viewport, { left, top } = ui.viewport.getBoundingClientRect();
  size = { w, h };
  frame = { x: left - innerWidth / 2, y: top - innerHeight / 2 };
}

function mapBox() {
  if (ui.map.hidden) return undefined;
  const { offsetLeft: x, offsetTop: y, offsetWidth: w, offsetHeight: h } = ui.map;
  return { x, y, w, h };
}

/** 近千步的图每移动一帧都重画全部元素会掉帧；离画面较远的先不显示。 */
function collectParts() {
  culling = null;
  if (graph.nodes.length + graph.edges.length < 300) return;
  const svg = ui.canvas.firstElementChild;
  const parts = [...svg.querySelectorAll('[data-node]')].map((el, i) => {
    const { x, y, w, h } = graph.nodes[i];
    return { el, x, y, r: x + w, b: y + h };
  });
  const lines = svg.querySelector('.flowchart-lines').children;
  for (const [i, { points }] of graph.edges.entries()) {
    const xs = points.map(pos => pos[0]), ys = points.map(pos => pos[1]);
    parts.push({ el: lines[i], x: Math.min(...xs), y: Math.min(...ys), r: Math.max(...xs), b: Math.max(...ys) });
  }
  const labelled = new Map(graph.edges.filter(edge => edge.label).map(edge => [edge.id, edge]));
  for (const el of svg.querySelectorAll('g[data-edge]')) {
    const { label, labelX: x, labelY: y } = labelled.get(el.dataset.edge);
    parts.push({ el, x: x - label.length * 5 - 20, y: y - 12, r: x + label.length * 5 + 20, b: y + 12 });
  }
  culling = { parts, region: null };
}

function cull() {
  if (!culling) return;
  const { x, y, zoom } = camera, { region } = culling;
  const left = -x / zoom, top = -y / zoom, w = size.w / zoom, h = size.h / zoom;
  if (region && left - w / 2 >= region.x && top - h / 2 >= region.y && left + w * 1.5 <= region.r && top + h * 1.5 <= region.b &&
      w * 6 > region.r - region.x) return;
  const next = { x: left - w, y: top - h, r: left + w * 2, b: top + h * 2 };
  culling.region = next;
  for (const part of culling.parts) {
    const hidden = part.x > next.r || part.r < next.x || part.y > next.b || part.b < next.y;
    if (hidden === !!part.hidden) continue;
    part.hidden = hidden;
    part.el.classList.toggle('culled', hidden);
  }
}

/**
 * 平移时整张矢量图不重画：四周多画半屏，在这个范围内只移动图层，近千步的图也跟手。
 * 缩放必须重画（字才清楚），那时不多画。
 */
function paintLayer(svg) {
  const panning = layer?.zoom === camera.zoom && layer.w === size.w && layer.h === size.h;
  const px = panning ? Math.round(size.w / 2) : 0, py = panning ? Math.round(size.h / 2) : 0;
  const { x, y, zoom } = camera;
  layer = { x, y, zoom, px, py, ...size };
  cull();
  Object.assign(svg.style, { left: -px + 'px', top: -py + 'px', width: size.w + px * 2 + 'px', height: size.h + py * 2 + 'px', transform: 'none' });
  svg.setAttribute('viewBox', [-(x + px) / zoom, -(y + py) / zoom, (size.w + px * 2) / zoom, (size.h + py * 2) / zoom].join(' '));
}

function slideLayer(svg) {
  if (!layer || layer.zoom !== camera.zoom || layer.w !== size.w || layer.h !== size.h) return false;
  // 对齐到设备像素，移动中字不发虚。
  const ratio = window.devicePixelRatio || 1;
  const dx = Math.round((camera.x - layer.x) * ratio) / ratio, dy = Math.round((camera.y - layer.y) * ratio) / ratio;
  if (Math.abs(dx) > layer.px || Math.abs(dy) > layer.py) return false;
  svg.style.transform = `translate(${dx}px, ${dy}px)`;
  return true;
}

/** 缩略图平时在右下角；刚选中的方框被它压住时换到左下角，画面不动。 */
function clearMapFrom(box) {
  ui.map.classList.remove('left');
  const map = mapBox();
  if (map && box.x + box.w > map.x && box.x < map.x + map.w && box.y + box.h > map.y && box.y < map.y + map.h) ui.map.classList.add('left');
}

function drawCamera() {
  const svg = ui.canvas.firstElementChild;
  if (!svg || !graph) return;
  const { zoom } = camera;
  if (!slideLayer(svg)) paintLayer(svg);
  // 缩得很小时线条仍保持约 1 个屏幕像素，全图里才看得出走向。
  const line = String(Math.max(1.5, Math.round(10 / zoom) / 10));
  if (svg.dataset.line !== line) {
    svg.dataset.line = line;
    svg.style.setProperty('--flowchart-line', line);
    svg.style.setProperty('--flowchart-hit', 12 / Math.min(1, zoom));
    // 不到 2px 的字只剩噪点，还拖慢全图。
    svg.classList.toggle('flowchart-tiny', zoom < 0.15);
  }
  ui.zoomValue.textContent = Math.round(zoom * 100) + '%';
  const fit = t(mode === 'all' && beforeAll ? 'flowchart.fitBack' : 'flowchart.fit');
  if (ui.fit.textContent !== fit) ui.fit.textContent = fit;
  drawPosition();
}

function stopGlide(finish = false) {
  if (!glide) return;
  cancelAnimationFrame(glide.raf);
  if (finish) camera = glide.to;
  glide = null;
}

/** 平滑过渡到目标视角。anchor 给出时每一帧都锁住该点，缩放途中指针下的内容不游移。 */
function glideTo(to, anchor, tau = 45) {
  const raf = glide?.raf;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    stopGlide();
    camera = to;
    return drawCamera();
  }
  glide = { to, anchor, tau, raf, last: glide?.last ?? performance.now() };
  if (!raf) glide.raf = requestAnimationFrame(stepGlide);
}

function stepGlide(now) {
  if (!glide) return;
  const { to, anchor, tau } = glide;
  const alpha = 1 - Math.exp(-Math.max(1, now - glide.last) / tau);
  glide.last = now;
  const zoom = camera.zoom * Math.pow(to.zoom / camera.zoom, alpha);
  if (anchor) camera = zoomAround(camera, zoom, anchor.x, anchor.y);
  else camera = { zoom, x: camera.x + (to.x - camera.x) * alpha, y: camera.y + (to.y - camera.y) * alpha };
  const done = Math.abs(Math.log(to.zoom / camera.zoom)) < 0.001 && (anchor || Math.hypot(to.x - camera.x, to.y - camera.y) < 0.4);
  if (done) { camera = to; glide = null; }
  else glide.raf = requestAnimationFrame(stepGlide);
  drawCamera();
}

const goal = () => glide?.to ?? camera;

const shift = (view, dx, dy) => keepInside({ ...view, x: view.x + dx, y: view.y + dy }, graph, size);

/** 直接移动（触控板）立即生效；滚轮一格和按键用短过渡。 */
function panBy(dx, dy, { smooth = false } = {}) {
  if (!graph) return;
  mode = 'free';
  if (smooth) return glideTo(shift(goal(), dx, dy));
  // 过渡还没走完就接着滚：起点、终点一起移，不先跳到终点。
  if (glide) Object.assign(glide, { to: shift(glide.to, dx, dy), anchor: null });
  camera = shift(camera, dx, dy);
  drawCamera();
}

function zoomTo(zoom, x, y, { smooth = true } = {}) {
  if (!graph) return;
  const from = goal();
  const { min, max } = zoomLimits(graph, size);
  const next = Math.max(min, Math.min(max, zoom));
  if (Math.abs(next - from.zoom) < 1e-6) return;
  mode = 'free';
  // 连续滚动时以当前画面为准取锚点，中途移动指针也不会偏；没走完的平移先到位。
  if (glide && !glide.anchor) stopGlide(true);
  const pinned = zoomAround(camera, next, x, y);
  // 缩到底就是整张图，直接居中，不留在角落里。
  const to = next === min && min < 0.5 ? overview(graph, size) : keepInside(pinned, graph, size);
  const free = to.x === pinned.x && to.y === pinned.y;
  if (smooth) return glideTo(to, free ? { x, y } : null, 55);
  stopGlide();
  camera = to;
  drawCamera();
}

/** 按钮和键盘缩放没有指针位置：以选中的方框为准，没有就取画面中间那一块，避免放大到空白处。 */
function zoomCentre(node = selected && isVisible(selected, goal(), size) ? selected : centreNode(graph, goal(), size)) {
  const view = goal();
  if (!node) return [size.w / 2, size.h / 2];
  return [Math.max(0, Math.min(size.w, (node.x + node.w / 2) * view.zoom + view.x)),
    Math.max(0, Math.min(size.h, (node.y + node.h / 2) * view.zoom + view.y))];
}
function zoomByButton(zoom) {
  if (!graph) return;
  zoomTo(zoom, ...zoomCentre());
  // 当前画面里一个方框都没有时，顺便把最近的一块带进来。
  if (!centreNode(graph, goal(), size)) showNearest();
}
const zoomStep = factor => zoomByButton(goal().zoom * factor);
const actualSize = () => zoomByButton(1);

function showNearest() {
  const view = goal(), x = (size.w / 2 - view.x) / view.zoom, y = (size.h / 2 - view.y) / view.zoom;
  const away = node => Math.hypot(Math.max(node.x - x, 0, x - node.x - node.w), Math.max(node.y - y, 0, y - node.y - node.h));
  const near = graph.nodes.reduce((best, node) => away(node) < away(best) ? node : best);
  glideTo(keepInside(reveal(view, near, size, { pad: 60 }), graph, size));
}

/** 看全图；再按一次回到刚才的位置。 */
function toggleAll() {
  if (!graph) return;
  if (mode === 'all' && beforeAll) {
    const { place, mode: previous } = beforeAll;
    mode = previous;
    beforeAll = null;
    return glideTo(resumeView(graph, place, size), null, 70);
  }
  if (mode !== 'all') beforeAll = { mode, place: captureView(graph, goal(), size, selected) };
  mode = 'all';
  glideTo(overview(graph, size), null, 70);
}

function goHome() {
  if (!graph) return;
  mode = 'home';
  glideTo(openingView(graph, size), null, 70);
}

// ---------------- 选中与沿分支走 ----------------

function drawSelection() {
  const layer = document.getElementById('flowchartFocus');
  if (layer) {
    // 在原图上另描一层加粗的线和外框，方框和连线自己的颜色都不改。
    const lines = !selected ? [] : graph.edges.filter(edge => edge.from === selected.id || edge === followed);
    layer.innerHTML = lines.map(edge => `<polyline points="${edge.points.map(pos => pos.join(',')).join(' ')}" stroke="${
      edge.change === 'added' ? THEME.edge.added : THEME.edge.call}" class="flowchart-strong"/>`).join('') +
      (!selected ? '' : ring(selected));
  }
  drawInfo();
}

function ring({ x, y, w, h, kind }) {
  const gap = 6, stroke = `stroke="${THEME.node.selected}" class="flowchart-ring"`;
  if (['preproc_decision', 'decision', 'switch'].includes(kind)) {
    const cx = x + w / 2, cy = y + h / 2, dx = w / 2 + gap * w / h, dy = h / 2 + gap;
    return `<polygon points="${cx},${cy - dy} ${cx + dx},${cy} ${cx},${cy + dy} ${cx - dx},${cy}" ${stroke}/>`;
  }
  const radius = ['start', 'end', 'return'].includes(kind) ? h / 2 + gap : 8 + gap;
  return `<rect x="${x - gap}" y="${y - gap}" width="${w + gap * 2}" height="${h + gap * 2}" rx="${radius}" ${stroke}/>`;
}

/** 选中方框。已经完整可见时画面不动，否则只移动到刚好露出来。 */
function select(node, { edge = null, pad = 12, avoid } = {}) {
  selected = node;
  followed = edge;
  drawSelection();
  if (!node) return;
  const from = goal(), to = keepInside(reveal(from, node, size, { pad, avoid }), graph, size);
  clearMapFrom(screenBox(node, to));
  if (to.x !== from.x || to.y !== from.y) { mode = 'free'; glideTo(to, null, 80); }
}

/** 走到连线的另一端，并记下出发的位置。 */
function follow(edge, id = edge.to) {
  visited = [...visited.slice(-99), { selected: selected && markNode(graph, selected), followed, mode, place: captureView(graph, goal(), size, selected) }];
  ui.calls.hidden = true;
  select(nodeOf(id), { edge, pad: 48, avoid: mapBox() });
}

function stepBack() {
  const last = visited.at(-1);
  if (!last || !graph) return;
  visited = visited.slice(0, -1);
  ({ followed, mode } = last);
  // 走过来以后可能展开过宏、换过版本，按语句认回来。
  selected = last.selected && sameNode(graph, last.selected);
  drawSelection();
  glideTo(resumeView(graph, last.place, size), null, 80);
}

function button(text, title, onClick, className = '') {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = className;
  el.textContent = text;
  if (title) el.title = title;
  el.addEventListener('click', onClick);
  return el;
}

/** 去向按钮：ON / OFF / case 名始终完整，放不下时先缩短目标语句。 */
function branchButton(edge) {
  const target = nodeText(nodeOf(edge.to)), label = document.createElement('b'), text = document.createElement('span');
  const el = button('', target, () => follow(edge), 'branch');
  label.textContent = edge.label ? edge.label + ' → ' : t('flowchart.next') + ' ';
  text.textContent = short(target, 18);
  el.append(label, text);
  return el;
}

function chooser(title, items) {
  const heading = document.createElement('div');
  heading.textContent = title;
  ui.calls.replaceChildren(heading, ...items.map(([text, full, onClick]) => button(text, full, () => { ui.calls.hidden = true; onClick(); })));
  ui.calls.hidden = false;
  ui.calls.querySelector('button').focus();
}

const edgeItem = (edge, id) => {
  const text = nodeText(nodeOf(id));
  return [`${edge.label ? edge.label + ' → ' : '→ '}${short(text, 40)}`, text, () => follow(edge, id)];
};

function chooseCallee(node) {
  if (node.callees.length === 1) return openCallee(node.callees[0]);
  // 同名的几份写出各自的文件和行号
  const twin = callee => node.callees.some(other => other !== callee && other.name === callee.name);
  chooser(t('flowchart.callees'), node.callees.map(callee => [callee.name + (twin(callee) ? ` · ${callee.file}:${callee.line}` : ''), callee.id, () => openCallee(callee)]));
}

/** 画面下方固定高度的一行：选中了什么、能往哪走；没有选中时提示怎么操作。 */
function drawInfo() {
  if (!graph) return;
  const focused = [...ui.what.querySelectorAll('button')].indexOf(document.activeElement);
  const parts = [];
  if (visited.length) parts.push(button(t('flowchart.stepBack'), t('flowchart.stepBackHint'), stepBack, 'brief'));
  const text = document.createElement('span');
  text.className = 'flowchart-what';
  if (!selected) text.textContent = t('flowchart.hint');
  else {
    text.textContent = `${graph.fn.file.split('/').pop()}:${selected.line}  ${nodeText(selected).replace(/\s+/g, ' ')}`;
    text.title = selected.code || selected.text;
  }
  parts.push(text);
  if (selected) {
    if (selected.callees.length) parts.push(button(selected.callees.length === 1 ? t('flowchart.open', { name: selected.callees[0].name })
      : t('flowchart.openMany', { n: selected.callees.length }), '', () => chooseCallee(selected)));
    const out = graph.edges.filter(edge => edge.from === selected.id), into = graph.edges.filter(edge => edge.to === selected.id);
    if (out.length <= 3) parts.push(...out.map(branchButton));
    else parts.push(button(t('flowchart.outMany', { n: out.length }), '', () => chooser(t('flowchart.outgoing'), out.map(edge => edgeItem(edge, edge.to)))));
    if (into.length === 1) parts.push(button(t('flowchart.from'), nodeText(nodeOf(into[0].from)), () => follow(into[0], into[0].from), 'brief'));
    else if (into.length) parts.push(button(t('flowchart.fromMany', { n: into.length }), '', () => chooser(t('flowchart.incoming'), into.map(edge => {
      const [, full, go] = edgeItem(edge, edge.from);
      return [short(full, 40) + (edge.label ? ` (${edge.label})` : ''), full, go];
    }))));
  }
  ui.what.replaceChildren(...parts);
  // 用键盘一路沿分支走时，焦点留在这一行。
  if (focused >= 0) { const buttons = ui.what.querySelectorAll('button'); buttons[Math.min(focused, buttons.length - 1)]?.focus(); }
}

// ---------------- 还有多少、缩略图 ----------------

let mapScale = { sx: 1, sy: 1 };

function drawPosition() {
  const rest = remaining(graph, camera, size);
  const more = [['↑', rest.up], ['↓', rest.down], ['←', rest.left], ['→', rest.right]].filter(([, value]) => value)
    .map(([arrow, value]) => `${arrow} ${value >= 10 ? Math.round(value) : value.toFixed(1)}`).join('  ');
  const text = t('flowchart.steps', { n: graph.nodes.length }) + ' · ' + (more ? t('flowchart.more', { list: more }) : t('flowchart.allShown'));
  if (ui.more.textContent !== text) ui.more.textContent = text;
  // 一屏放不下三分之一时才需要缩略图。
  const share = Math.min(1, size.w / (graph.width * camera.zoom)) * Math.min(1, size.h / (graph.height * camera.zoom));
  ui.map.hidden = share > 0.34 || size.w < 520;
  if (ui.map.hidden) return;
  // 取景框是单独的一层，移动它不必重画整张缩略图。
  const { x, y, zoom } = camera, { sx, sy } = mapScale;
  const left = Math.max(0, -x / zoom) * sx, top = Math.max(0, -y / zoom) * sy;
  const right = Math.min(graph.width, (size.w - x) / zoom) * sx, bottom = Math.min(graph.height, (size.h - y) / zoom) * sy;
  Object.assign(ui.map.lastElementChild.style, { transform: `translate(${left}px, ${top}px)`,
    width: Math.max(4, right - left) + 'px', height: Math.max(4, bottom - top) + 'px' });
}

function drawMap() {
  const scale = Math.min(Math.min(170, size.w * 0.16) / graph.width, Math.min(190, size.h * 0.28) / graph.height);
  // 细长的图也给到能点中的宽度，方框按至少 2px 画，颜色与正图一致。
  const w = Math.max(28, graph.width * scale), h = Math.max(28, graph.height * scale), dot = 2 / scale;
  const blocks = graph.nodes.map(node => `<rect x="${node.x}" y="${node.y}" width="${Math.max(dot, node.w)}" height="${Math.max(dot, node.h)}" fill="${nodeColors(node)[0]}" stroke="${THEME.node.border}" stroke-width="${(graph.nodes.length > 200 ? 0.25 : 0.5) / scale}"/>`).join('');
  ui.map.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${graph.width} ${graph.height}" preserveAspectRatio="none">${blocks}</svg><i></i>`;
  ui.map.lastElementChild.style.color = THEME.node.selected;
  mapScale = { sx: w / graph.width, sy: h / graph.height };
}

function wireMap() {
  let held = false;
  const jump = event => {
    if (!graph) return;
    const box = ui.map.firstElementChild.getBoundingClientRect();
    const { zoom } = camera;
    const x = (event.clientX - box.left) / box.width * graph.width, y = (event.clientY - box.top) / box.height * graph.height;
    stopGlide();
    mode = 'free';
    camera = keepInside({ zoom, x: size.w / 2 - x * zoom, y: size.h / 2 - y * zoom }, graph, size);
    drawCamera();
  };
  ui.map.addEventListener('pointerdown', event => {
    event.stopPropagation();
    if (event.button !== 0) return;
    held = true;
    ui.map.setPointerCapture(event.pointerId);
    jump(event);
  });
  ui.map.addEventListener('pointermove', event => { if (held) jump(event); });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) ui.map.addEventListener(type, () => { held = false; });
  for (const type of ['click', 'dblclick']) ui.map.addEventListener(type, event => event.stopPropagation());
}

// ---------------- 指针与键盘 ----------------

function onWheel(event) {
  event.preventDefault();
  if (!graph || drag?.moved) return;
  const rect = ui.viewport.getBoundingClientRect();
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
  const dx = event.deltaX * unit, dy = event.deltaY * unit;
  if (!event.ctrlKey && !event.metaKey) {
    const [px, py] = event.shiftKey ? [dy || dx, 0] : [dx, dy];
    // 触控板是连续的小位移，直接跟手；滚轮一格很大，用短过渡免得眼睛跟丢。一次滚动从头到尾只用一种，中途换会先停后跳。
    if (event.timeStamp - scroll.at > 200) scroll.smooth = Math.max(Math.abs(px), Math.abs(py)) >= 50;
    scroll.at = event.timeStamp;
    return panBy(-px, -py, { smooth: scroll.smooth });
  }
  // 双指捏合在浏览器里也是带 Ctrl 的滚轮，但没有真的按下 Ctrl，位移是小数，数值也小得多。
  const pinch = !ctrlHeld && !event.metaKey && !Number.isInteger(event.deltaY);
  const factor = Math.exp(pinch ? -Math.max(-50, Math.min(50, dy)) * 0.01 : -Math.max(-400, Math.min(400, dy)) * 0.0015);
  // 平移或看全图的过渡还没走完：就从现在的画面开始缩放，不先跳到终点。
  if (glide && !glide.anchor) stopGlide();
  zoomTo(goal().zoom * factor, event.clientX - rect.left, event.clientY - rect.top, { smooth: !pinch });
}

/** 两指张合：两指中点下的内容跟着手指走。 */
function pinchTo(before, after) {
  const centre = ([a, b]) => [(a.x + b.x) / 2, (a.y + b.y) / 2], gap = ([a, b]) => Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  const { left, top } = ui.viewport.getBoundingClientRect(), { min, max } = zoomLimits(graph, size);
  const [x, y] = centre(before), [toX, toY] = centre(after);
  const zoom = Math.max(min, Math.min(max, camera.zoom * gap(after) / gap(before)));
  mode = 'free';
  camera = shift(zoomAround(camera, zoom, x - left, y - top), toX - x, toY - y);
  drawCamera();
}

function onPointerDown(event) {
  suppressNextClick = false;
  if (!graph || ![0, 1].includes(event.button) || event.target.closest('#flowchartCalls')) return;
  if (event.button === 1) event.preventDefault();
  ui.calls.hidden = true;
  if (refused) setStatus('');
  stopGlide();
  if (event.pointerType === 'touch') {
    touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (touches.size > 1) return endDrag();
  }
  drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, moved: false, grab: event.button === 1 || spaceHeld };
  if (drag.grab) ui.viewport.classList.add('panning');
}

function onPointerMove(event) {
  ctrlHeld = event.ctrlKey;
  if (touches.size === 2 && touches.has(event.pointerId) && graph) {
    const before = [...touches.values()];
    touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    suppressNextClick = true;
    return pinchTo(before, [...touches.values()]);
  }
  if (drag?.id !== event.pointerId) return;
  // 松开发生在窗口外时收不到 pointerup。
  if (!event.buttons) return endDrag();
  if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4) {
    // 从现在的画面拖起：按下之后可能又滚动过。
    stopGlide();
    Object.assign(drag, { moved: true, x: drag.startX - camera.x, y: drag.startY - camera.y });
    try { ui.viewport.setPointerCapture(drag.id); } catch { /* 指针已经抬起 */ }
    ui.viewport.classList.add('panning');
  }
  if (!drag.moved) return;
  Object.assign(drag, { lastX: event.clientX, lastY: event.clientY });
  mode = 'free';
  camera = keepInside({ zoom: camera.zoom, x: event.clientX - drag.x, y: event.clientY - drag.y }, graph, size);
  drawCamera();
}

function onPointerEnd(event) {
  // 指针从方框交给画面接管时，方框会先报一次「失去接管」，那不是松手。
  if (event.type === 'lostpointercapture' && event.target !== ui.viewport) return;
  touches.delete(event.pointerId);
  if (!drag || drag.id === event.pointerId) endDrag();
}

function endDrag() {
  if (drag?.moved || drag?.grab) suppressNextClick = true;
  drag = null;
  ui.viewport.classList.remove('panning');
}

function onClick(event) {
  if (event.target.closest('#flowchartCalls')) return;
  if (suppressNextClick) { suppressNextClick = false; return; }
  if (!graph) return;
  const open = event.target.closest('[data-open]');
  if (open) return chooseCallee(nodeOf(open.dataset.open));
  const block = event.target.closest('[data-node]');
  if (block) return select(nodeOf(block.dataset.node));
  const line = event.target.closest('[data-edge]');
  if (line && event.detail < 2) return follow(graph.edges.find(edge => edge.id === line.dataset.edge));
  if (selected && !line) select(null);
}

function onDoubleClick(event) {
  if (!graph || event.target.closest('#flowchartCalls, [data-open]')) return;
  const rect = ui.viewport.getBoundingClientRect();
  if (goal().zoom < READABLE) return zoomTo(1, event.clientX - rect.left, event.clientY - rect.top);
  const call = event.target.closest('[data-call]');
  if (call) chooseCallee(nodeOf(call.dataset.call));
}

function onKeyDown(event) {
  if (!visible()) return;
  tabbing = event.key === 'Tab';
  const field = event.target?.closest?.('input, textarea, select, .fsel') || event.target?.isContentEditable;
  if (event.key === 'Escape' && !ui.calls.hidden) {
    // 先收起选择列表，流程图留着。
    ui.calls.hidden = true;
    ui.viewport.focus({ preventScroll: true });
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  if (!graph || field || event.ctrlKey || event.metaKey) return;
  const onButton = !!event.target?.closest?.('button, summary');
  const page = size.h * 0.85, step = event.shiftKey ? 240 : 80;
  const actions = {
    f: toggleAll, 0: toggleAll, 1: actualSize, '+': () => zoomStep(1.25), '=': () => zoomStep(1.25),
    '-': () => zoomStep(0.8), _: () => zoomStep(0.8), Home: goHome,
    ArrowUp: () => panBy(0, step, { smooth: true }), ArrowDown: () => panBy(0, -step, { smooth: true }),
    ArrowLeft: () => panBy(step, 0, { smooth: true }), ArrowRight: () => panBy(-step, 0, { smooth: true }),
    PageUp: () => panBy(0, page, { smooth: true }), PageDown: () => panBy(0, -page, { smooth: true }), Backspace: stepBack,
  };
  if (event.altKey) {
    if (event.key !== 'ArrowLeft') return;
    event.preventDefault();
    return stepBack();
  }
  if (event.key === ' ' && event.repeat) return event.preventDefault();
  if (event.key === ' ' && !onButton) {
    event.preventDefault();
    // 键盘走到的调用框是按钮，空格等于按它；鼠标点过的仍是按住空格拖动。
    const call = event.target.closest?.('[data-call]')?.dataset.call;
    if (call && call !== pointed) return chooseCallee(nodeOf(call));
    spaceHeld = true;
    ui.viewport.classList.add('grabbing-ready');
    return;
  }
  if (event.key === 'Enter' && !onButton) {
    const call = event.target.closest?.('[data-call]');
    const node = call ? nodeOf(call.dataset.call) : selected;
    if (!node?.callees.length) return;
    event.preventDefault();
    return chooseCallee(node);
  }
  const action = actions[event.key.length === 1 ? event.key.toLowerCase() : event.key];
  if (!action) return;
  event.preventDefault();
  action();
}

const releaseSpace = () => { spaceHeld = false; ui.viewport.classList.remove('grabbing-ready'); };

export function wireFlowchart() {
  const get = name => document.getElementById('flowchart' + name);
  if (ui || !get('Modal')) return;
  ui = Object.fromEntries(['Modal', 'Crumbs', 'Back', 'Expand', 'ExpandLabel', 'Version', 'VersionLabel', 'Macros',
    'MacroList', 'Viewport', 'Status', 'Calls', 'Canvas', 'Fit', 'Actual', 'ZoomIn', 'ZoomOut', 'ZoomValue', 'Export',
    'What', 'More', 'Map']
    .map(name => [name[0].toLowerCase() + name.slice(1), get(name)]));
  ui.modal.addEventListener('cg:modal-closed', () => {
    request++;
    chartRequest?.abort();
    // 弹层此时已经隐藏，尺寸沿用最后一次量到的。
    clearChart();
    endDrag();
    touches.clear();
    releaseSpace();
    setStatus('');
    if (opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
    else document.activeElement?.blur?.();
    opener = null;
  });

  ui.back.addEventListener('click', () => backTo(trail.length - 2));
  ui.expand.addEventListener('change', () => {
    expand = ui.expand.checked;
    loadChart();
  });
  ui.version.addEventListener('change', () => {
    trail.at(-1).version = ui.version.value;
    loadChart();
    // 用鼠标选完版本，方向键接着移动图，而不是又打开列表。
    setTimeout(() => { if (visible() && !ui.versionLabel.querySelector('button')?.matches(':focus-visible')) ui.viewport.focus({ preventScroll: true }); });
  });
  ui.fit.addEventListener('click', toggleAll);
  ui.actual.addEventListener('click', actualSize);
  ui.zoomIn.addEventListener('click', () => zoomStep(1.25));
  ui.zoomOut.addEventListener('click', () => zoomStep(0.8));
  ui.export.addEventListener('click', async () => {
    try {
      await saveExport('svg', new Blob([svgFor(graph, false)], { type: 'image/svg+xml' }),
        `${graph.fn.name}_${t('flowchart.title')}`);
    } catch (error) {
      if (visible()) setStatus(`${t('flowchart.exportError')} ${error.message}`);
    }
  });
  // 用鼠标点过工具栏后焦点还给图，方向键和空格才继续管用；键盘操作不受影响。
  ui.modal.addEventListener('click', event => {
    if (event.detail && visible() && event.target.closest('.flowchart-toolbar, .flowchart-info') &&
        !event.target.closest('.fsel, select') && ui.calls.hidden) ui.viewport.focus({ preventScroll: true });
  });
  // 与主画布一致：滚轮上下平移、Shift+滚轮左右平移、Ctrl+滚轮或双指捏合以指针为中心缩放。
  ui.viewport.addEventListener('wheel', onWheel, { passive: false });
  ui.calls.addEventListener('wheel', event => { if (!event.ctrlKey) event.stopPropagation(); }, { passive: true });
  ui.modal.addEventListener('wheel', event => { if (event.ctrlKey) event.preventDefault(); }, { passive: false });
  ui.viewport.addEventListener('pointerdown', onPointerDown);
  ui.viewport.addEventListener('pointermove', onPointerMove);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) ui.viewport.addEventListener(type, onPointerEnd);
  // 中键默认会启动浏览器的自动滚动。
  ui.viewport.addEventListener('mousedown', event => { if (event.button === 1) event.preventDefault(); });
  ui.viewport.addEventListener('click', onClick);
  ui.viewport.addEventListener('dblclick', onDoubleClick);
  ui.canvas.addEventListener('focusin', event => {
    const call = event.target.closest('[data-call]')?.dataset.call;
    if (!call) return;
    // 只有 Tab 走过来才露出它；切回窗口时浏览器也会把焦点还给它，那时画面不动。鼠标点击由 click 处理。
    if (drag) pointed = call;
    else if (tabbing) { pointed = null; select(nodeOf(call)); }
  });
  wireMap();
  document.addEventListener('keydown', onKeyDown, true);
  for (const type of ['keydown', 'keyup']) window.addEventListener(type, event => { ctrlHeld = event.ctrlKey; }, true);
  document.addEventListener('keyup', event => { if (event.key === ' ') releaseSpace(); tabbing = false; });
  window.addEventListener('blur', () => { releaseSpace(); tabbing = ctrlHeld = false; });
  new ResizeObserver(() => {
    if (!visible() || !graph) return;
    const before = { size, frame };
    measure();
    if (before.size.w === size.w && before.size.h === size.h) return;
    stopGlide(true);
    if (resized?.result !== camera || resized.selected !== selected) {
      resized = { ...before, camera, selected, part: selected ? shownPart(selected, camera, before.size) : 0 };
    }
    // 打开宏列表等只挤掉一部分画面时图在屏幕上不动，改窗口时画面中心不动。
    if (mode === 'home') camera = openingView(graph, size);
    else if (mode === 'all') camera = overview(graph, size);
    else camera = shift(resized.camera, resized.frame.x - frame.x, resized.frame.y - frame.y);
    if (selected && mode !== 'all') camera = keepShown(camera, selected, graph, size, resized.part);
    resized.result = camera;
    if (drag?.moved) Object.assign(drag, { x: drag.lastX - camera.x, y: drag.lastY - camera.y });
    drawCamera();
    if (selected) clearMapFrom(screenBox(selected, camera));
  }).observe(ui.viewport);
  document.addEventListener('callgraph:langchange', () => {
    if (!visible()) return;
    refreshControls();
    if (graph) { drawInfo(); drawCamera(); }
  });
}
