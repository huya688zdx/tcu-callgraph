/**
 * Token 估算，浏览器与服务端共用一份。
 * 权重由 o200k / Qwen3 / DeepSeek-V3 / GLM-4 / Gemma3 / Llama3 六个分词器在中日英文档、C / JS 源码、
 * 工具定义和工具结果上的实测平均值拟合：平均误差约 5%，95% 的片段在 12% 以内。
 * 按整字符计价会把日文高估五成、把十六进制表和坐标低估一半以上，所以这里按子词、数字串和空白串计数。
 */
const SUBWORD = 0.57, DIGIT_RUN = 1.3, DIGIT = 0.38, SPACE_RUN = 0.67, PUNCT = 0.58;
const HAN = 0.75, KANA = 0.69, WIDE = 0.66, OTHER = 1;

const LOWER = 1, UPPER = 2, NUMBER = 3, SPACE = 4, SIGN = 5;
const ASCII = new Uint8Array(128).fill(SIGN);
for (let c = 0; c <= 32; c++) ASCII[c] = SPACE;
for (let c = 48; c <= 57; c++) ASCII[c] = NUMBER;
for (let c = 65; c <= 90; c++) ASCII[c] = UPPER;
for (let c = 97; c <= 122; c++) ASCII[c] = LOWER;

function wideWeight(code) {
  if (code >= 0x3040 && code <= 0x30ff) return KANA;
  if ((code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) return HAN;
  if ((code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef) || (code >= 0x2010 && code <= 0x2027)) return WIDE;
  return OTHER;
}

/** 返回未取整的估计值，便于逐段累加。 */
export function tokenWeight(text) {
  const value = String(text ?? '');
  let total = 0, previous = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 127) {
      total += wideWeight(code);
      previous = 0;
      continue;
    }
    const kind = ASCII[code];
    if (kind === LOWER) {
      if (previous !== LOWER && previous !== UPPER) total += SUBWORD;
    } else if (kind === UPPER) {
      // 驼峰和缩写各自成词：Shift_CalcEngTq 约 4 个子词。
      if (previous !== UPPER) total += SUBWORD;
    } else if (kind === NUMBER) {
      total += previous === NUMBER ? DIGIT : DIGIT_RUN + DIGIT;
    } else if (kind === SPACE) {
      if (previous !== SPACE) total += SPACE_RUN;
    } else total += PUNCT;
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
/** 单条历史消息的字符上限，超出部分带标记截断。 */
export function historyMessageChars(contextWindow) {
  const size = Number(contextWindow);
  return Math.max(4000, Math.min(24000, Math.floor((Number.isFinite(size) ? size : 32768) / 8)));
}
