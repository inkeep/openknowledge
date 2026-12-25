import { describe, expect, test } from 'vitest';
import {
  assetViewOf,
  listedAssetView,
  viewerExtensionOf,
  viewerExtensionOfPath,
} from './asset-view';

const KIB = 1024;

describe('the view a listed file offers', () => {
  test.each([
    ['deck.zip', 'zip'],
    ['blob.bin', 'generic'],
  ])(
    '%s sniffed as %s is not offered as text, so its body is never fetched as text',
    (path, assetClass) => {
      expect(listedAssetView({ path, assetClass, size: 600 * KIB })).toEqual({ kind: 'card' });
    },
  );

  test('a file sniffed as text with no media kind of its own opens as text', () => {
    expect(listedAssetView({ path: 'notes.dat', assetClass: 'text', size: 600 * KIB })).toEqual({
      kind: 'text',
    });
  });

  test('an empty file named with a textual type is still offered as text', () => {
    expect(
      listedAssetView({ path: 'notes.dat', extension: 'dat', assetClass: 'json', size: 0 }),
    ).toEqual({ kind: 'card-offering-text' });
  });

  test('a file named as an image whose bytes sniffed as a PDF opens the PDF view', () => {
    expect(listedAssetView({ path: 'scan.png', assetClass: 'pdf', size: 600 * KIB })).toEqual({
      kind: 'pdf',
    });
  });

  test('a file named as an image whose bytes sniffed as nothing known is not drawn', () => {
    expect(listedAssetView({ path: 'photo.png', assetClass: 'generic', size: 600 * KIB })).toEqual({
      kind: 'card',
    });
  });

  test('a file whose class was never sniffed is offered as text up to the text limit', () => {
    expect(listedAssetView({ path: 'blob.dat', assetClass: undefined, size: 600 * KIB })).toEqual({
      kind: 'card-offering-text',
    });
  });
});

describe('the view a stored file opens with once its class is listed', () => {
  test('a skill-folder PNG draws as an image, whatever kind its entry point guessed', () => {
    expect(
      assetViewOf({
        mediaKind: 'pdf',
        name: 'skills/demo/LOGO.PNG',
        assetClass: 'skillfile',
        byteLength: 4 * KIB,
      }),
    ).toEqual({ kind: 'image' });
  });

  test('a file named .png that holds HEIC shows the file card, though its entry point guessed an image', () => {
    expect(
      assetViewOf({
        mediaKind: 'image',
        name: 'photo.png',
        assetClass: 'heic',
        byteLength: 4 * KIB,
      }),
    ).toEqual({ kind: 'card' });
  });

  test('a file whose class is not listed yet opens with the kind its entry point gave', () => {
    expect(
      assetViewOf({
        mediaKind: 'image',
        name: 'icon.bmp',
        assetClass: undefined,
        byteLength: 4 * KIB,
      }),
    ).toEqual({ kind: 'image' });
    expect(
      assetViewOf({
        mediaKind: null,
        name: 'photo.png',
        assetClass: undefined,
        byteLength: 4 * KIB,
      }),
    ).toEqual({ kind: 'card-offering-text' });
  });
});

describe('the extension a file viewer reads from a file name', () => {
  test.each([
    ['.yaml', 'yaml'],
    ['archive.tar.gz', 'gz'],
    ['blob', ''],
  ])('%j reads as %j', (fileName, extension) => {
    expect(viewerExtensionOf(fileName)).toBe(extension);
  });
});

describe('the extension a file viewer reads from a file path', () => {
  test.each([
    ['v1.2/notes', ''],
    ['a/report.pdf', 'pdf'],
  ])('%j reads as %j', (path, extension) => {
    expect(viewerExtensionOfPath(path)).toBe(extension);
  });
});
