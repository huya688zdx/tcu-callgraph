/**
 * 一次构建里有几份同名外部定义时，按有依据的规则取舍。内置与 Clang 两个引擎共用，结果一致。
 *
 * 依次看：测试与主机仿真、车型自带、强弱符号、只差一个代号的路径、目录远近。说明不了时全部留下：
 * 按内容多少或路径先后挑一份只是猜，另一份就再也走不到了。
 */
import path from 'node:path';
import { codeIn, isBackupFile } from './vehicle-names.js';
import { isHostSimFile, isTestFile } from './variants.js';

function sharedDirectoryDepth(directory, file) {
  const parts = file.split('/');
  let depth = 0;
  while (depth < directory.length && depth < parts.length - 1 && directory[depth] === parts[depth]) depth++;
  return depth;
}
const directoryOf = file => file.split('/').slice(0, -1);
/** 两个文件从哪一级开始分开，各在哪一边。 */
function divergence(a, b) {
  const x = a.split('/'), y = b.split('/');
  let depth = 0;
  while (depth < x.length - 1 && depth < y.length - 1 && x[depth] === y[depth]) depth++;
  return `${x.slice(0, depth + 1).join('/')}\0${y.slice(0, depth + 1).join('/')}`;
}

/** 路径每一段的写法和代号：cal/cal_363.c → [{ rest: 'cal' }, { rest: 'cal', code: '363' }]。 */
const shapeOf = file => file.replace(/\.[^./]*$/, '').split('/').map(name => codeIn(name) ?? { rest: name.toLowerCase(), code: '' });

/** 几份候选的路径只差一个代号（cal_363.c、cal_281.c）时，各自的代号；还有别的差别时为 null。 */
function tellingCodes(shapes) {
  const [first] = shapes, codes = shapes.map(() => null);
  if (shapes.some(shape => shape.length !== first.length)) return null;
  for (let i = 0; i < first.length; i++) {
    const parts = shapes.map(shape => shape[i]);
    if (parts.every(({ rest, code }) => rest === parts[0].rest && code === parts[0].code)) continue;
    if (parts.some(({ rest, code }) => rest !== parts[0].rest || !code) || new Set(parts.map(({ code }) => code)).size < parts.length) return null;
    for (const [n, { code }] of parts.entries()) {
      if (codes[n] !== null && codes[n] !== code) return null;
      codes[n] = code;
    }
  }
  return codes[0] === null ? null : codes;
}

/**
 * pick(名字, 候选, 调用者文件) 返回 { items, aside }：留下的候选；没有列出的另有几份、凭什么（by：weak 弱符号、code 代号、near 目录远近）。
 * scope(调用者文件) 是取舍用到的全部依据，相同时对同一组候选得到同样的结果，可以据此记住。
 * @param {object} space
 * @param {{callers:(name:string)=>Iterable<string>, crossed:(key:string)=>boolean}} usage
 *   callers 是写了对这个名字的调用的文件；crossed 说明分开的两个目录之间有没有一方调用只在另一方定义的函数，键见 crossings
 */
export function definitionPicker(space, usage) {
  const scopes = new Map(), shapes = new Map(), served = new Map();
  const shaped = (file) => {
    if (!shapes.has(file)) shapes.set(file, shapeOf(file));
    return shapes.get(file);
  };
  const scope = (file) => {
    if (!scopes.has(file)) scopes.set(file, [isTestFile(file), isHostSimFile(file), path.posix.dirname(file), shaped(file).at(-1).code].join('\0'));
    return scopes.get(file);
  };
  const nearest = (items, file) => {
    const directory = directoryOf(file), depths = items.map(item => sharedDirectoryDepth(directory, item.file)), top = Math.max(...depths);
    return items.filter((_, i) => depths[i] === top);
  };
  /** 不论从哪里调用这个名字，都不是最近的一份：全工程没有一处会走到它。 */
  const isServed = (name, items, item) => {
    const key = `${name}\0${items.map(({ file }) => file).join('\0')}`;
    if (!served.has(key)) {
      const found = new Set(), seen = new Set();
      for (const file of usage.callers(name)) {
        const directory = path.posix.dirname(file);
        if (seen.has(directory)) continue;
        seen.add(directory);
        for (const near of nearest(items, file)) found.add(near);
      }
      served.set(key, found);
    }
    return served.get(key).has(item);
  };
  const pick = (name, all, fromFile) => {
    let candidates = all, aside = null;
    const done = () => ({ items: candidates, aside });
    if (candidates.length === 1) return done();
    const keep = (kept, by) => {
      if (!kept.length || kept.length === candidates.length) return;
      if (by) aside = { by, count: candidates.length - kept.length + (aside?.count ?? 0) };
      candidates = kept;
    };
    if (isTestFile(fromFile)) {
      const directory = path.posix.dirname(fromFile), siblings = candidates.filter(item => path.posix.dirname(item.file) === directory);
      keep(siblings.length ? siblings : candidates.filter(item => isTestFile(item.file)));
    } else {
      keep(candidates.filter(item => !isTestFile(item.file)));
      if (!isHostSimFile(fromFile)) keep(candidates.filter(item => !isHostSimFile(item.file)));
    }
    // 整套备份里的代码先找备份自己的那一份，不去借用现在的车型。
    const spare = isBackupFile(fromFile);
    if (spare) keep(nearest(candidates, fromFile));
    if (!space.none) {
      const depth = Math.max(...candidates.map(item => space.size(item.file)));
      keep(candidates.filter(item => space.size(item.file) === depth));
    }
    keep(candidates.filter(item => !item.isWeak), 'weak');
    if (candidates.length > 1) {
      const codes = tellingCodes(candidates.map(item => shaped(item.file)));
      const own = codes && new Set(shaped(fromFile).map(({ code }) => code)), hits = own ? candidates.filter((_, i) => own.has(codes[i])) : [];
      if (hits.length === 1) keep(hits, 'code');
    }
    if (candidates.length > 1) {
      // 近的一份多半就是要的，但远近本身不是证据：另一份要另有自己的调用者，两边又互不调用，才说明是各成一套的两个程序。
      const near = new Set(nearest(candidates, fromFile)), pool = candidates;
      // 离得近的恰好是备份时更不能凭远近定。
      if (spare || ![...near].every(item => isBackupFile(item.file))) keep(pool.filter(item => near.has(item) || !isServed(name, pool, item) || usage.crossed(divergence(fromFile, item.file))), 'near');
    }
    return done();
  };
  return { pick, scope };
}

/** 哪些分开的目录之间互相调用：links 是 [调用者文件, 唯一定义所在的文件]。用到时才建立。 */
export function crossings(links) {
  let known;
  return (key) => {
    if (!known) {
      known = new Set();
      for (const [from, to] of links()) if (from !== to) {
        const at = divergence(from, to);
        known.add(at).add(at.split('\0').reverse().join('\0'));
      }
    }
    return known.has(key);
  };
}
