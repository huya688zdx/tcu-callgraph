/**
 * 用独立工具核对内置解析器：函数定义对照 universal-ctags，调用和求值次序对照 clang AST。
 *
 *   node scripts/parser-oracle.mjs functions <工程目录> [--show 20] [--macro 'FUNC(t,c)=t']...
 *   node scripts/parser-oracle.mjs calls <工程目录> --files 'src/*.c,port/*.c' [--show 20] [--jobs 4] -- -Iinclude -DX=1 ...
 *
 * 需要 universal-ctags 或 clang，以及 sh（Linux、macOS 或 WSL）。
 * --macro 告诉 ctags 怎样看待它不会展开的宏；-- 之后是 clang 编译这些文件所需的参数，缺的头文件可放桩文件。
 * --core <目录> 换用另一份 src/core（例如旧版本的检出），便于比较修改前后。
 *
 * 输出里的 MISS 是对照工具有而我们没有，EXTRA 相反。差异不一定是我们错：ctags 不展开宏，也只看 #if 的
 * 第一条分支；clang 只看当前配置，未启用分支里的调用只能检查有没有带上条件。逐类看过原文再下结论。
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const separator = argv.indexOf('--');
const clangArgs = separator < 0 ? [] : argv.slice(separator + 1);
const own = separator < 0 ? argv : argv.slice(0, separator);
const [mode, target] = own;
const options = name => own.flatMap((value, i) => value === name ? [own[i + 1]] : []);
const option = (name, fallback) => options(name).at(-1) ?? fallback;
if (!['functions', 'calls'].includes(mode) || !target) {
  console.error(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^\/?\s?\*+ ?/gm, ''));
  process.exit(2);
}

const root = path.resolve(target);
const show = Number(option('--show', 20));
const core = pathToFileURL(path.resolve(option('--core', path.join(import.meta.dirname, '../src/core'))) + '/');
const { loadModel } = await import(new URL('index.js', core));
const { decodeSource, listSourceFiles } = await import(new URL('source-files.js', core));

const percent = (part, whole) => whole ? (100 * part / whole).toFixed(2) + '%' : '-';
const relative = file => path.relative(root, path.resolve(root, file)).replaceAll('\\', '/');
const lines = new Map();
/** 差异所在的源码行，便于直接判断是谁的错。 */
function sourceLine(file, line) {
  if (!lines.has(file)) {
    let text = '';
    try { text = decodeSource(fs.readFileSync(path.join(root, file))); } catch { /* 工程外的头文件 */ }
    lines.set(file, text.split(/\r\n?|\n/));
  }
  return (lines.get(file)[line - 1] || '').trim().slice(0, 120);
}
/** 差异很多时均匀取样，免得只看到第一个文件。 */
const sample = (list, count = show) => list.filter((_, i) => i % Math.max(1, Math.floor(list.length / count)) === 0).slice(0, count);
const report = (kind, list, describe, count) => { for (const item of sample(list, count)) console.log(`  ${kind} ${describe(item)}`); };

// ---------------- 函数定义 ----------------

function ctagsFunctions(files) {
  const isCpp = file => /\.(?:cpp|cc|hpp|hh)$/i.test(file) ||
    (/\.h$/i.test(file) && /^\s*(?:class\s+\w|namespace\b|template\s*<|(?:public|private|protected)\s*:)/m
      .test(decodeSource(fs.readFileSync(path.join(root, file)))));
  const found = [];
  for (const [language, cpp] of [['C', false], ['C++', true]]) {
    const part = files.filter(file => isCpp(file) === cpp);
    if (!part.length) continue;
    const output = execFileSync('ctags', [
      '--quiet=yes', ...options('--macro').map(macro => `--param-CPreProcessor:define=${macro}`),
      '--output-format=json', `--language-force=${language}`, `--kinds-${language}=f`,
      '--fields=+neKSzpZ', `--fields-${language}=+{properties}`, '--sort=no', '-f', '-', '-L', '-',
    ], { cwd: root, input: part.join('\n'), encoding: 'utf8', maxBuffer: 2 ** 30 });
    for (const line of output.split('\n')) {
      const tag = line && JSON.parse(line);
      if (tag?._type !== 'tag' || tag.name.startsWith('__anon')) continue;
      const owner = ['namespace', 'function'].includes(tag.scopeKind) ? '' : (tag.scope || '').replace(/__anon\w+(?:::)?/g, '').replace(/::$/, '');
      found.push({ file: tag.path, name: owner ? `${owner}::${tag.name}` : tag.name, line: tag.line, endLine: tag.end,
        isStatic: /static/.test(tag.properties || '') });
    }
  }
  return found;
}

