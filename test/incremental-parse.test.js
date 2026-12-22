/**
 * 逐文件增量解析。
 * 核心性质：无论怎么改，增量得到的模型与从头解析逐字段相同；同时只重新提取受影响的文件。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex, loadModel, scanSources } from '../src/core/index.js';
import { builtinParser } from '../src/core/parsers/builtin-parser.js';
import { FactsCache } from '../src/core/parsers/facts-cache.js';
import { collectFacts } from '../src/core/parsers/builtin-facts.js';
import { decodeFacts, encodeFacts } from '../src/core/parsers/builtin-facts-codec.js';
import { poolSize } from '../src/core/parsers/extract-pool.js';
import { pack, unpack } from '../src/core/pack.js';

const random = (seed) => {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = n => Math.floor(next() * n);
  return { next, int, pick: list => list[int(list.length)], chance: p => next() < p };
};
const repeat = (n, make) => Array.from({ length: n }, (_, i) => make(i));

/** 名字很少，故意让宏、枚举、类型和函数在文件之间互相影响。 */
function headerText(r, headers) {
  const value = () => r.pick([() => String(r.int(5)), () => `M${r.int(8)}`, () => `(M${r.int(8)} + 1)`, () => `E${r.int(6)}`])();
  const lines = repeat(2 + r.int(7), () => r.pick([
    () => `#define M${r.int(8)} ${value()}`,
    () => `#define M${r.int(8)} f${r.int(12)}`,
    () => `#define CALL${r.int(3)}(x) ${r.pick([`f${r.int(12)}(x)`, `CALL${r.int(3)}(x)`, `f${r.int(12)}(M${r.int(8)})`])}`,
    () => `#undef M${r.int(8)}`,
    () => `enum { E${r.int(6)} = ${value()}, E${r.int(6)} };`,
    () => `typedef void (*T${r.int(3)})(int);`,
    () => `typedef struct { T${r.int(3)} cb; int pad[M${r.int(8)}]; T${r.int(3)} list[E${r.int(6)}]; } S${r.int(3)};`,
    () => `void f${r.int(12)}(int);`,
    () => `extern S${r.int(3)} ops${r.int(3)};`,
    () => `static inline void h${r.int(4)}(void) { f${r.int(12)}(M${r.int(8)}); CALL${r.int(3)}(1); }`,
    () => `#include "${r.pick(headers).split('/').at(-1)}"`,
    () => `#if ${r.pick(['0', '1', `M${r.int(8)} > 2`])}\n#define M${r.int(8)} ${r.int(9)}\n#else\n#define M${r.int(8)} f${r.int(12)}\n#endif`,
    () => `/* ${r.pick(['说明', '変速', 'plain'])} */`,
  ])());
  return ['#pragma once', ...lines, ''].join('\n');
}

function sourceText(r, headers) {
  const call = () => r.pick([
    () => `f${r.int(12)}(${r.pick(['1', `M${r.int(8)}`, `f${r.int(12)}(2)`])});`,
    () => `CALL${r.int(3)}(g${r.int(4)});`, () => `M${r.int(8)}(3);`,
    () => `ops${r.int(3)}.cb(1);`, () => `ops${r.int(3)}.list[E${r.int(6)}](1);`, () => `tab${r.int(3)}[M${r.int(8)}](1);`,
    () => `{ S${r.int(3)} *p = &ops${r.int(3)}; p->cb(0); }`, () => `(T${r.int(3)})(g${r.int(4)});`, () => `(f${r.int(12)})(1);`,
    () => `ops${r.int(3)}.cb = f${r.int(12)};`, () => `g${r.int(4)} = E${r.int(6)};`, () => `h${r.int(4)}();`,
    () => `if (++tick >= M${r.int(8)}) { tick = 0; f${r.int(12)}(0); }`, () => `for (;;) { f${r.int(12)}(g${r.int(4)}++); }`,
  ])();
  const lines = repeat(r.int(3), () => `#include "${r.pick(headers).split('/').at(-1)}"`);
  if (r.chance(0.3)) lines.push(`#define M${r.int(8)} f${r.int(12)}`);
  lines.push(...repeat(r.int(3), () => r.pick([
    () => `${r.chance(0.5) ? 'static ' : ''}int g${r.int(4)}${r.chance(0.5) ? ' = 1' : ''};`,
    () => `${r.chance(0.5) ? 'static ' : ''}const T${r.int(3)} tab${r.int(3)}[] = { f${r.int(12)}, M${r.int(8)}, [E${r.int(6)}] = f${r.int(12)} };`,
    () => `S${r.int(3)} ops${r.int(3)} = { .cb = f${r.int(12)}, { 0 }, { f${r.int(12)}, f${r.int(12)} } };`,
    () => 'static int tick;',
  ])()));
  lines.push(...repeat(1 + r.int(3), () => {
    const head = r.chance(0.1) ? `TASK(Task${r.int(3)})` : `${r.chance(0.2) ? 'static ' : ''}void f${r.int(12)}(int x)`;
    return `${head}\n{\n    ${repeat(1 + r.int(4), call).join('\n    ')}\n}`;
  }));
  return lines.join('\n') + '\n';
}

