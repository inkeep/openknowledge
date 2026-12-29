import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, onTestFinished, test, vi } from 'vitest';
import { identifyRoot, inventoryImportedDocs } from './inventory.ts';

const LIBUV_POOL_THREADS = 4;

const calls = vi.hoisted(() => ({ inFlight: 0, peak: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const counted = <Args extends unknown[], Result>(call: (...args: Args) => Promise<Result>) => {
    return async (...args: Args): Promise<Result> => {
      calls.inFlight++;
      calls.peak = Math.max(calls.peak, calls.inFlight);
      try {
        await setImmediate();
        return await call(...args);
      } finally {
        calls.inFlight--;
      }
    };
  };
  return {
    ...fs,
    access: counted(fs.access),
    lstat: counted(fs.lstat as (...args: unknown[]) => Promise<unknown>),
    readdir: counted(fs.readdir as (...args: unknown[]) => Promise<unknown>),
    realpath: counted(fs.realpath as (...args: unknown[]) => Promise<unknown>),
  };
});

test('walking folders leaves one of the threads that every other file call shares free', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-calls-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'outer', 'inner'), { recursive: true });
  await mkdir(join(root, 'other'));
  await writeFile(join(root, 'outer', 'inner', 'image.png'), 'image');
  const identity = await identifyRoot(root);
  const folders: string[] = [];
  calls.peak = 0;

  for await (const _ of inventoryImportedDocs(
    identity,
    { isExcluded: () => false, isDirExcluded: () => false },
    { onDirectory: (path) => folders.push(path), onDirectoryIdentity: () => undefined },
  ));

  expect(folders).toEqual(['other', 'outer', 'outer/inner']);
  expect(calls.peak).toBeGreaterThan(0);
  expect(calls.peak).toBeLessThan(LIBUV_POOL_THREADS);
});
