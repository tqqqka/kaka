import { Accumulator } from './blend';
import { renderDemoPanorama } from './demo';
import type { CamModel } from './projection';
import { refine, type RefineShot } from './refine';

/** Тяжёлые вычисления сшивания — в отдельном потоке, чтобы интерфейс не зависал. */

export type WorkerRequest =
  | { type: 'refine'; shots: RefineShot[] }
  | { type: 'begin'; width: number; height: number }
  | { type: 'add'; buffer: ArrayBuffer; w: number; h: number; cam: CamModel; gain: number }
  | { type: 'finish' }
  | { type: 'demo'; width: number; height: number };

const ctx = self as unknown as {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
};

let acc: Accumulator | null = null;

ctx.onmessage = (e) => {
  const m = e.data;
  try {
    switch (m.type) {
      case 'refine': {
        const result = refine(m.shots, {
          anchor: 0,
          onProgress: (p) => ctx.postMessage({ type: 'progress', p }),
        });
        ctx.postMessage({ type: 'done', result });
        break;
      }
      case 'begin':
        acc = new Accumulator(m.width, m.height);
        ctx.postMessage({ type: 'done' });
        break;
      case 'add':
        if (!acc) throw new Error('Сшивание не начато');
        acc.add({ data: new Uint8ClampedArray(m.buffer), w: m.w, h: m.h }, m.cam, m.gain);
        ctx.postMessage({ type: 'done' });
        break;
      case 'finish': {
        if (!acc) throw new Error('Сшивание не начато');
        const { rgba, coverage } = acc.finish();
        acc = null;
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
