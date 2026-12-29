/**
 * 底图位图缓存：内容画一次，之后平移只搬位图。
 *
 * 位图比视口四周各大一圈。停下来时把这一圈也画好，平移先消耗它；快用完时每帧只替一张位图在前进方向补一窄条，
 * 不让几张位图在同一帧里一起补。缩放、拖动时内容每帧都变，只画视口本身，不为用不上的边缘付出代价。
 * 坐标：「内容像素」= 世界坐标 × 缩放 × dpr，与镜头位置无关；镜头偏移取整像素，旧图可以原样搬动。
 */
export const MARGIN = 200;
/** 余量用完时一次补多宽。 */
const LEAD = 64;

const contains = (a, b) => a && a.l <= b.l && a.t <= b.t && a.r >= b.r && a.b >= b.b;

/**
 * 需要画哪些矩形才能覆盖 need（纯计算，便于单独测试）。
 * valid 为已画好的范围，size 为位图尺寸，margin 为向前多画的量。
 * 返回 { fresh, valid, strips }：fresh 表示旧内容用不上，从头画视口。
 */
export function coverPlan(valid, need, size, margin) {
  if (contains(valid, need)) return { fresh: false, valid, strips: [] };
  if (!valid || need.l >= valid.r || need.r <= valid.l || need.t >= valid.b || need.b <= valid.t) {
    return { fresh: true, valid: { ...need }, strips: [{ ...need }] };
  }
  const axis = (lo, hi, from, to, limit) => {
    // 朝哪边露出就朝哪边多画一截；放不下时舍弃身后的部分。
    let a = from < lo ? from - margin : lo, b = to > hi ? to + margin : hi;
    if (b - a > limit) {
      // 身后的一次让到视口边上：接下来好几条都有空位，不必每补一条就把整张位图搬一次。
      if (from < lo) b = Math.max(to, Math.min(b, a + limit - margin));
      else a = Math.min(from, Math.max(a, b - limit + margin));
      if (b - a > limit) { a = from; b = to; }
    }
    return [a, b];
  };
  const [l, r] = axis(valid.l, valid.r, need.l, need.r, size.w), [t, b] = axis(valid.t, valid.b, need.t, need.b, size.h);
  const next = { l, t, r, b };
  const keep = { l: Math.max(l, valid.l), t: Math.max(t, valid.t), r: Math.min(r, valid.r), b: Math.min(b, valid.b) };
  if (keep.l >= keep.r || keep.t >= keep.b) return { fresh: true, valid: { ...need }, strips: [{ ...need }] };
  const strips = [
    { l, t, r: keep.l, b }, { l: keep.r, t, r, b },
    { l: keep.l, t, r: keep.r, b: keep.t }, { l: keep.l, t: keep.b, r: keep.r, b },
  ].filter((s) => s.r > s.l && s.b > s.t);
  return { fresh: false, valid: next, strips };
}

export class Layer {
  constructor(canvas, bands) {
    this.bands = bands;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.valid = null;
    this.key = null;
    this.whole = false; // 连同余量一次画成，没有补画过的边条
    this.x = this.y = 0; // 内容像素 + (x, y) = 位图像素
  }