const CP932 = Buffer.from([0x2f, 0x2a, 0x20, 0x95, 0xcf, 0x91, 0xac, 0x20, 0x2a, 0x2f, 0x0a]);
const encodings = {
  utf8: text => Buffer.from(text),
  bom: text => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]),
  utf16: text => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
  cp932: text => Buffer.concat([CP932, Buffer.from(text.replace(/[^\x00-\x7f]+/g, ''))]),
  crlf: text => Buffer.from(text.replace(/\n/g, '\r\n')),
};

function makeWorkspace(t, r) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-incremental-'));
  const root = path.join(base, 'src'), cache = new FactsCache(path.join(base, 'x.parse.db'));
  t.after(() => { cache.close(); fs.rmSync(base, { recursive: true, force: true }); });
  const files = new Map();
  // 同名头文件分在两个车型目录里，后缀匹配有歧义；增删其中一个会改变别的文件的 include 结果。
  const names = ['common/a.h', 'common/b.h', 'common/c.h', 'veh/x/cfg.h', 'veh/y/cfg.h', 'zeta/z.h'];
  const headers = () => { const list = [...files.keys()].filter(rel => rel.endsWith('.h')); return list.length ? list : ['none.h']; };
  let clock = 1_700_000_000;
  const write = (rel, text, encoding = 'utf8') => {
    files.set(rel, { text, encoding });
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), encodings[encoding](text));
    clock++;
    fs.utimesSync(path.join(root, rel), clock, clock);
  };
  const remove = (rel) => { files.delete(rel); fs.rmSync(path.join(root, rel)); };
  const generate = rel => (rel.endsWith('.h') ? headerText(r, names) : sourceText(r, names));
  const edits = {
    rewrite() { const rel = r.pick([...files.keys()]); write(rel, generate(rel), files.get(rel).encoding); },
    insertLine() { const rel = r.pick([...files.keys()]), { text, encoding } = files.get(rel); write(rel, `/* 移动行号 */\n${text}`, encoding); },
    body() { const rel = r.pick([...files.keys()]), { text, encoding } = files.get(rel); write(rel, text.replace(/f\d+/, `f${r.int(12)}`), encoding); },
    macro() { const rel = r.pick(headers()); if (files.has(rel)) write(rel, `${files.get(rel).text}#define M${r.int(8)} ${r.pick(['7', `f${r.int(12)}`])}\n`, files.get(rel).encoding); },
    enumeration() { const rel = r.pick(headers()); if (files.has(rel)) write(rel, `${files.get(rel).text}enum { E${r.int(6)} = ${r.int(4)} };\n`, files.get(rel).encoding); },
    add() { const rel = r.chance(0.4) ? r.pick(names) : `${r.pick(['app', 'veh/x', 'veh/y'])}/s${r.int(8)}.c`; write(rel, generate(rel)); },
    remove() { if (files.size > 3) remove(r.pick([...files.keys()])); },
    rename() {
      const rel = r.pick([...files.keys()]), item = files.get(rel), target = rel.replace(/[^/]+(\.[ch])$/, `n${r.int(3)}$1`);
      if (target === rel) return;
      remove(rel);
      write(target, item.text, item.encoding);
    },
    encoding() { const rel = r.pick([...files.keys()]); write(rel, files.get(rel).text, r.pick(Object.keys(encodings))); },
    touch() { const rel = r.pick([...files.keys()]); write(rel, files.get(rel).text, files.get(rel).encoding); },
  };
  for (const rel of names) write(rel, headerText(r, names));
  for (const rel of repeat(5 + r.int(4), i => `${r.pick(['app', 'veh/x', 'veh/y'])}/s${i}.c`)) write(rel, sourceText(r, names));
  const load = async ({ save = true, ...settings } = {}) => {
    const result = await builtinParser.load(root, { scan: { files: scanSources(root), warnings: [] }, parserOptions: settings.parserOptions, cache, threads: 1, ...settings });
    if (save) result.save();
    return result;
  };
  return { root, cache, files, write, remove, edits, load };
}

