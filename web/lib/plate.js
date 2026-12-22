/**
 * 选中函数的名牌放在哪（无 DOM 依赖）。名牌不能盖住同时要看的东西：连线标签、进出的箭头、
 * 所在文件的标题、相关函数和它们的标记。绕着外框由近到远试一圈位置，取遮挡代价最小的一处。
 */
const meets = (x, y, w, h, b) => x < b.x + b.w && b.x < x + w && y < b.y + b.h && b.y < y + h;

/**
 * @param frame 选中框的外沿 { x, y, w, h }
 * @param size 名牌大小 { w, h }
 * @param area 看得见的范围 { left, top, right, bottom }，名牌不会伸出去
 * @param obstacles [{ x, y, w, h, cost }]，cost 为盖住它的代价
 * @param straddle 允许压在外框的角上（只有计数、没有全名时更紧凑）
 */
export function placePlate(frame, { w, h }, area, obstacles, { gap = 0, straddle = false } = {}) {
  let best = null, least = Infinity;
  const attempt = (wantX, wantY, extra, own) => {
    if (extra >= least) return;
    const x = Math.max(area.left, Math.min(wantX, area.right - w)), y = Math.max(area.top, Math.min(wantY, area.bottom - h));
    let cost = extra + (Math.abs(x - wantX) + Math.abs(y - wantY)) / h * 0.3;
    if (!own && meets(x, y, w, h, frame)) cost += 8;
    for (const b of obstacles) if (meets(x, y, w, h, b) && (cost += b.cost) >= least) return;
    least = cost;
    best = { x, y, w, h };
  };
  const right = frame.x + frame.w, bottom = frame.y + frame.h, midX = frame.x + frame.w / 2, midY = frame.y + frame.h / 2;
  if (straddle) {
    // 压住角上一小块描边，框里的文字不受影响。
    attempt(right - w, frame.y - h * 0.62, 0, true);
    attempt(right - w, bottom - h * 0.38, 0.1, true);
  }
  for (let ring = 0; ring < 4; ring++) {
    const away = gap + ring * (h + gap), base = 0.2 + ring * 0.7;
    // 中线两侧各留一格：竖直进出的线多半接在中点上。
    const xs = [frame.x, right - w, midX + h * 0.6, midX - h * 0.6 - w, midX - w / 2, right, frame.x - w];
    xs.forEach((x, i) => {
      attempt(x, frame.y - away - h, base + i * 0.03);
      attempt(x, bottom + away, base + 0.1 + i * 0.03);
    });
    [frame.y, bottom - h, midY - h / 2, midY + h * 0.6, midY - h * 1.6].forEach((y, i) => {
      attempt(right + away, y, base + 0.25 + i * 0.03);
      attempt(frame.x - away - w, y, base + 0.3 + i * 0.03);
    });
  }
  return best;
}
