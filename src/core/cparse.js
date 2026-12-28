/**
 * C 语法解析层（tree-sitter WASM）
 * 相比手写词法分析，这里能拿到真正的 AST：赋值左值、自增、取地址、结构体成员访问
 * 都能准确区分，是数据流分析（def-use）的基础。
 *
 * 依赖两个 wasm 文件（不参与编译，Electron 里可直接跑）：
 *   node_modules/web-tree-sitter/tree-sitter.wasm        运行时
 *   node_modules/tree-sitter-wasms/out/tree-sitter-c.wasm C 语法
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendMember } from './parsers/pointer-targets.js';
import { decodeSource } from './source-files.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const RUNTIME_CANDIDATES = [
  'node_modules/web-tree-sitter/tree-sitter.wasm',
  'node_modules/web-tree-sitter/lib/tree-sitter.wasm',
  'node_modules/web-tree-sitter/debug/tree-sitter.wasm',
];
const GRAMMAR = 'node_modules/tree-sitter-wasms/out/tree-sitter-c.wasm';

let parserPromise = null;

/** 懒加载解析器；wasm 缺失时抛出可读的错误，由接口层转成提示 */
export function getParser() {
  if (!parserPromise) {
    parserPromise = (async () => {
      const grammarPath = path.join(ROOT, GRAMMAR);
      if (!fs.existsSync(grammarPath)) {
        throw new Error(`缺少 C 语法文件 ${GRAMMAR}，请执行 npm install`);
      }
      const runtime = RUNTIME_CANDIDATES.map((p) => path.join(ROOT, p)).find((p) => fs.existsSync(p));
      if (!runtime) throw new Error('缺少 tree-sitter.wasm 运行时，请重新执行 npm install');

      const { Parser, Language } = await import('web-tree-sitter');
      await Parser.init({ locateFile: () => runtime });
      const lang = await Language.load(grammarPath);
      const p = new Parser();
      p.setLanguage(lang);
      return p;
    })();
  }
  return parserPromise;
}

/** 语法树归本次分析所有，由调用方在读取完成后释放。 */
export async function parseFile(abs, rel, src) {
  const text = src ?? decodeSource(fs.readFileSync(abs));
  const parser = await getParser();
  const tree = parser.parse(text);
  return { tree, root: tree.rootNode, src: text, rel };
}

// ---------------- AST 小工具 ----------------

const TYPE_NODES = new Set([
  'primitive_type',
  'type_identifier',
  'sized_type_specifier',
  'struct_specifier',
  'union_specifier',
  'enum_specifier',
  'type_qualifier',
  'storage_class_specifier',
  'attribute_specifier',
  'alignas_qualifier',
]);

const DECL_NODES = new Set([
  'identifier',
  'init_declarator',
  'pointer_declarator',
  'array_declarator',
  'function_declarator',
  'parenthesized_declarator',
  'attributed_declarator',
]);

/** 从声明符里取变量/函数名 */
export function declaratorName(n) {
  if (!n) return null;
  if (n.type === 'identifier' || n.type === 'type_identifier') return n.text;
  if (n.type === 'function_declarator') return declaratorName(n.childForFieldName('declarator'));
  if (n.type === 'init_declarator' || n.type === 'pointer_declarator' || n.type === 'array_declarator') {
    return declaratorName(n.childForFieldName('declarator') || n.namedChildren[0]);
  }
  if (n.type === 'parenthesized_declarator' || n.type === 'attributed_declarator') {
    return declaratorName(n.namedChildren[0]);
  }
  return null;
}

/** 只穿过文件作用域的预处理节点，不进入函数体或结构体。 */
function* fileDeclarations(root) {
  for (const node of root.namedChildren) {
    if (node.type.startsWith('preproc_')) yield* fileDeclarations(node);
    else yield node;
  }
}

/** 声明符是否为函数（原型/定义），用来把函数声明从变量里剔除 */
function isFunctionDeclarator(n) {
  if (!n) return false;
  if (n.type === 'function_declarator') return true;
  if (n.type === 'init_declarator' || n.type === 'pointer_declarator' || n.type === 'array_declarator') {
    return isFunctionDeclarator(n.childForFieldName('declarator') || n.namedChildren[0]);
  }
  if (n.type === 'parenthesized_declarator' || n.type === 'attributed_declarator') {
    return isFunctionDeclarator(n.namedChildren[0]);
  }
  return false;
}

/**
 * 文件作用域的变量定义
 * 能处理 typedef 出来的自定义类型、无初始化的声明、一行多个声明符、数组与指针
 */
