import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { LocalAssetStore } from './local-asset-store.ts';
import { type AssetByteRange, AssetReadEndedEarlyError } from './providers.ts';

const originalBytes = Buffer.from('ordinary sample\n'.repeat(64 * 1024));
const shortenedSize = originalBytes.byteLength / 2;

async function startDownload({ onTestFinished, signal }: TestContext, range?: AssetByteRange) {
  const contentDir = createTempDirFactory(onTestFinished)('ok-local-download-');
  const fileName = 'sample.txt';
  const path = join(contentDir, fileName);
  writeFileSync(path, originalBytes);
  const store = new LocalAssetStore({ contentDir, uploadStagingDir: contentDir });
  const asset = await store.get(fileName, range === undefined ? undefined : { range });
  assert(asset.ok);
  const reader = asset.stream.getReader();
  onTestFinished(async () => {
    await Promise.allSettled([reader.cancel()]);
    reader.releaseLock();
  });
  expect(asset.byteLength).toBe(originalBytes.byteLength);
  const first = await reader.read();
  signal.throwIfAborted();
  assert(!first.done);
  expect(first.value.byteLength).toBeGreaterThan(0);
  expect(first.value.byteLength).toBeLessThan(shortenedSize);
  return { path, reader, firstBytes: first.value };
}

async function readRemainingBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks);
}

test.for([
  { name: 'the whole file', range: undefined },
  { name: 'a range', range: { start: 4096, end: originalBytes.byteLength - 1 } },
  { name: 'an oversized range', range: { start: 4096, end: originalBytes.byteLength + 1024 } },
])(
  'a download of $name delivers only the announced bytes when the file grows',
  async ({ range }, context) => {
    const { path, reader, firstBytes } = await startDownload(context, range);
    appendFileSync(path, 'one more line\n');
    expect(statSync(path).size).toBeGreaterThan(originalBytes.byteLength);

    const expectedBytes =
      range === undefined
        ? originalBytes
        : originalBytes.subarray(
            range.start,
            Math.min(range.end, originalBytes.byteLength - 1) + 1,
          );
    const bytes = Buffer.concat([firstBytes, await readRemainingBytes(reader)]);
    expect(bytes.byteLength).toBe(expectedBytes.byteLength);
    expect(bytes.equals(expectedBytes)).toBe(true);
  },
);

test.for([
  { name: 'the whole file', range: undefined },
  { name: 'a range', range: { start: 4096, end: originalBytes.byteLength - 1 } },
])(
  'a download of $name reports an incomplete read when the file ends early',
  async ({ range }, context) => {
    const { path, reader } = await startDownload(context, range);
    truncateSync(path, shortenedSize);
    expect(statSync(path).size).toBe(shortenedSize);

    const remainingByteCount = readRemainingBytes(reader).then((bytes) => bytes.byteLength);
    await expect(remainingByteCount).rejects.toThrow(AssetReadEndedEarlyError);
  },
);

test('a ranged download reports an incomplete read when truncated before the first byte', async ({
  onTestFinished,
}) => {
  const contentDir = createTempDirFactory(onTestFinished)('ok-ranged-early-eof-');
  const path = join(contentDir, 'sample.txt');
  writeFileSync(path, originalBytes);
  const store = new LocalAssetStore({ contentDir, uploadStagingDir: contentDir });

  const asset = await store.get('sample.txt', { range: { start: 4096, end: 8191 } });
  assert(asset.ok);
  const reader = asset.stream.getReader();
  onTestFinished(async () => {
    await Promise.allSettled([reader.cancel()]);
    reader.releaseLock();
  });
  truncateSync(path, 0);

  await expect(readRemainingBytes(reader)).rejects.toThrow(AssetReadEndedEarlyError);
});

