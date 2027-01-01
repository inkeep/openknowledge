import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { publicationArtifactPath } from '@inkeep/openknowledge-daemon';
import * as nativeConfig from '@inkeep/openknowledge-native-config';
import { stageFileContent } from '@inkeep/openknowledge-server';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { SqliteNamespaceRepository } from '@inkeep/openknowledge-sqlite-storage/namespace/repository';
import { replayDocState } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import {
  macFileMetadata,
  markMacFile,
} from '../../../test-support/mac-file-metadata.test-helper.ts';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { LocalAssetLane } from './asset-lane.ts';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import type { LocalFileSyncPass } from './file-sync.ts';
import { LocalGitFence } from './git-fence.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';
import { notFetchedByWindows, UNREADABLE_FILES } from './unreadable-files.test-helper.ts';

const warnings = vi.hoisted((): unknown[] => []);

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    getLogger: (name: string) => {
      const logger = server.getLogger(name);
      if (name !== 'local-file-sync') return logger;
      return Object.assign(Object.create(logger), {
        warn: (data: unknown) => {
          warnings.push(data);
        },
      });
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const { withFilesOffTheDisk } = await import('./unreadable-files.test-helper.ts');
  return withFilesOffTheDisk(await importOriginal<typeof import('node:fs/promises')>());
});

const watcher = vi.hoisted(() => ({ reportsSavedFolders: true }));

vi.mock('./saved-folder-reports.ts', () => ({
  watcherReportsSavedFolders: () => watcher.reportsSavedFolders,
}));

vi.mock('../../server/src/native-watcher.ts', async () => {
  const { nativeWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return nativeWatcherModule;
});

const attribution = { actor: 'user', session: 'editor', summary: undefined };

const SETTLED_LONG_AGO_MS = 3_600_000;

async function openFolder(
  files: Readonly<Record<string, string | Uint8Array>>,
  onScreen: readonly string[] = [],
) {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-project-commits-')));
  const folder = join(root, 'content');
  await mkdir(folder);
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, relPath)), { recursive: true });
    await writeFile(join(folder, relPath), content);
  }
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: Date.now() + SETTLED_LONG_AGO_MS,
  });
  const clock = createManualClock();
  const restoreClock = installWatcherClock(clock);
  const passes: LocalFileSyncPass[] = [];
  const errors: unknown[] = [];
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    gitSettleMs: 0,
    resident: async () => undefined,
    openPages: () => onScreen.map(storedDocumentPath),
    invalidateResident: async () => undefined,
    onError: (error) => errors.push(error),
    onFileSyncPass: (pass) => {
      passes.push(pass);
    },
  });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await runtime.close();
    } finally {
      vi.restoreAllMocks();
      restoreClock();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  };
  onTestFinished(close);
  return {
    folder,
    runtime,
    passes,
    errors,
    close,
    clock,
    letAnEarlyWriteFallDue: () => clock.advance(250),
    holdSavesOutsideAPass: () => {
      vi.spyOn(runtime.files, 'requestProjection').mockImplementation(() => {});
    },
    read: (relPath: string) => readFile(join(folder, relPath), 'utf8'),
    deliver: (
      ...events: ReadonlyArray<readonly [type: 'create' | 'update' | 'delete', relPath: string]>
    ) =>
      nativeSubscriptionOn(folder).deliver(
        events.map(([type, relPath]) => ({ path: join(folder, relPath), type })),
      ),
    head: (name: DocumentPath) => runtime.storage.collaborationPersistence.readStoredHead(name),
    create: (name: DocumentPath, content: string) =>
      runtime.storage.docRegistry.createSeeded(
        name,
        attribution,
        stageFileContent(undefined, content),
      ),
    async writeThroughApp(documentName: DocumentPath, content: string): Promise<void> {
      const document = new Y.Doc();
      type LoadPayload = Parameters<
        NonNullable<typeof runtime.storage.collaborationPersistence.extension.onLoadDocument>
      >[0];
      await runtime.storage.collaborationPersistence.extension.onLoadDocument?.({
        document,
        documentName,
      } as unknown as LoadPayload);
      try {
        await runtime.storage.collaborationPersistence.captureAgentWrite?.({
          document,
          origin: { source: 'agent', agentId: 'project-commits' },
          documentName,
          attribution: { actor: 'agent-project-commits', session: 'test', summary: undefined },
          mutate: (doc) => {
            const text = doc.getText('source');
            text.delete(0, text.length);
            text.insert(0, content);
          },
        });
      } finally {
        document.destroy();
      }
    },
  };
}

type Folder = Awaited<ReturnType<typeof openFolder>>;

function git(folder: string, ...args: readonly string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    {
      cwd: folder,
      stdio: 'pipe',
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  ).trim();
}

function commitAll(folder: string): string {
  git(folder, 'init', '-q');
  configureTestGitRepository(folder);
  git(folder, 'add', '-A');
  git(folder, 'commit', '-q', '--allow-empty', '-m', 'notes');
  return git(folder, 'rev-parse', 'HEAD');
}

async function folderBeforeAPull(
  files: Readonly<Record<string, string>>,
  change: (folder: string) => Promise<void>,
  onScreen: readonly string[],
) {
  const f = await openFolder(files, onScreen);
  const before = commitAll(f.folder);
  await change(f.folder);
  const pulled = commitAll(f.folder);
  git(f.folder, 'reset', '-q', '--hard', before);
  await f.runtime.files.reconcile();
  return { ...f, pull: () => git(f.folder, 'reset', '-q', '--hard', pulled) };
}

async function rowsKeeping(f: Folder, content: string): Promise<string[]> {
  const { rows } = await f.runtime.project.db.query<{ reason: string; bytes: Uint8Array }>(
    'SELECT reason, bytes FROM recovery_version ORDER BY id',
  );
  return rows
    .filter(({ bytes }) => Buffer.from(bytes).toString() === content)
    .map(({ reason }) => reason);
}

async function textsInHistory(f: Folder, name: DocumentPath): Promise<string[]> {
  const { db } = f.runtime.project;
  const id = f.runtime.storage.docRegistry.idForPath(name);
  if (id === undefined) throw new Error(`${name} is not a page`);
  const { rows } = await db.query<{ epoch: string; seq: number }>(
    'SELECT epoch, seq FROM doc_updates WHERE doc_id = ? ORDER BY seq',
    [id],
  );
  return Promise.all(
    rows.map(async ({ epoch, seq }) => {
      const page = new Y.Doc();
      await replayDocState(db, page, id, epoch, seq);
      return page.getText('source').toString();
    }),
  );
}

async function endState(f: Folder, pass: LocalFileSyncPass, relPaths: readonly string[]) {
  const db = f.runtime.project.db;
  const files: Record<string, string> = {};
  for (const relPath of relPaths) files[relPath] = await f.read(relPath);
  return {
    files,
    namespaceChanges: pass.namespaceChanges,
    heldDocuments: pass.held?.length ?? 0,
    conflicts: (
      await db.query<{ reason: string }>(
        'SELECT reason FROM conflict_record WHERE resolved_at IS NULL ORDER BY reason',
      )
    ).rows,
    recoveryCopies: (
      await db.query<{ rel_path: string; reason: string }>(
        'SELECT rel_path, reason FROM recovery_version ORDER BY rel_path, reason',
      )
    ).rows,
    errors: f.errors,
  };
}

async function sameEndThroughProjectionAndFullPass(
  scenario: (f: Folder) => Promise<void>,
  files: Readonly<Record<string, string>>,
  relPaths: readonly string[],
) {
  const ends = [];
  for (const settle of ['full pass', 'projection'] as const) {
    const f = await openFolder(files);
    await scenario(f);
    const pass =
      settle === 'projection' ? await f.runtime.files.project() : await f.runtime.files.reconcile();
    ends.push(await endState(f, pass, relPaths));
    await f.close();
  }
  return ends;
}

test('projecting a quiet catalog checks Git the same number of times with one folder or many', async () => {
  const checks = async (count: number) => {
    const rig = await openFolder(
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [`folder-${i}/note.md`, '# Note\n']),
      ),
    );
    const observe = vi.spyOn(LocalGitFence.prototype, 'unchanged');
    await rig.runtime.files.project();
    const calls = observe.mock.calls.length;
    await rig.close();
    return calls;
  };

  expect(await checks(12)).toBe(await checks(1));
});

test('a page created in the app is on disk when its projection returns, without a full file sync pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  const passesAtStart = f.passes.length;

  expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
    ok: true,
  });
  const pass = await f.runtime.files.project();

  expect(await f.read('new.md')).toBe('# Typed in the app\n');
  expect(pass).toMatchObject({ conflicts: [], namespaceChanges: [] });
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

test('a pass keeps file dates for added and changed pages and dates a merge at intake', async () => {
  const f = await openFolder({
    'changed.md': '# Earlier\n',
    'merged.md': 'First.\n\nLast.\n',
  });
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(storedDocumentPath('merged.md'), 'First.\n\nLast, typed here.\n');
  const modified = new Date('2024-05-16T12:15:00Z');
  for (const name of ['added.md', 'changed.md', 'merged.md']) {
    const path = join(f.folder, name);
    await writeFile(path, 'First, edited outside.\n\nLast.\n');
    await utimes(path, modified, modified);
  }

  await f.runtime.files.reconcile();

  expect(await f.read('merged.md')).toBe('First, edited outside.\n\nLast, typed here.\n');
  const { db, projectId } = f.runtime.project;
  const { rows } = await new SqliteNamespaceRepository(db, projectId).listFiles({
    folder: null,
    recursive: false,
  });
  expect(Object.fromEntries(rows.map((row) => [row.path, row.updatedAt]))).toEqual({
    'added.md': modified.getTime(),
    'changed.md': modified.getTime(),
    'merged.md': Date.now(),
  });
  const history = await db.query<{ actor_timestamp: number }>(
    'SELECT DISTINCT actor_timestamp FROM doc_updates',
  );
  expect(history.rows).toEqual([{ actor_timestamp: Date.now() }]);
});

test('a disk edit that moves a recent page back in Modified order changes the folder revision', async () => {
  const f = await openFolder({ 'note.md': 'Original.\n' });
  await f.writeThroughApp(storedDocumentPath('note.md'), 'Just saved.\n');
  await f.runtime.files.reconcile();
  const { db, projectId } = f.runtime.project;
  const listing = new SqliteNamespaceRepository(db, projectId);
  const list = () => listing.listFiles({ folder: null, recursive: false });
  const before = await list();
  expect(before.rows[0].updatedAt).toBe(Date.now());

  const path = join(f.folder, 'note.md');
  const modified = new Date('2021-04-12T12:00:00Z');
  await writeFile(path, 'Another draft.\n');
  await utimes(path, modified, modified);
  await f.runtime.files.reconcile();

  const after = await list();
  expect(after.rows[0].updatedAt).toBe(modified.getTime());
  expect(after.folderRevision).toBe(before.folderRevision + 1);
});

test('an outside edit no watcher event has reported yet ends where a full pass ends when the app writes the same page', async () => {
  const [fullPass, projection] = await sameEndThroughProjectionAndFullPass(
    async (f) => {
      await writeFile(join(f.folder, 'note.md'), '# Note\n\nEdited outside.\n');
      await f.writeThroughApp(storedDocumentPath('note.md'), '# Note\n\nTyped in the app.\n');
    },
    { 'note.md': '# Note\n' },
    ['note.md'],
  );

  expect(fullPass?.files['note.md']).toContain('Edited outside.');
  expect(projection).toEqual(fullPass);
});

test('an outside file no watcher event has reported yet ends where a full pass ends when the app creates a page at its path', async () => {
  const [fullPass, projection] = await sameEndThroughProjectionAndFullPass(
    async (f) => {
      await writeFile(join(f.folder, 'new.md'), '# Created outside\n');
      expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
        ok: true,
      });
    },
    { 'note.md': '# Note\n' },
    ['new.md'],
  );

  expect(fullPass).toMatchObject({
    files: { 'new.md': '# Created outside\n' },
    namespaceChanges: ['new.md'],
  });
  expect(projection).toEqual(fullPass);
});

test.runIf(process.platform === 'linux')(
  'the watcher recognizes a projected edit after the metadata copy changes the timestamps',
  async () => {
    const f = await openFolder({ 'note.md': '# Note\n' });
    const path = join(f.folder, 'note.md');
    const modified = new Date('2025-05-12T12:00:00Z');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(nativeConfig, 'copyFileMetadata').mockImplementation((_source, destination) => {
      utimesSync(destination, modified, modified);
    });
    await f.writeThroughApp(storedDocumentPath('note.md'), '# Saved\n');
    await f.runtime.files.project();
    expect((await stat(path)).mtime).toEqual(modified);
    const passes = f.passes.length;
    await f.deliver(['update', 'note.md']);
    await f.runtime.files.project();
    expect(f.passes).toHaveLength(passes);
    expect(await f.read('note.md')).toBe('# Saved\n');
    expect(f.errors).toEqual([]);
  },
);

test.runIf(process.platform === 'darwin')(
  'a projected edit keeps Finder metadata and records the original creation date on the new file',
  async () => {
    const f = await openFolder({ 'note.md': '# Note\n' });
    const path = join(f.folder, 'note.md');
    markMacFile(path);
    const before = macFileMetadata(path);
    await f.writeThroughApp(storedDocumentPath('note.md'), '# Saved\n');
    await f.runtime.files.project();

    expect(await f.read('note.md')).toBe('# Saved\n');
    expect(macFileMetadata(path)).toEqual(before);
    const file = await stat(path, { bigint: true });
    const mapping = await f.runtime.project.db.query(
      'SELECT file_identity, file_birth FROM doc_mapping WHERE rel_path = ?',
      ['note.md'],
    );
    expect(mapping.rows).toEqual([
      { file_identity: `${file.dev}:${file.ino}`, file_birth: String(before.birth) },
    ]);
    const passes = f.passes.length;
    await f.deliver(['update', 'note.md']);
    await f.runtime.files.project();
    expect(f.passes).toHaveLength(passes);
    expect(f.errors).toEqual([]);
  },
);

const STAGED_PUBLICATION = publicationArtifactPath(
  'new.md',
  { id: '0f8b6a52-3c1d-4e2f-9a7b-5d6c4e3f2a1b', shortArtifactNames: true },
  'stage',
);

