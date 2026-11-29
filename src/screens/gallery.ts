import { createDemoRecord } from '../core/stitch';
import { listPanoramas, savePanorama, type PanoramaRecord } from '../core/storage';
import { h, icon, navigate, plural } from '../ui/dom';

function demoWasCreated(): boolean {
  try {
    return localStorage.getItem('demoCreated') === '1';
  } catch {
    return true;
  }
}

function markDemoCreated(): void {
  try {
    localStorage.setItem('demoCreated', '1');
  } catch {
    /* ignore */
  }
}

export function mountGallery(root: HTMLElement): () => void {
  const urls: string[] = [];
  let alive = true;

  const grid = h('div', { class: 'grid' });
  const page = h(
    'div',
    { class: 'gallery' },
    h(
      'header',
      { class: 'gallery-head' },
      h('div', { class: 'logo' }, icon('sphere', 26)),
      h('div', null, h('h1', null, 'Панорама 360'), h('p', { class: 'muted' }, 'Снимай мир вокруг себя целиком')),
    ),
    grid,
    h(
      'button',
      { class: 'fab', onclick: () => navigate('#/capture'), 'aria-label': 'Новая панорама' },
      icon('camera', 24),
      h('span', null, 'Новая панорама'),
    ),
  );
  root.append(page);

  const card = (p: PanoramaRecord) => {
    const url = URL.createObjectURL(p.thumb);
    urls.push(url);
    const meta = p.demo
      ? 'Пример · покрути пальцем'
      : `${p.shots} ${plural(p.shots, 'снимок', 'снимка', 'снимков')} · ${p.lens === '0.5x' ? '0.5×' : '1×'}`;
    return h(
      'button',
      { class: 'card', onclick: () => navigate(`#/view/${p.id}`) },
      h(
        'div',
        { class: 'card-img' },
        h('img', { src: url, alt: '', loading: 'lazy' }),
        h('span', { class: 'badge' }, '360°'),
      ),
      h('div', { class: 'card-body' }, h('div', { class: 'card-title' }, p.title), h('div', { class: 'card-meta' }, meta)),
    );
  };

  const empty = () =>
    h(
      'div',
      { class: 'empty' },
      h('div', { class: 'empty-art' }, icon('sphere', 56)),
      h('h2', null, 'Пока пусто'),
      h('p', { class: 'muted' }, 'Сними первую панораму — это займёт пару минут.'),
    );

  const skeleton = (label: string) =>
    h('div', { class: 'card skeleton' }, h('div', { class: 'card-img' }), h('div', { class: 'card-body' }, label));

  (async () => {
    let items = await listPanoramas();
    if (!alive) return;
    if (items.length === 0 && !demoWasCreated()) {
      grid.replaceChildren(skeleton('Готовим демо-панораму…'));
      try {
        await savePanorama(await createDemoRecord());
        markDemoCreated();
        items = await listPanoramas();
      } catch (e) {
        console.error(e);
      }
      if (!alive) return;
    }
    if (items.length === 0) grid.replaceChildren(empty());
    else grid.replaceChildren(...items.map(card));
  })();

  return () => {
    alive = false;
    urls.forEach((u) => URL.revokeObjectURL(u));
  };
}
