/**
 * 已完成布局的缓存。撤销、书签和来回切换分组会用同样的输入再要一次布局，命中时直接还原。
 *
 * 键是影响布局的全部输入的指纹，包括节点和连线的先后、手工折线，以及增量布局所依据的旧画面。
 * 缓存只记布局写上去的字段，其余字段取自本次请求，所以改备注、换说明不会拿到旧值，
 * 命中与重新计算的结果逐字段相同。
 */
import { layoutElk } from './layout-elk.js';

/** 64 位指纹：两路 32 位乘加混合。字符串带长度，数字按 IEEE 754 位模式，字段之间不会串位。 */
class Fingerprint {
  constructor() { this.a = 0x9e3779b9; this.b = 0x85ebca6b; this.f64 = new Float64Array(1); this.u32 = new Uint32Array(this.f64.buffer); }
  mix(v) {
    this.a = Math.imul(this.a ^ v, 0x9e3779b1); this.b = Math.imul(this.b ^ v, 0x5f356495);
    this.a ^= this.a >>> 15; this.b ^= this.b >>> 13;
  }
  text(s) {
    let { a, b } = this;
    a = Math.imul(a ^ s.length, 0x85ebca77); b = Math.imul(b ^ s.length, 0xc2b2ae3d);
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 0x9e3779b1); b = Math.imul(b ^ c, 0x5f356495); }
    this.a = a ^ a >>> 15; this.b = b ^ b >>> 13;
  }
  /** 任意字段值；类型也参与，1 与 '1'、缺省与 null 各不相同。 */
  value(v) {
    switch (typeof v) {
      case 'string': this.mix(1); this.text(v); break;
      case 'number': this.f64[0] = v; this.mix(2); this.mix(this.u32[0]); this.mix(this.u32[1]); break;
      case 'boolean': this.mix(v ? 3 : 4); break;
      case 'object':
        if (v === null) this.mix(5);
        else if (Array.isArray(v)) { this.mix(6); this.mix(v.length); for (const x of v) this.value(x); }
        else { const keys = Object.keys(v).sort(); this.mix(7); this.mix(keys.length); for (const k of keys) { this.text(k); this.value(v[k]); } }
        break;
      default: this.mix(8);
    }
  }
  /** 一组字段值；大多数字段缺省，连续的缺省只记个数。 */
  list(values) {
    let gap = 16;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v === undefined) { gap++; continue; }
      this.mix(gap); gap = 16;
      if (typeof v === 'string') { this.mix(1); this.text(v); } else this.value(v);
    }
    this.mix(gap);
  }
  digest() { return `${(this.a >>> 0).toString(36)}-${(this.b >>> 0).toString(36)}`; }
}

/** 影响尺寸、分组和先后的节点字段。 */
const mixNode = (hash, { id, file, kind, name, label, targetNames, sub, w, h, taskEntry, isTaskEntry, taskPeriods, isIsr }) =>
  hash.list([id, file, kind, name, label, targetNames, sub, w, h, taskEntry, isTaskEntry, taskPeriods, isIsr]);

/** 影响线型、先后和路径的连线字段；两端用函数的序号代替标识，长长的路径只算一遍。 */
function mixEdges(hash, edges, at, routed) {
  hash.mix(edges.length);
  for (const { from, to, kind, line, via, change, color, label, labels, callNumbers, orderGroup, step, siteId, variants, ambiguous, absent, variantBasis, inferred, resolution, levelEvidence, levelBack, custom, fromSide, toSide, points } of edges) {
    const a = at.get(from), b = at.get(to);
    if (a === undefined || b === undefined) hash.list([from, to]); else { hash.mix(a + 16); hash.mix(b + 16); }
    hash.list([kind, line, via, change, color, label, labels, callNumbers, orderGroup, step, siteId, variants, ambiguous, absent, variantBasis, inferred, resolution, levelEvidence, levelBack, custom, fromSide, toSide]);
    if (routed || custom) hash.value(points);
  }
}