test("the watcher's report of the host's own page write queues no full file sync pass", async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
    ok: true,
  });
  await f.runtime.files.project();
  const passesAfterCreate = f.passes.length;

  await f.deliver(
    ['create', STAGED_PUBLICATION],
    ['delete', STAGED_PUBLICATION],
    ['create', 'new.md'],
  );
  await f.runtime.files.project();

  expect(f.passes).toHaveLength(passesAfterCreate);
  expect(await f.read('new.md')).toBe('# Typed in the app\n');
  expect(f.errors).toEqual([]);
});

test("one watcher report mixing the host's own write with an outside edit takes the edit in without a full file sync pass", async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
    ok: true,
  });
  await f.runtime.files.project();
  const passesAfterCreate = f.passes.length;
  await writeFile(join(f.folder, 'note.md'), '# Note\n\nEdited outside.\n');

  await f.deliver(['create', 'new.md'], ['update', 'note.md']);
  await f.runtime.files.project();

  expect(f.passes).toHaveLength(passesAfterCreate);
  expect(await f.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Note\n\nEdited outside.\n',
  });
  expect(f.errors).toEqual([]);
});

const BACKGROUND_SYNC = { timeout: 20_000 };

async function savedInSubfolder() {
  const f = await openFolder({
    'notes/page.md': '# Page\n',
    'notes/other.md': '# Other\n',
    'notes/deep/inner.md': '# Inner\n',
  });
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(storedDocumentPath('notes/page.md'), '# Page\n\nTyped in the app.\n');
  await f.runtime.files.project();
  expect(await f.read('notes/page.md')).toBe('# Page\n\nTyped in the app.\n');
  return { ...f, passesAfterSave: f.passes.length };
}

test("the watcher's report of the folder that the host's own save changed queues no full file sync pass", async () => {
  const f = await savedInSubfolder();

  await f.deliver(['update', 'notes'], ['create', 'notes/page.md']);
  await f.runtime.files.project();
  await f.writeThroughApp(storedDocumentPath('notes/page.md'), '# Page\n\nTyped again.\n');
  await f.runtime.files.project();
  await f.deliver(['create', 'notes']);
  await f.runtime.files.project();

  expect(await f.read('notes/page.md')).toBe('# Page\n\nTyped again.\n');
  expect(f.passes).toHaveLength(f.passesAfterSave);
  expect(f.errors).toEqual([]);
});

test.each<[change: string, make: (notes: string) => Promise<unknown>]>([
  ['another program added a page', (notes) => writeFile(join(notes, 'added.md'), '# Added\n')],
  ['another program removed a page', (notes) => rm(join(notes, 'other.md'))],
  ['a repository was made in it', (notes) => mkdir(join(notes, '.git'))],
  [
    'a page in it was renamed by letter case',
    (notes) => rename(join(notes, 'other.md'), join(notes, 'Other.md')),
  ],
  [
    'another folder with the same names took its place',
    async (notes) => {
      await rename(notes, `${notes}-before`);
      await cp(`${notes}-before`, notes, { recursive: true });
    },
  ],
  [
    'a link took its place',
    async (notes) => {
      await rename(notes, `${notes}-before`);
      await symlink(`${notes}-before`, notes);
    },
  ],
])('a reported folder runs a full file sync pass when %s', async (_change, make) => {
  const f = await savedInSubfolder();
  await make(join(f.folder, 'notes'));

  await f.deliver(['update', 'notes']);

  await expect.poll(() => f.passes.length).toBeGreaterThan(f.passesAfterSave);
});

test("an outside edit reported together with the folder that the host's own save changed is taken in without a full file sync pass", async () => {
  const f = await savedInSubfolder();
  await writeFile(join(f.folder, 'notes', 'other.md'), '# Other\n\nEdited outside.\n');

  await f.deliver(['update', 'notes'], ['create', 'notes/page.md'], ['update', 'notes/other.md']);
  await f.runtime.files.project();

  expect(await f.head(storedDocumentPath('notes/other.md'))).toMatchObject({
    ok: true,
    content: '# Other\n\nEdited outside.\n',
  });
  expect(f.passes).toHaveLength(f.passesAfterSave);
});

test.each<{ after: string; reportsSavedFolders: boolean; make: (f: Folder) => Promise<unknown> }>([
  {
    after: "a save's own report",
    reportsSavedFolders: true,
    make: (f) => f.deliver(['update', 'notes'], ['create', 'notes/page.md']),
  },
  {
    after: 'a save whose folder the watcher never reports',
    reportsSavedFolders: false,
    make: (f) => f.deliver(['create', 'notes/page.md']),
  },
  {
    after: 'an outside edit that needed no save',
    reportsSavedFolders: true,
    make: async (f) => {
      await f.deliver(['update', 'notes'], ['create', 'notes/page.md']);
      await f.runtime.files.project();
      await writeFile(join(f.folder, 'notes', 'page.md'), '# Page\n\nEdited outside.\n');
      await f.deliver(['update', 'notes/page.md']);
    },
  },
])(
  'a folder moved out, changed and moved back after $after is read again from its report alone',
  async ({ reportsSavedFolders, make }) => {
    watcher.reportsSavedFolders = reportsSavedFolders;
    onTestFinished(() => {
      watcher.reportsSavedFolders = true;
    });
    const f = await savedInSubfolder();
    await make(f);
    await f.runtime.files.project();
    const away = join(f.folder, '..', 'away');
    await rename(join(f.folder, 'notes'), away);
    await writeFile(join(away, 'other.md'), '# Other\n\nChanged while it was away.\n');
    await rename(away, join(f.folder, 'notes'));

    await f.deliver(['update', 'notes']);

    await expect
      .poll(() => f.head(storedDocumentPath('notes/other.md')))
      .toMatchObject({ ok: true, content: '# Other\n\nChanged while it was away.\n' });
  },
);

test("a save that ends after its folder's previous report keeps its own report from running a full file sync pass", async () => {
  const f = await savedInSubfolder();
  await f.writeThroughApp(storedDocumentPath('notes/page.md'), '# Page\n\nTyped again.\n');
  const saving = f.runtime.files.project();
  await f.deliver(['update', 'notes']);
  await saving;
  await f.runtime.files.project();

  await f.deliver(['update', 'notes']);
  await f.runtime.files.project();

  expect(f.passes).toHaveLength(f.passesAfterSave);
});

test('a reported folder that was renamed by letter case only runs a full file sync pass', async () => {
  const f = await savedInSubfolder();
  await rename(join(f.folder, 'notes'), join(f.folder, 'Notes'));

  await f.deliver(['update', 'notes']);

  await expect.poll(() => f.passes.length).toBeGreaterThan(f.passesAfterSave);
  expect(f.runtime.storage.docRegistry.folderGraph().map(({ path }) => path)).toContain('Notes');
});

test('a page that another program adds beside a page being saved is taken in from its own report, without a full file sync pass', async () => {
  const f = await savedInSubfolder();
  await writeFile(join(f.folder, 'notes', 'added.md'), '# Added\n');

  await f.deliver(['update', 'notes'], ['create', 'notes/page.md'], ['create', 'notes/added.md']);
  await f.runtime.files.project();

  expect(await f.head(storedDocumentPath('notes/added.md'))).toMatchObject({
    ok: true,
    content: '# Added\n',
  });
  await f.writeThroughApp(storedDocumentPath('notes/page.md'), '# Page\n\nTyped again.\n');
  await f.runtime.files.project();
  await f.deliver(['update', 'notes'], ['create', 'notes/page.md']);
  await f.runtime.files.project();
  expect(f.passes).toHaveLength(f.passesAfterSave);
  expect(f.errors).toEqual([]);
});

test('the report of ignore rules that the host saved in a subfolder runs the full file sync pass that applies them', async () => {
  const f = await openFolder({
    'notes/.gitignore': 'drafts/\n',
    'notes/page.md': '# Page\n',
    'notes/drafts/idea.md': '# Idea\n',
  });
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(storedDocumentPath('notes/.gitignore'), '# nothing\n');
  await f.runtime.files.project();
  expect(await f.read('notes/.gitignore')).toBe('# nothing\n');
  const passesAfterSave = f.passes.length;

  await f.deliver(['create', 'notes/.gitignore']);

  await expect.poll(() => f.passes.length, BACKGROUND_SYNC).toBeGreaterThan(passesAfterSave);
});

test('a page saved outside through a temporary file is taken in without a full file sync pass', async () => {
  const f = await openFolder({ 'folder/note.md': '# Note\n', 'other.md': '# Other\n' });
  const passesAtStart = f.passes.length;
  await writeFile(join(f.folder, 'folder/note.md.tmp'), '# Note\n\nEdited outside.\n');
  await rename(join(f.folder, 'folder/note.md.tmp'), join(f.folder, 'folder/note.md'));

  await f.deliver(['delete', 'folder/note.md.tmp'], ['create', 'folder/note.md']);
  const projected = await f.runtime.files.project();

  expect(await f.head(storedDocumentPath('folder/note.md'))).toMatchObject({
    ok: true,
    content: '# Note\n\nEdited outside.\n',
  });
  expect(projected).toMatchObject({ conflicts: [], projection: { conflicts: [] } });
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

test('a page keeps its newer text over an older copy saved outside after Git staged another page during its intake', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'other.md': '# Other\n' });
  const newer = '# Other\n\nTyped in the app.\n';
  await f.writeThroughApp(storedDocumentPath('other.md'), newer);
  await f.runtime.files.project();
  commitAll(f.folder);
  await f.runtime.files.reconcile();
  const drain = LocalProjector.prototype.drain;
  const staged = vi.spyOn(LocalProjector.prototype, 'drain').mockImplementationOnce(async function (
    this: LocalProjector,
    options,
  ) {
    commitAll(f.folder);
    return drain.call(this, options);
  });
  await writeFile(join(f.folder, 'note.md'), '# Note\n\nEdited outside.\n');
  await f.deliver(['update', 'note.md']);
  await f.runtime.files.project();
  expect(staged).toHaveBeenCalled();

  await writeFile(join(f.folder, 'other.md'), '# Other\n');
  await f.deliver(['update', 'other.md']);
  f.clock.advance(3_000);
  vi.setSystemTime(Date.now() + 3_000);
  await f.runtime.files.reconcile();

  expect(await f.head(storedDocumentPath('other.md'))).toMatchObject({ content: newer });
  expect(await f.read('other.md')).toBe(newer);
  expect(await f.head(storedDocumentPath('note.md'))).toMatchObject({
    content: '# Note\n\nEdited outside.\n',
  });
});

const CODE_AND_PAGES = {
  'note.md': '# Note\n',
  'src/main.ts': 'export const value = 1;\n',
  'src/other.ts': 'export const other = 1;\n',
};

test.each(['in place', 'through a temporary file'] as const)(
  'a code file saved %s outside is taken in beside an edited page, without a full file sync pass',
  async (way) => {
    const f = await openFolder(CODE_AND_PAGES);
    const id = f.runtime.storage.docRegistry.idForPath(storedDocumentPath('src/main.ts'));
    const passesAtStart = f.passes.length;
    const text = 'export const value = 2; // edited\n';
    await writeFile(join(f.folder, 'note.md'), '# Note\n\nEdited outside.\n');
    if (way === 'in place') await writeFile(join(f.folder, 'src/main.ts'), text);
    else {
      await writeFile(join(f.folder, 'src/main.ts.tmp'), text);
      await rename(join(f.folder, 'src/main.ts.tmp'), join(f.folder, 'src/main.ts'));
    }

    await f.deliver(
      ['update', 'note.md'],
      ...(way === 'in place' ? [] : ([['delete', 'src/main.ts.tmp']] as const)),
      ['update', 'src/main.ts'],
    );
    await f.runtime.files.project();

    expect(f.passes).toHaveLength(passesAtStart);
    expect(await f.head(storedDocumentPath('src/main.ts'))).toMatchObject({ content: text });
    expect(f.runtime.storage.docRegistry.idForPath(storedDocumentPath('src/main.ts'))).toBe(id);
    expect(await f.head(storedDocumentPath('note.md'))).toMatchObject({
      content: '# Note\n\nEdited outside.\n',
    });
    f.clock.advance(2_000);
    await f.runtime.files.project();
    expect(f.passes).toHaveLength(passesAtStart);
    expect(f.errors).toEqual([]);
  },
);

test.for<{
  change: string;
  make: (folder: string) => Promise<void>;
  reported: readonly string[];
  isPartlyReported?: true;
}>([
  {
    change: 'an edited code file',
    make: (folder) => writeFile(join(folder, 'src/main.ts'), 'export const value = 2;\n'),
    reported: ['src/main.ts'],
  },
  {
    change: 'an emptied code file',
    make: (folder) => writeFile(join(folder, 'src/main.ts'), ''),
    reported: ['src/main.ts'],
  },
  {
    change: 'a code file that holds a picture now',
    make: (folder) => writeFile(join(folder, 'src/main.ts'), 'GIF89a\u0000\u0000\u0001'),
    reported: ['src/main.ts'],
  },
  {
    change: 'a code file moved onto another',
    make: (folder) => rename(join(folder, 'src/other.ts'), join(folder, 'src/main.ts')),
    reported: ['src/main.ts', 'src/other.ts'],
  },
  {
    change: 'a page moved onto a code file',
    make: (folder) => rename(join(folder, 'note.md'), join(folder, 'src/main.ts')),
    reported: ['src/main.ts', 'note.md'],
  },
  {
    change: 'a renamed code file',
    make: (folder) => rename(join(folder, 'src/main.ts'), join(folder, 'src/moved.ts')),
    reported: ['src/main.ts', 'src/moved.ts'],
  },
  {
    change: 'a renamed code file of which only the new name is reported',
    make: (folder) => rename(join(folder, 'src/main.ts'), join(folder, 'src/moved.ts')),
    reported: ['src/moved.ts'],
  },
  {
    change: 'a deleted code file',
    make: (folder) => rm(join(folder, 'src/main.ts')),
    reported: ['src/main.ts'],
  },
  {
    change: 'a new page',
    make: (folder) => writeFile(join(folder, 'src/moved.ts'), 'export const fresh = 1;\n'),
    reported: ['src/moved.ts'],
  },
  {
    change: 'a picture that holds code now',
    make: (folder) => writeFile(join(folder, 'src/clip.ts'), 'export const clip = 1;\n'),
    reported: ['src/clip.ts'],
  },
  {
    change: 'a copy of a page whose original is gone',
    make: async (folder) => {
      await writeFile(join(folder, 'src/moved.ts'), CODE_AND_PAGES['src/main.ts']);
      await rm(join(folder, 'src/main.ts'));
    },
    reported: ['src/moved.ts'],
    isPartlyReported: true,
  },
  {
    change: 'a new file that holds a picture',
    make: (folder) => writeFile(join(folder, 'src/moved.ts'), 'GIF89a\u0000\u0000\u0001'),
    reported: ['src/moved.ts'],
  },
  {
    change: 'new ignore rules',
    make: (folder) => writeFile(join(folder, '.gitignore'), 'src/\n'),
    reported: ['.gitignore'],
  },
])(
  '$change ends the same when an event names it as after a full pass',
  async ({ make, reported, isPartlyReported }) => {
    const ends = [];
    for (const settle of ['full pass', 'event'] as const) {
      const f = await openFolder({
        ...CODE_AND_PAGES,
        'src/clip.ts': 'GIF89a\u0000\u0000\u0001',
        '.gitignore': '# nothing yet\n',
      });
      const { docRegistry } = f.runtime.storage;
      const names = ['note.md', 'src/main.ts', 'src/other.ts', 'src/moved.ts', 'src/clip.ts'].map(
        storedDocumentPath,
      );
      const ids = names.map((name) => docRegistry.idForPath(name));
      await make(f.folder);
      if (settle === 'event') {
        await f.deliver(...reported.map((relPath) => ['update', relPath] as const));
        await f.runtime.files.project();
      }
      if (settle === 'full pass' || isPartlyReported === true) await f.runtime.files.reconcile();
      ends.push({
        pages: await Promise.all(
          names.map(async (name) => {
            const head = await f.head(name);
            return {
              name,
              was: ids.indexOf(docRegistry.idForPath(name)),
              text: head.ok ? head.content : undefined,
              stored: docRegistry.resolveAssetPath(name)?.sha256,
            };
          }),
        ),
        errors: f.errors,
      });
      await f.close();
    }

    expect(ends[1]).toEqual(ends[0]);
  },
);

