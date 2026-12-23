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
/** 一个维度里可以选的取值；最后一个是「其余车型」，即没有自己目录、只用公共文件的那些。 */
const optionsIn = d => [...d.values.map(v => v.value), ...(d.rest ? [d.rest.value] : [])];
const dimensionOf = label => dimensions().find(d => optionsIn(d).includes(label));
export const activeValues = () => dimensions().flatMap(d => (d.active ? [d.active] : []));

/** 维度的称呼与「全部」选项的文字；只有一个维度时统一叫车型，机种表列出的那一维就是车型，也不用目录名称呼。 */
export const dimensionText = id => {
  const { name: own, source } = dimensions().find(d => d.id === id) ?? {}, name = dimensions().length > 1 && !source && own;
  return name ? { title: name, all: t('variant.allOf', { name }) } : { title: t('variant.title'), all: t('variant.all') };
};

/** 标签给人看的写法：目录名照旧，「其余车型」按界面语言；几个维度以 / 连接。 */
export const variantText = label => String(label).split('/').map((part) => {
  const dimension = dimensions().find(d => d.rest?.value === part);
  return !dimension ? part : dimensions().length > 1 && dimension.name ? t('variant.restOf', { name: dimension.name }) : t('variant.rest');
}).join('/');
/** 这个车型是凭什么认出来的。 */
const evidenceText = (value) => {
  const dimension = dimensionOf(value), item = dimension?.values.find(v => v.value === value);
  return !item?.evidence ? '' : item.evidence === 'table' ? t('variant.byTable', { file: dimension.source.file.split('/').at(-1) }) : t('variant.byDirectory');
};
/** 用自己的一份顶替这个公共文件的车型。 */
const replacedIn = file => state.variants?.replaced?.find(([common]) => common === file)?.slice(1) || [];

/** 车型标签。variant 缺省表示名字不需要区分，空串是公共代码里的那一份。 */
export function variantTag(node) {
  if (node?.variant === undefined) return '';
  if (!node.variant) {
    const others = node.file ? replacedIn(node.file) : [];
    return `<span class="vtag common"${others.length ? ` title="${esc(t('variant.replacedIn', { variants: others.join(t('list.separator')) }))}"` : ''}>${esc(t(others.length ? 'variant.rest' : 'variant.common'))}</span>`;
  }
  return node.variant.split('/').map((label) => {
    const [fill, ink] = variantColor(label, dimensionOf(label)?.values.map(v => v.value)), why = evidenceText(label);
    return `<span class="vtag" style="background:${fill};color:${ink}"${why ? ` title="${esc(why)}"` : ''}>${esc(label)}</span>`;
  }).join('');
}

/** 标签与定位路径的纯文本，用于标题和菜单。 */
export const variantCaption = node => (node?.variant === undefined ? '' : nodeTag(node) || t('variant.common'));
/** 名字后面跟车型标签；不需要区分时就是名字本身。 */
export const nameHtml = (name, node) => [esc(name), variantTag(node)].filter(Boolean).join(' ');
export const locationHtml = node => `${variantTag(node)}${esc(nodePlace(node))}:${esc(node.line ?? '')}`;

/** 机种表里这个车型的一行说明，表里没有时就是目录名。 */
export const vehicleLabel = value => dimensionOf(value)?.values.find(v => v.value === value)?.label || value;
const positionOf = (value) => { const d = dimensionOf(value); return d ? optionsIn(d).indexOf(value) : -1; };
/** 按界面上的车型次序排列，机种表存在时就是文件里的次序。 */
export const inListOrder = values => values.toSorted((a, b) => positionOf(a.value) - positionOf(b.value));
/** 同名定义不止一份时，名字后面必须写出是哪一份：能区分开的路径和行号。 */
export const namesakePlace = node => (node?.namesakes > 1 && node.file ? `${nodePlace(node)}:${node.line ?? ''}` : '');

/** 文件属于哪些车型，按目录归属判断；不论名字是否需要区分。 */
export function variantsOfFile(file) {
  const path = String(file || '') + '/';
  return dimensions().flatMap(d => d.values.filter(v => v.directories.some(dir => path.startsWith(dir + '/'))).map(v => v.value).slice(0, 1));
}

/** 不是每个车型都用这个文件：放在车型目录里，或者有的车型用自己的一份顶替了它。 */
export const onlySome = file => variantsOfFile(file).length > 0 || replacedIn(file).length > 0;

