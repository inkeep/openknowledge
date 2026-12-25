import { describe, expect, test } from 'vitest';
import { findOversizedStartupChunks, startupChunkSizePlugin } from './startup-chunk-size-plugin.ts';

function chunk(fileName: string, sizeBytes: number, imports: string[] = [], isEntry = false) {
  return { type: 'chunk' as const, fileName, isEntry, imports, code: 'x'.repeat(sizeBytes) };
}

function asset(fileName: string) {
  return { type: 'asset' as const, fileName };
}

function bundleOf(...items: Array<ReturnType<typeof chunk> | ReturnType<typeof asset>>) {
  return Object.fromEntries(items.map((item) => [item.fileName, item]));
}

describe('findOversizedStartupChunks', () => {
  test('flags oversized chunks reached from an entry by static imports, largest first, and no lazy chunk or asset', () => {
    const bundle = bundleOf(
      chunk('index.js', 1_600_000, ['small.js'], true),
      chunk('small.js', 1000, ['vendor.js', 'index.js']),
      chunk('vendor.js', 1_700_000),
      chunk('lazy.js', 1_821_070, ['vendor.js']),
      asset('pdf.worker.mjs'),
    );
    expect(findOversizedStartupChunks(bundle, { limitKb: 1500 })).toEqual([
      { fileName: 'vendor.js', sizeKb: 1700 },
      { fileName: 'index.js', sizeKb: 1600 },
    ]);
  });

  test('measures UTF-8 bytes, not string length', () => {
    const bundle = bundleOf({ ...chunk('index.js', 0, [], true), code: 'é'.repeat(600) });
    expect(findOversizedStartupChunks(bundle, { limitKb: 1 })).toEqual([
      { fileName: 'index.js', sizeKb: 1.2 },
    ]);
  });
});

describe('startupChunkSizePlugin', () => {
  test('a build warns once per oversized startup chunk, naming it, its size and the limit', () => {
    const plugin = startupChunkSizePlugin({ limitKb: 1500 });
    const warnings: string[] = [];
    const writeBundle = plugin.writeBundle as (
      this: { warn: (message: string) => void },
      options: unknown,
      bundle: ReturnType<typeof bundleOf>,
    ) => void;
    writeBundle.call(
      { warn: (message) => warnings.push(message) },
      {},
      bundleOf(chunk('index.js', 1_542_240, [], true), chunk('lazy.js', 2_222_990)),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('index.js is 1542.24 kB');
    expect(warnings[0]).toContain('1500 kB limit');
  });
});
