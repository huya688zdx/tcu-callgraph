import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { launchServer } from '../scripts/lib/server.mjs';
import { quickGitHunks } from '../src/core/git-compare.js';
import { mergeChats, sanitizeChats } from '../src/core/ai-chats.js';
import { localizeToolError, TOOL_ERROR_TEMPLATES } from '../src/core/ai-errors.js';
import { searchSources } from '../src/core/ai-source-search.js';
import { distinguishingSegment, nearMisses, variantLens } from '../src/core/ai-variants.js';

const cjk = /[\u4e00-\u9fff]/;

/** 启动服务和一个按脚本返回工具调用的模型，run 返回模型收到的工具结果。 */
async function toolBench(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ai-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  let calls = [], requests = [];
  const llm = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const message = body.messages.at(-1).role === 'tool' || !calls.length ? { content: '完成。' }
      : { tool_calls: calls.map(([name, args], i) => ({ id: 'c' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } })) };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => llm.close(resolve)));
  const srv = await launchServer({ target: dir });
  t.after(srv.close);
  const post = (route, body) => fetch(srv.baseUrl + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  await post('/api/ai/config', { baseUrl: 'http://127.0.0.1:' + llm.address().port, model: 'mock', toolMode: 'tools' });
  const run = async (next, options = {}) => {
    calls = next; requests = [];
    const events = (await (await post('/api/ai/chat', { prompt: '请检查', ...options })).text()).trim().split('\n').map(JSON.parse);
    const outputs = (requests.at(-1)?.messages || []).filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    return { events, outputs, requests };
  };
  return { dir, srv, post, run };
}

const vehicles = Object.fromEntries(['Z144', 'Z155', 'A88T'].flatMap((name, i) => [
  [`vehicle/${name}/calib/cal_shift.c`, `int g_CalMode${i};\nint Cal_GetShiftPoint(int x)\n{\n    return x + ${i};\n}\n`],
  [`vehicle/${name}/app/veh_ctrl.c`, `int Cal_GetShiftPoint(int x);\nint Veh_Main(int x)\n{\n    return Cal_GetShiftPoint(x);\n}\n`],
]));
vehicles['common/lib/fix.c'] = 'int g_LineTotal;\nint Lib_FixMul(int a, int b)\n{\n    g_LineTotal = a;\n    return a * b;\n}\n';

test('同名函数：查找、读取和选区都写明车型，猜错名字时给出最接近的 ID', async t => {
  const { run, post } = await toolBench(t, vehicles);
  const id = 'vehicle/Z155/calib/cal_shift.c::Cal_GetShiftPoint';
  const { outputs: [found, read, wrong, traced] } = await run([
    ['find_symbols', { query: 'Cal_GetShiftPoint' }], ['read_function', { name: id }],
    ['read_function', { name: 'lib_fixmul_' }], ['trace_upstream', { functions: ['CalGetShift'] }],
  ]);
  assert.deepEqual(found.matches.filter(m => m.kind === 'fn').map(m => [m.variant, m.sameName]).sort(), [['A88T', 3], ['Z144', 3], ['Z155', 3]]);
  assert.equal(read.variant, 'Z155');
  assert.equal(read.sameName, 3);
  assert.equal(wrong.ok, false);
  assert.deepEqual(wrong.similar, { lib_fixmul_: ['common/lib/fix.c::Lib_FixMul'] });
  assert.equal(traced.similar.CalGetShift.length, 3);

  const { requests: [request] } = await run([], { uiContext: { items: [{ kind: 'node', id, name: 'Cal_GetShiftPoint', file: 'vehicle/Z155/calib/cal_shift.c', line: 2 },
    { kind: 'node', id: 'common/lib/fix.c::Lib_FixMul', name: 'Lib_FixMul', file: 'common/lib/fix.c', line: 2 }] } });
  const text = request.messages.at(-1).content;
  assert.match(text, /vehicle\/Z155\/calib\/cal_shift\.c::Cal_GetShiftPoint，第 2 行，Z155 版本，另有 2 个同名定义/);
  assert.match(text, /common\/lib\/fix\.c::Lib_FixMul，第 2 行\n/);

  const { labels } = await (await post('/api/ai/describe', { ids: [id, 'common/lib/fix.c::Lib_FixMul', 'absent'] })).json();
  assert.deepEqual(labels, { [id]: { tag: 'Z155', count: 3 } });
});

