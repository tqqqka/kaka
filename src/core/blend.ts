import { halfTans, quatToMat3, transpose3, type CamModel, type RGBAImage } from './projection';

/** Уменьшенная яркость кадра — для опорной карты против «призраков». */
export interface SmallLum {
  lum: Float32Array;
  w: number;
  h: number;
}

/**
 * Размытие яркости для детектора призраков: остаточные сдвиги краёв
 * на доли градуса не должны считаться «призраком», а человек — должен.
 */
export function blurLum(s: SmallLum, radius = 2): SmallLum {
  const { w, h } = s;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0, n = 0;
      for (let k = -radius; k <= radius; k++) {
        const xx = x + k;
        if (xx < 0 || xx >= w) continue;
        sum += s.lum[y * w + xx];
        n++;
      }
      tmp[y * w + x] = sum / n;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0, n = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = y + k;
        if (yy < 0 || yy >= h) continue;
        sum += tmp[yy * w + x];
        n++;
      }
      out[y * w + x] = sum / n;
    }
  }
  return { lum: out, w, h };
}

/** Степень, в которую возводится вес «центральности»: больше — уже шов. */
export const BLEND_POWER = 4;

/** Опорная карта: для каждой точки — яркость самого «центрального» кадра. */
export interface GhostReference {
  ref: Float32Array;
  RW: number;
  RH: number;
}

/** Данные кадра для подавления призраков при добавлении в накопитель. */
export interface GhostInfo extends GhostReference {
  small: SmallLum;
  lumGain: number;
}

function lumBilinear(s: SmallLum, fx: number, fy: number): number {
  const { w, h, lum } = s;
  if (fx < 0) fx = 0; else if (fx > w - 1) fx = w - 1;
  if (fy < 0) fy = 0; else if (fy > h - 1) fy = h - 1;
  const x0 = fx | 0, y0 = fy | 0;
  const x1 = x0 + 1 < w ? x0 + 1 : x0, y1 = y0 + 1 < h ? y0 + 1 : y0;
  const ax = fx - x0, ay = fy - y0;
  return (
    (lum[y0 * w + x0] * (1 - ax) + lum[y0 * w + x1] * ax) * (1 - ay) +
    (lum[y1 * w + x0] * (1 - ax) + lum[y1 * w + x1] * ax) * ay
  );
}

/**
 * Строит опорную карту «без призраков»: каждую точку панорамы берём
 * из одного кадра — того, в чей центр она ближе всего попадает.
 * Потом при смешивании кадры, которые с ней не согласны (там прошёл человек,
 * или предмет сдвинулся из-за параллакса), почти не учитываются.
 */
export function buildGhostReference(
  shots: SmallLum[],
  cams: CamModel[],
  lumGains: number[],
  RW = 1024,
  RH = 512,
): GhostReference {
  const ref = new Float32Array(RW * RH).fill(-1);
  const best = new Float32Array(RW * RH);
  const sinLon = new Float64Array(RW), cosLon = new Float64Array(RW);
  for (let x = 0; x < RW; x++) {
    const lon = ((x + 0.5) / RW - 0.5) * 2 * Math.PI;
    sinLon[x] = Math.sin(lon);
    cosLon[x] = Math.cos(lon);
  }
  for (let i = 0; i < shots.length; i++) {
    const R = transpose3(quatToMat3(cams[i].q));
    const [th, tv] = halfTans(cams[i]);
    const s = shots[i];
    for (let y = 0; y < RH; y++) {
      const lat = Math.PI / 2 - ((y + 0.5) / RH) * Math.PI;
      const sl = Math.sin(lat), cl = Math.cos(lat);
      for (let x = 0; x < RW; x++) {
        const dx = cl * sinLon[x], dy = sl, dz = -cl * cosLon[x];
        const cz = R[6] * dx + R[7] * dy + R[8] * dz;
        if (cz > -1e-6) continue;
        const iz = -1 / cz;
        const nx = ((R[0] * dx + R[1] * dy + R[2] * dz) * iz) / th;
        if (nx <= -1 || nx >= 1) continue;
        const ny = ((R[3] * dx + R[4] * dy + R[5] * dz) * iz) / tv;
        if (ny <= -1 || ny >= 1) continue;
        const a = (1 - nx * nx) * (1 - ny * ny);
        const p = y * RW + x;
        if (a > best[p]) {
          best[p] = a;
          ref[p] = lumGains[i] * lumBilinear(s, (nx + 1) * 0.5 * s.w - 0.5, (1 - ny) * 0.5 * s.h - 0.5);
        }
      }
    }
  }
  return { ref, RW, RH };
}

