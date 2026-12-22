/**
 * 事实的紧凑形式，供线程间传输和磁盘缓存。
 *
 * 直接序列化事实，一个局部变量赋值要写十几个字段。这里把最常见的形状平铺成几个值，
 * 其余对象原样保留：形状判断看的是完整键集，将来给调用或写入加了字段，会自动走原样保留，不会丢。
 */
import { gzipSync } from 'node:zlib';
import { pack } from '../pack.js';
import { Macro } from '../preproc.js';

const hasExactly = (object, keys) => {
  let count = 0;
  for (const key in object) {
    if (!keys.has(key)) return false;
    count++;
  }
  return count === keys.size;
};
const keys = text => new Set(text.split(' '));
const INCLUDE = keys('file target line');
const FN = keys('name file line endLine params isStatic cond bodyStart bodyEnd id');
const RECORD = keys('fn calls writes mentions nesting taskEvidence');
const CALL = keys('callee kind line col cond via macroChain macroDefinitions orderGroup');
const WRITE = keys('receiver line col cond indices member path escape');
const ASSIGN = keys('receiver line col cond indices member path escape rhsTargets rhsAlias rhsUnknown');
const MENTION = keys('name line read write');
const INITIALIZER = keys('table shape names designated tokens');
const TOKEN = keys('t v line col'), ENUM_TOKEN = keys('t v line col enum');

/** 全部是常见形状时平铺，否则整张列表原样保留。 */
const flat = (list, test, row) => (list.every(test) ? list.flatMap(row) : { list });
const unflat = (value, stride, item) => {
  if (!Array.isArray(value)) return value.list;
  const list = new Array(value.length / stride);
  for (let i = 0, n = 0; i < value.length; i += stride) list[n++] = item(value, i);
  return list;
};

const encodeCalls = (calls) => {
  const out = [];
  for (const call of calls) {
    if (call.kind === 'direct' && call.via === undefined && !call.macroChain?.length && !call.macroDefinitions?.length && hasExactly(call, CALL)) {
      out.push(call.callee, call.line, call.col, call.orderGroup, call.cond);
    } else out.push(call);
  }
  return out;
};
const decodeCalls = (values) => {
  const calls = [];
  for (let i = 0; i < values.length;) {
    if (typeof values[i] === 'object') { calls.push(values[i++]); continue; }
    calls.push({ callee: values[i], kind: 'direct', line: values[i + 1], col: values[i + 2], cond: values[i + 4], via: undefined,
      macroChain: [], macroDefinitions: [], orderGroup: values[i + 3] });
    i += 5;
  }
  return calls;
};

const ESCAPES = [null, 'array', 'address'];
const encodeWrites = (writes) => {
  const out = [];
  for (const write of writes) {
    const plain = !write.path.length && !write.indices.length && write.member === null && write.cond === undefined;
    const assigned = plain && write.rhsAlias === null && hasExactly(write, ASSIGN);
    if (assigned && !write.rhsTargets.length) out.push(write.receiver, write.line, write.col, ESCAPES.indexOf(write.escape) + (write.rhsUnknown ? 6 : 3));
    else if (plain && hasExactly(write, WRITE)) out.push(write.receiver, write.line, write.col, ESCAPES.indexOf(write.escape));
    else out.push(write);
  }
  return out;
};
const decodeWrites = (values) => {
  const writes = [];
  for (let i = 0; i < values.length;) {
    if (typeof values[i] === 'object') { writes.push(values[i++]); continue; }
    const code = values[i + 3];
    const write = { receiver: values[i], line: values[i + 1], col: values[i + 2], cond: undefined, indices: [], member: null, path: [],
      escape: ESCAPES[code % 3] };
    if (code > 2) { write.rhsTargets = []; write.rhsAlias = null; write.rhsUnknown = code > 5; }
    writes.push(write);
    i += 4;
  }
  return writes;
};

const encodeRecord = (record, rel) => {
  const { fn, calls, writes, mentions, nesting, taskEvidence } = record;
  const { name, line, endLine, params, isStatic, cond, bodyStart, bodyEnd } = fn;
  const extra = {}, fnExtra = {};
  let more = null, fnMore = null;
  if (!hasExactly(record, RECORD)) for (const key in record) if (!RECORD.has(key)) (more = extra)[key] = record[key];
  if (!hasExactly(fn, FN)) for (const key in fn) if (!FN.has(key)) (fnMore = fnExtra)[key] = fn[key];
  if (fn.file !== rel || fn.id !== `${rel}::${name}`) throw new Error(`函数标识与文件不符：${fn.id}`);
  return [name, line, endLine, params, isStatic, cond, bodyStart, bodyEnd, fnMore,
    encodeCalls(calls), encodeWrites(writes),
    flat(mentions, mention => hasExactly(mention, MENTION), ({ name: variable, line: at, read, write }) => [variable, at, (read ? 1 : 0) + (write ? 2 : 0)]),
    nesting && nesting.map(({ v }) => v).join('\0'), taskEvidence, more];
};
const decodeRecord = (row, rel) => {
  const [name, line, endLine, params, isStatic, cond, bodyStart, bodyEnd, fnMore, calls, writes, mentions, nesting, taskEvidence, more] = row;
  const fn = { name, file: rel, line, endLine, params, isStatic, cond, bodyStart, bodyEnd, id: `${rel}::${name}`, ...fnMore };
  return {
    fn, calls: decodeCalls(calls), writes: decodeWrites(writes),
    mentions: unflat(mentions, 3, (v, i) => ({ name: v[i], line: v[i + 1], read: (v[i + 2] & 1) === 1, write: (v[i + 2] & 2) === 2 })),
    nesting: nesting === null ? null : nesting === '' ? [] : nesting.split('\0').map(v => ({ v })),
    taskEvidence, ...more,
  };
};

