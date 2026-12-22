/**
 * C++ 成员函数以 Class::name 登记，调用处却只写 name()、this->name()、obj.name() 或 Base::name()。
 * 全工程函数名收齐后在这里补上所属类。只认确定的对应关系：多个类都有同名成员时通常是虚函数，
 * 保留为未解析的间接调用。
 */
export function bindMethodCalls(records) {
  const methods = new Map();
  const names = new Set();
  for (const { fn } of records) {
    names.add(fn.name);
    const cut = fn.name.lastIndexOf('::');
    if (cut < 0) continue;
    const short = fn.name.slice(cut + 2);
    if (!methods.has(short)) methods.set(short, new Set());
    methods.get(short).add(fn.name);
  }
  if (!methods.size) return;

  /** 从调用者所在的类逐层向外找，再退到全工程唯一的同名成员。 */
  const member = (owner, short, unique) => {
    for (let scope = owner; scope; scope = scope.slice(0, Math.max(0, scope.lastIndexOf('::')))) {
      if (names.has(`${scope}::${short}`)) return `${scope}::${short}`;
    }
    const all = methods.get(short);
    return unique && all?.size === 1 ? [...all][0] : null;
  };
  const target = (call, owner) => {
    if (!call.callee) return call.member && call.path.length === 1 ? member(call.receiver === 'this' ? owner : '', call.member, true) : null;
    const cut = call.callee.lastIndexOf('::');
    // 构造函数 Timer(10) 登记为 Timer::Timer。
    if (cut < 0) return member(owner, call.callee, Boolean(owner) && !names.has(call.callee)) ??
      (names.has(`${call.callee}::${call.callee}`) ? `${call.callee}::${call.callee}` : null);
    if (names.has(call.callee)) return null;
    // 调用处带命名空间或外层类的前缀，登记名里没有，或者反过来。
    const candidates = [...(methods.get(call.callee.slice(cut + 2)) || [])]
      .filter(name => call.callee.endsWith('::' + name) || name.endsWith('::' + call.callee));
    if (candidates.length === 1) return candidates[0];
    const free = call.callee.slice(cut + 2);
    return names.has(free) ? free : null;
  };
  for (const { fn, calls } of records) {
    const owner = fn.name.slice(0, Math.max(0, fn.name.lastIndexOf('::')));
    for (const call of calls) {
      const name = target(call, owner);
      if (!name) continue;
      if (!call.callee) Object.assign(call, { kind: call.macroChain?.length ? 'macro' : 'direct', receiver: undefined, member: undefined, path: undefined });
      call.callee = name;
    }
  }
}
