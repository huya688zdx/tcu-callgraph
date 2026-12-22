/**
 * 解析结果的紧凑序列化。
 *
 * v8.serialize 给每个对象重写一遍键名，同一个函数 ID 出现几次就存几份，读回来也是几份互不相干的
 * 字符串：1 万个函数的模型要 70 毫秒，之后的每次建索引还要重新计算散列。
 * 这里把字符串和键表各存一份，数据只剩 32 位整数流，读回的相同字符串是同一个对象。
 * 与 v8 相同，重复引用的对象仍是同一个对象（作用域、声明 token 靠引用相等判断）。
 *
 * 支持普通对象、数组、Map、Set、字符串、数字、BigInt、布尔、null、undefined，其他类型直接抛错。
 */
const INT = 0, STR = 1, OBJ = 2, ARR = 3, MISC = 4, REF = 5, NUM = 6, COLL = 7;
const UNDEFINED = MISC, NULL = 1 << 3 | MISC, FALSE = 2 << 3 | MISC, TRUE = 3 << 3 | MISC, BIGINT = 4 << 3 | MISC;
const LIMIT = 1 << 28;
const MAGIC = 0x4b503031; // "KP01"，改动格式时一起改

/**
 * @param {object} [options]
 * @param {boolean} [options.tree] 数据是没有共享引用的树：不登记对象身份，写入快一倍，重复引用的对象会各存一份
 */
export function pack(value, { tree = false } = {}) {
  let words = new Int32Array(1 << 14), at = 0;
  const strings = [], stringIds = new Map();
  const numbers = [], shapes = [];
  const shapeRoot = { next: null, id: -1 };
  const seen = new Map();
  let objects = 0;
  const put = word => {
    if (at === words.length) {
      const grown = new Int32Array(words.length * 2);
      grown.set(words);
      words = grown;
    }
    words[at++] = word;
  };
  const stringId = text => {
    let id = stringIds.get(text);
    if (id === undefined) {
      id = strings.length;
      stringIds.set(text, id);
      strings.push(text);
    }
    return id;
  };
  // 键表按转移树查找，不为每个对象拼一次键名。
  const shapeOf = object => {
    let node = shapeRoot;
    for (const key in object) {
      node.next ??= new Map();
      let child = node.next.get(key);
      if (!child) node.next.set(key, child = { next: null, id: -1, key, parent: node });
      node = child;
    }
    if (node.id < 0) {
      node.id = shapes.length;
      const keys = [];
      for (let n = node; n.parent; n = n.parent) keys.unshift(stringId(n.key));
      shapes.push(keys);
    }
    return node.id;
  };
  const write = item => {
    switch (typeof item) {
      case 'string': return put(stringId(item) << 3 | STR);
      case 'number':
        if (Number.isInteger(item) && item >= -LIMIT && item < LIMIT && !Object.is(item, -0)) return put(item << 3 | INT);
        put(numbers.length << 3 | NUM);
        numbers.push(item);
        return;
      case 'undefined': return put(UNDEFINED);
      case 'boolean': return put(item ? TRUE : FALSE);
      case 'bigint': // 车型集合的位掩码，数值不大、重复很多，按文本存一份
        put(BIGINT);
        // 十六进制的转换与位数成正比，十进制是平方级。
        return put(stringId(item < 0n ? item.toString() : '0x' + item.toString(16)));
      case 'object': break;
      default: throw new TypeError(`无法序列化：${typeof item}`);
    }
    if (item === null) return put(NULL);
    if (!tree) {
      const known = seen.get(item);
      if (known !== undefined) return put(known << 3 | REF);
      seen.set(item, objects);
    }
    objects++;
    if (Array.isArray(item)) {
      put(item.length << 3 | ARR);
      for (let i = 0; i < item.length; i++) write(item[i]);
      return;
    }
    if (item instanceof Map) {
      put(item.size << 4 | COLL);
      for (const [key, entry] of item) { write(key); write(entry); }
      return;
    }
    if (item instanceof Set) {
      put(item.size << 4 | 8 | COLL);
      for (const entry of item) write(entry);
      return;
    }
    const proto = Object.getPrototypeOf(item);
    if (proto !== Object.prototype && proto !== null) throw new TypeError(`无法序列化：${proto.constructor?.name}`);
    put(shapeOf(item) << 3 | OBJ);
    for (const key in item) write(item[key]);
  };
  write(value);

  const meta = Buffer.from(JSON.stringify([strings, shapes]));
  const doubles = Float64Array.from(numbers);
  const out = Buffer.allocUnsafeSlow(16 + doubles.byteLength + at * 4 + meta.length);
  out.writeInt32LE(MAGIC, 0);
  out.writeInt32LE(numbers.length, 4);
  out.writeInt32LE(at, 8);
  out.writeInt32LE(objects, 12);
  out.set(new Uint8Array(doubles.buffer), 16);
  out.set(new Uint8Array(words.buffer, 0, at * 4), 16 + doubles.byteLength);
  meta.copy(out, 16 + doubles.byteLength + at * 4);
  return out;
}