test.each(['new.md', 'folder/new.md', 'folder/new.ts'])(
  'a new page made outside at %s is taken in beside an edited one, without a full file sync pass',
  async (name) => {
    const f = await openFolder({ 'note.md': '# Note\n', 'folder/page.md': '# Page\n' });
    const passesAtStart = f.passes.length;
    await writeFile(join(f.folder, 'note.md'), '# Note\n\nEdited outside.\n');
    await writeFile(join(f.folder, name), '# Made outside\n');

    await f.deliver(['update', 'note.md'], ['create', name]);
    await f.runtime.files.project();

    expect(f.passes).toHaveLength(passesAtStart);
    expect(await f.head(storedDocumentPath('note.md'))).toMatchObject({
      content: '# Note\n\nEdited outside.\n',
    });
    const id = f.runtime.storage.docRegistry.idForPath(storedDocumentPath(name));
    expect(id).toBeDefined();
    expect(await f.head(storedDocumentPath(name))).toMatchObject({ content: '# Made outside\n' });
    expect(await f.runtime.files.reconcile()).toMatchObject({ accepted: 0, conflicts: [] });
    expect(f.runtime.storage.docRegistry.idForPath(storedDocumentPath(name))).toBe(id);
    expect(await f.read(name)).toBe('# Made outside\n');
    expect(f.errors).toEqual([]);
  },
);

test('a new page is looked at once more, in case its program wrote on right after it was read', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  const passesAtStart = f.passes.length;
  await writeFile(join(f.folder, 'new.md'), '# Made outside\n');
  await f.deliver(['create', 'new.md']);
  await f.runtime.files.project();
  const longer = '# Made outside\n\nWritten right after it.\n';
  await writeFile(join(f.folder, 'new.md'), longer);

  f.clock.advance(2_000);
  await f.runtime.files.project();

  expect(await f.head(storedDocumentPath('new.md'))).toMatchObject({ content: longer });
  expect(f.passes).toHaveLength(passesAtStart);
});

test('a page moved onto a new file before that file is read keeps its identity under the new name', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'other.md': '# Other\n' });
  const { docRegistry } = f.runtime.storage;
  const id = docRegistry.idForPath(storedDocumentPath('note.md'));
  await writeFile(join(f.folder, 'new.md'), '# Made outside\n');
  const { intakeFilter } = f.runtime.project;
  const snapshot = intakeFilter.createWalkSnapshot;
  vi.spyOn(intakeFilter, 'createWalkSnapshot').mockImplementationOnce(() => {
    renameSync(join(f.folder, 'note.md'), join(f.folder, 'new.md'));
    return snapshot();
  });

  await f.deliver(['create', 'new.md']);
  await f.runtime.files.project();

  expect(docRegistry.idForPath(storedDocumentPath('new.md'))).toBe(id);
  expect(await f.head(storedDocumentPath('new.md'))).toMatchObject({ content: '# Note\n' });
  expect(docRegistry.idForPath(storedDocumentPath('note.md'))).toBeUndefined();
});

test
  .skipIf(probeCaseInsensitiveTmp())
  .each([
    { reported: ['folder/Fresh.md', 'folder/fresh.md'] },
    { reported: ['folder/fresh.md', 'folder/Fresh.md'] },
    { reported: ['folder/fresh.md'] },
  ])(
  'two new pages whose names differ only in letter case both wait when $reported is reported',
  async ({ reported }) => {
    const f = await openFolder({ 'folder/page.md': '# Page\n' });
    const names = ['folder/Fresh.md', 'folder/fresh.md'];
    for (const name of names) await writeFile(join(f.folder, name), `# ${name}\n`);

    await f.deliver(...reported.map((name) => ['create', name] as const));
    await f.runtime.files.project();

    const { docRegistry } = f.runtime.storage;
    expect(names.map((name) => docRegistry.idForPath(storedDocumentPath(name)))).toEqual([
      undefined,
      undefined,
    ]);
    expect(f.passes.at(-1)?.heldNames?.map(({ relPath }) => relPath)).toEqual(names);
  },
);

test.each([
  { what: 'a page in a new folder', names: ['fresh/new.md'] },
  { what: 'a page whose name another page has in other letters', names: ['folder/PAGE.md'] },
  { what: 'a skill', names: ['folder/SKILL.md'] },
  { what: 'ignore rules', names: ['.gitignore'] },
  {
    what: 'more pages than one look takes',
    names: Array.from({ length: 17 }, (_, n) => `${n}.md`),
  },
])('$what made outside is left to the full file sync pass', async ({ names }) => {
  const f = await openFolder({ 'folder/page.md': '# Page\n' });
  const passesAtStart = f.passes.length;
  for (const name of names) {
    await mkdir(dirname(join(f.folder, name)), { recursive: true });
    await writeFile(join(f.folder, name), '# Made outside\n');
  }

  await f.deliver(...names.map((name) => ['create', name] as const));
  await f.runtime.files.project();

  expect(f.passes.length).toBeGreaterThan(passesAtStart);
});

test('a new page made outside leaves nothing to project once it is taken in', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  const passesAtStart = f.passes.length;
  await writeFile(join(f.folder, 'new.md'), '# Made outside\n');

  await f.deliver(['create', 'new.md']);

  await vi.waitFor(
    () =>
      expect(f.runtime.storage.docRegistry.idForPath(storedDocumentPath('new.md'))).toBeDefined(),
    BACKGROUND_SYNC,
  );
  await vi.waitFor(
    async () => expect(await f.runtime.files.nothingToProject()).toBeDefined(),
    BACKGROUND_SYNC,
  );
  expect(f.passes).toHaveLength(passesAtStart);
});

test.skipIf(probeCaseInsensitiveTmp())(
  'a new page whose name differs only in letter case from a new folder waits like the folder',
  async () => {
    const f = await openFolder({ 'folder/page.md': '# Page\n' });
    await mkdir(join(f.folder, 'folder/fresh.md'));
    await writeFile(join(f.folder, 'folder/fresh.md/inner.md'), '# Inner\n');
    await writeFile(join(f.folder, 'folder/Fresh.md'), '# Fresh\n');

    await f.deliver(['create', 'folder/Fresh.md']);
    await f.runtime.files.project();

    const { docRegistry } = f.runtime.storage;
    expect(docRegistry.idForPath(storedDocumentPath('folder/Fresh.md'))).toBeUndefined();
    expect(f.passes.at(-1)?.heldNames?.map(({ relPath }) => relPath)).toEqual([
      'folder/Fresh.md',
      'folder/fresh.md',
    ]);
  },
);

test('an event that says a link was deleted removes the link the brain had there', async () => {
  const f = await openFolder({ 'docs/a.md': '# A\n' });
  await symlink('docs', join(f.folder, 'notes'));
  await f.runtime.files.reconcile();
  const links = () => f.runtime.storage.docRegistry.listSymlinks().map(({ path }) => path);
  expect(links()).toEqual(['notes']);
  await rm(join(f.folder, 'notes'));

  await f.deliver(['delete', 'notes']);
  await f.runtime.files.project();

  expect(links()).toEqual([]);
  expect(await f.read('docs/a.md')).toBe('# A\n');
});

test.each([
  ['decomposed', 'caf\u00e9.md', 'cafe\u0301.md'],
  ['composed', 'cafe\u0301.md', 'caf\u00e9.md'],
])(
  'a page whose file another program renames to the %s form of its accent takes its next edit there, and its file is new to no later pass',
  async (_, before, after) => {
    const f = await openFolder({ [before]: '# Menu\n' });
    const { docRegistry } = f.runtime.storage;
    const id = docRegistry.idForPath(storedDocumentPath(before));
    await rename(join(f.folder, before), join(f.folder, after));
    const pagesOnDisk = async () =>
      (await readdir(f.folder)).filter((name) => name.endsWith('.md'));
    const [name = ''] = await pagesOnDisk();
    expect(name).toBe(after);

    await f.runtime.files.reconcile();
    expect(docRegistry.idForPath(storedDocumentPath(name))).toBe(id);
    await f.writeThroughApp(storedDocumentPath(name), '# Menu\n\nTyped in the app.\n');
    await f.runtime.files.project();

    expect(await f.read(name)).toBe('# Menu\n\nTyped in the app.\n');
    expect(await f.runtime.files.reconcile()).toMatchObject({ accepted: 0 });
    expect(await pagesOnDisk()).toEqual([name]);
  },
);

const editedInPlace = (path: string, content: string) => writeFile(path, content);

async function replacedByAnotherFile(path: string, content: string): Promise<void> {
  await writeFile(`${path}.part`, content);
  await rename(`${path}.part`, path);
}

test.each([
  ['decomposed', 'caf\u00e9.md', 'cafe\u0301.md'],
  ['composed', 'cafe\u0301.md', 'caf\u00e9.md'],
])(
  'a sync tool replaces a page and rewrites its accent between checks (%s)',
  async (_, before, after) => {
    const f = await openFolder({ [before]: 'Soup\n\nBread\n' });
    const { docRegistry } = f.runtime.storage;
    const id = docRegistry.idForPath(storedDocumentPath(before));
    f.holdSavesOutsideAPass();
    await f.writeThroughApp(storedDocumentPath(before), 'Soup\n\nFresh bread\n');
    await rename(join(f.folder, before), join(f.folder, after));
    await replacedByAnotherFile(join(f.folder, after), 'Hot soup\n\nBread\n');

    await f.runtime.files.reconcile();
    await f.runtime.files.project();

    expect.soft(docRegistry.idForPath(storedDocumentPath(after))).toBe(id);
    expect(await f.read(after)).toBe('Hot soup\n\nFresh bread\n');
  },
);

test.each(['can be read', 'cannot be read yet'])(
  'the original page follows its file when a new file takes the other accent form (its file %s)',
  async (state) => {
    const before = 'caf\u00e9.md';
    const f = await openFolder({ [before]: 'Soup\n' });
    const { docRegistry } = f.runtime.storage;
    const id = docRegistry.idForPath(storedDocumentPath(before));
    await f.runtime.project.db.query('UPDATE doc_mapping SET file_birth = NULL WHERE doc_id = ?', [
      id,
    ]);
    const moved = join(f.folder, 'menu.md');
    await rename(join(f.folder, before), moved);
    await writeFile(join(f.folder, 'cafe\u0301.md'), 'Bread\n');
    if (state === 'cannot be read yet') {
      notFetchedByWindows.close(moved);
      onTestFinished(() => notFetchedByWindows.reopen(moved));
      await f.runtime.files.reconcile();
      notFetchedByWindows.reopen(moved);
    }

    await f.runtime.files.reconcile();

    expect(docRegistry.idForPath(storedDocumentPath('menu.md'))).toBe(id);
  },
);

test('a page that followed its moved file is saved though a new file under its old name in the other accent form cannot be read', async () => {
  const before = 'caf\u00e9.md';
  const f = await openFolder({ [before]: 'Soup\n\nBread\n' });
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(storedDocumentPath(before), 'Soup\n\nFresh bread\n');
  await rename(join(f.folder, before), join(f.folder, 'menu.md'));
  const unread = join(f.folder, 'cafe\u0301.md');
  await writeFile(unread, 'Tea\n');
  notFetchedByWindows.close(unread);
  onTestFinished(() => notFetchedByWindows.reopen(unread));

  await f.runtime.files.reconcile();

  expect(await f.read('menu.md')).toBe('Soup\n\nFresh bread\n');
});

test.each(['offline', 'invalid UTF-8'])(
  'an unreadable replacement under the other accent form keeps the page until it can be read (%s)',
  async (reason) => {
    const [before, after] = ['caf\u00e9.md', 'cafe\u0301.md'];
    const f = await openFolder({ [before]: 'Soup\n' });
    const { docRegistry } = f.runtime.storage;
    const id = docRegistry.idForPath(storedDocumentPath(before));
    const path = join(f.folder, after);
    await rename(join(f.folder, before), path);
    await replacedByAnotherFile(path, 'Hot soup\n');
    if (reason === 'offline') {
      notFetchedByWindows.close(path);
      onTestFinished(() => notFetchedByWindows.reopen(path));
    } else await writeFile(path, Buffer.from([0xff]));

    await f.runtime.files.reconcile();
    expect.soft(docRegistry.idForPath(storedDocumentPath(before))).toBe(id);

    notFetchedByWindows.reopen(path);
    await writeFile(path, 'Hot soup\n');
    await f.runtime.files.reconcile();
    expect(docRegistry.idForPath(storedDocumentPath(after))).toBe(id);
    expect((await textsInHistory(f, storedDocumentPath(after))).at(-1)).toBe('Hot soup\n');
  },
);

