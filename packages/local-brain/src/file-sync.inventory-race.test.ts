import {
  existsSync,
  linkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { stageFileContent } from '@inkeep/openknowledge-server';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import { changeAfterBirth } from './file-birth.test-helper.ts';
import { LocalFileSync } from './file-sync.ts';
import { BrainFolderGoneError, identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

vi.mock('../../server/src/native-watcher.ts', async () => {
  const { nativeWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return nativeWatcherModule;
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type OnFolderCheck = (folder: string, check: number, content: string) => void;
type OnInvalidation = (name: DocumentPath, content: string) => void;

async function syncWithFolderChecks(
  files: readonly string[],
  onFolderCheck: OnFolderCheck,
  onInvalidation?: OnInvalidation,
  onPageCheck?: (relPath: string, content: string) => void,
) {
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
    isExcluded: {
      value: (relPath: string) => {
        onPageCheck?.(relPath, content);
        return base.isExcluded(relPath);
      },
    },
    createWalkSnapshot: {
      value: () => {
        walks++;
        return Object.create(filter, { createWalkSnapshot: { value: undefined } });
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
      onInvalidation?.(name, content);
    },
  });
  cleanups.push(() => sync.close());
  const { storage } = runtime;
  const editInApp = (path: string, text: string): Promise<void> => {
    const docId = storage.docRegistry.idForPath(storedDocumentPath(path));
    if (docId === undefined) throw new Error(`Missing document ${path}`);
    return storage.transactCanonical((tx) => {
      const row = tx.query<{ current_epoch: string; brain_id: string; update_bytes: Uint8Array }>(
        'SELECT d.current_epoch, d.brain_id, r.update_bytes FROM docs d JOIN replica r ON r.doc_id = d.doc_id WHERE d.doc_id = ?',
        [docId],
      ).rows[0];
      if (!row) throw new Error(`Missing replica for ${path}`);
      appendLogUpdate(tx, {
        docId,
        epoch: row.current_epoch,
        bytes: stageFileContent(row.update_bytes, text),
        principal: 'user',
        session: 'editor',
        brainId: row.brain_id,
        actorTimestamp: Date.now(),
      });
    });
  };
  const pages = () =>
    storage.docRegistry
      .folderGraph()
      .flatMap(({ docs }) => docs)
      .sort();
  return {
    files: sync,
    editInApp,
    pages,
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

const EDITED = '# A/entry.md\n\nTyped in the app.\n';

test('a file moved after the walk read its folder takes an edit still waiting to save to its new name', async () => {
  const f = await syncWithFolderChecks(
    ['A/entry.md', 'B/other.md', 'Z/other.md'],
    (folder, check, content) => {
      if (folder === 'Z' && check === 1)
        renameSync(join(content, 'A', 'entry.md'), join(content, 'B', 'entry.md'));
    },
  );
  const docId = f.registry.idForPath(storedDocumentPath('A/entry.md'));
  await f.editInApp('A/entry.md', EDITED);

  await f.files.reconcile();
  expect(existsSync(join(f.content, 'A', 'entry.md'))).toBe(false);
  await f.files.reconcile();

  expect(f.invalidations).toEqual([['A/entry.md', { status: 'renamed', newPath: 'B/entry.md' }]]);
  expect(f.pages()).toEqual(['B/entry.md', 'B/other.md', 'Z/other.md']);
  expect(f.registry.idForPath(storedDocumentPath('B/entry.md'))).toBe(docId);
  expect(await readFile(join(f.content, 'B', 'entry.md'), 'utf8')).toBe(EDITED);
  expect(existsSync(join(f.content, 'A', 'entry.md'))).toBe(false);
});

test('a file moved away and back within one pass keeps its page, its name and an edit still waiting to save', async () => {
  const f = await syncWithFolderChecks(
    ['A/entry.md', 'Z/other.md'],
    (folder, check, content) => {
      if (folder === 'Z' && check === 1)
        renameSync(join(content, 'A', 'entry.md'), join(content, 'Z', 'entry.md'));
    },
    (name, content) => {
      if (name === 'A/entry.md')
        renameSync(join(content, 'Z', 'entry.md'), join(content, 'A', 'entry.md'));
    },
  );
  const docId = f.registry.idForPath(storedDocumentPath('A/entry.md'));
  await f.editInApp('A/entry.md', EDITED);

  await f.files.reconcile();
  await f.files.reconcile();

  expect(f.invalidations).toEqual([
    ['A/entry.md', { status: 'renamed', newPath: 'Z/entry.md' }],
    ['Z/entry.md', { status: 'renamed', newPath: 'A/entry.md' }],
  ]);
  expect(f.pages()).toEqual(['A/entry.md', 'Z/other.md']);
  expect(f.registry.idForPath(storedDocumentPath('A/entry.md'))).toBe(docId);
  expect(await readFile(join(f.content, 'A', 'entry.md'), 'utf8')).toBe(EDITED);
  expect(existsSync(join(f.content, 'Z', 'entry.md'))).toBe(false);
});

test('a file deleted after the walk read its folder comes back with an edit still waiting to save once the next pass has looked for it', async () => {
  const f = await syncWithFolderChecks(['A/entry.md', 'Z/other.md'], (folder, check, content) => {
    if (folder === 'Z' && check === 1) rmSync(join(content, 'A', 'entry.md'));
  });
  const docId = f.registry.idForPath(storedDocumentPath('A/entry.md'));
  await f.editInApp('A/entry.md', EDITED);

  await f.files.reconcile();
  expect(existsSync(join(f.content, 'A', 'entry.md'))).toBe(false);
  await f.files.reconcile();

  expect(f.invalidations).toEqual([]);
  expect(f.registry.idForPath(storedDocumentPath('A/entry.md'))).toBe(docId);
  expect(await readFile(join(f.content, 'A', 'entry.md'), 'utf8')).toBe(EDITED);
});

test('a page written back on the previous pass is looked for twice when it moves during the next walk', async () => {
  let move = false;
  const f = await syncWithFolderChecks(['A/other.md', 'Z/entry.md'], (folder, _check, content) => {
    if (folder !== 'Z' || !move) return;
    move = false;
    renameSync(join(content, 'Z/entry.md'), join(content, 'A/entry.md'));
  });
  const page = storedDocumentPath('Z/entry.md');
  const id = f.registry.idForPath(page);
  await f.editInApp(page, 'First edit.\n');
  rmSync(join(f.content, page));
  await f.files.reconcile();
  expect(await readFile(join(f.content, page), 'utf8')).toBe('First edit.\n');

  await f.editInApp(page, 'Second edit.\n');
  move = true;
  await f.files.reconcile();
  expect(f.registry.idForPath(storedDocumentPath('A/entry.md'))).toBe(id);
  expect(existsSync(join(f.content, page))).toBe(false);
  expect(await readFile(join(f.content, 'A/entry.md'), 'utf8')).toBe('Second edit.\n');
});

test.skipIf(probeCaseInsensitiveTmp())(
  'a page moved to a folder that differs from its old one only by letter case does not wait for its own old folder',
  async () => {
    const f = await syncWithFolderChecks(['Docs/entry.md'], () => undefined);
    await mkdir(join(f.content, 'docs'));
    renameSync(join(f.content, 'Docs', 'entry.md'), join(f.content, 'docs', 'entry.md'));
    rmdirSync(join(f.content, 'Docs'));

    for (let pass = 0; pass < 3; pass++) await f.files.reconcile();

    expect(f.pages()).toEqual(['docs/entry.md']);
    expect((await f.files.reconcile()).namespaceChanges).toEqual([]);
  },
);

test('a page that waits for a taken name is looked for twice when its file moves on during a walk', async () => {
  let moved = false;
  const f = await syncWithFolderChecks(['A/entry.md', 'Z/other.md'], (folder, _check, content) => {
    if (folder !== 'Z' || moved || !existsSync(join(content, 'Z', 'made.md'))) return;
    if (waited) {
      moved = true;
      renameSync(join(content, 'Z', 'made.md'), join(content, 'A', 'moved.md'));
    }
  });
  let waited = false;
  const docId = f.registry.idForPath(storedDocumentPath('A/entry.md'));
  expect(
    await f.registry.create(storedDocumentPath('Z/made.md'), {
      actor: 'user',
      session: 'editor',
      summary: undefined,
    }),
  ).toMatchObject({ ok: true });
  renameSync(join(f.content, 'A', 'entry.md'), join(f.content, 'Z', 'made.md'));
  await f.files.reconcile();
  expect(f.registry.idForPath(storedDocumentPath('A/entry.md'))).toBe(docId);
  waited = true;

  await f.files.reconcile();

  expect(moved).toBe(true);
  expect(f.registry.idForPath(storedDocumentPath('A/moved.md'))).toBe(docId);
});

test('an agent write to a page whose file was just moved is saved at the new name', async () => {
  const f = await syncWithFolderChecks(['A/entry.md', 'B/other.md'], () => undefined);
  const docId = f.registry.idForPath(storedDocumentPath('A/entry.md'));
  await f.files.reconcile();
  renameSync(join(f.content, 'A', 'entry.md'), join(f.content, 'B', 'entry.md'));
  await f.editInApp('A/entry.md', EDITED);

  const answer = await f.files.settleAfterAgentWrite(storedDocumentPath('A/entry.md'), {
    intake: true,
    budgetMs: 30_000,
  });

  expect(answer).toEqual({ saved: true });
  expect(existsSync(join(f.content, 'A', 'entry.md'))).toBe(false);
  expect(f.pages()).toEqual(['B/entry.md', 'B/other.md']);
  expect(f.registry.idForPath(storedDocumentPath('B/entry.md'))).toBe(docId);
  expect(await readFile(join(f.content, 'B', 'entry.md'), 'utf8')).toBe(EDITED);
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

test("an edited page gets its file back after a move over another page's file", async () => {
  const f = await syncWithFolderChecks(['a.md', 'b.md'], () => {});
  const a = storedDocumentPath('a.md');
  const b = storedDocumentPath('b.md');
  const ids = [f.registry.idForPath(a), f.registry.idForPath(b)];
  await changeAfterBirth(join(f.content, a));
  await f.files.reconcile();
  await f.editInApp(a, EDITED);
  renameSync(join(f.content, a), join(f.content, b));

  await f.files.reconcile();

  expect([f.registry.idForPath(a), f.registry.idForPath(b)]).toEqual(ids);
  expect(await readFile(join(f.content, a), 'utf8')).toBe(EDITED);
  expect(await readFile(join(f.content, b), 'utf8')).toBe('# a.md\n');
});

test('a missing edited page is written back when another file reused its inode and its birth time is unknown', async () => {
  const f = await syncWithFolderChecks(['note.md'], () => {});
  await f.editInApp('note.md', EDITED);
  rmSync(join(f.content, 'note.md'));
  const other = join(f.content, 'other.md');
  await writeFile(other, '# Other\n');
  const { dev, ino } = await stat(other, { bigint: true });
  await f.db.query(
    'UPDATE doc_mapping SET file_identity = ?, file_birth = NULL WHERE rel_path = ?',
    [`${dev}:${ino}`, 'note.md'],
  );

  await f.files.reconcile();

  expect(await readFile(join(f.content, 'note.md'), 'utf8')).toBe(EDITED);
  expect(await readFile(other, 'utf8')).toBe('# Other\n');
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

test.each([false, true])(
  'an outside file blocking a new page costs at most one search per write (possible move: %s)',
  async (possibleMove) => {
    const f = await syncWithFolderChecks(['a.md'], () => {});
    const b = storedDocumentPath('b.md');
    expect(
      await f.registry.createSeeded(
        b,
        { actor: 'user', session: 'editor', summary: undefined },
        stageFileContent(undefined, 'New page.\n'),
      ),
    ).toMatchObject({ ok: true });
    const file = join(f.content, b);
    await writeFile(file, 'Outside.\n');
    const write = () => f.files.settleAfterAgentWrite(b, { intake: true, budgetMs: 30_000 });
    await write();
    if (possibleMove) {
      const { dev, ino } = await stat(file, { bigint: true });
      await f.db.query(
        'UPDATE doc_mapping SET file_identity = ?, file_birth = NULL WHERE rel_path = ?',
        [`${dev}:${ino}`, 'a.md'],
      );
    }
    const before = f.walks();
    expect(await write()).toMatchObject({ reason: 'path-held', hazard: 'outside-file' });
    expect(f.walks() - before).toBe(possibleMove ? 1 : 0);
    expect(await readFile(file, 'utf8')).toBe('Outside.\n');
  },
);

test('startup follows a folder renamed after the walk read it', async () => {
  const f = await syncWithFolderChecks(['A/entry.md', 'Z/other.md'], (folder, check, content) => {
    if (folder === 'Z' && check === 1) renameSync(join(content, 'A'), join(content, 'B'));
  });
  const id = f.registry.idForPath(storedDocumentPath('A/entry.md'));

  await f.files.start(() => {});

  expect(f.pages()).toEqual(['B/entry.md', 'Z/other.md']);
  expect(f.registry.idForPath(storedDocumentPath('B/entry.md'))).toBe(id);
});

test('startup follows a folder that moves through all three inventory walks', async () => {
  const moves = new Map([
    ['A', 'B'],
    ['B', 'C'],
    ['C', 'D'],
  ]);
  const f = await syncWithFolderChecks(['A/entry.md'], (folder, check, content) => {
    const next = moves.get(folder);
    if (check === 1 && next) renameSync(join(content, folder), join(content, next));
  });
  const id = f.registry.idForPath(storedDocumentPath('A/entry.md'));

  await f.files.start(() => {});

  expect(f.registry.idForPath(storedDocumentPath('D/entry.md'))).toBe(id);
});

test('startup scans again without taking in pages through a replacement link', async () => {
  const f = await syncWithFolderChecks(['A/entry.md', 'Z/other.md'], (folder, check, content) => {
    if (folder === 'A' && check === 1) {
      renameSync(join(content, 'A'), join(content, 'B'));
      symlinkSync(join(content, 'Z'), join(content, 'A'), 'junction');
    }
  });

  await f.files.start(() => {});

  expect(f.pages()).toEqual(['B/entry.md', 'Z/other.md']);
});

test('startup leaves a continuously moving folder to the next scheduled scan', async () => {
  const clock = createManualClock();
  onTestFinished(installWatcherClock(clock));
  let moving = true;
  let current = '0';
  const f = await syncWithFolderChecks(['0/entry.md'], (folder, check, content) => {
    if (moving && folder === current && check === 1) {
      current = String(Number(current) + 1);
      renameSync(join(content, folder), join(content, current));
    }
  });

  const pass = await f.files.start(() => {});
  expect(pass.projection.stopped).toBe(true);
  moving = false;
  clock.advance(1_000);
  await f.files.forgetDisplacedVersionsForTest(storedDocumentPath('unused.md'));

  expect(f.pages()).toEqual([`${current}/entry.md`]);
});

test('startup still fails when the brain itself goes away while the last walk of its retry reads a page', async () => {
  const moves = new Map([
    ['A', 'B'],
    ['B', 'C'],
    ['C', 'D'],
    ['D', 'E'],
    ['E', 'F'],
  ]);
  const f = await syncWithFolderChecks(
    ['A/entry.md'],
    (folder, check, content) => {
      const next = moves.get(folder);
      if (check === 1 && next) renameSync(join(content, folder), join(content, next));
    },
    undefined,
    (page, content) => {
      if (page === 'F/entry.md') renameSync(content, join(dirname(content), 'elsewhere'));
    },
  );

  await expect(f.files.start(() => {})).rejects.toThrow(BrainFolderGoneError);
});
