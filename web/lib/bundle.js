/**
 * 把一个入口模块真正用到的代码收成一段脚本，供单文件导出使用。
 *
 * 离线查看器和应用共用同一套绘制模块，但只用到其中一部分。这里按顶层声明取舍：从入口出发，
 * 只带上被引用到的函数和常量，去掉注释和缩进，再按依赖次序接成一段普通模块脚本。
 * 判断宁可多留：名字在任何地方出现过都算引用，局部变量重名最多多带几行，不会少带。
 * 模块里没有任何声明被用到时，它的顶层语句（事件监听等）也不带。
 */

const WORD = /[\p{ID_Continue}$\u200c\u200d]/u, NUMBER = /(?:0[xob][\da-f_]+|(?:\d[\d_]*)?\.?\d[\d_]*(?:e[+-]?\d+)?)n?/iy;
/** 这些词之后的斜杠是正则，不是除号。 */
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'in', 'of', 'do', 'else', 'void', 'delete', 'throw', 'new', 'await', 'yield']);

/** 切成记号：{ type: id | text | regex | number | punct, text, gap（前面有空白）, line（前面有换行） }。模板字符串里的表达式照常切开。 */
export function tokenize(source) {
  const tokens = [], templates = [];
  let i = 0, gap = false, line = false;
  const push = (type, end) => { tokens.push({ type, text: source.slice(i, end), gap, line }); i = end; gap = line = false; };
  const template = () => { // i 指向开头的 ` 或表达式结尾的 }
    let j = i + 1;
    while (source[j] !== '`' && !(source[j] === '$' && source[j + 1] === '{')) j += source[j] === '\\' ? 2 : 1;
    if (source[j] === '$') { templates.push(0); push('text', j + 2); } else push('text', j + 1);
  };
  while (i < source.length) {
    const c = source[i], next = source[i + 1], last = tokens.at(-1);
    if (/\s/.test(c)) { gap = true; line ||= c === '\n'; i++; continue; }
    if (c === '/' && next === '/') { while (i < source.length && source[i] !== '\n') i++; continue; }
    if (c === '/' && next === '*') { const end = source.indexOf('*/', i) + 2; gap = true; line ||= source.slice(i, end).includes('\n'); i = end; continue; }
    if (c === '\'' || c === '"') { let j = i + 1; while (source[j] !== c) j += source[j] === '\\' ? 2 : 1; push('text', j + 1); continue; }
    if (c === '`') { template(); continue; }
    if (/\d/.test(c) || (c === '.' && /\d/.test(next))) { NUMBER.lastIndex = i; push('number', i + NUMBER.exec(source)[0].length); continue; }
    if (WORD.test(c)) { let j = i + 1; while (j < source.length && WORD.test(source[j])) j++; push('id', j); continue; }
    if (c === '/' && (!last || (last.type === 'punct' ? !/^[)\]}]$/.test(last.text) : last.type === 'id' ? BEFORE_REGEX.has(last.text) : last.text.endsWith('${')))) {
      let j = i + 1, group = false;
      for (; source[j] !== '/' || group; j++) { if (source[j] === '\\') j++; else if (source[j] === '[') group = true; else if (source[j] === ']') group = false; }
      for (j++; /[a-z]/.test(source[j]);) j++;
      push('regex', j);
      continue;
    }
    if (c === '{' && templates.length) templates[templates.length - 1]++;
    else if (c === '}' && templates.length && !templates[templates.length - 1]--) { templates.pop(); template(); continue; }
    push('punct', i + (source.startsWith('...', i) ? 3 : ['=>', '?.', '++', '--'].includes(c + next) && !(c === '?' && /\d/.test(source[i + 2])) ? 2 : 1));
  }
  return tokens;
}

/** 记号拼回代码：只在会粘连的地方留空格，只在语句可能靠换行分隔的地方留换行。 */
export function printTokens(tokens) {
  let out = '', last = null;
  const wordy = (t) => t.type === 'id' || t.type === 'number' || t.type === 'regex';
  for (const t of tokens) {
    if (last) {
      if (t.line && !/[{(,;[]$/.test(last.text) && !/^[)\]}]/.test(t.text)) out += '\n';
      else if (t.gap && ((wordy(last) && wordy(t)) || (/[+\-/]$/.test(last.text) && /^[+\-/]/.test(t.text)))) out += ' ';
    }
    out += t.text;
    last = t;
  }
  return out;
}

const opens = (t) => t.type === 'punct' ? /^[([{]$/.test(t.text) : t.type === 'text' && t.text.endsWith('${') && !t.text.startsWith('}');
const closes = (t) => t.type === 'punct' ? /^[)\]}]$/.test(t.text) : t.type === 'text' && t.text.startsWith('}') && !t.text.endsWith('${');

