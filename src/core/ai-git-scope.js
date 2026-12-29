/** 只对要求画 Git 改动的交互提问。普通查询、已选范围及后续按车型拆图沿用原意。 */
const drawing = /画(?:一?下|图|出|到|进|在|成|(?=\s*[吧啊。！!，,]?\s*$))|上图|入图|组图|加入画布|加到画布|放到画布|キャンバスに|図に|描いて|\b(?:draw|plot|graph|visuali[sz]e|add to (?:the )?canvas)\b/iu;
const changes = /\bgit\b|提交|工作区|\bcommits?\b|コミット/iu;
const requestedPart = text => /(?:修改|变更|改动|改)(?:过|了)?的\s*([^，。！？、,;\n]{1,50}?)\s*(?:这(?:一)?个?|那(?:一)?个?)?(?:部分|模块|相关|功能)/u.exec(text)?.[1]?.trim();
const range = /(:empty|[a-zA-Z0-9_][\w/~^-]*(?:\.[\w/~^-]+)*)\s*\.\.\s*([a-zA-Z0-9_][\w/~^-]*(?:\.[\w/~^-]+)*)/u;

function explicitRange(text) {
  const pair = range.exec(text);
  if (pair) return { baseRef: pair[1], targetRef: pair[2] };
  const dirty = /未提交|工作区(?!干净|没有|为空)|未コミット|作業ツリー|\b(?:uncommitted|worktree|working tree)\b/iu.test(text) &&
    !/(?:不含|不包括|不包含|不加|排除|忽略|不要)\s*(?:未提交|工作区)|\b(?:excluding|without)\s+(?:uncommitted|worktree)/iu.test(text);
  const last = /(?:最近|最新|最后|上(?=一次)|近|直近|過去|last|latest|past)\s*(\d+|[一二两三四五六七八九十])?\s*(?:次|个|筆|件|の)?\s*(?:提交|コミット|commits?)/iu.exec(text);
  if (last) {
    const count = last[1] === '两' ? 2 : Number(last[1] || 1) || '一二三四五六七八九十'.indexOf(last[1]) + 1;
    if (Number.isSafeInteger(count) && count > 0) return { count, baseRef: 'HEAD~' + count, targetRef: dirty ? 'WORKTREE' : 'HEAD' };
  }
  if (dirty && !/已提交|含提交|committed changes|コミット済/iu.test(text.replace(/uncommitted/ig, ''))) {
    return { baseRef: 'HEAD', targetRef: 'WORKTREE' };
  }
  return null;
}

export function gitDrawIntent(prompt, history, tr) {
  const messages = Array.isArray(history) ? history : [];
  const previous = messages.at(-1);
  const answering = previous?.role === 'assistant' && (previous.gitRange === true || String(previous.content ?? previous.text).startsWith(tr('git.choose')));
  const original = answering ? messages.findLast(m => m?.role === 'user') : null;
  const request = original ? String(original.content ?? original.text) : prompt;
  const part = requestedPart(prompt) || (answering ? requestedPart(request) : undefined);
  if (!answering && (!drawing.test(prompt) || (!changes.test(prompt) && !part && !range.test(prompt)) ||
      /(?:不要|不用|别|无需)画|只读|只分析|しないで|\b(?:do not|don't)\b/iu.test(prompt))) return null;
  const { count, ...refs } = explicitRange(prompt) || {};
  if (!refs.baseRef && (answering || /刚才|沿用|指定.{0,12}区间|snapshotId|baseRef|targetRef|\bHEAD(?:[~^]\d*)?\b|\b[0-9a-f]{7,40}\b/iu.test(prompt))) return null;
  return { refs: refs.baseRef ? refs : null, part, count };
}

/** 选项直接带上比较端点，点击、自由输入及恢复会话走同一条路径。 */
export function gitRangeQuestion(repo, tr) {
  const commits = repo.recentCommits || [];
  const dirty = repo.workingTree?.files?.length || 0;
  const baseFor = i => commits[i + 1]?.shortSha ?? (repo.historyComplete ? ':empty' : null);
  if (!repo.isRepo || !commits.length) return null;
  const options = [];
  const add = (name, base, target, description) => options.push({ label: name + ' (' + base + '..' + target + ')', description });
  const head = commits[0].shortSha;
  if (dirty) add(tr('git.worktree'), 'HEAD', 'WORKTREE', tr('git.dirtyFiles', { n: dirty }));
  // 按第一父提交列出每个可选起点。基准是所选起点的前一个提交。
  for (let i = 0; i < Math.min(4, commits.length); i++) {
    const start = commits[i], base = baseFor(i);
    if (!base) break;
    add(tr('git.last', { n: i + 1 }), base, head, start.shortSha + '  ' + start.subject.slice(0, 90));
  }
  if (dirty && baseFor(0)) add(tr('git.both'), baseFor(0), 'WORKTREE', commits[0].subject.slice(0, 90));
  const question = [tr('git.choose'), ...(!dirty ? [tr('clean')] : []), tr('git.custom')].join('\n');
  return { question, options, allowCustom: true, gitRange: true };
}

// 文件路径、函数名、变量名统一忽略大小写和常见分隔符。语义近义词由模型结合工程命名补充。
const fold = text => String(text).normalize('NFKC').toLowerCase().replace(/[\s_./\\-]+/gu, '');
export function changeKeywords(input, part) {
  const names = Array.isArray(input) ? input : [];
  return [...new Set([part, ...names].filter(s => typeof s === 'string' && fold(s)).map(s => s.trim().slice(0, 80)))].slice(0, 12);
}

const normalizeFile = file => file.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');

/** 只限制哪些改动作为起点。空选不能解释为全部，未选择文件仍供调用和读写分析。 */
export function selectedGitFiles(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.length || raw.some(f => typeof f !== 'string' || !f.trim())) {
    throw new Error('selectedFiles 需要非空的工程相对文件路径数组');
  }
  return [...new Set(raw.map(normalizeFile))];
}

export function matchesChange(keywords, selectedFiles = []) {
  const files = new Set(selectedFiles);
  const terms = keywords.map(fold);
  return item => {
    if (files.size && ![item?.file, item?.oldFile].some(f => f && files.has(normalizeFile(f)))) return false;
    return !terms.length || [item?.name, item?.file, item?.oldFile].some(value => {
      if (!value) return false;
      const name = fold(value);
      return terms.some(term => name.includes(term));
    });
  };
}

/** 关键词用于找文件，随后在同一比较快照中按完整路径核对变更。只收录真实变更，不引入同名文件或未改邻居。 */
export function gitFileScope(comparison, keywords, selectedFiles) {
  const direct = matchesChange(keywords, selectedFiles);
  if (!keywords.length) return direct;
  const found = new Set();
  const include = item => {
    if (item.file) found.add(normalizeFile(item.file));
    if (item.oldFile) found.add(normalizeFile(item.oldFile));
  };
  for (const file of comparison.git?.changedFiles || []) if (direct(file)) include(file);
  for (const list of [comparison.model?.functions, comparison.model?.variables]) {
    for (const n of list || []) if ((n.detectedChange || n.change) !== 'existing' && direct(n)) include(n);
  }
  return item => [item?.file, item?.oldFile].some(path => path && found.has(normalizeFile(path)));
}
