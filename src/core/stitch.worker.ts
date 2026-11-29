import { Accumulator, blurLum, buildGhostReference, type GhostReference, type SmallLum } from './blend';
import { renderDemoPanorama } from './demo';
import { lumGain, refine, type RefineResult, type RefineShot } from './refine';

/** Тяжёлые вычисления сшивания — в отдельном потоке, чтобы интерфейс не зависал. */

export type WorkerRequest =
  | { type: 'refine'; shots: RefineShot[] }
  | { type: 'begin'; width: number; height: number }
  | { type: 'add'; index: number; buffer: ArrayBuffer; w: number; h: number }
  | { type: 'finish' }
  | { type: 'demo'; width: number; height: number };

const ctx = self as unknown as {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
};

let acc: Accumulator | null = null;
let small: SmallLum[] = [];
let refined: RefineResult | null = null;
let ghostRef: GhostReference | null = null;

ctx.onmessage = (e) => {
  const m = e.data;
  try {
    switch (m.type) {
      case 'refine': {
        small = m.shots.map((s) => blurLum({ lum: s.lum, w: s.w, h: s.h }));
        refined = refine(m.shots, {
          anchor: 0,
          onProgress: (p) => ctx.postMessage({ type: 'progress', p }),
        });
        ghostRef = buildGhostReference(small, refined.cams, refined.gains.map(lumGain));
        ctx.postMessage({ type: 'done', result: refined });
        break;
      }
      case 'begin':
        acc = new Accumulator(m.width, m.height);
        ctx.postMessage({ type: 'done' });
        break;
      case 'add': {
        if (!acc || !refined) throw new Error('Сшивание не начато');
        const g = refined.gains[m.index];
        acc.add(
          { data: new Uint8ClampedArray(m.buffer), w: m.w, h: m.h },
          refined.cams[m.index],
          g,
          ghostRef ? { ...ghostRef, small: small[m.index], lumGain: lumGain(g) } : undefined,
        );
        ctx.postMessage({ type: 'done' });
        break;
      }
      case 'finish': {
        if (!acc) throw new Error('Сшивание не начато');
        const { rgba, coverage } = acc.finish();
        acc = null;
        small = [];
        ghostRef = null;
        ctx.postMessage({ type: 'done', result: { buffer: rgba.buffer, coverage } }, [rgba.buffer]);
        break;
      }
      case 'demo': {
        const rgba = renderDemoPanorama(m.width, m.height);
        ctx.postMessage({ type: 'done', result: rgba.buffer }, [rgba.buffer]);
        break;
      }
    }
  } catch (err) {
    ctx.postMessage({ type: 'error', message: (err as Error).message || String(err) });
  }
};
