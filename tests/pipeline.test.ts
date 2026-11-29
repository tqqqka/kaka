import { describe, expect, it } from 'vitest';
import { SphereGeometry } from 'three';
import { Accumulator, buildGhostReference } from '../src/core/blend';
import { renderDemoPanorama } from '../src/core/demo';
import { buildPlan } from '../src/core/plan';
import {
  DEG,
  dirToUV,
  forwardOf,
  hfovOf,
  quatFromAxisAngle,
  quatFromYawPitchRoll,
  quatMul,
  renderPerspective,
  uvToDir,
  type CamModel,
  type RGBAImage,
} from '../src/core/projection';
import { lumGain, refine, type Gain3 } from '../src/core/refine';

// детерминированный ГПСЧ
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function gauss(r: () => number) {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

function lumOf(img: RGBAImage): Float32Array {
  const out = new Float32Array(img.w * img.h);
  for (let i = 0; i < out.length; i++) {
    out[i] = (0.299 * img.data[i * 4] + 0.587 * img.data[i * 4 + 1] + 0.114 * img.data[i * 4 + 2]) / 255;
  }
  return out;
}

/** Средняя абсолютная ошибка яркости в полосе широт ±70°. */
function mae(a: Uint8ClampedArray, b: Uint8ClampedArray, W: number, H: number): number {
  let s = 0, n = 0;
  for (let y = Math.floor(H * 0.11); y < Math.ceil(H * 0.89); y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      n += 3;
    }
  }
  return s / n;
}

describe('соглашения проекции', () => {
  it('uv ↔ направление взаимно обратны', () => {
    for (const [u, v] of [[0.5, 0.5], [0.75, 0.3], [0.1, 0.8], [0.99, 0.02]]) {
      const d = uvToDir(u, v);
      const [u2, v2] = dirToUV(...d);
      expect(u2).toBeCloseTo(u, 9);
      expect(v2).toBeCloseTo(v, 9);
    }
    expect(uvToDir(0.5, 0.5)[2]).toBeCloseTo(-1);
    expect(uvToDir(0.75, 0.5)[0]).toBeCloseTo(1);
  });

  it('сфера в просмотрщике использует ту же развёртку', () => {
    // Просмотрщик: SphereGeometry, отражённая по X и повёрнутая на -90° вокруг Y.
    const geo = new SphereGeometry(1, 32, 16);
    geo.scale(-1, 1, 1);
    geo.rotateY(-Math.PI / 2);
    const pos = geo.getAttribute('position');
    const uv = geo.getAttribute('uv');
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      if (Math.abs(y) > 0.999) continue; // на полюсах u не определён
      const [u, v] = dirToUV(pos.getX(i), y, pos.getZ(i));
      const du = Math.abs(u - uv.getX(i));
      expect(Math.min(du, 1 - du)).toBeLessThan(1e-6);
      expect(v).toBeCloseTo(1 - uv.getY(i), 6);
    }
  });

  it('ориентация по рысканью/тангажу смотрит куда надо', () => {
    const f = forwardOf(quatFromYawPitchRoll(90 * DEG, 0));
    expect(f[0]).toBeCloseTo(1);
    const up = forwardOf(quatFromYawPitchRoll(0, 90 * DEG));
    expect(up[1]).toBeCloseTo(1);
  });
});

describe('план съёмки', () => {
  it('порядок: горизонт → выше → зенит → ниже → надир', () => {
    const plan = buildPlan({ hfov: 41, vfov: 66, baseYaw: 0 });
    const stages = plan.map((t) => t.stage);
    expect(stages[0]).toBe(0);
    expect(stages.at(-1)).toBe(4);
    for (let i = 1; i < stages.length; i++) expect(stages[i]).toBeGreaterThanOrEqual(stages[i - 1]);
    expect(plan.filter((t) => t.stage === 2)).toHaveLength(1);
    expect(plan.length).toBeGreaterThan(20);
    expect(plan.length).toBeLessThan(45);
  });

  it('план закрывает всю сферу без щелей — и для кадра 3:4, и для 16:9', () => {
    for (const aspect of [3 / 4, 9 / 16]) {
      for (const longFov of [65, 100]) {
        const plan = buildPlan({ hfov: hfovOf(longFov, aspect), vfov: longFov, baseYaw: 0.4 });
        const acc = new Accumulator(1024, 512);
        const img = { data: new Uint8ClampedArray(16 * 4).fill(128), w: 4, h: 4 };
        for (const t of plan) acc.add(img, { q: quatFromYawPitchRoll(t.yaw, t.pitch, 0.3), vfov: longFov, aspect });
        const cov = acc.coverage();
        console.log(`покрытие ${aspect.toFixed(2)} FOV ${longFov}: ${(cov * 100).toFixed(3)}%, кадров ${plan.length}`);
        expect(cov, `aspect ${aspect.toFixed(2)}, FOV ${longFov}`).toBe(1);
      }
    }
  });

  it('с широким объективом кадров меньше', () => {
    const a = buildPlan({ hfov: 41, vfov: 66, baseYaw: 0 }).length;
    const b = buildPlan({ hfov: hfovOf(100, 3 / 4), vfov: 100, baseYaw: 0 }).length;
    expect(b).toBeLessThan(a * 0.75);
  });
});