export function collectGlobals(root, onInitializer) {
  const out = [];
  for (const node of fileDeclarations(root)) {
    if (node.type !== 'declaration') continue;
    const decls = node.namedChildren.filter((c) => DECL_NODES.has(c.type));
    if (!decls.length) continue;
    if (decls.some((d) => isFunctionDeclarator(d))) continue; // 函数原型

    const words = node.children.map((c) => c.text);
    const typeNode = node.childForFieldName('type');
    const typeText = [typeNode ? typeNode.text : '', ...words.filter((w) => w === 'volatile' || w === 'const')]
      .filter(Boolean)
      .join(' ');

    for (const d of decls) {
      const name = declaratorName(d);
      if (!name) continue;
      const decl = d.type === 'init_declarator' ? d.childForFieldName('declarator') : d;
      const def = {
        name,
        line: d.startPosition.row + 1,
        typeText: typeText || words[0] || '',
        isStatic: words.includes('static'),
        isExtern: words.includes('extern'),
        isConst: words.includes('const'),
        hasInit: d.type === 'init_declarator',
        isArray: decl?.type === 'array_declarator',
        isPointer: decl?.type === 'pointer_declarator',
      };
      out.push(def);
      if (def.hasInit && (def.isPointer || typeNode?.type === 'type_identifier')) {
        onInitializer?.(def, d.childForFieldName('value'));
      }
    }
  }
  return out;
}

/** 文件里所有函数定义：name -> function_definition 节点 */
export function collectFunctions(root) {
  const map = new Map();
  for (const node of fileDeclarations(root)) {
    if (node.type !== 'function_definition') continue;
    const name = declaratorName(node.childForFieldName('declarator'));
    if (name && !map.has(name)) map.set(name, node);
  }
  return map;
}

/** 完整定义文本供差分使用；每个声明符携带共用类型，避免一行多变量互相牵连。 */
export function collectDefinitions(root) {
  const definitions = [];
  const other = [];
  for (const node of fileDeclarations(root)) {
    if (node.type === 'function_definition') {
      definitions.push({ name: declaratorName(node.childForFieldName('declarator')), kind: 'fn', text: node.text });
    } else if (node.type === 'declaration') {
      const decls = node.namedChildren.filter((c) => DECL_NODES.has(c.type));
      if (decls.some(isFunctionDeclarator)) { other.push(node.text); continue; }
      const common = node.namedChildren.filter((c) => TYPE_NODES.has(c.type)).map((c) => c.text).join(' ');
      for (const d of decls) definitions.push({ name: declaratorName(d), kind: 'var', text: `${common} ${d.text}`,
        isStatic: node.children.some((c) => c.text === 'static'), isExtern: node.children.some((c) => c.text === 'extern') });
    } else if (['type_definition', 'struct_specifier', 'enum_specifier', 'union_specifier'].includes(node.type)) {
      other.push(node.text);
    }
  }
  return { definitions, other };
}

/** 参数位置与指针/数组属性，用于绑定调用处的实参。 */
export function collectParameters(fnNode, pointerTypes = new Set()) {
  let decl = fnNode.childForFieldName('declarator');
  while (decl && decl.type !== 'function_declarator') decl = decl.childForFieldName('declarator');
  return (decl?.childForFieldName('parameters')?.namedChildren || [])
    .filter((p) => p.type === 'parameter_declaration')
    .map((p) => {
      const d = p.childForFieldName('declarator');
      return { name: declaratorName(d), pointer: d?.type === 'pointer_declarator' || d?.type === 'array_declarator' ||
        pointerTypes.has(p.childForFieldName('type')?.text) };
    });
}

const unwrap = n => {
  while (n?.type === 'parenthesized_expression' || n?.type === 'cast_expression') n = n.namedChildren.at(-1);
  return n;
};
const argument = n => n.childForFieldName('argument');
const operator = n => n.childForFieldName('operator')?.text;

