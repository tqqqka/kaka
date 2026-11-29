import './styles.css';
import { isNativeApp } from './core/native';
import { mountCapture } from './screens/capture';
import { mountGallery } from './screens/gallery';
import { mountStitching } from './screens/stitching';
import { mountViewer } from './screens/viewer';

const root = document.getElementById('app')!;
let cleanup: (() => void) | null = null;

function route() {
  cleanup?.();
  cleanup = null;
  root.replaceChildren();
  const hash = location.hash || '#/';
  let screen = 'gallery';
  const view = hash.match(/^#\/view\/([\w-]+)$/);
  if (hash === '#/capture') {
    screen = 'capture';
    cleanup = mountCapture(root);
  } else if (hash === '#/stitch') {
    screen = 'stitch';
    cleanup = mountStitching(root);
  } else if (view) {
    screen = 'viewer';
    cleanup = mountViewer(root, view[1]);
  } else {
    cleanup = mountGallery(root);
  }
  document.body.dataset.screen = screen;
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', route);
route();

if (import.meta.env.PROD && !isNativeApp() && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