test('after an interrupted spelling change, renaming the file back still saves both edits', async () => {
  const [before, after] = ['cafe\u0301.md', 'caf\u00e9.md'];
  const f = await openFolder({ [before]: 'Soup\n\nBread\n' });
  const id = f.runtime.storage.docRegistry.idForPath(storedDocumentPath(before));
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(storedDocumentPath(before), 'Soup\n\nFresh bread\n');
  await f.runtime.project.db.query(
    `UPDATE doc_mapping SET seq = (
       SELECT max(operation_id) FROM local_projection_obligations WHERE doc_id = ?)
     WHERE doc_id = ?`,
    [id, id],
  );
  await rename(join(f.folder, before), join(f.folder, after));
  await editedInPlace(join(f.folder, after), 'Hot soup\n\nBread\n');

  const pass = await f.runtime.files.reconcile();

  expect.soft(pass.conflicts).toEqual([]);
  expect(await f.read(after)).toBe('Hot soup\n\nFresh bread\n');
});

test.each([
  ['edited in place, read first', editedInPlace, ['reconcile', 'project']],
  ['replaced, read first', replacedByAnotherFile, ['reconcile', 'project']],
  ['edited in place, saved first', editedInPlace, ['project', 'reconcile', 'project']],
  ['replaced, saved first', replacedByAnotherFile, ['project', 'reconcile', 'project']],
] as const)(
  'a page that a released version left unsaved under the old form of its accent takes in its file (%s) and saves',
  async (_, changeOutside, steps) => {
    const [before, after] = ['caf\u00e9.md', 'cafe\u0301.md'];
    const f = await openFolder({ [before]: '# Menu\n\nSoup\n\nBread\n' });
    const { db } = f.runtime.project;
    const id = f.runtime.storage.docRegistry.idForPath(storedDocumentPath(before));
    await rename(join(f.folder, before), join(f.folder, after));
    await f.runtime.files.reconcile();
    f.holdSavesOutsideAPass();
    await f.writeThroughApp(storedDocumentPath(after), '# Menu\n\nSoup\n\nBread, typed\n');
    await db.query(
      `UPDATE doc_mapping SET rel_path = ?, seq = (
         SELECT max(operation_id) FROM local_projection_obligations WHERE doc_id = ?)
       WHERE doc_id = ?`,
      [before, id, id],
    );
    await changeOutside(join(f.folder, after), '# Menu\n\nSoup, synced\n\nBread\n');

    for (const step of steps) await f.runtime.files[step]();

    expect(await f.read(after)).toBe('# Menu\n\nSoup, synced\n\nBread, typed\n');
    expect(f.runtime.storage.docRegistry.idForPath(storedDocumentPath(after))).toBe(id);
    expect(
      (await db.query('SELECT reason FROM conflict_record WHERE resolved_at IS NULL')).rows,
    ).toEqual([]);
    expect((await readdir(f.folder)).filter((name) => name.endsWith('.md'))).toEqual([after]);
  },
);

test('an event that says a folder was deleted removes its pages, in any spelling of its name', async () => {
  const f = await openFolder({ 'caf\u00e9/a.md': '# A\n', 'note.md': '# Note\n' });
  await rm(join(f.folder, 'caf\u00e9'), { recursive: true });

  await f.deliver(['delete', 'cafe\u0301']);
  await f.runtime.files.project();

  expect((await f.head(storedDocumentPath('caf\u00e9/a.md'))).ok).toBe(false);
  expect((await f.head(storedDocumentPath('note.md'))).ok).toBe(true);
});

const PARAGRAPHS = '# Note\n\nFirst.\n\nSecond.\n\nThird.\n';

test.for<{ change: string; make: (f: Folder, note: string) => Promise<void> }>([
  {
    change: 'an edit',
    make: (_, note) => writeFile(note, PARAGRAPHS.replace('First.', 'First, outside.')),
  },
  {
    change: 'a new date alone',
    make: (_, note) => utimes(note, new Date('2024-05-16'), new Date('2024-05-16')),
  },
  {
    change: 'text that is not UTF-8',
    make: (_, note) => writeFile(note, Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a])),
  },
  {
    change: 'an emptied file',
    make: (_, note) => writeFile(note, ''),
  },
  {
    change: 'a deletion',
    make: (_, note) => rm(note),
  },
  {
    change: 'an edit beside an app edit elsewhere in the page',
    make: async (f, note) => {
      await f.writeThroughApp(
        storedDocumentPath('note.md'),
        PARAGRAPHS.replace('Third.', 'Third, typed.'),
      );
      await writeFile(note, PARAGRAPHS.replace('First.', 'First, outside.'));
    },
  },
  {
    change: 'an edit to a paragraph the app also changed',
    make: async (f, note) => {
      await f.writeThroughApp(
        storedDocumentPath('note.md'),
        PARAGRAPHS.replace('Second.', 'Second, typed.'),
      );
      await writeFile(note, PARAGRAPHS.replace('Second.', 'Second, outside.'));
    },
  },
])('$change ends the same when an event names the page as after a full pass', async ({ make }) => {
  const ends = [];
  for (const settle of ['full pass', 'event'] as const) {
    const f = await openFolder({ 'note.md': PARAGRAPHS, 'other.md': '# Other\n' });
    f.holdSavesOutsideAPass();
    await make(f, join(f.folder, 'note.md'));
    if (settle === 'event') await f.deliver(['update', 'note.md']);
    const pass =
      settle === 'event' ? await f.runtime.files.project() : await f.runtime.files.reconcile();
    const onDisk = existsSync(join(f.folder, 'note.md')) ? ['note.md', 'other.md'] : ['other.md'];
    const page = await f.head(storedDocumentPath('note.md'));
    ends.push({
      ...(await endState(f, pass, onDisk)),
      page: page.ok ? { content: page.content, seq: page.version?.seq } : 'gone',
    });
    await f.close();
  }

  expect(ends[1]).toEqual(ends[0]);
});

test('saving one page for an agent, or looking at one again, does not go through the folder for attachments', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'media/picture.png': 'picture' });
  await f.runtime.files.project();
  f.holdSavesOutsideAPass();
  const name = storedDocumentPath('note.md');
  const saved = '# Note\n\nSaved by an agent.\n';
  const scans = vi.spyOn(LocalAssetLane.prototype, 'reconcile');

  await f.writeThroughApp(name, saved);
  expect(
    await f.runtime.files.settleAfterAgentWrite(name, { intake: false, budgetMs: 30_000 }),
  ).toEqual({ saved: true });
  expect(await f.read('note.md')).toBe(saved);
  await writeFile(join(f.folder, 'note.md'), `${saved}\nEdited outside.\n`);
  expect(await f.runtime.files.recheckDocuments([name])).toEqual({ checked: 1, found: 1 });

  expect(scans).not.toHaveBeenCalled();
  await f.runtime.files.reconcile();
  expect(scans).toHaveBeenCalled();
});

