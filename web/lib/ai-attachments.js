/**
 * 随问题附加的图片和文件：画布截图、粘贴或选中的图片、只带一段行号的文本。
 * 只管收集、压缩和上限，怎样显示见 ai-composer.js。图片只随这一问发送，不随对话保存。
 */
import { t } from '../i18n.js';
import { MAX_CODE_ATTACHMENTS } from './ai-code-attachments.js';
import { captureBoxImage, compositeEffects } from './render.js';
import { els, state } from './state.js';

export const MAX_IMAGES = 2, MAX_FILES = MAX_CODE_ATTACHMENTS;
const MAX_SIDE = 1280, QUALITY = 0.85, MAX_BYTES = 1_500_000;
/** 大文件默认只带开头这么多行，读者可以改。 */
const FIRST_LINES = 200;

let serial = 0;
const newId = () => `att-${Date.now()}-${++serial}`;

/** 画到不超过 MAX_SIDE 的画布上再压缩成 JPEG。 */
function encode(width, height, background, paint) {
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height)), w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, w, h);
  paint(ctx, w, h, scale);
  const dataUrl = canvas.toDataURL('image/jpeg', QUALITY);
  return dataUrl.startsWith('data:image/') ? { dataUrl, width: w, height: h } : null;
}

/** 当前看到的画布。 */
export function captureView() {
  const cv = els.cv;
  if (!cv?.width || !cv.height || !state.view?.nodes?.length) return null;
  try {
    const shot = encode(cv.width, cv.height, '#F7F6F2', (ctx, w, h, scale) => {
      ctx.drawImage(cv, 0, 0, w, h);
      ctx.save();
      ctx.scale(scale, scale);
      compositeEffects(ctx);
      ctx.restore();
    });
    return shot && { ...shot, label: t('ai.canvasView') };
  } catch {
    return null;
  }
}
/** 画布上的一个文件框或目录框。 */
export function captureBox({ box, label }) {
  const shot = captureBoxImage(box, { padding: 28, maxDim: MAX_SIDE });
  return shot && { ...shot, label };
}
/** 画布上能单独截图的框，选中的排在最前。selected：选中的文件或目录路径。 */
export function boxesOnCanvas(selected = '') {
  const view = state.view, entry = kind => box => ({ kind, box, id: box.id, name: box.label || box.id, label: t(kind === 'dir' ? 'ai.selection.dir' : 'ai.selection.file', { name: box.label || box.id }) });
  const list = [...(view?.containers || []).filter(box => !box.root).map(entry('dir')), ...(view?.groups || []).map(entry('file'))];
  const node = view?.nodes?.find(item => item.id === state.selected), wanted = state.ctxBox?.id || selected || node?.group;
  return list.sort((a, b) => Number(b.id === wanted) - Number(a.id === wanted));
}

const encodeBlob = blob => new Promise((resolve) => {
  const url = URL.createObjectURL(blob), image = new Image();
  const done = (value) => { URL.revokeObjectURL(url); resolve(value); };
  image.onload = () => {
    try { done(encode(image.naturalWidth || 1, image.naturalHeight || 1, '#FFFFFF', (ctx, w, h) => ctx.drawImage(image, 0, 0, w, h))); } catch { done(null); }
  };
  image.onerror = () => done(null);
  image.src = url;
});

/** report(取文字, 是否出错)：给读者的一句话。onChange()：清单变了。 */
export function createAttachments({ report, onChange }) {
  const images = []; // { id, dataUrl, label, width, height }
  const files = []; // { id, name, lines, startLine, endLine, saved }

  function addImages(shots) {
    const room = MAX_IMAGES - images.length, taken = shots.filter(shot => shot?.dataUrl).slice(0, Math.max(0, room));
    images.push(...taken.map(shot => ({ id: newId(), label: t('ai.image'), ...shot })));
    if (shots.length > taken.length) report(() => t(room > 0 && taken.length < Math.min(shots.length, room) ? 'ai.imageError' : 'ai.attach.imagesFull', { n: MAX_IMAGES }), true);
    onChange();
    return taken.length > 0;
  }
  const addBlobs = async blobs => addImages(await Promise.all(blobs.map(async ({ blob, label }) => ({ ...await encodeBlob(blob), label }))));

  async function addText(file) {
    if (file.size > MAX_BYTES) { report(() => t('ai.fileTooLarge', { name: file.name }), true); return; }
    const text = await file.text().catch(() => null);
    if (typeof text !== 'string' || !text.trim()) { report(() => t('ai.fileEmpty', { name: file.name }), true); return; }
    if (files.length >= MAX_FILES) { report(() => t('ai.attach.filesFull', { n: MAX_FILES }), true); return; }
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    files.push({ id: newId(), name: file.name, lines, startLine: 1, endLine: Math.min(lines.length, FIRST_LINES) });
    onChange();
    if (lines.length > FIRST_LINES) report(() => t('ai.fileAdded', { name: file.name, n: lines.length, endLine: FIRST_LINES }));
  }

  /** 选取范围的正文。同一范围只拼接一次，占用估算每次输入都会用到。 */
  function contentOf(file) {
    if (file.saved) return file.saved;
    const start = Math.max(1, file.startLine || 1), end = Math.max(start, Math.min(file.lines.length, file.endLine || file.lines.length));
    if (file.range?.startLine !== start || file.range.endLine !== end) {
      file.range = { name: file.name, startLine: start, endLine: end, totalLines: file.lines.length, content: file.lines.slice(start - 1, end).join('\n') };
    }
    return file.range;
  }

  return {
    images, files, contentOf, addImages,
    /** 选中、粘贴或拖进来的文件：图片当图片，其余当文本。 */
    async addFiles(list, label = '') {
      const all = [...list], isImage = file => file.type?.startsWith('image/');
      if (all.some(isImage)) await addBlobs(all.filter(isImage).map(file => ({ blob: file, label: label || file.name || t('ai.externalImage') })));
      for (const file of all.filter(file => !isImage(file))) await addText(file);
    },
    /** 改行号：越界的收回来。 */
    setRange(file, { startLine = file.startLine, endLine = file.endLine }) {
      const total = Math.max(1, file.lines.length), whole = (value, or) => Math.trunc(Number(value)) || or;
      file.startLine = Math.max(1, Math.min(total, whole(startLine, 1)));
      file.endLine = Math.max(file.startLine, Math.min(total, whole(endLine, total)));
    },
    /** 出错后恢复当时附加的内容。 */
    restore(more) { images.push(...more.images || []); files.push(...more.files || []); onChange(); },
    remove(item) {
      for (const list of [images, files]) { const at = list.indexOf(item); if (at >= 0) list.splice(at, 1); }
      onChange();
    },
    /** 发送时取走全部。 */
    take() { const taken = { images: images.splice(0), files: files.splice(0) }; onChange(); return taken; },
    clear() { images.length = files.length = 0; onChange(); },
    get size() { return images.length + files.length; },
  };
}
