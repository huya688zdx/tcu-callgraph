/** 模型回复的解析：思考、正文里的标签、工具调用及其参数。不涉及网络和执行。 */

export function flattenContent(content, thoughts) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue; }
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking' || block.type === 'reasoning') {
      const t = String(block.thinking ?? block.reasoning ?? block.text ?? '').trim();
      if (t) thoughts.push(t);
    } else if (typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** 分离 Qwen / DeepSeek 等本地模型的 <think> 思考过程、数组 content 与正式回复正文。 */
export function extractThinkingAndText(content, reasoningContent = '') {
  const thoughts = [];
  if (typeof reasoningContent === 'string' && reasoningContent.trim()) thoughts.push(reasoningContent.trim());
  let text = flattenContent(content, thoughts);
  text = text.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
    if (inner.trim()) thoughts.push(inner.trim());
    return '';
  });
  const openIdx = text.search(/<think>/i);
  if (openIdx !== -1) {
    const rest = text.slice(openIdx + 7).trim();
    if (rest) thoughts.push(rest);
    text = text.slice(0, openIdx);
  }
  return { thinking: thoughts.join('\n\n').trim(), text: text.trim() };
}

export function safeJsonParse(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(cleaned); } catch { return null; }
}

function normalizeParsedCall(obj, allowedNames) {
  if (!obj || typeof obj !== 'object') return null;
  const name = obj.name || obj.tool || obj.function;
  if (typeof name !== 'string' || !allowedNames.has(name)) return null;
  const rawArgs = obj.arguments ?? obj.args ?? obj.parameters ?? {};
  const args = typeof rawArgs === 'string' ? (safeJsonParse(rawArgs) ?? {}) : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {});
  return { name, arguments: args };
}

/** 从纯文本回复里提取工具调用（兼容 Qwen <tool_call>、Markdown 代码块与裸 JSON）。 */
export function parsePromptToolCalls(text, allowedNames, { tagOnly = false } = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const calls = [];
  const pushParsed = (raw) => {
    const parsed = safeJsonParse(raw);
    if (!parsed) return;
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      const call = normalizeParsedCall(item, allowedNames);
      if (call) calls.push(call);
    }
  };
  for (const m of text.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi)) pushParsed(m[1]);
  if (calls.length || tagOnly) return calls;

  for (const m of text.matchAll(/```(?:tool_call|json)?\s*\r?\n([\s\S]*?)\r?\n```/gi)) pushParsed(m[1]);
  if (calls.length) return calls;

  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    pushParsed(trimmed);
  }
  return calls;
}

export function sanitizeSuggestions(items) {
  const result = [];
  for (const item of Array.isArray(items) ? items : []) {
    const rawLabel = item?.label ?? item?.title ?? item?.text;
    const rawPrompt = item?.prompt ?? item?.query ?? item?.message ?? item?.question;
    const label = typeof rawLabel === 'string' ? [...rawLabel.trim()].slice(0, 28).join('') : '';
    const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim().slice(0, 2000) : '';
    const draft = typeof item?.draft === 'string' ? item.draft.trim().slice(0, 2000) : '';
    if (label && (prompt || draft)) result.push({ label, ...(prompt ? { prompt } : { draft }) });
    if (result.length === 3) break;
  }
  return result;
}

// 暂存可能属于标签的尾部，直到下一段确认其用途。
export function createContentReader(emit) {
  let pending = '';
  let channel = 'text';
  return (content, final = false) => {
    pending += content;
    while (pending) {
      const tags = channel === 'thinking' ? [['</think>', 'text']]
        : channel === 'tool' ? [['</tool_call>', 'text']]
        : channel === 'suggestions' ? [['</next_steps', 'text']]
          : [['<think>', 'thinking'], ['<tool_call', 'tool'], ['<next_steps', 'suggestions'], ['</next_steps', 'text']];
      const lower = pending.toLowerCase();
      const start = pending.indexOf('<');
      if (start !== 0) {
        const end = start < 0 ? pending.length : start;
        emit(channel, pending.slice(0, end));
        pending = pending.slice(end);
        continue;
      }
      const tag = tags.find(([marker]) => lower.startsWith(marker));
      if (tag) {
        const end = pending.indexOf('>', tag[0].length - 1);
        if (end < 0) {
          if (final) pending = '';
          return;
        }
        channel = tag[1];
        pending = pending.slice(end + 1);
      } else if (tags.some(([marker]) => marker.startsWith(lower))) {
        if (final) pending = '';
        return;
      } else {
        emit(channel, '<');
        pending = pending.slice(1);
      }
    }
  };
}

export function readAnswer(raw) {
  let text = '';
  createContentReader((channel, delta) => { if (channel === 'text') text += delta; })(raw, true);
  const block = /<next_steps\s*>([\s\S]*?)<\/next_steps\s*>/i.exec(raw);
  const blockInner = block ? block[1].trim().replace(/^```(?:json)?\s*\r?\n?/i, '').replace(/\r?\n?```\s*$/, '').trim() : '';
  const suggestions = sanitizeSuggestions(blockInner && safeJsonParse(blockInner));
  // 提示词工具模式只解析建议块之外的工具指令。
  const toolText = raw.replace(/<next_steps\b[\s\S]*?(?:<\/next_steps\s*>|$)/gi, '');
  return { text: text.trim(), suggestions, toolText };
}

export function mergeFunctionDelta(target, delta) {
  for (const field of ['name', 'arguments']) {
    if (typeof delta?.[field] === 'string') target[field] = (target[field] || '') + delta[field];
  }
}

/** 取出接口报错里给人看的那一句：字符串、{ message } 和 FastAPI 的 detail 列表都有。 */
export function providerMessage(json) {
  const error = json?.error || json?.detail || json?.message;
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (Array.isArray(error)) return error.map(item => typeof item === 'string' ? item : [item?.loc?.join?.('.'), item?.msg ?? item?.message].filter(Boolean).join(': ')).join('; ');
  return typeof error.message === 'string' && error.message ? error.message : JSON.stringify(error);
}
