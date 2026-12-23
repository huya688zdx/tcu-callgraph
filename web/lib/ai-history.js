/**
 * 从保存下来的对话里算出要显示和要搜索的文字。不碰页面，标题、目录、对话列表和查找都用同一套。
 */
import { t } from '../i18n.js';
import { DEF } from './ai-defaults.js';

/** 命中的词前面留几个字、摘要最多多长。 */
const AROUND = 14, SNIPPET = 70;
/** 名字最多几个字；开头的客气话不进名字；只说「这个」不知道在问谁。 */
const TITLE = 60, POLITE = /^(?:(?:请(?:你)?(?:帮我)?|帮我|麻烦(?:帮我|你)?|能否)[\s，,:：]*)+/u, VAGUE = /这个|这条|这些|该函数|该变量|它|この|これ|\b(?:this|it|its)\b/iu;
const clip = text => ([...text].length > TITLE ? [...text].slice(0, TITLE - 1).join('') + '…' : text);

/** 开头用 > 引用的那几行，和后面要问的。 */
const QUOTED = /^((?:>[^\n]*\n)+)\s*(?=\S)/;
/** 命令写成人话。/flow 后面有内容时标题就是那段内容。quote：开头引用的话，标题里不写。 */
export function readableQuestion(message) {
  const whole = String(message.show || message.text || ''), [lead = '', lines = ''] = QUOTED.exec(whole) || [];
  if (lead) return { quote: lines.replace(/^> ?/gm, '').trim(), text: whole.slice(lead.length) };
  const text = whole, [, command, rest = ''] = /^(\/[a-z]+)(?:\s+([^]*))?$/i.exec(text.trim()) || [];
  if (!command) return { text };
  const key = `ai.cmd.${command.slice(1).toLowerCase()}`, meaning = t(key);
  return { command, text: rest.trim() || (meaning === key ? text : meaning) };
}

/** 这一问的对象在哪些文件里。旧对话没有逐项记录，从当时的说明文字里取完整路径。 */
export function questionScope(question) {
  const ids = (question?.sentContext || []).map(item => item.id);
  const parts = [...ids, question?.selectionSummary].filter(Boolean).join('\n').split(/\s+|↔|->|→|[，、；：（）「」()"'`]/);
  return [...new Set(parts.filter(part => part.includes('/') || part.includes('::')))];
}

/** 对话的名字：第一问的第一句。命令写成人话；只说「这个」的，把问的是谁写在前面。没有内容时返回空串。 */
export function titleOf(message) {
  const { command, text } = readableQuestion(message), key = command && `ai.cmd.${command.slice(1).toLowerCase()}`, meaning = key && t(key);
  if (command) return clip(meaning === key || text === meaning ? text : meaning + t('ai.prose.colon') + text);
  const words = plainText(text).replace(POLITE, '').split(/[。！？!?；;]/u, 1)[0].trim(), about = questionScope(message).filter(id => id.includes('::'));
  return clip(about.length === 1 && VAGUE.test(words) ? about[0].split('::').pop() + t('ai.prose.colon') + words : words);
}

/** 搜索和摘要用的文字：去掉反引号、星号、表格线和目录，读到的是句子。 */
export const plainText = text => String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/^\s*\|?[-:| ]+\|\s*$/gm, ' ').replace(/[`*#]/g, '').replace(/[>|]/g, ' ')
  .replace(/(?:[^\s/`:*?"<>|]+\/)+([^\s/`:*?"<>|]+\.\w{1,3})(::)?/g, (_, file, symbol) => (symbol ? '' : file)).replace(/\s+/g, ' ').trim();

/** 在一个对话里找：标题命中 n 为 0，内容命中给出第几问和命中的那句。没有时返回 null。 */
export function findIn(messages, title, query) {
  if (title.toLowerCase().includes(query)) return { n: 0 };
  let n = 0;
  for (const message of messages) {
    if (message.role === 'user') n++;
    const text = plainText(message.role === 'user' ? readableQuestion(message).text : message.text), at = text.toLowerCase().indexOf(query);
    if (at >= 0) return { n, text: (at > AROUND ? '…' : '') + text.slice(Math.max(0, at - AROUND), at + SNIPPET) };
    // 完整编号、步骤查过的对象里有，摘要给这条消息的开头。
    const ids = [message.text, message.selectionSummary, ...(message.sentContext || []).map(item => item.id), ...(message.tools || []).flatMap(tool => tool.ids || [])];
    if (ids.some(id => String(id || '').toLowerCase().includes(query))) return { n, text: text.slice(0, SNIPPET) };
  }
  return null;
}

/** 从一堆编号里挑出能看出车型的几个：每个文件一个就够了。 */
const perFile = ids => [...new Map(ids.filter(id => typeof id === 'string' && !id.startsWith('var::') && id.includes('::')).map(id => [id.split('::')[0], id])).values()].slice(0, DEF.tagged);
/** 对话问的是哪些函数；没有带入过对象时，看步骤查过哪些。 */
function threadIds({ messages }) {
  const asked = perFile(messages.flatMap(message => (message.role === 'user' ? questionScope(message) : [])));
  return asked.length ? asked : perFile(messages.flatMap(message => (message.tools || []).flatMap(tool => tool.ids || [])));
}

/** 列表里的一条：问过几次、哪些车型、停在什么状态。 */
export function threadFacts(thread, { tagOf = () => '' } = {}) {
  const { messages } = thread, last = messages.at(-1), tags = [...new Set(threadIds(thread).map(tagOf).filter(Boolean))].sort();
  return {
    asked: messages.filter(message => message.role === 'user').length, book: thread.bookmarkName || '',
    tags: tags.length > DEF.tags ? [...tags.slice(0, DEF.tags), `+${tags.length - DEF.tags}`] : tags,
    edit: messages.some(message => message.changeset), bad: Boolean(last?.error), ask: Array.isArray(last?.questionOptions) && last.questionSelected === undefined,
  };
}
