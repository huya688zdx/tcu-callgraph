/**
 * 缩小画布后的函数名缩写（无 DOM 依赖）。
 *
 * 从尾部截断会把 Task_1ms / Task_10ms / Task_100ms 都变成「Task_1…」。这里的规则：
 *   1. 放得下就写全名；省不下括号就先去掉括号。
 *   2. 允许两行时在下划线或大小写交界处折行，仍是全名。
 *   3. 必须省略时省中间，保留开头和结尾：同一模块的函数开头相同，差别多在结尾。
 *   4. 缩写后撞名的一组逐个换写法，选只有自己对得上的那种；差别在中间时就取中间那一段。
 * 宽度一律用 em（字号的倍数），与缩放和字号无关，可以缓存。
 */
const DOTS = '…';

/** 折行位置：下划线之后优先，其次是小写 / 数字接大写。返回 [位置, 是否下划线]。 */
function breaks(name) {
  const out = [];
  for (let i = 1; i < name.length; i++) {
    if (name[i - 1] === '_' && name[i] !== '_') out.push([i, true]);
    else if (/[a-z0-9]/.test(name[i - 1]) && /[A-Z]/.test(name[i])) out.push([i, false]);
  }
  return out;
}

export function createNamer(charWidth) {
  const widths = new Map();
  const char = (c) => {
    let w = widths.get(c);
    if (w === undefined) widths.set(c, w = charWidth(c));
    return w;
  };
  const sums = new Map();
  /** 前缀宽度表：任意子串的宽度都是两次查表。 */
  const prefix = (name) => {
    let p = sums.get(name);
    if (p) return p;
    p = new Float64Array(name.length + 1);
    for (let i = 0; i < name.length; i++) p[i + 1] = p[i] + char(name[i]);
    sums.set(name, p);
    return p;
  };
  const textWidth = (text) => { let w = 0; for (const c of text) w += char(c); return w; };

  /** 省略中间。ratio 是留给开头的比例，0 = 只留结尾，1 = 只留开头。 */
  function middle(name, width, ratio) {
    const p = prefix(name), n = name.length, room = width - char(DOTS);
    let head = 0, tail = n;
    for (;;) {
      const headWidth = p[head], tailWidth = p[n] - p[tail];
      const wantHead = ratio > 0 && headWidth <= ratio * (headWidth + tailWidth) || ratio >= 1;
      const headFits = headWidth + tailWidth + p[head + 1] - p[head] <= room, tailFits = headWidth + tailWidth + p[tail] - p[tail - 1] <= room;
      if (tail - head <= 1) break;
      if (wantHead && headFits) head++;
      else if (!wantHead && tailFits) tail--;
      else if (ratio > 0 && ratio < 1 && headFits) head++;
      else if (ratio > 0 && ratio < 1 && tailFits) tail--;
      else break;
    }
    // 结尾从半个单词开始不好认：下一个词头就在两个字符内时让给它。
    if (ratio > 0 && ratio < 1) for (const step of [1, 2]) {
      const at = tail + step;
      if (n - at < 3) break;
      if (name[at - 1] === '_' || /[a-z0-9]/.test(name[at - 1]) && /[A-Z]/.test(name[at])) {
        if (!(name[tail - 1] === '_' || /[a-z0-9]/.test(name[tail - 1]) && /[A-Z]/.test(name[tail]))) tail = at;
        break;
      }
    }
    return name.slice(0, head) + DOTS + name.slice(tail);
  }

  /** 从 at 开始取一段，两侧按需加省略号。 */
  function windowAt(name, width, at) {
    const p = prefix(name), n = name.length, dots = char(DOTS);
    let from = Math.max(0, Math.min(at, n - 1)), to = from;
    const fits = (a, b) => p[b] - p[a] + (a > 0 ? dots : 0) + (b < n ? dots : 0) <= width;
    while (to < n && fits(from, to + 1)) to++;
    while (from > 0 && fits(from - 1, to)) from--;
    return (from > 0 ? DOTS : '') + name.slice(from, to) + (to < n ? DOTS : '');
  }

  function twoLines(name, width) {
    const p = prefix(name), total = p[name.length];
    let best = null, bestCost = Infinity;
    for (const [at, underscore] of breaks(name)) {
      const a = p[at], b = total - a;
      if (a > width || b > width) continue;
      const cost = Math.abs(a - b) + (underscore ? 0 : total * 0.35);
      if (cost < bestCost) { bestCost = cost; best = [name.slice(0, at), name.slice(at)]; }
    }
    return best;
  }

  /** 撞名时的备选写法，越靠前越好认：先换头尾比例，再从各个词头取一段，最后逐字符移动。 */
  function* choices(name, width) {
    for (const ratio of [0.3, 0.6, 0.75, 0, 1]) yield middle(name, width, ratio);
    const heads = breaks(name).map(([at]) => at);
    for (const at of heads) yield windowAt(name, width, at);
    for (let at = 0; at < name.length; at++) if (!heads.includes(at)) yield windowAt(name, width, at);
  }

  /** 这种写法还可能是哪个名称：头尾对得上（或中间那段出现过）就算对得上。 */
  function matches(label, name) {
    const parts = label.split(DOTS);
    if (parts.length === 3) return name.includes(parts[1]);
    if (parts.length === 1) return name === label;
    return name.startsWith(parts[0]) && name.endsWith(parts[1]);
  }

  /**
   * 同一写法对应几个名称时逐个换写法。只是互不相同还不够：「Nv…10ms」如果组里四个名称都符合，
   * 给其中一个用也认不出是谁，所以优先选组内只有自己符合的写法。
   */
  function separate(names, width, owner) {
    for (const name of names) {
      let best = null, least = Infinity;
      for (const label of choices(name, width.get(name))) {
        const holder = owner.get(label);
        if (holder !== undefined && holder !== name) continue;
        const others = names.reduce((n, other) => n + Number(other !== name && matches(label, other)), 0);
        if (others < least) { least = others; best = label; }
        if (!others) break;
      }
      if (best) owner.set(best, name);
      width.set(name, best);
    }
    return width;
  }

  /**
   * 给整张图的名称一次定好写法。
   * @param items [{ name, suffix, width, lines }]，width 为可用宽度（em），lines 为最多几行
   * @returns string[][] 每个名称的各行文字
   */
  function plan(items) {
    const out = new Array(items.length);
    const short = new Map(); // 名称+宽度 → { name, width, at: [下标] }
    items.forEach(({ name, suffix = '', width, lines = 1 }, i) => {
      const full = prefix(name)[name.length];
      if (full + (suffix ? textWidth(suffix) : 0) <= width) { out[i] = [name + suffix]; return; }
      if (full <= width) { out[i] = [name]; return; }
      const two = lines > 1 && twoLines(name, width);
      if (two) { out[i] = two; return; }
      const key = name + '\n' + width.toFixed(2);
      let entry = short.get(key);
      if (!entry) short.set(key, entry = { name, width, label: middle(name, width, 0.45), at: [] });
      entry.at.push(i);
    });
    const byLabel = new Map(), owner = new Map();
    for (const e of short.values()) { const list = byLabel.get(e.label); if (list) list.push(e); else byLabel.set(e.label, [e]); }
    const clashes = [];
    for (const [label, list] of byLabel) {
      const distinct = new Set(list.map((e) => e.name));
      // 撞过的写法谁都不再用（null 不等于任何名称）。
      owner.set(label, distinct.size > 1 ? null : list[0].name);
      if (distinct.size > 1) clashes.push([list, distinct]);
    }
    for (const [list, distinct] of clashes) {
      // 同名的框宽度可能不同，按最窄的定，写法才能一致；按名称排序，结果与画布上的先后无关。
      const width = new Map();
      for (const e of list) width.set(e.name, Math.min(width.get(e.name) ?? Infinity, e.width));
      const labels = separate([...distinct].sort(), width, owner);
      for (const e of list) e.label = labels.get(e.name) || e.label;
    }
    for (const { label, at } of short.values()) for (const i of at) out[i] = [label];
    return out;
  }

  return { plan, textWidth };
}
