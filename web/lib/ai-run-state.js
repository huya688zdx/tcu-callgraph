/**
 * 顶栏上的「正在回答」：在做什么、用了多久。回答属于提问时的那个对话，看着别的对话时靠它回去。
 * 正文里看得见那条执行记录时收起来，同一句话不写两遍。
 */
import { t } from '../i18n.js';
import { clock } from './ai-log.js';

/** 位置条盖住正文最上面这么高，被它挡住的不算看得见。 */
const COVERED = '-31px 0px 0px 0px';

/**
 * button：#aiRunState。thread：正文的滚动容器。
 * now()：正在回答的那一问 { line 执行记录的那一行, word 在做什么, startedAt, here 就是正在看的对话, name 对话的名字 }，没有时为空。
 * open()：到正在执行的那一步，或打开它所在的对话。
 */
export function createRunState({ button, thread, now, open }) {
  const [, word, time] = button.children;
  let seen = false, watched = null, tick = 0;
  const watcher = new IntersectionObserver((entries) => { seen = entries.at(-1).isIntersecting; paint(); }, { root: thread, rootMargin: COVERED });

  function paint() {
    const run = now(), focused = button === document.activeElement;
    if (run?.line !== watched) {
      watcher.disconnect();
      seen = false;
      if ((watched = run?.line)) watcher.observe(watched);
    }
    clearInterval(tick);
    button.hidden = !run || (run.here && seen);
    if (button.hidden) { if (focused) thread.focus({ preventScroll: true }); return; }
    const count = () => { time.textContent = clock(Math.round((Date.now() - run.startedAt) / 1000)); };
    if (word.textContent !== run.word) word.textContent = run.word;
    count();
    tick = setInterval(count, 1000);
    button.title = run.here ? t('ai.run.go') : t('ai.run.goThread', { name: run.name });
    button.setAttribute('aria-label', `${button.title}，${run.word}`);
  }
  button.addEventListener('click', () => open());
  document.addEventListener('callgraph:langchange', paint);
  return { paint };
}
