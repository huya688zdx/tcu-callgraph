/**
 * 助手每次改过画布以后，那次改动现在还能不能撤销。
 *
 * 只有服务端知道：画布后来有没有又改过、程序有没有重启过。所以从不推测，打开对话时去问，
 * 问到之前写明「正在核对」。撤销没成时再问一次，按问到的结果说明原因。
 */
import { getLang } from '../i18n.js';
import { api } from './api.js';
import { refreshAfterAiUndo } from './live.js';
import { state } from './state.js';

/** 服务端一次最多回答这么多个。 */
const PER_CALL = 30;

/**
 * 每次改动 { state, error, reviewing }。state：asking 正在核对 | ready 可以撤销 | busy 正在撤销 | undone 已撤销 |
 * conflict 画布后来又改过 | expired 程序重启过。error：撤销没成或画布没刷新出来的原因；reviewing：读者正在看历史画面。
 */
export function createUndo({ onChange }) {
  const known = new Map(); // 改动编号 → 状态
  const set = (id, entry) => { known.set(id, entry); onChange(id); };

  async function ask(ids) {
    const projectId = state.view?.projectId;
    for (let i = 0; i < ids.length; i += PER_CALL) {
      const part = ids.slice(i, i + PER_CALL), answer = await api.aiUndoState(part).catch(() => null);
      if (projectId !== state.view?.projectId) return;
      for (const id of part) {
        // 没问到时不写「可以撤销」；正在撤销的不被晚到的答案盖掉。
        if (known.get(id)?.state === 'busy') continue;
        const now = answer?.ok && answer.projectId === projectId ? answer.states[id] : '';
        if (now) set(id, { ...known.get(id), state: now }); else known.delete(id);
      }
    }
  }

  return {
    of: id => known.get(id) || { state: 'asking' },
    /** 打开对话：还不知道的去问。已经撤销的不会再变，别的可能变了，也重问。 */
    check(ids) {
      const open = [...new Set(ids)].filter(id => !['undone', 'busy'].includes(known.get(id)?.state));
      if (open.length) void ask(open);
    },
    /** 刚收到的改动：服务端刚登记，可以撤销。 */
    fresh: id => { known.set(id, { state: 'ready' }); },
    async run(id) {
      const projectId = state.view?.projectId;
      set(id, { state: 'busy' });
      let done;
      try {
        done = await api.aiUndoChangeset(id, getLang());
        if (!done?.ok) throw new Error(done?.error || '');
      } catch (error) {
        set(id, { state: 'ready', error: error.message || String(error) });
        await ask([id]);
        return;
      }
      try {
        await refreshAfterAiUndo(done, projectId);
        set(id, { state: 'undone', reviewing: Boolean(state.at) });
      } catch (error) {
        set(id, { state: 'undone', error: error.message || String(error) });
      }
    },
    clear: () => known.clear(),
  };
}
