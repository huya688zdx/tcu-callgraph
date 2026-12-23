/**
 * 轻量导出的查看器：平移、缩放、点选、查找，不能改图。
 * 绘制、命中和点选规则都用应用自己的模块；右侧的关系从图中的连线现算，不另带一份。
 * 导出时由 bundle.js 只收进这里用得到的代码，所以新增导入前先想想值不值它的体积。
 */
import { state, cam, els, applyTheme, edgeKey, esc } from './state.js';
import { t } from '../i18n.js';
import { hooks } from './hooks.js';
import { draw, resize, panCanvas, finishPan } from './render.js';
import { fit, focusBox, boxInViewport, constrainCam, stopCamAnim, panCam, zoomCam, contentBounds } from './camera.js';
import { hitTest, hitTitle, hitEdges, hitHint, hitOwnLabel, selectedEdgeHit, revealHint, showTooltip, hideTooltip } from './hit.js';
import { applySelection, pickedBox, nextTrunkPick, nextEndpointPick } from './selection-state.js';
import { relationRole, roleColor } from './relation-focus.js';
import { sceneOf } from './scene-index.js';
import { edgeCaption, edgeDirection, isDataEdge } from './edge-flow.js';
import { visibleEdgeLabels } from './edge-labels.js';
import { labelText } from '/core/labels.js';
import { formatPeriod, nodePeriodBadge, periodCaption } from './period-text.js';
import { nodeName } from './paint.js';
import { nodeTag } from './node-tag.js';
import { tellApart } from './same-name.js';
import { unpackView } from './light-view.js';

const saved = window.__VIEW, $ = (id) => document.getElementById(id);
applyTheme(saved.theme);
const view = state.view = unpackView(saved.view);
const scene = () => sceneOf(view, false), node = (id) => scene().node(id);

// ---------------- 右侧 ----------------

const STATUS = { added: 'status.added', modified: 'status.modified', deleted: 'status.deleted' };
const ROLES = { direct_change: 'compare.role.direct', macro_lsb_impact: 'compare.role.macro', period_impact: 'compare.role.period', dataflow_impact: 'compare.role.data',
  caller_impact: 'compare.role.caller', callee_context: 'compare.role.callee' };
const chip = (text, style = '') => (text ? ` <i class="${style}">${esc(text)}</i>` : '');
const line = (text) => (text ? `<p>${esc(text)}</p>` : '');
const status = (item) => (STATUS[item.change] ? chip(t(STATUS[item.change]), item.change) : '');
const place = (n) => n.external ? t('node.external') : n.manual ? t(n.kind === 'var' ? 'node.manualVar' : 'node.manualFn') : `${n.file}:${n.line}`;

const sameName = new Map();
for (const n of view.nodes) sameName.set(nodeName(n), [...sameName.get(nodeName(n)) || [], n]);
const twins = (n) => sameName.get(nodeName(n)).filter((x) => x !== n);
/** 清单里写的位置：图中有同名的，写到分得开为止；同一文件里也有同名的，再加行号。 */
const where = (n) => (n.external ? t('node.external') : tellApart(n.file, twins(n).map((x) => x.file)) + (twins(n).some((x) => x.file === n.file) ? `:${n.line}` : ''));
/** 只写名字的地方，图中有同名的就带上位置。 */
const caption = (e) => edgeCaption(e, (id) => { const n = node(id); return nodeName(n) + (twins(n).length ? ` (${where(n)})` : ''); });

const SIGN = { in: '←', out: '→', both: '↔', neutral: '—' };
/** 一行一个对象，箭头和颜色与画布上选中后的一致。同名的靠车型标签和文件区分，文件总是写出来。 */
const row = (n, { edge = null, role = '', before = '', after = '' } = {}) =>
  `<button data-id="${esc(n.id)}"${edge ? ` data-edge="${view.edges.indexOf(edge)}"` : ''} title="${esc(place(n))}">${role && `<u style="color:${roleColor(role)}">${SIGN[role]}</u>`}${before}<b>${esc(nodeName(n))}</b>${chip(nodeTag(n), 'tag')}${status(edge || n)}${after}<small>${esc(where(n))}</small></button>`;

const access = (e) => ({ forward: t('offline.write'), reverse: t('offline.read'), both: t('offline.readWrite'), unknown: e.via || '' })[edgeDirection(e)];
/** 调用方式和把握：宏、指针、手动、推断都和直接调用区分开。 */
const callKind = (e) => (e.kind === 'macro' ? chip(t('edge.chipMacro')) : e.kind === 'fnptr' ? chip(t('edge.chipFnptr')) : e.manual || e.kind === 'manual' ? chip(t('edge.chipManual')) : '') +
  (e.inferred ? chip(t('offline.inferred')) : e.levelEvidence ? chip(t('legend.candidate')) : e.resolution === 'possible' ? chip(t('offline.possible')) : '');
