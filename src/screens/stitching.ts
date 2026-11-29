import { createRecord, stitchShots } from '../core/stitch';
import { savePanorama } from '../core/storage';
import { clearPendingCapture, peekPendingCapture } from '../session';
import { h, navigate, plural } from '../ui/dom';

export function mountStitching(root: HTMLElement): () => void {
  const pending = peekPendingCapture();
  if (!pending) {
    navigate('#/', true);
    return () => {};
  }
  let alive = true;
  const urls: string[] = [];
  const n = pending.shots.length;

  const ring = h('div', {
    class: 'stitch-ring',
    html:
      '<svg viewBox="0 0 120 120"><defs><linearGradient id="sg" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="#5b8cff"/><stop offset="1" stop-color="#b06bff"/></linearGradient></defs>' +
      '<circle class="s-base" cx="60" cy="60" r="52"/><circle class="s-prog" cx="60" cy="60" r="52" pathLength="1"/></svg>',
  });
  const prog = ring.querySelector<SVGCircleElement>('.s-prog')!;
  const pct = h('div', { class: 'stitch-pct' }, '0%');
  ring.append(pct);
  const label = h('h2', null, 'Готовимся');
  const strip = h(
    'div',
    { class: 'stitch-strip' },
    ...pending.shots.slice(0, 12).map((s, i) => {
      const u = URL.createObjectURL(s.blob);
      urls.push(u);
      return h('img', { src: u, alt: '', style: `animation-delay:${i * 80}ms` });
    }),
  );
  const actions = h('div', { class: 'stitch-actions' });

  root.append(
    h(
      'div',
      { class: 'stitching' },
      h(
        'div',
        { class: 'stitch-card' },
        ring,
        label,
        h('p', { class: 'muted' }, `${n} ${plural(n, 'снимок', 'снимка', 'снимков')} · не закрывай приложение`),
        strip,
        actions,
      ),
    ),
  );

  const run = async () => {
    actions.replaceChildren();
    try {
      const res = await stitchShots(pending.shots, {
        onProgress: (p, l) => {
          if (!alive) return;
          prog.style.strokeDashoffset = String(1 - p);
          pct.textContent = `${Math.round(p * 100)}%`;
          label.textContent = l;
        },
      });
      const rec = await createRecord(res, n, pending.lens);
      await savePanorama(rec);
      clearPendingCapture();
      if (alive) navigate(`#/view/${rec.id}`, true);
    } catch (e) {
      console.error(e);
      if (!alive) return;
      label.textContent = 'Не получилось сшить';
      actions.replaceChildren(
        h('p', { class: 'error-text' }, (e as Error).message || String(e)),
        h('button', { class: 'btn primary', onclick: run }, 'Попробовать снова'),
        h(
          'button',
          {
            class: 'btn ghost',
            onclick: () => {
              clearPendingCapture();
              navigate('#/', true);
            },
          },
          'В галерею',
        ),
      );
    }
  };
  run();

  return () => {
    alive = false;
    urls.forEach((u) => URL.revokeObjectURL(u));
  };
}