test('an empty download stays empty when the file grows', async ({ onTestFinished, signal }) => {
  const contentDir = createTempDirFactory(onTestFinished)('ok-empty-download-');
  const path = join(contentDir, 'sample.txt');
  writeFileSync(path, '');
  const store = new LocalAssetStore({ contentDir, uploadStagingDir: contentDir });

  const asset = await store.get('sample.txt');
  assert(asset.ok);
  const reader = asset.stream.getReader();
  onTestFinished(async () => {
    await Promise.allSettled([reader.cancel()]);
    reader.releaseLock();
  });
  expect(asset.byteLength).toBe(0);
  signal.throwIfAborted();
  appendFileSync(path, 'one more line\n');
  expect(statSync(path).size).toBeGreaterThan(0);

  expect((await readRemainingBytes(reader)).byteLength).toBe(0);
});

test('an out-of-bounds ranged download stays empty when the file grows', async ({
  onTestFinished,
  signal,
}) => {
  const contentDir = createTempDirFactory(onTestFinished)('ok-oob-range-download-');
  const path = join(contentDir, 'sample.txt');
  writeFileSync(path, 'short');
  const store = new LocalAssetStore({ contentDir, uploadStagingDir: contentDir });

  const asset = await store.get('sample.txt', { range: { start: 100, end: 200 } });
  assert(asset.ok);
  const reader = asset.stream.getReader();
  onTestFinished(async () => {
    await Promise.allSettled([reader.cancel()]);
    reader.releaseLock();
  });
  expect(asset.byteLength).toBe(5);
  signal.throwIfAborted();
  appendFileSync(path, 'x'.repeat(300));
  expect(statSync(path).size).toBeGreaterThan(200);

  expect((await readRemainingBytes(reader)).byteLength).toBe(0);
});

const renameReplacesOpenFiles = process.platform !== 'win32';

test.runIf(renameReplacesOpenFiles).for([
  { name: 'the whole file', range: undefined },
  { name: 'a range', range: { start: 4096, end: 8191 } },
])(
  'a download of $name keeps reading the announced file after another is saved over it',
  async ({ range }, { onTestFinished }) => {
    const contentDir = createTempDirFactory(onTestFinished)('ok-replaced-download-');
    const path = join(contentDir, 'sample.txt');
    const savedPath = join(contentDir, 'sample.txt.saving');
    const replacementBytes = Buffer.from('replacement text\n'.repeat(128 * 1024));
    writeFileSync(path, originalBytes);
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: contentDir });

    const asset = await store.get('sample.txt', range === undefined ? undefined : { range });
    assert(asset.ok);
    const reader = asset.stream.getReader();
    onTestFinished(async () => {
      await Promise.allSettled([reader.cancel()]);
      reader.releaseLock();
    });
    writeFileSync(savedPath, replacementBytes);
    renameSync(savedPath, path);
    expect(statSync(path).size).toBe(replacementBytes.byteLength);

    expect(asset.byteLength).toBe(originalBytes.byteLength);
    const expectedBytes =
      range === undefined ? originalBytes : originalBytes.subarray(range.start, range.end + 1);
    expect((await readRemainingBytes(reader)).equals(expectedBytes)).toBe(true);
  },
);

const permissionsRefuseReads = process.platform !== 'win32' && process.getuid?.() !== 0;

test.runIf(permissionsRefuseReads).for([
  { name: 'the whole file', range: undefined },
  { name: 'a range', range: { start: 4096, end: 8191 } },
])(
  'a download of $name from a file listed but not readable is announced and fails when its bytes are read',
  async ({ range }, { onTestFinished }) => {
    const contentDir = createTempDirFactory(onTestFinished)('ok-unreadable-download-');
    const path = join(contentDir, 'sample.txt');
    writeFileSync(path, originalBytes);
    chmodSync(path, 0o000);
    expect(statSync(path).isFile()).toBe(true);
    expect(() => readFileSync(path)).toThrow(expect.objectContaining({ code: 'EACCES' }));
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: contentDir });

    const asset = await store.get('sample.txt', range === undefined ? undefined : { range });
    expect(asset).toMatchObject({
      ok: true,
      byteLength: originalBytes.byteLength,
      path: 'sample.txt',
    });
    assert(asset.ok);
    const reader = asset.stream.getReader();
    onTestFinished(async () => {
      await Promise.allSettled([reader.cancel()]);
      reader.releaseLock();
    });

    await expect(readRemainingBytes(reader)).rejects.toMatchObject({ code: 'EACCES' });
  },
);