const orderLabel = (e) => {
  const label = visibleEdgeLabels(e, view).find(l => l.preset === 'call');
  return label ? labelText(label) : '';
};
/** 按看得见的编号排；没有编号的接在后面，按行号排。 */
const orderNumber = (e, label) => Number(/\d+/.exec(label)?.[0]) || parseInt(e.callNumbers?.[0], 10) || 1e9 + (e.line || 0);

/** 一组关系：画了连线的逐条列出；都在图中但没画连线的单独列出；图外的只说还有几个。slot 见 light-view.js。 */
function section(n, title, rows, slot, role) {
  const outside = n.more?.[slot], undrawn = n.undrawn?.[slot] || [];
  if (!rows.length && !outside && !undrawn.length) return '';
  return `<h3>${t(title)} (${rows.length})</h3>${rows.join('')}${undrawn.length ? `<p>${t('offline.undrawn', { n: undrawn.length })}</p>${undrawn.map((id) => row(node(id), { role })).join('')}` : ''}` +
    (outside ? `<p>${t('offline.more', { n: outside })}</p>` : '');
}

function relations(n) {
  const isVar = n.kind === 'var', lists = { callers: [], callees: [], out: [], in: [] };
  for (const e of scene().edgesOf(n.id)) {
    const peer = node(e.from === n.id ? e.to : e.from), role = relationRole(e, n.id);
    if (isDataEdge(e)) {
      const html = row(peer, { edge: e, role, after: role === 'both' ? chip(t('offline.readWrite')) : role === 'neutral' ? chip(e.via) : '' });
      if (role !== 'in') lists.out.push(html);
      if (role === 'in' || role === 'both') lists.in.push(html);
    } else {
      const order = orderLabel(e), text = { edge: e, before: order && `<em>${esc(order)}</em>`, after: callKind(e) + (e.cond ? chip(e.cond) : '') };
      if (e.from === n.id) lists.callees.push([orderNumber(e, order), row(peer, { ...text, role: 'out' })]);
      if (e.to === n.id) lists.callers.push(row(peer, { ...text, role: 'in' }));
    }
  }
  // 对变量来说，流入的一方是写入它的函数；对函数来说，流出的一方是它写入的变量。
  if (isVar) return section(n, 'offline.writers', lists.in, 2, 'in') + section(n, 'offline.readers', lists.out, 3, 'out');
  const callees = lists.callees.sort(([a], [b]) => a - b).map(([, html]) => html);
  return section(n, 'offline.callers', lists.callers, 0, 'in') + section(n, 'offline.callees', callees, 1, 'out') +
    section(n, 'offline.writes', lists.out, 2, 'out') + section(n, 'offline.reads', lists.in, 3, 'in');
}

function periods(n) {
  if (n.crossPeriod) {
    const { writerUs, readerUs, hasIsr, protected: guarded } = n.crossPeriod, rates = (list) => list.map(formatPeriod).join(' / ') || 'ISR';
    return line(t('period.writers', { period: rates(writerUs) })) + line(t('period.readers', { period: rates(readerUs) })) + line(hasIsr && t('period.isrContext')) + line(t(guarded ? 'period.guarded' : 'period.hazard'));
  }
  const runs = n.taskPeriods?.length ? n.taskPeriods : n.previousTaskPeriods || [];
  if (!runs.length || n.kind === 'var') return '';
  const taskName = ({ task }) => {
    const [name, file] = task.split('::').reverse(), others = runs.map((r) => r.task).filter((id) => id !== task && id.endsWith('::' + name));
    return others.length ? `${name} (${tellApart(file, others.map((id) => id.split('::')[0]))})` : name;
  };
  const names = runs.map((r) => `${taskName(r)} ${r.kind === 'isr' ? 'ISR ' : ''}${formatPeriod(r.us) || (r.kind === 'isr' ? '' : t('period.unknown'))}${r.source ? ` · ${r.source}` : ''}`);
  return `<details${names.length < 3 ? ' open' : ''}><summary>${t('period.triggers')} (${names.length})${chip(periodCaption(n))}</summary>${names.map(line).join('')}</details>`;
}