test('an app edit with no request behind it reaches disk without a full file sync pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  const passesAtStart = f.passes.length;

  await f.writeThroughApp(storedDocumentPath('note.md'), '# Note\n\nTyped in the app.\n');

  await expect
    .poll(() => f.read('note.md'), { timeout: 5_000, interval: 25 })
    .toBe('# Note\n\nTyped in the app.\n');
  await f.runtime.files.project();
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

function earlyWrites() {
  const drain = vi.spyOn(LocalProjector.prototype, 'drain');
  return () => drain.mock.calls.filter(([options]) => options?.scope === 'pages').length;
}

function onceTheWalkReaches(f: Folder, acts: Readonly<Record<string, () => void>>): void {
  const { intakeFilter } = f.runtime.project;
  const snapshot = intakeFilter.createWalkSnapshot;
  const ahead = new Map(Object.entries(acts));
  vi.spyOn(intakeFilter, 'createWalkSnapshot').mockImplementation(() => {
    const view = snapshot();
    return {
      ...view,
      isDirExcluded: (relPath, options) => {
        const act = ahead.get(relPath);
        ahead.delete(relPath);
        act?.();
        return view.isDirExcluded(relPath, options);
      },
    };
  });
}

async function noteWhileNewFilesComeIn(
  f: Folder,
  note: string,
  onNewFile: () => Promise<void>,
  atFile = 'new-1.md',
): Promise<Readonly<Record<string, string>>> {
  for (const name of ['new-1.md', 'new-2.md', 'new-3.md'])
    await writeFile(join(f.folder, name), `# ${name}\n`);
  const seen: Record<string, string> = {};
  const admit = LocalProjector.prototype.admitPublicationDestination;
  vi.spyOn(LocalProjector.prototype, 'admitPublicationDestination').mockImplementation(
    async function (this: LocalProjector, file, owner) {
      if (file.relPath === atFile) await onNewFile();
      f.letAnEarlyWriteFallDue();
      seen[file.relPath] = await f.read(note);
      return admit.call(this, file, owner);
    },
  );
  await f.runtime.files.reconcile();
  return seen;
}

function keepReadingAttachments({
  begin,
  until,
  signal,
}: {
  readonly begin?: () => void;
  readonly until: () => boolean;
  readonly signal: AbortSignal;
}): void {
  const { reconcile } = LocalAssetLane.prototype;
  vi.spyOn(LocalAssetLane.prototype, 'reconcile').mockImplementationOnce(async function (
    this: LocalAssetLane,
    skip,
    scope,
    betweenFolders,
  ) {
    let foldersReached = 0;
    return reconcile.call(this, skip, scope, async () => {
      await betweenFolders?.();
      foldersReached += 1;
      if (foldersReached === 1) return;
      if (foldersReached === 2) begin?.();
      while (!until() && !signal.aborted) {
        await setImmediate();
        await betweenFolders?.();
      }
    });
  });
}

const FOLDER_IN_THE_MIDDLE = Object.fromEntries([
  ['a-note.md', '# Note\n'],
  ...Array.from({ length: 20 }, (_, i) => [`m/folder-${i}/page.md`, `# Page ${i}\n`]),
  ['m/picture.png', 'picture'],
  ['z/note.md', '# Note\n'],
]);

async function agentSaves(f: Folder, name: string, text: string) {
  const path = storedDocumentPath(name);
  const before = await f.runtime.files.takeInBeforeAgentWrite(path, 30_000);
  const readFirst = await f.head(path);
  await f.writeThroughApp(path, text);
  const settled = await f.runtime.files.settleAfterAgentWrite(path, {
    intake: false,
    budgetMs: 30_000,
  });
  const fileWhenAnswered = await f.read(name);
  const inExec = await f.runtime.files.settleExecWrites([path], 30_000);
  const projected = await f.runtime.files.nothingToProject();
  return { before, readFirst, settled, fileWhenAnswered, inExec, projected };
}

async function cutPower(f: Folder, name: string, saved: string, from = 0): Promise<void> {
  const path = join(f.folder, name);
  const lastSaved = new Date('2020-01-01');
  await writeFile(path, Buffer.from(saved).fill(0, from));
  await utimes(path, lastSaved, lastSaved);
}

async function cutPowerOnceAndSave(
  f: Folder,
  name: string,
  atTheCut: string,
  later: string,
): Promise<void> {
  await cutPower(f, name, atTheCut);
  await f.runtime.files.reconcile();
  await writeFile(join(f.folder, name), later);
  await f.runtime.files.reconcile();
}

test.each([
  ['a Markdown page', 'note.md', 0],
  ['the second half of a Markdown page', 'note.md', 20],
  ['a code file', 'index.ts', 0],
])(
  'zero bytes that a power cut left in place of %s give way to its text',
  async (_, name, from) => {
    const text = 'const size = 12;\nconst count = 5;\n';
    const f = await openFolder({ [name]: text });
    await cutPower(f, name, text, from);

    await f.runtime.files.reconcile();

    expect(await f.head(storedDocumentPath(name))).toMatchObject({ content: text });
    expect(await f.read(name)).toBe(text);
  },
);

test.each([
  ['before', 'milk\neggs\n'],
  ['with', 'bread\nmilk\neggs\n'],
])(
  'a line that was being saved at a power cut stays when the file holds a part of the text %s it',
  async (_, saved) => {
    const path = storedDocumentPath('list.txt');
    const typed = 'bread\nmilk\neggs\n';
    const f = await openFolder({ 'list.txt': 'milk\neggs\n' });
    f.holdSavesOutsideAPass();
    await f.writeThroughApp(path, typed);
    await cutPower(f, 'list.txt', saved, 7);

    await f.runtime.files.reconcile();

    expect(await f.head(path)).toMatchObject({ content: typed });
    expect(await f.read('list.txt')).toBe(typed);
  },
);

test.each(['list.ts', 'list.txt'])(
  'the first line of an empty %s stays when a power cut leaves zero bytes in its place',
  async (name) => {
    const path = storedDocumentPath(name);
    const f = await openFolder({ [name]: '' });
    f.holdSavesOutsideAPass();
    await f.writeThroughApp(path, 'bread\n');
    await cutPower(f, name, 'bread\n');

    await f.runtime.files.reconcile();

    expect(await f.head(path)).toMatchObject({ content: 'bread\n' });
    expect(await f.read(name)).toBe('bread\n');
  },
);

test('an agent that saves a page over zero bytes hears that they were not kept', async () => {
  const f = await openFolder({ 'note.md': 'First.\n' });
  await cutPower(f, 'note.md', 'First.\n');

  const save = await agentSaves(f, 'note.md', 'First.\n\nSecond.\n');

  expect(save.before).toMatchObject({ mergeOutcome: 'kept-live' });
  expect(save.fileWhenAnswered).toBe('First.\n\nSecond.\n');
});

describe.each(['note.md', 'list.txt'])(
  'while %s holds zero bytes after a third power cut',
  (name) => {
    const path = storedDocumentPath(name);

    async function damagedPage(typed: string) {
      const f = await openFolder({ [name]: 'First.\n' });
      await cutPowerOnceAndSave(f, name, 'First.\n', 'Older.\n');
      await cutPowerOnceAndSave(f, name, 'Older.\n', 'First.\n');
      f.holdSavesOutsideAPass();
      await cutPower(f, name, 'First.\n');
      await f.writeThroughApp(path, typed);
      expect(await f.runtime.files.takeInBeforeAgentWrite(path, 30_000)).toMatchObject({
        mergeOutcome: 'kept-live',
      });
      return f;
    }

    test.each([
      ['another text', '# Title\n\nFirst.\n', '# Title\n\nFirst.\n\nTyped.\n'],
      ['the text from before', 'First.\n', 'First.\n\nTyped.\n'],
    ])('a program that saves %s into it leaves a typed line in place', async (_, saved, both) => {
      const f = await damagedPage('First.\n\nTyped.\n');
      await writeFile(join(f.folder, name), saved);

      await f.runtime.files.reconcile();

      expect(await f.head(path)).toMatchObject({ content: both });
      expect(await f.read(name)).toBe(both);
    });

    test('its page can get another name', async () => {
      const f = await damagedPage('First.\n\nTyped.\n');
      const moved = storedDocumentPath(`moved-${name}`);
      await f.runtime.storage.docRegistry.rename({
        scope: 'doc',
        from: path,
        to: moved,
        attribution,
      });

      await f.runtime.files.reconcile();

      expect(await f.read(`moved-${name}`)).toBe('First.\n\nTyped.\n');
      expect(await readdir(f.folder)).not.toContain(name);
    });

    test('its page can be deleted', async () => {
      const f = await damagedPage('First.\n\nTyped.\n');
      await f.runtime.storage.docRegistry.delete({ scope: 'doc', path, attribution });

      await f.runtime.files.reconcile();

      expect(await readdir(f.folder)).not.toContain(name);
    });
  },
);

test.each(['note.md', 'list.txt'])(
  'a title typed anew stays while %s still holds a part of the save that a power cut broke off',
  async (name) => {
    const path = storedDocumentPath(name);
    const [atTheCut, now] = ['Monday.\n\nFirst.\n\nLast.\n', 'Tuesday.\n\nFirst.\n\nLast.\n'];
    const f = await openFolder({ [name]: 'First.\n\nLast.\n' });
    f.holdSavesOutsideAPass();
    await f.writeThroughApp(path, atTheCut);
    await cutPower(f, name, atTheCut, atTheCut.indexOf('Last.'));
    await f.runtime.files.takeInBeforeAgentWrite(path, 30_000);
    await f.writeThroughApp(path, now);

    await f.runtime.files.reconcile();

    expect(await f.head(path)).toMatchObject({ content: now });
    expect(await f.read(name)).toBe(now);
  },
);

test('an empty TXT that a program fills with UTF-16 becomes an attachment', async () => {
  const path = storedDocumentPath('list.txt');
  const f = await openFolder({ 'list.txt': '' });
  expect(await f.head(path)).toMatchObject({ ok: true, content: '' });
  const bytes = Buffer.from('\uFEFFFirst entry', 'utf16le');
  await writeFile(join(f.folder, path), bytes);
  await f.runtime.files.recheckDocuments([path]);
  await f.runtime.files.reconcile();

  expect(f.runtime.storage.docRegistry.resolveAssetPath(path)).toBeDefined();
  expect(await readFile(join(f.folder, path))).toEqual(bytes);
});

test('words typed in an empty TXT stay apart from the UTF-16 that a program writes into its file', async () => {
  const path = storedDocumentPath('list.txt');
  const f = await openFolder({ 'list.txt': '' });
  expect(await f.head(path)).toMatchObject({ ok: true, content: '' });
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(path, 'Typed in the app');
  const bytes = Buffer.from('\uFEFFFirst entry', 'utf16le');
  await writeFile(join(f.folder, path), bytes);

  const pass = await f.runtime.files.reconcile();

  expect(pass.unreadable).toEqual([path]);
  expect(await f.head(path)).toMatchObject({ ok: true, content: 'Typed in the app' });
  expect(await readFile(join(f.folder, path))).toEqual(bytes);
});

test('a zero byte that a program writes itself is read as before, also in a page that a power cut damaged once', async () => {
  const path = storedDocumentPath('list.txt');
  const f = await openFolder({ 'list.txt': 'First.\n' });
  await cutPower(f, 'list.txt', 'First.\n');
  await f.runtime.files.reconcile();
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(path, 'Second.\n');
  await writeFile(join(f.folder, 'list.txt'), 'First\0.\n');
  await f.runtime.files.takeInBeforeAgentWrite(path, 30_000);
  await writeFile(join(f.folder, 'list.txt'), 'First\0.\nThird.\n');

  await f.runtime.files.reconcile();

  expect(await f.read('list.txt')).toBe('Second.\nThird.\n');
});

test.each([
  { page: 'a page with a zero byte of its own', older: 'First\0.\n', isCut: false },
  { page: 'a page that a power cut damaged', older: 'First.\n', isCut: true },
])('an older copy put back over $page leaves a typed line in place', async ({ older, isCut }) => {
  const typed = `${older}Typed.\n`;
  const f = await openFolder({ 'list.txt': 'Before.\n' });
  await writeFile(join(f.folder, 'list.txt'), older);
  await f.runtime.files.reconcile();
  f.holdSavesOutsideAPass();
  if (isCut) await cutPower(f, 'list.txt', older);
  await f.writeThroughApp(storedDocumentPath('list.txt'), typed);
  await f.runtime.files.reconcile();
  expect(await f.read('list.txt')).toBe(typed);

  await writeFile(join(f.folder, 'list.txt'), older);
  await f.runtime.files.reconcile();

  expect(await f.read('list.txt')).toBe(typed);
});

test('a line that waited for its first save at a power cut stays when a program saves the file anew', async () => {
  const path = storedDocumentPath('note.md');
  const f = await openFolder({ 'note.md': 'First.\n\nLast.\n' });
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(path, 'First.\n\nLast.\n\nTyped.\n');
  await writeFile(join(f.folder, 'note.md'), 'Changed.\n\nLast.\n');
  await f.runtime.files.takeInBeforeAgentWrite(path, 30_000);
  await cutPower(f, 'note.md', 'Changed.\n\nLast.\n');
  await f.runtime.files.takeInBeforeAgentWrite(path, 30_000);
  await writeFile(join(f.folder, 'note.md'), '# Title\n\nChanged.\n\nLast.\n');

  await f.runtime.files.reconcile();

  expect(await f.read('note.md')).toBe('# Title\n\nChanged.\n\nLast.\n\nTyped.\n');
});

test.each([
  { name: 'note.md', cuts: 0 },
  { name: 'list.txt', cuts: 0 },
  { name: 'note.md', cuts: 1 },
  { name: 'list.txt', cuts: 1 },
])(
  'what a program writes into $name after it filled the file with zero bytes comes in, power cuts before: $cuts',
  async ({ name, cuts }) => {
    const [first, written] = ['Monday, written by a person\n', 'Second, by another program.\n'];
    const f = await openFolder({ [name]: first });
    if (cuts > 0) await cutPowerOnceAndSave(f, name, first, 'Later.\n');
    const program = await open(join(f.folder, name), 'r+');
    onTestFinished(() => program.close());
    const save = async (bytes: Buffer): Promise<void> => {
      await program.write(bytes, 0, bytes.length, 0);
      await program.utimes(new Date(), new Date());
      await f.runtime.files.reconcile();
    };

    await save(Buffer.alloc(written.length));
    await save(Buffer.from(written));

    expect(await f.head(storedDocumentPath(name))).toMatchObject({ content: written });
    expect(await f.read(name)).toBe(written);
  },
);

const SAVED_IN_FULL = {
  before: { kind: 'none' },
  settled: { saved: true },
  inExec: new Map(),
  projected: { conflicts: [], projection: { settled: 0 } },
};

describe.each([
  ['has already read', 'a-note.md'],
  ['has not read yet', 'z/note.md'],
])('an agent that saves a page the running pass %s', (_, note) => {
  const text = '# Note\n\nSaved by an agent.\n';

  test('has its answers and its file while the pass still reads pages', async () => {
    const f = await openFolder(FOLDER_IN_THE_MIDDLE);
    await f.runtime.files.reconcile();
    const ended: string[] = [];
    let saving: ReturnType<typeof agentSaves> | undefined;
    onceTheWalkReaches(f, {
      m: () => {
        saving = agentSaves(f, note, text).finally(() => ended.push('save'));
      },
    });

    const pass = await f.runtime.files.reconcile().finally(() => ended.push('pass'));

    expect(await saving).toMatchObject({ ...SAVED_IN_FULL, fileWhenAnswered: text });
    expect(ended).toEqual(['save', 'pass']);
    expect(pass).toMatchObject({ accepted: 0, conflicts: [] });
    expect(await f.runtime.files.reconcile()).toMatchObject({ accepted: 0, conflicts: [] });
    expect(await f.read(note)).toBe(text);
    expect(await f.head(storedDocumentPath(note))).toMatchObject({ content: text });
    expect(f.errors).toEqual([]);
  });

  test('has them while the pass reads attachments', async ({ signal }) => {
    const f = await openFolder(FOLDER_IN_THE_MIDDLE);
    await f.runtime.files.reconcile();
    const ended: string[] = [];
    let saving: ReturnType<typeof agentSaves> | undefined;
    keepReadingAttachments({
      begin: () => {
        saving = agentSaves(f, note, text).finally(() => ended.push('save'));
      },
      until: () => ended.length > 0,
      signal,
    });

    await f.runtime.files.reconcile().finally(() => ended.push('pass'));

    expect(await saving).toMatchObject({ ...SAVED_IN_FULL, fileWhenAnswered: text });
    expect(ended).toEqual(['save', 'pass']);
    expect(f.errors).toEqual([]);
  });

  test('gets the edit made outside before it first, and both reach the file', async () => {
    const f = await openFolder({ ...FOLDER_IN_THE_MIDDLE, [note]: '# Note\n\nFirst.\n\nLast.\n' });
    let saving: ReturnType<typeof agentSaves> | undefined;
    onceTheWalkReaches(f, {
      m: () => {
        writeFileSync(join(f.folder, note), '# Note\n\nFirst, outside.\n\nLast.\n');
        saving = agentSaves(f, note, '# Note\n\nFirst, outside.\n\nLast, by an agent.\n');
      },
    });

    await f.runtime.files.reconcile();

    expect((await saving)?.readFirst).toMatchObject({
      content: '# Note\n\nFirst, outside.\n\nLast.\n',
    });
    await f.runtime.files.reconcile();
    expect(await f.read(note)).toBe('# Note\n\nFirst, outside.\n\nLast, by an agent.\n');
    expect(f.errors).toEqual([]);
  });
});

test('an agent whose page lost its name in the app during a pass is not told that it is saved', async () => {
  const f = await openFolder(FOLDER_IN_THE_MIDDLE);
  const name = storedDocumentPath('a-note.md');
  let settling: ReturnType<typeof f.runtime.files.settleAfterAgentWrite> | undefined;
  let renaming: Promise<unknown> | undefined;
  onceTheWalkReaches(f, {
    m: () => {
      renaming = f.runtime.storage.docRegistry
        .rename({ scope: 'doc', from: name, to: storedDocumentPath('b-note.md'), attribution })
        .then(() => {
          settling = f.runtime.files.settleAfterAgentWrite(name, {
            intake: false,
            budgetMs: 30_000,
          });
        });
    },
  });

  await f.runtime.files.reconcile();
  await renaming;

  expect(await settling).toEqual({ saved: false, reason: 'held' });
});

test.each(['renamed', 'deleted'] as const)(
  'an agent whose page is %s in the app while its save waits is not told that it is saved',
  async (change) => {
    const f = await openFolder(FOLDER_IN_THE_MIDDLE);
    const name = storedDocumentPath('a-note.md');
    const { docRegistry } = f.runtime.storage;
    let settling: ReturnType<typeof f.runtime.files.settleAfterAgentWrite> | undefined;
    const { drain } = LocalProjector.prototype;
    vi.spyOn(LocalProjector.prototype, 'drain').mockImplementation(async function (
      this: LocalProjector,
      options,
    ) {
      if (options?.whileAttachmentsAreRead === undefined || settling !== undefined)
        return drain.call(this, options);
      await f.writeThroughApp(name, '# Note\n\nSaved by an agent.\n');
      const asked = vi.spyOn(LocalProjectionJournal, 'status');
      settling = f.runtime.files.settleAfterAgentWrite(name, { intake: false, budgetMs: 30_000 });
      await vi.waitFor(() => expect(asked).toHaveResolved(), { timeout: 30_000 });
      await setImmediate();
      await (change === 'renamed'
        ? docRegistry.rename({
            scope: 'doc',
            from: name,
            to: storedDocumentPath('b-note.md'),
            attribution,
          })
        : docRegistry.delete({ scope: 'doc', path: name, attribution }));
      f.letAnEarlyWriteFallDue();
      return drain.call(this, options);
    });

    await f.runtime.files.reconcile();

    expect(await settling).toEqual({ saved: false, reason: 'held' });
  },
);

test('a request is answered during a pass once its own changes are on disk, while somebody else keeps typing', async ({
  signal,
}) => {
  const f = await openFolder(FOLDER_IN_THE_MIDDLE);
  const text = '# Note\n\nSaved by an agent.\n';
  const ended: string[] = [];
  let isPassing = true;
  let asking: Promise<{ reached: boolean; fileWhenAnswered: string }> | undefined;
  let typing: Promise<void> | undefined;
  onceTheWalkReaches(f, {
    m: () => {
      keepReadingAttachments({ until: () => ended.length > 0, signal });
      asking = (async () => {
        await f.writeThroughApp(storedDocumentPath('a-note.md'), text);
        const reached = await f.runtime.files.committedReachesDisk(30_000);
        return { reached, fileWhenAnswered: await f.read('a-note.md') };
      })().finally(() => ended.push('request'));
      typing = (async () => {
        for (let key = 0; isPassing; key++) {
          await f.writeThroughApp(storedDocumentPath('m/folder-3/page.md'), `# Page\n\n${key}\n`);
          await setImmediate();
        }
      })();
    },
  });

  await f.runtime.files.reconcile().finally(() => {
    isPassing = false;
    ended.push('pass');
  });
  await typing;

  expect(await asking).toEqual({ reached: true, fileWhenAnswered: text });
  expect(ended).toEqual(['request', 'pass']);
});

test('a request that a pass writes with its very last step is answered when the pass ends', async () => {
  const f = await openFolder(FOLDER_IN_THE_MIDDLE);
  const text = '# Note\n\nSaved by an agent.\n';
  let asking: Promise<boolean> | undefined;
  const { drain } = LocalProjector.prototype;
  vi.spyOn(LocalProjector.prototype, 'drain').mockImplementation(async function (
    this: LocalProjector,
    options,
  ) {
    if (options?.whileAttachmentsAreRead === undefined || asking !== undefined)
      return drain.call(this, options);
    await f.writeThroughApp(storedDocumentPath('a-note.md'), text);
    asking = f.runtime.files.committedReachesDisk(30_000);
    const { whileAttachmentsAreRead: _, ...withoutPauses } = options;
    return drain.call(this, withoutPauses);
  });

  await f.runtime.files.reconcile();

  expect(await asking).toBe(true);
  expect(await f.read('a-note.md')).toBe(text);
});

test('a request whose page has a newer edit waiting is answered only once the file has both', async () => {
  const f = await openFolder(FOLDER_IN_THE_MIDDLE);
  const name = storedDocumentPath('a-note.md');
  const both = '# Note\n\nSaved by an agent.\n\nTyped after it.\n';
  let asking: Promise<{ reached: boolean; fileWhenAnswered: string }> | undefined;
  const { drain } = LocalProjector.prototype;
  let overtaken = false;
  vi.spyOn(LocalProjector.prototype, 'drain').mockImplementation(async function (
    this: LocalProjector,
    options,
  ) {
    if (options?.scope !== 'pages' || overtaken) return drain.call(this, options);
    overtaken = true;
    await f.writeThroughApp(name, both);
    await f.runtime.project.db.query(
      `UPDATE local_projection_obligations SET superseded_by = (SELECT MAX(operation_id) FROM local_projection_obligations)
      WHERE settled_at IS NULL AND operation_id < (SELECT MAX(operation_id) FROM local_projection_obligations)`,
    );
    return { settled: 0, conflicts: [] };
  });
  onceTheWalkReaches(f, {
    m: () => {
      asking = (async () => {
        await f.writeThroughApp(name, '# Note\n\nSaved by an agent.\n');
        const reached = await f.runtime.files.committedReachesDisk(30_000);
        return { reached, fileWhenAnswered: await f.read('a-note.md') };
      })();
    },
    z: f.letAnEarlyWriteFallDue,
  });

  await f.runtime.files.reconcile();

  expect(overtaken).toBe(true);
  expect(await asking).toEqual({ reached: true, fileWhenAnswered: both });
});

test.each([
  { what: 'the text it was asked about', newer: undefined },
  { what: 'an edit made after the request', newer: '# Page 3\n\nTyped after the request.\n' },
])(
  'a request is answered only once a page that another program put back to an older copy holds $what again',
  async ({ newer }) => {
    const page = 'm/folder-3/page.md';
    const f = await openFolder(FOLDER_IN_THE_MIDDLE);
    const { db } = f.runtime.project;
    const saved = '# Page 3\n\nTyped in the app.\n';
    await f.writeThroughApp(storedDocumentPath(page), saved);
    await f.runtime.files.project();
    await f.runtime.files.reconcile();
    await writeFile(join(f.folder, page), '# Page 3\n');
    f.clock.advance(3_000);
    vi.setSystemTime(Date.now() + 3_000);
    let isQueuedAgain = false;
    const { requeue } = LocalProjectionJournal;
    vi.spyOn(LocalProjectionJournal, 'requeue').mockImplementation((...args) => {
      isQueuedAgain = true;
      f.letAnEarlyWriteFallDue();
      return requeue(...args);
    });
    const { drain, recoverOwnedPublications } = LocalProjector.prototype;
    let writtenBesideIt = false;
    vi.spyOn(LocalProjector.prototype, 'drain').mockImplementation(async function (
      this: LocalProjector,
      options,
    ) {
      if (options?.scope !== 'pages') return drain.call(this, options);
      if (!isQueuedAgain) return { settled: 0, conflicts: [] };
      writtenBesideIt = true;
      return drain.call(this, {
        ...options,
        skip: (relPath) => relPath === page || options.skip?.(relPath) === true,
      });
    });
    let asking: Promise<{ reached: boolean; fileWhenAnswered: string }> | undefined;
    vi.spyOn(LocalProjector.prototype, 'recoverOwnedPublications').mockImplementationOnce(
      async function (this: LocalProjector, options) {
        await f.writeThroughApp(storedDocumentPath('a-note.md'), '# Note\n\nSaved by an agent.\n');
        const isAsked = Promise.withResolvers<void>();
        const { query } = db;
        const queries = vi.spyOn(db, 'query').mockImplementation(async (text, parameters) => {
          const result = await query.call(db, text, parameters);
          if (text.includes('MAX(operation_id)')) isAsked.resolve();
          return result as never;
        });
        asking = f.runtime.files.committedReachesDisk(30_000).then(async (reached) => ({
          reached,
          fileWhenAnswered: await f.read(page),
        }));
        await isAsked.promise;
        queries.mockRestore();
        if (newer !== undefined) {
          await f.writeThroughApp(storedDocumentPath(page), newer);
          await db.query(
            'UPDATE local_projection_obligations SET settled_at = ? WHERE rel_path = ? AND settled_at IS NULL',
            [Date.now(), page],
          );
        }
        return recoverOwnedPublications.call(this, options);
      },
    );

    await f.runtime.files.reconcile();

    expect(writtenBesideIt).toBe(true);
    expect(await asking).toEqual({ reached: true, fileWhenAnswered: newer ?? saved });
  },
);

test('attachments that a pass takes in leave nothing to project once it has ended', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  await writeFile(join(f.folder, 'picture.png'), 'picture');
  await f.runtime.files.reconcile();
  await f.runtime.files.forgetDisplacedVersionsForTest(storedDocumentPath('no-such-page.md'));

  expect(await f.runtime.files.nothingToProject()).toMatchObject({ conflicts: [] });
});

