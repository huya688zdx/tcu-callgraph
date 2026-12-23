/**
 * 回答里的一个名字指的是工程里的哪一处。
 *
 * 工程里同名的定义很多（每个车型一份），所以从不猜：完整编号就是那一个；只写了名字时，
 * 只有这一问的对象恰好都属于一个车型、而那个车型里也恰好有一个，才算确定，否则把候选全部给出。
 * 画布上有哪一个不作为依据。候选和能区分它们的标记由服务端给出，这里只问一次并记住。
 */

const PATH = '(?:[^\\s`:*?"<>|]+/)*[^\\s/`:*?"<>|]+\\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|inc|s|asm)';
const LINE = new RegExp(`^(${PATH})(?::L?|#L)(\\d+)(?:\\s*[-–~]\\s*L?(\\d+))?$`, 'i');
// 明确带有 :: 的文件编号可以包含空格，普通正文路径仍沿用较严格的判断。
const EXPLICIT = PATH.replaceAll('\\s', '\\r\\n');
const SYMBOL = new RegExp(`^(?:header::)?(${EXPLICIT})::(~?[\\w$]+(?:::~?[\\w$]+)*)(?:\\(\\s*\\))?$`, 'i');
const FILE = new RegExp(`^${PATH}$`, 'i');
const NAME = /^(~?[A-Za-z_]\w*(?:::~?\w+)*)(?:\(\s*\))?$/;

/** 模型常把目录写短，所以除了完整编号，也问一声这个名字有哪些定义。 */
const symbolRef = (id, name) => ({ type: 'symbol', keys: [id, name], id });

/** 文字是不是一处指代：源码行、完整编号、文件，或者只是一个名字。工程里有没有由名册判断，keys 是要去问的。 */
export function readRef(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 400) return null;
  let m = LINE.exec(value);
  if (m) return { type: 'line', keys: [m[1]], line: Number(m[2]), end: Number(m[3]) > Number(m[2]) ? Number(m[3]) : 0 };
  if ((m = SYMBOL.exec(value))) return symbolRef(value.replace(/\(\s*\)$/, ''), m[2]);
  if ((m = /^var::(?:.*::)?([^:]+)$/.exec(value))) return symbolRef(value, m[1]);
  if (FILE.test(value)) return { type: 'file', keys: [value] };
  if ((m = NAME.exec(value))) return { type: 'name', keys: [m[1]] };
  return null;
}

const within = (path, tag) => tag && `/${path}/`.includes(`/${tag}/`);
const pathOf = id => String(id).replace(/^(?:var|header)::/, '').split('::')[0];

/** scope 是这一问的对象（完整编号或路径）。能确定是哪一个时返回它，否则返回 null。 */
export function choose(list, scope = []) {
  if (list.length < 2) return list[0] || null;
  const tags = new Set();
  for (const id of scope) for (const item of list) if (item.id === id || within(pathOf(id), item.tag)) tags.add(item.tag);
  const inside = list.filter(item => tags.has(item.tag));
  return tags.size === 1 && inside.length === 1 ? inside[0] : null;
}

/**
 * 名册。ask(名字列表) 返回 { found: { 名字: { count, list } }, rest }，没有的名字不必列出。
 * rest(名字列表) 只在答案还不完整时给出：变量要等分析完才查得到，晚到的答案到了再补上。
 * find 的结果：undefined 还不知道，null 工程里没有，否则 { one, list, count }。
 */
export function createSymbolBook(ask, { patience = 600, now = () => performance.now() } = {}) {
  const entries = new Map(); // 名字 → { list, count }、null 或 { since } 正在问
  const listeners = new Set();
  let wanted = new Map(), queued = null, generation = 0; // wanted：名字 → 是不是现在就要用

  const known = (found, key) => (found[key]?.list?.length ? found[key] : null);
  const tell = (keys) => { for (const listener of listeners) listener(new Set(keys)); };

  async function flush() {
    const asked = wanted, keys = [...asked.keys()], mine = generation;
    wanted = new Map();
    queued = null;
    const answer = await Promise.resolve().then(() => ask(keys)).catch(() => null);
    if (mine !== generation) return;
    // 没问成的不记成「没有」，下次用到时再问。
    if (!answer) { for (const key of keys) entries.delete(key); return; }
    const open = [];
    for (const key of keys) {
      const entry = known(answer.found, key), unsure = !entry && answer.rest;
      // 只是先打听的名字不为它启动分析，真的用到时再问。
      if (unsure && !asked.get(key)) entries.delete(key); else entries.set(key, entry);
      if (unsure && asked.get(key)) open.push(key);
    }
    tell(keys);
    if (!open.length) return;
    void Promise.resolve(answer.rest(open)).then((found) => {
      const late = mine === generation ? open.filter(key => known(found, key)) : [];
      for (const key of late) entries.set(key, found[key]);
      if (late.length) tell(late);
    }).catch(() => {});
  }

  const book = {
    /** 还没问过的名字放进同一批去问。ahead：现在还用不到，只是提前打听。 */
    want(keys, { ahead = false } = {}) {
      for (const key of keys) {
        if (!entries.has(key)) entries.set(key, { since: now() });
        else if (!wanted.has(key)) continue;
        wanted.set(key, !ahead || wanted.get(key) === true);
      }
      if (wanted.size && !queued) queued = Promise.resolve().then(flush);
      return queued;
    },
    /** 还值得再等等吗。等得太久的先当作没有，答案到了再改。 */
    waiting: ref => ref.keys.some(key => entries.get(key)?.since !== undefined && now() - entries.get(key).since < patience),
    find(ref, scope) {
      const result = (list, count = 0) => ({ one: choose(list, scope), list, count: Math.max(count, list.length) });
      const [entry, others] = ref.keys.map(key => entries.get(key));
      if (entry?.list) return result(entry.list, entry.count);
      if (entry !== null) return undefined;
      if (ref.type !== 'symbol') return null;
      // 编号本身没有，再看是不是目录写短了。
      if (!others?.list) return others === null ? null : undefined;
      const list = others.list.filter(item => item.id === `var::${ref.id}` || item.id.endsWith('/' + ref.id));
      return list.length ? result(list) : null;
    },
    onAnswer(listener) { listeners.add(listener); },
    clear() {
      generation++;
      entries.clear();
      wanted = new Map();
      queued = null;
    },
  };
  return book;
}
