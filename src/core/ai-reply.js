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

/**
 * 分离 Qwen / DeepSeek 等本地模型的 <think> 思考过程、数组 content 与正式回复正文。
 * 思考总在回复开头；正文里再出现的 <think> 是在谈论这个标签，照原样保留。
 */
export function extractThinkingAndText(content, reasoningContent = '') {
  const thoughts = [];
  if (typeof reasoningContent === 'string' && reasoningContent.trim()) thoughts.push(reasoningContent.trim());
  let text = flattenContent(content, thoughts);
  for (let block; (block = /^\s*<think>([\s\S]*?)(?:<\/think>|$)/i.exec(text)); text = text.slice(block[0].length)) {
    if (block[1].trim()) thoughts.push(block[1].trim());
  }
  return { thinking: thoughts.join('\n\n').trim(), text: text.trim() };
}

/** 去掉字符串之外的多余逗号。字符串里的「2, }」是检索内容，不能改。 */
function dropTrailingCommas(text) {
  const closing = /\s*[}\]]/y;
  let out = '', from = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      closing.lastIndex = i + 1;
      if (!closing.test(text)) continue;
      out += text.slice(from, i);
      from = i + 1;
    }
  }
  return out + text.slice(from);
}

export function safeJsonParse(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { /* 再按常见的多余逗号修一次 */ }
  try { return JSON.parse(dropTrailingCommas(raw)); } catch { return null; }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 参数必须是 JSON 对象。读不懂的写进 invalid，由执行端退回给模型；当成空参数执行会做出模型没有要求的事，
 * 例如 present_logic 默认就会改画布。text 是写回对话历史的参数，始终是合法 JSON。
 */
export function readToolArguments(raw) {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return { arguments: {}, text: '{}' };
  const parsed = safeJsonParse(raw);
  // 个别接口把参数编码了两次。
  const value = typeof parsed === 'string' ? safeJsonParse(parsed) : parsed;
  if (!isObject(value)) return { arguments: {}, text: '{}', invalid: typeof raw === 'string' ? raw : JSON.stringify(raw) };
  let exact = false;
  try { exact = isObject(JSON.parse(raw)); } catch { /* 修补过的参数重新写出 */ }
  return { arguments: value, text: exact ? raw : JSON.stringify(value) };
}

function normalizeParsedCall(obj, allowedNames) {
  if (!obj || typeof obj !== 'object') return null;
  const name = obj.name || obj.tool || obj.function;
  if (typeof name !== 'string' || !allowedNames.has(name)) return null;
  const { arguments: args, invalid } = readToolArguments(obj.arguments ?? obj.args ?? obj.parameters);
  return { name, arguments: args, ...(invalid !== undefined && { invalid }) };
}

/**
 * 从纯文本回复里提取工具调用（兼容 Qwen <tool_call>、Markdown 代码块与裸 JSON）。
 * whole：接口本身支持标准 tools 时，只有整条回复都是标签才算调用。
 * 行内代码里的标签总是引用，源码注释里的指令也会这样出现在回答里，不能执行。
 */
export function parsePromptToolCalls(text, allowedNames, { whole = false } = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const calls = [];
  const pushParsed = (raw, tagged = false) => {
    const parsed = safeJsonParse(raw);
    if (!parsed) {
      const name = tagged && /"(?:name|tool|function)"\s*:\s*"([^"]+)"/.exec(raw)?.[1];
      if (allowedNames.has(name)) calls.push({ name, arguments: {}, invalid: raw });
      return;
    }
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      const call = normalizeParsedCall(item, allowedNames);
      if (call) calls.push(call);
    }
  };
  let prose = '', from = 0;
  for (const match of text.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi)) {
    if (text[match.index - 1] === '`') continue;
    prose += text.slice(from, match.index);
    from = match.index + match[0].length;
    pushParsed(match[1], true);
  }
  if (whole) return (prose + text.slice(from)).trim() ? [] : calls;
  if (calls.length) return calls;

  for (const m of text.matchAll(/```(?:tool_call|json)?\s*\r?\n([\s\S]*?)\r?\n```/gi)) pushParsed(m[1]);
  if (calls.length) return calls;

  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    pushParsed(trimmed);
  }
  return calls;
}

