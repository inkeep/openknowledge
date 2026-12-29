import { lstatSync, type PathLike, renameSync, type StatOptions } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { scanDiskAssets, scanStorableDiskAssets } from './asset-lane.ts';

const stats = vi.hoisted(() => ({
  active: 0,
  peak: 0,
  paths: [] as string[],
  move: false,
  errors: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async lstat(path: PathLike, options?: StatOptions) {
      const name = basename(String(path));
      stats.paths.push(name);
      stats.active++;
      stats.peak = Math.max(stats.peak, stats.active);
      try {
        if (stats.active === 1) await setImmediate();
        if (stats.move && stats.paths.length === 5) {
          const old = lstatSync(path, options);
          renameSync(join(root, stats.paths[3]), path);
          return old;
        }
        if (stats.errors && name === 'gone.png')
          throw Object.assign(new Error(), { code: 'ENOENT' });
        if (stats.errors && name === 'unread.png')
          throw Object.assign(new Error(), { code: 'EACCES' });
        return await fs.lstat(path, options);
      } finally {
        stats.active--;
      }
    },
  };
});

const filter = {
  isExcluded: () => false,
  isPathIgnored: (path: string) => path === 'ignored.png',
  isDirExcluded: () => false,
  isSkillFolderFile: () => false,
  isSkillFolderFileAsync: async () => false,
};

let root: string;

beforeEach(async () => {
  stats.active = stats.peak = stats.paths.length = 0;
  stats.move = stats.errors = false;
  root = await mkdtemp(join(tmpdir(), 'ok-asset-inventory-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const files = Array.from({ length: 11 }, (_, i) => `${i}.png`);
  await Promise.all(files.map((name) => writeFile(join(root, name), 'image')));
});

test('ongoing scans bound admitted metadata reads and preserve discovery order', async () => {
  const admitted = await readdir(root);
  for (const path of ['held.png', 'ignored.png', 'mapped.png'])
    await writeFile(join(root, path), 'image');
  const expected = (await readdir(root)).filter((path) => admitted.includes(path));
  const { found, unread } = await scanDiskAssets(root, filter, (path) => path === 'held.png', {
    documented: (path) => path === 'mapped.png',
  });
  expect(stats.peak).toBe(4);
  expect(stats.paths).toEqual(expected);
  expect([...found.keys()]).toEqual(expected);
  expect(unread.size).toBe(0);
});

test('a rename over a later entry keeps the moved inode even when the destination read finishes first', async () => {
  const paths = await readdir(root);
  const source = paths[3];
  const destination = paths[4];
  const inode = String(lstatSync(join(root, source), { bigint: true }).ino);
  stats.move = true;
  const { found } = await scanDiskAssets(root, filter, () => false, { documented: () => false });
  expect(found.has(source)).toBe(false);
  expect(found.get(destination)?.inode).toBe(inode);
  expect([...found.keys()]).toEqual(paths.filter((path) => path !== source));
});

test('a folder that turns out to be a brain of its own only after the scan entered it keeps its attachments', async () => {
  await mkdir(join(root, 'nested'));
  await writeFile(join(root, 'nested', 'report.png'), 'image');
  let unreadAtFirst = true;
  const isDirExcluded = (path: string) => {
    if (path !== 'nested') return false;
    const excluded = !unreadAtFirst;
    unreadAtFirst = false;
    return excluded;
  };
  const { found } = await scanDiskAssets(root, { ...filter, isDirExcluded }, () => false, {
    documented: () => false,
  });
  expect(found.has('0.png')).toBe(true);
  expect(found.has('nested/report.png')).toBe(false);
});

test('vanished files are absent and read errors are retained', async () => {
  await writeFile(join(root, 'gone.png'), 'image');
  await writeFile(join(root, 'unread.png'), 'image');
  stats.errors = true;
  const { found, unread } = await scanDiskAssets(root, filter, () => false, {
    documented: () => false,
  });
  expect(found.size).toBe(11);
  expect([...unread]).toEqual([['unread.png', 'EACCES']]);
});

test('a failing admission callback waits for outstanding reads', async () => {
  await expect(
    scanDiskAssets(
      root,
      filter,
      () => {
        if (stats.active === 2) throw new Error('policy failed');
        return false;
      },
      { documented: () => false },
    ),
  ).rejects.toThrow('policy failed');
  expect(stats.active).toBe(0);
});

test('first-import inventory keeps serial metadata reads', async () => {
  await scanStorableDiskAssets(root, filter);
  expect(stats.peak).toBe(1);
});
