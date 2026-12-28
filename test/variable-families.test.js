import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { visibleVariableFamilies } from '../src/core/variable-family-view.js';
import { loadModel } from '../src/core/index.js';
import { buildDataflowIndex } from '../src/core/dataflow.js';
import { packModel, unpackModel } from '../src/core/model-cache.js';
import { openWorkspace } from './fixtures/workspace.js';

const defs = 'int u_x1, u_x2, u_x3, u_x4;';
const ids = [1, 2, 3, 4].map(n => 'var::u_x' + n);
const sum = 'u_x1 + u_x2 + u_x3 + u_x4';
const write = 'u_x1 = 1; u_x2 = 2; u_x3 = 3; u_x4 = 4;';
async function inspect(t, body, { declarations = defs, extra = {}, before = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-numbered-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  fs.writeFileSync(path.join(dir, 'vars.c'), [declarations, before, 'int Read(int k) { ' + body + ' }', ''].join('\n'));
  for (const [rel, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, rel), text);
  const model = await loadModel(dir, { parserId: 'builtin' });
  const df = await buildDataflowIndex(model);
  return { model, df, families: df.variableFamilies };
}

test('同族在相同分支跨行写入、同一表达式读取时可折叠，缓存和数据流仍各有四个变量', async t => {
  const { model, df, families } = await inspect(t, 'if (k) return ' + sum + '; return 0;', {
    extra: { 'writer.c': 'extern ' + defs + '\nvoid Write(int k) { if (k) {\n' + write.replaceAll('; ', ';\n') + '\n} }\n' },
  });
  assert.deepEqual(families, [ids]);
  for (const id of ids) {
    assert.deepEqual([...df.readers.get(id)], ['vars.c::Read']);
    assert.deepEqual([...df.writers.get(id)], ['writer.c::Write']);
  }
  const cached = unpackModel(packModel(model, 10e6).data);
  assert.deepEqual(cached._df.variableFamilies, [ids]);
  assert.equal(cached._df.byId.size, 4);
  assert.equal(model.edges.filter(e => e.kind === 'var').length, 8);
});

for (const [scenario, body] of [
  ['同行 if/else', 'if(k) return u_x1+u_x2; else return u_x3+u_x4;'],
  ['不带大括号的独立条件', 'if(k) u_x1++; if(k) u_x2++; if(k) u_x3++; if(k) u_x4++; return 0;'],
  ['三元运算', 'return k ? u_x1 + u_x2 : u_x3 + u_x4;'],
  ['短路求值', 'return u_x1 && u_x2 && u_x3 && u_x4;'],
  ['不同 case', 'switch(k){case 1:return u_x1+u_x2; default:return u_x3+u_x4;}'],
  ['提前返回', 'k += u_x1; if(k) return k; return u_x2 + u_x3 + u_x4;'],
  ['循环内外', 'for(int i=0;i<k;i++) k+=u_x1;return u_x2+u_x3+u_x4;'],
  ['条件编译', '\n#if FEATURE\nk += u_x1 + u_x2;\n#else\nk += u_x3 + u_x4;\n#endif\nreturn k;'],
  ['同一行多读一次', 'return ' + sum + '+u_x4;'],
  ['单独写入', 'u_x1 = k; return ' + sum + ';'],
  ['仅一项转交另一个调用', 'return other(u_x1) + u_x2 + u_x3 + u_x4;'],
  ['单项取址', 'int *p = &u_x2; return ' + sum + ';'],
  ['整族取址', 'int *a=&u_x1,*b=&u_x2,*c=&u_x3,*d=&u_x4; return ' + sum + ';'],
  ['单项没有引用', 'return u_x1+u_x2+u_x3;'],
]) test('整族不折叠：' + scenario, async t => {
  assert.deepEqual((await inspect(t, body)).families, []);
});

test('另一文件有单独读者时整族不折叠，不能只用当前画布判断', async t => {
  const { families, df } = await inspect(t, 'return ' + sum + ';', {
    extra: { 'outside.c': 'extern int u_x3;\nint Extra(void) { return u_x3; }\n' },
  });
  assert.equal(df.readers.get(ids[2]).size, 2);
  assert.deepEqual(families, []);
});

test('类型不同、编号断档或只声明不使用时不折叠', async t => {
  for (const declarations of ['int u_x1,u_x2,u_x3; long u_x4;', defs + ' int u_x6;', defs + ' int u_x5;']) {
    assert.deepEqual((await inspect(t, 'return ' + sum + ';', { declarations })).families, []);
  }
});

for (const count of [4, 6]) test('真实画布逐行展示同族全名，展开、书签、导出和原始边保持不变，成员数 ' + count, async t => {
  const stem = count === 4 ? 'u_x' : 'u_WithAnIntentionallyLongVariableName';
  const names = Array.from({ length: count }, (_, i) => stem + (i + 1));
  const ids = names.map(name => 'var::' + name);
  const lines = names.slice(0, 4);
  if (count > 4) lines.push('…');
  const ws = await openWorkspace(t, { extra: {
    'vars.c': ['int ' + names.join(', ') + ';', 'void Write(void) { ' + names.map(n => n + '=1;').join(' ') + ' }',
      'int Read(void) { return ' + names.join('+') + '; }', ''].join('\n'),
  } });
  if (!ws) return;
  const page = { roots: ['vars.c::Write', 'vars.c::Read'], up: 0, down: 0, vars: ids };
  const original = await ws.post('/api/view', page);
  assert.deepEqual(original.variableFamilies, [ids]);
  assert.equal(original.edges.length, count * 2);
  const collapsed = await ws.post('/api/view', { ...page, foldFamilies: [ids[0]] });
  const box = collapsed.nodes.find(n => n.id === ids[0]);
  assert.deepEqual(box.familyLines, lines);
  assert.equal(collapsed.edges.length, 2);
  assert.ok(box.h >= 18 * lines.length && box.w >= 7.6 * names[0].length);
  assert.ok(original.nodes.every(n => !n.familyLines));
  for (const data of [{ note: '单独说明' }, { tag: 'A' }, { change: 'added' }, { color: '#112233' }]) {
    const marked = structuredClone(original);
    Object.assign(marked.nodes.find(n => n.id === ids[3]), data);
    assert.deepEqual(visibleVariableFamilies(marked), []);
  }
  const labelled = structuredClone(original);
  labelled.edges[0].labels = [{ text: '独立标签' }];
  assert.deepEqual(visibleVariableFamilies(labelled), []);
  const partial = await ws.post('/api/view', { ...page, vars: ids.slice(1) });
  assert.equal(partial.variableFamilies, undefined);
  const omitted = await ws.post('/api/view', { ...page, omitted: ['e:vars.c::Read->' + ids[1] + ':0'], foldFamilies: [ids[0]] });
  assert.equal(omitted.variableFamilies, undefined);
  assert.ok(omitted.nodes.every(n => !n.familyLines));
  await ws.post('/api/bookmarks', { ...page, name: '变量组' });
  const u = await ws.window();
  await u.open('变量组');
  const originalCanvas = await u.canvas();
  const originalSVG = () => u.evaluate("import('/lib/svg.js').then(m => m.buildSVG())");
  const svg = await originalSVG();
  await u.evaluate(`(() => {
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      if (blob.type === 'image/svg+xml') window.lastFamilySVG = blob.text();
      return create(blob);
    };
  })()`);
  await u.click('#familyToggle');
  const wait = () => u.br.waitFor("document.querySelector('#familyView img:not([hidden])')?.naturalWidth > 0");
  await wait();
  const rows = await u.evaluate(`window.lastFamilySVG.then(svg => {
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const vars = [...doc.querySelectorAll('g[data-id^="var::"]')];
    return vars.map(node => [...node.querySelectorAll('text')].map(text => [text.textContent, Number(text.getAttribute('y'))]));
  })`);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].map(row => row[0]), lines);
  assert.ok(rows[0].every((row, i, all) => !i || row[1] - all[i-1][1] >= 16));
  assert.equal(await u.evaluate('window.__cg.view.edges.length'), count * 2);
  assert.equal(await originalSVG(), svg);
  await u.click('#familyView .family-list button');
  await wait();
  assert.equal(await u.evaluate('window.lastFamilySVG'), svg);
  await u.key('Escape', 'Escape', 27);
  await u.br.waitFor("!document.querySelector('#familyView')");
  assert.equal(await u.canvas(), originalCanvas);
  assert.deepEqual((await ws.get('/api/bookmarks')).list.find(b => b.name === '变量组').vars, ids);
  await ws.post('/api/overlay', { nodeId: ids[0], data: { change: 'added' } });
  const markedView = await ws.post('/api/view', { ...page, foldFamilies: [ids[0]] });
  assert.equal(markedView.variableFamilies, undefined);
  assert.equal(markedView.nodes.filter(n => n.kind === 'var').length, count);
});