/** Насколько кадр может отличаться от опорной карты, прежде чем его вес начнёт падать. */
const GHOST_TOLERANCE = 0.06;

/**
 * Накопитель эквиректангулярной панорамы.
 *
 * Кадры добавляются по одному (в памяти держится только текущий кадр),
 * каждый пиксель панорамы — взвешенное среднее кадров, которые его видят.
 * Вес резко убывает к краям кадра (узкие швы), а с опорной картой
 * ещё и подавляются кадры с «призраками».
 */
export class Accumulator {
  readonly W: number;
  readonly H: number;
  private acc: Float32Array;
  private wsum: Float32Array;
  private sinLon: Float64Array;
  private cosLon: Float64Array;
  private power: number;

  constructor(W: number, H: number, power = BLEND_POWER) {
    this.W = W;
    this.H = H;
    this.power = power;
    this.acc = new Float32Array(W * H * 3);
    this.wsum = new Float32Array(W * H);
    this.sinLon = new Float64Array(W);
    this.cosLon = new Float64Array(W);
    for (let x = 0; x < W; x++) {
      const lon = ((x + 0.5) / W - 0.5) * 2 * Math.PI;
      this.sinLon[x] = Math.sin(lon);
      this.cosLon[x] = Math.cos(lon);
    }
  }

