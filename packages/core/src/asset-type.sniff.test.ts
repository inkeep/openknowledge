import { gzipSync } from 'node:zlib';
import { expect, test } from 'vitest';
import { cloudAssetExtFor, cloudAssetExtFromSniff, SNIFF_HEAD_BYTES } from './asset-type.ts';

function tarBytes(): Uint8Array {
  const header = new Uint8Array(512);
  const ascii = (text: string, offset: number) =>
    header.set(new TextEncoder().encode(text), offset);
  const body = new TextEncoder().encode('hello\n');
  ascii('readme.txt', 0);
  ascii('0000644\0', 100);
  ascii('0000000\0', 108);
  ascii('0000000\0', 116);
  ascii(`${body.byteLength.toString(8).padStart(11, '0')}\0`, 124);
  ascii('00000000000\0', 136);
  ascii('        ', 148);
  ascii('0', 156);
  ascii('ustar\0', 257);
  ascii('00', 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  ascii(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  const tar = new Uint8Array(512 * 4);
  tar.set(header, 0);
  tar.set(body, 512);
  return tar;
}

function tiffWithLateDirectory(byteOrder: 'II' | 'MM'): Uint8Array {
  const directoryOffset = SNIFF_HEAD_BYTES * 2;
  const bytes = new Uint8Array(directoryOffset + 6);
  const view = new DataView(bytes.buffer);
  const little = byteOrder === 'II';
  bytes.set(new TextEncoder().encode(byteOrder), 0);
  view.setUint16(2, 42, little);
  view.setUint32(4, directoryOffset, little);
  return bytes;
}

function imageFileHead(major: string, compatible: readonly string[], followedBy = ''): Uint8Array {
  const ascii = new TextEncoder();
  const brands = ascii.encode(compatible.join(''));
  const bytes = new Uint8Array(16 + brands.byteLength + 64);
  new DataView(bytes.buffer).setUint32(0, 16 + brands.byteLength);
  bytes.set(ascii.encode(`ftyp${major}`), 4);
  bytes.set(brands, 16);
  bytes.set(ascii.encode(followedBy), 16 + brands.byteLength);
  return bytes;
}

test.each([
  ['mif1', ['mif1', 'avif', 'miaf'], 'avif'],
  ['msf1', ['msf1', 'avis'], 'avif'],
  ['mif1', ['mif1', 'heic'], 'heic'],
  ['mif1', [], 'heic'],
  ['heic', ['mif1', 'heic'], 'heic'],
] as const)(
  'an image whose header names %s, compatible with %j, is %s',
  async (major, compatible, ext) => {
    expect(await cloudAssetExtFor('upload', imageFileHead(major, compatible))).toBe(ext);
  },
);

test.each([
  ['past the end of the header', ['mif1', 'heic'], 'avif'],
  ['that the end of the header cuts off', ['mif1', 'av'], 'if'],
] as const)('an avif brand %s does not make an image avif', async (_, compatible, followedBy) => {
  expect(await cloudAssetExtFor('upload', imageFileHead('mif1', compatible, followedBy))).toBe(
    'heic',
  );
});

test('a gzipped tarball is admitted under the gz kind the cloud stores', async () => {
  expect(await cloudAssetExtFor('upload', gzipSync(tarBytes()))).toBe('gz');
});

test('plain gzip and an uncompressed tarball keep their own kinds', async () => {
  expect(await cloudAssetExtFor('upload', gzipSync('plain text'))).toBe('gz');
  expect(await cloudAssetExtFor('upload', tarBytes())).toBe('tar');
});

test.each(['II', 'MM'] as const)(
  'a %s TIFF whose directory sits past the sniff window is still a tiff',
  async (order) => {
    expect(await cloudAssetExtFor('upload', tiffWithLateDirectory(order))).toBe('tiff');
  },
);

test('the tiff signature fallback applies only when the sniffer named nothing', () => {
  const head = tiffWithLateDirectory('II').subarray(0, SNIFF_HEAD_BYTES);
  expect(cloudAssetExtFromSniff(undefined, head)).toBe('tiff');
  expect(cloudAssetExtFromSniff('cr2', head)).toBeUndefined();
});

test.each([
  ['text named like an image', new TextEncoder().encode('This is text pretending to be a PNG.\n')],
  ['a legacy Office container', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
  ['an empty file', new Uint8Array(0)],
])('%s names no admitted kind', async (_label, bytes) => {
  expect(await cloudAssetExtFor('upload', bytes)).toBeUndefined();
});

test('sandboxed html is never an admitted kind even when named directly', () => {
  expect(cloudAssetExtFromSniff('html', new Uint8Array(0))).toBeUndefined();
});
