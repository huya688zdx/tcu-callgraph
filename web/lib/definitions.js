/**
 * 同名函数的选择窗口。手上只有名字、工程里却有几份定义的入口都走这里：搜索回车、说不清指向哪一份的调用、
 * 助手里的名字、手工添加、旧画布里的占位入口。逐份列出车型、路径和行号，可以先看源码；
 * 选中后交回完整 id，之后不再按名字查找。只依赖弹层与接口，动作由调用方决定。
 */
import { t } from '../i18n.js';
import { state } from './state.js';
import { api } from './api.js';
import { openModal, closeModal, esc } from './modal.js';
import { outsideActive, variantTag, variantText } from './variants.js';

const modal = document.getElementById('definitionModal');
const list = document.getElementById('definitionList');
const filter = document.getElementById('definitionFilter');
const message = document.getElementById('definitionMessage');
const outside = document.getElementById('definitionOutside');
let sequence = 0;
let current = null;

const shown = id => state.view?.nodes.some(node => node.id === id);
const chip = text => `<span class="chip">${esc(text)}</span>`;

/** 完整相对路径，各份之间不同的几段加粗：路径很长时一眼看出差别在哪里。 */
function pathHtml(file, others) {
  const rest = others.filter(other => other !== file).map(other => new Set(other.split('/')));
  return file.split('/').map(part => (rest.length && !rest.every(parts => parts.has(part)) ? `<b>${esc(part)}</b>` : esc(part))).join('/<wbr>');
}

