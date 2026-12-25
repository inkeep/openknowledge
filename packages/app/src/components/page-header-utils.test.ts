import { describe, expect, test } from 'vitest';
import type { AssetVersion } from '@/editor/components/asset-upload-view';
import {
  focalYToObjectPosition,
  pageCoverAssetPath,
  pageIconAssetPath,
  parseFocalY,
  pickCoverKey,
  resolvePageCover,
  resolvePageIcon,
} from './page-header-utils';

function requested(path: string, etag = ''): string {
  return `/v1/brains/local/assets/download?path=${encodeURIComponent(path)}${etag}`;
}

describe('what a page icon and a page cover accept', () => {
  test('both show an image on the web by its address', () => {
    for (const url of [
      'https://example.com/logo.png',
      'http://example.com/logo.png',
      'https://example.com/image.png?v=2',
      'https://example.com/image.png#anchor',
    ]) {
      const shown = { kind: 'url', value: url };
      expect.soft([resolvePageIcon(url), resolvePageCover(url)], url).toEqual([shown, shown]);
      expect.soft([pageIconAssetPath(url), pageCoverAssetPath(url)], url).toEqual([null, null]);
    }
  });

  test('both show an image file of the brain by its path', () => {
    for (const [raw, path] of [
      ['assets/logo.png', 'assets/logo.png'],
      ['/attachments/banner.png', 'attachments/banner.png'],
      ['assets/icon.svg', 'assets/icon.svg'],
      ['assets/icon.avif', 'assets/icon.avif'],
      ['assets/icon.webp', 'assets/icon.webp'],
      ['/assets/50%25.png', 'assets/50%25.png'],
    ] as const) {
      const shown = { kind: 'path', value: requested(path) };
      expect.soft([resolvePageIcon(raw), resolvePageCover(raw)], raw).toEqual([shown, shown]);
      expect.soft([pageIconAssetPath(raw), pageCoverAssetPath(raw)], raw).toEqual([path, path]);
    }
    expect([
      pageIconAssetPath('./assets/logo.png'),
      pageCoverAssetPath('./assets/logo.png'),
    ]).toEqual(['assets/logo.png', 'assets/logo.png']);
  });

  test('neither shows an unsafe address, a path outside the brain, a file that is no image or a value that is no text', () => {
    for (const raw of [
      'javascript:alert(1).png',
      'data:image/png;base64,iVBORw0KGgo.png',
      '//evil.com/logo.png',
      '../secrets/logo.png',
      'assets/../secrets/logo.png',
      'assets/image.png?v=2',
      'assets/image.png#anchor',
      'https://example.com/doc.pdf',
      'docs/note.md',
      'archive.zip',
      `${'a'.repeat(3000)}.png`,
      'hi 📝',
      'привет',
      '',
      '   ',
      null,
      undefined,
      42,
      {},
    ]) {
      const name = String(raw).slice(0, 40);
      const nothing = { kind: 'unsupported', value: '' };
      expect.soft([resolvePageIcon(raw), resolvePageCover(raw)], name).toEqual([nothing, nothing]);
      expect.soft([pageIconAssetPath(raw), pageCoverAssetPath(raw)], name).toEqual([null, null]);
    }
  });

  test('only an icon can be an emoji', () => {
    for (const emoji of ['📝', '👨‍💻', '🇺🇸']) {
      expect.soft(resolvePageIcon(emoji), emoji).toEqual({ kind: 'emoji', value: emoji });
      expect.soft(resolvePageCover(emoji).kind, emoji).toBe('unsupported');
      expect.soft(pageIconAssetPath(emoji), emoji).toBeNull();
    }
  });

  test('a cover written as a wiki link shows the linked image', () => {
    for (const [raw, path] of [
      ['[[Attachments/pic.png]]', 'Attachments/pic.png'],
      ['[[banners/hero.jpg|Hero image]]', 'banners/hero.jpg'],
      ['[[banners/hero.png#top]]', 'banners/hero.png'],
    ] as const) {
      expect.soft(resolvePageCover(raw), raw).toEqual({ kind: 'path', value: requested(path) });
      expect.soft(pageCoverAssetPath(raw), raw).toBe(path);
    }
    expect(resolvePageCover('[[notes/plain-text]]').kind).toBe('unsupported');
  });

  test('a file of the brain is requested at its listed version, and not at all while the listing is awaited', () => {
    const listed: AssetVersion = { kind: 'known', version: 'v1' };
    const awaiting: AssetVersion = { kind: 'awaiting-listing' };
    for (const resolve of [resolvePageIcon, resolvePageCover]) {
      expect
        .soft([resolve('assets/logo.png', listed), resolve('assets/logo.png', awaiting)])
        .toEqual([
          { kind: 'path', value: requested('assets/logo.png', '&etag=v1') },
          { kind: 'path', value: undefined },
        ]);
      for (const raw of ['https://example.com/logo.png', '📝', 'docs/note.md']) {
        const shown = resolve(raw);
        expect.soft([resolve(raw, listed), resolve(raw, awaiting)], raw).toEqual([shown, shown]);
      }
    }
  });
});

test('a cover position is read from a number or its text, kept between top and bottom, and anything else is no position', () => {
  for (const [raw, position] of [
    [0, 0],
    [0.35, 0.35],
    [1, 1],
    ['0.35', 0.35],
    [-0.5, 0],
    ['-1', 0],
    [1.5, 1],
    ['42', 1],
    ['top', null],
    ['', null],
    [' \t\n', null],
    [null, null],
    [undefined, null],
    [{}, null],
    [[], null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
  ] as const) {
    expect.soft(parseFocalY(raw), JSON.stringify(raw)).toBe(position);
  }
});

test('a cover is framed at its position in whole percents, and in the middle without one', () => {
  expect([null, 0, 0.333, 0.5, 0.666, 1].map(focalYToObjectPosition)).toEqual([
    'center',
    'center 0%',
    'center 33%',
    'center 50%',
    'center 67%',
    'center 100%',
  ]);
});

test('a page shows its banner, or its cover when the banner is no image', () => {
  const cover = 'https://example.com/x.png';
  for (const [map, key] of [
    [{ banner: cover }, 'banner'],
    [{ cover }, 'cover'],
    [{ banner: 'https://example.com/a.png', cover }, 'banner'],
    [{ banner: '[[Attachments/hero.png]]', cover }, 'banner'],
    [{ banner: 'not-an-image', cover }, 'cover'],
    [{ banner: '', cover }, 'cover'],
    [{ banner: '[[notes/plain]]', cover }, 'cover'],
    [{}, null],
    [{ banner: 'x', cover: 'y' }, null],
    [{ banner: null, cover: null }, null],
  ] as const) {
    expect.soft(pickCoverKey(map), JSON.stringify(map)).toBe(key);
  }
});
