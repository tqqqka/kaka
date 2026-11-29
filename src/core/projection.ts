/**
 * Геометрия панорамы. Единые соглашения для всего приложения:
 *
 * Мир: +Y — вверх, -Z — «вперёд» (центр панорамы), +X — вправо.
 * Камера (как в three.js): смотрит вдоль -Z, +Y — верх кадра, +X — право кадра.
 * Кватернион камеры поворачивает векторы из системы камеры в мировую.
 *
 * Эквиректангулярная проекция: u ∈ [0,1) — долгота, u = 0.5 соответствует -Z,
 * u растёт при повороте вправо (к +X). v ∈ [0,1]: 0 — зенит, 1 — надир.
 */

export type Vec3 = [number, number, number];
/** x, y, z, w */
export type Quat = [number, number, number, number];

export const DEG = Math.PI / 180;

export interface CamModel {
  /** ориентация камеры (камера → мир) */
  q: Quat;
  /** вертикальный угол обзора кадра, градусы */
  vfov: number;
  /** ширина / высота кадра */
  aspect: number;
}

export interface RGBAImage {
  data: Uint8ClampedArray | Uint8Array;
  w: number;
  h: number;
}

/** Матрица 3×3 (построчно), поворачивающая векторы камеры в мир. */
export function quatToMat3(q: Quat): Float64Array {
  const [x, y, z, w] = q;
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;
  return new Float64Array([
    1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy),
    2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx),
    2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy),
  ]);
}

export function mat3ToQuat(m: ArrayLike<number>): Quat {
  const m00 = m[0], m01 = m[1], m02 = m[2];
  const m10 = m[3], m11 = m[4], m12 = m[5];
  const m20 = m[6], m21 = m[7], m22 = m[8];
  const tr = m00 + m11 + m22;
  let x: number, y: number, z: number, w: number;
  if (tr > 0) {
    const s = 0.5 / Math.sqrt(tr + 1);
    w = 0.25 / s;
    x = (m21 - m12) * s;
    y = (m02 - m20) * s;
    z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }
  const n = Math.hypot(x, y, z, w) || 1;
  return [x / n, y / n, z / n, w / n];
}

export function transpose3(m: ArrayLike<number>): Float64Array {
  return new Float64Array([m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]);
}

export function mul3(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const r = new Float64Array(9);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
    }
  }
  return r;
}

/** Поворот на вектор (ax, ay, az) радиан (формула Родрига). */
export function rotVecMat3(ax: number, ay: number, az: number): Float64Array {
  const th = Math.hypot(ax, ay, az);
  if (th < 1e-12) return new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const kx = ax / th, ky = ay / th, kz = az / th;
  const c = Math.cos(th), s = Math.sin(th), t = 1 - c;
  return new Float64Array([
    t * kx * kx + c, t * kx * ky - s * kz, t * kx * kz + s * ky,
    t * kx * ky + s * kz, t * ky * ky + c, t * ky * kz - s * kx,
    t * kx * kz - s * ky, t * ky * kz + s * kx, t * kz * kz + c,
  ]);
}

/** Угол поворота, заданного матрицей, радианы. */
export function mat3Angle(m: ArrayLike<number>): number {
  const c = (m[0] + m[4] + m[8] - 1) / 2;
  return Math.acos(Math.max(-1, Math.min(1, c)));
}