function render() {
  const { definitions } = current, query = filter.value.trim().toLowerCase();
  const files = [...new Set(definitions.map(item => item.file))];
  list.innerHTML = definitions.filter(item => `${item.file} ${item.variant || ''}`.toLowerCase().includes(query)).map(item => `<li data-definition="${esc(item.id)}" data-line="${esc(item.line)}">
    <div class="definition-row"><button type="button" data-pick-definition>${variantTag(item)}<span class="definition-path">${pathHtml(item.file, files)}${item.manual ? '' : `:${esc(item.line)}`}</span>
      ${item.cond ? chip(`#if ${item.cond}`) : ''}${item.variants ? chip(item.variants.map(variantText).join(t('list.separator'))) : ''}${shown(item.id) ? chip(t('compare.inCanvas')) : ''}${item.hidden ? chip(t('expand.removed')) : ''}${item.isStatic ? chip(t('node.static')) : ''}${item.manual ? chip(t('node.manualFn')) : ''}${item.isWeak ? chip(t('definition.weak')) : ''}${item.doubt ? chip(t(`definition.doubt.${item.doubt}`)) : ''}${item.replacedIn ? chip(t('variant.replacedIn', { variants: item.replacedIn.map(variantText).join(t('list.separator')) })) : ''}${outsideActive(item.file) ? chip(t('definition.otherVariant')) : ''}</button>
      ${item.manual ? '' : `<button type="button" data-definition-source aria-expanded="false">${esc(t('definition.source'))}</button>`}</div>
    <pre hidden></pre></li>`).join('') || (definitions.length ? `<li class="empty">${esc(t('empty.noMatch'))}</li>` : '');
}

/** 当前构建配置没有编译的那几份：写明在哪里、为什么不能选，以及去哪里调整。 */
export function outsideHtml({ config, matches, total }) {
  if (!total) return '';
  return `<p>${esc(t('definition.outside', { n: total, config }))}</p>
    <ul>${matches.slice(0, 20).map(({ name, file, line }) => `<li>${esc(name)} · ${esc(file)}:${esc(line)}</li>`).join('')}${total > 20 ? '<li>…</li>' : ''}</ul>
    <button type="button" data-open-build-config>${esc(t('definition.openConfig'))}</button>`;
}

document.addEventListener('click', (event) => {
  if (!event.target.closest('[data-open-build-config]')) return;
  closeModal();
  document.getElementById('buildConfigBtn')?.click();
});

/**
 * 让用户在同名定义里选一份。
 * @param {string} name 函数名，不是 id
 * @param {{pick:(id:string) => void}} options 选中后得到完整 id
 */
export async function chooseDefinition(name, { pick }) {
  if (!modal) return;
  const seq = ++sequence, focused = document.activeElement;
  current = { name, pick, definitions: [], focused };
  document.getElementById('definitionTitle').textContent = t('definition.title', { name });
  filter.value = '';
  filter.hidden = true;
  list.replaceChildren();
  outside.replaceChildren();
  message.textContent = t('expand.loading');
  openModal('definitionModal');
  list.focus({ preventScroll: true });
  const live = () => seq === sequence && modal.classList.contains('show');
  // 构建之外的文件要逐个读，不让它挡住已经有的结果。
  const excluded = api.definitionsOutside(name).catch(() => null);
  try {
    const result = await api.definitions(name);
    if (!live()) return;
    if (!result?.ok) throw new Error(result?.error || t('expand.failed'));
    current.definitions = result.definitions;
    filter.hidden = result.definitions.length < 9;
    message.textContent = result.definitions.length ? t('definition.hint', { n: result.definitions.length }) : t('definition.none');
    render();
    if (!filter.hidden) filter.focus({ preventScroll: true });
  } catch (error) {
    if (live()) message.textContent = error.message;
  }
  const other = await excluded;
  const exact = other?.matches?.filter(match => match.name === name) || [];
  if (live()) outside.innerHTML = outsideHtml({ config: other?.config, matches: exact, total: exact.length });
}

/** 双击一份定义时，第二下会落在刚打开的菜单外面，把它又关掉。紧接着落在同一处的这一下不算。 */
function ignoreSecondClick({ clientX, clientY, detail }) {
  if (!detail) return; // 键盘按下的
  const types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick'], until = performance.now() + 500;
  const release = () => { for (const type of types) window.removeEventListener(type, swallow, true); };
  const swallow = (event) => {
    if (performance.now() > until || Math.hypot(event.clientX - clientX, event.clientY - clientY) > 6) return release();
    event.stopImmediatePropagation();
    event.preventDefault();
  };
  for (const type of types) window.addEventListener(type, swallow, true);
  setTimeout(release, 500);
}

async function toggleSource(button) {
  const row = button.closest('[data-definition]'), code = row.querySelector('pre'), open = code.hidden;
  code.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  if (!open || code.childElementCount) return;
  code.textContent = t('df.loadingSource');
  try {
    const source = await api.definitionSource(row.dataset.definition, row.dataset.line);
    if (!source?.ok) throw new Error(source?.error || t('df.sourceUnavailable'));
    code.innerHTML = source.lines.map((text, i) => `<span data-line="${source.line + i}">${esc(text)}\n</span>`).join('') +
      (source.line + source.lines.length <= source.endLine ? '<span>…</span>' : '');
  } catch (error) { code.textContent = error.message; }
}

list?.addEventListener('click', (event) => {
  const source = event.target.closest('[data-definition-source]');
  if (source) return void toggleSource(source);
  const row = event.target.closest('[data-pick-definition]')?.closest('[data-definition]');
  if (!row) return;
  const { pick, focused } = current;
  ignoreSecondClick(event);
  closeModal();
  if (focused?.isConnected) focused.focus({ preventScroll: true });
  pick(row.dataset.definition);
});
filter?.addEventListener('input', render);
modal?.addEventListener('cg:modal-closed', () => { sequence++; });
// 上下键在各份之间移动；打开时不预先停在第一份上，连按两次回车不会误选。
modal?.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const rows = [...list.querySelectorAll('[data-pick-definition]')];
  if (!rows.length) return;
  event.preventDefault();
  const at = rows.indexOf(document.activeElement);
  rows[event.key === 'ArrowDown' ? Math.min(at + 1, rows.length - 1) : at < 0 ? rows.length - 1 : Math.max(at - 1, 0)].focus();
});
