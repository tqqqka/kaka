/**
 * Добавляет в JPEG метаданные Google Photo Sphere (XMP GPano).
 * Благодаря им Google Фото, Facebook, VK и другие сервисы
 * открывают файл как интерактивную 360° панораму.
 */
export function buildGPanoXmp(w: number, h: number): string {
  return (
    '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description rdf:about="" xmlns:GPano="http://ns.google.com/photos/1.0/panorama/"' +
    ' GPano:ProjectionType="equirectangular"' +
    ' GPano:UsePanoramaViewer="True"' +
    ` GPano:FullPanoWidthPixels="${w}"` +
    ` GPano:FullPanoHeightPixels="${h}"` +
    ` GPano:CroppedAreaImageWidthPixels="${w}"` +
    ` GPano:CroppedAreaImageHeightPixels="${h}"` +
    ' GPano:CroppedAreaLeftPixels="0"' +
    ' GPano:CroppedAreaTopPixels="0"' +
    ' GPano:CaptureSoftware="Panorama 360"/>' +
    '</rdf:RDF></x:xmpmeta>' +
    '<?xpacket end="w"?>'
  );
}

export function injectXmp(jpeg: Uint8Array, xmp: string): Uint8Array {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('Это не JPEG');
  const enc = new TextEncoder();
  const header = enc.encode('http://ns.adobe.com/xap/1.0/\0');
  const body = enc.encode(xmp);
  const len = header.length + body.length + 2;
  if (len > 0xffff) throw new Error('XMP слишком большой');

  // вставляем после SOI и APP0 (JFIF), если он есть
  let pos = 2;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) pos = 4 + ((jpeg[4] << 8) | jpeg[5]);

  const out = new Uint8Array(jpeg.length + len + 2);
  out.set(jpeg.subarray(0, pos), 0);
  out[pos] = 0xff;
  out[pos + 1] = 0xe1;
  out[pos + 2] = len >> 8;
  out[pos + 3] = len & 0xff;
  out.set(header, pos + 4);
  out.set(body, pos + 4 + header.length);
  out.set(jpeg.subarray(pos), pos + 2 + len);
  return out;
}

export async function withGPano(jpeg: Blob, w: number, h: number): Promise<Blob> {
  const bytes = new Uint8Array(await jpeg.arrayBuffer());
  return new Blob([injectXmp(bytes, buildGPanoXmp(w, h)) as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' });
}