export const sameDimension = (a, b) => dimensionOf(a) === dimensionOf(b);

/** 文件属于同一维度里的另一个取值，或者是被 labels 自己的一份顶替的公共文件，不会和 labels 一起进构建。 */
export const conflictsWith = (file, labels) => replacedIn(file).some(own => labels.includes(own)) || variantsOfFile(file).some((own) => {
  const values = optionsIn(dimensionOf(own));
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

/** 同一处调用的几个候选算一次：各车型各有实现，或看不出会链接哪一份同名定义。 */
export function countCallSites(edges) {
  const sites = new Set();
  return edges.reduce((n, e) => {
    if (!e.variants && !e.ambiguous) return n + 1;
    if (sites.has(e.siteId)) return n;
    sites.add(e.siteId);
    return n + 1;
  }, 0);
}

const optionOf = ({ value, name, label, rows }) => {
  const option = new Option(rows?.length > 1 ? t('variant.rows', { label, n: rows.length }) : label || value, value ?? name);
  if (rows) option.title = rows.join('\n');
  option.disabled = value === undefined;
  return option;
};

/** 「公共 / 其余车型」：没有自己目录的车型都用公共文件。只写在机种表里的车型也属于这一项。 */
function restOption({ rest, absent }) {
  if (!rest) return [];
  const option = new Option(variantText(rest.value), rest.value), names = (absent || []).map(item => item.name);
  option.title = [t('variant.restHint'), ...(names.length ? [names.slice(0, 20).join(t('list.separator')) + (names.length > 20 ? '…' : '')] : [])].join('\n');
  return [option];
}

/** 有机种表时分三组：表里的车型（照文件次序）、只有目录的、只写在表里的。后者没有自己的源码，选「其余车型」即可。 */
function optionsOf(dimension) {
  const { source, values, absent } = dimension;
  if (!source) return [...values.map(optionOf), ...restOption(dimension)];
  const file = source.file.split('/').at(-1);
  return [['variant.listed', values.filter(v => v.rows)], ['variant.unlisted', values.filter(v => !v.rows)], ['variant.absent', absent]]
    .filter(([, items]) => items.length).map(([key, items]) => {
      const group = document.createElement('optgroup');
      group.label = t(key, { file });
      group.append(...items.map(optionOf));
      return group;
    }).concat(restOption(dimension));
}

/** 选了构建配置时，车型由它编译的文件决定，页面上只说明，不能再选。 */
function buildNotice({ config, vehicles, rest }) {
  const notice = document.createElement('span'), names = vehicles.length ? vehicles : [rest];
  notice.className = 'hint';
  notice.dataset.build = '';
  notice.textContent = t('variant.byBuild', { variants: names.map(name => (name === rest ? t('variant.rest') : name)).join(t('list.separator')) });
  notice.title = t('variant.byBuildHint', { config });
  return notice;
}

function renderPicker() {
  if (!picker) return;
  const { unmatched, build } = state.variants ?? {};
  picker.hidden = !dimensions().length && !unmatched && !build;
  picker.replaceChildren(...dimensions().map((dimension) => {
    const select = document.createElement('select');
    select.className = 'toolbar-select variant-select';
    select.dataset.dimension = dimension.id;
    const { title, all } = dimensionText(dimension.id), { source } = dimension;
    select.setAttribute('aria-label', title);
    select.append(new Option(all, ''), ...optionsOf(dimension));
    select.value = dimension.active || '';
    if (source) {
      const chosen = dimension.values.find(v => v.value === dimension.active)?.rows || [];
      select.title = [t('variant.hint'), t('variant.source', { file: source.file, n: source.rows }), ...chosen].join('\n');
    } else select.title = `${t('variant.hint')}\n${t('variant.byDirectory')}`;
    select.disabled = !!window.__EXPORT;
    return select;
  }));
  picker.title = dimensions().length ? t('variant.hint') : '';
  if (build) picker.append(buildNotice(build));
  if (!unmatched) return;
  const notice = document.createElement('span');
  notice.className = 'hint';
  notice.textContent = t('variant.unmatched', { file: unmatched.split('/').at(-1) });
  notice.title = t('variant.unmatchedHint', { file: unmatched });
  picker.append(notice);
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
