/** 在总代码工程上应用局部 before/after 对照，分析定义差分与潜在影响。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex, openModel, rebuildIndex } from './index.js';
import { FactsCache } from './parsers/facts-cache.js';
import { comparisonFiles } from './compare-files.js';
import { resolveBuildProfileOptions, selectedBuildProfile } from './build-profile-options.js';
import { HDR_EXT, listProjectDefs } from './source-files.js';
import { isScheduleFile, readScheduleFiles } from './tcu-schedule.js';
import { buildDataflowIndex, dataflowFor } from './dataflow.js';
import { getParser } from './parsers/registry.js';
import { fingerprint } from './parsers/builtin-comparison.js';
import { diffAccessSites } from './parsers/access-diff.js';
import { nodeTaskPeriods, periodLabels, taskPeriods, withTaskPeriods } from './task-periods.js';
import { detectProjectVariants, nodeWorlds, variantsOf } from './variants.js';
import { removeTempDir } from './temp-dir.js';

export { fingerprint };

const location = (n) => n ? { file: n.file, line: n.line, endLine: n.endLine } : null;
const blankCounts = () => ({ existing: 0, modified: 0, added: 0, deleted: 0 });
const unionKeys = (a, b) => new Set([...a.keys(), ...b.keys()]);
const addReason = (node, reason) => {
  if (!node.reasons.includes(reason)) node.reasons.push(reason);
};
const fieldOverlap = (a, b) => !a || !b || a === b || a.startsWith(b + '.') || b.startsWith(a + '.');
const accessFields = (record, variable) => record && !record.whole && !variable.containsUnion
  ? [...record.fields] : [''];

function groupedEdges(model, fingerprint) {
  const result = new Map();
  for (const e of model.edges) {
    const key = JSON.stringify([e.from, e.to, e.kind === 'var' ? 'var' : 'call', e.kind === 'var' ? e.via : '', fingerprint(e.cond || '')]);
    if (!result.has(key)) result.set(key, { ...e, calls: [] });
    result.get(key).calls.push({ line: e.line, kind: e.kind, cond: e.cond, via: e.via });
  }
  return result;
}

/** 复用引擎提供的定义与数据流。没有语句级写入差分时按函数保守追踪。 */
function definitionsFromGraph(model, _findMacros, fingerprint) {
  const raw = new Map(), expanded = new Map(), writes = new Map();
  for (const node of [...model.functions, ...model.variables]) {
    const text = node.sourceText ?? node.signature ?? node.typeText ?? node.name;
    const value = fingerprint(text);
    raw.set(node.id, { text, value });
    expanded.set(node.id, { text, value: node.semanticFingerprint ?? value });
  }
  for (const [id, { reads, writes: access }] of model._df.fnAccess) {
    const inputs = [...reads].flatMap(([varId, r]) =>
      accessFields(r, model._df.byId.get(varId)).map((field) => ({ id: varId, field })));
    writes.set(id, new Map([...access].map(([varId, r]) => [varId,
      new Map(accessFields(r, model._df.byId.get(varId)).map((field) =>
        [field, [{ signature: expanded.get(id)?.value, inputs }]]))])));
  }
  const other = new Map();
  for (const [file, declarations] of Map.groupBy(model.enumDeclarations || [], d => d.file)) {
    other.set(file, JSON.stringify(declarations.map(d => d.hash).sort()));
  }
  return { raw, expanded, writes, other, rawWrites: new Map() };
}

function enumChangePoints(before, after) {
  const groups = model => Map.groupBy(model.enumConstants || [], item => item.id);
  const old = groups(before), now = groups(after), points = [];
  // 同一个头文件在不同编译单元可得到不同值。集合相同也可能是两个单元的值对调。
  const values = items => items?.map(item => item.value).sort().join(' / ') ?? null;
  const byUnit = items => new Map(items.flatMap(item => item.units.map(unit => [unit, item.value])));
  for (const id of unionKeys(old, now)) {
    let beforeValue = values(old.get(id)), afterValue = values(now.get(id));
    if (beforeValue === afterValue) {
      if (old.get(id).length < 2) continue;
      const a = byUnit(old.get(id)), b = byUnit(now.get(id));
      const changed = [...a.keys()].filter(unit => b.has(unit) && a.get(unit) !== b.get(unit)).sort();
      if (!changed.length) continue;
      const describe = side => changed.map(unit => `${unit}=${side.get(unit)}`).join(' / ');
      beforeValue = describe(a);
      afterValue = describe(b);
    }
    const { name, file } = (now.get(id) || old.get(id))[0];
    points.push({ id, name, file, kind: 'enum', beforeValue, afterValue,
      change: beforeValue === null ? 'added' : afterValue === null ? 'deleted' : 'modified',
      summary: `枚举值变化：${name} (${beforeValue ?? '—'} → ${afterValue ?? '—'})` });
  }
  return points;
}