/** 分清「表达式访问的存储位置」与「指针值指向的位置」。地址传递时一起保留成员前缀。 */
export function pointerReferences(globals, localPointer = () => null, globalPointer = () => []) {
  function pointers(node) {
    const n = unwrap(node);
    if (!n) return [];
    if (n.type === 'pointer_expression' && operator(n) === '&') return refer(argument(n), false);
    if (n.type === 'binary_expression' && ['+', '-'].includes(operator(n))) {
      const left = pointers(n.childForFieldName('left')), right = pointers(n.childForFieldName('right'));
      // 数组或指针加减偏移量仍访问原对象。两个指针之差不是地址。
      return right.length ? (operator(n) === '+' && !left.length ? right : []) : left;
    }
    if (n.type === 'conditional_expression') {
      return [...pointers(n.childForFieldName('consequence')), ...pointers(n.childForFieldName('alternative'))];
    }
    if (n.type === 'identifier') {
      return localPointer(n.text) ?? globals(n.text).flatMap(d => d.isArray ? [{ id: d.id, field: '' }]
        : d.isPointer ? globalPointer(d.id) : []);
    }
    return [];
  }

  function refer(node, allowFallback = true) {
    const n = unwrap(node);
    if (!n) return [];
    if (n.type === 'identifier') return globals(n.text).map(d => ({ id: d.id, field: '' }));
    const field = n.type === 'field_expression';
    const subscript = n.type === 'subscript_expression';
    if (!field && !subscript && !(n.type === 'pointer_expression' && operator(n) === '*')) return [];
    const base = argument(n);
    const deref = subscript ? isPointer(base) : !field || operator(n) === '->';
    const targets = deref ? pointers(base) : [];
    // 未绑定的指针可展示原有的成员访问，但不把临时回退结果传播给别的函数。
    if (deref && !targets.length && !allowFallback) return [];
    const refs = targets.length ? targets : refer(base, allowFallback);
    const name = field && n.childForFieldName('field')?.text;
    return refs.map(t => ({ id: t.id, field: name ? appendMember(t.field, name) : t.field,
      indirect: deref || t.indirect }));
  }

  function isPointer(node) {
    const n = unwrap(node);
    if (n?.type !== 'identifier') return pointers(n).length > 0;
    return localPointer(n.text) != null || globals(n.text).some(d => d.isPointer);
  }
  return { pointers, refer, isPointer };
}