const comparable = ({ _index, generatedAt, elapsedMs, parserId, parserName, ...model }) => model;
const assertSame = (actual, expected, message) => {
  const { root: _, ...a } = comparable(actual), { root: __, ...b } = comparable(expected);
  assert.deepEqual(a, b, message);
};

test('任意编辑序列之后，增量模型与从头解析逐字段相同', async (t) => {
  for (let seed = 1; seed <= 24; seed++) {
    const r = random(seed), space = makeWorkspace(t, r);
    const parserOptions = seed % 4 === 0 ? { dispatchPolicy: 'strict' } : {};
    await space.load({ parserOptions });
    for (let step = 0; step < 10; step++) {
      const applied = repeat(1 + r.int(3), () => { const name = r.pick(Object.keys(space.edits)); space.edits[name](); return name; });
      const { model } = await space.load({ parserOptions, save: r.chance(0.8) });
      assertSame(model, loadModel(space.root, null, { parserOptions }), `种子 ${seed} 第 ${step} 步：${applied.join('、')}`);
    }
  }
});

test('多线程提取与单线程结果相同', async (t) => {
  for (const seed of [101, 102]) {
    const r = random(seed), space = makeWorkspace(t, r);
    const parallel = await space.load({ threads: 3 });
    assert.equal(parallel.threads, 3);
    assertSame(parallel.model, loadModel(space.root), `种子 ${seed} 首次`);
    for (let step = 0; step < 4; step++) {
      space.edits[r.pick(Object.keys(space.edits))]();
      assertSame((await space.load({ threads: 3 })).model, loadModel(space.root), `种子 ${seed} 第 ${step} 步`);
    }
  }
});

const project = (t, files) => {
  const space = makeWorkspace(t, random(1));
  for (const rel of [...space.files.keys()]) space.remove(rel);
  for (const [rel, text] of Object.entries(files)) space.write(rel, text);
  return space;
};

test('提取线程数受源码量、核数和空闲内存共同限制', () => {
  const MB = 1024 * 1024, GB = 1024 * MB;
  assert.equal(poolSize(100 * MB, 16, 32 * GB), 8);
  assert.equal(poolSize(100 * MB, 8, 32 * GB), 4);
  assert.equal(poolSize(100 * MB, 8, 1.2 * GB), 2);
  assert.equal(poolSize(100 * MB, 8, 0.3 * GB), 1);
  assert.equal(poolSize(2 * MB, 8, 32 * GB), 1);
  assert.equal(poolSize(0, 1, 32 * GB), 1);
});

test('只重新提取受影响的文件', async (t) => {
  const space = project(t, {
    'limits.h': '#define LIMIT 4\n#define UNUSED 1\nenum { GEAR_N = 2 };\n',
    'api.h': '#include "limits.h"\nvoid Apply(int);\n',
    'uses.c': '#include "api.h"\nvoid Uses(void) { Apply(LIMIT); }\n',
    'indirect.c': '#include "api.h"\n#define TWICE(x) (LIMIT * (x))\nvoid Indirect(void) { Apply(TWICE(2)); }\n',
    'enum.c': '#include "api.h"\nvoid (*const table[GEAR_N])(int) = { Apply };\nvoid Enum(void) { table[0](1); }\n',
    'other.c': 'void Other(void) { Local(); }\n',
  });
  const extracted = async () => (await space.load()).extracted;
  assert.equal(await extracted(), 6, '首次全部提取');
  assert.equal(await extracted(), 0, '没有改动');

  const other = space.files.get('other.c').text;
  space.write('other.c', other);
  assert.equal(await extracted(), 0, '只改时间戳，内容相同');
  space.write('other.c', other.replace('Local', 'Remote'));
  assert.equal(await extracted(), 1, '源文件只影响自己');

  space.write('limits.h', '\n\n#define LIMIT 4\n#define UNUSED 1\nenum { GEAR_N = 2 };\n');
  assert.equal(await extracted(), 1, '头文件只移动行号，宏和枚举的值没变');
  space.write('limits.h', '#define LIMIT 4\n#define UNUSED 2\nenum { GEAR_N = 2 };\n');
  assert.equal(await extracted(), 1, '没有人用到的宏');
  space.write('limits.h', '#define LIMIT 5\n#define UNUSED 2\nenum { GEAR_N = 2 };\n');
  assert.equal(await extracted(), 3, '直接和经由别的宏用到 LIMIT 的两个文件');
  space.write('limits.h', '#define LIMIT 5\n#define UNUSED 2\n#define Local Remote\nenum { GEAR_N = 2 };\n');
  assert.equal(await extracted(), 1, 'other.c 现在用的是 Remote，没有问过 Local');
  space.write('limits.h', '#define LIMIT 5\n#define UNUSED 2\n#define Local Remote\n#define Remote Again\nenum { GEAR_N = 2 };\n');
  assert.equal(await extracted(), 2, '原先没有定义的名字后来成了宏');
  space.write('limits.h', '#define LIMIT 5\n#define UNUSED 2\n#define Local Remote\n#define Remote Again\nenum { GEAR_N = 3 };\n');
  // api.h 转出 limits.h 的枚举，包含它的文件都能看到新值。
  assert.equal(await extracted(), 5, '枚举值沿 include 传到 api.h 和三个源文件');
});

