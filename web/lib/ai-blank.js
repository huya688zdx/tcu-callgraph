/**
 * 还没有消息的一页：从哪里开始。没有连接模型时就是连接的表单；画布空着时给几个起点；
 * 画布上选中了东西，对它常问的几件排在最前；下面是整张画布能做的和最近几个对话。
 */
import { t } from '../i18n.js';
import { DEF } from './ai-defaults.js';
import { h, put } from './ai-dom.js';
import { icon } from './ai-icons.js';
import { breakable } from './ai-names.js';
import { periodWords } from './ai-list-view.js';

/** 整张画布能做的几件，都是 / 里的命令。 */
const WHOLE = [['check', 'check'], ['git', 'git'], ['labels', 'tag', true], ['build', 'build']];

/**
 * host：
 *   needed() 该不该先连接模型，form 连接模型的表单 freed() 表单不再用了 | canvasEmpty() | selected() 画布上选中的函数或变量，没有时为空 | about(编号)
 *   jobs(选中的) runJob(哪一件, 选中的) | attach(选中的) attached(选中的) | command(名字, 会不会改画布) startFind() startTasks()
 *   threads() 别的对话 [{ id, title, when }] | open(编号)
 */
export function createBlank({ root, host }) {
  const el = h('div.blank');
  let drawn = '';
  const row = (name, title, desc, onclick, { edit = false, end = null, ...attrs } = {}) => h('button.job', { type: 'button', onclick, ...attrs }, icon(name), h('span.grow', null, title, desc ? h('span.dsc', null, desc) : null), end, edit ? h('span.e1', { title: t('ai.menu.edits') }, icon('edit', true)) : null);
  const command = name => () => host.command(name);

  /** 选中的那一个：名字、哪一款、在哪里、什么周期，和最常问的几件；其余点开。 */
  function subject(item) {
    const place = host.about(item.id), isVar = place.kind === 'var', list = host.jobs(item), cut = list.length > DEF.jobs + 1, rows = jobs => jobs.map(job => row(job.icon, job.label, job.desc, () => host.runJob(job, item), { edit: job.edit, 'data-blank-job': '' }));
    const more = cut ? h('button.tx.jmore', { type: 'button', onclick: () => { const rest = rows(list.slice(DEF.jobs)); more.replaceWith(...rest); rest[0].focus(); } }, t('ai.blank.more', { n: list.length - DEF.jobs }), icon('chevron', true)) : null, periods = periodWords(place.periods, { full: true });
    return [h('p.mut', null, t('ai.offer.label')), h('div.subj', null, h('div.ful', null, breakable(place.name), isVar ? '' : '()'), h('div.cmeta', null, place.tag ? h('span.tag', null, place.tag) : null, place.file ? h('span.mono', { title: place.file }, place.file.split('/').pop() + (place.line ? `:${place.line}` : '')) : null, periods ? h('span', null, periods) : null, h('span.grow'),
      host.attached(item) ? h('span.mut', null, t('ai.menu.attached')) : h('button.tx', { type: 'button', onclick: () => host.attach(item) }, icon('add', true), t('ai.card.attach')))), rows(cut ? list.slice(0, DEF.jobs) : list), more];
  }
  const whole = () => WHOLE.map(([name, ic, edit]) => row(ic, t('ai.cmd.' + name), t(`ai.blank.${name}`), command(name), { edit, 'data-ai-quick': name }));

  function content() {
    if (host.needed()) return [h('h2', null, t('ai.blank.connect')), h('p', null, t('ai.blank.connectHint')), host.form];
    if (host.canvasEmpty()) {
      return [h('h2', null, t('ai.blank.empty')), h('p', null, t('ai.blank.emptyHint')), row('search', t('ai.cmd.find'), t('ai.blank.find'), host.startFind, { 'data-ai-quick': 'find' }), row('path', t('ai.blank.tasks'), t('ai.blank.tasksHint'), host.startTasks, { edit: true }),
        row('git', t('ai.blank.fromGit'), t('ai.blank.fromGitHint'), () => host.command('git', true), { edit: true, 'data-ai-quick': 'git' }), row('build', t('ai.cmd.build'), t('ai.blank.buildEmpty'), command('build'), { 'data-ai-quick': 'build' })];
    }
    const item = host.selected(), recent = host.threads().slice(0, DEF.recent);
    return [item ? subject(item) : [h('h2', null, t('ai.blank.pick')), h('p', null, t('ai.blank.pickHint'))], h('h3', null, t('ai.blank.whole')), whole(),
      recent.length ? [h('h3', null, t('ai.blank.again')), recent.map(({ id, title, when }) => h('button.job.one', { type: 'button', onclick: () => host.open(id) }, icon('bubble'), h('span.grow.el', null, title), h('span.mut.num', null, when)))] : null];
  }
  return {
    /** 放上页面，或内容变了重画；没变时不动，正在填的表单不丢焦点。 */
    paint() {
      const item = !host.needed() && !host.canvasEmpty() ? host.selected() : null, place = item && host.about(item.id);
      const next = JSON.stringify([host.needed(), host.canvasEmpty(), item?.id, place?.tag, place?.line, place?.periods, item && host.attached(item), item && host.jobs(item).length, host.threads().slice(0, DEF.recent), document.documentElement.lang]);
      if (el.parentElement !== root) root.replaceChildren(el); else if (next === drawn) return;
      drawn = next;
      put(el, content());
      host.freed();
    },
    get shown() { return el.parentElement === root; },
    /** 选中的这一个已经写在页上。 */
    names: item => el.parentElement === root && !host.needed() && !host.canvasEmpty() && host.selected()?.id === item?.id,
    /** 表单被设置页借走又还回来。 */
    reset() { drawn = ''; },
  };
}
