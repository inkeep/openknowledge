import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { directoryListingsMatch, identifyRoot, inventoryImportedDocs } from './inventory.ts';

const share = vi.hoisted(() => ({ name: '\\\\server\\notes', servedFrom: '' }));

vi.mock('node:path', async (importOriginal) => {
  const path = await importOriginal<typeof import('node:path')>();
  const joinAsItsHostDoes = (...parts: string[]) =>
    parts[0]?.startsWith(share.name) ? path.win32.join(...parts) : path.join(...parts);
  return { ...path, join: joinAsItsHostDoes };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const {
    join: joinHere,
    sep,
    win32,
  } = await vi.importActual<typeof import('node:path')>('node:path');
  const servedAt = (path: string) =>
    path.startsWith(share.name)
      ? joinHere(share.servedFrom, ...path.slice(share.name.length).split(win32.sep))
      : path;
  const served =
    <Args extends unknown[], Result>(call: (path: string, ...args: Args) => Result) =>
    (path: string, ...args: Args) =>
      call(servedAt(path), ...args);
  return {
    ...fs,
    access: served(fs.access),
    lstat: served(fs.lstat as (path: string, options?: object) => Promise<unknown>),
    open: served(fs.open),
    readdir: served(fs.readdir as (path: string, options?: object) => Promise<unknown>),
    realpath: async (path: string) => {
      const real = await fs.realpath(servedAt(path));
      return path.startsWith(share.name)
        ? `${share.name}${real.slice(share.servedFrom.length).split(sep).join(win32.sep)}`
        : real;
    },
  };
});

const everything = { isExcluded: () => false, isDirExcluded: () => false };

beforeEach(() => {
  share.servedFrom = realpathSync(mkdtempSync(join(tmpdir(), 'ok-share-top-')));
  mkdirSync(join(share.servedFrom, 'below'));
  writeFileSync(join(share.servedFrom, 'note.md'), '# At the top\n');
  writeFileSync(join(share.servedFrom, 'below', 'note.md'), '# Below\n');
});

afterEach(() => {
  rmSync(share.servedFrom, { recursive: true, force: true });
});

test.for([
  ['without its last separator', '\\\\server\\notes'],
  ['with its last separator', '\\\\server\\notes\\'],
])(
  'the top of a network share named %s is walked and still matches its listing',
  async ([, top]) => {
    const root = await identifyRoot(top);
    const listings = new Map<string, ReadonlySet<string>>();

    const files = await Array.fromAsync(
      inventoryImportedDocs(root, everything, {
        onDirectoryListing: (directory, names) => listings.set(directory, names),
      }),
    );

    expect(files.map(({ relPath }) => relPath)).toEqual(['below/note.md', 'note.md']);
    expect([...listings.values()]).toEqual([new Set(['below']), new Set()]);
    expect(await directoryListingsMatch(listings)).toBe(true);
  },
);