test('增删同名头文件会改变 include 的指向，用到它的文件要重新提取', async (t) => {
  const space = project(t, {
    'veh/x/cfg.h': 'enum { SLOTS = 2 };\n',
    'app.c': '#include "cfg.h"\nvoid Run(int);\nvoid (*const table[SLOTS][2])(int) = { { Run }, { Run } };\nvoid App(void) { table[1][0](1); }\n',
    'plain.c': '#include "cfg.h"\nvoid Plain(void) { App(); }\n',
  });
  await space.load();
  space.write('veh/y/cfg.h', 'enum { SLOTS = 2 };\n');
  const ambiguous = await space.load();
  assert.equal(ambiguous.extracted, 3, '后缀不再唯一，枚举来源没有了');
  assertSame(ambiguous.model, loadModel(space.root));
  space.remove('veh/y/cfg.h');
  const restored = await space.load();
  assert.equal(restored.extracted, 2);
  assertSame(restored.model, loadModel(space.root));
});

test('头文件看不到排在它后面的宏，也不会因为它们改动而重新提取', async (t) => {
  const space = project(t, {
    'a.h': 'static inline void First(void) { STEP(1); }\n', 'z.h': '#define STEP(x) Later(x)\n',
    'main.c': '#include "a.h"\nvoid Main(void) { First(); }\n',
  });
  await space.load();
  space.write('z.h', '#define STEP(x) Changed(x)\n');
  const { extracted, model } = await space.load();
  assert.equal(extracted, 1);
  assertSame(model, loadModel(space.root));
});

test('展开超出预算的宏在每个文件里结果相同，与先处理过哪些文件无关', async (t) => {
  const levels = repeat(9, i => `#define D${i + 1} D${i} D${i} D${i} D${i}`).join('\n');
  const use = name => `#include "big.h"\nvoid ${name}(void)\n{\n    BIG;\n}\n`;
  const space = project(t, { 'big.h': `#define D0 x x x x x x x x\n${levels}\n#define BIG Leaf(1); D9\n`, 'a.c': use('A'), 'b.c': use('B') });
  const { model } = await space.load();
  assert.deepEqual(model.edges.filter(e => e.callee === 'Leaf').map(e => e.from), ['a.c::A', 'b.c::B']);
  space.write('b.c', use('B') + 'void C(void) {}\n');
  const edited = await space.load();
  assert.equal(edited.extracted, 1);
  assertSame(edited.model, loadModel(space.root));
});

test('枚举沿 include 可见，与头文件的扫描次序和互相包含无关', async (t) => {
  const source = '#include "a.h"\nvoid Open(void);\nvoid Close(void);\nstatic const Slots slots = { .list = { [LATER] = Close, [0] = Open } };\nvoid Run(void) { slots.list[1](); }\n';
  const calls = (model) => model.edges.filter(edge => edge.kind === 'fnptr').map(edge => [edge.callee, edge.resolution]);
  for (const [name, files] of Object.entries({
    被包含的头文件排在后面: { 'a.h': '#include "z.h"\ntypedef struct { void (*list[COUNT])(void); } Slots;\n', 'z.h': 'enum { LATER = 1, COUNT };\n' },
    互相包含: { 'a.h': '#pragma once\n#include "z.h"\ntypedef struct { void (*list[COUNT])(void); } Slots;\n',
      'z.h': '#pragma once\n#include "a.h"\nenum { LATER = 1, COUNT };\n' },
  })) {
    const space = project(t, { ...files, 'main.c': source });
    const { model } = await space.load();
    assert.deepEqual(calls(model), [['Close', 'exact']], name);
    assertSame(model, loadModel(space.root), name);
  }
});

