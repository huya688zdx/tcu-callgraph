/**
 * 车型：工具栏的当前车型选择、各处函数名旁的车型标签。
 * 只有工程里存在互斥的车型目录时才出现；标签只在同名函数需要区分时显示。
 */
import { t } from '../i18n.js';
import { state, esc } from './state.js';
import { api } from './api.js';
import { hooks } from './hooks.js';
import { nodeTag } from './node-tag.js';
import { nodePlace, variantColor } from './variant-text.js';

const picker = document.getElementById('variantPicker');
let sequence = 0;

const dimensions = () => state.variants?.dimensions || [];
const dimensionOf = label => dimensions().find(d => d.values.some(v => v.value === label));
export const activeValues = () => dimensions().flatMap(d => (d.active ? [d.active] : []));

/** 维度的称呼与「全部」选项的文字；只有一个维度时统一叫车型。 */
export const dimensionText = id => {
  const name = dimensions().length > 1 && dimensions().find(d => d.id === id)?.name;
  return name ? { title: name, all: t('variant.allOf', { name }) } : { title: t('variant.title'), all: t('variant.all') };
};

/** 车型标签。variant 缺省表示名字不需要区分，空串是公共代码里的那一份。 */
export function variantTag(node) {
  if (node?.variant === undefined) return '';
  if (!nodeTag(node)) return `<span class="vtag common">${esc(t('variant.common'))}</span>`;
  return nodeTag(node).split('/').map((label) => {
    const [fill, ink] = variantColor(label, dimensionOf(label)?.values.map(v => v.value));
    return `<span class="vtag" style="background:${fill};color:${ink}">${esc(label)}</span>`;
  }).join('');
}

/** 标签与定位路径的纯文本，用于标题和菜单。 */
export const variantCaption = node => (node?.variant === undefined ? '' : nodeTag(node) || t('variant.common'));
/** 名字后面跟车型标签；不需要区分时就是名字本身。 */
export const nameHtml = (name, node) => [esc(name), variantTag(node)].filter(Boolean).join(' ');
export const locationHtml = node => `${variantTag(node)}${esc(nodePlace(node))}:${esc(node.line ?? '')}`;

/** 文件属于哪些车型，按目录归属判断；不论名字是否需要区分。 */
export function variantsOfFile(file) {
  const path = String(file || '') + '/';
  return dimensions().flatMap(d => d.values.filter(v => v.directories.some(dir => path.startsWith(dir + '/'))).map(v => v.value).slice(0, 1));
}

/** 文件属于同一维度里的另一个取值，不会和 labels 一起进构建。 */
export const conflictsWith = (file, labels) => variantsOfFile(file).some((own) => {
  const values = dimensionOf(own).values.map(v => v.value);
  return labels.some(label => label !== own && values.includes(label));
});
export const outsideActive = file => conflictsWith(file, activeValues());

/** 画布上占多数的车型：没有选定车型时，新添加的函数优先沿用它。 */
export function dominantVariant() {
  return dimensions().flatMap((d) => {
    if (d.active) return [d.active];
    const counts = new Map();
    for (const node of state.view?.nodes || []) {
      const label = variantsOfFile(node.file).find(value => d.values.some(v => v.value === value));
      if (label) counts.set(label, (counts.get(label) || 0) + 1);
    }
    const [first, second] = [...counts].sort((a, b) => b[1] - a[1]);
    return first && first[1] > (second?.[1] || 0) ? [first[0]] : [];
  });
}

/** 同一处调用在各车型的实现算一次。 */
export function countCallSites(edges) {
  const sites = new Set();
  return edges.reduce((n, e) => {
    if (!e.variants && e.variantBasis !== 'ambiguous') return n + 1;
    if (sites.has(e.siteId)) return n;
    sites.add(e.siteId);
    return n + 1;
  }, 0);
}

function renderPicker() {
  if (!picker) return;
  picker.hidden = !dimensions().length;
  picker.replaceChildren(...dimensions().map((dimension) => {
    const select = document.createElement('select');
    select.className = 'toolbar-select variant-select';
    select.dataset.dimension = dimension.id;
    const { title, all } = dimensionText(dimension.id);
    select.setAttribute('aria-label', title);
    select.append(new Option(all, ''),
      ...dimension.values.map(({ value }) => new Option(value, value)));
    select.value = dimension.active || '';
    select.disabled = !!window.__EXPORT;
    return select;
  }));
  picker.title = t('variant.hint');
  const reason = document.getElementById('variantReason');
  if (reason) {
    const source = state.variants?.sourceSelection;
    reason.hidden = !source && !dimensions().length;
    reason.textContent = source ? t('variant.selected', { n: source.excluded }) : t('variant.inferred');
    reason.onclick = () => document.getElementById('buildConfigBtn')?.click();
  }
}

export async function loadVariants() {
  const seq = ++sequence;
  const data = await api.variants();
  if (seq !== sequence) return;
  state.variants = Array.isArray(data?.dimensions) ? data : null;
  renderPicker();
  document.dispatchEvent(new CustomEvent('cg:variants'));
}

/** 别的页面或 AI 改了当前车型：同步选择并刷新画布与搜索。 */
export async function refreshVariants() {
  await loadVariants();
  await hooks.variantChanged?.();
}

picker?.addEventListener('change', async (event) => {
  const { dimension } = event.target.dataset;
  if (!dimension) return;
  const select = event.target;
  select.disabled = true;
  try {
    const result = await api.setVariant(dimension, select.value || null);
    if (!result?.ok) throw new Error(result?.error || t('variant.failed'));
    sequence++;
    state.variants = result;
    renderPicker();
    document.dispatchEvent(new CustomEvent('cg:variants'));
    await hooks.variantChanged?.();
  } catch (error) {
    alert(error.message || t('variant.failed'));
    await loadVariants();
  }
});
document.addEventListener('callgraph:langchange', renderPicker);