  add(img: RGBAImage, cam: CamModel, gain: number | ArrayLike<number> = 1, ghost?: GhostInfo): void {
    const { W, H, acc, wsum, sinLon, cosLon, power } = this;
    const gr = typeof gain === 'number' ? gain : gain[0];
    const gg = typeof gain === 'number' ? gain : gain[1];
    const gb = typeof gain === 'number' ? gain : gain[2];
    let refX: Int32Array | null = null;
    if (ghost) {
      refX = new Int32Array(W);
      for (let x = 0; x < W; x++) refX[x] = Math.min(ghost.RW - 1, ((x * ghost.RW) / W) | 0);
    }
    const invTol = 1 / GHOST_TOLERANCE;
    const R = transpose3(quatToMat3(cam.q)); // мир → камера
    const [th, tv] = halfTans(cam);
    const iw = img.w, ih = img.h, data = img.data;

    // Центр кадра и угловой радиус — чтобы обходить только нужную часть панорамы.
    const fx = -R[6], fy = -R[7], fz = -R[8];
    const lat0 = Math.asin(Math.max(-1, Math.min(1, fy)));
    const lon0 = Math.atan2(fx, -fz);
    const r = Math.atan(Math.hypot(th, tv)) + 0.02;
    const latMax = Math.min(Math.PI / 2, lat0 + r);
    const latMin = Math.max(-Math.PI / 2, lat0 - r);
    const y0 = Math.max(0, Math.floor(((Math.PI / 2 - latMax) / Math.PI) * H));
    const y1 = Math.min(H - 1, Math.ceil(((Math.PI / 2 - latMin) / Math.PI) * H));

    let fullLon = latMax >= Math.PI / 2 - 1e-6 || latMin <= -Math.PI / 2 + 1e-6;
    let xStart = 0, xCount = W;
    if (!fullLon) {
      const s = Math.sin(r) / Math.cos(lat0);
      if (s >= 1) fullLon = true;
      else {
        const dLon = Math.asin(s) + 0.01;
        const uA = (lon0 - dLon) / (2 * Math.PI) + 0.5;
        xStart = Math.floor(uA * W);
        xCount = Math.min(W, Math.ceil(((2 * dLon) / (2 * Math.PI)) * W) + 2);
      }
    }

    const r00 = R[0], r01 = R[1], r02 = R[2];
    const r10 = R[3], r11 = R[4], r12 = R[5];
    const r20 = R[6], r21 = R[7], r22 = R[8];
    const sx = 0.5 * iw, sy = 0.5 * ih;

    for (let y = y0; y <= y1; y++) {
      const lat = Math.PI / 2 - ((y + 0.5) / H) * Math.PI;
      const sl = Math.sin(lat), cl = Math.cos(lat);
      const row = y * W;
      const refRow = ghost ? Math.min(ghost.RH - 1, ((y * ghost.RH) / H) | 0) * ghost.RW : 0;
      for (let k = 0; k < xCount; k++) {
        let x = xStart + k;
        if (x < 0) x += W; else if (x >= W) x -= W;
        const dx = cl * sinLon[x], dy = sl, dz = -cl * cosLon[x];
        const cz = r20 * dx + r21 * dy + r22 * dz;
        if (cz > -1e-6) continue;
        const iz = -1 / cz;
        const nx = ((r00 * dx + r01 * dy + r02 * dz) * iz) / th;
        if (nx <= -1 || nx >= 1) continue;
        const ny = ((r10 * dx + r11 * dy + r12 * dz) * iz) / tv;
        if (ny <= -1 || ny >= 1) continue;
        const a = (1 - nx * nx) * (1 - ny * ny);
        let wt = power === 4 ? a * a * a * a : power === 2 ? a * a : Math.pow(a, power);
        if (ghost) {
          const r = ghost.ref[refRow + refX![x]];
          if (r >= 0) {
            const ls = ghost.lumGain * lumBilinear(ghost.small, (nx + 1) * 0.5 * ghost.small.w - 0.5, (1 - ny) * 0.5 * ghost.small.h - 0.5);
            const d = (ls - r) * invTol;
            const d2 = d * d;
            wt /= 1 + d2 * d2;
          }
        }

        // билинейная выборка
        let px = (nx + 1) * sx - 0.5, py = (1 - ny) * sy - 0.5;
        if (px < 0) px = 0; else if (px > iw - 1) px = iw - 1;
        if (py < 0) py = 0; else if (py > ih - 1) py = ih - 1;
        const ix = px | 0, iy = py | 0;
        const ix1 = ix + 1 < iw ? ix + 1 : ix, iy1 = iy + 1 < ih ? iy + 1 : iy;
        const ax = px - ix, ay = py - iy;
        const i00 = (iy * iw + ix) * 4, i10 = (iy * iw + ix1) * 4;
        const i01 = (iy1 * iw + ix) * 4, i11 = (iy1 * iw + ix1) * 4;
        const w00 = (1 - ax) * (1 - ay), w10 = ax * (1 - ay), w01 = (1 - ax) * ay, w11 = ax * ay;
        const o = (row + x) * 3;
        acc[o] += wt * gr * (data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11);
        acc[o + 1] += wt * gg * (data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11);
        acc[o + 2] += wt * gb * (data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11);
        wsum[row + x] += wt;
      }
    }
  }

  /** Доля пикселей панорамы, покрытых хотя бы одним кадром. */
  coverage(): number {
    let n = 0;
    for (let i = 0; i < this.wsum.length; i++) if (this.wsum[i] > 0) n++;
    return n / this.wsum.length;
  }

