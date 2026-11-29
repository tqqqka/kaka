import type { Lens } from './camera';
import { canvasToBlob, ctx2d, decodeScaled, resizeTo, rgbaToCanvas, toLuminance } from './images';
import {
  forwardOf,
  hfovOf,
  quatFromAxisAngle,
  quatMul,
  renderPerspective,
  yawOfDir,
  type CamModel,
  type Quat,
  type RGBAImage,
} from './projection';
import type { RefineResult } from './refine';
import { newId, type PanoramaRecord } from './storage';
import type { WorkerRequest } from './stitch.worker';
import { withGPano } from './xmp';

export interface Shot {
  targetId: number;
  blob: Blob;
  q: Quat;
  vfov: number;
  aspect: number;
  w: number;
  h: number;
}

export interface StitchOptions {
  width?: number;
  onProgress?: (p: number, label: string) => void;
}

export interface StitchResult {
  image: Blob;
  thumb: Blob;
  width: number;
  height: number;
  coverage: number;
  fovScale: number;
}

class WorkerClient {
  private w = new Worker(new URL('./stitch.worker.ts', import.meta.url), { type: 'module' });

  call<T = unknown>(msg: WorkerRequest, transfer: Transferable[] = [], onProgress?: (p: number) => void): Promise<T> {
    return new Promise((resolve, reject) => {
      this.w.onmessage = (e: MessageEvent) => {
        const d = e.data;
        if (d.type === 'progress') onProgress?.(d.p);
        else if (d.type === 'done') resolve(d.result as T);
        else if (d.type === 'error') reject(new Error(d.message));
      };
      this.w.onerror = (e) => reject(new Error(e.message || 'Ошибка в потоке сшивания'));
      this.w.postMessage(msg, transfer);
    });
  }

  terminate() {
    this.w.terminate();
  }
}

/** Превью для галереи: обычный перспективный кадр «вперёд». */
export async function makeThumb(pano: HTMLCanvasElement): Promise<Blob> {
  const small = resizeTo(pano, pano.width, pano.height, 1024, 512);
  const src: RGBAImage = { data: ctx2d(small).getImageData(0, 0, 1024, 512).data, w: 1024, h: 512 };
  const tw = 640, th = 400;
  const data = renderPerspective(src, { q: [0, 0, 0, 1], vfov: 68, aspect: tw / th }, tw, th);
  return canvasToBlob(rgbaToCanvas({ data, w: tw, h: th }), 'image/jpeg', 0.85);
}

export async function stitchShots(shots: Shot[], opts: StitchOptions = {}): Promise<StitchResult> {
  if (shots.length < 2) throw new Error('Нужно хотя бы два снимка');
  const W = opts.width ?? 4096;
  const H = W / 2;
  const report = opts.onProgress ?? (() => {});

  // Разворачиваем мир так, чтобы первый снимок оказался в центре панорамы.
  const yaw0 = yawOfDir(forwardOf(shots[0].q));
  const toFront = quatFromAxisAngle(0, 1, 0, yaw0);
  const cams: CamModel[] = shots.map((s) => ({ q: quatMul(toFront, s.q), vfov: s.vfov, aspect: s.aspect }));

  const worker = new WorkerClient();
  try {
    // 1. Уточнение по картинке
    report(0, 'Изучаем снимки');
    const small = [];
    for (let i = 0; i < shots.length; i++) {
      const img = await decodeScaled(shots[i].blob, 192);
      small.push({ lum: toLuminance(img), w: img.w, h: img.h, cam: cams[i] });
      report((0.1 * (i + 1)) / shots.length, 'Изучаем снимки');
    }
    const refined = await worker.call<RefineResult>({ type: 'refine', shots: small }, [], (p) =>
      report(0.1 + 0.25 * p, 'Выравниваем кадры'),
    );

    // 2. Накопление панорамы
    await worker.call({ type: 'begin', width: W, height: H });
    const pxPerDeg = W / 360;
    for (let i = 0; i < shots.length; i++) {
      const cam = refined.cams[i];
      const longFov = cam.aspect < 1 ? cam.vfov : hfovOf(cam.vfov, cam.aspect);
      const need = Math.min(2048, Math.max(512, Math.ceil(longFov * pxPerDeg * 1.25)));
      const img = await decodeScaled(shots[i].blob, need);
      await worker.call(
        { type: 'add', buffer: img.data.buffer as ArrayBuffer, w: img.w, h: img.h, cam, gain: refined.gains[i] },
        [img.data.buffer as ArrayBuffer],
      );
      report(0.35 + (0.55 * (i + 1)) / shots.length, 'Сшиваем панораму');
    }

    // 3. Нормировка и заполнение дыр
    report(0.9, 'Доводим детали');
    const res = await worker.call<{ buffer: ArrayBuffer; coverage: number }>({ type: 'finish' });

    // 4. Кодирование
    report(0.95, 'Сохраняем');
    const canvas = rgbaToCanvas({ data: new Uint8ClampedArray(res.buffer), w: W, h: H });
    const jpeg = await canvasToBlob(canvas, 'image/jpeg', 0.9);
    const image = await withGPano(jpeg, W, H);
    const thumb = await makeThumb(canvas);
    report(1, 'Готово');
    return { image, thumb, width: W, height: H, coverage: res.coverage, fovScale: refined.fovScale };
  } finally {
    worker.terminate();
  }
}

export function panoramaTitle(date: Date): string {
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(
    date,
  );
}

export async function createRecord(res: StitchResult, shots: number, lens: Lens | null): Promise<PanoramaRecord> {
  const now = new Date();
  return {
    id: newId(),
    createdAt: now.getTime(),
    title: panoramaTitle(now),
    width: res.width,
    height: res.height,
    shots,
    lens,
    image: res.image,
    thumb: res.thumb,
  };
}

/** Демо-панорама для первого запуска. */
export async function createDemoRecord(): Promise<PanoramaRecord> {
  const W = 4096, H = 2048;
  const worker = new WorkerClient();
  let buffer: ArrayBuffer;
  try {
    buffer = await worker.call<ArrayBuffer>({ type: 'demo', width: W, height: H });
  } finally {
    worker.terminate();
  }
  const canvas = rgbaToCanvas({ data: new Uint8ClampedArray(buffer), w: W, h: H });
  const image = await withGPano(await canvasToBlob(canvas, 'image/jpeg', 0.9), W, H);
  const thumb = await makeThumb(canvas);
  return {
    id: 'demo',
    createdAt: Date.now() - 1000,
    title: 'Демо-панорама',
    width: W,
    height: H,
    shots: 0,
    lens: null,
    demo: true,
    image,
    thumb,
  };
}

