import * as THREE from 'three';

/** Источник ориентации телефона (камера → мир, соглашения three.js). */
export interface OrientationSource {
  readonly quaternion: THREE.Quaternion;
  /** сглаженная угловая скорость, °/с */
  readonly speed: number;
  start(): Promise<void>;
  stop(): void;
  /** Ориентация, которая запишется вместе с кадром. */
  captureQuaternion(): THREE.Quaternion;
  /** Вызывается каждый кадр анимации. */
  update(dt: number): void;
}

export class SensorUnavailableError extends Error {
  constructor() {
    super('no-sensor');
  }
}

/** iOS 13+ требует явного разрешения, и только по нажатию пользователя. */
export async function requestOrientationPermission(): Promise<boolean> {
  const DOE = (window as unknown as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } })
    .DeviceOrientationEvent;
  if (DOE && typeof DOE.requestPermission === 'function') {
    try {
      return (await DOE.requestPermission()) === 'granted';
    } catch {
      return false;
    }
  }
  return true;
}

export function screenAngle(): number {
  const so = screen.orientation as ScreenOrientation | undefined;
  if (so && typeof so.angle === 'number') return so.angle;
  const legacy = (window as unknown as { orientation?: number }).orientation;
  return typeof legacy === 'number' ? legacy : 0;
}

const DEG = Math.PI / 180;

/** Ориентация по событию deviceorientation (гироскоп + акселерометр). */
export class DeviceOrientationSource implements OrientationSource {
  readonly quaternion = new THREE.Quaternion();
  speed = 0;
  private prev = new THREE.Quaternion();
  private prevT = 0;
  private has = false;
  private euler = new THREE.Euler();
  private q0 = new THREE.Quaternion();
  private readonly q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5));
  private readonly zee = new THREE.Vector3(0, 0, 1);
  private readonly onEvent = (e: DeviceOrientationEvent) => this.handle(e);

  start(): Promise<void> {
    window.addEventListener('deviceorientation', this.onEvent);
    return new Promise((resolve, reject) => {
      const t0 = performance.now();
      const check = () => {
        if (this.has) resolve();
        else if (performance.now() - t0 > 2500) reject(new SensorUnavailableError());
        else setTimeout(check, 50);
      };
      check();
    });
  }

  stop(): void {
    window.removeEventListener('deviceorientation', this.onEvent);
  }

  captureQuaternion(): THREE.Quaternion {
    return this.quaternion.clone();
  }

  update(): void {
    // если события перестали приходить — считаем, что телефон не двигается
    if (performance.now() - this.prevT > 250) this.speed *= 0.8;
  }

  private handle(e: DeviceOrientationEvent): void {
    if (e.alpha == null || e.beta == null || e.gamma == null) return;
    // Та же формула, что в классическом DeviceOrientationControls из three.js.
    this.euler.set(e.beta * DEG, e.alpha * DEG, -e.gamma * DEG, 'YXZ');
    const q = this.quaternion;
    q.setFromEuler(this.euler);
    q.multiply(this.q1);
    q.multiply(this.q0.setFromAxisAngle(this.zee, -screenAngle() * DEG));

    const now = performance.now();
    if (this.has) {
      const dt = Math.max(0.004, (now - this.prevT) / 1000);
      const ang = this.prev.angleTo(q) / DEG;
      this.speed = this.speed * 0.7 + (ang / dt) * 0.3;
    }
    this.prev.copy(q);
    this.prevT = now;
    this.has = true;
  }
}
