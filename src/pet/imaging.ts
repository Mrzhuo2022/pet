/**
 * 图片处理工具：导入 PNG/GIF → 精灵图 sheet。
 * GIF 抽帧使用 WebView2 内置的 ImageDecoder API（Chromium 标准提案）。
 */

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

export function dataUrlToBase64(dataUrl: string): string {
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

export async function bitmapFromBytes(data: Uint8Array, mime: string): Promise<ImageBitmap> {
  return createImageBitmap(new Blob([data as unknown as BlobPart], { type: mime }));
}

/** 解码 GIF 全部帧（上限 64 帧，避免超长 GIF 卡死） */
export async function decodeGifFrames(data: Uint8Array): Promise<ImageBitmap[]> {
  const dec = new ImageDecoder({ data, type: 'image/gif' });
  await dec.tracks.ready;
  const track = dec.tracks.selectedTrack;
  if (!track) throw new Error('GIF 中没有可用帧');
  const count = Math.min(track.frameCount ?? 1, 64);
  const out: ImageBitmap[] = [];
  for (let i = 0; i < count; i++) {
    const r = await dec.decode({ frameIndex: i });
    const bmp = await createImageBitmap(r.image);
    r.image.close();
    out.push(bmp);
  }
  if (out.length === 0) throw new Error('GIF 中没有可用帧');
  return out;
}

export interface Sheet {
  dataUrl: string;
  frameW: number;
  frameH: number;
  cols: number;
  frames: number;
}

/** sheet 单边像素上限：再大就可能超出 GPU 最大纹理尺寸（旧的只有 4096），整张图渲染成空白 */
export const SHEET_MAX_SIDE = 4096;
/** sheet 总像素上限：几张 4K 原图拼起来画布本身就要吃掉几百 MB */
export const SHEET_MAX_PIXELS = SHEET_MAX_SIDE * SHEET_MAX_SIDE;

/**
 * 帧尺寸的统一缩放系数：让 sheet 的单边与总像素都落在上限内。
 * 帧本身不大、张数多时由单边/总像素约束；帧很大时按最大边缩。纯函数，单测覆盖
 */
export function sheetScale(frames: Array<{ width: number; height: number }>): number {
  if (frames.length === 0) return 1;
  const fw = Math.max(...frames.map((f) => f.width), 8);
  const fh = Math.max(...frames.map((f) => f.height), 8);
  const cols = Math.max(1, Math.ceil(Math.sqrt(frames.length)));
  const rows = Math.ceil(frames.length / cols);
  return Math.min(
    1,
    SHEET_MAX_SIDE / (fw * cols),
    SHEET_MAX_SIDE / (fh * rows),
    Math.sqrt(SHEET_MAX_PIXELS / (fw * fh * cols * rows)),
  );
}

/** 把若干帧拼成网格 sheet：每帧按底部中心对齐，尺寸取最大帧。
 *  超出像素上限时所有帧等比缩小（不缩放的话，几张 4K 图就能拼出上 GB 的画布） */
export function buildSheet(frames: ImageBitmap[]): Sheet {
  if (frames.length === 0) throw new Error('没有可用帧');
  const fw0 = Math.max(...frames.map((f) => f.width), 8);
  const fh0 = Math.max(...frames.map((f) => f.height), 8);
  const k = sheetScale(frames);
  const fw = Math.max(1, Math.floor(fw0 * k));
  const fh = Math.max(1, Math.floor(fh0 * k));
  const cols = Math.max(1, Math.ceil(Math.sqrt(frames.length)));
  const rows = Math.ceil(frames.length / cols);
  const canvas = document.createElement('canvas');
  canvas.width = fw * cols;
  canvas.height = fh * rows;
  const g = canvas.getContext('2d');
  // 拿不到上下文（内存不足、画布尺寸非法）时给一句看得懂的话，而不是对 null 取属性
  if (!g) throw new Error('无法创建画布（内存不足或图片尺寸过大）');
  frames.forEach((f, i) => {
    const w = Math.max(1, Math.round((f.width / fw0) * fw));
    const h = Math.max(1, Math.round((f.height / fh0) * fh));
    g.drawImage(f, (i % cols) * fw + Math.round((fw - w) / 2), Math.floor(i / cols) * fh + (fh - h), w, h);
  });
  return { dataUrl: canvas.toDataURL('image/png'), frameW: fw, frameH: fh, cols, frames: frames.length };
}

export function loadImageEl(src: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const im = new Image();
    // asset:// 等跨源图源必须带 CORS 属性，否则画布被污染、toDataURL 抛 SecurityError
    im.crossOrigin = 'anonymous';
    im.onload = () => res(im);
    im.onerror = () => rej(new Error(`图片加载失败: ${src}`));
    im.src = src;
  });
}