test('比较用的快照沿用打开工程时的事实，次序和时间戳不同也不影响结果', async (t) => {
  for (let seed = 201; seed <= 208; seed++) {
    const r = random(seed), space = makeWorkspace(t, r);
    await space.load();
    // 快照放在别处、时间戳全新、清单次序打乱，另有几个文件内容不同。
    const base = path.join(path.dirname(space.root), 'snapshot'), files = new Map();
    for (const rel of [...space.files.keys()].sort(() => r.next() - 0.5)) {
      fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
      const bytes = fs.readFileSync(path.join(space.root, rel));
      fs.writeFileSync(path.join(base, rel), r.chance(0.2) ? Buffer.concat([bytes, Buffer.from('\n#define M1 f2\n')]) : bytes);
      files.set(rel, path.join(base, rel));
    }
    const { model, extracted } = await builtinParser.load(space.root, { sourceFiles: files, cache: space.cache });
    assert.ok(extracted < files.size, '大部分文件没有变');
    assertSame(model, buildIndex(space.root, files), `种子 ${seed}`);
    assert.equal((await space.load()).extracted, 0, '比较不改写缓存');
  }
});

test('改动解析代码、换选项或缓存损坏时不沿用旧事实', async (t) => {
  const space = project(t, { 'a.c': 'void A(void) { B(); }\n', 'b.c': 'void B(void) {}\n' });
  assert.equal((await space.load()).extracted, 2);
  assert.equal((await space.load({ parserOptions: { dispatchPolicy: 'strict' } })).extracted, 2, '选项不同的事实分开存放');
  assert.equal((await space.load()).extracted, 0);
  const file = path.join(path.dirname(space.root), 'broken.parse.db');
  fs.writeFileSync(file, 'not a database, but long enough to be read as a header page');
  const rebuilt = new FactsCache(file);
  t.after(() => rebuilt.close());
  assert.equal(rebuilt.files('scope', 'stamp'), null, '损坏的库直接重建');
  rebuilt.save('scope', 'old', new Map([['files', new Uint8Array()]]), new Set());
  assert.equal(rebuilt.files('scope', 'new'), null, '解析代码变过，旧事实作废');
});

test('事实经紧凑编码往返后不变，未知字段也不会丢', (t) => {
  for (let seed = 1; seed <= 12; seed++) {
    const { root } = makeWorkspace(t, random(500 + seed));
    const scan = scanSources(root);
    for (const facts of collectFacts([...scan.filter(f => f.isHeader), ...scan.filter(f => !f.isHeader)], { dispatchPolicy: 'expand' }).facts) {
      const record = facts.functions[0];
      if (record) {
        record.calls.push({ callee: 'x', kind: 'direct', line: 1, col: 1, cond: undefined, via: undefined, macroChain: [], macroDefinitions: [], orderGroup: 1, added: ['later'] });
        record.fn.added = { later: true };
        record.added = 1;
      }
      const plain = ({ initializers, ...rest }) => ({ ...rest, initializers: initializers.map(({ table, shape, names, designated, tokens }) => ({ table, shape, names, designated, tokens })) });
      assert.deepEqual(plain(decodeFacts(unpack(pack(encodeFacts(facts))))), plain(facts), `种子 ${seed} ${facts.rel}`);
    }
  }
});

test('序列化保留共享引用、循环、特殊数值和键名', () => {
  const token = { v: 'x', line: 1 }, loop = { name: 'self' };
  loop.self = loop;
  const value = {
    a: token, b: [token, token], map: new Map([[token, new Set([1, token])]]), loop,
    numbers: [0, -0, 1.5, -1, 2 ** 31, Number.MAX_SAFE_INTEGER, NaN, Infinity], text: ['', '汉字 \u{1F697}', '\ud800', 'constructor'],
    empty: { undef: undefined, nil: null, yes: true, no: false }, ['__proto__x']: 1, many: repeat(200, i => ({ i, 'a-b': i % 2 === 0, '"quoted"\\': null })),
  };
  Object.defineProperty(value, '__proto__', { value: 'own', enumerable: true, configurable: true, writable: true });
  const copy = unpack(pack(value));
  assert.deepEqual(copy, value);
  assert.equal(Object.hasOwn(copy, '__proto__'), true);
  assert.equal(copy.b[0], copy.a, '同一个对象读回来仍是同一个');
  assert.equal([...copy.map.keys()][0], copy.a);
  assert.equal(copy.loop.self, copy.loop);
  assert.throws(() => pack({ f() {} }), /无法序列化/);
  assert.throws(() => pack(new Date()), /无法序列化/);
  assert.throws(() => unpack(pack(value).subarray(0, 40)));
  assert.throws(() => unpack(new Uint8Array(64)), /格式不符/);
});