/** 最后一个调用后面还有正文时，它更可能是说明里举的例子。 */
export function hasProseAfterCall(text) {
  const tag = text.toLowerCase().lastIndexOf('</tool_call>'), fence = text.lastIndexOf('```');
  const tail = tag >= 0 ? text.slice(tag + '</tool_call>'.length) : fence >= 0 ? text.slice(fence) : '';
  return /[^\s`]/.test(tail);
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

/**
 * 逐段分出正文、思考、工具指令和建议。暂存可能属于标签的尾部，直到下一段确认其用途。
 * 回答里谈论标签时要当作正文：<think> 只在开头有效，行内代码里的一律不算，<tool_call> 后面要跟着 JSON。
 */
export function createContentReader(emit, { hideCalls = true } = {}) {
  const closing = { thinking: ['</think>', 'text'], tool: ['</tool_call>', 'text'], suggestions: ['</next_steps', 'text'] };
  let pending = '';
  let channel = 'text';
  let previous = '', started = false;
  const send = (text) => {
    if (channel === 'text') {
      previous = text.at(-1);
      started ||= Boolean(text.trim());
    }
    emit(channel, text);
  };
  const openings = () => previous === '`' ? [] : [...(started ? [] : [['<think>', 'thinking']]), ...(hideCalls ? [['<tool_call>', 'tool']] : []),
    ['<next_steps', 'suggestions'], ['</next_steps', 'text']];
  return (content, final = false) => {
    pending += content;
    while (pending) {
      const start = pending.indexOf('<');
      if (start !== 0) {
        const end = start < 0 ? pending.length : start;
        send(pending.slice(0, end));
        pending = pending.slice(end);
        continue;
      }
      const tags = channel === 'text' ? openings() : [closing[channel]];
      const lower = pending.toLowerCase();
      const tag = tags.find(([marker]) => lower.startsWith(marker));
      const end = tag ? pending.indexOf('>', tag[0].length - 1) : -1;
      if (tag ? end < 0 : tags.some(([marker]) => marker.startsWith(lower))) {
        // 回复结束时，单独一个「<」是正文，更长的残缺标签不显示。
        if (final && channel === 'text' && pending.length < 3) send(pending);
        if (final) pending = '';
        return;
      }
      if (tag?.[1] === 'tool') {
        const next = pending.slice(end + 1).trimStart()[0];
        if (!next && !final) return;
        if (next !== '{' && next !== '[') {
          send(pending.slice(0, end + 1));
          pending = pending.slice(end + 1);
          continue;
        }
      }
      if (tag) {
        channel = tag[1];
        pending = pending.slice(end + 1);
      } else {
        send('<');
        pending = pending.slice(1);
      }
    }
  };
}

/** text 是执行期间显示的正文；reply 保留正文里引用的工具标签，作为最终回复时不会缺一段。 */
export function readAnswer(raw) {
  const collect = (options) => {
    let text = '';
    createContentReader((channel, delta) => { if (channel === 'text') text += delta; }, options)(raw, true);
    return text.trim();
  };
  const text = collect();
  const block = /<next_steps\s*>([\s\S]*?)<\/next_steps\s*>/i.exec(raw);
  const blockInner = block ? block[1].trim().replace(/^```(?:json)?\s*\r?\n?/i, '').replace(/\r?\n?```\s*$/, '').trim() : '';
  const suggestions = sanitizeSuggestions(blockInner && safeJsonParse(blockInner));
  // 提示词工具模式只解析建议块之外的工具指令。
  const toolText = raw.replace(/<next_steps\b[\s\S]*?(?:<\/next_steps\s*>|$)/gi, '');
  return { text, reply: text && collect({ hideCalls: false }), suggestions, toolText };
}

export function mergeFunctionDelta(target, delta) {
  for (const field of ['name', 'arguments']) {
    const value = field === 'arguments' && isObject(delta?.arguments) ? JSON.stringify(delta.arguments) : delta?.[field];
    // 有的接口每一块都带完整名称。
    if (typeof value === 'string' && !(field === 'name' && value === target.name)) target[field] = (target[field] || '') + value;
  }
}

const isComplete = text => Boolean(text?.trimEnd().endsWith('}')) && isObject(safeJsonParse(text));

/**
 * 同一位置来的片段是否已经换成下一个调用。有的接口并行调用时不写 index，或一律写 0，只能看编号和名称；
 * 也有接口每块都换编号，那时不带名称，仍属于前一个调用。
 */
function startsNextCall(call, part) {
  const { name, arguments: args } = part.function ?? {};
  if (!name) return false;
  if (part.id && call.id && part.id !== call.id) return true;
  return isComplete(call.function.arguments) && (name !== call.function.name || String(args ?? '').trimStart().startsWith('{'));
}

/** 把流里的片段拼成完整的调用列表。 */
export function createCallCollector() {
  const lanes = new Map();
  return {
    add(parts) {
      for (const [position, part] of (parts || []).entries()) {
        const key = part.index ?? position;
        if (!lanes.has(key)) lanes.set(key, []);
        const lane = lanes.get(key);
        const candidates = part.index == null && parts.length === 1 ? [...lanes.values()].flat() : lane;
        let call = (part.id && candidates.findLast(item => item.id === part.id)) || lane.at(-1);
        if (!call || startsNextCall(call, part)) lane.push(call = { function: {} });
        call.id ||= part.id;
        call.type ||= part.type;
        mergeFunctionDelta(call.function, part.function);
      }
    },
    list: () => [...lanes].sort(([a], [b]) => a - b).flatMap(([, lane]) => lane),
  };
}

/** 取出接口报错里给人看的那一句：字符串、{ message } 和 FastAPI 的 detail 列表都有。 */
export function providerMessage(json) {
  const error = json?.error || json?.detail || json?.message;
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (Array.isArray(error)) return error.map(item => typeof item === 'string' ? item : [item?.loc?.join?.('.'), item?.msg ?? item?.message].filter(Boolean).join(': ')).join('; ');
  return typeof error.message === 'string' && error.message ? error.message : JSON.stringify(error);
}
