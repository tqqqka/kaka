import * as THREE from 'three';
import { CameraError, LONG_SIDE_FOV, openCamera, type FrameSource, type Lens } from '../core/camera';
import { makeCanvas } from '../core/images';
import { isNativeApp, keepScreenOn } from '../core/native';
import {
  DeviceOrientationSource,
  requestOrientationPermission,
  SensorUnavailableError,
  type OrientationSource,
} from '../core/orientation';
import { buildPlan, STAGE_HINTS, STAGE_TITLES, type Stage, type Target } from '../core/plan';
import { forwardOf, hfovOf, yawOfDir } from '../core/projection';
import { isSim, SimCamera, SimOrientationSource } from '../core/sim';
import type { Shot } from '../core/stitch';
import { savedLens, saveLens, setPendingCapture } from '../session';
import { confirmDialog, h, icon, navigate, toast } from '../ui/dom';

const DEG = Math.PI / 180;
/** насколько точно нужно навести круг на точку, ° */
const ALIGN_DEG = 4.5;
/** телефон считается неподвижным ниже этой скорости, °/с (строже — меньше смаза ночью) */
const STEADY_SPEED = 8;
/** сколько держать неподвижно до автоспуска, с */
const HOLD_S = 0.6;
const R_GRID = 20;
const R_TILE = 15;
const R_DOT = 10;

class UiError extends Error {
  constructor(
    public title: string,
    public text: string,
    public offerSim = false,
  ) {
    super(title);
  }
}

const SPHERE_ART = `
<svg viewBox="0 0 220 150" fill="none" aria-hidden="true">
  <defs>
    <linearGradient id="ia" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5b8cff"/><stop offset="1" stop-color="#b06bff"/></linearGradient>
    <radialGradient id="ib" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#5b8cff" stop-opacity=".35"/><stop offset="1" stop-color="#5b8cff" stop-opacity="0"/></radialGradient>
  </defs>
  <circle cx="110" cy="75" r="72" fill="url(#ib)"/>
  <circle cx="110" cy="75" r="62" stroke="url(#ia)" stroke-width="2.5"/>
  <ellipse cx="110" cy="75" rx="62" ry="16" stroke="#fff" stroke-opacity=".35" stroke-width="1.5"/>
  <path d="M56 45c30 10 78 10 108 0M56 105c30-10 78-10 108 0" stroke="#fff" stroke-opacity=".18" stroke-width="1.5"/>
  <ellipse cx="110" cy="75" rx="26" ry="62" stroke="#fff" stroke-opacity=".18" stroke-width="1.5"/>
  <circle cx="58" cy="78" r="4.5" fill="#fff" fill-opacity=".8"/>
  <circle cx="162" cy="78" r="4.5" fill="#fff" fill-opacity=".8"/>
  <circle cx="84" cy="47" r="3.5" fill="#fff" fill-opacity=".5"/>
  <circle cx="136" cy="47" r="3.5" fill="#fff" fill-opacity=".5"/>
  <circle cx="110" cy="16" r="3.5" fill="#fff" fill-opacity=".5"/>
  <circle cx="84" cy="104" r="3.5" fill="#fff" fill-opacity=".5"/>
  <circle cx="136" cy="104" r="3.5" fill="#fff" fill-opacity=".5"/>
  <circle cx="138" cy="86" r="7" fill="url(#ia)"/>
  <circle cx="138" cy="86" r="12" stroke="url(#ia)" stroke-opacity=".6" stroke-width="2"/>
  <rect x="97" y="54" width="26" height="44" rx="6" fill="#141824" stroke="#fff" stroke-opacity=".85" stroke-width="2"/>
  <circle cx="110" cy="62" r="3" fill="#fff" fill-opacity=".85"/>
</svg>`;

function shotCount(l: Lens): number {
  const v = LONG_SIDE_FOV[l];
  return buildPlan({ hfov: hfovOf(v, 3 / 4), vfov: v, baseYaw: 0 }).length;
}