async function compareFunctions() {
  const oracle = ctagsFunctions(listSourceFiles(root).map(relative));
  const model = await loadModel(root);
  const byId = Map.groupBy(oracle, fn => `${fn.file}::${fn.name}`);
  const ours = new Map(model.functions.map(fn => [fn.id, fn]));
  let extra = model.functions.filter(fn => !byId.has(fn.id));
  // 同一行两边都有定义而名字写法不同：匿名类型、命名空间前缀、TASK(x) 与 x。
  const extraByLine = new Map(extra.map(fn => [`${fn.file}:${fn.line}`, fn]));
  const missed = [], renamed = [], moved = [], ends = [], statics = [];
  let same = 0;
  for (const [id, definitions] of byId) {
    const fn = ours.get(id);
    if (!fn) {
      const other = extraByLine.get(`${definitions[0].file}:${definitions[0].line}`);
      if (other) { renamed.push(other); extraByLine.delete(`${other.file}:${other.line}`); } else missed.push(definitions[0]);
      continue;
    }
    same++;
    const match = definitions.find(d => d.line === fn.line);
    if (!match) moved.push(fn);
    else {
      if (match.endLine !== fn.endLine) ends.push({ ...fn, oracle: match.endLine });
      if (match.isStatic !== fn.isStatic) statics.push(fn);
    }
  }
  extra = extra.filter(fn => !renamed.includes(fn));
  const found = same + renamed.length;
  console.log(`${path.basename(root)}：ctags ${found + missed.length}，内置 ${found + extra.length}，一致 ${same}，名字写法不同 ${renamed.length}，` +
    `漏 ${missed.length}，多 ${extra.length}；召回率 ${percent(found, found + missed.length)}，精确率 ${percent(found, found + extra.length)}；` +
    `起始行不同 ${moved.length}，结束行不同 ${ends.length}，static 不同 ${statics.length}`);
  const at = fn => `${fn.file}:${fn.line} ${fn.name} | ${sourceLine(fn.file, fn.line)}`;
  report('MISS ', missed, at);
  report('EXTRA', extra, at);
  report('LINE ', moved, at);
  report('END  ', ends, fn => `${at(fn)}（内置 ${fn.endLine}，ctags ${fn.oracle}）`);
  report('STATIC', statics, at);
}

// ---------------- 调用与求值次序 ----------------

const isBody = node => node.kind === 'CompoundStmt';
const SEQUENCED = new Set(['CompoundStmt', 'IfStmt', 'WhileStmt', 'DoStmt', 'SwitchStmt', 'CaseStmt', 'DefaultStmt', 'LabelStmt',
  'ReturnStmt', 'DeclStmt', 'StmtExpr', 'ConditionalOperator', 'BinaryConditionalOperator', 'InitListExpr', 'AttributedStmt']);
const PASS_THROUGH = new Set(['ImplicitCastExpr', 'ParenExpr', 'CStyleCastExpr', 'ConstantExpr']);

function calleeName(call) {
  let node = call.inner?.[0];
  while (node && PASS_THROUGH.has(node.kind)) node = node.inner?.[0];
  const target = node?.kind === 'DeclRefExpr' ? node.referencedDecl : null;
  return target?.kind === 'FunctionDecl' ? target.name : null;
}
const expansion = location => location?.expansionLoc || location;