/** 常见形状生成专用构造函数，读取快一倍：键名是常量，引擎不必逐个查找。键名经 JSON 转义，不会成为代码。 */
const COMPILE_AFTER = 64;
function constructorOf(keys) {
  if (keys.length > 40 || keys.includes('__proto__')) return undefined;
  const names = keys.map(key => JSON.stringify(key));
  return new Function('read', 'objects', 'id', `const o = {${names.map(name => `${name}:undefined`)}};objects[id] = o;${names.map(name => `o[${name}] = read();`).join('')}return o;`);
}

export function unpack(bytes) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 16 || buffer.readInt32LE(0) !== MAGIC) throw new Error('序列化格式不符');
  const numberCount = buffer.readInt32LE(4), wordCount = buffer.readInt32LE(8), objectCount = buffer.readInt32LE(12);
  const wordsAt = 16 + numberCount * 8, metaAt = wordsAt + wordCount * 4;
  if (numberCount < 0 || wordCount <= 0 || metaAt > buffer.length) throw new Error('序列化数据不完整');
  // 类型数组要求对齐，SQLite 给的字节不保证偏移。
  const aligned = new Uint8Array(buffer.buffer, buffer.byteOffset + 16, metaAt - 16).slice().buffer;
  const doubles = new Float64Array(aligned, 0, numberCount);
  const words = new Int32Array(aligned, numberCount * 8, wordCount);
  const [strings, shapes] = JSON.parse(buffer.toString('utf8', metaAt));
  for (const shape of shapes) for (let i = 0; i < shape.length; i++) shape[i] = strings[shape[i]];
  const objects = new Array(objectCount), bigints = [];
  const uses = new Uint8Array(shapes.length), makers = new Array(shapes.length);
  let at = 0, count = 0;
  const read = () => {
    const word = words[at++];
    const id = word >> 3;
    switch (word & 7) {
      case INT: return id;
      case STR: return strings[id];
      case OBJ: {
        if (makers[id]) return makers[id](read, objects, count++);
        const keys = shapes[id], object = {};
        if (++uses[id] === COMPILE_AFTER) makers[id] = constructorOf(keys);
        objects[count++] = object;
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          if (key === '__proto__') Object.defineProperty(object, key, { value: read(), writable: true, enumerable: true, configurable: true });
          else object[key] = read();
        }
        return object;
      }
      case ARR: {
        const array = new Array(id);
        objects[count++] = array;
        for (let i = 0; i < id; i++) array[i] = read();
        return array;
      }
      case MISC: {
        if (word !== BIGINT) return word === TRUE ? true : word === FALSE ? false : word === NULL ? null : undefined;
        const text = words[at++];
        return bigints[text] ??= BigInt(strings[text]);
      }
      case REF: return objects[id];
      case NUM: return doubles[id];
      case COLL: {
        const size = word >> 4;
        if (word & 8) {
          const set = new Set();
          objects[count++] = set;
          for (let i = 0; i < size; i++) set.add(read());
          return set;
        }
        const map = new Map();
        objects[count++] = map;
        for (let i = 0; i < size; i++) { const key = read(); map.set(key, read()); }
        return map;
      }
    }
  };
  const value = read();
  if (at !== wordCount) throw new Error('序列化数据不完整');
  return value;
}
