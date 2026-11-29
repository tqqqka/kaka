import { Capacitor, registerPlugin } from '@capacitor/core';

/**
 * Мост к нативной части Android-приложения (android/.../PanoNativePlugin.java).
 * В браузере всё это недоступно, и используются веб-аналоги.
 */
interface PanoNativePlugin {
  saveToGallery(o: { data: string; fileName: string }): Promise<{ uri: string; album: string }>;
  share(o: { data: string; fileName: string }): Promise<void>;
  keepScreenOn(o: { on: boolean }): Promise<void>;
}

const PanoNative = registerPlugin<PanoNativePlugin>('PanoNative');

export function isNativeApp(): boolean {
  return Capacitor.isNativePlatform();
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export async function saveToGallery(blob: Blob, fileName: string): Promise<string> {
  const res = await PanoNative.saveToGallery({ data: await blobToBase64(blob), fileName });
  return res.album;
}

export async function nativeShare(blob: Blob, fileName: string): Promise<void> {
  await PanoNative.share({ data: await blobToBase64(blob), fileName });
}

export function keepScreenOn(on: boolean): void {
  if (isNativeApp()) PanoNative.keepScreenOn({ on }).catch(() => {});
}
