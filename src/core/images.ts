import type { RGBAImage } from './projection';

export function canvasToBlob(c: HTMLCanvasElement, type = 'image/jpeg', quality = 0.92): Promise<Blob> {
  return new Promise((resolve, reject) => {
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('Не удалось закодировать изображение'))), type, quality);
  });
}

export function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export function ctx2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D недоступен');
  return ctx;
}

/** Уменьшение с промежуточными шагами ×0.5 — без «лесенки» и муара. */
export function resizeTo(src: CanvasImageSource, sw: number, sh: number, w: number, h: number): HTMLCanvasElement {
  let cur: CanvasImageSource = src;
  let cw = sw, ch = sh;
  while (cw / 2 >= w && ch / 2 >= h) {
    const nw = Math.round(cw / 2), nh = Math.round(ch / 2);
    const c = makeCanvas(nw, nh);
    const ctx = ctx2d(c);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
    cur = c;
    cw = nw;
    ch = nh;
  }
  const out = makeCanvas(w, h);
  const ctx = ctx2d(out);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(cur, 0, 0, cw, ch, 0, 0, w, h);
  return out;
}

export async function loadImage(blob: Blob): Promise<{ img: CanvasImageSource; w: number; h: number; close(): void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      return { img: bmp, w: bmp.width, h: bmp.height, close: () => bmp.close() };
    } catch {
      /* ниже — запасной путь через <img> */
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return { img, w: img.naturalWidth, h: img.naturalHeight, close: () => {} };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Декодирует JPEG и уменьшает так, чтобы длинная сторона была ≤ maxLong. */
export async function decodeScaled(blob: Blob, maxLong: number): Promise<RGBAImage & { data: Uint8ClampedArray }> {
  const src = await loadImage(blob);
  const k = Math.min(1, maxLong / Math.max(src.w, src.h));
  const w = Math.max(1, Math.round(src.w * k)), h = Math.max(1, Math.round(src.h * k));
  const c = resizeTo(src.img, src.w, src.h, w, h);
  src.close();
  const data = ctx2d(c).getImageData(0, 0, w, h).data;
  return { data, w, h };
}

export function toLuminance(img: RGBAImage): Float32Array {
  const out = new Float32Array(img.w * img.h);
  const d = img.data;
  for (let i = 0; i < out.length; i++) {
    out[i] = (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) / 255;
  }
  return out;
}

export function rgbaToCanvas(img: RGBAImage): HTMLCanvasElement {
  const c = makeCanvas(img.w, img.h);
  const data = img.data instanceof Uint8ClampedArray ? img.data : new Uint8ClampedArray(img.data.buffer);
  ctx2d(c).putImageData(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, img.w, img.h), 0, 0);
  return c;
}