// 数值表可以有几十万个 token，合成一个字符串，用到时才拆开。
const typeOf = v => (/^[A-Za-z_]/.test(v) ? 'id' : /^\d/.test(v) ? 'num' : /^["']/.test(v) ? 'str' : 'punct');
const plainToken = token => token.t === typeOf(token.v) && token.col < 1024 && token.line < 0x40000 &&
  hasExactly(token, 'enum' in token ? ENUM_TOKEN : TOKEN) && !token.v.includes('\0');
const encodeInitializer = (initializer) => {
  const { table, shape, names, designated, tokens } = initializer;
  if (!hasExactly(initializer, INITIALIZER) || !tokens.length || !tokens.every(plainToken)) return initializer;
  const enums = tokens.flatMap((token, i) => ('enum' in token ? [i, token.enum] : []));
  return { table, shape, names, designated, text: tokens.map(token => token.v).join('\0'), at: tokens.map(({ line, col }) => line * 1024 + col), enums };
};
class Initializer {
  #packed;
  #tokens;
  constructor(packed) {
    this.table = packed.table;
    this.shape = packed.shape;
    this.names = packed.names;
    this.designated = packed.designated;
    this.#packed = packed;
  }
  get tokens() {
    if (!this.#tokens) {
      const { text, at, enums } = this.#packed;
      this.#tokens = text.split('\0').map((v, i) => ({ t: typeOf(v), v, line: at[i] >> 10, col: at[i] & 1023 }));
      for (let i = 0; i < enums.length; i += 2) this.#tokens[enums[i]].enum = enums[i + 1];
    }
    return this.#tokens;
  }
}

// 每条宏占 8 格：名字、文本、行号、条件、形参、变参名、来源文件（0 表示本文件）、是否待定。#undef 的文本是 null。
const encodeMacro = (rel, [name, def]) => {
  if (!def) return [name, null, 0, 0, 0, 0, 0, 0];
  const { params, variadic, variadicName, file, line, cond, text, tentative } = def;
  return [name, text, line, cond, params, variadic ? variadicName : null, file === rel ? 0 : file, tentative];
};
const decodeMacro = (rel, v, i) => (v[i + 1] === null ? [v[i], null] : [v[i], new Macro({
  name: v[i], text: v[i + 1], line: v[i + 2], cond: v[i + 3], params: v[i + 4],
  variadic: v[i + 5] !== null, variadicName: v[i + 5], file: v[i + 6] === 0 ? rel : v[i + 6], tentative: v[i + 7],
})]);

const encodeIncludes = (rel, includes) =>
  flat(includes, entry => entry.file === rel && hasExactly(entry, INCLUDE), ({ target, line }) => [target, line]);
const decodeIncludes = (rel, value) => unflat(value, 2, (v, i) => ({ file: rel, target: v[i], line: v[i + 1] }));

export const encodeMacros = ({ rel, macros }) => ({ rel, macros: macros.flatMap(entry => encodeMacro(rel, entry)) });
export const decodeMacros = ({ rel, macros }) => unflat(macros, 8, (v, i) => decodeMacro(rel, v, i));

/** 上次的工程概况：车型划分的依据，以及分层宏表里各头文件的求值记录。 */
export const encodeProject = project => ({ ...project, headers: project.headers && [...project.headers.values()].map(header =>
  ({ ...header, runs: header.runs.map(({ macros, ...run }) => ({ ...run, macros: encodeMacros({ rel: header.rel, macros }).macros })) })) });
export const decodeProject = packed => ({ ...packed, headers: packed.headers && new Map(packed.headers.map(header =>
  [header.rel, { ...header, runs: header.runs.map(run => ({ ...run, macros: decodeMacros({ rel: header.rel, macros: run.macros }) })) }])) });

export function encodeFacts(facts) {
  if (facts.warning) return facts;
  if (facts.profileScope) throw new Error('按翻译单元解析的事实不能单独保存');
  const { rel } = facts;
  return {
    ...facts,
    ...encodeMacros(facts), includes: encodeIncludes(rel, facts.includes),
    functions: facts.functions.map(record => encodeRecord(record, rel)),
    initializers: facts.initializers.map(encodeInitializer),
  };
}

export function decodeFacts(packed) {
  if (packed.warning) return packed;
  const { rel } = packed;
  return {
    ...packed,
    macros: decodeMacros(packed), includes: decodeIncludes(rel, packed.includes),
    functions: packed.functions.map(row => decodeRecord(row, rel)),
    initializers: packed.initializers.map(item => (item.text === undefined ? item : new Initializer(item))),
  };
}

/** 每块的源码字节数。块是线程分派、传输和落盘的单位。 */
export const CHUNK_BYTES = 384 * 1024;

export function chunked(list, sizeOf, limit = CHUNK_BYTES) {
  const chunks = [];
  let size = Infinity;
  for (const item of list) {
    if (size >= limit) { chunks.push([]); size = 0; }
    chunks.at(-1).push(item);
    size += sizeOf(item);
  }
  return chunks;
}

export const packPart = value => gzipSync(pack(value), { level: 1 });
export const packChunk = items => ({ facts: packPart(items.map(item => encodeFacts(item.facts))), uses: packPart(items.map(item => item.uses)) });
