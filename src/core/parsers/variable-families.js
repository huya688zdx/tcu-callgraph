/**
 * 仅为显示折叠提供证据。行号集合会丢失同一行的分支和重复访问，不能用它判断整族等价。
 * 语法树释放后只留下可合并的原始变量 ID 列表，不改变数据流、变量定义或边。
 */
const numbered = /^([A-Za-z_]\w*?)(\d+)$/;
const branchTypes = new Set(['if_statement', 'conditional_expression', 'switch_statement',
  'while_statement', 'do_statement', 'for_statement']);
const barriers = new Set([...branchTypes, 'goto_statement', 'return_statement', 'continue_statement',
  'break_statement', 'labeled_statement', 'compound_statement', 'case_statement']);

function field(parent, child) {
  const index = parent.children.findIndex(c => c.id === child.id);
  return index < 0 ? null : parent.fieldNameForChild(index);
}

// 同一块中的连续普通语句共享路径。控制语句前后分段，避免提前 return 后的访问被视为必经。
function accessPath(node, blocks) {
  const path = [];
  for (let c = node, p = c.parent; p && p.type !== 'function_definition'; c = p, p = c.parent) {
    if (p.type === 'compound_statement') {
      let segments = blocks.get(p.id);
      if (!segments) {
        segments = new Map();
        let segment = 0;
        for (const child of p.namedChildren) {
          segments.set(child.id, segment);
          if (barriers.has(child.type)) segment++;
        }
        blocks.set(p.id, segments);
      }
      path.push([p.startIndex, segments.get(c.id)]);
    } else if (branchTypes.has(p.type) ||
        (p.type === 'binary_expression' && ['&&', '||'].includes(p.childForFieldName('operator')?.text))) {
      const role = field(p, c);
      if (!role) return null;
      path.push([p.type, p.startIndex, role]);
    } else if (p.type === 'case_statement' || p.type === 'call_expression') {
      path.push([p.type, p.startIndex]);
    } else if (p.type.startsWith('preproc_') || p.type === 'labeled_statement' || p.type === 'ERROR') {
      return null;
    }
  }
  return JSON.stringify(path);
}

function families(defs) {
  const groups = new Map();
  for (const d of defs) {
    const match = numbered.exec(d.name);
    if (!match) continue;
    const [, stem, suffix] = match;
    if (!groups.has(stem)) groups.set(stem, []);
    groups.get(stem).push({ d, number: Number(suffix), suffix });
  }
  const result = [];
  for (const group of groups.values()) {
    if (group.length < 2 || group.length > 600) continue;
    group.sort((a, b) => a.number - b.number);
    const first = group[0];
    if (group.some(({ d, number, suffix }, i) =>
      !Number.isSafeInteger(number) || number !== first.number + i ||
      suffix !== String(number).padStart(first.suffix.length, '0') ||
      d.file !== first.d.file || d.typeText !== first.d.typeText || d.isStatic !== first.d.isStatic ||
      !d.typeText || d.isExtern || d.isArray || d.isPointer || d.containsUnion || d.manual)) continue;
    result.push(group.map(item => item.d));
  }
  return result;
}

export function familyEvidence() {
  const counts = new Map(), uncertain = new Set();
  let groups = [], candidates;
  const observations = new Map();
  return {
    // 除声明外，每次出现都必须能对应到一次确定的直接访问。取址、遮蔽、未解析引用均不猜。
    source(uses, ambiguous) {
      if (!uses) return;
      for (const [name, count] of uses) {
        if (ambiguous || !Number.isFinite(count)) uncertain.add(name);
        else counts.set(name, (counts.get(name) || 0) + count);
      }
    },
    declaration(name) {
      if (counts.has(name)) counts.set(name, counts.get(name) - 1);
    },
    prepare(defs) {
      groups = families(defs).filter(group => group.every(d => !uncertain.has(d.name) && counts.get(d.name) > 0));
      candidates = new Map(groups.flat().map(d => [d.id, d.name]));
    },
    observe(fnId, nodes) {
      if (!candidates.size) return;
      // 指针传播可能触发同一函数的多轮分析，只认最终结果。
      observations.delete(fnId);
      let events, blocks;
      return (ref, node, mode) => {
        const name = candidates.get(ref.id);
        if (!name) return;
        if (nodes.length !== 1 || ref.field || ref.indirect || mode === 'escape' ||
            node.type !== 'identifier' || node.text !== name) {
          uncertain.add(name);
          return;
        }
        if (!events) {
          events = new Map();
          blocks = new Map();
          observations.set(fnId, events);
        }
        const path = accessPath(node, blocks);
        if (path == null) { uncertain.add(name); return; }
        if (!events.has(ref.id)) events.set(ref.id, []);
        events.get(ref.id).push([mode, path]);
      };
    },
    finish(index) {
      if (index.failedFiles) return [];
      const signature = d => {
        if (uncertain.has(d.name) || !index.byId.has(d.id)) return null;
        const fns = new Set([...(index.readers.get(d.id) || []), ...(index.writers.get(d.id) || [])]);
        const uses = [];
        let seen = 0;
        for (const fn of [...fns].sort()) {
          const events = observations.get(fn)?.get(d.id);
          const access = index.fnAccess.get(fn);
          if (!events?.length || access?.reads.get(d.id)?.indirect || access?.writes.get(d.id)?.indirect) return null;
          seen += events.length;
          uses.push([fn, events]);
        }
        return seen && seen === counts.get(d.name) ? JSON.stringify(uses) : null;
      };
      const result = [];
      for (const group of groups) {
        const first = signature(group[0]);
        if (first && group.slice(1).every(d => signature(d) === first)) result.push(group.map(d => d.id));
      }
      return result;
    },
  };
}
