/** 布线用的合成画面：按固定种子生成模块、文件和函数，简单排成网格，并给出调用、变量读写和变更状态。同样的参数得到同样的画面。 */

/** 固定种子的随机数 */
export function random(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  next.pick = (list) => list[Math.floor(next() * list.length)];
  return next;
}

/**
 * count 个函数的画面。每个目录两个文件、每个文件四到八个函数上下排列，目录排成近似方形；
 * 文件内按调用链相连，模块之间有零散调用，另有一个被到处调用的公共库文件。
 */
export function routeScene(count, seed = 1) {
  const r = random(seed), nodes = [], groups = [], containers = [], edges = [], files = [];
  const columns = Math.max(1, Math.round(Math.sqrt(count / 12) * 1.2)), bottoms = new Array(columns).fill(24);
  for (let m = 0; nodes.length < count; m++) {
    const column = bottoms.indexOf(Math.min(...bottoms)), top = bottoms[column], left = 24 + column * 420, dir = m ? 'mod' + m : 'lib';
    let bottom = top;
    for (let f = 0; f < 2 && nodes.length < count; f++) {
      const id = `${dir}/${f ? 'ctrl' : 'main'}.c`, x = left + 10 + f * 196, y = top + 32, members = [];
      for (let k = r.int(4, 8); k > 0 && nodes.length < count; k--) {
        const node = { id: `${id}::f${members.length}`, name: 'f' + members.length, file: id, group: id, x: x + 10, y: y + 32 + members.length * 62, w: 150, h: 44 };
        members.push(node);
        nodes.push(node);
      }
      const box = { id, label: f ? 'ctrl.c' : 'main.c', x, y, w: 170, h: 32 + members.length * 62 - 8 };
      groups.push(box);
      files.push(members);
      bottom = Math.max(bottom, box.y + box.h + 10);
    }
    containers.push({ id: dir, label: dir, depth: 1, x: left, y: top, w: 386, h: bottom - top });
    bottoms[column] = bottom + 26;
  }
  const known = new Set(), call = (a, b, more) => {
    const key = a.id + '>' + b.id + (more?.kind || '');
    if (a === b || known.has(key)) return;
    known.add(key);
    edges.push({ from: a.id, to: b.id, kind: 'direct', line: edges.length + 1, ...more });
  };
  files.forEach((members, i) => {
    for (let k = 1; k < members.length; k++) call(members[r.int(0, k - 1)], members[k]);
    const library = files[i % 2], nearby = files[Math.min(files.length - 1, i + r.int(1, 4))];
    call(r.pick(members), r.pick(library));
    call(r.pick(members), r.pick(library));
    call(members[0], nearby[0]);
    call(r.pick(members), r.pick(nearby), r.pick([{ kind: 'var', via: '读' }, { change: 'added' }, {}]));
    if (i % 3 === 0) call(files[0][0], members[0]);
  });
  const width = 24 + columns * 420, height = Math.max(...bottoms);
  return { layoutDirection: 'RIGHT', nodes, groups, containers, edges, width, height };
}