export function quatMul(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatFromAxisAngle(x: number, y: number, z: number, angle: number): Quat {
  const n = Math.hypot(x, y, z) || 1;
  const s = Math.sin(angle / 2) / n;
  return [x * s, y * s, z * s, Math.cos(angle / 2)];
}

/** Направление взгляда камеры (её -Z) в мире. */
export function forwardOf(q: Quat): Vec3 {
  const m = quatToMat3(q);
  return [-m[2], -m[5], -m[8]];
}

/** Рысканье: 0 — смотрим на -Z, положительное — поворот вправо (к +X). */
export function yawOfDir(d: Vec3): number {
  return Math.atan2(d[0], -d[2]);
}

export function pitchOfDir(d: Vec3): number {
  return Math.asin(Math.max(-1, Math.min(1, d[1] / (Math.hypot(d[0], d[1], d[2]) || 1))));
}

/** Единичный вектор по рысканью и тангажу (радианы). */
export function dirFromYawPitch(yaw: number, pitch: number): Vec3 {
  const cp = Math.cos(pitch);
  return [cp * Math.sin(yaw), Math.sin(pitch), -cp * Math.cos(yaw)];
}

/**
 * Ориентация камеры, смотрящей по (yaw, pitch) без крена.
 * Совпадает с three.js Euler(pitch, -yaw, roll, 'YXZ').
 */
export function quatFromYawPitchRoll(yaw: number, pitch: number, roll = 0): Quat {
  const qy = quatFromAxisAngle(0, 1, 0, -yaw);
  const qx = quatFromAxisAngle(1, 0, 0, pitch);
  const qz = quatFromAxisAngle(0, 0, 1, roll);
  return quatMul(quatMul(qy, qx), qz);
}

export function uvToDir(u: number, v: number): Vec3 {
  const lon = (u - 0.5) * 2 * Math.PI;
  const lat = Math.PI / 2 - v * Math.PI;
  const cl = Math.cos(lat);
  return [cl * Math.sin(lon), Math.sin(lat), -cl * Math.cos(lon)];
}

export function dirToUV(x: number, y: number, z: number): [number, number] {
  const n = Math.hypot(x, y, z) || 1;
  let u = 0.5 + Math.atan2(x, -z) / (2 * Math.PI);
  if (u >= 1) u -= 1;
  const v = Math.acos(Math.max(-1, Math.min(1, y / n))) / Math.PI;
  return [u, v];
}

/** Тангенсы половинных углов обзора: [по горизонтали, по вертикали]. */
export function halfTans(cam: Pick<CamModel, 'vfov' | 'aspect'>): [number, number] {
  const tv = Math.tan((cam.vfov * DEG) / 2);
  return [tv * cam.aspect, tv];
}

/** Горизонтальный угол обзора (градусы) по вертикальному и соотношению сторон. */
export function hfovOf(vfov: number, aspect: number): number {
  return (2 * Math.atan(Math.tan((vfov * DEG) / 2) * aspect)) / DEG;
}

/** Билинейная выборка канала c (0..3) из RGBA-изображения. */
export function sampleBilinear(img: RGBAImage, fx: number, fy: number, out: Float64Array): void {
  const { w, h, data } = img;
  if (fx < 0) fx = 0; else if (fx > w - 1) fx = w - 1;
  if (fy < 0) fy = 0; else if (fy > h - 1) fy = h - 1;
  const x0 = fx | 0, y0 = fy | 0;
  const x1 = x0 + 1 < w ? x0 + 1 : x0;
  const y1 = y0 + 1 < h ? y0 + 1 : y0;
  const ax = fx - x0, ay = fy - y0;
  const i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
  const w00 = (1 - ax) * (1 - ay), w10 = ax * (1 - ay), w01 = (1 - ax) * ay, w11 = ax * ay;
  out[0] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
  out[1] = data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
  out[2] = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
}

/**
 * Рендер перспективного кадра из эквиректангулярной панорамы (на CPU).
 * Используется для превью в галерее и в тестах.
 */
export function renderPerspective(src: RGBAImage, cam: CamModel, w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  const m = quatToMat3(cam.q);
  const [th, tv] = halfTans(cam);
  const px = new Float64Array(3);
  for (let y = 0; y < h; y++) {
    const ny = 1 - ((y + 0.5) / h) * 2;
    for (let x = 0; x < w; x++) {
      const nx = ((x + 0.5) / w) * 2 - 1;
      const cx = nx * th, cy = ny * tv, cz = -1;
      const dx = m[0] * cx + m[1] * cy + m[2] * cz;
      const dy = m[3] * cx + m[4] * cy + m[5] * cz;
      const dz = m[6] * cx + m[7] * cy + m[8] * cz;
      const [u, v] = dirToUV(dx, dy, dz);
      sampleBilinearWrap(src, u * src.w - 0.5, v * src.h - 0.5, px);
      const o = (y * w + x) * 4;
      out[o] = px[0];
      out[o + 1] = px[1];
      out[o + 2] = px[2];
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Билинейная выборка с горизонтальным заворачиванием (для панорам). */
export function sampleBilinearWrap(img: RGBAImage, fx: number, fy: number, out: Float64Array): void {
  const { w, h, data } = img;
  if (fy < 0) fy = 0; else if (fy > h - 1) fy = h - 1;
  let x0 = Math.floor(fx);
  const ax = fx - x0;
  x0 = ((x0 % w) + w) % w;
  const x1 = x0 + 1 === w ? 0 : x0 + 1;
  const y0 = fy | 0;
  const y1 = y0 + 1 < h ? y0 + 1 : y0;
  const ay = fy - y0;
  const i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
  const w00 = (1 - ax) * (1 - ay), w10 = ax * (1 - ay), w01 = (1 - ax) * ay, w11 = ax * ay;
  out[0] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
  out[1] = data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
  out[2] = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
}
