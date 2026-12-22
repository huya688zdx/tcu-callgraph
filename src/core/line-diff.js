/** 两段文本按行比较（Myers 算法），返回不同的区段；a、b 是各自的 [起始下标, 行数]。 */
export function lineDiff(a, b, maxEdits = 1000) {
  let head = 0, endA = a.length, endB = b.length;
  while (head < endA && head < endB && a[head] === b[head]) head++;
  while (endA > head && endB > head && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const n = endA - head, m = endB - head;
  if (!n && !m) return [];
  const whole = [{ a: [head, n], b: [head, m] }];
  if (!n || !m) return whole;
  const max = Math.min(n + m, maxEdits), zero = max + 1, reach = new Int32Array(2 * max + 3), trace = [];
  const fromAbove = (v, k, d) => k === -d || (k !== d && v[zero + k - 1] < v[zero + k + 1]);
  let edits = -1;
  for (let d = 0; d <= max && edits < 0; d++) {
    trace.push(reach.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = fromAbove(reach, k, d) ? reach[zero + k + 1] : reach[zero + k - 1] + 1;
      while (x < n && x - k < m && a[head + x] === b[head + x - k]) x++;
      reach[zero + k] = x;
      if (x >= n && x - k >= m) { edits = d; break; }
    }
  }
  // 差别太大时逐行对应没有阅读价值，整段列为不同。
  if (edits < 0) return whole;
  const steps = [];
  for (let d = edits, x = n, y = m; d > 0; d--) {
    const v = trace[d], k = x - y, insert = fromAbove(v, k, d);
    x = v[zero + (insert ? k + 1 : k - 1)];
    y = x - (insert ? k + 1 : k - 1);
    steps.push({ x, y, insert });
  }
  const hunks = [];
  for (const { x, y, insert } of steps.reverse()) {
    const last = hunks.at(-1);
    const hunk = last && last.a[0] + last.a[1] === head + x && last.b[0] + last.b[1] === head + y ? last : { a: [head + x, 0], b: [head + y, 0] };
    if (hunk !== last) hunks.push(hunk);
    hunk[insert ? 'b' : 'a'][1]++;
  }
  return hunks;
}
