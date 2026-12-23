/** 用用户选中的完整定义 id 获取源码，窗口换工程时丢弃迟到的请求。 */
import { t } from '../i18n.js';
import { api } from './api.js';
import { esc, state } from './state.js';
import { closeSource } from './source-pane.js';
import { locateNode } from './locate.js';

const panel = document.getElementById('definitionPreview');
let current = null;

export function sourceButton(node, compact = false) {
  if (window.__EXPORT || !node?.file || !node.line || node.external || node.manual || node.headerSymbol || node.kind === 'var') return '';
  const location = node.file + ':' + node.line;
  return `<button type="button" data-definition-line="${Number(node.line)}" data-open-definition="${esc(node.id)}" class="definition-link" aria-controls="definitionPreview"
    aria-label="${esc(t('definition.open') + ' ' + location)}" title="${esc(location)}">${compact ? '&lt;/&gt;' : esc(location)}</button>`;
}

function close(restore = true) {
  if (!current) return;
  const { controller, button } = current;
  current = null;
  controller.abort();
  panel.hidden = true;
  panel.replaceChildren();
  if (restore && button.isConnected) button.focus({ preventScroll: true });
}

export async function openDefinition(id, button) {
  if (!panel || window.__EXPORT || !state.view || state.view.sessionRevision == null) return;
  closeSource();
  close(false);
  const { projectId, sessionRevision, comparison } = state.view;
  const controller = new AbortController();
  current = { button, controller };
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = t('common.close') + ' · Esc';
  cancel.onclick = () => close();
  const title = document.createElement('strong');
  title.textContent = id;
  const content = document.createElement('div');
  content.className = 'df-code';
  content.textContent = t('df.loadingSource');
  const actions = document.createElement('div');
  actions.className = 'source-actions';
  actions.append(cancel);
  panel.replaceChildren(title, actions, content);
  panel.hidden = false;
  cancel.focus({ preventScroll: true });
  const data = await api.definitionSource(id, button.dataset.definitionLine).catch(() => null);
  if (controller.signal.aborted) return;
  if (state.view?.projectId !== projectId || state.view?.sessionRevision !== sessionRevision || state.view?.comparison?.id !== comparison?.id) return close(false);
  if (!data?.ok || data.id !== id || data.file !== id.slice(0, id.lastIndexOf('::')) || !Array.isArray(data.lines)) {
    content.textContent = t(data?.status === 403 ? 'df.sourceDenied' : 'df.sourceUnavailable');
    return;
  }
  title.textContent = id.split('::').pop() + ' · ' + data.file + ':' + data.line;
  const exists = state.view.nodes.some(n => n.id === id);
  if (exists || (!comparison && !state.at)) {
    const go = document.createElement('button');
    go.type = 'button';
    go.dataset.locateDefinition = id;
    go.textContent = t(exists ? 'definition.locate' : 'definition.add');
    go.onclick = async () => {
      if (state.view?.projectId !== projectId || state.view?.sessionRevision !== sessionRevision ||
          state.view?.comparison?.id !== comparison?.id || state.at) return close(false);
      go.disabled = true;
      try {
        if (await locateNode(id) && !controller.signal.aborted) close(false);
      } catch (error) { if (!controller.signal.aborted) alert(error.message); }
      finally { go.disabled = false; }
    };
    actions.prepend(go);
  }
  const rows = data.lines.map((line, i) => {
    const row = document.createElement('div'), number = document.createElement('span'), code = document.createElement('code');
    if (!i) row.setAttribute('aria-current', 'location');
    number.textContent = data.line + i;
    code.textContent = line;
    row.append(number, code);
    return row;
  });
  content.replaceChildren(...rows);
  if (data.line + rows.length <= data.endLine) content.append(t('definition.limit', { n: rows.length }));
}

if (panel) {
  document.addEventListener('cg:open-source', () => close(false));
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-open-definition]');
    if (!button) return;
    event.stopPropagation();
    void openDefinition(button.dataset.openDefinition, button);
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !current || document.querySelector('.modal.show, #ctxMenu.show')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close();
  }, true);
  for (const event of ['cg:project-changed', 'callgraph:langchange']) document.addEventListener(event, () => close(false));
}
