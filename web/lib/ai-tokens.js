/**
 * Token 估算，浏览器与服务端共用一份。
 * 权重由 o200k / Qwen3 / DeepSeek-V3 / GLM-4 / Gemma3 / Llama3 六个分词器在中日英文档、C / JS 源码、
 * 工具定义和工具结果上的实测平均值拟合：平均误差约 5%，95% 的片段在 12% 以内。
 * 按整字符计价会把日文高估五成、把十六进制表和坐标低估一半以上，所以这里按子词、数字串和空白串计数。
 */
const SUBWORD = 0.57, DIGIT_RUN = 1.3, DIGIT = 0.38, SPACE_RUN = 0.67, PUNCT = 0.58;
const HAN = 0.75, KANA = 0.69, WIDE = 0.66, CYRILLIC = 0.3, OTHER = 1;
// 常见单词和驼峰片段多在 10 个字母、缩写在 6 个字母以内；更长的连写标识符会被切成多个子词。
const LOWER_WORD = 10, LOWER_REST = 0.27, UPPER_WORD = 6, UPPER_REST = 0.35;
// 注释里整行的星号、横线会合并成很少的 token。
const SIGN_REPEAT = 4, SIGN_REST = 0.04;

const LOWER = 1, UPPER = 2, NUMBER = 3, SPACE = 4, SIGN = 5;
const ASCII = new Uint8Array(128).fill(SIGN);
for (let c = 0; c <= 32; c++) ASCII[c] = SPACE;
for (let c = 48; c <= 57; c++) ASCII[c] = NUMBER;
for (let c = 65; c <= 90; c++) ASCII[c] = UPPER;
for (let c = 97; c <= 122; c++) ASCII[c] = LOWER;

function wideWeight(code) {
  if (code >= 0x3040 && code <= 0x30ff) return KANA;
  if ((code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) return HAN;
  // 半角片假名每个字符都要单独编码。
  if (code >= 0xff61 && code <= 0xff9f) return OTHER;
  if (code >= 0x400 && code <= 0x52f) return CYRILLIC;
  if ((code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef) || (code >= 0x2010 && code <= 0x2027)) return WIDE;
  return OTHER;
}

/** 返回未取整的估计值，便于逐段累加。 */
export function tokenWeight(text) {
  const value = String(text ?? '');
  let total = 0, previous = 0, run = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 127) {
      total += wideWeight(code);
      previous = 0;
      continue;
    }
    const kind = ASCII[code];
    // 大写开头的单词从首字母算起。
    if (kind === SIGN ? code !== value.charCodeAt(i - 1) : kind !== previous) run = kind === LOWER && previous === UPPER ? 1 : 0;
    run++;
    if (kind === LOWER) {
      if (previous !== LOWER && previous !== UPPER) total += SUBWORD;
      if (run > LOWER_WORD) total += LOWER_REST;
    } else if (kind === UPPER) {
      // 驼峰和缩写各自成词：Shift_CalcEngTq 约 4 个子词。
      if (previous !== UPPER) total += SUBWORD;
      if (run > UPPER_WORD) total += UPPER_REST;
    } else if (kind === NUMBER) {
      total += previous === NUMBER ? DIGIT : DIGIT_RUN + DIGIT;
    } else if (kind === SPACE) {
      if (previous !== SPACE) total += SPACE_RUN;
    } else total += run > SIGN_REPEAT ? SIGN_REST : PUNCT;
    previous = kind;
  }
  return total;
}

export function estimateTokens(text) {
  return Math.ceil(tokenWeight(text));
}

export const IMAGE_TOKENS = 600;
/** 每条消息的角色、分隔等模板开销。 */
export const MESSAGE_TOKENS = 5;

/** 随请求带上的历史条数：32k 窗口 20 条，窗口越大带得越多，仍受 token 预算约束。 */
export function historyMessageLimit(contextWindow) {
  const size = Number(contextWindow);
  return Math.max(20, Math.min(200, Math.floor((Number.isFinite(size) ? size : 32768) / 1638)));
}
/** 最近的 limit 条。开头的压缩摘要代替了更早的全部对话，丢掉它等于丢掉之前的约定，所以始终保留。 */
export function recentMessages(messages, limit) {
  const recent = messages.slice(-limit), [first] = messages;
  return first?.isSummary && recent[0] !== first ? [first, ...recent.slice(1)] : recent;
}
/** 单条历史消息的字符上限，超出部分带标记截断。 */
export function historyMessageChars(contextWindow) {
  const size = Number(contextWindow);
  return Math.max(4000, Math.min(24000, Math.floor((Number.isFinite(size) ? size : 32768) / 8)));
}