describe('сшивание', () => {
  const W = 512, H = 256;
  const world: RGBAImage = { data: renderDemoPanorama(W, H), w: W, h: H };
  const truthData = world.data as Uint8ClampedArray;
  const TRUE_VFOV = 62;
  const ASPECT = 3 / 4;
  const PW = 96, PH = 128;
  const plan = buildPlan({ hfov: hfovOf(TRUE_VFOV, ASPECT), vfov: TRUE_VFOV, baseYaw: 0 });
  const r = rng(42);

  const shots = plan.map((t, idx) => {
    const qTrue = quatFromYawPitchRoll(t.yaw, t.pitch, (r() - 0.5) * 6 * DEG);
    const truth: CamModel = { q: qTrue, vfov: TRUE_VFOV, aspect: ASPECT };
    const img: RGBAImage = { data: renderPerspective(world, truth, PW, PH), w: PW, h: PH };
    // «гироскоп» ошибается на ~1.5°, первый кадр — опорный
    const sigma = idx === 0 ? 0 : 1.5 * DEG;
    const noise = quatFromAxisAngle(gauss(r), gauss(r), gauss(r), gauss(r) * sigma);
    const noisy: CamModel = { q: quatMul(qTrue, noise), vfov: TRUE_VFOV * 1.05, aspect: ASPECT };
    return { img, truth, noisy, stage: t.stage };
  });
  const imgs = shots.map((s) => s.img);
  const truthCams = shots.map((s) => s.truth);

  const stitch = (images: RGBAImage[], cams: CamModel[], gains?: Gain3[], deghost = true) => {
    const acc = new Accumulator(W, H);
    const small = images.map((im) => ({ lum: lumOf(im), w: im.w, h: im.h }));
    const lg = cams.map((_, i) => (gains ? lumGain(gains[i]) : 1));
    const ref = deghost ? buildGhostReference(small, cams, lg, 256, 128) : undefined;
    images.forEach((im, i) =>
      acc.add(im, cams[i], gains?.[i] ?? 1, ref ? { ...ref, small: small[i], lumGain: lg[i] } : undefined),
    );
    return acc.finish();
  };
  const sumDiff = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
    return s;
  };

  it('с точными ориентациями панорама совпадает с исходной', () => {
    for (const deghost of [false, true]) {
      const { rgba, coverage } = stitch(imgs, truthCams, undefined, deghost);
      expect(coverage).toBeGreaterThan(0.995);
      expect(mae(rgba, truthData, W, H)).toBeLessThan(6);
    }
  });

  it('уточнение по картинке исправляет ошибки гироскопа и FOV', () => {
    const noisyErr = mae(stitch(imgs, shots.map((s) => s.noisy)).rgba, truthData, W, H);
    const res = refine(
      shots.map((s) => ({ lum: lumOf(s.img), rgb: s.img.data as Uint8ClampedArray, w: PW, h: PH, cam: s.noisy })),
      { anchor: 0 },
    );
    const refinedErr = mae(stitch(imgs, res.cams, res.gains).rgba, truthData, W, H);
    console.log(
      `ошибка: с шумом ${noisyErr.toFixed(2)} → после уточнения ${refinedErr.toFixed(2)}; ` +
        `FOV×${res.fovScale.toFixed(3)} (идеал ≈ ${(
          Math.tan((TRUE_VFOV * DEG) / 2) / Math.tan((TRUE_VFOV * 1.05 * DEG) / 2)
        ).toFixed(3)}); NCC ${res.scoreBefore.toFixed(3)} → ${res.scoreAfter.toFixed(3)}`,
    );
    expect(res.scoreAfter).toBeGreaterThan(res.scoreBefore);
    expect(refinedErr).toBeLessThan(noisyErr * 0.7);
  });

  it('прохожий, попавший в один кадр, не остаётся полупрозрачным призраком', () => {
    // в кадр горизонта k «заходит» пурпурный прохожий — на краю, где соседний кадр главнее
    const k = 2;
    const ghosted = imgs.map((im, i) => {
      if (i !== k) return im;
      const data = new Uint8ClampedArray(im.data);
      for (let y = Math.round(PH * 0.35); y < PH * 0.65; y++) {
        for (let x = Math.round(PW * 0.81); x < PW * 0.96; x++) {
          const o = (y * PW + x) * 4;
          data[o] = 255; data[o + 1] = 0; data[o + 2] = 255;
        }
      }
      return { data, w: PW, h: PH };
    });
    const plainDiff = sumDiff(stitch(ghosted, truthCams, undefined, false).rgba, stitch(imgs, truthCams, undefined, false).rgba);
    const fixedDiff = sumDiff(stitch(ghosted, truthCams).rgba, stitch(imgs, truthCams).rgba);
    console.log(`след прохожего: без подавления ${plainDiff}, с подавлением ${fixedDiff}`);
    expect(fixedDiff).toBeLessThan(plainDiff * 0.25);
  });

  it('разный баланс белого между кадрами выравнивается', () => {
    const cast = imgs.map((im, i) => {
      if (i % 3 !== 1) return im;
      const data = new Uint8ClampedArray(im.data);
      for (let o = 0; o < data.length; o += 4) {
        data[o] = data[o] * 1.2;
        data[o + 2] = data[o + 2] * 0.8;
      }
      return { data, w: PW, h: PH };
    });
    const castErr = mae(stitch(cast, truthCams).rgba, truthData, W, H);
    const res = refine(
      cast.map((im, i) => ({ lum: lumOf(im), rgb: im.data as Uint8ClampedArray, w: PW, h: PH, cam: truthCams[i] })),
      { anchor: 0, refineFov: false, refineRotation: false },
    );
    const fixedErr = mae(stitch(cast, truthCams, res.gains).rgba, truthData, W, H);
    console.log(`цветовой сдвиг: ошибка ${castErr.toFixed(2)} → ${fixedErr.toFixed(2)}`);
    expect(fixedErr).toBeLessThan(castErr * 0.75);
  });
});