function comparison(n) {
  if (!view.comparison) return '';
  const role = ROLES[n.impactRole], causes = (n.causes || []).map(([name, text]) => `${name}${text ? ` · ${text}` : ''}`);
  return (role && !(n.impactRole === 'direct_change' && n.statusSource === 'manual') ? `<p>${chip(t(role), 'role')}</p>` : '') + [...new Set([...n.reasons || [], ...causes])].map(line).join('') +
    (n.moved ? line(`${t('compare.locationBefore')}: ${n.moved[0] || '—'}`) + line(`${t('compare.locationAfter')}: ${n.moved[1] || '—'}`) : '');
}

function nodeDetail(n) {
  const macro = n.headerSymbol && `#define ${n.name}${n.macroParams ? `(${n.macroParams.join(', ')})` : ''} ${n.raw || ''}`;
  const signature = macro || (n.kind === 'var' ? n.typeText && `${n.isConst && !/\bconst\b/.test(n.typeText) ? 'const ' : ''}${n.typeText} ${n.name}` : n.params && `${n.name}(${n.params.join(', ')})`);
  return `<h2>${esc(nodeName(n))}${chip(nodeTag(n), 'tag')}${status(n)}</h2><p>${esc(place(n))}${n.isStatic ? ' · static' : ''}</p>` +
    (n.displayName && n.displayName !== n.name ? line(n.name) : '') + (signature ? `<code>${esc(signature)}</code>` : '') +
    (n.note ? `<blockquote>${esc(n.note)}</blockquote>` : '') + comparison(n) + periods(n) + relations(n);
}

function edgeDetail(e) {
  const from = node(e.from), to = node(e.to), data = isDataEdge(e), flip = edgeDirection(e) === 'reverse';
  const sites = (e.sites || [[e.line, e.cond]]).map((site) => [site].flat()).filter(([at]) => at > 0);
  const notes = visibleEdgeLabels(e, view).map((l) => `<blockquote>${esc(labelText(l))}${l.note ? ` · ${esc(l.note)}` : ''}</blockquote>`).join('');
  // 数据流按数据走的方向写：读取是从变量到函数。
  const ends = [row(from), row(to)];
  return `<h3>${t(data ? 'legend.var' : 'legend.call')}${data ? chip(access(e)) : callKind(e)}${status(e)}</h3>${flip ? ends.reverse().join('↓') : ends.join(edgeDirection(e) === 'both' ? '↕' : edgeDirection(e) === 'unknown' ? '—' : '↓')}${notes}` +
    (e.count ? `<p><b>${esc(t('compare.callsChanged', { before: e.count[0], after: e.count[1] }))}</b></p>` : '') +
    (!data && e.via ? line(e.via) : '') + (e.reason ? line(e.reason) : '') + sites.map(([at, cond]) => line(`${from.file}:${at}${cond ? ` · ${cond}` : ''}`)).join('');
}

const branch = (e) => `<button data-branch="${view.edges.indexOf(e)}" title="${esc(edgeCaption(e, (id) => `${nodeName(node(id))} ${place(node(id))}`))}">${esc(caption(e))}${isDataEdge(e) ? chip(access(e)) : callKind(e)}${chip(e.cond)}${status(e)}</button>`;

/** 没有点选或正在查找时列出图中的函数和变量，按文件归在一起。 */
function nodeList(list) {
  const files = new Map();
  for (const n of list) files.set(n.external ? t('node.external') : n.file, [...files.get(n.external ? t('node.external') : n.file) || [], n]);
  return [...files].map(([file, items]) => `<h3>${esc(file)}</h3>${items.map((n) => `<button data-id="${esc(n.id)}"><b>${esc(nodeName(n))}</b>${chip(nodeTag(n), 'tag')}${status(n)}${n.kind === 'var' ? chip(t('node.variable')) : ''}${!n.external && twins(n).some((x) => x.file === n.file) ? `<small>:${n.line}</small>` : ''}</button>`).join('')}`).join('');
}

function render() {
  const { selectedEdge: edge, trunkHits } = state, picked = pickedBox(state), n = state.selected && node(state.selected), query = $('find').value.trim().toLowerCase();
  let html;
  if (query) html = nodeList(view.nodes.filter((x) => `${nodeName(x)} ${x.name} ${x.file} ${nodeTag(x)}`.toLowerCase().includes(query))) || line(t('empty.noMatch'));
  else if (n) html = nodeDetail(n);
  else if (edge) html = (state.multiSelection?.trunk ? '' : edgeDetail(edge)) + (trunkHits?.length > 1 ? `<h3>${t('trunk.title', { n: trunkHits.length })}</h3>${trunkHits.map(branch).join('')}` : '');
  else if (picked) {
    const box = (picked.kind === 'file' ? view.groups : view.containers).find((b) => b.id === picked.id);
    html = `<h2>${esc(box.label || box.id)}</h2>${nodeList(view.nodes.filter((x) => box.root || x.group === box.id || x.group?.startsWith(box.id + '/')))}`;
  } else html = `<p>${t('offline.start')}</p>${nodeList(view.nodes)}`;
  $('detail').innerHTML = html;
}

