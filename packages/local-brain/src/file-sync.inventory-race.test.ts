import { existsSync, linkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { changeAfterBirth } from './file-birth.test-helper.ts';
import { LocalFileSync } from './file-sync.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type OnFolderCheck = (folder: string, check: number, content: string) => void;

async function syncWithFolderChecks(files: readonly string[], onFolderCheck: OnFolderCheck) {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-inventory-race-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const content = join(root, 'content');
  for (const file of files) {
    await mkdir(dirname(join(content, file)), { recursive: true });
    await writeFile(join(content, file), `# ${file}\n`);
  }
  const runtime = await openLocalBrainRuntime({
    folder: content,
    projectDir: content,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  await runtime.files.close();
  const base = runtime.project.intakeFilter;
  const checks = new Map<string, number>();
  let walks = 0;
  const filter = Object.create(base, {
    isDirExcluded: {
      value: (relPath: string) => {
        const check = (checks.get(relPath) ?? 0) + 1;
        checks.set(relPath, check);
        onFolderCheck(relPath, check, content);
        return base.isDirExcluded(relPath);
      },
    },
    createWalkSnapshot: {
      value: () => {
        walks++;
        return filter;
      },
    },
  });
  const invalidations: Array<[path: DocumentPath, status: unknown]> = [];
  const sync = new LocalFileSync({
    db: runtime.project.db,
    storage: runtime.storage,
    root: await identifyRoot(content),
    filter,
    bindingId: runtime.project.bindingId,
    projector: new LocalProjector({
      db: runtime.project.db,
      bindingId: runtime.project.bindingId,
      folder: content,
      transactCanonical: runtime.storage.transactCanonical,
    }),
    publishResident: async () => undefined,
    invalidateResident: async (name, status) => {
      invalidations.push([name, status]);
    },
  });
  cleanups.push(() => sync.close());
  return {
    files: sync,
    invalidations,
    registry: runtime.storage.docRegistry,
    root,
    content,
    db: runtime.project.db,
    walks: () => walks,
  };
}

const sorted = (entries: Array<[string, unknown]>) =>
  [...entries].sort(([a], [b]) => a.localeCompare(b));

test('a file moved out of a folder after the walk read the root and before it read the folder is renamed, not deleted', async () => {
  const f = await syncWithFolderChecks(['F copy/entry.md'], (folder, check, content) => {
    if (folder === 'F copy' && check === 1)
      renameSync(join(content, 'F copy', 'entry.md'), join(content, 'moved.md'));
  });
  const docId = f.registry.idForPath(storedDocumentPath('F copy/entry.md'));
  expect(docId).toBeDefined();

  await f.files.reconcile();

  expect(f.invalidations).toEqual([
    ['F copy/entry.md', { status: 'renamed', newPath: 'moved.md' }],
  ]);
  expect(f.registry.idForPath(storedDocumentPath('moved.md'))).toBe(docId);
  expect(f.registry.idForPath(storedDocumentPath('F copy/entry.md'))).toBeUndefined();
});

test('a file moved from a folder the walk has read into one it has not is renamed, not deleted', async () => {
  const f = await syncWithFolderChecks(['A/entry.md', 'Z/other.md'], (folder, check, content) => {
    if (folder === 'Z' && check === 1)
      renameSync(join(content, 'A', 'entry.md'), join(content, 'Z', 'entry.md'));
  });
  const docId = f.registry.idForPath(storedDocumentPath('A/entry.md'));
  expect(docId).toBeDefined();

  await f.files.reconcile();
  await f.files.reconcile();

  expect(f.invalidations).toEqual([['A/entry.md', { status: 'renamed', newPath: 'Z/entry.md' }]]);
  expect(f.registry.idForPath(storedDocumentPath('Z/entry.md'))).toBe(docId);
});

test('a file moved on again, to a folder the walk has already read, is renamed to where it is', async () => {
  const f = await syncWithFolderChecks(
    ['A/entry.md', 'B/other.md', 'Y/other.md', 'Z/other.md'],
    (folder, check, content) => {
      if (folder === 'Y' && check === 1)
        renameSync(join(content, 'A', 'entry.md'), join(content, 'Y', 'entry.md'));
      if (folder === 'Z' && check === 1)
        renameSync(join(content, 'Y', 'entry.md'), join(content, 'B', 'entry.md'));
    },
  );
  const docId = f.registry.idForPath(storedDocumentPath('A/entry.md'));

  await f.files.reconcile();
  await f.files.reconcile();

  expect(f.invalidations).toEqual([['A/entry.md', { status: 'renamed', newPath: 'B/entry.md' }]]);
  expect(f.registry.idForPath(storedDocumentPath('B/entry.md'))).toBe(docId);
});

test('a folder moved after the walk read it to a name the walk has not reached keeps its pages', async () => {
  const f = await syncWithFolderChecks(
    ['A/one.md', 'A/sub/two.md', 'M/other.md'],
    (folder, check, content) => {
      if (folder === 'M' && check === 1) renameSync(join(content, 'A'), join(content, 'M', 'A'));
    },
  );
  const ids = ['A/one.md', 'A/sub/two.md'].map((path) =>
    f.registry.idForPath(storedDocumentPath(path)),
  );

  await f.files.reconcile();
  await f.files.reconcile();

  expect(sorted(f.invalidations)).toEqual([
    ['A/one.md', { status: 'renamed', newPath: 'M/A/one.md' }],
    ['A/sub/two.md', { status: 'renamed', newPath: 'M/A/sub/two.md' }],
  ]);
  expect(
    ['M/A/one.md', 'M/A/sub/two.md'].map((path) => f.registry.idForPath(storedDocumentPath(path))),
  ).toEqual(ids);
  expect(existsSync(join(f.content, 'A'))).toBe(false);
  expect(f.registry.folderGraph().map(({ path }) => path)).toEqual(['', 'M', 'M/A', 'M/A/sub']);
});

test('a page stays at its name when another file took that name while the walk went on', async () => {
  const f = await syncWithFolderChecks(['A/entry.md', 'Z/other.md'], (folder, check, content) => {
    if (folder !== 'Z' || check !== 1) return;
    renameSync(join(content, 'A', 'entry.md'), join(content, 'Z', 'entry.md'));
    writeFileSync(join(content, 'A', 'entry.md'), '# Another file\n');
  });
  const docId = f.registry.idForPath(storedDocumentPath('A/entry.md'));

  await f.files.reconcile();
  await f.files.reconcile();

  expect(f.invalidations).toEqual([]);
  expect(f.registry.idForPath(storedDocumentPath('A/entry.md'))).toBe(docId);
  expect(f.registry.idForPath(storedDocumentPath('Z/entry.md'))).not.toBe(docId);
});

test('a second hard link made while the walk goes on neither moves the page nor deletes it, and causes no second walk', async () => {
  const f = await syncWithFolderChecks(['A/entry.md', 'Z/other.md'], (folder, check, content) => {
    if (folder === 'Z' && check === 1)
      linkSync(join(content, 'A', 'entry.md'), join(content, 'Z', 'entry.md'));
  });
  const docId = f.registry.idForPath(storedDocumentPath('A/entry.md'));

  await f.files.reconcile();
  expect(f.walks()).toBe(1);
  await f.files.reconcile();

  expect(f.invalidations).toEqual([]);
  expect(f.registry.idForPath(storedDocumentPath('A/entry.md'))).toBe(docId);
  expect(f.registry.idForPath(storedDocumentPath('Z/entry.md'))).toBeUndefined();
});

test('a file removed during the walk is still deleted once a later walk confirms it is gone', async () => {
  const f = await syncWithFolderChecks(['F copy/entry.md'], (folder, check, content) => {
    if (folder === 'F copy' && check === 1) rmSync(join(content, 'F copy', 'entry.md'));
  });

  await f.files.reconcile();

  expect(f.invalidations).toEqual([['F copy/entry.md', { status: 'deleted-upstream' }]]);
  expect(f.registry.idForPath(storedDocumentPath('F copy/entry.md'))).toBeUndefined();
});

test('a page written back after the walk listed its folder is kept when an empty text file has its old inode', async () => {
  const f = await syncWithFolderChecks(['note.md', 'later/x.md'], (folder, check, content) => {
    if (folder === 'later' && check === 1) writeFileSync(join(content, 'note.md'), '# note.md\n');
  });
  const page = f.registry.idForPath(storedDocumentPath('note.md'));
  expect(page).toBeDefined();
  rmSync(join(f.content, 'note.md'));
  const other = join(f.content, 'todo.txt');
  await writeFile(other, '');
  await changeAfterBirth(other);
  const { dev, ino, birthtimeNs } = await stat(other, { bigint: true });
  await f.db.query('UPDATE doc_mapping SET file_identity = ?, file_birth = ? WHERE doc_id = ?', [
    `${dev}:${ino}`,
    String(birthtimeNs - 1n),
    page,
  ]);

  await f.files.reconcile();

  expect(f.invalidations).toEqual([]);
  expect(f.registry.idForPath(storedDocumentPath('note.md'))).toBe(page);
});

test('a file moved during the confirming walk is renamed while the confirmed removal is deleted', async () => {
  const f = await syncWithFolderChecks(['A/x.md', 'B/y.md'], (folder, check, content) => {
    if (folder === 'A' && check === 1) rmSync(join(content, 'A', 'x.md'));
    if (folder === 'B' && check === 2)
      renameSync(join(content, 'B', 'y.md'), join(content, 'moved.md'));
  });
  const moved = f.registry.idForPath(storedDocumentPath('B/y.md'));

  await f.files.reconcile();

  expect(sorted(f.invalidations)).toEqual([
    ['A/x.md', { status: 'deleted-upstream' }],
    ['B/y.md', { status: 'renamed', newPath: 'moved.md' }],
  ]);
  expect(f.registry.idForPath(storedDocumentPath('moved.md'))).toBe(moved);
});

test('a move first missed on the last confirming walk is left for the next pass, then renamed', async () => {
  const f = await syncWithFolderChecks(
    ['E1/f1.md', 'E2/f2.md', 'E3/f3.md', 'E4/f4.md'],
    (folder, check, content) => {
      const park = (from: string, name: string) =>
        renameSync(join(content, from), join(content, '..', name));
      if (folder === 'E1' && check === 1) rmSync(join(content, 'E1', 'f1.md'));
      if (folder === 'E2' && check === 2) park('E2/f2.md', 'parked2.md');
      if (folder === 'E3' && check === 3) park('E3/f3.md', 'parked3.md');
      if (folder === 'E4' && check === 4) park('E4/f4.md', 'parked4.md');
    },
  );
  const moved = f.registry.idForPath(storedDocumentPath('E4/f4.md'));

  await f.files.reconcile();

  expect(sorted(f.invalidations)).toEqual([
    ['E1/f1.md', { status: 'deleted-upstream' }],
    ['E2/f2.md', { status: 'deleted-upstream' }],
    ['E3/f3.md', { status: 'deleted-upstream' }],
  ]);
  expect(f.registry.idForPath(storedDocumentPath('E4/f4.md'))).toBe(moved);

  renameSync(join(f.root, 'parked4.md'), join(f.content, 'moved.md'));
  await f.files.reconcile();

  expect(sorted(f.invalidations).slice(3)).toEqual([
    ['E4/f4.md', { status: 'renamed', newPath: 'moved.md' }],
  ]);
  expect(f.registry.idForPath(storedDocumentPath('moved.md'))).toBe(moved);
});

test('a folder that vanishes during the confirming walk gets the same retries as one that vanishes during the first walk', async () => {
  const f = await syncWithFolderChecks(['C/c.md', 'D/d.md'], (folder, check, content) => {
    if (folder === 'D' && check === 1) rmSync(join(content, 'D'), { recursive: true });
    if (folder === 'C' && check === 3) rmSync(join(content, 'C'), { recursive: true });
  });

  await f.files.reconcile();

  expect(sorted(f.invalidations)).toEqual([
    ['C/c.md', { status: 'deleted-upstream' }],
    ['D/d.md', { status: 'deleted-upstream' }],
  ]);
});
