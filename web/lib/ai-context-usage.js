/** 上下文窗口的占用计算：下一次请求会带上什么、各占多少、接近上限时最该做什么。只算数，不碰界面。 */
import { estimateTokens, IMAGE_TOKENS, MESSAGE_TOKENS } from './ai-tokens.js';

export const USAGE_PARTS = ['system', 'history', 'code', 'selection', 'images', 'tools', 'question'];
export const WARN_AT = 0.7, CRITICAL_AT = 0.9;

export function estimateHistory(messages) {
  return messages.reduce((total, { content, attachedFiles = [] }) => total + MESSAGE_TOKENS + estimateTokens(content) +
    attachedFiles.reduce((sum, file) => sum + estimateTokens(file.name) + estimateTokens(file.content), 0), 0);
}

export const estimateFiles = files => files.reduce((sum, file) => sum + estimateTokens(file.content) + estimateTokens(file.name) + 12, 0);
export const estimateImages = count => count * IMAGE_TOKENS;
/** 选区随附服务端查证的调用与数据流摘要，按类型给出经验值。 */
export const estimateSelection = items => items.reduce((sum, item) => sum + 40 + estimateTokens(JSON.stringify([item.id, item.path, item.edgeKey])) +
  (item.kind === 'pair' || item.kind === 'dataflow' ? 260 : 0), items.length ? 90 : 0);

/**
 * parts 是各项 token；reserved 是留给输出的部分。
 * 占用率以「窗口减去预留输出」为满，与真正触发裁剪的条件一致。
 */
export function describeUsage(parts, { window, reserved }) {
  const used = USAGE_PARTS.reduce((sum, key) => sum + Math.max(0, parts[key] || 0), 0);
  const available = Math.max(1, window - Math.max(1, reserved));
  const ratio = used / available;
  const level = ratio >= CRITICAL_AT ? 'critical' : ratio >= WARN_AT ? 'warning' : 'normal';
  // 建议针对最大的可调整项；固定提示本身就占了大半时，只有调大窗口才有用。
  const adjustable = ['history', 'code', 'images', 'selection', 'tools'].sort((a, b) => (parts[b] || 0) - (parts[a] || 0));
  const advice = level === 'normal' ? '' : (parts.system || 0) > available * 0.6 ? 'window' : adjustable[0];
  // 超出窗口时按总量缩放，堆叠条不会画到外面。
  const scale = Math.max(window, used + reserved);
  return {
    used, available, window, reserved, ratio, level, advice, scale,
    percent: used ? Math.max(1, Math.round(ratio * 100)) : 0,
    segments: USAGE_PARTS.filter(key => parts[key] > 0).map(key => ({ key, tokens: parts[key], share: parts[key] / scale })),
  };
}
