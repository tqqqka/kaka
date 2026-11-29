import {
  DEG,
  halfTans,
  mat3Angle,
  mat3ToQuat,
  mul3,
  quatToMat3,
  rotVecMat3,
  transpose3,
  type CamModel,
} from './projection';

/**
 * Уточнение ориентаций кадров по изображению.
 *
 * Гироскоп даёт ориентацию с ошибкой в 1–3°, этого хватает для наведения,
 * но на швах видно «двоение». Здесь мы сравниваем перекрывающиеся кадры
 * (нормированная корреляция яркости) и подбираем:
 *   1) общий масштаб угла обзора (точный FOV камеры браузер не сообщает);
 *   2) небольшие повороты каждого кадра;
 *   3) коэффициенты экспозиции, чтобы выровнять яркость между кадрами.
 */

export interface RefineShot {
  /** яркость 0..1, построчно */
  lum: Float32Array;
  w: number;
  h: number;
  cam: CamModel;
}

export interface RefineOptions {
  refineFov?: boolean;
  refineRotation?: boolean;
  /** этот кадр не двигаем — он задаёт систему координат */
  anchor?: number;
  onProgress?: (p: number) => void;
}

export interface RefineResult {
  cams: CamModel[];
  gains: number[];
  fovScale: number;
  scoreBefore: number;
  scoreAfter: number;
}

interface State {
  lum: Float32Array;
  w: number;
  h: number;
  cam: CamModel;
  R: Float64Array;
  RT: Float64Array;
  R0: Float64Array;
  th0: number;
  tv0: number;
  cx: number;
  cy: number;
  cz: number;
  radius: number;
  sx: Float32Array;
  sy: Float32Array;
  sl: Float32Array;
  sw: Float32Array;
  neighbors: number[];
}

interface Score {
  ncc: number;
  weight: number;
}

const GRID = 3;
const EDGE = 0.97;

function buildState(shot: RefineShot): State {
  const R = quatToMat3(shot.cam.q);
  const [th0, tv0] = halfTans(shot.cam);
  const sx: number[] = [], sy: number[] = [], sl: number[] = [], sw: number[] = [];
  for (let y = GRID >> 1; y < shot.h; y += GRID) {
    for (let x = GRID >> 1; x < shot.w; x += GRID) {
      const nx = ((x + 0.5) / shot.w) * 2 - 1;
      const ny = 1 - ((y + 0.5) / shot.h) * 2;
      const a = (1 - nx * nx) * (1 - ny * ny);
      sx.push(nx);
      sy.push(ny);
      sl.push(shot.lum[y * shot.w + x]);
      sw.push(a * a);
    }
  }
  return {
    lum: shot.lum, w: shot.w, h: shot.h, cam: shot.cam,
    R, RT: transpose3(R), R0: R,
    th0, tv0,
    cx: -R[2], cy: -R[5], cz: -R[8],
    radius: Math.atan(Math.hypot(th0, tv0)),
    sx: Float32Array.from(sx), sy: Float32Array.from(sy), sl: Float32Array.from(sl), sw: Float32Array.from(sw),
    neighbors: [],
  };
}

