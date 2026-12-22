/**
 * 底图位图缓存：内容画一次，之后平移只搬位图。
 *
 * 位图比视口四周各大一圈。平移先消耗这一圈，用完才补画前进方向的一条，不是每帧都补几像素；
 * 缩放、拖动时内容每帧都变，只画视口本身，不为用不上的边缘付出代价。
 * 坐标：「内容像素」= 世界坐标 × 缩放 × dpr，与镜头位置无关；镜头偏移取整像素，旧图可以原样搬动。
 */
export const MARGIN = 200;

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
      if (from < lo) b = Math.max(to, a + limit);
      else a = Math.min(from, b - limit);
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
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.valid = null;
    this.key = null;
    this.patched = false; // 有补画过的边条
    this.x = this.y = 0; // 内容像素 + (x, y) = 位图像素
  }

  /**
   * 保证 need 范围内的内容与 key 一致。paint(ctx, rect) 负责画出 rect（内容像素），
   * 调用时坐标系已对齐到内容像素，超出的部分会被裁掉或在下次补画时清掉。
   */
  update(key, need, dpr, paint) {
    const margin = Math.round(MARGIN * dpr);
    const w = need.r - need.l + margin * 2, h = need.b - need.t + margin * 2;
    const { canvas, ctx } = this;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; this.valid = null; }
    if (this.key !== key) { this.key = key; this.valid = null; }
    const { fresh, valid, strips } = coverPlan(this.valid, need, { w, h }, margin);
    if (!strips.length) return;
    this.valid = valid;
    this.patched = !fresh;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (fresh) {
      this.x = margin - need.l;
      this.y = margin - need.t;
      // 不设裁剪区的整幅清除会直接丢弃旧位图，比先复制再覆盖快。
      ctx.clearRect(0, 0, w, h);
      ctx.setTransform(1, 0, 0, 1, this.x, this.y);
      paint(ctx, need);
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
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, this.x, this.y);
      ctx.beginPath();
      ctx.rect(s.l, s.t, s.r - s.l, s.b - s.t);
      ctx.clip();
      ctx.clearRect(s.l, s.t, s.r - s.l, s.b - s.t);
      paint(ctx, s);
      ctx.restore();
    }
  }

  /** 窗口隐藏时交还内存，下次用到再建。 */
  release() {
    this.canvas.width = this.canvas.height = 0;
    this.valid = this.key = null;
    this.patched = false;
  }

  /** 把当前视口对应的部分贴到目标画布。x, y 为镜头偏移（整像素）。 */
  blit(ctx, x, y) { ctx.drawImage(this.canvas, x - this.x, y - this.y); }
}