/** 直接在 AST 上编求值次序，与内置解析的 token 算法互不相关。 */
function rankCalls(body) {
  const calls = [];
  const sequence = (nodes, start) => nodes.reduce((time, node) => rank(node, time), start);
  const rank = (node, start) => {
    const children = node?.inner || [];
    if (!node?.kind || node.kind === 'UnaryExprOrTypeTraitExpr') return start;
    if (node.kind === 'ForStmt') return sequence([children[0], children[1], children[2], children[4], children[3]], start);
    if (SEQUENCED.has(node.kind) || (node.kind === 'BinaryOperator' && ['&&', '||', ','].includes(node.opcode))) return sequence(children, start);
    const end = children.reduce((time, child) => Math.max(time, rank(child, start)), start);
    if (node.kind !== 'CallExpr') return end;
    calls.push({ name: calleeName(node), line: expansion(node.range?.begin)?.line, rank: end });
    return end + 1;
  };
  rank(body, 0);
  return calls;
}

function clangAst(file) {
  return new Promise((resolve, reject) => {
    const child = spawn('clang', ['-fsyntax-only', '-w', '-ferror-limit=0', '-Xclang', '-ast-dump=json', ...clangArgs, file], { cwd: root });
    const chunks = [];
    let errors = '';
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => { errors += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve({ ast: JSON.parse(Buffer.concat(chunks).toString('utf8')), error: /^.* error: .*$/m.exec(errors)?.[0] }));
  });
}

/** AST JSON 省略与上一处相同的 file 和 line，按输出次序补齐，再收集每个函数里的调用。 */
function collectAst(unit, functions) {
  let file = '', line = 0;
  const fill = location => {
    for (const part of Object.values(location)) if (part && typeof part === 'object') fill(part);
    if (location.offset === undefined) return;
    file = location.file ?? file;
    line = location.line ?? line;
    Object.assign(location, { file, line });
  };
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    for (const location of [node.loc, node.range?.begin, node.range?.end]) if (location) fill(location);
    for (const child of node.inner || []) visit(child);
    const body = node.kind === 'FunctionDecl' && node.inner?.find(isBody);
    const at = body && expansion(node.loc);
    if (at?.file) functions.set(`${relative(at.file)}::${node.name}`, rankCalls(body));
  };
  visit(unit);
}