function errorContent(e: unknown): UiError {
  if (e instanceof UiError) return e;
  if (e instanceof CameraError) {
    switch (e.code) {
      case 'denied':
        return new UiError(
          'Нет доступа к камере',
          isNativeApp()
            ? 'Разреши доступ к камере: Настройки → Приложения → Панорама 360 → Разрешения.'
            : 'Разреши доступ к камере для этого сайта в настройках браузера и попробуй снова.',
        );
      case 'insecure':
        return new UiError('Нужен HTTPS', 'Камера в браузере работает только по защищённой ссылке (https://).');
      case 'not-found':
        return new UiError('Камера не найдена', 'Похоже, у устройства нет задней камеры. Попробуй на телефоне.', true);
      default:
        return new UiError('Камера не открылась', e.message);
    }
  }
  return new UiError('Что-то пошло не так', (e as Error)?.message ?? String(e));
}

export function mountCapture(root: HTMLElement): () => void {
  const sim = isSim();
  let lens = savedLens();
  let disposed = false;
  let session: { stop(): void } | null = null;

  const el = h('div', { class: 'capture' });
  root.append(el);

  const lensBtns = (['1x', '0.5x'] as Lens[]).map((l) =>
    h('button', { class: 'seg', onclick: () => setLens(l), 'data-lens': l }, l === '1x' ? '1×' : '0.5×'),
  );
  const lensHint = h('p', { class: 'lens-hint' });
  const setLens = (l: Lens) => {
    lens = l;
    saveLens(l);
    lensBtns.forEach((b) => b.classList.toggle('active', b.dataset.lens === l));
    lensHint.textContent =
      l === '1x'
        ? `Основной объектив: чётче картинка и точнее склейка. Около ${shotCount('1x')} снимков.`
        : `Сверхширокий: около ${shotCount('0.5x')} снимков — быстрее, но детализация ниже. Есть не на всех телефонах.`;
  };

  const errorBox = h('div', { class: 'error-box', hidden: true });
  const startBtn = h('button', { class: 'btn primary big', onclick: () => start() }, 'Начать съёмку');
  const step = (n: number, title: string, text: string) =>
    h('li', null, h('span', { class: 'step-n' }, n), h('div', null, h('b', null, title), h('span', null, text)));

  const intro = h(
    'div',
    { class: 'capture-intro' },
    h('button', { class: 'icon-btn top-left', onclick: () => navigate('#/'), 'aria-label': 'Назад' }, icon('close')),
    h(
      'div',
      { class: 'intro-card' },
      h('div', { class: 'intro-art', html: SPHERE_ART }),
      h('h1', null, 'Новая панорама'),
      h(
        'p',
        { class: 'muted' },
        'Встань на одно место и поворачивайся вокруг себя. Точки покажут, куда навести камеру, — снимки делаются сами.',
      ),
      h('div', { class: 'field-label' }, 'Объектив'),
      h('div', { class: 'segmented' }, ...lensBtns),
      lensHint,
      h(
        'ol',
        { class: 'steps' },
        step(1, 'Круг на уровне глаз', 'телефон вертикально, на уровне лица'),
        step(2, 'Круг чуть выше и кадр в зенит', 'наклони телефон вверх'),
        step(3, 'Круг чуть ниже и кадр под ноги', 'наклони телефон вниз'),
      ),
      h(
        'div',
        { class: 'tip' },
        h('b', null, 'Главное — крути телефон вокруг объектива, а не себя вокруг. '),
        'Держи его у лица и поворачивайся на месте маленькими шажками. Близкие предметы и люди, которые ходят, могут получиться криво — снимай, когда вокруг поменьше движения.',
      ),
      errorBox,
      startBtn,
      sim
        ? h('p', { class: 'sim-note' }, 'Демо-режим: камера и гироскоп симулируются. Поворачивай вид мышью, пальцем или стрелками.')
        : null,
    ),
  );
  el.append(intro);
  setLens(lens);

  const showError = (e: unknown) => {
    const err = errorContent(e);
    errorBox.replaceChildren(h('b', null, err.title), h('span', null, err.text));
    if (err.offerSim) errorBox.append(h('a', { href: '?sim=1#/capture', class: 'link' }, 'Открыть демо-режим →'));
    errorBox.hidden = false;
  };

  async function start() {
    startBtn.disabled = true;
    startBtn.textContent = 'Запускаем…';
    errorBox.hidden = true;
    let orientation: OrientationSource | null = null;
    let source: FrameSource | null = null;
    try {
      if (!sim && !(await requestOrientationPermission())) {
        throw new UiError(
          'Нет доступа к датчикам движения',
          'Разреши доступ к «Движению и ориентации» — без него приложение не видит, куда ты смотришь.',
        );
      }
      orientation = sim ? new SimOrientationSource(el) : new DeviceOrientationSource();
      try {
        await orientation.start();
      } catch (e) {
        if (e instanceof SensorUnavailableError) {
          throw new UiError(
            'Не нашли гироскоп',
            'Съёмка работает на телефоне с гироскопом. На компьютере можно посмотреть демо-режим.',
            true,
          );
        }
        throw e;
      }
      if (sim) {
        source = new SimCamera(lens, orientation as SimOrientationSource);
      } else {
        try {
          source = await openCamera(lens);
        } catch (e) {
          if (e instanceof CameraError && e.code === 'no-ultrawide') {
            toast('0.5× недоступен в браузере на этом телефоне — снимаем в 1×', 3500);
            setLens('1x');
            source = await openCamera('1x');
          } else throw e;
        }
      }
      if (disposed) {
        orientation.stop();
        source.stop();
        return;
      }
      intro.remove();
      session = runSession(el, orientation, source, lens);
    } catch (e) {
      orientation?.stop();
      source?.stop();
      showError(e);
      startBtn.disabled = false;
      startBtn.textContent = 'Попробовать снова';
    }
  }

  return () => {
    disposed = true;
    session?.stop();
  };
}

