/** 一次构建里有几份同名外部定义时，按有依据的规则取舍。内置与 Clang 两个引擎共用，结果一致。 */
import path from 'node:path';
import { isHostSimFile, isTestFile } from './variants.js';

/** 路径里的编号：每个带数字的词和两位以上的数字，如 shift_363.c 的 363、VT3_363_FDC 的 vt3 和 363。 */
const pathNumbers = file => new Set(file.toLowerCase().split(/[^a-z0-9]+/)
  .flatMap(word => (/\d/.test(word) ? [word, ...word.match(/\d{2,}/g) || []] : [])));

function sharedDirectoryDepth(directory, file) {
  const parts = file.split('/');
  let depth = 0;
  while (depth < directory.length && depth < parts.length - 1 && directory[depth] === parts[depth]) depth++;
  return depth;
}

/**
 * pick(候选, 调用者文件) 返回留下的候选。依次看：测试与主机仿真、车型自带、路径里共有的编号、目录远近。
 * 这些都说明不了时全部留下：按内容多少或路径先后挑一份只是猜，另一份就再也走不到了。
 * scope(调用者文件) 是取舍用到的全部依据，相同时对同一组候选得到同样的结果，可以据此记住。
 */
export function definitionPicker(space) {
  const fileNumbers = new Map(), scopes = new Map();
  const numbersOf = (file) => {
    if (!fileNumbers.has(file)) fileNumbers.set(file, pathNumbers(file));
    return fileNumbers.get(file);
  };
  const scope = (file) => {
    if (!scopes.has(file)) scopes.set(file, [isTestFile(file), isHostSimFile(file), path.posix.dirname(file), ...numbersOf(file)].join('\0'));
    return scopes.get(file);
  };
  const pick = (candidates, fromFile) => {
    if (candidates.length === 1) return candidates;
    const prefer = (predicate) => {
      const preferred = candidates.filter(predicate);
      if (preferred.length) candidates = preferred;
    };
    const best = (score) => {
      if (candidates.length === 1) return;
      const scores = candidates.map(item => score(item.file)), top = Math.max(...scores);
      candidates = candidates.filter((_, i) => scores[i] === top);
    };
    if (isTestFile(fromFile)) {
      const directory = path.posix.dirname(fromFile);
      const siblings = candidates.filter(item => path.posix.dirname(item.file) === directory);
      if (siblings.length) candidates = siblings;
      else prefer(item => isTestFile(item.file));
    } else {
      prefer(item => !isTestFile(item.file));
      if (!isHostSimFile(fromFile)) prefer(item => !isHostSimFile(item.file));
    }
    if (!space.none) best(file => space.size(file));
    const own = [...numbersOf(fromFile)];
    if (own.length) best(file => own.filter(number => numbersOf(file).has(number)).length);
    best(file => sharedDirectoryDepth(fromFile.split('/').slice(0, -1), file));
    return candidates;
  };
  return { pick, scope };
}
