import { expandSeq, fileMacroScope } from './preproc.js';
import { scanCalls } from './extract.js';

/** 头文件中的可调用宏作为可选入口；常量/包含保护不生成函数节点。 */
export function headerSymbols(parsed, resolveCallee, callableNames, headerMacros = new Map(), invocations = new Map(), skipCall = () => false) {
  const symbols = [];
  for (const p of parsed) {
    if (!p.isHeader) continue;
    const definitions = new Map([...p.macroChanges].filter(([, def]) => def));
    const context = fileMacroScope(p.profileScope || headerMacros, definitions);
    for (const m of definitions.values()) {
      const id = `header::${p.rel}::${m.name}`;
      const calls = invocations.get(id) || [];
      // 数值和表达式宏不会展开成单个函数名，寄存器头文件里绝大多数是这种。
      if (m.params === null && !calls.length && !/^[A-Za-z_$\u0080-\uffff]/.test(m.raw)) continue;
      let callable = m;
      let expanded = expandSeq(m.body, context);
      if (m.params === null && expanded.length === 1 && expanded[0].t === 'id') {
        const wrapper = context.get(expanded[0].v);
        if (wrapper?.params !== null && wrapper?.params !== undefined) {
          callable = wrapper;
          expanded = expandSeq(wrapper.body, context);
        }
      }
      let names = [];
      if (callable.params === null && expanded.length === 1 && expanded[0].t === 'id') {
        names = [expanded[0].v];
        if (!callableNames.has(names[0]) && !calls.length) continue;
      } else if (callable.params !== null) {
        const scanned = [];
        scanCalls(expanded, { macros: context, fnptr: new Map() }, scanned);
        names = [...new Set(scanned.filter(call => !skipCall(p.rel, call, callable.params)).map(call => call.callee)
          .filter(name => name && !callable.params.includes(name)))];
      }
      if ((!names.length && !calls.length) || names.includes(m.name)) continue;
      const targetIds = calls.length ? [...new Set(calls.map((e) => e.to))] : names.map((n) => resolveCallee(n, p.rel));
      if (calls.length) names = [...new Set(calls.map((e) => e.callee))];
      symbols.push({ id, name: m.name, file: p.rel,
        line: m.line, params: m.params || [], kind: 'fn', headerSymbol: true,
        targetNames: names, targetIds,
        macroParams: m.params, raw: m.raw, cond: m.cond });
    }
  }
  return symbols;
}
