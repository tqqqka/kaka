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
 *   3) коэффициенты экспозиции по каналам R, G, B — выравниваем
 *      яркость и баланс белого (ночью камера меняет их от кадра к кадру).
 */

export interface RefineShot {
  /** яркость 0..1, построчно */
  lum: Float32Array;
  /** тот же кадр в RGBA — для цветовой компенсации (необязательно) */
  rgb?: Uint8ClampedArray;
  w: number;
  h: number;
  cam: CamModel;
}

export type Gain3 = [number, number, number];

export interface RefineOptions {
  refineFov?: boolean;
  refineRotation?: boolean;
  /** этот кадр не двигаем — он задаёт систему координат */
  anchor?: number;
  onProgress?: (p: number) => void;
}

export interface RefineResult {
  cams: CamModel[];
  /** множители по каналам R, G, B */
  gains: Gain3[];
  fovScale: number;
  scoreBefore: number;
  scoreAfter: number;
}

interface State {
  lum: Float32Array;
  rgb: Uint8ClampedArray | null;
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
  /** цвет в точках выборки, 0..1, по 3 на точку */
  sc: Float32Array;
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
  const sx: number[] = [], sy: number[] = [], sl: number[] = [], sw: number[] = [], sc: number[] = [];
  for (let y = GRID >> 1; y < shot.h; y += GRID) {
    for (let x = GRID >> 1; x < shot.w; x += GRID) {
      const nx = ((x + 0.5) / shot.w) * 2 - 1;
      const ny = 1 - ((y + 0.5) / shot.h) * 2;
      const a = (1 - nx * nx) * (1 - ny * ny);
      sx.push(nx);
      sy.push(ny);
      sl.push(shot.lum[y * shot.w + x]);
      sw.push(a * a);
      if (shot.rgb) {
        const o = (y * shot.w + x) * 4;
        sc.push(shot.rgb[o] / 255, shot.rgb[o + 1] / 255, shot.rgb[o + 2] / 255);
      } else {
        const l = shot.lum[y * shot.w + x];
        sc.push(l, l, l);
      }
    }
  }
  return {
    lum: shot.lum, rgb: shot.rgb ?? null, w: shot.w, h: shot.h, cam: shot.cam,
    R, RT: transpose3(R), R0: R,
    th0, tv0,
    cx: -R[2], cy: -R[5], cz: -R[8],
    radius: Math.atan(Math.hypot(th0, tv0)),
    sx: Float32Array.from(sx), sy: Float32Array.from(sy), sl: Float32Array.from(sl), sw: Float32Array.from(sw),
    sc: Float32Array.from(sc),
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

function rgbAt(s: State, fx: number, fy: number, out: Float64Array): void {
  if (!s.rgb) {
    out[0] = out[1] = out[2] = lumAt(s, fx, fy);
    return;
  }
  const { w, h, rgb } = s;
  if (fx < 0) fx = 0; else if (fx > w - 1) fx = w - 1;
  if (fy < 0) fy = 0; else if (fy > h - 1) fy = h - 1;
  const x0 = fx | 0, y0 = fy | 0;
  const x1 = x0 + 1 < w ? x0 + 1 : x0, y1 = y0 + 1 < h ? y0 + 1 : y0;
  const ax = fx - x0, ay = fy - y0;
  const a = (y0 * w + x0) * 4, b = (y0 * w + x1) * 4, c = (y1 * w + x0) * 4, d = (y1 * w + x1) * 4;
  for (let ch = 0; ch < 3; ch++) {
    out[ch] =
      ((rgb[a + ch] * (1 - ax) + rgb[b + ch] * ax) * (1 - ay) + (rgb[c + ch] * (1 - ax) + rgb[d + ch] * ax) * ay) / 255;
  }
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

function solveRaw(A: number[][], B: number[]): number[] {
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
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
}

/** Коэффициенты экспозиции по каналам R, G, B (метод Брауна–Лоу). */
function computeGains(states: State[], scale: number): Gain3[] {
  const n = states.length;
  const A = [0, 1, 2].map(() => Array.from({ length: n }, () => new Array<number>(n).fill(0)));
  const B = [0, 1, 2].map(() => new Array<number>(n).fill(0));
  const sN2 = 0.04 * 0.04, sG2 = 0.1 * 0.1;
  const px = new Float64Array(3);
  for (let i = 0; i < n; i++) {
    const s = states[i];
    const R = s.R;
    const th = s.th0 * scale, tv = s.tv0 * scale;
    for (const j of s.neighbors) {
      if (j <= i) continue;
      const t = states[j];
      const T = t.RT;
      const si = [0, 0, 0], sj = [0, 0, 0];
      let cnt = 0;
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
        rgbAt(t, (nx + 1) * 0.5 * t.w - 0.5, (1 - ny) * 0.5 * t.h - 0.5, px);
        for (let c = 0; c < 3; c++) {
          si[c] += s.sc[k * 3 + c];
          sj[c] += px[c];
        }
        cnt++;
      }
      if (cnt < 30) continue;
      for (let c = 0; c < 3; c++) {
        const a = si[c] / cnt, b = sj[c] / cnt;
        const Ac = A[c], Bc = B[c];
        Ac[i][i] += cnt * (a * a / sN2 + 1 / sG2);
        Ac[j][j] += cnt * (b * b / sN2 + 1 / sG2);
        Ac[i][j] -= cnt * a * b / sN2;
        Ac[j][i] -= cnt * a * b / sN2;
        Bc[i] += cnt / sG2;
        Bc[j] += cnt / sG2;
      }
    }
  }
  const per = [0, 1, 2].map((c) => {
    for (let i = 0; i < n; i++) {
      if (A[c][i][i] === 0) { A[c][i][i] = 1; B[c][i] = 1; }
    }
    const g = solve(A[c], B[c]).map((v) => (Number.isFinite(v) && v > 0 ? v : 1));
    // У метода нет «эталона»: нормируем по медиане, чтобы большинство кадров
    // осталось как есть, а исправлялись выбивающиеся.
    const sorted = [...g].sort((a, b) => a - b);
    const med = sorted[sorted.length >> 1] || 1;
    return g.map((v) => Math.min(2.5, Math.max(0.4, v / med)));
  });
  return states.map((_, i) => [per[0][i], per[1][i], per[2][i]] as Gain3);
}

/** Яркостный множитель из канальных — для сравнения с опорной картой. */
export function lumGain(g: Gain3): number {
  return 0.299 * g[0] + 0.587 * g[1] + 0.114 * g[2];
}

/**
 * Попарная оценка: на какой малый поворот (в мировых осях) надо довернуть
 * кадр j, чтобы он лучше всего совпал с кадром i в зоне перекрытия.
 */
function estimatePair(
  states: State[],
  i: number,
  j: number,
  scale: number,
  maxDeg: number,
): { w: [number, number, number]; ncc: number; n: number } | null {
  const s = states[i], t = states[j];
  const R = s.R;
  const th = s.th0 * scale, tv = s.tv0 * scale;
  const tth = t.th0 * scale, ttv = t.tv0 * scale;
  // направления точек кадра i, которые лежат в кадре j или рядом с ним
  const dirs: number[] = [], li: number[] = [], wi: number[] = [];
  for (let k = 0; k < s.sx.length; k++) {
    const cx = s.sx[k] * th, cy = s.sy[k] * tv;
    const dx = R[0] * cx + R[1] * cy - R[2];
    const dy = R[3] * cx + R[4] * cy - R[5];
    const dz = R[6] * cx + R[7] * cy - R[8];
    const T = t.RT;
    const qz = T[6] * dx + T[7] * dy + T[8] * dz;
    if (qz > -1e-6) continue;
    const iz = -1 / qz;
    const nx = ((T[0] * dx + T[1] * dy + T[2] * dz) * iz) / tth;
    const ny = ((T[3] * dx + T[4] * dy + T[5] * dz) * iz) / ttv;
    if (Math.abs(nx) > 1.3 || Math.abs(ny) > 1.3) continue;
    const n = Math.hypot(dx, dy, dz);
    dirs.push(dx / n, dy / n, dz / n);
    li.push(s.sl[k]);
    wi.push(s.sw[k]);
  }
  if (li.length < 80) return null;

  const RjT = t.RT;
  const score = (w: [number, number, number]) => {
    const M = mul3(RjT, transpose3(rotVecMat3(w[0], w[1], w[2])));
    let W = 0, Sx = 0, Sy = 0, Sxx = 0, Syy = 0, Sxy = 0, n = 0;
    for (let k = 0; k < li.length; k++) {
      const dx = dirs[k * 3], dy = dirs[k * 3 + 1], dz = dirs[k * 3 + 2];
      const qz = M[6] * dx + M[7] * dy + M[8] * dz;
      if (qz > -1e-6) continue;
      const iz = -1 / qz;
      const nx = ((M[0] * dx + M[1] * dy + M[2] * dz) * iz) / tth;
      if (nx <= -EDGE || nx >= EDGE) continue;
      const ny = ((M[3] * dx + M[4] * dy + M[5] * dz) * iz) / ttv;
      if (ny <= -EDGE || ny >= EDGE) continue;
      const a = (1 - nx * nx) * (1 - ny * ny);
      const wg = wi[k] * a * a;
      const lj = lumAt(t, (nx + 1) * 0.5 * t.w - 0.5, (1 - ny) * 0.5 * t.h - 0.5);
      const l = li[k];
      W += wg; Sx += wg * l; Sy += wg * lj; Sxx += wg * l * l; Syy += wg * lj * lj; Sxy += wg * l * lj;
      n++;
    }
    if (n < 60 || W <= 0) return null;
    const mx = Sx / W, my = Sy / W;
    const vx = Sxx / W - mx * mx, vy = Syy / W - my * my;
    if (vx < 2e-4 || vy < 2e-4) return null;
    return { ncc: (Sxy / W - mx * my) / Math.sqrt(vx * vy), n };
  };

  let w: [number, number, number] = [0, 0, 0];
  let best = score(w);
  if (!best) return null;
  const lim = maxDeg * DEG;
  for (const step of [1.6, 0.8, 0.4, 0.2, 0.1]) {
    if (step > maxDeg) continue;
    for (let iter = 0; iter < 4; iter++) {
      let improved = false;
      for (let axis = 0; axis < 3; axis++) {
        for (const sign of [1, -1]) {
          const c: [number, number, number] = [w[0], w[1], w[2]];
          c[axis] += sign * step * DEG;
          if (Math.hypot(c[0], c[1], c[2]) > lim) continue;
          const e = score(c);
          if (e && e.ncc > best.ncc + 1e-5) {
            best = e;
            w = c;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }
  }
  return { w, ncc: best.ncc, n: best.n };
}

/**
 * Один раунд выравнивания: меряем сдвиги всех пар соседей,
 * затем находим поправки всех кадров сразу (метод наименьших квадратов),
 * чтобы они согласовались между собой. Опорный кадр не двигается.
 */
function alignRound(states: State[], scale: number, anchor: number, maxDeg: number, progress: (p: number) => void): void {
  const n = states.length;
  const pairs: { i: number; j: number; w: [number, number, number]; weight: number }[] = [];
  let done = 0;
  const total = states.reduce((k, s, i) => k + s.neighbors.filter((j) => j > i).length, 0) || 1;
  for (let i = 0; i < n; i++) {
    for (const j of states[i].neighbors) {
      if (j <= i) continue;
      const e = estimatePair(states, i, j, scale, maxDeg);
      done++;
      if (done % 8 === 0) progress(done / total);
      if (!e || e.ncc < 0.4) continue;
      pairs.push({ i, j, w: e.w, weight: (e.n / 100) * e.ncc * e.ncc });
    }
  }
  if (pairs.length === 0) return;

  // ω_j − ω_i ≈ δ_ij по каждой оси; слабая привязка к исходным значениям гироскопа
  const lambda = 0.05;
  const omega: number[][] = [[], [], []];
  for (let axis = 0; axis < 3; axis++) {
    const A = Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => (r === c ? lambda : 0)));
    const B = new Array<number>(n).fill(0);
    for (const p of pairs) {
      A[p.i][p.i] += p.weight;
      A[p.j][p.j] += p.weight;
      A[p.i][p.j] -= p.weight;
      A[p.j][p.i] -= p.weight;
      B[p.j] += p.weight * p.w[axis];
      B[p.i] -= p.weight * p.w[axis];
    }
    A[anchor][anchor] += 1e6;
    omega[axis] = solveRaw(A, B);
  }
  for (let i = 0; i < n; i++) {
    if (i === anchor) continue;
    const w = [omega[0][i], omega[1][i], omega[2][i]];
    if (!w.every(Number.isFinite)) continue;
    const s = states[i];
    const cand = mul3(rotVecMat3(w[0], w[1], w[2]), s.R);
    if (mat3Angle(mul3(transpose3(s.R0), cand)) > 10 * DEG) continue;
    s.R = cand;
    s.RT = transpose3(cand);
  }
  progress(1);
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
    const coarse = [0.76, 0.8, 0.84, 0.88, 0.91, 0.94, 0.97, 1.03, 1.06, 1.09, 1.12, 1.16, 1.2];
    coarse.forEach((sc, k) => { tryScale(sc); progress(0.05 + (0.2 * (k + 1)) / coarse.length); });
    const center = scale;
    for (const d of [-0.02, -0.01, 0.01, 0.02]) tryScale(center + d);
  }
  progress(0.3);

  if (opts.refineRotation !== false) {
    const rounds = [8, 4, 2, 1, 1];
    for (let r = 0; r < rounds.length; r++) {
      alignRound(states, scale, anchor, rounds[r], (p) => progress(0.3 + (0.65 * (r + p)) / rounds.length));
      // после грубого выравнивания уточняем угол обзора ещё раз — теперь он меряется точнее
      if (r === 1 && opts.refineFov !== false && states.length >= 3) {
        let best = totalScore(states, scale);
        const center = scale;
        for (const d of [-0.015, -0.01, -0.005, 0.005, 0.01, 0.015]) {
          const v = totalScore(states, center + d);
          if (v > best + 1e-5) { best = v; scale = center + d; }
        }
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
