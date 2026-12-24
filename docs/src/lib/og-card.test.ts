import { PUBLISH_CARD } from '@inkeep/openknowledge-core/publish-card';
import { ImageResponse } from 'next/og';
import { createElement, type ReactElement } from 'react';
import sharp from 'sharp';
import { expect, test, vi } from 'vitest';
import {
  BrandCard,
  DocPageCard,
  dmSansFontsArg,
  loadDmSans,
  OG_RESPONSE_HEADERS,
  OG_SIZE,
} from './og-card';

test('loads both DM Sans WOFF files without fetching', async ({ onTestFinished }) => {
  const fetch = vi.fn(() => {
    throw new Error('OG fonts must be available offline');
  });
  vi.stubGlobal('fetch', fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });

  const fonts = await loadDmSans();
  expect(fetch).not.toHaveBeenCalled();
  for (const data of [fonts[300], fonts[500]]) {
    const header = new DataView(data);
    expect(header.getUint32(0)).toBe(0x774f4646);
    expect(header.getUint32(8)).toBeGreaterThan(44);
    expect(data.byteLength).toBe(header.getUint32(8));
  }
  expect(Buffer.from(fonts[300]).equals(Buffer.from(fonts[500]))).toBe(false);
});

test('lets caches refresh unversioned cards within a day and keeps them out of search', () => {
  const lifetimes = [
    ...OG_RESPONSE_HEADERS['Cache-Control'].matchAll(/\b(max-age|s-maxage)=(\d+)/g),
  ].map(([, directive, seconds]) => ({ directive, seconds: Number(seconds) }));
  expect(lifetimes.map(({ directive }) => directive)).toContain('max-age');
  for (const { seconds } of lifetimes) expect(seconds).toBeLessThanOrEqual(24 * 60 * 60);
  expect(OG_RESPONSE_HEADERS['X-Robots-Tag']).toBe('noindex');
});

async function pixels(card: ReactElement, fonts?: ReturnType<typeof dmSansFontsArg>) {
  const image = new ImageResponse(card, { ...OG_SIZE, fonts });
  const png = sharp(await image.arrayBuffer());
  expect(await png.metadata()).toMatchObject({ format: 'png', width: 1200, height: 630 });
  return png.ensureAlpha().raw().toBuffer();
}

test.each([
  { name: 'brand', card: createElement(BrandCard) },
  {
    name: 'docs',
    card: createElement(DocPageCard, {
      title: 'Renamed settings folder and environment variables',
      description:
        'What to do when a release that uses the `openknowledge` command, `.openknowledge/` and `OPENKNOWLEDGE_*` environment variables replaces one that used `ok`, `.ok/` and `OK_*` names.',
    }),
  },
])('renders the $name card in DM Sans', async ({ card }) => {
  expect(OG_SIZE).toEqual({ width: PUBLISH_CARD.width, height: PUBLISH_CARD.height });
  const fallback = await pixels(card);
  const rendered = await pixels(card, dmSansFontsArg(await loadDmSans()));
  let changed = 0;
  for (let i = 0; i < rendered.length; i += 4) {
    if (rendered.readUInt32LE(i) !== fallback.readUInt32LE(i)) changed++;
  }
  expect(changed).toBeGreaterThan(10_000);
});