test('a page that Git starts to ignore while the pass reads attachments takes no edit from the app', async () => {
  const f = await openFolder(FOLDER_IN_THE_MIDDLE);
  const reconcile = LocalAssetLane.prototype.reconcile;
  vi.spyOn(LocalAssetLane.prototype, 'reconcile').mockImplementationOnce(async function (
    this: LocalAssetLane,
    ...args
  ) {
    await writeFile(join(f.folder, '.gitignore'), 'a-note.md\n');
    f.runtime.project.intakeFilter.refresh?.();
    await f.writeThroughApp(storedDocumentPath('a-note.md'), '# Note\n\nTyped.\n');
    f.letAnEarlyWriteFallDue();
    return reconcile.apply(this, args);
  });

  await f.runtime.files.reconcile();

  expect(await f.read('a-note.md')).toBe('# Note\n');
});

test('a save to a page that the pass has not read yet reaches the file once it has', async () => {
  const f = await openFolder(FOLDER_IN_THE_MIDDLE);
  const text = '# Note\n\nSaved by an agent.\n';
  let saving: ReturnType<typeof agentSaves> | undefined;
  let whenItsFolderIsReached: string | undefined;
  onceTheWalkReaches(f, {
    m: () => {
      saving = agentSaves(f, 'z/note.md', text);
    },
    z: () => {
      whenItsFolderIsReached = readFileSync(join(f.folder, 'z/note.md'), 'utf8');
    },
  });

  await f.runtime.files.reconcile();

  expect(whenItsFolderIsReached).toBe('# Note\n');
  expect(await saving).toMatchObject({ ...SAVED_IN_FULL, fileWhenAnswered: text });
});

test('an attachment that comes in while another file is held back starts no second pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  await writeFile(join(f.folder, 'held.md'), '# Held\n');
  linkSync(join(f.folder, 'held.md'), join(f.folder, '..', 'its-other-name.md'));
  await writeFile(join(f.folder, 'picture.png'), 'picture');
  const asked = vi.spyOn(f.runtime.files, 'requestProjection').mockImplementation(() => {});

  const pass = await f.runtime.files.reconcile();

  expect(pass.heldNames).toMatchObject([{ relPath: 'held.md' }]);
  expect(asked).not.toHaveBeenCalled();
});

test.each([
  { change: 'edited', at: 'a-note.md', text: '# Note\n\nEdited outside.\n' },
  {
    change: 'moved and edited',
    move: ['a-note.md', 'a-moved.md'],
    at: 'a-moved.md',
    text: '# Note\n\nEdited outside.\n',
  },
] as const)(
  'taking in a page $change outside does not start a mid-pass save back to the folder',
  async (row) => {
    const f = await openFolder({ 'a-note.md': '# Note\n' });
    const writes = earlyWrites();
    if (row.move !== undefined)
      await rename(join(f.folder, row.move[0]), join(f.folder, row.move[1]));
    await writeFile(join(f.folder, row.at), row.text);
    const taken: unknown[] = [];

    const seen = await noteWhileNewFilesComeIn(f, row.at, async () => {
      taken.push(await f.head(storedDocumentPath(row.at)));
    });

    expect(taken).toMatchObject([{ ok: true, content: row.text }]);
    expect(seen['new-3.md']).toBe(row.text);
    expect(writes()).toBe(0);
    expect(f.errors).toEqual([]);
  },
);

test('an app edit still waiting when its page is moved outside reaches the new file during the pass', async () => {
  const f = await openFolder({ 'a-note.md': '# Note\n' });
  const typed = '# Note\n\nTyped in the app.\n';
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(storedDocumentPath('a-note.md'), typed);
  await rename(join(f.folder, 'a-note.md'), join(f.folder, 'a-moved.md'));

  const seen = await noteWhileNewFilesComeIn(f, 'a-moved.md', async () => undefined);

  expect(seen['new-3.md']).toBe(typed);
  expect(f.errors).toEqual([]);
});

test('an app edit to a page the pass found moved reaches its file during the pass', async () => {
  const f = await openFolder({ 'a-note.md': '# Note\n' });
  const typed = '# Note\n\nTyped in the app.\n';
  await rename(join(f.folder, 'a-note.md'), join(f.folder, 'a-moved.md'));

  const seen = await noteWhileNewFilesComeIn(f, 'a-moved.md', () =>
    f.writeThroughApp(storedDocumentPath('a-moved.md'), typed),
  );

  expect(seen['new-3.md']).toBe(typed);
  expect(f.errors).toEqual([]);
});

test('an older copy put back into a page that was moved before is replaced during the pass', async () => {
  const f = await openFolder({ 'a-note.md': '# Note\n' });
  const typed = '# Note\n\nTyped in the app.\n';
  await f.writeThroughApp(storedDocumentPath('a-note.md'), typed);
  await f.runtime.files.project();
  await rename(join(f.folder, 'a-note.md'), join(f.folder, 'a-moved.md'));
  await f.runtime.files.reconcile();
  await writeFile(join(f.folder, 'a-moved.md'), '# Note\n');

  const seen = await noteWhileNewFilesComeIn(f, 'a-moved.md', async () => undefined);

  expect(seen).toEqual({ 'new-1.md': '# Note\n', 'new-2.md': typed, 'new-3.md': typed });
  expect(f.errors).toEqual([]);
});

test('an app edit after intake of the same page still reaches disk during the pass', async () => {
  const f = await openFolder({ 'a-note.md': '# Note\n' });
  const outside = '# Note\n\nEdited outside.\n';
  const both = `${outside}\nTyped in the app.\n`;
  await writeFile(join(f.folder, 'a-note.md'), outside);

  const seen = await noteWhileNewFilesComeIn(f, 'a-note.md', () =>
    f.writeThroughApp(storedDocumentPath('a-note.md'), both),
  );

  expect(seen['new-2.md']).toBe(both);
});

describe.each([
  ['already looked at', 'a-note.md'],
  ['not looked at yet', 'z-note.md'],
])('a page the pass has %s while it takes in new files', (_, note) => {
  test('has an edit made in the app in its file before the pass reaches the next new file', async () => {
    const f = await openFolder({ [note]: '# Note\n' });

    const seen = await noteWhileNewFilesComeIn(f, note, () =>
      f.writeThroughApp(storedDocumentPath(note), '# Note\n\nTyped in the app.\n'),
    );

    expect(seen).toEqual({
      'new-1.md': '# Note\n',
      'new-2.md': '# Note\n\nTyped in the app.\n',
      'new-3.md': '# Note\n\nTyped in the app.\n',
    });
    await f.runtime.files.reconcile();
    expect(await f.read(note)).toBe('# Note\n\nTyped in the app.\n');
    expect(await f.head(storedDocumentPath(note))).toMatchObject({
      ok: true,
      content: '# Note\n\nTyped in the app.\n',
    });
    expect(f.errors).toEqual([]);
  });

  test('keeps an edit made outside the app since the walk, and gets both once the pass has taken it in', async () => {
    const f = await openFolder({ [note]: '# Note\n\nFirst.\n\nLast.\n' });
    const outside = '# Note\n\nFirst, edited outside.\n\nLast.\n';

    const seen = await noteWhileNewFilesComeIn(f, note, async () => {
      await writeFile(join(f.folder, note), outside);
      await f.writeThroughApp(
        storedDocumentPath(note),
        '# Note\n\nFirst.\n\nLast, typed in the app.\n',
      );
    });

    expect(seen).toEqual({ 'new-1.md': outside, 'new-2.md': outside, 'new-3.md': outside });
    await f.runtime.files.reconcile();
    expect(await f.read(note)).toBe(
      '# Note\n\nFirst, edited outside.\n\nLast, typed in the app.\n',
    );
    expect(f.errors).toEqual([]);
  });
});

test('one pass brings together an outside edit it has read and an app edit made before it takes that page in', async () => {
  const f = await openFolder({ 'z-note.md': '# Note\n\nFirst.\n\nLast.\n' });
  await writeFile(join(f.folder, 'z-note.md'), '# Note\n\nFirst, edited outside.\n\nLast.\n');

  await noteWhileNewFilesComeIn(f, 'z-note.md', () =>
    f.writeThroughApp(
      storedDocumentPath('z-note.md'),
      '# Note\n\nFirst.\n\nLast, typed in the app.\n',
    ),
  );

  expect(await f.read('z-note.md')).toBe(
    '# Note\n\nFirst, edited outside.\n\nLast, typed in the app.\n',
  );
  expect(f.errors).toEqual([]);
});

test('an app edit brought together with an outside one is in its file before the pass has taken in the new files', async () => {
  const f = await openFolder({
    'a-note.md': '# Note\n\nFirst.\n\nLast.\n',
    'b/inner/b.md': '# B\n',
  });
  const outside = '# Note\n\nFirst, edited outside.\n\nLast.\n';
  const both = '# Note\n\nFirst, edited outside.\n\nLast, typed in the app.\n';
  await writeFile(join(f.folder, 'a-note.md'), outside);
  await f.writeThroughApp(
    storedDocumentPath('a-note.md'),
    '# Note\n\nFirst.\n\nLast, typed in the app.\n',
  );
  onceTheWalkReaches(f, { 'b/inner': f.letAnEarlyWriteFallDue });

  const seen = await noteWhileNewFilesComeIn(f, 'a-note.md', async () => undefined);

  expect(seen).toEqual({ 'new-1.md': outside, 'new-2.md': both, 'new-3.md': both });
  expect(await f.read('a-note.md')).toBe(both);
  expect(f.errors).toEqual([]);
});

