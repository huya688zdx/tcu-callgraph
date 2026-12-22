/**
 * 缩小画布后的函数名缩写（无 DOM 依赖）。
 *
 * 从尾部截断会把 Task_1ms / Task_10ms / Task_100ms 都变成「Task_1…」；省略中间则会切出「…5…」「…iftPoint」
 * 这种认不出、还随缩放变来变去的碎片。这里的规则：
 *   1. 放得下就写全名；省不下括号就先去掉括号；允许两行时在下划线或大小写交界处折行，仍是全名。
 *   2. 放不下时只写一段完整的词：从同一目录别的名称里都没有的那个词开始（1ms、10ms、Clutch）。目录名就写在
 *      外框上，不必在每个函数上重复；跨目录也要求不同的话，大图上几乎每个名称都得写全才分得开。
 *   3. 变宽时先向右、再向左逐词补上，次序只取决于名称，所以放大时已经写出的部分只增不减。
 *   4. 连这个词都放不下时留开头三个字符以上，前提是仍然只有自己对得上；数字从不切开。再放不下就不写。
 * 宽度一律用 em（字号的倍数），与缩放和字号无关，可以缓存。
 */
const DOTS = '…';

/** i 处是不是一个词的开头：下划线之后，小写 / 数字接大写，或连续大写的最后一个（ADCValue → ADC Value）。 */
function wordStart(name, i) {
  const a = name[i - 1], b = name[i];
  if (a === '_') return b !== '_';
  return /[A-Z]/.test(b) && (/[a-z0-9]/.test(a) || (/[A-Z]/.test(a) && /[a-z]/.test(name[i + 1] || '')));
}

/** 折行位置：下划线之后优先，其次是大小写交界。返回 [位置, 是否下划线]。 */
function breaks(name) {
  const out = [];
  for (let i = 1; i < name.length; i++) if (wordStart(name, i)) out.push([i, name[i - 1] === '_']);
  return out;
}

/** 各个词的开头位置。单个字母和纯数字自己不成词，与相邻的词并在一起。 */
function wordsOf(name) {
  const at = [0, ...breaks(name).map(([i]) => i)];
  const word = (i, starts) => name.slice(starts[i], starts[i + 1]).replace(/_+$/, '');
  const joined = at.filter((_, i) => i === 0 || !/^\d*$/.test(word(i, at)));
  return joined.filter((_, i) => i === 0 || word(i - 1, joined).length > 1);
}

function commonLength(a, b) {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return n;
}