function changedWrites(before, after) {
  const a = before || new Map(), b = after || new Map();
  const changed = new Map();
  const signatures = (fields, field) => JSON.stringify((fields?.get(field) || []).map(write => write.signature));
  for (const varId of unionKeys(a, b)) {
    const old = a.get(varId) || new Map(), now = b.get(varId) || new Map();
    const fields = [...unionKeys(old, now)].filter(field => signatures(old, field) !== signatures(now, field));
    if (fields.length) changed.set(varId, fields);
  }
  return changed;
}

function analyzeSide(model, definitions, merged, points, changed, version) {
  const side = version === 'before' ? '修改前' : '修改后';
  const details = model._df;
  for (const { point, seeds } of points.values()) {
    const queue = [], seen = new Set();
    const enqueue = (id, input, role, reason, field = '') => {
      const node = merged.get(id);
      if (!node || !model._index.byId.has(id)) return;
      node.impactChainIds.add(point.id);
      if (role) {
        node.impact = true;
        if (role === 'dataflow_impact' || !node.impactRole) node.impactRole = role;
        if (reason && node.reasons.length < 8) addReason(node, `${side}：${reason}`);
      }
      const key = JSON.stringify([id, input, field]);
      if (seen.has(key)) return;
      seen.add(key);
      queue.push({ id, input, field });
    };
    for (const id of seeds) enqueue(id, null);
    for (let i = 0; i < queue.length; i++) {
      const { id, input, field } = queue[i];
      const node = merged.get(id);
      if (node.kind === 'var') {
        const variable = details.byId.get(id);
        for (const fn of details.readers.get(id) || []) {
          const read = details.fnAccess.get(fn)?.reads.get(id);
          if (accessFields(read, variable).some(member => fieldOverlap(member, field))) {
            enqueue(fn, id, 'dataflow_impact', `经共享变量 ${node.name}${field ? '.' + field : ''} 关联`, field);
          }
        }
        if (input === null) for (const fn of details.writers.get(id) || []) {
          // 变量定义或周期变化使写入者需要核查，其他写入取决于具体的读取依赖。
          enqueue(fn, id, 'dataflow_impact', `写入共享变量 ${node.name}`);
        }
        continue;
      }
      for (const e of model._index.inAdj.get(id) || []) if (e.kind !== 'var') {
        enqueue(e.from, id, 'caller_impact', `调用 ${node.name}()`);
      }
      const writes = definitions.writes.get(id) || new Map();
      for (const [varId, fields] of writes) for (const [member, effects] of fields) {
        const rawEffects = point.kind === 'macro_lsb' && definitions.rawWrites.get(id)?.get(varId)?.get(member);
        const diff = changed.get(id);
        const changedFields = (point.kind === 'macro_lsb' ? diff?.expanded : diff?.source)?.get(varId);
        const relevant = input === null
          ? point.kind === 'period' || (changedFields?.some(value => fieldOverlap(value, member)) &&
            (!rawEffects || rawEffects.some(effect => effect.macroNames.has(point.name))))
          : effects.some(effect => effect.inputs.some(dep => dep.id === input && fieldOverlap(dep.field, field)));
        if (relevant) enqueue(varId, id, 'dataflow_impact', `由 ${node.name}() 写入${member ? '成员 ' + member : ''}`, member);
      }
      if (input === null) for (const e of model._index.outAdj.get(id) || []) {
        const target = merged.get(e.to);
        if (e.kind !== 'var' && target) target.context = true;
      }
    }
  }
}

