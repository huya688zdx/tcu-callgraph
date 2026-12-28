import { t } from '../i18n.js';
import { h, put } from './ai-dom.js';

// 提交按时间从新到旧显示。取首尾之间的区间，将中间未勾选的部分并入基准。
export function pickedRange(commits, indices, worktree) {
  if (!indices.length) return worktree ? { baseRef: commits[0].sha, targetRef: 'WORKTREE', excludeCommits: [] } : null;
  const newest = worktree ? 0 : indices[0], oldest = indices.at(-1);
  return {
    baseRef: commits[oldest + 1]?.sha ?? ':empty',
    targetRef: worktree ? 'WORKTREE' : commits[newest].sha,
    excludeCommits: commits.slice(newest, oldest + 1).filter((_, i) => !indices.includes(newest + i)).map(c => c.sha),
  };
}

export function gitPicker(message, act) {
  const body = h('div.ai-git-body');
  const picker = h('details.ai-git-picker', null, h('summary', null, t('ai.git.pick')), body);
  picker.addEventListener('toggle', async () => {
    if (!picker.open || body.childNodes.length) return;
    put(body, t('ai.git.loading'));
    try {
      const repo = await act.gitStatus();
      if (!repo?.isRepo || !repo.recentCommits?.length) throw new Error(repo?.error || t('git.statusUnavailable'));
      showChoices(body, repo, message, act);
    } catch (err) { put(body, err.message); }
  });
  return picker;
}

function showChoices(body, repo, message, act) {
  const commits = repo.recentCommits;
  const dirty = !!repo.workingTree?.files?.length;
  const checkbox = (checked, onchange) => h('input', { type: 'checkbox', checked, onchange });
  const row = (input, ...text) => h('label', null, input, h('span', null, ...text));
  const button = (style, key, onclick) => h('button.' + style, { type: 'button', onclick }, t(key));
  // 未取到最后一条的父提交时，不能把浅克隆边界当作仓库起点。
  const choices = repo.historyComplete ? commits : commits.slice(0, -1);
  const boxes = choices.map((_, i) => checkbox(!dirty && i === 0, resetFiles));
  const worktree = checkbox(dirty, resetFiles);
  const filePane = h('div.ai-git-files', { 'aria-live': 'polite' });
  const preview = button('b.sml', 'ai.git.files', loadFiles);
  const draw = button('b.pri.sml', 'ai.git.draw', submit);
  const picked = () => boxes.flatMap((box, i) => box.checked ? [i] : []);
  const range = () => pickedRange(commits, picked(), worktree.checked);
  let version = 0, files;
  function resetFiles() {
    version++;
    files = undefined;
    put(filePane);
    preview.disabled = draw.disabled = !range();
  }
  async function loadFiles() {
    const request = ++version;
    preview.disabled = draw.disabled = true;
    put(filePane, t('ai.git.loading'));
    try {
      const result = await act.gitFiles(range());
      if (version !== request) return;
      if (!result.ok) throw new Error(result.error);
      if (!result.files.length) return void put(filePane, t('git.noChanges'));
      const count = h('span.mut');
      const inputs = result.files.map(() => checkbox(true, update));
      function update() {
        files = result.files.filter((_, i) => inputs[i].checked);
        put(count, t('ai.git.count', { n: files.length, total: inputs.length }));
        draw.disabled = !files.length;
      }
      function setAll(checked) {
        for (const input of inputs) input.checked = checked;
        update();
      }
      put(filePane, h('div.ai-git-actions', null, count, button('tx', 'ai.git.all', () => setAll(true)), button('tx', 'ai.git.none', () => setAll(false))),
        h('div.ai-git-list', { role: 'group', 'aria-label': t('ai.git.files') }, result.files.map((f, i) => row(inputs[i], f))));
      update();
    } catch (err) {
      if (version === request) put(filePane, err.message);
    } finally {
      if (version === request) preview.disabled = false;
    }
  }
  function submit() {
    const refs = range();
    if (draw.disabled || !refs) return;
    const ids = picked().map(i => commits[i].shortSha);
    if (worktree.checked) ids.unshift('WORKTREE');
    const label = t('ai.git.picked', { ids: ids.join(', ') }) +
      ' (' + refs.baseRef.slice(0, 10) + '..' + refs.targetRef.slice(0, 10) + ')' +
      (files ? ' · ' + files.slice(0, 5).join(', ') + (files.length > 5 ? ' … +' + (files.length - 5) : '') : '');
    act.gitPick(message, { ...refs, ...(files && { selectedFiles: files }) }, label);
  }
  put(body, h('div.mut', null, t('ai.git.hint')),
    h('div.ai-git-list.ai-git-commits', { role: 'group', 'aria-label': t('ai.git.commits') },
      dirty ? row(worktree, t('git.worktree')) : null,
      choices.map((c, i) => row(boxes[i], h('span.mono.mut', null, c.shortSha), ' ', c.subject))),
    filePane, h('div.ai-git-actions', null, preview, draw));
  resetFiles();
}
