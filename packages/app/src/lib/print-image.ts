function orientation(exif: Uint8Array): number {
  if (exif.length < 14) return 1;
  const tiff = new DataView(exif.buffer, exif.byteOffset + 6, exif.length - 6);
  const little = tiff.getUint16(0) === 0x4949;
  const start = tiff.getUint32(4, little);
  if (start + 2 > tiff.byteLength) return 1;
  const count = tiff.getUint16(start, little);
  for (let i = 0; i < count; i++) {
    const at = start + 2 + 12 * i;
    if (at + 12 > tiff.byteLength) break;
    if (tiff.getUint16(at, little) === 0x112) return tiff.getUint16(at + 8, little);
  }
  return 1;
}

function startsWith(bytes: Uint8Array, name: string): boolean {
  for (let i = 0; i < name.length; i++) if (bytes[i] !== name.charCodeAt(i)) return false;
  return true;
}

const SHAPES_THE_PICTURE = new Map([
  [0xe0, 'JFIF\0'],
  [0xe2, 'ICC_PROFILE\0'],
  [0xee, 'Adobe'],
]);

function clearDetails(marker: number, body: Uint8Array) {
  const name = SHAPES_THE_PICTURE.get(marker);
  if (name && startsWith(body, name)) {
    if (marker === 0xe0) body.fill(0, 12);
    return;
  }
  const turn = startsWith(body, 'Exif\0') ? orientation(body) : 1;
  body.fill(0);
  if (turn < 2 || turn > 8) return;
  body.set([0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8]);
  body.set([0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, turn], 14);
}

export function printJpeg(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  let at = 2;
  for (;;) {
    at = bytes.indexOf(0xff, at);
    if (at < 0) return bytes;
    const marker = bytes[at + 1];
    if (marker === 0xd9) return bytes.subarray(0, at + 2);
    const end = at + 2 + (bytes[at + 2] << 8) + bytes[at + 3];
    const isSegment = marker >= 0xc0 && marker < 0xff && !(marker >= 0xd0 && marker <= 0xd9);
    if (!isSegment || !(end >= at + 4 && end <= bytes.length)) {
      at += 1;
      continue;
    }
    if (marker >= 0xe0 && marker <= 0xef) clearDetails(marker, bytes.subarray(at + 4, end));
    if (marker === 0xfe) bytes.fill(0, at + 4, end);
    at = end;
  }
}
