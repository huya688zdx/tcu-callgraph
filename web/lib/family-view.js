import { t } from '../i18n.js';
import { normalizeLabels } from '/core/labels.js';
import { visibleVariableFamilies } from '/core/variable-family-view.js';
import { showNotice } from './add-notice.js';
import { state, currentViewScope } from './state.js';
import { api } from './api.js';
import { buildSVG } from './svg.js';

let active;

export function closeStaleFamilies() {
  if (active && (active.source !== state.view || state.at || active.lang !== document.documentElement.lang)) active.dialog.close();
}

// 折叠只取一份临时排版。原图继续持有完整 ID、标注、可撤销操作及导出内容。
async function project(source, groups, signal) {
  if (!groups.length) return source;
  const hidden = new Set(groups.flatMap(g => g.ids.slice(1)));
  const scope = currentViewScope();
  const view = await api.view({ ...scope, positions: undefined, signal,
    vars: scope.vars.filter(id => !hidden.has(id)), hiddenVars: [...new Set([...scope.hiddenVars, ...hidden])] });
  const expected = new Set(source.nodes.filter(n => !hidden.has(n.id)).map(n => n.id));
  if (view.projectId !== source.projectId || view.sessionRevision !== source.sessionRevision || view.comparison ||
      !view.nodes || view.nodes.length !== expected.size || view.nodes.some(n => !expected.has(n.id))) {
    throw new Error(t('common.viewChanged'));
  }
  // 重排期间有增删或标注变化时，不展示与原图关系不同的预览。
  const relations = edges => edges.map(e => JSON.stringify([
    e.from, e.to, e.kind, e.line, e.via, e.change, e.skipChangeColor, normalizeLabels(e.labels ?? e.label), e.callNumbers,
  ])).sort();
  const kept = relations(source.edges.filter(e => !hidden.has(e.from) && !hidden.has(e.to)));
  const actual = relations(view.edges);
  if (kept.length !== actual.length || kept.some((key, i) => actual[i] !== key)) {
    throw new Error(t('common.viewChanged'));
  }
  const nodes = new Map(view.nodes.map(n => [n.id, n]));
  for (const { ids, name } of groups) {
    const n = nodes.get(ids[0]);
    n.name = name;
    n.typeText = [n.typeText, '×' + ids.length].filter(Boolean).join('  ');
  }
  return view;
}

export function openFamilies() {
  const source = state.view;
  if (active || !source?.variableFamilies?.length || source.comparison || state.at || window.__EXPORT) return;
  // 备注、颜色及边标签可以在原地修改，打开时再次检查，不能沿用加载时的判断。
  const families = visibleVariableFamilies(source);
  if (!families.length) { showNotice(t('common.viewChanged')); return; }
  const names = new Map(source.nodes.map(n => [n.id, n.name]));
  const dialog = document.createElement('dialog');
  dialog.id = 'familyView';
  dialog.setAttribute('aria-label', t('family.title'));
  const make = (parent, tag, text, className) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    parent.append(el);
    return el;
  };
  const tools = make(dialog, 'div', '', 'family-tools');
  make(tools, 'b', t('family.title'));
  const count = make(tools, 'output');
  const zoomOut = make(tools, 'button', '−'), zoomIn = make(tools, 'button', '+');
  zoomOut.setAttribute('aria-label', t('view.zoomOut'));
  zoomIn.setAttribute('aria-label', t('view.zoomIn'));
  const fit = make(tools, 'button', t('view.fit'));
  const close = make(tools, 'button', t('common.close'));
  const list = make(dialog, 'div', '', 'family-list');
  make(list, 'span', t('family.hint'));
  const groups = families.map(ids => {
    const name = names.get(ids[0]) + '…' + names.get(ids.at(-1)).match(/\d+$/)[0];
    const button = make(list, 'button', name);
    button.title = ids.map(id => names.get(id)).join(', ');
    button.setAttribute('aria-pressed', 'true');
    button.onclick = () => {
      button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
      void refresh();
    };
    return { ids, name, button };
  });
  const frame = make(dialog, 'div', '', 'family-image');
  const image = make(frame, 'img');
  image.alt = t('family.title');
  image.draggable = false;
  let request, url, scale = 1, drag;
  function zoom(next) {
    if (!image.naturalWidth) return;
    const before = scale || 1;
    scale = Math.max(0.01, Math.min(5, next));
    const x = frame.scrollLeft + frame.clientWidth / 2, y = frame.scrollTop + frame.clientHeight / 2;
    image.style.width = image.naturalWidth * scale + 'px';
    image.style.height = image.naturalHeight * scale + 'px';
    frame.scrollTo(x * scale / before - frame.clientWidth / 2, y * scale / before - frame.clientHeight / 2);
  }
  const resize = () => zoom(Math.min(1.5, frame.clientWidth / image.naturalWidth, frame.clientHeight / image.naturalHeight));
  fit.onclick = resize;
  zoomIn.onclick = () => zoom(scale * 1.25);
  zoomOut.onclick = () => zoom(scale / 1.25);
  frame.onwheel = e => {
    e.preventDefault();
    zoom(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
  };
  frame.onpointerdown = e => {
    frame.setPointerCapture(e.pointerId);
    drag = { x: e.clientX + frame.scrollLeft, y: e.clientY + frame.scrollTop };
  };
  frame.onpointermove = e => { if (drag) frame.scrollTo(drag.x - e.clientX, drag.y - e.clientY); };
  frame.onlostpointercapture = () => { drag = null; };

  async function refresh() {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    count.textContent = t('family.loading');
    image.hidden = true;
    try {
      const selected = groups.filter(g => g.button.getAttribute('aria-pressed') === 'true');
      const view = await project(source, selected, signal);
      if (signal.aborted || source !== state.view) return;
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(new Blob([buildSVG(view)], { type: 'image/svg+xml' }));
      image.src = url;
      await image.decode();
      if (signal.aborted) return;
      image.hidden = false;
      resize();
      count.textContent = t('family.count', { n: view.nodes.filter(n => n.kind === 'var').length });
    } catch (err) {
      if (!signal.aborted) count.textContent = err.message || t('app.viewFailed');
    }
  }
  close.onclick = () => dialog.close();
  dialog.onkeydown = e => e.stopPropagation();
  dialog.onclose = () => {
    request?.abort();
    if (url) URL.revokeObjectURL(url);
    window.removeEventListener('resize', resize);
    dialog.remove();
    active = null;
  };
  document.body.append(dialog);
  active = { dialog, source, lang: document.documentElement.lang };
  dialog.showModal();
  window.addEventListener('resize', resize);
  void refresh();
}