export async function compareProjects(projectPath, beforePath, afterPath, options = {}) {
  const realDirectory = (value) => {
    if (typeof value !== 'string' || !value.trim()) throw new Error('请打开总代码目录，并选择修改前和修改后对照目录');
    const abs = fs.realpathSync(path.resolve(value));
    if (!fs.statSync(abs).isDirectory()) throw new Error(`比较对象必须是目录：${abs}`);
    return abs;
  };
  projectPath = realDirectory(projectPath); beforePath = realDirectory(beforePath); afterPath = realDirectory(afterPath);
  const identities = [projectPath, beforePath, afterPath].map((p) => process.platform === 'win32' ? p.toLowerCase() : p);
  if (new Set(identities).size !== 3) {
    throw new Error('总代码、修改前对照、修改后对照必须是三个不同的目录');
  }
  const snapshots = options.snapshots;
  const profile = options.buildProfile === undefined
    ? selectedBuildProfile(projectPath, options.parserOptions) : options.buildProfile;
  const { baseFiles, beforeFiles, afterFiles, mappings, defs = listProjectDefs(projectPath) } = snapshots || comparisonFiles(projectPath, beforePath, afterPath);
  const scope = new Set([...beforeFiles.keys(), ...afterFiles.keys()]);
  if (!snapshots && !scope.size) throw new Error('对照目录中没有可解析的 C 文件或调度配置');
  if (!snapshots && !baseFiles.size) throw new Error('请先打开包含完整 C 源码的总代码目录');
  const withOverrides = (overrides) => {
    if (snapshots) return overrides;
    const files = new Map(baseFiles);
    for (const rel of scope) {
      if (overrides.has(rel)) files.set(rel, overrides.get(rel));
      else files.delete(rel); // 已进入对照范围但某侧缺失，表示该文件在该版本不存在。
    }
    return new Map([...files].sort(([a], [b]) => a.localeCompare(b)));
  };
  // 两侧按同一份车型划分编号，新增或删掉整个车型目录时其余变量的身份不变。
  const parserId = options.parserId || 'builtin';
  const variants = profile || parserId === 'dot' ? undefined
    : detectProjectVariants([...new Map([...withOverrides(beforeFiles), ...withOverrides(afterFiles)])].filter(([rel]) => !isScheduleFile(rel))
      .map(([rel, abs]) => ({ rel, abs, isHeader: HDR_EXT.test(rel) })), { defs });
  const sameSources = snapshots ? snapshots.sameSources === true : [...scope].every(isScheduleFile);
  let factsCache = null;
  try { if (options.factsCache) factsCache = new FactsCache(options.factsCache); }
  catch { /* 没有缓存时从头解析 */ }
  const buildSide = async (overrides, reuse) => {
    const sources = new Map(), schedules = new Map();
    for (const [rel, abs] of withOverrides(overrides)) {
      (isScheduleFile(rel) ? schedules : sources).set(rel, abs);
    }
    // 同一份 C/H 只分析一次；调度目录、来源映射和按模型缓存的周期仍按版本独立。
    let model;
    if (reuse) {
      model = { ...reuse, _sourceFiles: sources };
    } else {
      // Clang 在构建快照时会重映射工程路径，数据库中的源文件和包含目录须使用原工程坐标。
      const files = profile ? [...sources.keys()].map(rel => ({
        rel, abs: path.join(projectPath, rel), isHeader: HDR_EXT.test(rel),
      })) : [];
      const cacheDir = profile && parserId === 'clang-ast' ? fs.mkdtempSync(path.join(os.tmpdir(), 'cg-compare-db-')) : null;
      try {
        const parserOptions = resolveBuildProfileOptions(projectPath, parserId, options.parserOptions, files, profile, cacheDir);
        if (variants !== undefined) parserOptions.variants = variants;
        // 两侧通常只差几个文件，沿用打开工程时留下的逐文件事实。只读不写，免得历史版本挤掉当前版本。
        model = factsCache && !profile && parserId === 'builtin'
          ? rebuildIndex((await openModel(projectPath, null, { parserId, parserOptions, sourceFiles: sources, cache: factsCache })).model)
          : await buildIndex(projectPath, sources, null, { parserId, parserOptions });
      } finally {
        if (cacheDir) await removeTempDir(cacheDir);
      }
    }
    model.scheduleConfig = readScheduleFiles(schedules);
    if (model.warnings.length) throw new Error(`部分源码未能完整读取，未发布比较结果：${model.warnings.map((w) => `${w.file}：${w.error}`).join('；')}`);
    if (!snapshots && !profile && !model.files.some((f) => /\.(c|h)$/i.test(f.rel))) throw new Error(`目录中没有可解析的 C 文件：${model.root}`);
    if (model.files.some((f) => /\.(cc|cpp|hh|hpp)$/i.test(f.rel))) throw new Error('工程比较目前只支持 C 文件（.c / .h）');
    return model;
  };
  const accessFiles = options.accessFiles && new Set(options.accessFiles);
  const analyzeDataflow = async (model) => {
    if (accessFiles && model.parserId === 'builtin') {
      model._accessFiles = accessFiles;
      model._accessSites = new Map();
    }
    if (model.parserId === 'builtin' || !model.parserId) model._keepAnalysisSources = true;
    const df = await buildDataflowIndex(model);
    if (df.failedFiles) throw new Error('部分源码分析失败，无法发布不完整的比较结果');
  };
  const beforeModel = await buildSide(beforeFiles).catch((error) => { factsCache?.close(); throw error; });
  const parser = getParser(beforeModel.parserId);
  const fingerprint = parser.fingerprint || ((value) => value.trim());
  const definitionsOf = parser.id === 'builtin' ? parser.compareDefinitions
    : (model, macrosIn) => (parser.compareDefinitions || definitionsFromGraph)(model, macrosIn, fingerprint);
  // 内置宏比较只读索引中的宏，可在逐侧分析数据流前完成。
  const analyzeBeforeMacros = sameSources || parser.id !== 'builtin';
  let afterModel, beforeDefs, afterDefs, macroChanges, macroDetails, macrosIn, changedExpansion;
  try {
    if (analyzeBeforeMacros) await analyzeDataflow(beforeModel);
    afterModel = await buildSide(afterFiles, sameSources && beforeModel);
    if (analyzeBeforeMacros && !sameSources) await analyzeDataflow(afterModel);
    ({ macroChanges, macroDetails, macrosIn, changedExpansion } = parser.compareMacros?.(beforeModel, afterModel)
      ?? { macroChanges: [], macroDetails: [], macrosIn: () => new Set(), changedExpansion: () => new Set() });
    if (!analyzeBeforeMacros) await analyzeDataflow(beforeModel);
    beforeDefs = await definitionsOf(beforeModel, macrosIn, null, { retainByFile: !sameSources });
    delete beforeModel._analysisSources;
    if (sameSources) {
      afterDefs = beforeDefs;
    } else {
      if (!analyzeBeforeMacros) await analyzeDataflow(afterModel);
      afterDefs = await definitionsOf(afterModel, macrosIn, beforeDefs, { retainByFile: false });
    }
    delete afterModel._analysisSources;
    if (parser.id === 'builtin') delete beforeDefs._byFile;
  } finally {
    factsCache?.close();
    for (const model of [beforeModel, afterModel]) {
      if (!model) continue;
      delete model._analysisSources;
      delete model._keepAnalysisSources;
    }
  }
  const beforePeriods = taskPeriods(beforeModel), afterPeriods = taskPeriods(afterModel);
  const points = new Map();
  const addPoint = (point) => points.set(point.id, { point, seeds: new Set() });
  for (const point of enumChangePoints(beforeModel, afterModel)) addPoint(point);
  const bodyText = (value) => value ?? '—';
  const space = variantsOf(afterModel);
  const applies = (macro, node) => (space.mask(macro.file) & nodeWorlds(space, node)) !== 0n;
  const macroReason = (m) => `宏/LSB 展开变化: ${m.name} (${bodyText(m.before)} → ${bodyText(m.after)})`;
  for (const m of macroDetails) {
    addPoint({ id: m.id, kind: 'macro_lsb', name: m.name, file: m.file,
      change: m.before === null ? 'added' : m.after === null ? 'deleted' : 'modified',
      beforeValue: m.before, afterValue: m.after, summary: macroReason(m) });
  }
  const warnings = [...beforeModel.warnings, ...afterModel.warnings].map((w) => `${w.file}：${w.error}`);
  for (const [version, model] of [['before', beforeModel], ['after', afterModel]]) {
    for (const w of model.scheduleConfig.warnings) warnings.push(`${version}/${w.file}：${w.error}`);
  }
  for (const mapping of mappings) if (mapping.source !== mapping.target) warnings.push(`${mapping.version}/${mapping.source} → ${mapping.target}`);
  for (const file of new Set([...beforeDefs.other.keys(), ...afterDefs.other.keys()])) {
    const a = beforeDefs.other.get(file) || fingerprint(''), b = afterDefs.other.get(file) || fingerprint('');
    if (a !== b) warnings.push(`${file} 存在类型或声明变更，请结合定义差分核对影响`);
  }
  const summary = { functions: blankCounts(), variables: blankCounts() };
  const merged = new Map();
  const changed = new Map();
  const accessChanges = [];
  const trackWrites = (id, separateMacroWrites) => {
    const expanded = changedWrites(beforeDefs.writes.get(id), afterDefs.writes.get(id));
    const a = beforeDefs.rawWrites.get(id), b = afterDefs.rawWrites.get(id);
    const source = separateMacroWrites && a && b ? changedWrites(a, b) : expanded;
    changed.set(id, { source, expanded });
  };
  const addDefinitionPoint = (n, reason) => {
    if (!points.has(n.id)) addPoint({ id: n.id, kind: n.kind === 'var' ? 'variable' : 'function', name: n.name, file: n.file,
      change: n.change === 'existing' ? 'modified' : n.change,
      beforeValue: beforeDefs.raw.get(n.id)?.text ?? null, afterValue: afterDefs.raw.get(n.id)?.text ?? null, summary: reason });
    points.get(n.id).seeds.add(n.id);
  };
  for (const [kind, listKey] of [['fn', 'functions'], ['var', 'variables'], ['external', 'externals']]) {
    const old = new Map((beforeModel[listKey] || []).map((n) => [n.id, n]));
    const now = new Map((afterModel[listKey] || []).map((n) => [n.id, n]));
    for (const id of new Set([...old.keys(), ...now.keys()])) {
      const a = old.get(id), b = now.get(id), reasons = [];
      const oldRaw = beforeDefs.raw.get(id), newRaw = afterDefs.raw.get(id);
      const oldExpanded = beforeDefs.expanded.get(id), newExpanded = afterDefs.expanded.get(id);
      let change = a ? b ? 'existing' : 'deleted' : 'added';
      let macroImpact = false, macroNames = [];
      const enumIds = new Set([...Object.keys(a?.enumUses || {}), ...Object.keys(b?.enumUses || {})]);
      const enumChanges = [...enumIds].filter(key => points.has(key) && a?.enumUses?.[key] !== b?.enumUses?.[key]);
      for (const key of enumChanges) {
        points.get(key).seeds.add(id);
        reasons.push(points.get(key).point.summary);
      }
      if (a && b && kind !== 'external') {
        if (oldRaw && newRaw && oldRaw.value !== newRaw.value) {
          change = 'modified'; reasons.push('定义修改');
        } else if (!oldRaw || !newRaw || !oldExpanded || !newExpanded) {
          reasons.push('定义解析不完整，未判为代码修改，请核对源码');
          warnings.push(`${id} 的完整定义未能解析`);
        }
        if (oldRaw && newRaw && oldExpanded && newExpanded && oldExpanded.value !== newExpanded.value) {
          const names = change === 'existing' ? macrosIn(newRaw.text, b.file) : changedExpansion(newRaw.text, b.file);
          const macros = macroDetails.filter(m => names.has(m.name) && applies(m, b));
          macroImpact = (change === 'existing' && !enumChanges.length) || macros.length > 0;
          macroNames = macros.map(m => m.name);
          if (macroImpact) reasons.push(...(macros.length ? macros.map(macroReason) : ['宏展开变化（宏定义来源待核对）']));
          for (const m of macros) points.get(m.id).seeds.add(id);
        }
      }
      if (change === 'added') reasons.push('仅修改后存在');
      if (change === 'deleted') reasons.push('仅修改前存在');
      if (summary[listKey]) summary[listKey][change]++;
      const periodBefore = a ? periodLabels(nodeTaskPeriods(beforeModel, a, beforePeriods)) : [];
      const periodAfter = b ? periodLabels(nodeTaskPeriods(afterModel, b, afterPeriods)) : [];
      const periodImpact = !!(a && b) && periodBefore.join() !== periodAfter.join();
      const node = { ...(b || a), kind: kind === 'external' ? 'fn' : kind, change, reasons,
        macroImpact, macroNames, periodImpact, periodBefore, periodAfter, periods: { before: periodBefore, after: periodAfter },
        impact: macroImpact || periodImpact || !!enumChanges.length,
        ...(enumChanges.length && { impactRole: 'dataflow_impact' }), context: false, impactChainIds: new Set(),
        locations: { before: location(a), after: location(b) }, versions: [a && 'before', b && 'after'].filter(Boolean) };
      merged.set(id, node);
      if (kind !== 'external' && (change !== 'existing' || (macroImpact && !macroNames.length))) addDefinitionPoint(node, reasons[0]);
      if (periodImpact) {
        const periodReason = `周期变化: ${periodBefore.join(' / ') || '—'} → ${periodAfter.join(' / ') || '—'}`;
        reasons.unshift(periodReason);
        const periodId = 'period::' + id;
        addPoint({ id: periodId, kind: 'period', name: node.name, file: node.file, change: 'modified',
          beforeValue: periodBefore, afterValue: periodAfter, summary: periodReason });
        points.get(periodId).seeds.add(id);
      }
      if (kind === 'fn' && (change !== 'existing' || oldExpanded?.value !== newExpanded?.value)) {
        trackWrites(id, change === 'modified' && macroImpact);
        if (accessFiles?.has(node.file)) {
          for (const site of diffAccessSites(beforeModel, afterModel, id)) accessChanges.push(site);
        }
      }
    }
  }
  for (const side of [beforeModel, afterModel]) {
    delete side._accessFiles;
    delete side._accessSites;
  }
  const oldEdges = groupedEdges(beforeModel, fingerprint), newEdges = groupedEdges(afterModel, fingerprint), edges = [];
  for (const key of new Set([...oldEdges.keys(), ...newEdges.keys()])) {
    const a = oldEdges.get(key), b = newEdges.get(key);
    const e = b || a;
    const change = a ? b ? 'existing' : 'deleted' : 'added';
    const countReason = a && b && e.kind !== 'var' && a.calls.length !== b.calls.length
      ? `调用次数变化: ${e.callee} (${a.calls.length} → ${b.calls.length} 次)` : null;
    edges.push({ ...e, comparison: true, comparisonKey: key, change, ...(countReason ? { reasons: [countReason] } : {}),
      beforeCalls: a?.calls || [], afterCalls: b?.calls || [],
      locations: { before: a ? { file: beforeModel._index.byId.get(a.from)?.file, line: a.line } : null,
        after: b ? { file: afterModel._index.byId.get(b.from)?.file, line: b.line } : null },
      versions: [a && 'before', b && 'after'].filter(Boolean) });
    if (change === 'existing' && !countReason) continue;
    const caller = merged.get(e.from), target = merged.get(e.to);
    if (!caller || !target) continue;
    const reason = countReason || '调用或变量引用关系变化';
    addReason(caller, reason);
    target.context = true;
    if (caller.change === 'existing' && !caller.macroImpact) {
      caller.impact = true;
      if (e.kind === 'var' || !caller.impactRole) caller.impactRole = e.kind === 'var' ? 'dataflow_impact' : 'caller_impact';
      addDefinitionPoint(caller, reason);
      if (!changed.has(caller.id)) trackWrites(caller.id, false);
    }
  }
  analyzeSide(beforeModel, beforeDefs, merged, points, changed, 'before');
  analyzeSide(afterModel, afterDefs, merged, points, changed, 'after');
  const affected = new Map([...points.keys()].map(id => [id, []]));
  const nodes = [...merged.values()];
  for (const n of nodes) {
    n.context &&= n.change === 'existing' && !n.impact;
    if (n.change !== 'existing') n.impactRole = 'direct_change';
    else if (n.macroImpact) n.impactRole = 'macro_lsb_impact';
    else if (n.periodImpact) n.impactRole = 'period_impact';
    else n.impactRole ||= n.context ? 'callee_context' : 'unrelated';
    n.impactChainIds = [...n.impactChainIds];
    if (!n.external) for (const id of n.impactChainIds) affected.get(id).push(n.id);
  }
  const changePoints = [...points.values()].map(({ point }) => ({ ...point, affectedIds: affected.get(point.id) }));
  const impactIds = nodes.filter(n => n.impact || n.change !== 'existing').map(n => n.id);
  const roots = [...impactIds, ...nodes.filter(n => n.context).map(n => n.id)];
  const model = rebuildIndex({ ...afterModel,
    files: [...new Map([...beforeModel.files, ...afterModel.files].map((f) => [f.rel, f])).values()],
    functions: nodes.filter((n) => n.kind === 'fn' && !n.external), variables: nodes.filter((n) => n.kind === 'var'),
    externals: nodes.filter((n) => n.external),
    headerSymbols: (afterModel.headerSymbols || []).map(n => ({ ...n, change: 'existing', reasons: [], impact: false, context: false,
      macroImpact: false, macroNames: [], periodImpact: false, periodBefore: [], periodAfter: [], periods: { before: [], after: [] },
      impactRole: 'unrelated', impactChainIds: [] })),
    edges, _df: null, _dfPending: null });
  return { projectPath, beforePath, afterPath, beforeModel, afterModel, model, summary, roots, impactIds, warnings, mappings,
    macroChanges, macroDetails, changePoints, ...(accessFiles && { accessChanges }), totalNodes: roots.length };
}