test('查找和检索报告真实总数，没列完时说明怎样继续', async t => {
  const names = Array.from({ length: 70 }, (_, i) => `Many_Fn${i}`);
  const { run } = await toolBench(t, {
    'many.c': 'int g_Many_Total;\n' + names.map(n => `void ${n}(void) { g_Many_Total++; } /* marker */`).join('\n'),
    'sjis.c': Buffer.concat([Buffer.from('/* '), Buffer.from([0x8a, 0xd6, 0x90, 0x94]), Buffer.from(' marker */\nvoid sjis_fn(void) {}\n')]),
  });
  // 指定查变量会等分析完成；之后的综合查找就不受机器快慢影响。
  assert.equal((await run([['find_symbols', { query: 'g_Many', kind: 'var' }]])).outputs[0].total, 1);
  const { outputs: [symbols, text, japanese] } = await run([
    ['find_symbols', { query: 'Many_', limit: 20 }], ['read_source', { query: 'MARKER', limit: 5 }], ['read_source', { query: '関数' }],
  ]);
  assert.equal(symbols.total, 71);
  assert.equal(symbols.matches.length, 20);
  assert.ok(symbols.matches.some(m => m.kind === 'var'), '函数再多也给变量留位置');
  assert.ok(symbols.truncated && symbols.more);
  assert.deepEqual([text.total, text.matches.length, text.matchedFiles, text.scannedFiles], [71, 5, 2, 2]);
  assert.ok(text.truncated && text.more);
  assert.deepEqual(japanese.matches.map(m => [m.file, m.line]), [['sjis.c', 1]]);
});

test('工具报错按对话语言返回，界面和模型看到的是同一句', async t => {
  const { run } = await toolBench(t, vehicles);
  for (const [language, pattern] of [['zh-CN', /只允许读取当前工程内/], ['ja', /索引済みソース/], ['en', /indexed source files/]]) {
    const { events, outputs } = await run([['read_source', { file: '../secret.c' }], ['get_git_changes', {}]], { language });
    assert.match(outputs[0].error, pattern);
    assert.match(events.find(e => e.type === 'tool_end').summary, pattern);
    if (language !== 'zh-CN') for (const output of outputs) assert.ok(!cjk.test(output.error) || language === 'ja', output.error);
  }
});

