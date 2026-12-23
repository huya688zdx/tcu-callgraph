/**
 * 步骤版面 -> 画什么：文件框、第二行、框下的名字、线型、圆点（服务端 / 浏览器共享，无平台依赖）
 *
 * 结果只有数字、名字和路径，不含文案，可以随画面保存和发送。怎么画见 step-paint.js。
 */
import { fileNames, familiesOf, piecesOf } from './file-pieces.js';
import { lineLook } from './step-paint.js';

const digit = (i) => (i < 20 ? String.fromCodePoint(0x2460 + i) : `(${i + 1})`);
const lastPart = (name) => { const i = name.lastIndexOf('::'); return i < 0 ? [name, ''] : [name.slice(i + 2), name.slice(0, i)]; };
const each = (map) => (map instanceof Map ? [...map.values()] : map);
const gather = (list, key) => { const m = new Map(); for (const v of list) { const k = key(v); if (m.has(k)) m.get(k).push(v); else m.set(k, [v]); } return m; };

// ---------------- 画什么 ----------------

/**
 * state 的形状见 step-layout.js；用到 cols、nodes、lines、digits、tones、view 和 graph.at。
 * 返回 { columns, top, bottom, frames, boxes: { id: … }, lines: { key: … }, dots }。
 */
export function stepPicture(state) {
  const nodes = each(state.nodes), facts = state.graph?.at || new Map(), order = new Map([...state.digits || []].map((id, i) => [id, digit(i)]));
  const at = new Map(nodes.map((n) => [n.id, n])), lines = state.lines.filter((c) => !c.named && !c.lost);
  const names = fileNames(nodes.flatMap((n) => (n.file == null ? n.files || [] : [n.file]))), family = familiesOf(nodes.map((n) => n.file).filter((f) => f != null));
  const single = nodes.filter((n) => !n.kind), classes = new Map();
  for (const [file, own] of gather(single, (n) => n.file)) {
    const c = new Set(own.map((n) => lastPart(n.name)[1]));
    if (c.size === 1 && [...c][0]) classes.set(file, [...c][0]); // 整个文件都是这个类：写进标题，不再每个函数写一遍
  }
  const frames = piecesOf({ nodes: at, lines }).map((p) => {
    const { name, dir, twin } = names.get(p.path);
    return { ...p, name, dir, twin, family: family.get(p.path), ...(classes.has(p.path) && { cls: classes.get(p.path) }) };
  });

  const alike = gather(single, (n) => n.name), nearly = gather(single, (n) => lastPart(n.name)[0]), onMain = new Set(lines.filter((c) => c.main).flatMap((c) => [c.from, c.to]));
  const boxes = {};
  for (const n of nodes) {
    const names = n.names?.map((line) => line.map((q) => ({ to: q.to, text: q.text }))), common = { ...(names?.length && { names }), ...(onMain.has(n.id) && { main: true }) };
    if (n.kind) { boxes[n.id] = { ...common, fold: foldFacts(n, facts) }; continue; }
    const f = facts.get(n.id) || {}, [own, cls] = lastPart(n.name), mixed = new Set(nearly.get(own).map((m) => lastPart(m.name)[1])).size > 1, twins = alike.get(n.name).length;
    boxes[n.id] = { ...common, title: mixed && cls ? `${cls}::${own}` : own, ...(twins > 1 && { twins }),
      ...(n.entry && { entry: `${order.get(n.id) || ''} ${f.period || ''}`.trim() }), ...(f.unknown && { unknown: f.unknown }), ...(f.selfCall && { self: true }),
      ...((f.here > 1 || (f.here && f.all > f.here)) && { callers: [f.here, f.all > f.here ? f.all : 0] }),
      ...(!n.entry && f.entries?.length && { digits: f.entries.map((id) => order.get(id) || '').sort().join('') }),
      note: [classes.has(n.file) || mixed ? '' : cls, f.static ? 'static' : '', f.line ? `:${f.line}` : ''].filter(Boolean).join(' ') };
  }

  const tone = (net) => (state.tones instanceof Map ? state.tones.get(net) : state.tones?.[net]) ?? 0, looks = {};
  for (const c of lines) {
    const a = at.get(c.from), b = at.get(c.to), self = c.from === c.to;
    looks[c.key ?? `${c.from}\n${c.to}`] = { net: c.net, ...(c.main && { main: c.main }), ...((c.back || self) && { back: true }), ...(c.possible && { possible: true }),
      ...(c.net?.startsWith('bus:') && { tone: tone(c.net) }), ...(!c.back && !self && a.x + a.w > b.x && { against: true }) };
  }

  const first = state.cols[0]?.step ?? 0, top = Math.min(...nodes.map((n) => n.y)) - HEADROOM, bottom = Math.max(...nodes.map((n) => n.y + n.h + (n.tail || 0))) + 34;
  const deepest = state.view?.depth != null && nodes.some((n) => n.deep) ? state.view.depth + 1 : null;
  const columns = [...gather(state.cols, (c) => c.step)].map(([step, own]) => {
    const x = Math.min(...own.map((c) => c.x)) - 26, right = Math.max(...own.map((c) => c.x + c.w)) + 26;
    return { n: step - first, x, w: right - x, ...(step === first && { first: single.some((n) => n.entry) ? 'entry' : 'start' }), ...(step === deepest && { after: true }) };
  });
  return { columns, top, bottom, frames, boxes, lines: looks, dots: dotsOf(lines, looks) };
}
const HEADROOM = 24 + 26 + 30; // 文件标题、空隙、列标题