// ---------------- 点选 ----------------

function select(target) {
  applySelection(state, target);
  $('find').value = '';
  $('side').scrollTop = 0;
  draw();
  render();
}
const selectNode = (n) => select({ node: n.id, group: n.group });

/** 从右侧选中：不在画面里就移过来，并闪一下。 */
function locate(n) {
  selectNode(n);
  if (!boxInViewport(n, 60)) focusBox(n);
  state.flash = { view: state.view, box: n, until: performance.now() + 1500, dur: 1500 };
  draw();
}

/** 指针下最上面的对象，次序与画出来的上下层一致。 */
function pick(e) {
  const hint = hitHint(e), label = !hint && hitOwnLabel(e), n = !hint && !label && hitTest(e), title = !hint && !label && !n && hitTitle(e);
  if (hint || label || n || title) return { hint, label, node: n, title };
  const edges = state.selectedEdge && !state.multiSelection?.trunk && selectedEdgeHit(e) && !(state.trunkHits?.length > 1) ? [state.selectedEdge] : hitEdges(e);
  return edges.length ? { edges } : {};
}

function click(e) {
  const hit = pick(e), trunk = state.trunkHits?.length > 1 ? state.trunkHits : null, group = state.multiSelection?.trunk ? state.multiSelection.hits : null;
  if (hit.hint) revealHint(hit.hint);
  else if (hit.label) select({ edge: hit.label.edge, labelId: hit.label.label.id });
  else if (hit.node) {
    const next = trunk && nextEndpointPick(trunk, hit.node.id, { selectedEdge: state.selectedEdge, group, focusNode: state.trunkFocusNode });
    if (next) select({ edge: next.edge, trunkHits: trunk, trunkGroup: next.group, focusNode: hit.node.id });
    else selectNode(hit.node);
  } else if (hit.title) select({ box: { kind: hit.title.kind, id: hit.title.box.id, path: hit.title.box.path } });
  else if (hit.edges?.length === 1) select({ edge: hit.edges[0] });
  else if (hit.edges) {
    const continuing = trunk?.length === hit.edges.length && trunk.every((x) => hit.edges.includes(x)), next = nextTrunkPick(hit.edges, { selectedEdge: state.selectedEdge, group, continuing });
    select({ edge: next.edge, trunkHits: hit.edges, trunkGroup: next.group });
  } else select(null);
}

// ---------------- 指针、滚轮、键盘 ----------------

function tooltip(hit) {
  const n = hit.node, e = hit.edges?.[0] || hit.label?.edge, bold = (text) => `<b>${esc(text)}</b>`;
  if (n) return `${bold(nodeName(n))}<br>${esc(place(n))}${nodePeriodBadge(n) ? `<br>${esc(nodePeriodBadge(n).text)}` : ''}${n.note ? `<br>${esc(n.note)}` : ''}`;
  if (hit.edges?.length > 1) return bold(t('trunk.title', { n: hit.edges.length }));
  if (e) return bold(caption(e)) + (isDataEdge(e) ? `<br>${esc(access(e))}` : '') + (hit.label?.label.note ? `<br>${esc(hit.label.label.note)}` : '');
  if (hit.title) return bold(hit.title.box.label || hit.title.box.id);
  return hit.hint ? hit.hint.names.slice(0, 8).map(bold).join('<br>') : '';
}

let pointer = null, drag = null;
const touches = new Map();
function hover(hit) {
  const id = hit.node?.id ?? null, edges = hit.edges || (hit.label ? [hit.label.edge] : null);
  els.cv.style.cursor = drag?.moved ? 'grabbing' : Object.values(hit).some(Boolean) ? 'pointer' : '';
  if (id === state.hover && String(edges?.map(edgeKey)) === String(state.hoverEdges?.map(edgeKey))) return;
  state.hover = id;
  state.hoverEdges = edges;
  return true;
}
hooks.refreshHover = () => { if (pointer && !drag) hover(pick(pointer)); };

