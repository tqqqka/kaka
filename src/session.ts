import type { Lens } from './core/camera';
import type { Shot } from './core/stitch';

/** Снимки, переданные с экрана съёмки на экран сшивания. */
let pending: { shots: Shot[]; lens: Lens } | null = null;

export function setPendingCapture(p: { shots: Shot[]; lens: Lens }): void {
  pending = p;
}

export function peekPendingCapture() {
  return pending;
}

export function clearPendingCapture(): void {
  pending = null;
}

export function savedLens(): Lens {
  try {
    return localStorage.getItem('lens') === '0.5x' ? '0.5x' : '1x';
  } catch {
    return '1x';
  }
}

export function saveLens(lens: Lens): void {
  try {
    localStorage.setItem('lens', lens);
  } catch {
    /* приватный режим */
  }
}
