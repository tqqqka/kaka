import { DEG, dirFromYawPitch } from './projection';

/**
 * Процедурная демо-панорама: небо с солнцем и облаками, горы, столбы
 * и плиточная площадка. Её видно в галерее при первом запуске, и она же
 * служит «миром» в режиме симуляции камеры (?sim=1) и в тестах.
 */

function hash3(i: number, j: number, k: number): number {
  let h = Math.imul(i, 374761393) + Math.imul(j, 668265263) + Math.imul(k, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function noise3(x: number, y: number, z: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf);
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  const c000 = hash3(xi, yi, zi), c100 = hash3(xi + 1, yi, zi);
  const c010 = hash3(xi, yi + 1, zi), c110 = hash3(xi + 1, yi + 1, zi);
  const c001 = hash3(xi, yi, zi + 1), c101 = hash3(xi + 1, yi, zi + 1);
  const c011 = hash3(xi, yi + 1, zi + 1), c111 = hash3(xi + 1, yi + 1, zi + 1);
  return l(l(l(c000, c100, u), l(c010, c110, u), v), l(l(c001, c101, u), l(c011, c111, u), v), w);
}

function fbm(x: number, y: number, z: number): number {
  return noise3(x, y, z) * 0.55 + noise3(x * 2.1, y * 2.1, z * 2.1) * 0.3 + noise3(x * 4.3, y * 4.3, z * 4.3) * 0.15;
}

const smooth = (a: number, b: number, t: number) => {
  const x = Math.min(1, Math.max(0, (t - a) / (b - a)));
  return x * x * (3 - 2 * x);
};

interface Pole {
  lon: number;
  dist: number;
  height: number;
  color: [number, number, number];
}

const EYE = 1.6;

const POLES: Pole[] = [
  { lon: -150, dist: 7, height: 4.5, color: [235, 87, 87] },
  { lon: -105, dist: 11, height: 6, color: [242, 201, 76] },
  { lon: -62, dist: 6, height: 3.5, color: [111, 207, 151] },
  { lon: -20, dist: 9, height: 5, color: [86, 204, 242] },
  { lon: 18, dist: 5, height: 3.2, color: [187, 107, 217] },
  { lon: 55, dist: 8, height: 5.5, color: [242, 153, 74] },
  { lon: 92, dist: 12, height: 7, color: [235, 87, 87] },
  { lon: 128, dist: 6.5, height: 4, color: [47, 128, 237] },
  { lon: 165, dist: 10, height: 6, color: [111, 207, 151] },
];

export function renderDemoPanorama(W: number, H: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(W * H * 4);
  const sun = dirFromYawPitch(-40 * DEG, 22 * DEG);
  const far = new Float64Array(W), near = new Float64Array(W);
  for (let x = 0; x < W; x++) {
    const lon = ((x + 0.5) / W - 0.5) * 2 * Math.PI;
    const s = (k: number, p: number) => Math.sin(k * lon + p);
    far[x] = Math.max(0.8, 3.5 + 2.5 * s(2, 0.7) + 1.6 * s(5, 2.1) + 0.8 * s(11, 0.3) + 0.4 * s(23, 1.7)) * DEG;
    near[x] = Math.max(0.3, 1.3 + 1.0 * s(3, 2.5) + 0.6 * s(8, 0.9) + 0.25 * s(19, 2.2)) * DEG;
  }
  const poles = POLES.map((p) => ({
    ...p,
    lonR: p.lon * DEG,
    halfW: Math.atan(0.14 / p.dist),
    latBottom: Math.atan(-EYE / p.dist),
    latTop: Math.atan((p.height - EYE) / p.dist),
    lamp: dirFromYawPitch(p.lon * DEG, Math.atan((p.height - EYE + 0.25) / p.dist)),
    lampR: Math.atan(0.32 / p.dist),
  }));

  for (let y = 0; y < H; y++) {
    const lat = Math.PI / 2 - ((y + 0.5) / H) * Math.PI;
    const sl = Math.sin(lat), cl = Math.cos(lat);
    for (let x = 0; x < W; x++) {
      const lon = ((x + 0.5) / W - 0.5) * 2 * Math.PI;
      const dx = cl * Math.sin(lon), dy = sl, dz = -cl * Math.cos(lon);
      let r: number, g: number, b: number;

      if (lat > far[x]) {
        // небо
        const t = lat / (Math.PI / 2);
        const k1 = smooth(0, 0.3, t), k2 = smooth(0.25, 1, t);
        r = 255 + (140 - 255) * k1; g = 214 + (190 - 214) * k1; b = 170 + (245 - 170) * k1;
        r += (38 - r) * k2; g += (86 - g) * k2; b += (186 - b) * k2;
        const cosA = dx * sun[0] + dy * sun[1] + dz * sun[2];
        const ang = Math.acos(Math.max(-1, Math.min(1, cosA)));
        const glow = Math.exp(-ang * 5) * 0.55 + Math.exp(-ang * 30) * 0.7;
        r += 255 * glow; g += 235 * glow; b += 190 * glow;
        if (ang < 1.8 * DEG) { r = 255; g = 252; b = 238; }
        const n = fbm(dx * 3 + 11, dy * 6, dz * 3 - 5);
        const cloud = smooth(0.5, 0.72, n) * smooth(0.02, 0.15, t) * 0.92;
        const shade = 0.82 + 0.18 * noise3(dx * 9, dy * 9, dz * 9);
        r += (250 * shade - r) * cloud; g += (250 * shade - g) * cloud; b += (255 * shade - b) * cloud;
      } else if (lat > near[x]) {
        // дальние горы
        const snow = far[x] > 5.5 * DEG && lat > far[x] - 0.9 * DEG ? 1 : 0;
        const tex = noise3(lon * 40, lat * 60, 0.5);
        r = 112 + tex * 20; g = 132 + tex * 20; b = 168 + tex * 16;
        if (snow) { r = 236; g = 240; b = 248; }
      } else if (lat >= 0) {
        // ближние холмы
        const tex = noise3(lon * 90, lat * 140, 3.1);
        r = 58 + tex * 30; g = 104 + tex * 34; b = 68 + tex * 18;
      } else {
        // площадка в клетку
        const dist = EYE / Math.tan(-lat);
        const px = dist * Math.sin(lon), pz = dist * Math.cos(lon);
        const checker = ((Math.floor(px) + Math.floor(pz)) & 1) === 0 ? 1 : 0;
        const contrast = Math.max(0, 1 - dist / 22);
        const base = 150 + (checker ? 60 : -60) * contrast;
        const big = ((Math.floor(px / 4) + Math.floor(pz / 4)) & 1) === 0;
        r = base + (big ? 18 : -6); g = base + (big ? 6 : 4); b = base + (big ? -10 : 14);
        const fog = 1 - Math.exp(-dist / 30);
        r += (205 - r) * fog; g += (212 - g) * fog; b += (222 - b) * fog;
      }

      // столбы с фонарями
      for (let p = 0; p < poles.length; p++) {
        const pl = poles[p];
        let dl = lon - pl.lonR;
        if (dl > Math.PI) dl -= 2 * Math.PI; else if (dl < -Math.PI) dl += 2 * Math.PI;
        const cosA = dx * pl.lamp[0] + dy * pl.lamp[1] + dz * pl.lamp[2];
        if (cosA > Math.cos(pl.lampR)) {
          const e = Math.acos(Math.min(1, cosA)) / pl.lampR;
          r = 255; g = 245 - e * 40; b = 200 - e * 90;
          continue;
        }
        if (Math.abs(dl) < pl.halfW && lat > pl.latBottom && lat < pl.latTop) {
          const sh = 0.65 + 0.35 * Math.cos((dl / pl.halfW) * 1.4);
          r = pl.color[0] * sh; g = pl.color[1] * sh; b = pl.color[2] * sh;
        }
      }

      const o = (y * W + x) * 4;
      out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 255;
    }
  }
  return out;
}