function foldFacts(n, facts) {
  const files = [...gather(n.members, (id) => facts.get(id)?.file)].map(([path, ids]) => [path?.slice(path.lastIndexOf('/') + 1) || '', ids.length]).sort((a, b) => b[1] - a[1]);
  const lead = lastPart(facts.get(n.members[0])?.name || '')[0], after = lastPart(facts.get(n.fold)?.name || '')[0];
  return { kind: n.kind, count: n.members.length, first: n.first ?? n.members.length, step: n.step, last: n.last ?? n.step, files, lead, after, ...(n.deep && { deep: true }) };
}

/** 自己调用自己的线：从右边出去绕一个小圈回来 */
export const loopPoints = (n) => { const r = n.x + n.w; return [[r, n.y + n.h - 8], [r + 8, n.y + n.h - 8], [r + 8, n.y + 9], [r, n.y + 9]]; };

/** 同一组线真正分开或汇合的地方。没有圆点的交叉只是交叉 */
export function dotsOf(lines, looks) {
  const dots = [];
  for (const own of gather(lines.filter((c) => c.net && c.points), (c) => c.net).values()) {
    if (own.length < 2) continue;
    const segments = own.flatMap((c) => c.points.slice(1).map((q, i) => [c.points[i], q])), seen = new Set();
    for (const c of own) for (const [x, y] of c.points.slice(1, -1)) {
      const key = `${Math.round(x * 2)} ${Math.round(y * 2)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ways = new Set();
      for (const [p, q] of segments) {
        const flat = Math.abs(p[1] - q[1]) < 0.5, k = flat ? 0 : 1, at = flat ? y : x, along = flat ? x : y;
        if (Math.abs(p[1 - k] - at) >= 0.6) continue;
        const lo = Math.min(p[k], q[k]), hi = Math.max(p[k], q[k]);
        if (lo < along - 1 && hi >= along - 0.6) ways.add(`${k}-`);
        if (hi > along + 1 && lo <= along + 0.6) ways.add(`${k}+`);
      }
      if (ways.size > 2) dots.push({ x, y, of: c.key ?? `${c.from}\n${c.to}` });
    }
  }
  return dots.map((d) => ({ x: d.x, y: d.y, ink: lineLook(looks[d.of]).ink }));
}

// ---------------- 接到画布的视图上 ----------------

/**
 * 把版面写进画布的视图：函数和线有了位置，文件框成为 groups（一个文件几个框，各有编号），画什么记在各对象的 step / piece 上。
 * 只写名字的调用没有折线，仍留在 edges 里：详情、关系和撤销都还认得它。marks 见 step-marks.js。
 */
export function stepView(view, state, { marks = [] } = {}) {
  const picture = stepPicture(state), at = state.nodes instanceof Map ? state.nodes : new Map(state.nodes.map((n) => [n.id, n]));
  const frameOf = new Map(picture.frames.flatMap((f) => f.ids.map((id) => [id, f.id]))), lines = new Map(state.lines.map((c) => [`${c.from}\n${c.to}`, c]));
  const place = (n) => { const { x, y, w, h } = at.get(n.id); return { ...n, x, y, w, h, group: frameOf.get(n.id) ?? null, step: picture.boxes[n.id] }; };
  const known = new Set(view.nodes.map((n) => n.id)), home = new Map([...at.values()].flatMap((n) => (n.members || []).map((id) => [id, n.id])));
  const folded = [...at.values()].filter((n) => n.kind && !known.has(n.id)).map((n) => ({ id: n.id, name: n.name, file: n.file || '', kind: 'fold', change: 'existing' }));
  const nodes = [...view.nodes.filter((n) => at.has(n.id)), ...folded].map(place), seen = new Set(), edges = [];
  for (const e of view.edges) {
    const from = home.get(e.from) ?? e.from, to = home.get(e.to) ?? e.to, c = lines.get(`${from}\n${to}`), moved = from !== e.from || to !== e.to;
    if (!c || (moved && (from === to || seen.has(c)))) continue; // 折叠框里面的调用，和通往它的同一条线
    if (moved) seen.add(c);
    const points = c.from === c.to ? loopPoints(at.get(c.from)) : c.points || [], look = picture.lines[c.key ?? `${from}\n${to}`];
    edges.push({ ...e, from, to, points: points.map((p) => [...p]), ...(look && { step: look }), ...(c.named && { named: true }) });
  }
  const xs = [...nodes, ...picture.columns.map((c) => ({ ...c, y: picture.top, h: picture.bottom - picture.top }))];
  return { ...view, nodes, edges, containers: [], groupMode: 'steps', layoutDirection: 'RIGHT',
    groups: picture.frames.map((f) => ({ id: f.id, path: f.path, label: f.name, depth: 1, x: f.x, y: f.y, w: f.w, h: f.h, piece: f })),
    width: Math.max(...xs.map((b) => b.x + b.w)), height: Math.max(...xs.map((b) => b.y + b.h)),
    steps: { columns: picture.columns, top: picture.top, bottom: picture.bottom, dots: picture.dots, marks: marks.map(({ kind, text, word, x, y, lead }) => ({ kind, x, y, ...(text != null && { text }), ...(word && { word }), ...(lead && { lead }) })) } };
}