function lumAt(s: State, fx: number, fy: number): number {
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

/** Корреляция кадра i (с матрицей R) со смесью соседних кадров. */
function evaluate(states: State[], i: number, R: Float64Array, scale: number): Score | null {
  const s = states[i];
  const th = s.th0 * scale, tv = s.tv0 * scale;
  let W = 0, Sx = 0, Sy = 0, Sxx = 0, Syy = 0, Sxy = 0, n = 0;
  const nb = s.neighbors;
  for (let k = 0; k < s.sx.length; k++) {
    const cx = s.sx[k] * th, cy = s.sy[k] * tv;
    const dx = R[0] * cx + R[1] * cy - R[2];
    const dy = R[3] * cx + R[4] * cy - R[5];
    const dz = R[6] * cx + R[7] * cy - R[8];
    let num = 0, den = 0;
    for (let q = 0; q < nb.length; q++) {
      const t = states[nb[q]];
      const T = t.RT;
      const qz = T[6] * dx + T[7] * dy + T[8] * dz;
      if (qz > -1e-6) continue;
      const iz = -1 / qz;
      const nx = ((T[0] * dx + T[1] * dy + T[2] * dz) * iz) / (t.th0 * scale);
      if (nx <= -EDGE || nx >= EDGE) continue;
      const ny = ((T[3] * dx + T[4] * dy + T[5] * dz) * iz) / (t.tv0 * scale);
      if (ny <= -EDGE || ny >= EDGE) continue;
      const a = (1 - nx * nx) * (1 - ny * ny);
      const wt = a * a;
      num += wt * lumAt(t, (nx + 1) * 0.5 * t.w - 0.5, (1 - ny) * 0.5 * t.h - 0.5);
      den += wt;
    }
    if (den < 1e-3) continue;
    const m = num / den;
    const l = s.sl[k];
    const wg = Math.min(s.sw[k], den);
    W += wg; Sx += wg * l; Sy += wg * m; Sxx += wg * l * l; Syy += wg * m * m; Sxy += wg * l * m;
    n++;
  }
  if (n < 60 || W <= 0) return null;
  const mx = Sx / W, my = Sy / W;
  const vx = Sxx / W - mx * mx, vy = Syy / W - my * my;
  if (vx < 2e-4 || vy < 2e-4) return null;
  return { ncc: (Sxy / W - mx * my) / Math.sqrt(vx * vy), weight: W };
}

function totalScore(states: State[], scale: number): number {
  let sum = 0, wsum = 0;
  for (let i = 0; i < states.length; i++) {
    const e = evaluate(states, i, states[i].R, scale);
    if (!e) continue;
    sum += e.ncc * e.weight;
    wsum += e.weight;
  }
  return wsum > 0 ? sum / wsum : 0;
}

function solve(A: number[][], B: number[]): number[] {
  const n = B.length;
  const M = A.map((row, i) => [...row, B[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c];
    if (Math.abs(d) < 1e-12) continue;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / d;
      if (f === 0) continue;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 1 : row[n] / row[i]));
}

/** Коэффициенты экспозиции (метод Брауна–Лоу). */
function computeGains(states: State[], scale: number): number[] {
  const n = states.length;
  const A = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const B = new Array<number>(n).fill(0);
  const sN2 = 0.04 * 0.04, sG2 = 0.1 * 0.1;
  for (let i = 0; i < n; i++) {
    const s = states[i];
    const R = s.R;
    const th = s.th0 * scale, tv = s.tv0 * scale;
    for (const j of s.neighbors) {
      if (j <= i) continue;
      const t = states[j];
      const T = t.RT;
      let si = 0, sj = 0, cnt = 0;
      for (let k = 0; k < s.sx.length; k++) {
        const cx = s.sx[k] * th, cy = s.sy[k] * tv;
        const dx = R[0] * cx + R[1] * cy - R[2];
        const dy = R[3] * cx + R[4] * cy - R[5];
        const dz = R[6] * cx + R[7] * cy - R[8];
        const qz = T[6] * dx + T[7] * dy + T[8] * dz;
        if (qz > -1e-6) continue;
        const iz = -1 / qz;
        const nx = ((T[0] * dx + T[1] * dy + T[2] * dz) * iz) / (t.th0 * scale);
        if (nx <= -EDGE || nx >= EDGE) continue;
        const ny = ((T[3] * dx + T[4] * dy + T[5] * dz) * iz) / (t.tv0 * scale);
        if (ny <= -EDGE || ny >= EDGE) continue;
        si += s.sl[k];
        sj += lumAt(t, (nx + 1) * 0.5 * t.w - 0.5, (1 - ny) * 0.5 * t.h - 0.5);
        cnt++;
      }
      if (cnt < 30) continue;
      const a = si / cnt, b = sj / cnt;
      A[i][i] += cnt * (a * a / sN2 + 1 / sG2);
      A[j][j] += cnt * (b * b / sN2 + 1 / sG2);
      A[i][j] -= cnt * a * b / sN2;
      A[j][i] -= cnt * a * b / sN2;
      B[i] += cnt / sG2;
      B[j] += cnt / sG2;
    }
  }
  for (let i = 0; i < n; i++) {
    if (A[i][i] === 0) { A[i][i] = 1; B[i] = 1; }
  }
  return solve(A, B).map((g) => (Number.isFinite(g) ? Math.min(1.6, Math.max(0.6, g)) : 1));
}

export function refine(shots: RefineShot[], opts: RefineOptions = {}): RefineResult {
  const progress = opts.onProgress ?? (() => {});
  const anchor = opts.anchor ?? 0;
  const states = shots.map(buildState);

  // соседи — кадры, которые могут перекрываться (с запасом на ошибку FOV)
  for (let i = 0; i < states.length; i++) {
    const a = states[i];
    for (let j = 0; j < states.length; j++) {
      if (i === j) continue;
      const b = states[j];
      const ang = Math.acos(Math.max(-1, Math.min(1, a.cx * b.cx + a.cy * b.cy + a.cz * b.cz)));
      if (ang < (a.radius + b.radius) * 1.1) a.neighbors.push(j);
    }
  }

  let scale = 1;
  const scoreBefore = totalScore(states, 1);
  progress(0.05);

  if (opts.refineFov !== false && states.length >= 3) {
    let best = scoreBefore;
    const tryScale = (sc: number) => {
      const v = totalScore(states, sc);
      if (v > best + 1e-4) { best = v; scale = sc; }
    };
    const coarse = [0.88, 0.91, 0.94, 0.97, 1.03, 1.06, 1.09, 1.12];
    coarse.forEach((sc, k) => { tryScale(sc); progress(0.05 + (0.2 * (k + 1)) / coarse.length); });
    const center = scale;
    for (const d of [-0.02, -0.01, 0.01, 0.02]) tryScale(center + d);
  }
  progress(0.3);

  if (opts.refineRotation !== false) {
    const steps = [1.2, 0.6, 0.3, 0.15];
    const passes = 2;
    const order = states.map((_, i) => i).filter((i) => i !== anchor);
    let done = 0;
    const total = order.length * passes;
    for (let pass = 0; pass < passes; pass++) {
      for (const i of order) {
        const s = states[i];
        let Rc = s.R;
        let best = evaluate(states, i, Rc, scale);
        if (best) {
          for (const step of steps) {
            for (let iter = 0; iter < 3; iter++) {
              let improved = false;
              for (let axis = 0; axis < 3; axis++) {
                for (const sign of [1, -1]) {
                  const rv: [number, number, number] = [0, 0, 0];
                  rv[axis] = sign * step * DEG;
                  const cand = mul3(Rc, rotVecMat3(rv[0], rv[1], rv[2]));
                  if (mat3Angle(mul3(transpose3(s.R0), cand)) > 8 * DEG) continue;
                  const e = evaluate(states, i, cand, scale);
                  if (e && e.ncc > best.ncc + 1e-4) {
                    best = e;
                    Rc = cand;
                    improved = true;
                  }
                }
              }
              if (!improved) break;
            }
          }
          s.R = Rc;
          s.RT = transpose3(Rc);
        }
        done++;
        progress(0.3 + (0.65 * done) / total);
      }
    }
  }

  const gains = computeGains(states, scale);
  const scoreAfter = totalScore(states, scale);
  progress(1);

  const cams = states.map((s) => ({
    q: mat3ToQuat(s.R),
    vfov: (2 * Math.atan(s.tv0 * scale)) / DEG,
    aspect: s.cam.aspect,
  }));
  return { cams, gains, fovScale: scale, scoreBefore, scoreAfter };
}
