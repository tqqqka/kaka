import * as THREE from 'three';
import { LONG_SIDE_FOV, makePreview, vfovForFrame, type FrameSource, type GrabbedFrame, type Lens } from './camera';
import { renderDemoPanorama } from './demo';
import { canvasToBlob, ctx2d, makeCanvas, rgbaToCanvas } from './images';
import type { OrientationSource } from './orientation';

/**
 * Режим симуляции (?sim=1): камера и гироскоп заменены рендером демо-сцены.
 * Позволяет проверить весь путь «съёмка → сшивание» на компьютере и в автотестах.
 * Параметры URL: noise — ошибка «гироскопа» в градусах (по умолчанию 1.5),
 * fov — реальный вертикальный FOV симулируемой камеры.
 */

export function isSim(): boolean {
  return new URLSearchParams(location.search).has('sim');
}

function param(name: string, def: number): number {
  const v = parseFloat(new URLSearchParams(location.search).get(name) ?? '');
  return Number.isFinite(v) ? v : def;
}

const DEG = Math.PI / 180;

export class SimOrientationSource implements OrientationSource {
  readonly quaternion = new THREE.Quaternion();
  speed = 0;
  yaw = 0;
  pitch = 0;
  private prev = new THREE.Quaternion();
  private first = true;
  private noiseDeg = param('noise', 1.5);
  private keys = new Set<string>();
  private detach: (() => void) | null = null;

  constructor(private surface: HTMLElement) {
    this.apply();
  }

  async start(): Promise<void> {
    let drag: { x: number; y: number } | null = null;
    const down = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest('button')) return;
      drag = { x: e.clientX, y: e.clientY };
    };
    const move = (e: PointerEvent) => {
      if (!drag) return;
      const k = 70 / Math.max(300, this.surface.clientHeight);
      this.yaw -= (e.clientX - drag.x) * k * DEG;
      this.pitch = Math.max(-89.9 * DEG, Math.min(89.9 * DEG, this.pitch + (e.clientY - drag.y) * k * DEG));
      drag = { x: e.clientX, y: e.clientY };
    };
    const up = () => (drag = null);
    const kd = (e: KeyboardEvent) => this.keys.add(e.key);
    const ku = (e: KeyboardEvent) => this.keys.delete(e.key);
    this.surface.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('keydown', kd);
    window.addEventListener('keyup', ku);
    this.detach = () => {
      this.surface.removeEventListener('pointerdown', down);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('keydown', kd);
      window.removeEventListener('keyup', ku);
    };
  }

  stop(): void {
    this.detach?.();
  }

  lookAt(yawDeg: number, pitchDeg: number): void {
    this.yaw = yawDeg * DEG;
    this.pitch = pitchDeg * DEG;
  }

  private apply(): void {
    this.quaternion.setFromEuler(new THREE.Euler(this.pitch, -this.yaw, 0, 'YXZ'));
  }

  update(dt: number): void {
    const v = 60 * DEG * dt;
    if (this.keys.has('ArrowLeft') || this.keys.has('a')) this.yaw -= v;
    if (this.keys.has('ArrowRight') || this.keys.has('d')) this.yaw += v;
    if (this.keys.has('ArrowUp') || this.keys.has('w')) this.pitch = Math.min(89.9 * DEG, this.pitch + v);
    if (this.keys.has('ArrowDown') || this.keys.has('s')) this.pitch = Math.max(-89.9 * DEG, this.pitch - v);
    this.apply();
    if (!this.first && dt > 0) {
      const inst = this.prev.angleTo(this.quaternion) / DEG / dt;
      this.speed = this.speed * 0.7 + inst * 0.3;
    }
    this.first = false;
    this.prev.copy(this.quaternion);
  }

  trueQuaternion(): THREE.Quaternion {
    return this.quaternion.clone();
  }

  /** «Гироскоп» с ошибкой — как у настоящего телефона. */
  captureQuaternion(): THREE.Quaternion {
    const axis = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
    const g = Math.sqrt(-2 * Math.log(Math.random() + 1e-9)) * Math.cos(2 * Math.PI * Math.random());
    const noise = new THREE.Quaternion().setFromAxisAngle(axis, g * this.noiseDeg * DEG);
    return this.quaternion.clone().multiply(noise);
  }
}

let worldCanvas: HTMLCanvasElement | null = null;
function demoWorld(): HTMLCanvasElement {
  if (!worldCanvas) worldCanvas = rgbaToCanvas({ data: renderDemoPanorama(2048, 1024), w: 2048, h: 1024 });
  return worldCanvas;
}

export class SimCamera implements FrameSource {
  readonly element: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private raf = 0;
  private readonly W = 720;
  private readonly H = 960;
  private longFov: number;

  constructor(
    readonly lens: Lens,
    private orientation: SimOrientationSource,
  ) {
    this.longFov = LONG_SIDE_FOV[lens];
    const trueFov = param('fov', this.longFov - 3);
    this.element = makeCanvas(this.W, this.H);
    this.renderer = new THREE.WebGLRenderer({ canvas: this.element, preserveDrawingBuffer: true, antialias: true });
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(this.W, this.H, false);
    this.camera = new THREE.PerspectiveCamera(trueFov, this.W / this.H, 0.1, 100);
    const tex = new THREE.CanvasTexture(demoWorld());
    tex.colorSpace = THREE.SRGBColorSpace;
    const geo = new THREE.SphereGeometry(50, 96, 48);
    geo.scale(-1, 1, 1);
    geo.rotateY(-Math.PI / 2);
    this.scene.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex })));
    const loop = () => {
      this.render();
      this.raf = requestAnimationFrame(loop);
    };
    loop();
  }

  private render(): void {
    this.camera.quaternion.copy(this.orientation.trueQuaternion());
    this.renderer.render(this.scene, this.camera);
  }

  frameSize() {
    return { w: this.W, h: this.H };
  }

  vfovFor(w: number, h: number): number {
    return vfovForFrame(this.longFov, w, h);
  }

  async grab(): Promise<GrabbedFrame> {
    this.render();
    const c = makeCanvas(this.W, this.H);
    ctx2d(c).drawImage(this.element, 0, 0);
    const preview = await makePreview(c, this.W, this.H);
    return { blob: await canvasToBlob(c, 'image/jpeg', 0.92), preview, w: this.W, h: this.H };
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    this.renderer.dispose();
  }
}