test('an edit made after the pass read the page stays, also when Git just moved and an older copy would be a real change', async () => {
  const f = await openFolder({ 'z-note.md': '# Note\n' });
  commitAll(f.folder);
  await f.runtime.files.reconcile();
  await writeFile(join(f.folder, 'z-note.md'), '# Note\n');
  commitAll(f.folder);

  const seen = await noteWhileNewFilesComeIn(f, 'z-note.md', () =>
    f.writeThroughApp(storedDocumentPath('z-note.md'), '# Note\n\nTyped in the app.\n'),
  );

  expect(seen['new-3.md']).toBe('# Note\n\nTyped in the app.\n');
  expect(await f.read('z-note.md')).toBe('# Note\n\nTyped in the app.\n');
  expect(await f.head(storedDocumentPath('z-note.md'))).toMatchObject({
    ok: true,
    content: '# Note\n\nTyped in the app.\n',
  });
  expect(f.errors).toEqual([]);
});

test('a page held by an outside edit is released and written by the pass that finds that edit undone', async () => {
  const f = await openFolder({ 'a-note.md': '# Note\n', 'b.md': '# B\n' });
  const drain = LocalProjector.prototype.drain;
  vi.spyOn(LocalProjector.prototype, 'drain').mockImplementation(async function (
    this: LocalProjector,
    options,
  ) {
    const drained = await drain.call(this, options);
    if (drained.conflicts.length > 0 && f.passes.length === passesAtStart)
      writeFileSync(join(f.folder, 'a-note.md'), '# Note\n');
    return drained;
  });
  const passesAtStart = f.passes.length;

  await noteWhileNewFilesComeIn(f, 'a-note.md', async () => {
    await writeFile(join(f.folder, 'a-note.md'), '# Edited outside\n');
    await f.writeThroughApp(storedDocumentPath('a-note.md'), '# Note\n\nTyped in the app.\n');
  });
  await f.runtime.files.project();

  const [held, released] = f.passes.slice(passesAtStart);
  expect(held?.projection.conflicts).toHaveLength(1);
  expect(released?.projection.conflicts).toEqual([]);
  expect(await f.read('a-note.md')).toBe('# Note\n\nTyped in the app.\n');
  expect(f.errors).toEqual([]);
});

test('a save missing its file after the walk is retried without a watcher event', async () => {
  const f = await openFolder({ 'a/entry.md': '# Note\n', 'z/other.md': '# Other\n' });
  const path = storedDocumentPath('a/entry.md');
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(path, '# Edited\n');
  onceTheWalkReaches(f, {
    z: () => renameSync(join(f.folder, path), join(f.folder, 'a/moved.md')),
  });

  const pass = await f.runtime.files.reconcile();
  expect(pass.projection.unconfirmedMissing).toEqual([
    f.runtime.storage.docRegistry.idForPath(path),
  ]);
  expect(await f.read('a/moved.md')).toBe('# Note\n');

  f.clock.advance(1_000);
  await f.runtime.files.forgetDisplacedVersionsForTest(path);
  expect(await f.read('a/moved.md')).toBe('# Edited\n');
  expect(existsSync(join(f.folder, path))).toBe(false);
});

test('an agent learns that Git interrupted the search for a missing file', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'z/other.md': '# Other\n' });
  commitAll(f.folder);
  await f.runtime.files.reconcile();
  f.holdSavesOutsideAPass();
  const path = storedDocumentPath('note.md');
  await f.writeThroughApp(path, '# Edited\n');
  await rm(join(f.folder, path));
  onceTheWalkReaches(f, {
    z: () => writeFileSync(join(f.folder, '.git', 'index.lock'), ''),
  });

  expect(
    await f.runtime.files.settleAfterAgentWrite(path, { intake: true, budgetMs: 30_000 }),
  ).toEqual({ saved: false, reason: 'fenced' });
  expect(existsSync(join(f.folder, path))).toBe(false);
});

test('a refresh reports that its selected file disappeared before the edit could be saved', async () => {
  const f = await openFolder({ 'note.md': '# Note\n\nFirst.\n\nLast.\n' });
  const path = storedDocumentPath('note.md');
  f.holdSavesOutsideAPass();
  await writeFile(join(f.folder, path), '# Note\n\nFirst, outside.\n\nLast.\n');
  const drain = LocalProjector.prototype.drain;
  vi.spyOn(LocalProjector.prototype, 'drain').mockImplementationOnce(async function (
    this: LocalProjector,
    options,
  ) {
    await f.writeThroughApp(path, '# Note\n\nFirst, outside.\n\nLast, typed.\n');
    await rm(join(f.folder, path));
    return drain.call(this, options);
  });

  await expect(f.runtime.files.recheckDocuments([path])).rejects.toThrow('note.md');
  expect(existsSync(join(f.folder, path))).toBe(false);
});

test('a page moved to another folder right after a pass wrote an edit into it keeps its identity', async () => {
  const f = await openFolder({
    'a-note.md': '# Note\n',
    'b/inner/b.md': '# B\n',
    'z-folder/last/z.md': '# Z\n',
  });
  const { docRegistry } = f.runtime.storage;
  const id = docRegistry.idForPath(storedDocumentPath('a-note.md'));
  expect(id).toBeDefined();
  let whenMoved: string | undefined;
  onceTheWalkReaches(f, {
    'b/inner': f.letAnEarlyWriteFallDue,
    'z-folder/last': () => {
      whenMoved = readFileSync(join(f.folder, 'a-note.md'), 'utf8');
      renameSync(join(f.folder, 'a-note.md'), join(f.folder, 'z-folder/last/a-note.md'));
    },
  });
  await f.writeThroughApp(storedDocumentPath('a-note.md'), '# Note\n\nTyped in the app.\n');

  await f.runtime.files.reconcile();
  await f.runtime.files.reconcile();

  expect(whenMoved).toBe('# Note\n\nTyped in the app.\n');
  expect(docRegistry.idForPath(storedDocumentPath('z-folder/last/a-note.md'))).toBe(id);
  expect(docRegistry.idForPath(storedDocumentPath('a-note.md'))).toBeUndefined();
  expect(await f.read('z-folder/last/a-note.md')).toBe('# Note\n\nTyped in the app.\n');
  expect(f.errors).toEqual([]);
});

test('a page renamed before Git pauses file sync asks for no projection until Git is done', async () => {
  const f = await openFolder({ 'a-note.md': '# Note\n' });
  commitAll(f.folder);
  await f.runtime.files.reconcile();
  const asked = vi.spyOn(f.runtime.files, 'requestProjection').mockImplementation(() => {});
  await f.runtime.storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('a-note.md'),
    to: storedDocumentPath('b-note.md'),
    attribution,
  });
  await writeFile(join(f.folder, '.git/MERGE_HEAD'), `${'0'.repeat(40)}\n`);
  asked.mockClear();

  const pass = await f.runtime.files.reconcile();

  expect(pass.fenced).toBeDefined();
  expect(asked).not.toHaveBeenCalled();
});

test('an open page has the text that Git pulled before the pass walks the rest of the folder', async () => {
  const note = '# Note\n\nPulled.\n';
  const f = await folderBeforeAPull(
    { 'm/page.md': '# Page\n', 'z/note.md': '# Note\n' },
    async (folder) => {
      await writeFile(join(folder, 'm/page.md'), '# Page\n\nPulled.\n');
      await writeFile(join(folder, 'z/note.md'), note);
    },
    ['z/note.md'],
  );
  let whenTheWalkStarts: ReturnType<typeof f.head> | undefined;
  f.pull();
  onceTheWalkReaches(f, {
    m: () => {
      whenTheWalkStarts = f.head(storedDocumentPath('z/note.md'));
    },
  });

  const pass = await f.runtime.files.reconcile();

  expect(await whenTheWalkStarts).toMatchObject({ content: note });
  expect(pass.accepted).toBe(2);
  expect(await f.head(storedDocumentPath('m/page.md'))).toMatchObject({
    content: '# Page\n\nPulled.\n',
  });
  expect(f.errors).toEqual([]);
});

test('an open page whose file is the moved file of another page waits until the pass knows the whole folder', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'other.md': '# Other\n', 'm/page.md': '' }, [
    'note.md',
  ]);
  let whenTheWalkStarts: ReturnType<typeof f.head> | undefined;
  await rename(join(f.folder, 'other.md'), join(f.folder, 'note.md'));
  onceTheWalkReaches(f, {
    m: () => {
      whenTheWalkStarts = f.head(storedDocumentPath('note.md'));
    },
  });

  await f.runtime.files.reconcile();

  expect(await whenTheWalkStarts).toMatchObject({ content: '# Note\n' });
  expect(await f.head(storedDocumentPath('note.md'))).toMatchObject({ content: '# Other\n' });
  expect(f.runtime.storage.docRegistry.idForPath(storedDocumentPath('other.md'))).toBeUndefined();
});

test('a page that the pass wrote and another program then moved and broke gets its recovery copy in the same pass', async () => {
  const f = await openFolder(FOLDER_IN_THE_MIDDLE);
  const { drain } = LocalProjector.prototype;
  let isMoved = false;
  vi.spyOn(LocalProjector.prototype, 'drain').mockImplementation(async function (
    this: LocalProjector,
    options,
  ) {
    const drained = await drain.call(this, options);
    if (options?.scope === 'pages' && drained.settled > 0 && !isMoved) {
      isMoved = true;
      await writeFile(join(f.folder, 'a-note.md'), Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]));
      await rename(join(f.folder, 'a-note.md'), join(f.folder, 'z/moved.md'));
    }
    return drained;
  });
  const { recoverOwnedPublications } = LocalProjector.prototype;
  vi.spyOn(LocalProjector.prototype, 'recoverOwnedPublications').mockImplementationOnce(
    async function (this: LocalProjector, options) {
      await f.writeThroughApp(storedDocumentPath('a-note.md'), '# Note\n\nSaved.\n');
      return recoverOwnedPublications.call(this, options);
    },
  );
  onceTheWalkReaches(
    f,
    Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`m/folder-${i}`, f.letAnEarlyWriteFallDue]),
    ),
  );

  await f.runtime.files.reconcile();

  expect(isMoved).toBe(true);
  const { rows } = await f.runtime.project.db.query(
    "SELECT rel_path FROM recovery_version WHERE reason = 'invalid-utf8'",
  );
  expect(rows).toEqual([{ rel_path: 'z/moved.md' }]);
});

test.each([
  { page: 'closed', open: [] },
  { page: 'open', open: ['a.md'] },
])(
  'broken text that was moved away from under a page gets its recovery copy when the page is $page',
  async ({ open }) => {
    const text = '# A\n\nFirst.\n\nLast.\n';
    const f = await openFolder({ 'a.md': text, 'm.md': '# M\n', 'n.md': '# N\n' }, open);
    f.holdSavesOutsideAPass();
    await f.writeThroughApp(storedDocumentPath('a.md'), text.replace('Last', 'Last, typed'));
    await writeFile(join(f.folder, 'a.md'), Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]));
    await rename(join(f.folder, 'a.md'), join(f.folder, 'z.md'));
    await writeFile(join(f.folder, 'a.md'), text.replace('First', 'First, outside'));

    await f.runtime.files.reconcile();

    const { rows } = await f.runtime.project.db.query(
      "SELECT rel_path FROM recovery_version WHERE reason = 'invalid-utf8'",
    );
    expect(rows).toEqual([{ rel_path: 'z.md' }]);
    expect(await f.head(storedDocumentPath('a.md'))).toMatchObject({
      content: '# A\n\nFirst, outside.\n\nLast, typed.\n',
    });
  },
);

test.for<{ pull: string; change: (folder: string) => Promise<void>; typed?: string }>([
  {
    pull: 'edits it',
    change: (folder) => writeFile(join(folder, 'note.md'), '# Note\n\nFirst, pulled.\n\nLast.\n'),
  },
  {
    pull: 'edits it beside an edit in the app',
    change: (folder) => writeFile(join(folder, 'note.md'), '# Note\n\nFirst, pulled.\n\nLast.\n'),
    typed: '# Note\n\nFirst.\n\nLast, typed.\n',
  },
  {
    pull: 'edits a paragraph that the app changed too',
    change: (folder) => writeFile(join(folder, 'note.md'), '# Note\n\nFirst, pulled.\n\nLast.\n'),
    typed: '# Note\n\nFirst, typed.\n\nLast.\n',
  },
  { pull: 'deletes it', change: (folder) => rm(join(folder, 'note.md')) },
  {
    pull: 'renames it',
    change: (folder) => rename(join(folder, 'note.md'), join(folder, 'renamed.md')),
  },
  {
    pull: 'puts another page in its place',
    change: async (folder) => {
      await rm(join(folder, 'note.md'));
      await rename(join(folder, 'other.md'), join(folder, 'note.md'));
    },
  },
  {
    pull: 'leaves it alone',
    change: (folder) => writeFile(join(folder, 'other.md'), '# Other\n\nPulled.\n'),
  },
])('a pull that $pull ends the same whether the page is open or not', async ({ change, typed }) => {
  const ends = [];
  for (const onScreen of [[], ['note.md']]) {
    const f = await folderBeforeAPull(
      { 'note.md': '# Note\n\nFirst.\n\nLast.\n', 'other.md': '# Other\n' },
      change,
      onScreen,
    );
    const { docRegistry } = f.runtime.storage;
    const names = ['note.md', 'other.md', 'renamed.md'].map(storedDocumentPath);
    const idsBefore = names.map((name) => docRegistry.idForPath(name));
    f.holdSavesOutsideAPass();
    if (typed !== undefined) await f.writeThroughApp(storedDocumentPath('note.md'), typed);
    f.pull();

    await f.runtime.files.reconcile();
    await f.runtime.files.reconcile();

    ends.push({
      pages: await Promise.all(
        names.map(async (name) => {
          const head = await f.head(name);
          return {
            name,
            was: idsBefore.indexOf(docRegistry.idForPath(name)),
            text: head.ok ? head.content : undefined,
            file: existsSync(join(f.folder, name)) ? await f.read(name) : undefined,
          };
        }),
      ),
      conflicts: (
        await f.runtime.project.db.query(
          'SELECT reason FROM conflict_record WHERE resolved_at IS NULL ORDER BY reason',
        )
      ).rows,
      errors: f.errors,
    });
    await f.close();
  }

  expect(ends[1]).toEqual(ends[0]);
});