/** 顶层语句。声明带上它定义的名字，其余语句（监听、初始化）names 为空。 */
function statements(tokens) {
  const list = [];
  for (let i = 0; i < tokens.length;) {
    const start = i, first = tokens[i].text === 'export' ? i + 1 : i, word = tokens[first].text;
    const declares = /^(?:function|class|async)$/.test(word), block = declares || /^(?:if|for|while|try|\{)$/.test(word) && first === start;
    let depth = 0;
    for (; i < tokens.length; i++) {
      const t = tokens[i];
      if (opens(t)) depth++;
      else if (closes(t) && !--depth && block && t.text === '}' && !/^(?:else|catch|finally)$/.test(tokens[i + 1]?.text)) { i++; break; }
      else if (!depth && t.text === ';') { i++; break; }
    }
    const own = tokens.slice(start, i), names = [];
    if (declares) names.push(own.find((t, at) => at > first - start && t.type === 'id' && t.text !== 'function').text);
    else if (/^(?:const|let|var)$/.test(word)) {
      let level = 0, head = true;
      for (const t of own.slice(first - start + 1)) {
        if (opens(t)) level++;
        else if (closes(t)) level--;
        else if (!level && t.text === '=') head = false;
        else if (!level && t.text === ',') head = true;
        else if (head && t.type === 'id') names.push(t.text);
      }
    }
    list.push({ kind: word === '{' && first > start ? 'exports' : word, exported: first > start, names, tokens: own });
  }
  return list;
}

/** 语句里提到的名字：成员访问和对象的键不算。 */
function references(tokens) {
  const found = new Set();
  tokens.forEach((t, i) => {
    if (t.type !== 'id' || /^(?:\.|\?\.|#)$/.test(tokens[i - 1]?.text)) return;
    if (tokens[i + 1]?.text === ':' && /^[{,]$/.test(tokens[i - 1]?.text)) return;
    found.add(t.text);
  });
  return found;
}

/** `{ a, b as c }` → [[a, a], [b, c]] */
const renames = (tokens) => {
  const words = tokens.slice(tokens.findIndex((t) => t.text === '{') + 1, tokens.findIndex((t) => t.text === '}'));
  const pairs = [];
  for (let i = 0; i < words.length; i++) if (words[i].type === 'id') {
    const named = words[i + 1]?.text === 'as';
    pairs.push([words[i].text, words[named ? i + 2 : i].text]);
    if (named) i += 2;
  }
  return pairs;
};

function parseModule(url, source) {
  const module = { url, imports: new Map(), exports: new Map(), owner: new Map(), list: [] };
  for (const s of statements(tokenize(source))) {
    const from = s.tokens.findLast((t) => t.type === 'text')?.text.slice(1, -1);
    if (s.kind === 'import') {
      if (s.tokens[1].type === 'text') continue; // 只为副作用的导入由入口自己负责
      for (const [name, local] of renames(s.tokens)) module.imports.set(local, { url: new URL(from, 'file://' + url).pathname, name });
    } else if (s.kind === 'exports') {
      for (const [local, name] of renames(s.tokens)) module.exports.set(name, local);
    } else {
      s.refs = references(s.tokens);
      s.index = module.list.push(s) - 1;
      for (const name of s.names) { module.owner.set(name, s); if (s.exported) module.exports.set(name, name); }
    }
  }
  return module;
}

/**
 * read(url) 返回模块源码。返回一段可直接放进 <script type="module"> 的代码。
 * 各模块包在自己的块里，重名互不影响；互相依赖和导出后再改写的变量在这里不支持，遇到就报错。
 */
export async function bundle(entry, read) {
  const modules = new Map();
  async function load(url) {
    if (modules.has(url)) return;
    modules.set(url, null);
    const module = parseModule(url, await read(url));
    modules.set(url, module);
    await Promise.all([...module.imports.values()].map((item) => load(item.url)));
  }
  await load(entry);

  const used = new Map(); // 模块 → { kept: Set(语句), imports: Map(本地名 → 来源), exports: Set }
  const take = (module) => {
    let use = used.get(module);
    if (!use) {
      used.set(module, use = { kept: new Set(), imports: new Map(), exports: new Set() });
      for (const s of module.list) if (!s.names.length || module.url === entry) keep(module, s);
    }
    return use;
  };
  const keep = (module, statement) => {
    const use = take(module);
    if (use.kept.has(statement)) return;
    use.kept.add(statement);
    for (const name of statement.refs) need(module, name);
  };
  const need = (module, name) => {
    const own = module.owner.get(name), item = !own && module.imports.get(name);
    if (own) keep(module, own);
    else if (item && !take(module).imports.has(name)) {
      take(module).imports.set(name, item);
      const source = modules.get(item.url), local = source.exports.get(item.name);
      if (!local) throw new Error(`${item.url} 没有导出 ${item.name}`);
      if (source.owner.get(local)?.kind === 'let') throw new Error(`${item.url} 导出了可变的 ${local}`);
      take(source).exports.add(item.name);
      need(source, local);
    }
  };
  take(modules.get(entry));

  const order = [], state = new Map();
  const visit = (module) => {
    if (state.get(module) === 'open') throw new Error(`模块互相依赖：${module.url}`);
    if (state.has(module)) return;
    state.set(module, 'open');
    for (const { url } of used.get(module).imports.values()) visit(modules.get(url));
    state.set(module, order.push(module) - 1);
  };
  visit(modules.get(entry));

  const parts = order.map((module, at) => {
    const { kept, imports, exports } = used.get(module), sources = new Map();
    for (const [local, { url, name }] of imports) {
      const from = state.get(modules.get(url));
      sources.set(from, [...sources.get(from) || [], name === local ? name : `${name}:${local}`]);
    }
    const head = [...sources].map(([from, names]) => `const {${names}}=$m[${from}];`);
    const body = module.list.filter((s) => kept.has(s)).map((s) => printTokens(s.exported ? s.tokens.slice(1) : s.tokens));
    const tail = [...exports].map((name) => { const local = module.exports.get(name); return name === local ? name : `${name}:${local}`; });
    const text = [...head, ...body].join('\n');
    return module.url === entry ? text : `{${text}\n$m[${at}]={${tail}}}`;
  });
  return `const $m=[];\n${parts.join('\n')}`;
}

/** 代码里出现过的全部字符串常量（用来挑出需要带走的词条）。 */
export const stringsIn = (code) => new Set(tokenize(code).filter((t) => t.type === 'text' && t.text[0] !== '}').map((t) => t.text.slice(1, -1)));