/** 布局输入的指纹。没有列出的字段只会原样带到结果里，不影响坐标和路径。 */
export function layoutKey(nodes, edges, { group = true, groupMode = 'file', rootLabel = '', anchors, previous = null } = {}) {
  const hash = new Fingerprint(), at = new Map();
  hash.value([group, groupMode, rootLabel, nodes.length, anchors?.length ? anchors : null]);
  nodes.forEach((n, i) => { mixNode(hash, n); at.set(n.id, i); });
  mixEdges(hash, edges, at, false);
  if (!previous) return hash.digest();
  const { layoutSlots, nodes: rects, edges: routes, ...rest } = previous, was = new Map();
  hash.value(rest);
  rects.forEach(({ id, file, group: box, x, y, w, h }, i) => { hash.list([id, file, box, x, y, w, h]); was.set(id, i); });
  mixEdges(hash, routes, was, true);
  hash.value(layoutSlots);
  return hash.digest();
}

/** 布局写到每个对象上的字段：与输入相同的不记。 */
function written(output, input) {
  const patch = {};
  for (const key of Object.keys(output)) if (!Object.is(output[key], input[key]) || !(key in input)) patch[key] = output[key];
  return patch;
}

const fresh = (patch) => patch.points ? { ...patch, points: patch.points.map(p => [p[0], p[1]]) } : patch;

export class LayoutCache {
  /** limit 是条数上限，weight 是全部条目里节点与连线总数的上限。 */
  constructor({ limit = 64, weight = 60_000 } = {}) {
    this.limit = limit; this.weight = weight; this.total = 0; this.entries = new Map(); this.hits = 0; this.misses = 0;
  }

  /** share 为真时折线直接共用，只适合马上序列化送走的场合。 */
  get(key, nodes, edges, share = false) {
    const entry = this.entries.get(key);
    if (!entry) { this.misses++; return null; }
    // 最近用过的移到末尾，淘汰从最久未用的开始。
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits++;
    const { nodes: order, edges: routes, groups, containers, ...rest } = entry.view;
    return { ...rest, groups: groups.map(g => ({ ...g })), containers: containers.map(c => ({ ...c })),
      nodes: order.map(([i, patch]) => ({ ...nodes[i], ...patch })),
      edges: routes.map(([i, patch]) => ({ ...edges[i], ...(share ? patch : fresh(patch)) })) };
  }

  set(key, nodes, edges, view) {
    const size = nodes.length + edges.length;
    if (size > this.weight) return;
    this.total -= this.entries.get(key)?.size || 0;
    const at = new Map(nodes.map((n, i) => [n.id, i])), kept = [];
    edges.forEach((e, i) => { if (at.has(e.from) && at.has(e.to)) kept.push(i); });
    const saved = { ...view, groups: view.groups.map(g => ({ ...g })), containers: view.containers.map(c => ({ ...c })),
      nodes: view.nodes.map(n => [at.get(n.id), written(n, nodes[at.get(n.id)])]),
      edges: view.edges.map((e, i) => [kept[i], fresh(written(e, edges[kept[i]]))]) };
    this.entries.set(key, { view: saved, size });
    this.total += size;
    for (const [old, entry] of this.entries) {
      if (this.entries.size <= this.limit && this.total <= this.weight) break;
      if (old === key) continue;
      this.entries.delete(old);
      this.total -= entry.size;
    }
  }
}

const shared = new LayoutCache();

/** 供布局线程调用：同样的输入直接返回上次的结果。share 见 LayoutCache.get。 */
export async function cachedLayout(nodes, edges, options = {}, { cache = shared, share = false } = {}) {
  const key = layoutKey(nodes, edges, options);
  const hit = cache.get(key, nodes, edges, share);
  if (hit) return hit;
  const view = await layoutElk(nodes, edges, options);
  cache.set(key, nodes, edges, view);
  return view;
}