  /** Нормирует, заполняет дыры и возвращает RGBA. Накопитель после этого не используется. */
  finish(): { rgba: Uint8ClampedArray; coverage: number } {
    const { W, H, acc, wsum } = this;
    const n = W * H;
    let covered = 0;
    for (let i = 0; i < n; i++) {
      const w = wsum[i];
      if (w > 0) {
        const inv = 1 / w;
        acc[i * 3] *= inv;
        acc[i * 3 + 1] *= inv;
        acc[i * 3 + 2] *= inv;
        wsum[i] = 1;
        covered++;
      } else {
        wsum[i] = 0;
      }
    }
    if (covered < n) pushPullFill(acc, wsum, W, H);

    const rgba = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) {
      rgba[i * 4] = acc[i * 3];
      rgba[i * 4 + 1] = acc[i * 3 + 1];
      rgba[i * 4 + 2] = acc[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    }
    return { rgba, coverage: covered / n };
  }
}

/**
 * Заполнение непокрытых участков (например, если не сняли надир)
 * методом push-pull: усредняем вниз по пирамиде, затем интерполируем обратно.
 * mask: 1 — пиксель известен, 0 — дыра. Работает на месте.
 */
export function pushPullFill(rgb: Float32Array, mask: Float32Array, w: number, h: number): void {
  let holes = 0;
  for (let i = 0; i < w * h; i++) if (mask[i] === 0) holes++;
  if (holes === 0) return;

  if (w <= 2 || h <= 2) {
    let r = 0, g = 0, b = 0, k = 0;
    for (let i = 0; i < w * h; i++) {
      if (mask[i] > 0) { r += rgb[i * 3]; g += rgb[i * 3 + 1]; b += rgb[i * 3 + 2]; k++; }
    }
    if (k === 0) { r = g = b = 40; k = 1; }
    for (let i = 0; i < w * h; i++) {
      if (mask[i] === 0) { rgb[i * 3] = r / k; rgb[i * 3 + 1] = g / k; rgb[i * 3 + 2] = b / k; mask[i] = 1; }
    }
    return;
  }

  const w2 = Math.ceil(w / 2), h2 = Math.ceil(h / 2);
  const rgb2 = new Float32Array(w2 * h2 * 3);
  const m2 = new Float32Array(w2 * h2);
  for (let y = 0; y < h; y++) {
    const y2 = y >> 1;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const m = mask[i];
      if (m === 0) continue;
      const j = y2 * w2 + (x >> 1);
      rgb2[j * 3] += rgb[i * 3];
      rgb2[j * 3 + 1] += rgb[i * 3 + 1];
      rgb2[j * 3 + 2] += rgb[i * 3 + 2];
      m2[j] += 1;
    }
  }
  for (let j = 0; j < w2 * h2; j++) {
    if (m2[j] > 0) {
      const inv = 1 / m2[j];
      rgb2[j * 3] *= inv; rgb2[j * 3 + 1] *= inv; rgb2[j * 3 + 2] *= inv;
      m2[j] = 1;
    }
  }
  pushPullFill(rgb2, m2, w2, h2);

  for (let y = 0; y < h; y++) {
    let fy = (y + 0.5) / 2 - 0.5;
    if (fy < 0) fy = 0; else if (fy > h2 - 1) fy = h2 - 1;
    const yA = fy | 0, yB = yA + 1 < h2 ? yA + 1 : yA, ay = fy - yA;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (mask[i] !== 0) continue;
      let fx = (x + 0.5) / 2 - 0.5;
      if (fx < 0) fx = 0; else if (fx > w2 - 1) fx = w2 - 1;
      const xA = fx | 0, xB = xA + 1 < w2 ? xA + 1 : xA, ax = fx - xA;
      const a = (yA * w2 + xA) * 3, b = (yA * w2 + xB) * 3, c = (yB * w2 + xA) * 3, d = (yB * w2 + xB) * 3;
      for (let ch = 0; ch < 3; ch++) {
        rgb[i * 3 + ch] =
          (rgb2[a + ch] * (1 - ax) + rgb2[b + ch] * ax) * (1 - ay) + (rgb2[c + ch] * (1 - ax) + rgb2[d + ch] * ax) * ay;
      }
      mask[i] = 1;
    }
  }
}
