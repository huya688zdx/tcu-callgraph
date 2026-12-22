/** 只取预处理指令，口径与 lexer 逐字相同，但不为其余代码生成 token。 */
const SKIP = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\\r\n|\\[\s\S]|[^"\\\n])*"?|'(?:\\\r\n|\\[\s\S]|[^'\\\n])*'?|(?<![^\n])[ \t\r]*#(?:\\\r?\n|[^\n])*/g;

export function lexDirectives(text) {
  const tokens = [];
  let line = 1, counted = 0;
  SKIP.lastIndex = 0;
  for (let match = SKIP.exec(text); match; match = SKIP.exec(text)) {
    const found = match[0], head = found.charCodeAt(0);
    if (head === 47 || head === 34 || head === 39) continue;
    for (let at = text.indexOf('\n', counted); at !== -1 && at < match.index; at = text.indexOf('\n', at + 1)) {
      line++;
      counted = at + 1;
    }
    tokens.push({ t: 'preproc', v: found.trimStart().replace(/\\\r?\n/g, ' '), line });
  }
  return tokens;
}