els.cv.addEventListener('pointerdown', (e) => {
  if (e.button) return;
  stopCamAnim();
  hideTooltip();
  els.cv.setPointerCapture(e.pointerId);
  touches.set(e.pointerId, e);
  drag = { x: e.clientX, y: e.clientY, moved: touches.size > 1 };
});
els.cv.addEventListener('pointermove', (e) => {
  pointer = { clientX: e.clientX, clientY: e.clientY };
  if (!drag) {
    const hit = pick(e), text = tooltip(hit);
    if (hover(hit)) draw({ cameraOnly: true });
    if (text) showTooltip(e, text); else hideTooltip();
    return;
  }
  const last = touches.get(e.pointerId), other = [...touches.values()].find((p) => p.pointerId !== e.pointerId);
  if (!last) return;
  touches.set(e.pointerId, e);
  if (other) { // 两指缩放：以两指中点为准
    const rect = els.cv.getBoundingClientRect(), size = (p) => Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY) || 1, before = cam.k;
    const x = (e.clientX + other.clientX) / 2 - rect.left, y = (e.clientY + other.clientY) / 2 - rect.top;
    cam.k *= size(e) / size(last);
    constrainCam();
    cam.k = Math.min(2, cam.k);
    cam.x = x - (x - cam.x) * cam.k / before;
    cam.y = y - (y - cam.y) * cam.k / before;
    draw({ cameraOnly: true });
  } else {
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return;
    drag.moved = state.panning = true;
    els.cv.style.cursor = 'grabbing';
    panCanvas(e.clientX - last.clientX, e.clientY - last.clientY, contentBounds);
  }
});
const release = (e) => {
  touches.delete(e.pointerId);
  if (!drag || touches.size) return;
  const { moved } = drag;
  drag = null;
  state.panning = false;
  if (moved) { finishPan(); hover(pick(e)); } else if (e.type === 'pointerup') click(e);
};
els.cv.addEventListener('pointerup', release);
els.cv.addEventListener('pointercancel', release);
els.cv.addEventListener('pointerleave', () => { pointer = null; hideTooltip(); if (hover({})) draw({ cameraOnly: true }); });
els.cv.addEventListener('wheel', (e) => {
  e.preventDefault();
  hideTooltip();
  const rect = els.cv.getBoundingClientRect(), unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
  if (e.ctrlKey || e.metaKey) zoomCam(e.clientX - rect.left, e.clientY - rect.top, e.deltaY * unit);
  else if (e.shiftKey) panCam(-(e.deltaY || e.deltaX) * unit, 0);
  else panCam(-e.deltaX * unit, -e.deltaY * unit);
}, { passive: false });

const zoomBy = (delta) => zoomCam(els.cv.clientWidth / 2, els.cv.clientHeight / 2, delta);
$('offlineFit').onclick = () => fit();
$('zoomIn').onclick = () => zoomBy(-160);
$('zoomOut').onclick = () => zoomBy(160);
$('find').oninput = render;
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') select(null);
  else if (e.target.tagName !== 'INPUT' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === 'f' || e.key === 'F') fit();
    else if (e.key === '+' || e.key === '=') zoomBy(-160);
    else if (e.key === '-') zoomBy(160);
  }
});
$('detail').addEventListener('click', (e) => {
  const { id, branch: at } = e.target.closest('button')?.dataset || {};
  if (id) locate(node(id));
  else if (at) select({ edge: view.edges[at], trunkHits: state.trunkHits });
});
// 指着右侧的一行，画布上突出对应的那条关系。
$('detail').addEventListener('mouseover', (e) => {
  const { id, edge } = e.target.closest('button')?.dataset || {}, key = edge ? edgeKey(view.edges[edge]) : null;
  if ((state.hoverRelation?.edgeKey ?? null) === key || !state.selected) return;
  state.hoverRelation = key && { peerId: id, edgeKey: key };
  draw({ geometryUnchanged: true });
});
$('detail').addEventListener('mouseleave', () => { if (state.hoverRelation) { state.hoverRelation = null; draw({ geometryUnchanged: true }); } });
window.addEventListener('resize', () => { constrainCam(); resize(); });

// ---------------- 打开 ----------------

const [x, y, k, width, height] = saved.cam;
Object.assign(cam, { x, y, k });
select(saved.selected == null ? null : { node: view.nodes[saved.selected].id, group: view.nodes[saved.selected].group });
// 画布尺寸不同时只补偿中心差，保留导出时的缩放和浏览位置。
cam.x += (els.cv.clientWidth - width) / 2;
cam.y += (els.cv.clientHeight - height) / 2;
constrainCam();
if (els.cv.clientWidth < width * 0.6 || els.cv.clientHeight < height * 0.6) fit(); // 手机等小得多的窗口里，原来的位置只剩一角，改为先看全图
resize();
$('fallback').remove();
window.__cg = { view, state, cam, select, draw };
