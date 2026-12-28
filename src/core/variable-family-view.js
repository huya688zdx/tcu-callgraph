// 投影前再核对本图。只要少一个成员、一条边或有独立标注，就不允许用其中一个代表整组。
export function visibleVariableFamilies(view, index = view) {
  if (view.comparison || view.truncated || index?.failedFiles || !index?.variableFamilies?.length) return [];
  const nodes = new Map(view.nodes.map(n => [n.id, n]));
  const links = new Map();
  for (const e of view.edges) {
    for (const id of [e.from, e.to]) {
      if (nodes.get(id)?.kind !== 'var') continue;
      if (!links.has(id)) links.set(id, []);
      links.get(id).push(e);
    }
  }
  function signature(id) {
    const node = nodes.get(id), edges = links.get(id);
    if (node?.kind !== 'var' || (index.byId && node.name !== index.byId.get(id)?.name) || !/\d$/.test(node.name) || !edges?.length || node.manual || node.note || node.tag ||
        edges.some(e => e.to !== id || e.kind !== 'var' || e.manual || e.ambiguous || e.label || e.labels?.length)) return null;
    return JSON.stringify([node.change, node.color, node.skipChangeColor, node.typeText, node.file,
      edges.map(e => JSON.stringify([e.from, e.via, e.change, e.skipChangeColor])).sort()]);
  }
  return index.variableFamilies.filter(ids => {
    const first = signature(ids[0]);
    return first && ids.slice(1).every(id => signature(id) === first);
  });
}