test('服务端每条中文报错都有日文和英文，新增报错不会漏译', () => {
  const server = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const between = (from, to) => { const a = server.indexOf(from), b = server.indexOf(to, a); assert.ok(a > 0 && b > a, from); return server.slice(a, b); };
  const regions = [between('function normalizeAiLabel', 'const NODE_COLORS'), between("if (u.pathname === '/api/ai/chat' && req.method", "if (u.pathname === '/api/flowchart' && req.method")];
  const shape = text => text.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '{}').replace(/\{\w+\}/g, '{}').replace(/\{\}$/, '');
  const known = new Set(TOOL_ERROR_TEMPLATES.map(shape));
  const missing = [];
  for (const region of regions) {
    for (const [, plain, template] of region.matchAll(/(?:error: |fail\(|new Error\(|error: [^\n]*?\? |\n\s+: )(?:'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/g)) {
      const text = plain ?? template;
      if (cjk.test(text) && !known.has(shape(text))) missing.push(text);
    }
  }
  assert.deepEqual(missing, []);
  assert.equal(new Set(TOOL_ERROR_TEMPLATES).size, TOOL_ERROR_TEMPLATES.length);
  for (const template of TOOL_ERROR_TEMPLATES) {
    const sample = template.replace(/\{(\w+)\}/g, '<$1>');
    const english = localizeToolError(sample, 'en');
    assert.ok(!cjk.test(english.replaceAll('コール順N', '')), english);
    assert.deepEqual((english.match(/<\w+>/g) || []).sort(), (sample.match(/<\w+>/g) || []).sort(), sample);
    assert.equal(localizeToolError(sample, 'zh-CN'), sample);
  }
  assert.equal(localizeToolError('没有登记的报错', 'en'), '没有登记的报错');
});

test('区分标记取各自独有的目录，没有时给出最短路径；选定车型后重名自动归属', () => {
  assert.equal(distinguishingSegment('vehicle/Z144/calib/a.c', ['vehicle/Z144/calib/a.c', 'vehicle/Z155/calib/a.c']), 'Z144');
  assert.equal(distinguishingSegment('src/a.c', ['src/a.c', 'src/b.c']), 'a.c');
  assert.equal(distinguishingSegment('x/a/f.c', ['x/a/f.c', 'a/f.c']), 'x');
  assert.equal(distinguishingSegment('p/q/f.c', ['p/q/f.c', 'q/p/f.c']), 'q/f.c');
  const node = file => ({ id: file + '::f', name: 'f', file });
  const nodes = [node('v/Z1/a.c'), node('v/Z2/a.c'), node('common/a.c')];
  const model = { functions: nodes, _index: { byName: new Map([['f', nodes]]) } };
  assert.equal(variantLens(model).preferActive(nodes), null);
  // 与车型识别模块约定的最小接口。
  const masks = { Z1: 1n, Z2: 2n };
  const tagOf = file => /v\/(Z\d)\//.exec(file)?.[1] ?? '';
  model._index.variants = { none: false, all: 3n, dimensions: [{ id: 'v', values: ['Z1', 'Z2'] }], tag: tagOf,
    mask: file => masks[tagOf(file)] ?? 0n, select: active => masks[active.v] ?? 3n };
  const lens = variantLens(model, { v: 'Z2' });
  assert.deepEqual(lens.labels, ['Z1', 'Z2']);
  assert.equal(lens.preferActive(nodes).file, 'v/Z2/a.c');
  assert.deepEqual(lens.distinguish(nodes[0]), { tag: 'Z1', count: 3 });
  assert.deepEqual(lens.distinguish(nodes[2]), { tag: 'common', count: 3 });
  assert.deepEqual(nearMisses(model, 'nothing-like-it'), []);
});

test('Git 改动摘要按 diff 行范围给出，不解析源码', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-git-hunks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  assert.equal(await quickGitHunks(dir), null);
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  const lines = Array.from({ length: 30 }, (_, i) => `int v${i};`);
  fs.mkdirSync(path.join(dir, 'proj/子目录'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'proj/子目录/a.c'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'proj/gone.c'), 'int g;\n');
  fs.writeFileSync(path.join(dir, 'outside.c'), 'int o;\n');
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'init');
  const next = [...lines];
  next[4] = 'int changed;';
  next.splice(20, 2);
  next.push('int tail_a;', 'int tail_b;');
  fs.writeFileSync(path.join(dir, 'proj/子目录/a.c'), next.join('\n') + '\n');
  fs.rmSync(path.join(dir, 'proj/gone.c'));
  fs.writeFileSync(path.join(dir, 'proj/new.c'), 'int n;\n');
  fs.writeFileSync(path.join(dir, 'proj/notes.txt'), 'x');
  fs.writeFileSync(path.join(dir, 'outside.c'), 'int o2;\n');
  const files = (await quickGitHunks(path.join(dir, 'proj'))).sort((a, b) => a.file < b.file ? -1 : 1);
  assert.deepEqual(files.map(f => [f.file, f.status]), [['gone.c', 'deleted'], ['new.c', 'untracked'], ['子目录/a.c', 'modified']]);
  assert.deepEqual(files[2].hunks, [{ start: 5, end: 5 }, { start: 20, end: 20 }, { start: 29, end: 30 }]);
});

test('源码检索与逐行查找结果一致', async () => {
  let seed = 11;
  const next = n => (seed = Math.imul(seed ^ (seed >>> 13), 0x5bd1e995) >>> 0) % n;
  const words = ['Shift', 'shift_MAP', '油圧', '标定', '\t', '[', '(x)', 'ß', '0x3F'];
  const files = new Map(Array.from({ length: 60 }, (_, i) => ['f' + i + '.c',
    Array.from({ length: next(30) }, () => Array.from({ length: next(5) }, () => words[next(words.length)]).join(' ')).join(['\n', '\r\n', '\r'][i % 3])]));
  for (const query of ['shift', 'MAP', '油', '[', 'ß', '0x3f', '(x)']) {
    const expected = [];
    for (const [file, text] of files) text.split(/\r\n|\r|\n/).forEach((line, i) => { if (line.toLowerCase().includes(query.toLowerCase())) expected.push(file + ':' + (i + 1)); });
    const found = await searchSources({ files: [...files.keys()], query, limit: 1000, encoding: 'utf-8', readBytes: async file => Buffer.from(files.get(file)) });
    assert.deepEqual(found.matches.map(m => m.file + ':' + m.line), expected, query);
    assert.equal(found.total, expected.length);
    const limited = await searchSources({ files: [...files.keys()], query, limit: 3, encoding: 'utf-8', readBytes: async file => Buffer.from(files.get(file)) });
    assert.deepEqual(limited.matches, found.matches.slice(0, 3));
    assert.equal(limited.total, expected.length);
  }
  const partial = await searchSources({ files: ['a', 'b'], query: 'x', readBytes: async file => { if (file === 'a') throw new Error('没了'); return Buffer.from('x'); } });
  assert.deepEqual([partial.total, partial.unreadable], [1, 1]);
});

test('对话保存：长回答和长对话不再悄悄截断，只传改过的对话也能还原全部', () => {
  const long = 'x'.repeat(20000);
  const saved = sanitizeChats({ activeId: 'a', threads: [{ id: 'a', updatedAt: 1, messages: [{ role: 'user', text: '问' }, { role: 'assistant', text: long }] },
    { id: 'b', updatedAt: 2, messages: Array.from({ length: 230 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'm' + i })) }] });
  assert.equal(saved.threads[0].messages[1].text, long);
  assert.equal(saved.threads[1].messages.length, 200);
  assert.equal(saved.threads[1].omittedMessages, 30);
  const huge = sanitizeChats({ activeId: 'a', threads: [{ id: 'a', messages: [{ role: 'assistant', text: 'y'.repeat(60100) }] }] });
  assert.equal(huge.threads[0].messages[0].textOmitted, 100);
  assert.deepEqual(sanitizeChats(huge), huge, '再次保存不会累加省略数');

  const { chats, missing } = mergeChats(saved, { partial: true, activeId: 'c', order: ['c', 'a', 'gone'], threads: [{ id: 'c', updatedAt: 3, messages: [{ role: 'user', text: '新' }] }] });
  assert.deepEqual(chats.threads.map(thread => thread.id), ['c', 'a']);
  assert.deepEqual(chats.threads[1], saved.threads[0]);
  assert.deepEqual(missing, ['gone']);

  const heavy = { activeId: 't0', threads: Array.from({ length: 30 }, (_, i) => ({ id: 't' + i, updatedAt: i, messages: Array.from({ length: 60 }, () => ({ role: 'assistant', text: 'z'.repeat(4000) })) })) };
  const bounded = sanitizeChats(heavy);
  assert.equal(bounded.threads.find(thread => thread.id === 't0').messages.length, 60, '当前对话最后处理');
  assert.ok(JSON.stringify(bounded).length < 4_400_000);
  for (const thread of bounded.threads) assert.equal(thread.messages.length + (thread.omittedMessages || 0), 60);
});