/** 收集函数内全局变量的读写。只给实际解引用处记目标访问，未解析的地址转义保守按读写处理。 */
export function collectAccesses(fnNode, resolve, {
  bindings = new Map(), resolveCall, pointerTypes = new Set(), globalPointer, assignGlobal, observeAccess,
} = {}) {
  const writes = new Map(), reads = new Map(), calls = [];
  let locals = new Map(); // 局部名 -> 指针绑定，非指针也要遮蔽全局同名变量
  const body = fnNode.childForFieldName('body');
  if (!body) return { writes, reads, locals, calls };

  for (const p of collectParameters(fnNode, pointerTypes)) {
    if (p.name) locals.set(p.name, p.pointer ? { targets: [...(bindings.get(p.name)?.values() || [])] } : null);
  }
  const globals = name => {
    if (locals.has(name)) return [];
    const defs = resolve(name);
    // 单独分析一个函数时也可以只传判断全局名的谓词。
    return Array.isArray(defs) ? defs : defs ? [{ id: name }] : [];
  };
  const { refer, pointers, isPointer } = pointerReferences(globals, name => locals.get(name)?.targets, globalPointer);
  const touch = (map, { id, field, indirect }, node) => {
    if (!map.has(id)) map.set(id, { lines: new Set(), fields: new Set(), whole: false, indirect: false });
    const rec = map.get(id);
    rec.lines.add(node.startPosition.row + 1);
    if (field) rec.fields.add(field);
    else rec.whole = true;
    if (indirect) rec.indirect = true;
  };

  // 取地址或转传本身不访问目标值。下标、条件和用于寻址的全局指针仍要记读。
  function visitAddress(n) {
    if (!n) return;
    if (n.type === 'conditional_expression') {
      visit(n.childForFieldName('condition'));
      visitAddress(n.childForFieldName('consequence'));
      visitAddress(n.childForFieldName('alternative'));
    } else if (n.type === 'parenthesized_expression' || n.type === 'cast_expression') {
      visitAddress(unwrap(n));
    } else if (n.type === 'pointer_expression' && operator(n) === '&') {
      addressing(argument(n));
    } else if (n.type === 'binary_expression' && ['+', '-'].includes(operator(n))) {
      visitAddress(n.childForFieldName('left'));
      visitAddress(n.childForFieldName('right'));
    } else if (n.type !== 'identifier' || !globals(n.text).some(d => d.isArray)) visit(n);
  }

  function addressing(node) {
    const n = unwrap(node);
    if (!n || n.type === 'identifier') return;
    const base = argument(n);
    if (n.type === 'subscript_expression') visit(n.childForFieldName('index'));
    if (n.type === 'pointer_expression' || operator(n) === '->' ||
        (n.type === 'subscript_expression' && isPointer(base))) visitAddress(base);
    else if (base) addressing(base);
    else visit(n);
  }

  function classify(node, mode) {
    for (const ref of refer(node)) {
      observeAccess?.(ref, node, mode);
      if (mode === 'escape') ref.indirect = true;
      if (mode !== 'read') touch(writes, ref, node);
      if (mode !== 'write') touch(reads, ref, node);
    }
    addressing(node);
  }

  function bind(name, value) {
    const local = locals.get(name);
    if (local) local.targets = pointers(value);
    else {
      const defs = globals(name).filter(d => d.isPointer);
      if (!defs.length) return false;
      const targets = pointers(value);
      for (const def of defs) assignGlobal?.(def.id, targets);
    }
    visitAddress(value);
    return true;
  }

  function visit(n, mode = 'read') {
    if (!n) return;
    switch (n.type) {
      case 'compound_statement':
      case 'for_statement': {
        // 嵌套块中的赋值更新外层指针，局部同名声明只遮蔽到块末。
        const outer = locals;
        locals = new Map(locals);
        for (const child of n.namedChildren) visit(child);
        locals = outer;
        return;
      }
      case 'if_statement': {
        visit(n.childForFieldName('condition'));
        // 两条分支从相同的入参开始，合并指针可能指向的对象，避免后一个分支抹掉前一个。
        const before = [...locals.values()].filter(Boolean).map(p => [p, p.targets]);
        visit(n.childForFieldName('consequence'));
        const then = before.map(([p]) => p.targets);
        for (const [p, targets] of before) p.targets = targets;
        visit(n.childForFieldName('alternative'));
        before.forEach(([p], i) => {
          if (then[i] === p.targets) return;
          const choices = new Map([...then[i], ...p.targets].map(t => [JSON.stringify([t.id, t.field]), t]));
          p.targets = [...choices.values()];
        });
        return;
      }
      case 'assignment_expression': {
        const left = n.childForFieldName('left'), right = n.childForFieldName('right');
        const plain = operator(n) === '=';
        visit(left, plain ? 'write' : 'rw');
        const lhs = unwrap(left);
        if (plain && lhs?.type === 'identifier' && bind(lhs.text, right)) return;
        visit(right);
        return;
      }
      case 'update_expression':
        visit(argument(n), 'rw');
        return;
      case 'pointer_expression':
        if (operator(n) === '&') classify(argument(n), 'escape');
        else classify(n, mode);
        return;
      case 'call_expression': {
        const args = n.childForFieldName('arguments');
        const callee = n.childForFieldName('function');
        const candidates = callee?.type === 'identifier' && !locals.has(callee.text) ? resolveCall?.(callee.text) || [] : [];
        for (const [i, a] of (args?.namedChildren || []).entries()) {
          const targets = pointers(a);
          const receivers = candidates.filter(target => target.params[i]?.pointer);
          if (receivers.length) {
            if (targets.length) for (const target of receivers) calls.push({ to: target.id, param: target.params[i].name, targets });
            visitAddress(a);
          } else if (!candidates.length && targets.length) {
            for (const ref of targets) {
              touch(reads, { ...ref, indirect: true }, a);
              touch(writes, { ...ref, indirect: true }, a);
            }
            visitAddress(a);
          } else visit(a);
        }
        visit(callee);
        return;
      }
      case 'field_expression':
      case 'subscript_expression':
      case 'identifier':
        classify(n, mode);
        return;
      case 'declaration': {
        const blockExtern = n.namedChildren.some(c => c.type === 'storage_class_specifier' && c.text === 'extern');
        const pointerType = pointerTypes.has(n.childForFieldName('type')?.text);
        for (const d of n.namedChildren.filter(c => DECL_NODES.has(c.type))) {
          const name = declaratorName(d);
          if (!name) continue;
          const decl = d.type === 'init_declarator' ? d.childForFieldName('declarator') : d;
          const pointer = decl?.type === 'pointer_declarator' || pointerType;
          if (blockExtern) locals.delete(name);
          else locals.set(name, pointer ? { targets: [] } : null);
          if (d.type !== 'init_declarator') continue;
          const value = d.childForFieldName('value');
          if (!pointer || !bind(name, value)) visit(value);
        }
        return;
      }
      default:
        for (const c of n.namedChildren) visit(c, mode);
    }
  }
  visit(body);
  return { writes, reads, locals, calls };
}