/** 与 clang 相同的宏和头文件搜索路径，让内置解析只看实际参与编译的代码。 */
function buildProfile(files) {
  const system = clangArgs.filter(arg => /^(?:--target|-m|-ffreestanding)/.test(arg));
  const predefined = execFileSync('clang', [...clangArgs, '-dM', '-E', '-x', 'c', '/dev/null'], { cwd: root, encoding: 'utf8' });
  const searched = spawnSearchPath(system);
  return {
    buildProfileId: 'oracle', activeFiles: files, languageStandard: 'gnu17',
    defines: [...predefined.matchAll(/^#define (\w+(?:\([^)]*\))?) ?(.*)$/gm)].map(([, name, value]) => `${name}=${value}`),
    includeDirs: [...clangArgs.flatMap((arg, i) => arg === '-I' ? [clangArgs[i + 1]] : arg.startsWith('-I') ? [arg.slice(2)] : []), ...searched],
  };
}
function spawnSearchPath(system) {
  const output = execFileSync('sh', ['-c', 'exec clang "$@" -E -v -x c /dev/null 2>&1', 'sh', ...system], { encoding: 'utf8' });
  return /search starts here:([\s\S]*?)End of search/.exec(output)[1].split('\n').map(text => text.trim()).filter(text => text.startsWith('/'));
}

function compareCalls(label, model, functions) {
  const key = (caller, line, name) => `${caller}|${line}|${name}`;
  const known = new Set(model.functions.map(fn => fn.id));
  const expected = new Map(), expectedIndirect = new Set();
  for (const [caller, calls] of functions) {
    if (caller.startsWith('..')) continue;
    for (const { name, line } of calls) {
      if (name) expected.set(key(caller, line, name), { caller, line, name });
      else expectedIndirect.add(`${caller}|${line}`);
    }
  }
  const actual = new Map(), indirect = new Set(model.indirectCalls.map(call => `${call.caller}|${call.line}`));
  for (const edge of model.edges) {
    if (edge.kind === 'var') continue;
    if (edge.kind === 'fnptr') indirect.add(`${edge.from}|${edge.line}`);
    if (!edge.dynamicDispatch) actual.set(key(edge.from, edge.line, edge.callee), edge);
  }
  const missed = [...expected].filter(([id]) => !actual.has(id)).map(([, call]) => call);
  const checked = [...actual].filter(([, edge]) => functions.has(edge.from) && edge.kind !== 'fnptr');
  const extra = checked.filter(([id]) => !expected.has(id)).map(([, edge]) => edge);
  const certain = extra.filter(edge => !edge.cond);
  const pointers = [...expectedIndirect].filter(id => indirect.has(id)).length;
  console.log(`${path.basename(root)} ${label}：clang ${expected.size}，漏 ${missed.length}，召回率 ${percent(expected.size - missed.length, expected.size)}；` +
    `无条件的误报 ${certain.length}/${checked.length}，带条件的多余调用 ${extra.length - certain.length}；间接调用 ${pointers}/${expectedIndirect.size}`);
  report('MISS ', missed, call => `${call.caller}:${call.line} -> ${call.name}${known.has(call.caller) ? '' : '（调用者也没识别）'} | ${sourceLine(call.caller.split('::')[0], call.line)}`);
  report('EXTRA', certain, edge => `${edge.from}:${edge.line} -> ${edge.callee} [${edge.kind}] | ${sourceLine(edge.from.split('::')[0], edge.line)}`);

  // 次序：同一函数里两边都只出现一次的调用两两比较。C 不规定先后的，我们排出次序也不算错。
  let pairs = 0;
  const wrong = [];
  const once = (list, id) => {
    const counted = Map.groupBy(list, id);
    return new Map([...counted].filter(([, items]) => items.length === 1).map(([name, [item]]) => [name, item]));
  };
  const edges = Map.groupBy(model.edges.filter(edge => edge.kind !== 'var' && edge.orderGroup), edge => edge.from);
  for (const [caller, calls] of functions) {
    const mine = once(edges.get(caller) || [], edge => `${edge.callee}|${edge.line}`);
    const theirs = [...once(calls, call => `${call.name}|${call.line}`)].filter(([id]) => mine.has(id));
    for (let i = 0; i < theirs.length; i++) for (let j = i + 1; j < Math.min(theirs.length, i + 40); j++) {
      const [[a, first], [b, second]] = [theirs[i], theirs[j]];
      const wanted = Math.sign(first.rank - second.rank);
      pairs++;
      if (wanted && wanted !== Math.sign(mine.get(a).orderGroup - mine.get(b).orderGroup)) wrong.push({ caller, a, b, line: first.line });
    }
  }
  console.log(`${path.basename(root)} ${label}：求值次序比较 ${pairs} 对，不同 ${wrong.length}`);
  report('ORDER', wrong, ({ caller, a, b, line }) => `${caller} ${a} 与 ${b} | ${sourceLine(caller.split('::')[0], line)}`);
}

async function compareCallGraph() {
  const files = option('--files', '').split(',').filter(Boolean)
    .flatMap(pattern => fs.globSync(pattern, { cwd: root })).map(relative);
  if (!files.length) throw new Error('--files 没有匹配到任何文件');
  const functions = new Map(), queue = [...files], failures = [];
  await Promise.all(Array.from({ length: Number(option('--jobs', 4)) }, async () => {
    for (let file; (file = queue.shift());) {
      const { ast, error } = await clangAst(file);
      if (error) failures.push(error);
      collectAst(ast, functions);
    }
  }));
  console.log(`clang 编译 ${files.length} 个文件，${failures.length} 个有错误，共 ${functions.size} 个函数`);
  report('ERROR', failures, error => error, 5);
  compareCalls('普通扫描', await loadModel(root), functions);
  compareCalls('构建配置', await loadModel(root, { parserId: 'builtin', parserOptions: buildProfile(files) }), functions);
}

await (mode === 'functions' ? compareFunctions() : compareCallGraph());
