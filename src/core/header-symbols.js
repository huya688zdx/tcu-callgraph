import { expandSeq, fileMacroScope } from './preproc.js';
import { scanCalls } from './extract.js';

/** 头文件中的可调用宏作为可选入口；常量/包含保护不生成函数节点。 */
export function headerSymbols(parsed, resolveCallees, callableNames, headerMacros = new Map(), invocations = new Map(), skipCall = () => false) {
  const symbols = [];
  for (const p of parsed) {
    if (!p.isHeader) continue;
    const definitions = new Map([...p.macroChanges].filter(([, def]) => def));
    const shared = p.macroScopes ? null : [fileMacroScope(p.profileScope || headerMacros, definitions)];
    // 公共头文件里的包装宏在各车型下可能展开到不同函数，逐组取并集。
    const contextsOf = m => shared || p.macroScopes(m).map(base => fileMacroScope(base, definitions));
    const wrappedNames = (m, context) => {
      let callable = m;
      let expanded = expandSeq(m.body, context);
      if (m.params === null && expanded.length === 1 && expanded[0].t === 'id') {
        const wrapper = context.get(expanded[0].v);
        if (wrapper?.params !== null && wrapper?.params !== undefined) {
          callable = wrapper;
          expanded = expandSeq(wrapper.body, context);
        }
      }
      if (callable.params === null) return expanded.length === 1 && expanded[0].t === 'id' ? { alias: expanded[0].v } : { names: [] };
      const scanned = [];
      scanCalls(expanded, { macros: context, fnptr: new Map() }, scanned);
      return { names: scanned.filter(call => !skipCall(p.rel, call, callable.params)).map(call => call.callee)
        .filter(name => name && !callable.params.includes(name)) };
    };
    for (const m of definitions.values()) {
      const id = `header::${p.rel}::${m.name}`;
      const calls = invocations.get(id) || [];
      // 数值和表达式宏不会展开成单个函数名，寄存器头文件里绝大多数是这种。
      if (m.params === null && !calls.length && !/^[A-Za-z_$\u0080-\uffff]/.test(m.raw)) continue;
      const wrapped = contextsOf(m).map(context => wrappedNames(m, context))
        .filter(({ alias }) => alias === undefined || callableNames.has(alias) || calls.length);
      if (!wrapped.length) continue;
      let names = [...new Set(wrapped.flatMap(({ alias, names }) => (alias === undefined ? names : [alias])))];
      // 只有个别车型定义了里层的宏时，别的车型里它只剩一个名字，不是被调函数。
      if (p.macroScopes) names = names.filter(name => !headerMacros.has(name));
      if ((!names.length && !calls.length) || names.includes(m.name)) continue;
      const linked = calls.filter(e => !e.absent);
      const targetIds = [...new Set(linked.length ? linked.map((e) => e.to) : names.flatMap((n) => resolveCallees(n, p.rel)))];
      if (linked.length) names = [...new Set(linked.map((e) => e.callee))];
      symbols.push({ id, name: m.name, file: p.rel,
        line: m.line, params: m.params || [], kind: 'fn', headerSymbol: true,
        targetNames: names, targetIds,
        macroParams: m.params, raw: m.raw, cond: m.cond });
    }
  }
  return symbols;
}
