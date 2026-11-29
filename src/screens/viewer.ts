import * as THREE from 'three';
import { isNativeApp, nativeShare, saveToGallery } from '../core/native';
import { DeviceOrientationSource, requestOrientationPermission } from '../core/orientation';
import { forwardOf, pitchOfDir, yawOfDir } from '../core/projection';
import { deletePanorama, getPanorama, type PanoramaRecord } from '../core/storage';
import { confirmDialog, formatSize, h, icon, navigate, toast } from '../ui/dom';

const DEG = Math.PI / 180;

function fileName(rec: PanoramaRecord): string {
  const d = new Date(rec.createdAt);
  const p = (n: number) => String(n).padStart(2, '0');
  return `panorama-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.jpg`;
}

const qArr = (q: THREE.Quaternion): [number, number, number, number] => [q.x, q.y, q.z, q.w];

export function mountViewer(root: HTMLElement, id: string): () => void {
  let alive = true;
  const cleanups: (() => void)[] = [];
  const page = h('div', { class: 'viewer' });
  root.append(page);
  page.append(h('div', { class: 'viewer-loading' }, h('div', { class: 'spinner' }), 'Загружаем панораму…'));

  (async () => {
    const rec = await getPanorama(id);
    if (!alive) return;
    if (!rec) {
      page.replaceChildren(
        h(
          'div',
          { class: 'viewer-loading' },
          h('h2', null, 'Панорама не найдена'),
          h('button', { class: 'btn primary', onclick: () => navigate('#/', true) }, 'В галерею'),
        ),
      );
      return;
    }
    const url = URL.createObjectURL(rec.image);
    cleanups.push(() => URL.revokeObjectURL(url));
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
    } catch {
      toast('Не удалось открыть изображение');
      return;
    }
    if (!alive) return;
    setup(rec, img, url);
  })();

  function setup(rec: PanoramaRecord, img: HTMLImageElement, url: string) {
    page.replaceChildren();
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    const canvas = renderer.domElement;
    canvas.classList.add('viewer-gl');
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 500);
    const tex = new THREE.Texture(img);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    tex.needsUpdate = true;
    // Та же развёртка, что и при сшивании (проверяется в tests/pipeline.test.ts)
    const geo = new THREE.SphereGeometry(100, 128, 64);
    geo.scale(-1, 1, 1);
    geo.rotateY(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({ map: tex });
    scene.add(new THREE.Mesh(geo, mat));

    // ----- управление -----
    let lon = 0, lat = 0, fov = 75;
    let vLon = 0, vLat = 0;
    let lastInteract = performance.now();
    let gyro: DeviceOrientationSource | null = null;
    let gyroYaw = 0;
    const pointers = new Map<number, { x: number; y: number; sx: number; sy: number; t: number }>();
    let pinch: { dist: number; fov: number } | null = null;
    let moved = false;

    const dist = () => {
      const [a, b] = [...pointers.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    canvas.addEventListener('pointerdown', (e) => {
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now() });
      lastInteract = performance.now();
      vLon = vLat = 0;
      if (pointers.size === 1) moved = false;
      if (pointers.size === 2) pinch = { dist: dist(), fov };
      hintEl.classList.add('hide');
    });
    canvas.addEventListener('pointermove', (e) => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX;
      p.y = e.clientY;
      if (Math.hypot(p.x - p.sx, p.y - p.sy) > 6) moved = true;
      lastInteract = performance.now();
      if (pointers.size === 2 && pinch) {
        fov = Math.min(100, Math.max(30, (pinch.fov * pinch.dist) / Math.max(1, dist())));
      } else if (pointers.size === 1 && !gyro) {
        const k = (fov * DEG) / Math.max(1, canvas.clientHeight);
        lon -= dx * k;
        lat = Math.max(-89 * DEG, Math.min(89 * DEG, lat + dy * k));
        vLon = -dx * k;
        vLat = dy * k;
      }
    });
    const up = (e: PointerEvent) => {
      const p = pointers.get(e.pointerId);
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (p && !moved && performance.now() - p.t < 300 && pointers.size === 0) page.classList.toggle('ui-hidden');
      if (performance.now() - (p?.t ?? 0) > 0 && !moved) vLon = vLat = 0;
    };
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        fov = Math.min(100, Math.max(30, fov + e.deltaY * 0.04));
        lastInteract = performance.now();
      },
      { passive: false },
    );
    canvas.addEventListener('dblclick', () => (fov = 75));

    // ----- интерфейс -----
    const gyroBtn = h('button', { class: 'tool', onclick: () => toggleGyro() }, icon('gyro'), h('span', null, 'Гироскоп'));
    const native = isNativeApp();
    const canShare = native || (() => {
      try {
        return !!navigator.canShare?.({ files: [new File([rec.image], fileName(rec), { type: 'image/jpeg' })] });
      } catch {
        return false;
      }
    })();
    const hintEl = h('div', { class: 'viewer-hint' }, 'Тяни, чтобы осмотреться');
    page.append(
      canvas,
      hintEl,
      h(
        'div',
        { class: 'viewer-top' },
        h('button', { class: 'icon-btn glass', onclick: () => navigate('#/'), 'aria-label': 'Назад' }, icon('back')),
        h(
          'div',
          { class: 'viewer-title' },
          h('b', null, rec.title),
          h('span', null, `${rec.width}×${rec.height} · ${formatSize(rec.image.size)}`),
        ),
      ),
      h(
        'div',
        { class: 'viewer-bottom' },
        h('button', { class: 'tool', onclick: () => download() }, icon('download'), h('span', null, native ? 'Сохранить' : 'Скачать')),
        canShare ? h('button', { class: 'tool', onclick: () => share() }, icon('share'), h('span', null, 'Поделиться')) : null,
        gyroBtn,
        h('button', { class: 'tool danger', onclick: () => remove() }, icon('trash'), h('span', null, 'Удалить')),
      ),
    );

    async function download() {
      if (native) {
        try {
          const album = await saveToGallery(rec.image, fileName(rec));
          toast(`Сохранено в галерею: ${album}`);
        } catch (e) {
          toast((e as Error).message || 'Не удалось сохранить');
        }
        return;
      }
      const a = h('a', { href: url, download: fileName(rec) });
      document.body.append(a);
      a.click();
      a.remove();
      toast('Панорама сохраняется как одно фото');
    }

    async function share() {
      if (native) {
        await nativeShare(rec.image, fileName(rec)).catch((e) => toast((e as Error).message || 'Не удалось поделиться'));
        return;
      }
      const file = new File([rec.image], fileName(rec), { type: 'image/jpeg' });
      try {
        await navigator.share({ files: [file], title: 'Панорама 360°' });
      } catch (e) {
        if ((e as DOMException).name !== 'AbortError') download();
      }
    }

    async function remove() {
      const ok = await confirmDialog('Удалить панораму?', 'Её нельзя будет восстановить.', 'Удалить', true);
      if (!ok) return;
      await deletePanorama(rec.id);
      navigate('#/', true);
    }

    async function toggleGyro() {
      if (gyro) {
        const f = forwardOf(qArr(camera.quaternion));
        lon = yawOfDir(f);
        lat = pitchOfDir(f);
        gyro.stop();
        gyro = null;
        gyroBtn.classList.remove('active');
        return;
      }
      if (!(await requestOrientationPermission())) {
        toast('Нет доступа к датчикам движения');
        return;
      }
      const g = new DeviceOrientationSource();
      try {
        await g.start();
      } catch {
        g.stop();
        toast('Гироскоп недоступен на этом устройстве');
        return;
      }
      if (!alive) return g.stop();
      gyroYaw = yawOfDir(forwardOf(qArr(g.quaternion))) - lon;
      gyro = g;
      gyroBtn.classList.add('active');
    }

    // ----- цикл -----
    const ro = new ResizeObserver(() => {
      renderer.setSize(page.clientWidth, page.clientHeight);
      camera.aspect = page.clientWidth / Math.max(1, page.clientHeight);
      camera.updateProjectionMatrix();
    });
    ro.observe(page);
    const qy = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const euler = new THREE.Euler(0, 0, 0, 'YXZ');
    let last = performance.now();
    let raf = 0;
    const frame = () => {
      const now = performance.now();
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      if (gyro) {
        camera.quaternion.copy(qy.setFromAxisAngle(yAxis, gyroYaw)).multiply(gyro.quaternion);
      } else {
        if (pointers.size === 0) {
          lon += vLon;
          lat = Math.max(-89 * DEG, Math.min(89 * DEG, lat + vLat));
          vLon *= 0.92;
          vLat *= 0.92;
          if (now - lastInteract > 4000) lon += 0.05 * dt;
        }
        euler.set(lat, -lon, 0);
        camera.quaternion.setFromEuler(euler);
      }
      if (Math.abs(camera.fov - fov) > 0.01) {
        camera.fov += (fov - camera.fov) * 0.25;
        camera.updateProjectionMatrix();
      }
      renderer.render(scene, camera);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    setTimeout(() => hintEl.classList.add('hide'), 3000);

    cleanups.push(() => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      gyro?.stop();
      tex.dispose();
      geo.dispose();
      mat.dispose();
      renderer.dispose();
    });
  }

  return () => {
    alive = false;
    cleanups.forEach((f) => f());
  };
}