  /**
   * 保证 need 范围内的内容与 key 一致。paint(ctx, rect) 负责画出 rect（内容像素），
   * 调用时坐标系已对齐到内容像素，超出的部分会被裁掉或在下次补画时清掉。
   * spare：从头画时四周多画多少（最多 MARGIN）。
   */
  update(key, need, dpr, paint, spare = 0) {
    const margin = Math.round(MARGIN * dpr);
    const w = need.r - need.l + margin * 2, h = need.b - need.t + margin * 2;
    const { canvas } = this;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; this.valid = null; }
    if (this.key !== key) { this.key = key; this.valid = null; }
    const plan = coverPlan(this.valid, need, { w, h }, Math.round(LEAD * dpr));
    if (plan.fresh && spare) {
      const by = Math.min(margin, Math.round(spare * dpr)), wide = { l: need.l - by, t: need.t - by, r: need.r + by, b: need.b + by };
      this.apply({ fresh: true, valid: wide, strips: [wide] }, need, w, h, margin, paint);
    } else this.apply(plan, need, w, h, margin, paint);
  }

  /** 前进方向剩下的余量（设备像素），取两个方向里较紧的一个；不动的方向不算。 */
  slack(need, dx, dy) {
    const { valid: v } = this;
    if (!v) return Infinity;
    return Math.min(dx > 0 ? v.r - need.r : dx < 0 ? need.l - v.l : Infinity, dy > 0 ? v.b - need.b : dy < 0 ? need.t - v.t : Infinity);
  }

  /** 在前进方向提前补一条，宽 step。只补较紧的那个方向。 */
  ahead(need, dx, dy, step, dpr, paint) {
    const { valid: v } = this, margin = Math.round(MARGIN * dpr);
    const slackX = dx > 0 ? v.r - need.r : dx < 0 ? need.l - v.l : Infinity, slackY = dy > 0 ? v.b - need.b : dy < 0 ? need.t - v.t : Infinity;
    const want = { ...need }, reach = Math.min(margin, Math.min(slackX, slackY) + step);
    if (slackX <= slackY) want[dx > 0 ? 'r' : 'l'] += Math.sign(dx) * reach;
    else want[dy > 0 ? 'b' : 't'] += Math.sign(dy) * reach;
    const w = need.r - need.l + margin * 2, h = need.b - need.t + margin * 2;
    this.apply(coverPlan(v, want, { w, h }, 0), need, w, h, margin, paint);
  }

  apply({ fresh, valid, strips }, need, w, h, margin, paint) {
    const { canvas, ctx } = this;
    if (!strips.length) return;
    this.valid = valid;
    this.whole = fresh && valid.r - valid.l > need.r - need.l;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (fresh) {
      this.x = margin - need.l;
      this.y = margin - need.t;
      // 不设裁剪区的整幅清除会直接丢弃旧位图，比先复制再覆盖快。
      ctx.clearRect(0, 0, w, h);
      ctx.setTransform(1, 0, 0, 1, this.x, this.y);
      paint(ctx, valid);
      return;
    }
    // 新范围超出位图时，先把还用得上的部分搬到另一侧。
    const x = Math.max(-valid.l, Math.min(w - valid.r, this.x)), y = Math.max(-valid.t, Math.min(h - valid.b, this.y));
    if (x !== this.x || y !== this.y) {
      ctx.globalCompositeOperation = 'copy';
      ctx.drawImage(canvas, x - this.x, y - this.y);
      ctx.globalCompositeOperation = 'source-over';
      this.x = x;
      this.y = y;
    }
    for (const s of strips) {
      // 先画完整圆角和字形，再按整数像素截取。直接裁剪路径会让接缝两侧的抗锯齿不同。
      const sw = s.r - s.l, sh = s.b - s.t, pad = 4;
      const band = this.bands[sw < sh ? 0 : 1];
      if (band.width < sw + 2 * pad) band.width = sw + 2 * pad;
      if (band.height < sh + 2 * pad) band.height = sh + 2 * pad;
      const brush = band.getContext('2d');
      brush.save();
      brush.clearRect(0, 0, band.width, band.height);
      brush.setTransform(1, 0, 0, 1, pad - s.l, pad - s.t);
      paint(brush, s);
      brush.restore();
      const x0 = s.l + this.x, y0 = s.t + this.y;
      // copy 也要覆盖透明像素，裁剪范围只约束贴图，不能清掉旁边的旧内容。
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, y0, sw, sh);
      ctx.clip();
      ctx.globalCompositeOperation = 'copy';
      ctx.drawImage(band, pad, pad, sw, sh, x0, y0, sw, sh);
      ctx.restore();
    }
  }

  /** 窗口隐藏时交还内存，下次用到再建。 */
  release() {
    this.canvas.width = this.canvas.height = 0;
    this.valid = this.key = null;
    this.whole = false;
  }

  /** 把当前视口对应的部分贴到目标画布。x, y 为镜头偏移（整像素），使用 9 参数裁剪拷贝避免搬运不可见边缘。 */
  blit(ctx, x, y) {
    const src = this.canvas;
    const dst = ctx.canvas;
    if (!src.width || !src.height || !dst?.width || !dst?.height) return;
    const dx0 = x - this.x;
    const dy0 = y - this.y;
    const ix0 = Math.max(0, dx0);
    const iy0 = Math.max(0, dy0);
    const ix1 = Math.min(dst.width, dx0 + src.width);
    const iy1 = Math.min(dst.height, dy0 + src.height);
    const w = ix1 - ix0;
    const h = iy1 - iy0;
    if (w <= 0 || h <= 0) return;
    ctx.drawImage(src, ix0 - dx0, iy0 - dy0, w, h, ix0, iy0, w, h);
  }
}
