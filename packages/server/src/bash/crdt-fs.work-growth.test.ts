import { Session } from 'node:inspector/promises';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { startWorkProfiler } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';

const filesystemSource = new URL('./crdt-fs.ts', import.meta.url).href;
const measureWork = await startWorkProfiler(Session, (url) => url === filesystemSource);

const deep = (depth: number) => Array.from({ length: depth }, () => 'd').join('/');

const folderMakers: readonly {
  readonly label: string;
  readonly stored: (depth: number) => readonly string[];
  readonly make: (fs: CrdtFileSystem, depth: number) => Promise<void>;
  readonly wrote: (depth: number) => readonly unknown[];
}[] = [
  {
    label: 'making a deep folder path',
    stored: () => [],
    make: (fs, depth) => fs.mkdir(`/${deep(depth)}`, { recursive: true }),
    wrote: (depth) =>
      Array.from({ length: depth }, (_, at) => ({ path: deep(at + 1), op: 'mkdir' })),
  },
  {
    label: 'copying a deep folder tree',
    stored: (depth) => [`from/${deep(depth)}`],
    make: (fs) => fs.cp('/from', '/to', { recursive: true }),
    wrote: (depth) => [
      { path: 'to', op: 'mkdir' },
      ...Array.from({ length: depth }, (_, at) => ({ path: `to/${deep(at + 1)}`, op: 'mkdir' })),
    ],
  },
  {
    label: 'moving a deep folder tree',
    stored: (depth) => [`from/${deep(depth)}`],
    make: (fs) => fs.mv('/from', '/to'),
    wrote: () => [{ path: 'to', op: 'rename', from: 'from' }],
  },
];

describe.each(folderMakers)('$label', ({ stored, make, wrote }) => {
  const made = async (depth: number, measure: (run: () => Promise<void>) => Promise<number>) => {
    const fs = new CrdtFileSystem(memoryStore({ 'a.md': 'alpha\n' }, stored(depth)));
    await fs.readdir('/');
    const cost = await measure(() => make(fs, depth));
    expect(fs.stagedChanges().wrote).toEqual(wrote(depth));
    return cost;
  };

  test('folds each new name a fixed number of times', async () => {
    const foldsPerFolder = (depth: number) =>
      made(depth, async (run) => {
        const folds = vi.spyOn(String.prototype, 'normalize');
        onTestFinished(() => folds.mockRestore());
        await run();
        const counted = folds.mock.calls.length;
        folds.mockRestore();
        return counted / depth;
      });

    const shallow = await foldsPerFolder(32);
    expect(shallow).toBeGreaterThan(0);
    expect(await foldsPerFolder(256)).toBeLessThanOrEqual(shallow);
  });

  test('takes work in proportion to its depth', async () => {
    const sizes = { small: 64, large: 1_024 };
    const work = (depth: number) => made(depth, async (run) => (await measureWork(run)).work);

    const small = await work(sizes.small);
    const large = await work(sizes.large);
    expect(large).toBeGreaterThan(small);
    expect(large / small).toBeLessThanOrEqual((sizes.large / sizes.small) ** 1.25);
  });
});

test('noting binary files a command could not read takes work in proportion to the files', async () => {
  const measured = async (count: number) => {
    const paths = Array.from({ length: count }, (_, index) => `img/${index}.png`);
    const fs = new CrdtFileSystem(
      memoryStore({}, [], {
        assets: Object.fromEntries(paths.map((path) => [path, { byteLength: 3 }])),
      }),
    );
    await fs.readdir('/');
    const { work } = await measureWork(async () => {
      for (const path of [...paths, ...paths])
        await expect(fs.readFile(`/${path}`)).rejects.toMatchObject({ code: 'EACCES' });
    });
    expect(fs.assetReads().map((note) => note.path)).toEqual(paths);
    return work;
  };
  const sizes = { small: 64, large: 1_024 };

  const small = await measured(sizes.small);
  const large = await measured(sizes.large);

  expect(large).toBeGreaterThan(small);
  expect(large / small).toBeLessThanOrEqual((sizes.large / sizes.small) ** 1.5);
});

test('copying a wide folder of binary files takes work in proportion to the files', async () => {
  const measured = async (count: number) => {
    const paths = Array.from({ length: count }, (_, index) => `from/${index}.png`);
    const fs = new CrdtFileSystem(
      memoryStore({}, ['from'], {
        assets: Object.fromEntries(paths.map((path) => [path, { byteLength: 3 }])),
      }),
    );
    await fs.readdir('/');
    const { work } = await measureWork(() => fs.cp('/from', '/to', { recursive: true }));
    expect(fs.getAllPaths().filter((path) => path.startsWith('/to/'))).toHaveLength(count);
    return work;
  };
  const sizes = { small: 64, large: 1_024 };

  const small = await measured(sizes.small);
  const large = await measured(sizes.large);

  expect(large).toBeGreaterThan(small);
  expect(large / small).toBeLessThanOrEqual((sizes.large / sizes.small) ** 1.5);
});
