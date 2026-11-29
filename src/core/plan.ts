import { DEG, dirFromYawPitch, type Vec3 } from './projection';

/**
 * План съёмки — как в описании:
 *   0. полный оборот по горизонту
 *   1. оборот чуть выше (+45°)
 *   2. один кадр вверх, в зенит
 *   3. оборот чуть ниже (−45°)
 *   4. один кадр вниз, в надир
 */
export type Stage = 0 | 1 | 2 | 3 | 4;

export const STAGE_TITLES: Record<Stage, string> = {
  0: 'Горизонт',
  1: 'Чуть выше',
  2: 'Зенит',
  3: 'Чуть ниже',
  4: 'Надир',
};

export const STAGE_HINTS: Record<Stage, string> = {
  0: 'Поворачивайся на месте, телефон держи у лица',
  1: 'Теперь круг, наклонив телефон немного вверх',
  2: 'Направь камеру прямо вверх',
  3: 'Круг, наклонив телефон немного вниз',
  4: 'Направь камеру прямо под ноги',
};

export interface Target {
  id: number;
  stage: Stage;
  yaw: number;
  pitch: number;
  dir: Vec3;
}

export interface PlanOptions {
  /** горизонтальный угол обзора кадра, градусы (телефон вертикально) */
  hfov: number;
  /** вертикальный угол обзора кадра, градусы */
  vfov: number;
  /** куда смотрел пользователь при старте — с этой точки начинается круг */
  baseYaw: number;
  /** доля перекрытия соседних кадров */
  overlap?: number;
  /** наклон колец «выше» и «ниже», градусы */
  ringPitch?: number;
}

export const RING_PITCH = 45;

/** Угловая ширина кадра по долготе, если камера наклонена на pitch. */
function yawExtent(hfov: number, pitchDeg: number): number {
  return (2 * Math.atan(Math.tan((hfov * DEG) / 2) / Math.cos(pitchDeg * DEG))) / DEG;
}

export function ringCount(hfov: number, pitchDeg: number, overlap: number): number {
  const step = yawExtent(hfov, pitchDeg) * (1 - overlap);
  return Math.max(pitchDeg === 0 ? 6 : 4, Math.ceil(360 / step));
}

export function buildPlan(opts: PlanOptions): Target[] {
  const overlap = opts.overlap ?? 0.3;
  const targets: Target[] = [];
  const push = (stage: Stage, yaw: number, pitchDeg: number) => {
    const pitch = pitchDeg * DEG;
    targets.push({ id: targets.length, stage, yaw, pitch, dir: dirFromYawPitch(yaw, pitch) });
  };

  const n0 = ringCount(opts.hfov, 0, overlap);
  for (let k = 0; k < n0; k++) push(0, opts.baseYaw + (k * 2 * Math.PI) / n0, 0);

  const rp = opts.ringPitch ?? RING_PITCH;
  const n1 = ringCount(opts.hfov, rp, overlap);
  for (let k = 0; k < n1; k++) push(1, opts.baseYaw + ((k + 0.5) * 2 * Math.PI) / n1, rp);

  push(2, opts.baseYaw, 90);

  for (let k = 0; k < n1; k++) push(3, opts.baseYaw + ((k + 0.5) * 2 * Math.PI) / n1, -rp);

  push(4, opts.baseYaw, -90);
  return targets;
}
