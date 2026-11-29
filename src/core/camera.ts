import { DEG } from './projection';
import { canvasToBlob, ctx2d, makeCanvas, resizeTo } from './images';

export type Lens = '1x' | '0.5x';

/**
 * Угол обзора по длинной стороне кадра. Браузер не сообщает реальный FOV,
 * поэтому берём типичные значения для смартфонов (26 мм и 13 мм в экв.),
 * а точное значение подбирается при сшивании по самим снимкам.
 */
export const LONG_SIDE_FOV: Record<Lens, number> = { '1x': 65, '0.5x': 100 };

export interface GrabbedFrame {
  blob: Blob;
  /** уменьшенная копия для «раскраски» сферы во время съёмки */
  preview: HTMLCanvasElement;
  w: number;
  h: number;
}

export interface FrameSource {
  readonly element: HTMLVideoElement | HTMLCanvasElement;
  readonly lens: Lens;
  frameSize(): { w: number; h: number };
  /** вертикальный FOV для кадра w×h, градусы */
  vfovFor(w: number, h: number): number;
  grab(): Promise<GrabbedFrame>;
  stop(): void;
}

export class CameraError extends Error {
  constructor(
    public readonly code: 'denied' | 'not-found' | 'no-ultrawide' | 'insecure' | 'other',
    message: string,
  ) {
    super(message);
  }
}

export function vfovForFrame(longFov: number, w: number, h: number): number {
  if (h >= w) return longFov;
  return (2 * Math.atan(Math.tan((longFov * DEG) / 2) * (h / w))) / DEG;
}

export async function makePreview(src: CanvasImageSource, w: number, h: number): Promise<HTMLCanvasElement> {
  const ph = 256;
  const pw = Math.max(1, Math.round((w / h) * ph));
  const c = resizeTo(src, w, h, pw, ph);
  // мягкие края, чтобы кадры на сфере сливались
  const ctx = ctx2d(c);
  ctx.globalCompositeOperation = 'destination-out';
  const f = 0.1;
  const edges: [number, number, number, number, number, number, number, number][] = [
    [0, 0, pw * f, 0, 0, 0, pw * f, ph],
    [pw, 0, pw * (1 - f), 0, pw * (1 - f), 0, pw * f, ph],
    [0, 0, 0, ph * f, 0, 0, pw, ph * f],
    [0, ph, 0, ph * (1 - f), 0, ph * (1 - f), pw, ph * f],
  ];
  for (const [x0, y0, x1, y1, rx, ry, rw, rh] of edges) {
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, 'rgba(0,0,0,1)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(rx, ry, rw, rh);
  }
  ctx.globalCompositeOperation = 'source-over';
  return c;
}

const ULTRA_RE = /ultra ?wide|сверхшир|ультрашир|0[.,]5/i;
const FRONT_RE = /front|передн|фронт|user|selfie/i;
const SPECIAL_RE = /ultra|tele|dual|triple|двойн|тройн|desk|depth|сверхшир|телефото/i;

class VideoSource implements FrameSource {
  readonly element: HTMLVideoElement;
  constructor(
    private stream: MediaStream,
    readonly lens: Lens,
    private longFov: number,
  ) {
    const v = document.createElement('video');
    v.setAttribute('playsinline', '');
    v.setAttribute('muted', '');
    v.muted = true;
    v.autoplay = true;
    v.srcObject = stream;
    this.element = v;
  }

  async ready(): Promise<void> {
    const v = this.element;
    if (v.readyState < 2) {
      await new Promise<void>((resolve) => v.addEventListener('loadeddata', () => resolve(), { once: true }));
    }
    await v.play().catch(() => {});
  }

  frameSize() {
    return { w: this.element.videoWidth || 1080, h: this.element.videoHeight || 1440 };
  }

  vfovFor(w: number, h: number): number {
    return vfovForFrame(this.longFov, w, h);
  }

  async grab(): Promise<GrabbedFrame> {
    const v = this.element;
    const { w, h } = this.frameSize();
    const c = makeCanvas(w, h);
    ctx2d(c).drawImage(v, 0, 0, w, h); // кадр фиксируется синхронно
    const preview = await makePreview(c, w, h);
    const blob = await canvasToBlob(c, 'image/jpeg', 0.92);
    return { blob, preview, w, h };
  }

  stop(): void {
    this.stream.getTracks().forEach((t) => t.stop());
    this.element.srcObject = null;
  }
}

const BASE: MediaTrackConstraints = {
  facingMode: { ideal: 'environment' },
  width: { ideal: 1920 },
  height: { ideal: 1440 },
  frameRate: { ideal: 30 },
};

async function getStream(extra: MediaTrackConstraints = {}): Promise<MediaStream> {
  if (!window.isSecureContext) throw new CameraError('insecure', 'Камера работает только по HTTPS');
  if (!navigator.mediaDevices?.getUserMedia) throw new CameraError('not-found', 'Браузер не даёт доступ к камере');
  try {
    return await navigator.mediaDevices.getUserMedia({ video: { ...BASE, ...extra }, audio: false });
  } catch (e) {
    const name = (e as DOMException).name;
    if (name === 'NotAllowedError' || name === 'SecurityError') throw new CameraError('denied', 'Нет доступа к камере');
    if (name === 'NotFoundError' || name === 'OverconstrainedError') throw new CameraError('not-found', 'Камера не найдена');
    throw new CameraError('other', (e as Error).message || 'Не удалось открыть камеру');
  }
}

async function backCameras(): Promise<MediaDeviceInfo[]> {
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter((d) => d.kind === 'videoinput' && !FRONT_RE.test(d.label));
}

/**
 * Открывает заднюю камеру. Для 0.5× пытаемся найти сверхширокий модуль:
 * по названию устройства (iOS) или через zoom < 1 (часть Android).
 */
export async function openCamera(lens: Lens): Promise<FrameSource> {
  let stream = await getStream();
  let track = stream.getVideoTracks()[0];
  let longFov = LONG_SIDE_FOV[lens];

  if (lens === '1x') {
    // Виртуальные камеры iPhone (Dual/Triple) сами переключают объективы — это ломает FOV.
    if (SPECIAL_RE.test(track.label)) {
      const plain = (await backCameras()).find((d) => d.label && !SPECIAL_RE.test(d.label));
      if (plain && plain.deviceId) {
        stream.getTracks().forEach((t) => t.stop());
        stream = await getStream({ deviceId: { exact: plain.deviceId }, facingMode: undefined });
        track = stream.getVideoTracks()[0];
      }
    }
  } else {
    const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { zoom?: { min: number } };
    if (caps.zoom && caps.zoom.min < 1) {
      await track.applyConstraints({ advanced: [{ zoom: caps.zoom.min } as MediaTrackConstraintSet] });
      longFov = (2 * Math.atan(Math.tan((LONG_SIDE_FOV['1x'] * DEG) / 2) / caps.zoom.min)) / DEG;
    } else if (!ULTRA_RE.test(track.label)) {
      const ultra = (await backCameras()).find((d) => ULTRA_RE.test(d.label));
      if (!ultra) {
        stream.getTracks().forEach((t) => t.stop());
        throw new CameraError('no-ultrawide', 'Сверхширокая камера недоступна в браузере на этом телефоне');
      }
      stream.getTracks().forEach((t) => t.stop());
      stream = await getStream({ deviceId: { exact: ultra.deviceId }, facingMode: undefined });
    }
  }

  const src = new VideoSource(stream, lens, longFov);
  await src.ready();
  return src;
}