// Resolve an access against this side's function and parser records before merging the models.
function comparisonAccessSite(model, edge) {
  const write = edge.kind === 'df-write';
  const fnId = write ? edge.from : edge.to;
  const variableId = write ? edge.to : edge.from;
  const fn = model._index.byId.get(fnId);
  const rec = model._df.fnAccess.get(fnId)?.[write ? 'writes' : 'reads'].get(variableId);
  if (!fn?.file || !Number.isSafeInteger(fn.line) || !Number.isSafeInteger(fn.endLine) || !rec) return null;
  // Built-in access lines come from syntax nodes. Other parsers may supply a
  // definition line as a fallback, so require their explicit source location.
  const site = model.parserId === 'builtin' ? { file: fn.file, line: edge.line } : rec.sourceSite;
  if (site?.file !== fn.file || !Number.isSafeInteger(site.line) ||
      site.line < fn.line || site.line > fn.endLine || !rec.lines.has(site.line)) return null;
  return { file: site.file, line: site.line, indirect: !!rec.indirect };
}

/** 两侧数据流分别查询再合并，避免制造跨版本的虚假写者/读者配对。 */
export async function comparisonDataflow(comparison, id, dir) {
  const results = [];
  for (const [version, m] of [['before', comparison.beforeModel], ['after', comparison.afterModel]]) {
    if (!m._index.byId.has(id)) continue;
    const result = await dataflowFor(m, id, dir);
    results.push({ ...result, edges: result.edges.map((e) => ({ ...e, version,
      ...(comparison.git ? { site: comparisonAccessSite(m, e) } : {}) })),
      vars: result.vars.map((v) => ({ ...v, version, peers: v.peers.map((p) => ({ ...p, version })) })) });
  }
  const node = comparison.model._index.byId.get(id);
  const [fn] = node ? withTaskPeriods([{ id, name: node.name, file: node.file, line: node.line, kind: node.kind }], comparison.model, comparison) : [];
  return { ok: true, fn: fn || null, dir,
    vars: results.flatMap((r) => r.vars), nodes: [...new Map(results.flatMap((r) => r.nodes).map((n) => [n.id, n])).values()],
    edges: results.flatMap((r) => r.edges), writes: Math.max(0, ...results.map((r) => r.writes || 0)),
    reads: Math.max(0, ...results.map((r) => r.reads || 0)), truncated: results.some((r) => r.truncated) };
}

/** 页面变量清单只聚合实际存在的引用，不建立新的跨版本数据链。 */
export function comparisonGlobals(comparison) {
  return comparison.model.variables.map((v) => {
    const peers = (kind) => [...new Set([...(comparison.beforeModel._df[kind].get(v.id) || []),
      ...(comparison.afterModel._df[kind].get(v.id) || [])])].map((id) => comparison.model._index.byId.get(id))
      .filter(Boolean).map((n) => ({ id: n.id, name: n.name }));
    return { ...v, writers: peers('writers'), readers: peers('readers') };
  });
}
