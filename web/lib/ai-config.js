/**
 * 连接模型：地址、模型、密钥，以及长度、思考和分头调查。表单只建一份，设置页和「还没有连接模型」的空白页轮流用它。
 *
 * 保存不依赖连得上：先存，再测，测不通也写明已经存了。密钥从不发到页面，换地址时服务端会清掉旧的。
 */
import { getLang, t } from '../i18n.js';
import { h, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { menuItem } from './ai-popover.js';
import { formatTokens, formatWindow } from './ai-usage.js';
import { api, clientId } from './api.js';

const SAVE_TIMEOUT = 10_000;
const EFFORTS = ['default', 'off', 'low', 'medium', 'high'];
const TOOL_MODES = ['auto', 'tools', 'prompt'];
export const DEFAULT_WINDOW = 32768;
const DEFAULT_OUTPUT = 8192;

/** 文字跟着语言走的元素。 */
const said = (tag, key, attrs, ...kids) => h(tag, { 'data-i18n': key, ...attrs }, t(key), ...kids);
const button = (id, key, onclick, { ic, kind = '' } = {}) => h('button.b' + (kind && '.' + kind), { type: 'button', id, onclick }, ic ? icon(ic, true) : null, said('span', key));

/**
 * home：表单平时待的地方。popovers：模型清单用的弹层。onChange()：存下的配置或模型清单变了。onReady()：第一次连接好了。
 * report(取文字, 是否出错)：在输入区改模型、思考程度时说一声。
 */
export function createConfig({ home, popovers, onChange, onReady, report }) {
  let config = { baseUrl: 'http://127.0.0.1:11434/v1', model: '', hasApiKey: false, toolMode: 'auto', reasoningEffort: 'default', contextWindow: DEFAULT_WINDOW, maxTokens: DEFAULT_OUTPUT, subagentEnabled: true, subagentMaxConcurrency: 2, subagentMaxSteps: 6 };
  let overhead = {}, loading = null, quick = false;
  let untried = false; // 第一次存下的还没有测通：表单先不收起来，不然看不到结果
  let models = [], modelsOf = '', fetching = null; // modelsOf：清单是哪个地址的
  const configured = () => Boolean(config.baseUrl && config.model);

  /* ---------- 表单 ---------- */

  const url = h('input.mono', { id: 'aiBaseUrl', type: 'url', placeholder: 'http://127.0.0.1:11434/v1', spellcheck: 'false' });
  const model = h('input.mono', { id: 'aiModel', type: 'text', 'data-i18n-ph': 'ai.conf.modelPh', placeholder: t('ai.conf.modelPh'), spellcheck: 'false' });
  const key = h('input', { id: 'aiApiKey', type: 'password', autocomplete: 'off' });
  const number = (id, min, max) => h('input', { id, type: 'number', min, max, step: 1 });
  const windowEl = number('aiContextWindow', 4096, 1048576), outputEl = number('aiMaxTokens', 0, 65536), stepsEl = number('aiSubagentMaxSteps', 2, 12);
  const choice = (id, list, prefix, label) => h('select', { id, 'data-i18n-aria-label': label, 'aria-label': t(label) }, list.map(value => (prefix ? said('option', prefix + value, { value }) : h('option', { value }, value))));
  const effort = choice('aiReasoningEffort', EFFORTS, 'ai.conf.effort.', 'ai.conf.effort'), tools = choice('aiToolMode', TOOL_MODES, 'ai.conf.tools.', 'ai.conf.toolMode'), tracks = choice('aiSubagentConcurrency', ['1', '2', '3'], '', 'ai.conf.atOnce');
  const split = h('input', { id: 'aiSubagentEnabled', type: 'checkbox' });
  const listBtn = button('aiFetchModels', 'ai.conf.models', () => void chooseModel(), { ic: 'redo' }), clearBtn = button('aiClearKey', 'ai.conf.clearKey', () => void clearKey(), { ic: 'trash' });
  const status = h('div.ai-status', { id: 'aiApiStatus', role: 'status' });
  const saveBtn = button('aiSaveApi', 'ai.conf.save', () => void save(), { kind: 'pri' }), testBtn = button('aiTestConn', 'ai.conf.testOnly', () => void test());
  const field = (label, control, help) => h('div.fld', null, h('label', { for: (control.id || control.querySelector('input').id) }, said('span.lb', label)), control, help ? said('span.hp', help) : null);
  const group = (name, label, ...kids) => { const now = h('span.mut.el'), box = h('details', { 'data-group': name }, h('summary', null, icon('chevron', true), said('b', label), now), h('div.cols', null, kids)); box.now = now; return box; };
  const lengths = group('length', 'ai.conf.length', field('ai.conf.window', windowEl), field('ai.conf.output', outputEl, 'ai.conf.outputHint'), field('ai.conf.effort', effort));
  const running = group('tracks', 'ai.conf.tracks', h('label.ck', null, split, h('span', null, said('span', 'ai.conf.split'), said('span.hp', 'ai.conf.splitHint'))), field('ai.conf.atOnce', tracks), field('ai.conf.steps', stepsEl), field('ai.conf.toolMode', tools));
  const form = h('div.ai-form', null,
    field('ai.conf.url', url, 'ai.conf.urlHint'), field('ai.conf.model', h('div.join', null, model, listBtn)), field('ai.conf.key', h('div.join', null, key, clearBtn), 'ai.conf.keyHint'),
    lengths, running, h('div.savebar', null, status, h('div.acts', null, saveBtn, testBtn, said('span.mut', 'ai.conf.saveHint'))));

  /* ---------- 状态 ---------- */

  let words = null;
  /** kind：busy 正在做 | ok | bad。text 是取文字的函数，换语言会跟着变。 */
  function tell(text, kind = 'ok') {
    words = text ? [text, kind] : null;
    status.className = 'ai-status' + (kind === 'bad' ? ' err' : '');
    put(status, text ? [kind === 'busy' ? h('i.spin') : icon(kind === 'bad' ? 'warn' : 'check'), h('span', null, typeof text === 'function' ? text() : text)] : null);
  }
  const names = (list, prefix) => list.map(value => [value, t(prefix + value)]);
  function summaries() {
    lengths.now.textContent = t('ai.conf.lengthNow', { window: formatWindow(windowEl.value), output: Number(outputEl.value) ? formatTokens(outputEl.value) : t('ai.conf.noLimit'), effort: t('ai.conf.effort.' + effort.value) });
    running.now.textContent = split.checked ? t('ai.conf.tracksNow', { tracks: tracks.value, steps: stepsEl.value, tools: t('ai.conf.tools.' + tools.value) }) : t('ai.conf.tracksOff', { tools: t('ai.conf.tools.' + tools.value) });
    key.placeholder = t(config.hasApiKey ? 'ai.conf.keySaved' : 'ai.conf.keyNone');
  }
  /** 存下的配置写回表单。 */
  function fill() {
    url.value = config.baseUrl || '';
    model.value = config.model || '';
    key.value = '';
    clearBtn.hidden = !config.hasApiKey;
    tools.value = TOOL_MODES.includes(config.toolMode) ? config.toolMode : 'auto';
    effort.value = EFFORTS.includes(config.reasoningEffort) ? config.reasoningEffort : 'default';
    windowEl.value = config.contextWindow ?? DEFAULT_WINDOW;
    outputEl.value = config.maxTokens ?? DEFAULT_OUTPUT;
    split.checked = config.subagentEnabled !== false;
    tracks.value = String(config.subagentMaxConcurrency ?? 2);
    stepsEl.value = String(config.subagentMaxSteps ?? 6);
    if (modelsOf && modelsOf !== config.baseUrl) models = [];
    summaries();
  }
  const stored = () => { fill(); onChange(); };
  form.addEventListener('input', summaries);
  form.addEventListener('change', summaries);

  /* ---------- 存、测、取清单 ---------- */

  const draft = () => ({ language: getLang(), baseUrl: url.value.trim(), model: model.value.trim(), toolMode: tools.value, reasoningEffort: effort.value,
    contextWindow: windowEl.value ? windowEl.valueAsNumber : DEFAULT_WINDOW, maxTokens: outputEl.value ? outputEl.valueAsNumber : DEFAULT_OUTPUT,
    subagentEnabled: split.checked, subagentMaxConcurrency: Number(tracks.value) || 2, subagentMaxSteps: Math.max(2, Math.min(12, Math.trunc(stepsEl.valueAsNumber) || 6)),
    ...(key.value.trim() && { apiKey: key.value.trim() }) });
  /** 存到服务端。10 秒没有回音就算没有存上。 */
  async function store(patch) {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), SAVE_TIMEOUT);
    try {
      const response = await fetch('/api/ai/config', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Callgraph-Client': clientId }, body: JSON.stringify(patch), signal: controller.signal });
      const answer = await response.json().catch(() => null);
      if (!response.ok || !answer?.ok || !answer.config) throw new Error(answer?.error || (response.ok ? t('bookmark.failed') : `HTTP ${response.status}`));
      ({ config } = answer);
      if (answer.overhead) ({ overhead } = answer);
    } catch (error) {
      throw controller.signal.aborted ? new Error(t('ai.api.saveTimeout')) : error;
    } finally { clearTimeout(timer); }
  }
  const wrong = (input, value) => input.validity.badInput || !Number.isInteger(value) || value < Number(input.min) || value > Number(input.max);
  /** 填得不对时说明是哪一项，光标放过去。 */
  function invalid(values, needModel) {
    const [message, input] = !values.baseUrl ? ['ai.conf.needUrl', url] : needModel && !values.model ? ['ai.conf.needModel', model] : wrong(windowEl, values.contextWindow) ? ['ai.api.windowInvalid', windowEl] : wrong(outputEl, values.maxTokens) ? ['ai.api.outputInvalid', outputEl] : [];
    if (!message) return false;
    tell(() => t(message), 'bad');
    input.closest('details')?.setAttribute('open', '');
    input.focus();
    return true;
  }
  const busy = (on) => { for (const el of [saveBtn, testBtn, listBtn]) el.disabled = on; };
  const reason = error => error.message || String(error);
  async function probe() {
    const answer = await api.aiTest(draft());
    if (!answer?.ok) throw new Error(answer?.error || t('ai.api.testFailed'));
    return answer;
  }
  async function test() {
    if (invalid(draft(), true)) return;
    tell(() => t('ai.conf.testing'), 'busy');
    busy(true);
    try { const { latencyMs, model: name } = await probe(); tell(() => t('ai.conf.works', { seconds: (latencyMs / 1000).toFixed(1), model: name })); } catch (error) { tell(reason(error), 'bad'); } finally { busy(false); }
  }
  async function save() {
    if (invalid(draft())) return;
    const first = !configured();
    let saved = false;
    tell(() => t('common.saving'), 'busy');
    busy(true);
    try {
      // 没有写模型：地址上只要有，先用第一个。
      if (!model.value.trim()) await fetchModels().then(list => { model.value = list[0] || ''; }, () => {});
      await store(draft());
      saved = true;
      untried ||= first && configured();
      stored();
      if (!configured()) { tell(() => t('ai.conf.savedNoModel'), 'bad'); model.focus(); return; }
      tell(() => t('ai.conf.savedTesting'), 'busy');
      await probe();
      tell(() => t('ai.conf.savedWorks'));
      if (untried) { untried = false; onChange(); onReady(); }
      prefetch();
    } catch (error) {
      const why = reason(error);
      tell(saved ? () => t('ai.conf.savedBad', { error: why }) : why, 'bad');
    } finally { busy(false); }
  }
  async function clearKey() {
    try { await store({ apiKey: '' }); stored(); tell(() => t('ai.conf.keyCleared')); key.focus(); } catch (error) { tell(reason(error), 'bad'); }
  }

  async function fetchModels() {
    const values = draft(), answer = await api.aiModels(values);
    if (!answer?.ok) throw new Error(answer?.error || t('ai.api.fetchFailed'));
    take(answer.models, values.baseUrl);
    return models;
  }
  function take(list, from) {
    models = [...new Set((Array.isArray(list) ? list : []).map(id => String(id || '').trim()).filter(Boolean))];
    modelsOf = from;
    onChange();
  }
  /** 取清单，列出来由读者选；没有写过模型时先填上第一个。 */
  async function chooseModel() {
    if (!url.value.trim()) { invalid(draft()); return; }
    tell(() => t('ai.api.fetching'), 'busy');
    busy(true);
    let list = [];
    try { list = await fetchModels(); } catch (error) { tell(reason(error), 'bad'); return; } finally { busy(false); }
    if (!list.length) { tell(() => t('ai.conf.noModels'), 'bad'); return; }
    if (!model.value.trim()) [model.value] = list;
    tell(() => t('ai.conf.found', { n: list.length }));
    popovers.open(listBtn, h('div.menu', null, list.map(id => menuItem('', id, () => { model.value = id; popovers.close(); model.focus(); }, { on: id === model.value }))), { menu: true, label: t('ai.api.fetched') });
  }
  /** 在后台取清单，给输入区的模型菜单用；取不到就算了。 */
  function prefetch() {
    const { baseUrl } = config;
    if (fetching?.baseUrl === baseUrl || !baseUrl || (modelsOf === baseUrl && models.length)) return;
    fetching?.controller.abort();
    const mine = fetching = { baseUrl, controller: new AbortController() };
    void api.aiModels({ baseUrl, language: getLang() }, mine.controller.signal).then((answer) => { if (answer?.ok && answer.models?.length && config.baseUrl === baseUrl) take(answer.models, baseUrl); }, () => {})
      .finally(() => { if (fetching === mine) fetching = null; });
  }

  document.addEventListener('callgraph:langchange', () => { summaries(); if (words) tell(...words); });
  home.append(form);
  fill();

  return {
    form, configured, tell,
    /** 空白页上该不该放表单。 */
    needed: () => untried || !configured(),
    /** 表单回到设置页。always：空白页上正用着也拿回来。 */
    home(always = false) { if (always || !form.isConnected) home.append(form); },
    get value() { return config; },
    get models() { return models; },
    /** 系统提示和工具说明占用的长度：{ 语言: { read, edit } }。 */
    get overhead() { return overhead; },
    efforts: () => names(EFFORTS, 'ai.conf.effort.'), effort: () => t('ai.conf.effort.' + (EFFORTS.includes(config.reasoningEffort) ? config.reasoningEffort : 'default')),
    /** 打开助手时读一次；正在读时返回同一个。 */
    load() {
      const before = config;
      return loading ??= api.aiConfig().catch(() => null).then((answer) => {
        if (config === before) { if (answer?.config) ({ config } = answer); if (answer?.overhead) ({ overhead } = answer); stored(); }
        prefetch();
      }).finally(() => { loading = null; });
    },
    /** 输入区里换模型或思考程度，马上存。 */
    async pick(patch, done) {
      if (quick) return;
      quick = true;
      try { await store(patch); stored(); report(done); } catch (error) { const why = reason(error); onChange(); report(() => t('ai.switchFailed', { error: why }), true); } finally { quick = false; }
    },
    /** 光标放到该填的地方。 */
    focus(part = '') {
      if (part === 'window') lengths.open = true;
      (part === 'window' ? windowEl : config.baseUrl && url.value ? model : url).focus({ preventScroll: part !== 'window' });
    },
  };
}