export function createNamer(charWidth) {
  const widths = new Map();
  const char = (c) => {
    let w = widths.get(c);
    if (w === undefined) widths.set(c, w = charWidth(c));
    return w;
  };
  const textWidth = (text) => { let w = 0; for (const c of text) w += char(c); return w; };

  /** 单独一段文字（框标题、名牌）放不下时省略中间，开头和结尾都留着。 */
  function fit(text, width) {
    if (textWidth(text) <= width) return text;
    let room = width - char(DOTS), head = 0, tail = text.length;
    for (let left = 0, right = 0; head < tail;) {
      const fromHead = left <= 0.45 * (left + right), w = char(fromHead ? text[head] : text[tail - 1]);
      if (w > room) break;
      room -= w;
      if (fromHead) { left += w; head++; } else { right += w; tail--; }
    }
    // 结尾从半个词开始不好认：下一个词头就在两个字符内时让给它。
    if (!wordStart(text, tail)) for (const at of [tail + 1, tail + 2]) if (text.length - at >= 3 && wordStart(text, at)) { tail = at; break; }
    return text.slice(0, head) + DOTS + text.slice(tail);
  }

  function twoLines(name, width) {
    const total = textWidth(name);
    let best = null, bestCost = Infinity;
    for (const [at, underscore] of breaks(name)) {
      const a = textWidth(name.slice(0, at)), b = total - a;
      if (a > width || b > width) continue;
      const cost = Math.abs(a - b) + (underscore ? 0 : total * 0.35);
      if (cost < bestCost) { bestCost = cost; best = [name.slice(0, at), name.slice(at)]; }
    }
    return best;
  }

  /** 每个名称由短到长的写法 [{ text, width }]，后一个总是包含前一个写出的部分。 */
  function ladders(names) {
    const suffixes = [];
    for (const name of names) for (const at of wordsOf(name)) suffixes.push({ name, at, text: name.slice(at), shared: 0 });
    suffixes.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    // 排序后与别的名称最像的一定是相邻的：公共开头再多一个字符，就只有自己对得上。完全相同的永远分不开。
    const compare = (step) => {
      let near = null, last = null;
      for (let i = step > 0 ? 0 : suffixes.length - 1; i >= 0 && i < suffixes.length; i += step) {
        const s = suffixes[i];
        if (last && last.name !== s.name) near = last;
        // 同一个名称的两个词相邻时，还要和更前面那个别的名称比。
        if (near) s.shared = Math.max(s.shared, near.text === s.text ? Infinity : commonLength(s.text, near.text));
        last = s;
      }
    };
    compare(1);
    compare(-1);
    const starts = new Map();
    for (const s of suffixes) { const list = starts.get(s.name); if (list) list.push(s); else starts.set(s.name, [s]); }

    const out = new Map();
    for (const name of names) {
      const words = [...wordsOf(name), name.length];
      let core = null, least = Infinity;
      for (const { at, shared } of starts.get(name)) {
        if (shared === Infinity) continue;
        const end = words.find((w) => w >= Math.min(name.length, at + shared + 1)), text = name.slice(at, end);
        const cost = textWidth(text) + (text.length < 3 ? 3 : 0) + at * 0.01; // 一两个字母不好认
        if (cost < least) { least = cost; core = { at, end, unique: at + shared + 1 }; }
      }
      const steps = [];
      const add = (text, core = false) => { if (text !== steps.at(-1)?.text) steps.push({ text, width: textWidth(text), core }); };
      if (core) {
        let { at, end } = core;
        const bare = (to) => name.slice(at, to).replace(/_+$/, '');
        for (let to = Math.max(at + 3, core.unique); to < end; to++) if (!/\d/.test(name.slice(at, to))) add(bare(to) + DOTS);
        const cut = () => (at > 0 ? DOTS : '') + bare(end) + (end < name.length ? DOTS : '');
        add(bare(end), true);
        add(cut());
        while (end < name.length) { end = words[words.indexOf(end) + 1]; add(cut()); }
        while (at > 0) { at = words[words.indexOf(at) - 1]; add(cut()); }
      }
      add(name);
      out.set(name, steps);
    }
    return out;
  }

  /** 名称集合没变就一直复用，缩放和拖动时不必重新比较。 */
  let known = { key: null, scopes: new Map() };
  function laddersOf(items) {
    const key = items.map((item) => `${item.scope || ''}\n${item.name}`).join('\n');
    if (known.key === key) return known.scopes;
    const names = new Map();
    for (const { scope = '', name } of items) { const set = names.get(scope); if (set) set.add(name); else names.set(scope, new Set([name])); }
    known = { key, scopes: new Map([...names].map(([scope, set]) => [scope, ladders([...set].sort())])) };
    return known.scopes;
  }

  /**
   * 给整张图的名称一次定好写法。
   * @param items [{ name, scope, suffix, width, tight, lines }]，scope 相同的名称写法互不相同，width 为可用宽度（em），
   *   tight 为实在放不下时、只写那一个词可以挤占的宽度，lines 为最多几行
   * @returns string[][] 每个名称的各行文字；一段都写不下时为 ['']
   */
  function plan(items) {
    const scopes = laddersOf(items), owners = new Map();
    const out = items.map(({ name, scope = '', suffix = '', width, tight = width, lines = 1 }) => {
      const full = textWidth(name);
      if (full + textWidth(suffix) <= width) return [name + suffix];
      if (full <= width) return [name];
      const two = lines > 1 && twoLines(name, width);
      if (two) return two;
      let text = '';
      for (const step of scopes.get(scope).get(name)) if (step.width <= (step.core ? tight : width)) text = step.text;
      const key = scope + '\n' + text;
      owners.set(key, owners.has(key) && owners.get(key) !== name ? null : name);
      return [text];
    });
    // 同一目录里名称不同写法却相同的一律不写：认错比认不出更糟。
    return out.map((label, i) => (label.length === 1 && owners.get((items[i].scope || '') + '\n' + label[0]) === null ? [''] : label));
  }

  return { plan, fit, textWidth };
}