test('an open page takes in nothing from a merge in a nested repository that the pass only finds on its walk', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'sub/a.md': '# A\n' }, ['sub/a.md']);
  commitAll(join(f.folder, 'sub'));
  await writeFile(join(f.folder, 'sub/.git/MERGE_HEAD'), `${'0'.repeat(40)}\n`);
  await writeFile(join(f.folder, 'sub/a.md'), '# A\n\nHalf merged.\n');

  const pass = await f.runtime.files.reconcile();

  expect(pass.fenced).toBeDefined();
  expect(await f.head(storedDocumentPath('sub/a.md'))).toMatchObject({ content: '# A\n' });
});

test('an edit waits while Git merges in a nested repository that the pass only finds on its walk', async () => {
  const f = await openFolder({ 'sub/a.md': '# A\n', 'sub/b/inner/b.md': '# B\n' });
  onceTheWalkReaches(f, { 'sub/b/inner': f.letAnEarlyWriteFallDue });
  commitAll(join(f.folder, 'sub'));
  await writeFile(join(f.folder, 'sub/.git/MERGE_HEAD'), `${'0'.repeat(40)}\n`);
  await f.writeThroughApp(storedDocumentPath('sub/a.md'), '# A\n\nTyped in the app.\n');

  const early = earlyWrites();
  const pass = await f.runtime.files.reconcile();

  expect(pass.fenced).toBeDefined();
  expect(early()).toBe(1);
  expect(await f.read('sub/a.md')).toBe('# A\n');
  expect(f.errors).toEqual([]);
});

test('edits waiting when a pass starts are written together, before the pass has walked the rest of the folder', async () => {
  const waiting = ['a-1.md', 'a-2.md', 'a-3.md', 'a-4.md'];
  const f = await openFolder({
    ...Object.fromEntries(waiting.map((relPath) => [relPath, '# Note\n'])),
    'b/inner/b.md': '# B\n',
    'z-folder/last/z.md': '# Z\n',
  });
  let whenLastFolderIsReached: readonly string[] = [];
  onceTheWalkReaches(f, {
    'b/inner': f.letAnEarlyWriteFallDue,
    'z-folder/last': () => {
      whenLastFolderIsReached = waiting.map((relPath) =>
        readFileSync(join(f.folder, relPath), 'utf8'),
      );
    },
  });
  f.holdSavesOutsideAPass();
  for (const relPath of waiting)
    await f.writeThroughApp(storedDocumentPath(relPath), `# Note\n\nTyped in ${relPath}.\n`);
  const early = earlyWrites();

  await f.runtime.files.reconcile();

  expect(whenLastFolderIsReached).toEqual(
    waiting.map((relPath) => `# Note\n\nTyped in ${relPath}.\n`),
  );
  expect(early()).toBe(1);
  expect(f.errors).toEqual([]);
});

for (const { file, skip, close, reopen } of UNREADABLE_FILES)
  test.skipIf(skip)(
    `an edited page whose file ${file} waits while the pass goes on, and is written once it can`,
    async () => {
      const f = await openFolder({ 'a-note.md': '# Note\n' });
      const passesAtStart = f.passes.length;

      const seen = await noteWhileNewFilesComeIn(f, 'new-1.md', async () => {
        await f.writeThroughApp(storedDocumentPath('a-note.md'), '# Note\n\nTyped in the app.\n');
        close(join(f.folder, 'a-note.md'));
      });

      expect(Object.keys(seen)).toEqual(['new-1.md', 'new-2.md', 'new-3.md']);
      expect(f.passes[passesAtStart]?.projection.failedPublications).toEqual([
        expect.objectContaining({ relPath: 'a-note.md' }),
      ]);
      reopen(join(f.folder, 'a-note.md'));
      await f.runtime.files.reconcile();
      expect(await f.read('a-note.md')).toBe('# Note\n\nTyped in the app.\n');
      expect(f.errors).toEqual([]);
    },
  );

test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
  'an edited page in a folder that takes no writes is tried once while new files come in, not at every early write',
  async () => {
    const f = await openFolder({ 'locked/a-note.md': '# Note\n' });
    const locked = join(f.folder, 'locked');
    onTestFinished(() => chmod(locked, 0o755));
    f.holdSavesOutsideAPass();
    await f.writeThroughApp(
      storedDocumentPath('locked/a-note.md'),
      '# Note\n\nTyped in the app.\n',
    );
    await chmod(locked, 0o555);
    const drain = vi.spyOn(LocalProjector.prototype, 'drain');

    const edit = '# First file edited in the app.\n';
    const seen = await noteWhileNewFilesComeIn(
      f,
      'new-1.md',
      () => f.writeThroughApp(storedDocumentPath('new-1.md'), edit),
      'new-2.md',
    );
    expect(seen['new-3.md']).toBe(edit);
    const passes = await Promise.all(drain.mock.settledResults.map(({ value }) => value));

    expect(drain.mock.calls.slice(0, 3).map(([options]) => options?.scope)).toEqual([
      'pages',
      'pages',
      undefined,
    ]);
    expect(
      passes.slice(0, 3).map(({ failedPublications = [] }) => failedPublications.length),
    ).toEqual([1, 0, 1]);
    await chmod(locked, 0o755);
    await f.runtime.files.reconcile();
    expect(await f.read('locked/a-note.md')).toBe('# Note\n\nTyped in the app.\n');
    expect(f.errors).toEqual([]);
  },
);

test.each([
  {
    failure: 'one that only that moment explains',
    error: new Error('Publication file changed before being read'),
    beforeTheLastNewFile: '# Note\n\nTyped in the app.\n',
  },
  {
    failure: 'a full disk',
    error: Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }),
    beforeTheLastNewFile: '# Note\n',
  },
])(
  'a write that fails while new files come in leaves the pass going: $failure',
  async ({ error, beforeTheLastNewFile }) => {
    const f = await openFolder({ 'a-note.md': '# Note\n' });
    warnings.length = 0;

    const seen = await noteWhileNewFilesComeIn(f, 'a-note.md', async () => {
      await f.writeThroughApp(storedDocumentPath('a-note.md'), '# Note\n\nTyped in the app.\n');
      vi.spyOn(LocalProjector.prototype, 'drain').mockRejectedValueOnce(error);
    });

    expect(warnings).toEqual([expect.objectContaining({ outcome: 'mid-pass-projection-failed' })]);
    expect(seen).toMatchObject({ 'new-2.md': '# Note\n', 'new-3.md': beforeTheLastNewFile });
    expect(await f.read('a-note.md')).toBe('# Note\n\nTyped in the app.\n');
    expect(f.runtime.storage.docRegistry.idForPath(storedDocumentPath('new-3.md'))).toBeDefined();
    expect(f.errors).toEqual([]);
  },
);

test('a brain folder that an early write finds gone ends the pass and file sync, also once the folder is back', async () => {
  const f = await openFolder({ 'a-note.md': '# Note\n' });
  const away = `${f.folder}-away`;
  const drain = LocalProjector.prototype.drain;
  const folderGone = { name: 'BrainFolderGoneError', reason: 'missing' };

  await expect(
    noteWhileNewFilesComeIn(f, 'a-note.md', async () => {
      await f.writeThroughApp(storedDocumentPath('a-note.md'), '# Note\n\nTyped in the app.\n');
      vi.spyOn(LocalProjector.prototype, 'drain').mockImplementationOnce(async function (
        this: LocalProjector,
        options,
      ) {
        renameSync(f.folder, away);
        try {
          return await drain.call(this, options);
        } finally {
          renameSync(away, f.folder);
        }
      });
    }),
  ).rejects.toMatchObject(folderGone);

  await expect(f.runtime.files.reconcile()).rejects.toMatchObject(folderGone);
});

test('a projection that fails on its own falls back to the full file sync pass, which projects the page', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  const passesAtStart = f.passes.length;
  vi.spyOn(LocalProjector.prototype, 'drain').mockRejectedValueOnce(new Error('drain failed'));
  expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
    ok: true,
  });

  const pass = await f.runtime.files.project();

  expect(pass).toMatchObject({ conflicts: [], namespaceChanges: [] });
  expect(f.passes).toHaveLength(passesAtStart + 1);
  expect(await f.read('new.md')).toBe('# Typed in the app\n');
  expect(f.errors).toEqual([]);
});

test("a failed check of whether a watcher report was the host's own write runs the full pass that takes an outside edit in", async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  const passesAtStart = f.passes.length;
  await writeFile(join(f.folder, 'note.md'), '# Note\n\nEdited outside.\n');
  vi.spyOn(f.runtime.project.db, 'transaction').mockRejectedValueOnce(new Error('database busy'));
  warnings.length = 0;

  await f.deliver(['update', 'note.md']);
  await f.runtime.files.project();

  expect(warnings).toEqual([expect.objectContaining({ outcome: 'own-write-check-failed' })]);
  expect(f.passes.length).toBeGreaterThan(passesAtStart);
  expect(await f.head(storedDocumentPath('note.md'))).toMatchObject({
    ok: true,
    content: '# Note\n\nEdited outside.\n',
  });
  expect(f.errors).toEqual([]);
});

const PIC_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('images keep their disk dates on first open, addition and replacement', async () => {
  const f = await openFolder({ 'first.png': PIC_PNG, 'changed.png': PIC_PNG });
  const first = await stat(join(f.folder, 'first.png'), { bigint: true });
  const modified = new Date('2024-04-21T12:15:00Z');
  const future = new Date(Date.now() + 86_400_000);
  for (const name of ['added.png', 'changed.png', 'future.png']) {
    const path = join(f.folder, name);
    const date = name === 'future.png' ? future : modified;
    await writeFile(path, Buffer.concat([PIC_PNG, Buffer.from(name)]));
    await utimes(path, date, date);
  }

  await f.runtime.files.reconcile();

  const { db, projectId } = f.runtime.project;
  const { rows } = await new SqliteNamespaceRepository(db, projectId).listFiles({
    folder: null,
    recursive: false,
  });
  expect(Object.fromEntries(rows.map((row) => [row.path, row.updatedAt]))).toEqual({
    'first.png': Number(first.mtimeMs),
    'added.png': modified.getTime(),
    'changed.png': modified.getTime(),
    'future.png': Date.now(),
  });
  for (const row of rows) expect(row.createdAt).toBe(Date.now());
});

test('an outside edit that was merged into an unsaved page is kept in its file-intake row alone', async () => {
  const outside = '# Note\n\nFirst, outside.\n\nLast.\n';
  const merged = '# Note\n\nFirst, outside.\n\nLast, typed.\n';
  const f = await openFolder({ 'note.md': '# Note\n\nFirst.\n\nLast.\n' });
  const name = storedDocumentPath('note.md');
  f.holdSavesOutsideAPass();
  await f.writeThroughApp(name, '# Note\n\nFirst.\n\nLast, typed.\n');
  await writeFile(join(f.folder, 'note.md'), outside);

  await f.runtime.files.reconcile();
  await f.runtime.files.reconcile();

  expect(await f.read('note.md')).toBe(merged);
  expect(await textsInHistory(f, name)).not.toContain(outside);
  expect(await rowsKeeping(f, outside)).toEqual(['file-intake']);
});

test.each(['imported', 'edited outside'] as const)(
  'the first save over a file that was %s keeps the bytes the other program wrote',
  async (arrival) => {
    const written = '\uFEFF#   Note\r\n\r\n\r\n*  One.   \r\n';
    const f = await openFolder({ 'note.md': arrival === 'imported' ? written : '# Note\n' });
    if (arrival === 'edited outside') {
      await writeFile(join(f.folder, 'note.md'), written);
      await f.runtime.files.reconcile();
    }

    await f.writeThroughApp(storedDocumentPath('note.md'), '# Note\n\nTyped in the app.\n');
    await f.runtime.files.project();

    expect(await f.read('note.md')).toBe('# Note\n\nTyped in the app.\n');
    expect(await rowsKeeping(f, written)).toEqual([
      arrival === 'imported' ? 'initial-import' : 'file-intake',
    ]);
  },
);

test('an asset renamed in the app moves on disk when committed changes are projected, without a full file sync pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'pic.png': PIC_PNG });
  expect(f.runtime.storage.docRegistry.resolveAssetPath('pic.png')).toBeDefined();
  const passesAtStart = f.passes.length;

  expect(
    await f.runtime.storage.docRegistry.renameAssetRecord?.({
      fromPath: 'pic.png',
      toPath: 'moved.png',
      attribution,
    }),
  ).toMatchObject({ ok: true });
  await f.runtime.files.project();

  expect(await readFile(join(f.folder, 'moved.png'))).toEqual(PIC_PNG);
  expect(existsSync(join(f.folder, 'pic.png'))).toBe(false);
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

test('an asset deleted in the app leaves disk when committed changes are projected, without a full file sync pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'pic.png': PIC_PNG });
  expect(f.runtime.storage.docRegistry.resolveAssetPath('pic.png')).toBeDefined();
  const passesAtStart = f.passes.length;

  expect(
    await f.runtime.storage.docRegistry.deleteAssetRecord?.({ path: 'pic.png', attribution }),
  ).toMatchObject({ ok: true });
  await f.runtime.files.project();

  expect(existsSync(join(f.folder, 'pic.png'))).toBe(false);
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

test('an asset duplicated in the app is copied on disk when committed changes are projected, without a full file sync pass', async () => {
  const f = await openFolder({ 'note.md': '# Note\n', 'pic.png': PIC_PNG });
  const passesAtStart = f.passes.length;

  const duplicated = await f.runtime.storage.docRegistry.duplicateAssetRecord?.({
    path: 'pic.png',
    attribution,
  });
  if (duplicated?.ok !== true) throw new Error('pic.png was not duplicated');
  await f.runtime.files.project();

  expect(await readFile(join(f.folder, duplicated.path))).toEqual(PIC_PNG);
  expect(await readFile(join(f.folder, 'pic.png'))).toEqual(PIC_PNG);
  expect(f.passes).toHaveLength(passesAtStart);
  expect(f.errors).toEqual([]);
});

test('projecting a page create leaves an asset file no watcher event has reported to the full pass, which takes it in', async () => {
  const f = await openFolder({ 'note.md': '# Note\n' });
  await writeFile(join(f.folder, 'pic.png'), PIC_PNG);

  expect(await f.create(storedDocumentPath('new.md'), '# Typed in the app\n')).toMatchObject({
    ok: true,
  });
  await f.runtime.files.project();

  expect(await f.read('new.md')).toBe('# Typed in the app\n');
  expect(f.runtime.storage.docRegistry.resolveAssetPath('pic.png')).toBeUndefined();

  await f.runtime.files.reconcile();

  expect(f.runtime.storage.docRegistry.resolveAssetPath('pic.png')).toBeDefined();
  expect(f.errors).toEqual([]);
});
