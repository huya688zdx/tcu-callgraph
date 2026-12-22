/**
 * 助手获取车型信息的唯一入口。
 * 模型带有互斥目录索引（model._index.variants）时直接采用它的标签；没有时，
 * 同名定义按各自路径中唯一的目录名区分，例如 vehicle/Z144/… 与 vehicle/Z155/… 得到 Z144、Z155。
 */
const NONE = { none: true, dimensions: [], tag: () => '' };
const peerIndexes = new WeakMap();

export function variablesByName(model) {
  if (model._index.varsByName) return model._index.varsByName;
  // 变量表随分析结果整体替换，旧索引自动失效。
  const list = model.variables || [];
  if (!peerIndexes.has(list)) {
    const byName = new Map();
    for (const variable of list) byName.set(variable.name, [...(byName.get(variable.name) || []), variable]);
    peerIndexes.set(list, byName);
  }
  return peerIndexes.get(list);
}

/** 在一组同名定义里最能说明「是哪一个」的短标记。 */
export function distinguishingSegment(file, otherFiles) {
  const segments = file.split('/');
  const others = otherFiles.filter(other => other && other !== file).map(other => new Set(other.split('/')));
  if (!others.length) return '';
  const own = segments.slice(0, -1).find(segment => others.every(set => !set.has(segment)));
  if (own) return own;
  if (others.every(set => !set.has(segments.at(-1)))) return segments.at(-1);
  // 没有独有的目录时，给出从结尾数起能区分的最短路径。
  for (let n = 2; n < segments.length; n++) {
    const tail = segments.slice(-n).join('/');
    if (otherFiles.every(other => other === file || !('/' + other).endsWith('/' + tail))) return tail;
  }
  return file;
}

/** active 为当前选定的车型，形如 { 维度编号: 取值 }；未选定时传 null。 */
export function variantLens(model, active = null) {
  const space = model?._index?.variants ?? NONE;
  const cache = new Map();
  const peersOf = node => ((node.kind === 'var' ? variablesByName(model) : model._index.byName).get(node.name) || [])
    .filter(peer => peer.file && !peer.external && !peer.headerSymbol);
  return {
    labels: space.dimensions.flatMap(dimension => dimension.values),
    tagOf: node => (node?.file ? space.tag(node.file) : ''),
    /** 名字唯一时返回 null；否则给出短标记和同名定义的总数。 */
    distinguish(node) {
      if (!node?.file || !node.name || node.external) return null;
      if (cache.has(node.id)) return cache.get(node.id);
      const peers = peersOf(node), files = peers.map(peer => peer.file);
      const tag = space.tag(node.file);
      const result = peers.length < 2 ? null : {
        tag: tag && peers.some(peer => peer.id !== node.id && space.tag(peer.file) !== tag) ? tag : distinguishingSegment(node.file, files),
        count: peers.length,
      };
      cache.set(node.id, result);
      return result;
    },
    /** 各车型目录里常有同名文件，按同一规则给出标记。 */
    distinguishFile(file, files) {
      const base = '/' + file.split('/').pop();
      const twins = files.filter(other => ('/' + other).endsWith(base));
      return twins.length < 2 || !twins.includes(file) ? null : { tag: space.tag(file) || distinguishingSegment(file, twins), count: twins.length };
    },
    /** 重名候选中恰好一个属于当前车型时选它；选不出唯一一个就返回 null，由调用方询问用户。 */
    preferActive(nodes) {
      if (space.none || !active || !space.select) return null;
      const world = space.select(active);
      if (world === space.all) return null;
      const inside = nodes.filter(node => node.file && (space.mask(node.file) & world));
      return inside.length === 1 ? inside[0] : null;
    },
  };
}

const looseNames = new WeakMap();
const loosen = name => String(name).toLowerCase().replace(/[^a-z0-9\u0080-\uffff]/g, '');

/** 名字写错大小写、下划线或只写了一部分时，给出最接近的几个完整 ID。 */
export function nearMisses(model, name, limit = 3) {
  const key = loosen(String(name).split('::').pop());
  if (key.length < 3) return [];
  if (!looseNames.has(model._index)) {
    looseNames.set(model._index, [...model.functions, ...(model.variables || [])].map(node => [loosen(node.name), node]));
  }
  const scored = [];
  for (const [loose, node] of looseNames.get(model._index)) {
    const score = loose === key ? 3 : loose.startsWith(key) || (loose.length >= 6 && key.startsWith(loose)) ? 2 : loose.includes(key) ? 1 : 0;
    if (score) scored.push({ id: node.id, score, distance: Math.abs(loose.length - key.length) });
  }
  return scored.sort((a, b) => b.score - a.score || a.distance - b.distance || (a.id < b.id ? -1 : 1)).slice(0, limit).map(item => item.id);
}