function dotTexture(fill: string, ring: string, glow: string): THREE.CanvasTexture {
  const c = makeCanvas(128, 128);
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(64, 64, 10, 64, 64, 64);
  g.addColorStop(0, glow);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  ctx.beginPath();
  ctx.arc(64, 64, 26, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 6;
  ctx.strokeStyle = ring;
  ctx.stroke();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function buildGrid(): THREE.Group {
  const pts: number[] = [];
  const P = (lat: number, lon: number) => {
    const cl = Math.cos(lat * DEG);
    return [R_GRID * cl * Math.sin(lon * DEG), R_GRID * Math.sin(lat * DEG), -R_GRID * cl * Math.cos(lon * DEG)];
  };
  for (let lat = -75; lat <= 75; lat += 15) {
    if (lat === 0) continue;
    for (let lon = 0; lon < 360; lon += 4) pts.push(...P(lat, lon), ...P(lat, lon + 4));
  }
  for (let lon = 0; lon < 360; lon += 15) {
    for (let lat = -84; lat < 84; lat += 4) pts.push(...P(lat, lon), ...P(lat + 4, lon));
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  const grid = new THREE.LineSegments(
    geo,
    new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.14, depthTest: false, depthWrite: false }),
  );
  const hp: number[] = [];
  for (let lon = 0; lon < 360; lon += 2) hp.push(...P(0, lon), ...P(0, lon + 2));
  const hgeo = new THREE.BufferGeometry();
  hgeo.setAttribute('position', new THREE.Float32BufferAttribute(hp, 3));
  const horizon = new THREE.LineSegments(
    hgeo,
    new THREE.LineBasicMaterial({ color: 0x7aa2ff, transparent: true, opacity: 0.55, depthTest: false, depthWrite: false }),
  );
  const g = new THREE.Group();
  g.add(grid, horizon);
  return g;
}

function runSession(el: HTMLElement, orientation: OrientationSource, source: FrameSource, lens: Lens) {
  let disposed = false;
  let finished = false;

  // ---------- сцена «комнаты» ----------
  const feed = source.element;
  feed.classList.add('capture-feed');
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.domElement.classList.add('capture-gl');
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  const grid = buildGrid();
  grid.renderOrder = 0;
  scene.add(grid);

  const { w: fw0, h: fh0 } = source.frameSize();
  const vf0 = source.vfovFor(fw0, fh0);
  const q0 = orientation.quaternion;
  const baseYaw = yawOfDir(forwardOf([q0.x, q0.y, q0.z, q0.w]));
  const plan = buildPlan({ hfov: hfovOf(vf0, fw0 / fh0), vfov: vf0, baseYaw });

  const texIdle = dotTexture('rgba(255,255,255,0.35)', 'rgba(255,255,255,0.95)', 'rgba(255,255,255,0.18)');
  const texNext = dotTexture('#7c9bff', '#ffffff', 'rgba(124,155,255,0.55)');
  const dots = plan.map((t) => {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: texIdle, depthTest: false, depthWrite: false, transparent: true }));
    s.position.set(t.dir[0], t.dir[1], t.dir[2]).multiplyScalar(R_DOT);
    s.renderOrder = 1000;
    scene.add(s);
    return s;
  });

  // ---------- интерфейс поверх ----------
  const counter = h('div', { class: 'pill' });
  const stageTitle = h('div', { class: 'stage-title' });
  const stageBar = h(
    'div',
    { class: 'stage-bar' },
    ...([0, 1, 2, 3, 4] as Stage[]).map((s) => h('span', { 'data-stage': s, title: STAGE_TITLES[s] })),
  );
  const hint = h('div', { class: 'hint' });
  const reticle = h('div', {
    class: 'reticle',
    html:
      '<svg viewBox="0 0 100 100"><circle class="r-base" cx="50" cy="50" r="44"/>' +
      '<circle class="r-prog" cx="50" cy="50" r="44" pathLength="1"/><circle class="r-dot" cx="50" cy="50" r="3.5"/></svg>',
  });
  const prog = reticle.querySelector<SVGCircleElement>('.r-prog')!;
  const arrow = h('div', {
    class: 'guide-arrow',
    html: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  });
  const flash = h('div', { class: 'flash' });
  const undoBtn = h('button', { class: 'icon-btn glass', onclick: () => undo(), 'aria-label': 'Отменить снимок' }, icon('undo'));
  const doneBtn = h('button', { class: 'btn primary', onclick: () => finish() }, icon('check', 20), h('span', null, 'Готово'));
  const closeBtn = h('button', { class: 'icon-btn glass', onclick: () => close(), 'aria-label': 'Выйти' }, icon('close'));

  el.append(
    feed,
    h('div', { class: 'capture-dim' }),
    renderer.domElement,
    reticle,
    arrow,
    flash,
    h('div', { class: 'capture-top' }, closeBtn, h('div', { class: 'capture-status' }, stageTitle, stageBar), counter),
    h('div', { class: 'capture-bottom' }, hint, h('div', { class: 'capture-actions' }, undoBtn, doneBtn)),
  );

  // ---------- состояние ----------
  const captured = new Set<number>();
  const shots: Shot[] = [];
  const tiles = new Map<number, THREE.Mesh>();
  let steady = 0;
  let busy = false;
  let raf = 0;
  let last = performance.now();
  let pulse = 0;
  let lastW = 0, lastH = 0;
  // секунда на то, чтобы приготовиться, — первая точка сразу перед камерой
  const armedAt = performance.now() + 1200;
  const fwd = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  const inv = new THREE.Quaternion();

  let wakeLock: { release(): Promise<void> } | null = null;
  (navigator as unknown as { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock
    ?.request('screen')
    .then((l) => (wakeLock = l))
    .catch(() => {});
  (screen.orientation as unknown as { lock?: (o: string) => Promise<void> })?.lock?.('portrait')?.catch(() => {});
  keepScreenOn(true);

  const nextTarget = () => plan.find((t) => !captured.has(t.id));

  function updateHud() {
    counter.textContent = `${captured.size} / ${plan.length}`;
    const next = nextTarget();
    stageTitle.textContent = next ? STAGE_TITLES[next.stage] : 'Всё снято!';
    stageBar.querySelectorAll<HTMLSpanElement>('span').forEach((s) => {
      const st = Number(s.dataset.stage) as Stage;
      const all = plan.filter((t) => t.stage === st);
      s.classList.toggle('done', all.every((t) => captured.has(t.id)));
      s.classList.toggle('active', next?.stage === st);
    });
    undoBtn.disabled = shots.length === 0;
    doneBtn.disabled = !plan.filter((t) => t.stage === 0).every((t) => captured.has(t.id));
  }

  function resize() {
    const W = el.clientWidth, H = el.clientHeight;
    if (W !== lastW || H !== lastH) {
      renderer.setSize(W, H);
      lastW = W;
      lastH = H;
    }
    // FOV оверлея совпадает с видимой (обрезанной object-fit: cover) частью кадра
    const { w: fw, h: fh } = source.frameSize();
    const scale = Math.max(W / fw, H / fh);
    const tv = Math.tan((source.vfovFor(fw, fh) * DEG) / 2) * (H / (fh * scale));
    camera.fov = (2 * Math.atan(tv)) / DEG;
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
  }

  function addTile(id: number, preview: HTMLCanvasElement, q: THREE.Quaternion, vfov: number, aspect: number) {
    const tex = new THREE.CanvasTexture(preview);
    tex.colorSpace = THREE.SRGBColorSpace;
    const hh = 2 * R_TILE * Math.tan((vfov * DEG) / 2);
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(hh * aspect, hh),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.96, depthTest: false, depthWrite: false }),
    );
    mesh.quaternion.copy(q);
    mesh.position.set(0, 0, -R_TILE).applyQuaternion(q);
    mesh.renderOrder = 10 + shots.length;
    scene.add(mesh);
    tiles.set(id, mesh);
  }

  function disposeTile(m: THREE.Mesh) {
    scene.remove(m);
    m.geometry.dispose();
    const mat = m.material as THREE.MeshBasicMaterial;
    mat.map?.dispose();
    mat.dispose();
  }

  async function capture(t: Target) {
    busy = true;
    steady = 0;
    const q = orientation.captureQuaternion();
    try {
      const f = await source.grab();
      if (disposed) return;
      const vfov = source.vfovFor(f.w, f.h);
      shots.push({ targetId: t.id, blob: f.blob, q: [q.x, q.y, q.z, q.w], vfov, aspect: f.w / f.h, w: f.w, h: f.h });
      captured.add(t.id);
      addTile(t.id, f.preview, q, vfov, f.w / f.h);
      flash.classList.remove('go');
      void flash.offsetWidth;
      flash.classList.add('go');
      navigator.vibrate?.(18);
      updateHud();
      if (captured.size === plan.length) setTimeout(() => finish(true), 500);
    } catch (e) {
      console.error(e);
      toast('Не удалось сделать снимок');
    } finally {
      busy = false;
    }
  }

  function undo() {
    const s = shots.pop();
    if (!s) return;
    captured.delete(s.targetId);
    const m = tiles.get(s.targetId);
    if (m) disposeTile(m);
    tiles.delete(s.targetId);
    updateHud();
  }

  async function finish(auto = false) {
    if (finished || shots.length < 2) return;
    const left = plan.length - captured.size;
    if (!auto && left > 0) {
      const ok = await confirmDialog(
        'Сшить сейчас?',
        `Осталось ${left} точек. Непокрытые места заполнятся мягким размытием.`,
        'Сшить',
      );
      if (!ok || disposed) return;
    }
    finished = true;
    setPendingCapture({ shots: shots.slice(), lens });
    navigate('#/stitch', true);
  }

  async function close() {
    if (shots.length > 0) {
      const ok = await confirmDialog('Прервать съёмку?', 'Сделанные снимки не сохранятся.', 'Прервать', true);
      if (!ok) return;
    }
    navigate('#/');
  }

  function updateArrow(t: Target | undefined) {
    if (!t) {
      arrow.classList.remove('show');
      return;
    }
    tmp.set(t.dir[0], t.dir[1], t.dir[2]).applyQuaternion(inv.copy(camera.quaternion).invert());
    const tv = Math.tan((camera.fov * DEG) / 2), th = tv * camera.aspect;
    const onScreen = tmp.z < 0 && Math.abs(tmp.x / -tmp.z) < th * 0.85 && Math.abs(tmp.y / -tmp.z) < tv * 0.85;
    if (onScreen) {
      arrow.classList.remove('show');
      return;
    }
    let ax = tmp.x, ay = tmp.y;
    if (Math.hypot(ax, ay) < 1e-3) ax = 1;
    const a = Math.atan2(ay, ax);
    const W = el.clientWidth, H = el.clientHeight;
    const rx = W / 2 - 40, ry = H / 2 - 150;
    const c = Math.cos(a), s = Math.sin(a);
    const k = Math.min(rx / Math.max(1e-6, Math.abs(c)), ry / Math.max(1e-6, Math.abs(s)));
    arrow.style.transform = `translate(${W / 2 + c * k}px, ${H / 2 - s * k}px) translate(-50%, -50%) rotate(${-a}rad)`;
    arrow.classList.add('show');
  }

  function frame() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    pulse += dt;
    orientation.update(dt);
    camera.quaternion.copy(orientation.quaternion);
    resize();
    fwd.set(0, 0, -1).applyQuaternion(camera.quaternion);

    const next = nextTarget();
    let aligned: Target | null = null;
    let best = Infinity;
    for (const t of plan) {
      if (captured.has(t.id)) continue;
      const a = Math.acos(Math.max(-1, Math.min(1, fwd.x * t.dir[0] + fwd.y * t.dir[1] + fwd.z * t.dir[2]))) / DEG;
      if (a < best) {
        best = a;
        aligned = t;
      }
    }
    const isAligned = !!aligned && best < ALIGN_DEG;
    const still = orientation.speed < STEADY_SPEED;
    if (!isAligned || now < armedAt) steady = 0;
    else if (!busy && still) steady += dt;
    else if (!busy) steady = Math.max(0, steady - dt * 2);
    const p = Math.min(1, steady / HOLD_S);
    prog.style.strokeDashoffset = String(1 - p);
    reticle.classList.toggle('aligned', isAligned);
    if (p >= 1 && aligned && !busy && !finished) capture(aligned);

    hint.textContent = busy
      ? 'Снимаю…'
      : isAligned
        ? still
          ? 'Держи…'
          : 'Замри на секунду'
        : next
          ? STAGE_HINTS[next.stage]
          : 'Готово! Сшиваем…';

    plan.forEach((t, i) => {
      const s = dots[i];
      s.visible = !captured.has(t.id);
      if (!s.visible) return;
      const isNext = t === next;
      const mat = s.material;
      mat.map = isNext ? texNext : texIdle;
      mat.opacity = isNext || t.stage === next?.stage ? 1 : 0.4;
      const base = isNext ? 0.95 + 0.12 * Math.sin(pulse * 5) : t.stage === next?.stage ? 0.62 : 0.45;
      s.scale.set(base, base, 1);
    });

    updateArrow(next);
    renderer.render(scene, camera);
    raf = requestAnimationFrame(frame);
  }

  updateHud();
  raf = requestAnimationFrame(frame);

  if (isSim()) {
    (window as unknown as Record<string, unknown>).__pano = {
      targets: () =>
        plan.map((t) => ({ id: t.id, stage: t.stage, yaw: t.yaw / DEG, pitch: t.pitch / DEG, done: captured.has(t.id) })),
      lookAt: (y: number, p: number) => (orientation as SimOrientationSource).lookAt(y, p),
      shots: () => shots.length,
      finish: () => finish(true),
    };
  }

  return {
    stop() {
      disposed = true;
      cancelAnimationFrame(raf);
      orientation.stop();
      source.stop();
      tiles.forEach(disposeTile);
      dots.forEach((d) => d.material.dispose());
      texIdle.dispose();
      texNext.dispose();
      renderer.dispose();
      wakeLock?.release().catch(() => {});
      keepScreenOn(false);
      delete (window as unknown as Record<string, unknown>).__pano;
    },
  };
}
