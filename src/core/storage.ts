import type { Lens } from './camera';

/** Галерея хранится локально, в IndexedDB браузера. */
export interface PanoramaRecord {
  id: string;
  createdAt: number;
  title: string;
  width: number;
  height: number;
  shots: number;
  lens: Lens | null;
  demo?: boolean;
  image: Blob;
  thumb: Blob;
}

const DB_NAME = 'panorama360';
const STORE = 'panoramas';
let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const tx = d.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

export async function listPanoramas(): Promise<PanoramaRecord[]> {
  const all = await run<PanoramaRecord[]>('readonly', (s) => s.getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export function getPanorama(id: string): Promise<PanoramaRecord | undefined> {
  return run<PanoramaRecord | undefined>('readonly', (s) => s.get(id));
}

export async function savePanorama(rec: PanoramaRecord): Promise<void> {
  await run('readwrite', (s) => s.put(rec));
  // просим браузер не удалять данные при нехватке места
  navigator.storage?.persist?.().catch(() => {});
}

export async function deletePanorama(id: string): Promise<void> {
  await run('readwrite', (s) => s.delete(id));
}

export function newId(): string {
  return (crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`).replace(/-/g, '');
}
