import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { getLogger, LocalAssetStore, stageFileContent } from '@inkeep/openknowledge-server';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { latestNativeSubscriptionOn } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { diskBackedCatalogAssetStore } from './asset-store.ts';
import { LocalFileSync, type LocalFileSyncPass } from './file-sync.ts';
import { openLocalBrainRuntime } from './runtime.ts';
import {
  cannotDeny,
  dataless,
  downloads,
  inline,
  notFetchedByWindows,
  UNREADABLE_FILES,
} from './unreadable-files.test-helper.ts';

vi.mock('../../server/src/native-watcher.ts', async () => {
  const { nativeWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return nativeWatcherModule;
});

vi.mock('node:child_process', async (importOriginal) => {
  const child = await importOriginal<typeof import('node:child_process')>();
  const { Download, downloads } = await import('./unreadable-files.test-helper.ts');
  return {
    ...child,
    spawn: new Proxy(child.spawn, {
      apply(spawn, self, args) {
        if (args[0] !== '/bin/dd') return Reflect.apply(spawn, self, args);
        const download = new Download(args[2].stdio[0], args[2].signal);
        downloads.push(download);
        return download;
      },
    }),
  };
});

beforeEach(() => {
  downloads.length = 0;
});

vi.mock('node:fs', async (importOriginal) => {
  const { withSyncReadsOffTheDisk } = await import('./unreadable-files.test-helper.ts');
  return withSyncReadsOffTheDisk(await importOriginal<typeof import('node:fs')>());
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const { withFilesOffTheDisk } = await import('./unreadable-files.test-helper.ts');
  return withFilesOffTheDisk(await importOriginal<typeof import('node:fs/promises')>());
});

vi.mock('@inkeep/openknowledge-native-config', async (importOriginal) => {
  const { dataless } = await import('./unreadable-files.test-helper.ts');
  return {
    ...(await importOriginal<typeof import('@inkeep/openknowledge-native-config')>()),
    isDatalessFile: (path: string) => dataless.has(path),
  };
});

const page = storedDocumentPath;
const attribution = { actor: 'user', session: 'editor', summary: undefined };

async function emptyRoot() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-unreadable-')));
  const folder = join(root, 'content');
  await mkdir(folder);
  onTestFinished(async () => {
    if (process.platform !== 'win32') execFileSync('chmod', ['-R', 'u+rwX', folder]);
    await rm(root, { recursive: true, force: true });
  });
  return { root, folder };
}

function git(cwd: string, ...args: string[]): void {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  execFileSync('git', args, { cwd, env });
}

async function put(folder: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, relPath)), { recursive: true });
    await writeFile(join(folder, relPath), content);
  }
}

async function open({ root, folder }: { readonly root: string; readonly folder: string }) {
  const errors: unknown[] = [];
  let failedWrites: readonly DocumentPath[] | undefined;
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    gitSettleMs: 0,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onImportProgress: () => undefined,
    onError: (error) => errors.push(error),
    onFailedWrites: async (pages) => {
      failedWrites = [...pages.values()];
    },
  });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await runtime.close();
  };
  onTestFinished(close);
  const { collaborationPersistence, docRegistry } = runtime.storage;
  const { assets } = runtime;
  const shown = diskBackedCatalogAssetStore(
    new LocalAssetStore({ contentDir: folder, uploadStagingDir: join(root, 'staging') }),
    (sha256) => assets.pathsForSha256(sha256),
    (path) => assets.sha256OfOnlineFile(path),
    async () => true,
    assets,
  );
  const show = async (path: string) => {
    const found = await shown.get(path);
    if (!found.ok) return { refused: found.reason };
    return new Response(found.stream).text().catch((err: Error) => ({ failed: err.message }));
  };
  return {
    folder,
    errors,
    close,
    failedWrites: () => failedWrites,
    pass: (): Promise<LocalFileSyncPass> => runtime.files.reconcile(),
    refresh: (name: DocumentPath) => runtime.files.recheckDocuments([name]),
    project: (): Promise<LocalFileSyncPass> => runtime.files.project(),
    unsettled: () => runtime.files.unsettledReason(),
    betweenPasses: (change: () => Promise<void>) => runtime.files.withFilesSettled(change),
    settle: (name: DocumentPath) =>
      runtime.files.settleAfterAgentWrite(name, { intake: true, budgetMs: 10_000 }),
    id: (name: DocumentPath) => docRegistry.idForPath(name),
    asset: (name: string) => docRegistry.resolveAssetPath(name),
    pending: () => new Set([...runtime.files.arrivingFiles(), ...assets.pendingAssetPaths()]),
    renameAsset: (fromPath: string, toPath: string) =>
      docRegistry.renameAssetRecord({ fromPath, toPath, attribution }),
    copyAsset: (path: string) => docRegistry.duplicateAssetRecord({ path, attribution }),
    deleteAsset: (path: string) =>
      runtime.byteJournal.deleteAsset(path, docRegistry.resolveAssetPath(path)?.assetId ?? '', () =>
        docRegistry.deleteAssetRecord({ path, attribution }),
      ),
    nameRefusal: (path: string) => docRegistry.onlineFileRefusal?.(path),
    assetsWith: (sha256: string) => assets.pathsForSha256(sha256),
    show,
    folders: () => docRegistry.folderGraph().map(({ path }) => path),
    deleteFolder: (path: string) => docRegistry.delete({ scope: 'subtree', path, attribution }),
    renameFolder: (from: string, to: string) =>
      docRegistry.runExecCommit(
        async (plan) => {
          if (!plan.ok) throw new Error(`The rename of ${from} was refused: ${plan.reason}`);
          await runtime.storage.transactCanonical((tx) => plan.sql(tx as never));
          plan.settle();
        },
        {
          origin: 'exec',
          deletedDocs: [],
          deletedFolders: [],
          renamedDocs: [],
          renamedFolders: [{ from, to }],
          createdFolders: [],
          createdDocs: [],
          createdAssets: [],
          attribution,
        },
      ),
    create: (name: DocumentPath, content: string) =>
      docRegistry.createSeeded(name, attribution, stageFileContent(undefined, content)),
    disk: (relPath: string) => readFile(join(folder, relPath), 'utf8'),
    async text(name: DocumentPath): Promise<string | undefined> {
      const head = await collaborationPersistence.readStoredHead(name);
      return head.ok ? head.content : undefined;
    },
    async type(documentName: DocumentPath, content: string): Promise<void> {
      const document = new Y.Doc();
      type LoadPayload = Parameters<
        NonNullable<typeof collaborationPersistence.extension.onLoadDocument>
      >[0];
      await collaborationPersistence.extension.onLoadDocument?.({
        document,
        documentName,
      } as unknown as LoadPayload);
      try {
        await collaborationPersistence.captureAgentWrite?.({
          document,
          origin: { source: 'agent', agentId: 'unreadable' },
          documentName,
          attribution: { actor: 'agent-unreadable', session: 'test', summary: undefined },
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

test.each(
  [
    { ...UNREADABLE_FILES[0], failed: ['hers.md'] },
    { ...notFetchedByWindows, failed: [] },
  ].filter(({ skip }) => !skip),
)('an edit to a page whose file $file counts as a failed write: $failed', async (row) => {
  const box = await emptyRoot();
  await put(box.folder, { 'hers.md': '# Hers\n' });
  const brain = await open(box);
  await brain.pass();
  row.close(join(box.folder, 'hers.md'));
  await brain.type(page('hers.md'), '# Hers\n\nTyped.\n');
  const pass = await brain.pass();

  expect(pass.heldNames).toContainEqual(
    expect.objectContaining({ relPath: 'hers.md', hazard: 'unreadable', code: row.code }),
  );
  expect(brain.failedWrites()).toEqual(row.failed);
  row.reopen(join(box.folder, 'hers.md'));
  await brain.pass();
  expect(brain.failedWrites()).toEqual([]);
  expect(await brain.disk('hers.md')).toBe('# Hers\n\nTyped.\n');
});

interface Cause {
  readonly name: string;
  readonly code: string;
  readonly relPath: string;
  readonly place: (folder: string) => Promise<void>;
  readonly skip?: boolean;
}

const CAUSES: readonly Cause[] = [
  {
    name: 'a folder nobody may open',
    relPath: 'Hers',
    code: 'EACCES',
    skip: cannotDeny,
    place: async (folder) => {
      await put(folder, { 'Hers/in.md': '# In\n' });
      await chmod(join(folder, 'Hers'), 0o000);
    },
  },
  {
    name: 'a folder whose names may be seen but not opened',
    relPath: 'Seen',
    code: 'EACCES',
    skip: cannotDeny,
    place: async (folder) => {
      await put(folder, { 'Seen/in.md': '# In\n' });
      await chmod(join(folder, 'Seen'), 0o444);
    },
  },
  ...UNREADABLE_FILES.map(({ file, code, skip, close }) => ({
    name: `a note ${file}`,
    relPath: 'hers.md',
    code,
    skip,
    place: async (folder: string) => {
      await put(folder, { 'hers.md': '# Hers\n' });
      close(join(folder, 'hers.md'));
    },
  })),
  {
    name: 'two notes with names in an old encoding',
    relPath: 'caf\uFFFD.md',
    code: 'EILSEQ',
    skip: process.platform !== 'linux',
    place: async (folder) => {
      for (const name of ['caf\xe8.md', 'caf\xe9.md'])
        await writeFile(
          Buffer.concat([Buffer.from(`${folder}/`), Buffer.from(name, 'latin1')]),
          '# Old\n',
        );
    },
  },
  {
    name: 'a folder with a name in an old encoding',
    relPath: 'caf\uFFFD',
    code: 'EILSEQ',
    skip: process.platform !== 'linux',
    place: async (folder) => {
      await mkdir(Buffer.concat([Buffer.from(`${folder}/`), Buffer.from('caf\xe9', 'latin1')]));
    },
  },
  {
    name: 'a named pipe with the name of a note',
    relPath: 'pipe.md',
    code: 'file-type',
    skip: process.platform === 'win32',
    place: async (folder) => {
      execFileSync('mkfifo', [join(folder, 'pipe.md')]);
    },
  },
];

function passedOver(warn: { mock: { calls: unknown[][] } }): unknown {
  return warn.mock.calls
    .map(
      ([fields]) =>
        fields as { heldUnreadable?: unknown; outcome?: unknown; paths?: readonly string[] },
    )
    .flatMap(({ outcome, heldUnreadable, paths = [] }) => {
      if (outcome === 'held-names') return [heldUnreadable];
      if (outcome !== 'held-page-paths') return [];
      return [paths.map((relPath) => ({ relPath, code: 'file-type' }))];
    })
    .at(-1);
}

for (const { name, relPath, code, place, skip } of CAUSES)
  test.skipIf(skip)(
    `a folder with ${name} opens with every other page, saves to them, and the log names what was passed over`,
    async () => {
      const at = await emptyRoot();
      await put(at.folder, { 'a.md': '# A\n', 'z/z.md': '# Z\n' });
      await place(at.folder);
      const warn = vi.spyOn(getLogger('local-file-sync'), 'warn');
      onTestFinished(() => warn.mockRestore());

      const brain = await open(at);
      await brain.pass();
      expect(passedOver(warn)).toEqual([{ relPath, code }]);
      expect(await brain.text(page('z/z.md'))).toBe('# Z\n');

      await brain.type(page('a.md'), '# A\n\nTyped.\n');
      await put(at.folder, { 'late.md': '# Late\n' });
      await brain.pass();
      expect(await brain.disk('a.md')).toBe('# A\n\nTyped.\n');
      expect(await brain.text(page('late.md'))).toBe('# Late\n');
      expect(brain.errors).toEqual([]);
    },
  );

test('a folder whose .gitignore Windows cannot fetch stays shut until it can, so that nothing the file leaves out is taken in', async () => {
  const at = await emptyRoot();
  await put(at.folder, {
    '.gitignore': 'private/\n',
    'a.md': '# A\n',
    'private/diary.md': '# Diary\n',
  });
  notFetchedByWindows.close(join(at.folder, '.gitignore'));
  await expect(open(at)).rejects.toMatchObject({ code: notFetchedByWindows.code });

  notFetchedByWindows.reopen(join(at.folder, '.gitignore'));
  const brain = await open(at);
  await brain.pass();
  expect(await brain.text(page('a.md'))).toBe('# A\n');
  expect(brain.id(page('private/diary.md'))).toBeUndefined();
});

test('a folder with an ignore file spelled .GitIgnore further down stays shut too while Windows cannot fetch it', async () => {
  const at = await emptyRoot();
  await put(at.folder, { 'sub/.GitIgnore': 'private/\n', 'a.md': '# A\n' });
  notFetchedByWindows.close(join(at.folder, 'sub/.GitIgnore'));
  await expect(open(at)).rejects.toMatchObject({ code: notFetchedByWindows.code });

  notFetchedByWindows.reopen(join(at.folder, 'sub/.GitIgnore'));
  const brain = await open(at);
  expect(await brain.text(page('a.md'))).toBe('# A\n');
});

test.skipIf(cannotDeny)(
  'pages in a folder that can no longer be listed stay with what is typed into them, across a restart, and reach their files once it can',
  async () => {
    const at = await emptyRoot();
    await put(at.folder, { 'a.md': '# A\n', 'Hers/in.md': '# In\n', 'Hers/deep/d.md': '# D\n' });
    await mkdir(join(at.folder, 'Hers/empty'));
    let brain = await open(at);
    await brain.pass();
    const ids = [page('Hers/in.md'), page('Hers/deep/d.md')].map((name) => brain.id(name));
    const folders = brain.folders();
    expect(folders).toContain('Hers/empty');

    await chmod(join(at.folder, 'Hers'), 0o000);
    await brain.pass();
    await brain.type(page('Hers/in.md'), '# In\n\nTyped.\n');
    await brain.type(page('a.md'), '# A\n\nTyped.\n');
    await brain.project();
    await brain.close();
    brain = await open(at);
    await brain.pass();

    expect([page('Hers/in.md'), page('Hers/deep/d.md')].map((name) => brain.id(name))).toEqual(ids);
    expect(brain.folders()).toEqual(folders);
    expect(await brain.text(page('Hers/in.md'))).toBe('# In\n\nTyped.\n');
    expect(await brain.disk('a.md')).toBe('# A\n\nTyped.\n');

    await chmod(join(at.folder, 'Hers'), 0o755);
    await brain.pass();
    expect(await brain.disk('Hers/in.md')).toBe('# In\n\nTyped.\n');
    expect(await brain.disk('Hers/deep/d.md')).toBe('# D\n');
    expect([page('Hers/in.md'), page('Hers/deep/d.md')].map((name) => brain.id(name))).toEqual(ids);
    expect(brain.errors).toEqual([]);
  },
);

for (const { file, code, skip, close, reopen } of UNREADABLE_FILES) {
  test.skipIf(skip)(
    `a page whose file ${file} keeps what is typed into it, across a restart, never writes over the file, and takes in what was written there meanwhile once it can be read`,
    async () => {
      const at = await emptyRoot();
      await put(at.folder, { 'note.md': '# Note\n\nTop.\n\nMiddle.\n\nEnd.\n', 'a.md': '# A\n' });
      let brain = await open(at);
      await brain.pass();
      const note = brain.id(page('note.md'));
      const outside = '# Note\n\nTop.\n\nMiddle.\n\nEnd, written outside.\n';
      await brain.betweenPasses(async () => {
        await put(at.folder, { 'note.md': outside });
        close(join(at.folder, 'note.md'));
      });

      await brain.type(page('note.md'), '# Note\n\nTop, typed.\n\nMiddle.\n\nEnd.\n');
      expect(await brain.settle(page('note.md'))).toMatchObject({ saved: false });
      await brain.project();
      await brain.pass();
      expect(brain.errors).toEqual([]);
      await brain.close();
      brain = await open(at);
      await brain.pass();
      expect(await brain.text(page('note.md'))).toBe('# Note\n\nTop, typed.\n\nMiddle.\n\nEnd.\n');
      expect(await brain.text(page('a.md'))).toBe('# A\n');

      reopen(join(at.folder, 'note.md'));
      expect(readFileSync(join(at.folder, 'note.md'), 'utf8')).toBe(outside);
      await brain.pass();
      await brain.pass();
      expect(await brain.disk('note.md')).toBe(
        '# Note\n\nTop, typed.\n\nMiddle.\n\nEnd, written outside.\n',
      );
      expect(brain.id(page('note.md'))).toBe(note);
      expect(brain.errors).toEqual([]);
    },
  );

  test.skipIf(skip).each([
    ['under its name', 'caf\u00e9.md'],
    ['replaced under the other accent form', 'cafe\u0301.md'],
  ])(
    `an agent write to a page whose file ${file} is answered with the file and the reason (%s)`,
    async (_, heldPath) => {
      const at = await emptyRoot();
      await put(at.folder, { 'caf\u00e9.md': '# Menu\n' });
      const brain = await open(at);
      await brain.pass();
      await brain.betweenPasses(async () => {
        await rename(join(at.folder, 'caf\u00e9.md'), join(at.root, 'replaced.md'));
        await put(at.folder, { [heldPath]: '# Menu, new\n' });
        close(join(at.folder, heldPath));
      });
      await brain.type(page('caf\u00e9.md'), '# Menu\n\nTyped.\n');
      expect(await brain.settle(page('caf\u00e9.md'))).toMatchObject({
        saved: false,
        heldPath,
        cause: expect.stringContaining(code),
      });
    },
  );

  test.skipIf(skip)(
    `an agent write to a page whose moved file ${file} is answered with that file, not with an unreadable new one under the other accent form`,
    async () => {
      const at = await emptyRoot();
      await put(at.folder, { 'caf\u00e9.md': '# Menu\n' });
      const brain = await open(at);
      await brain.pass();
      await brain.betweenPasses(async () => {
        await rename(join(at.folder, 'caf\u00e9.md'), join(at.folder, 'menu.md'));
        await put(at.folder, { 'cafe\u0301.md': '# Tea\n' });
        for (const name of ['menu.md', 'cafe\u0301.md']) close(join(at.folder, name));
      });
      await brain.type(page('caf\u00e9.md'), '# Menu\n\nTyped.\n');
      expect(await brain.settle(page('caf\u00e9.md'))).toMatchObject({
        saved: false,
        heldPath: 'menu.md',
        cause: expect.stringContaining(code),
      });
    },
  );
}

test.skipIf(cannotDeny).each([
  { closed: 'neither listed nor entered', closedMode: 0o000 },
  { closed: 'listed but not entered', closedMode: 0o444 },
])(
  'a page moved outside the app into, with or out of something that can no longer be read is not deleted, and holds no restore back, when a folder can be $closed',
  async ({ closedMode }) => {
    const at = await emptyRoot();
    await put(at.folder, {
      'a.md': '# A\n',
      'Old/in.md': '# In\n',
      'Hers/h.md': '# H\n',
      'Hers/sub/o.md': '# O\n',
      'm.md': '# M\n',
    });
    const brain = await open(at);
    await brain.pass();
    const names = ['a.md', 'Old/in.md', 'Hers/h.md', 'm.md', 'Hers/sub/o.md'].map((name) =>
      page(name),
    );
    const ids = names.map((name) => brain.id(name));
    expect(ids).not.toContain(undefined);

    await brain.betweenPasses(async () => {
      await rename(join(at.folder, 'a.md'), join(at.folder, 'b.md'));
      await chmod(join(at.folder, 'b.md'), 0o000);
      await rename(join(at.folder, 'Old'), join(at.folder, 'New'));
      await chmod(join(at.folder, 'New'), 0o000);
      await rename(join(at.folder, 'm.md'), join(at.folder, 'Hers/m.md'));
      await rename(join(at.folder, 'Hers/sub'), join(at.folder, 'sub'));
      await chmod(join(at.folder, 'Hers'), closedMode);
    });
    await brain.pass();
    expect([
      brain.id(page('a.md')),
      brain.id(page('New/in.md')),
      brain.id(page('Hers/h.md')),
      brain.id(page('m.md')),
      brain.id(page('sub/o.md')),
    ]).toEqual(ids);
    expect(await brain.unsettled()).toBeUndefined();

    for (const relPath of ['b.md', 'New', 'Hers']) await chmod(join(at.folder, relPath), 0o755);
    await brain.pass();
    expect(
      ['b.md', 'New/in.md', 'Hers/h.md', 'Hers/m.md', 'sub/o.md'].map((name) =>
        brain.id(page(name)),
      ),
    ).toEqual(ids);
    expect(brain.errors).toEqual([]);
  },
);

test.skipIf(cannotDeny)(
  'a page deleted outside the app goes, though a folder the brain never saw into cannot be listed, and that folder is not shown',
  async () => {
    const at = await emptyRoot();
    await put(at.folder, { 'a.md': '# A\n', 'gone.md': '# Gone\n' });
    await mkdir(join(at.folder, 'lost+found'));
    await chmod(join(at.folder, 'lost+found'), 0o000);
    const brain = await open(at);
    await brain.pass();
    await rm(join(at.folder, 'gone.md'));
    await brain.pass();
    expect(brain.id(page('gone.md'))).toBeUndefined();
    expect(brain.folders()).not.toContain('lost+found');
  },
);

test.skipIf(cannotDeny)(
  "a page created in the app at the path of somebody else's note leaves that note as it is",
  async () => {
    const at = await emptyRoot();
    await put(at.folder, { 'a.md': '# A\n', 'hers.md': '# Hers\n' });
    await chmod(join(at.folder, 'hers.md'), 0o000);
    const brain = await open(at);
    await brain.pass();
    expect(await brain.create(page('hers.md'), '# Mine\n')).toMatchObject({ ok: true });
    await brain.project();
    await brain.pass();
    await chmod(join(at.folder, 'hers.md'), 0o644);
    expect(await brain.disk('hers.md')).toBe('# Hers\n');
    await brain.pass();
    await brain.pass();
    expect(await brain.disk('hers.md')).toBe('# Hers\n');
    expect(await brain.text(page('hers.md'))).toBe('# Mine\n');
  },
);

test.skipIf(cannotDeny)(
  'what waits in a closed folder counts as nothing on its way, and a folder deleted in the app elsewhere still leaves the disk',
  async () => {
    const at = await emptyRoot();
    await put(at.folder, { 'a.md': '# A\n', 'Hers/in.md': '# In\n' });
    for (const name of ['Hers/empty', 'Hers/gone', 'Hers/moved', 'gone', 'gone-later'])
      await mkdir(join(at.folder, name));
    const brain = await open(at);
    await brain.pass();
    await brain.betweenPasses(async () => {
      for (const name of ['Hers/gone', 'gone'])
        expect(await brain.deleteFolder(name)).toMatchObject({ ok: true });
      expect(await brain.create(page('Hers/new.md'), '# New\n')).toMatchObject({ ok: true });
      await brain.renameFolder('Hers/moved', 'moved');
      expect(await brain.create(page('moved/in.md'), '# Moved\n')).toMatchObject({ ok: true });
      await chmod(join(at.folder, 'Hers'), 0o000);
    });
    expect(await brain.unsettled()).toBeUndefined();
    expect(existsSync(join(at.folder, 'gone'))).toBe(false);

    await brain.type(page('a.md'), '# A\n\nTyped.\n');
    await brain.project();
    expect(await brain.deleteFolder('gone-later')).toMatchObject({ ok: true });
    await brain.pass();
    expect(existsSync(join(at.folder, 'gone-later'))).toBe(false);

    await chmod(join(at.folder, 'Hers'), 0o755);
    await brain.pass();
    expect(existsSync(join(at.folder, 'Hers/gone'))).toBe(false);
    expect(existsSync(join(at.folder, 'Hers/empty'))).toBe(true);
    expect(existsSync(join(at.folder, 'Hers/moved'))).toBe(false);
    expect(await brain.disk('moved/in.md')).toBe('# Moved\n');
    expect(brain.folders()).toContain('moved');
    expect(await brain.disk('Hers/new.md')).toBe('# New\n');
    expect(brain.errors).toEqual([]);
  },
);

test.skipIf(cannotDeny)(
  'a folder deleted in the app whose parent closes before any pass has seen it waits alone',
  async () => {
    const at = await emptyRoot();
    await put(at.folder, { 'a.md': '# A\n' });
    for (const name of ['Hers/empty', 'Hers/gone', 'gone'])
      await mkdir(join(at.folder, name), { recursive: true });
    const brain = await open(at);
    await brain.pass();
    await chmod(join(at.folder, 'Hers'), 0o000);
    for (const name of ['Hers/gone', 'gone'])
      expect(await brain.deleteFolder(name)).toMatchObject({ ok: true });
    await brain.project();
    expect(existsSync(join(at.folder, 'gone'))).toBe(false);
    expect(await brain.unsettled()).toBeUndefined();

    await chmod(join(at.folder, 'Hers'), 0o755);
    await brain.pass();
    expect(existsSync(join(at.folder, 'Hers/gone'))).toBe(false);
    expect(brain.errors).toEqual([]);
  },
);

test.skipIf(cannotDeny)(
  'a folder deleted in the app inside a closed folder that an ignore rule leaves out waits alone',
  async () => {
    const at = await emptyRoot();
    await put(at.folder, { 'a.md': '# A\n' });
    for (const name of ['Hers/gone', 'gone'])
      await mkdir(join(at.folder, name), { recursive: true });
    const brain = await open(at);
    await brain.pass();
    await brain.betweenPasses(async () => {
      for (const name of ['Hers/gone', 'gone'])
        expect(await brain.deleteFolder(name)).toMatchObject({ ok: true });
      await put(at.folder, { '.gitignore': 'Hers/\n' });
      await chmod(join(at.folder, 'Hers'), 0o000);
    });
    await brain.type(page('a.md'), '# A\n\nTyped.\n');
    await brain.pass();
    expect(await brain.disk('a.md')).toBe('# A\n\nTyped.\n');
    expect(existsSync(join(at.folder, 'gone'))).toBe(false);

    await chmod(join(at.folder, 'Hers'), 0o755);
    await brain.pass();
    expect(existsSync(join(at.folder, 'Hers/gone'))).toBe(false);
    expect(brain.errors).toEqual([]);
  },
);

test.each([
  ['.gitignore', 'UNKNOWN'],
  ['notes/.gitignore', 'UNKNOWN'],
  ['notes/.GitIgnore', 'UNKNOWN'],
  ['rules.txt', 'EMFILE'],
])('an online-only %s still has to be read on restart', async (rule, code) => {
  const at = await emptyRoot();
  if (rule === 'rules.txt') {
    git(at.folder, 'init', '-q');
    git(at.folder, 'config', 'core.excludesFile', rule);
  }
  await put(at.folder, { [rule]: 'draft.md\n', 'notes/draft.md': '# Draft\n' });
  await (await open(at)).close();

  const path = join(at.folder, rule);
  const failure = Object.assign(new Error('Cannot fetch ignore rules'), { code });
  notFetchedByWindows.close(path);
  dataless.set(path, async () => {
    throw failure;
  });
  onTestFinished(() => {
    dataless.delete(path);
    notFetchedByWindows.reopen(path);
  });
  await expect(open(at)).rejects.toBe(failure);
});

test('an evicted page opens from saved text without fetching it on restart or during folder scans', async () => {
  const at = await emptyRoot();
  const path = join(at.folder, 'note.md');
  const name = page('note.md');
  const text = '# Note\n\nTop.\n\nEnd.\n';
  await put(at.folder, { 'note.md': text, 'index.md': '# Index\n' });
  const stamp = 1_700_000_000;
  await utimes(path, stamp, stamp);
  let brain = await open(at);
  const id = brain.id(name);
  await brain.close();
  const outside = '# Note\n\nTop.\n\nFin.\n';
  await writeFile(path, outside);
  await utimes(path, stamp, stamp);

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = vi.fn(async () => {
    started.resolve();
    await release.promise;
    throw Object.assign(new Error('read cancelled'), { code: 'ECANCELED' });
  });
  dataless.set(path, read);
  onTestFinished(() => {
    dataless.clear();
  });
  const opening = open(at);
  const first = await Promise.race([
    opening.then(() => 'brain opened'),
    started.promise.then(() => 'waiting for download'),
  ]);
  release.resolve();
  brain = await opening;
  expect(first).toBe('brain opened');
  expect(await brain.text(name)).toBe(text);
  expect(await brain.text(page('index.md'))).toBe('# Index\n');
  await latestNativeSubscriptionOn(at.folder).deliver([{ path, type: 'update' }]);
  await brain.refresh(name);
  await brain.pass();
  await brain.type(name, '# Note\n\nTop, typed.\n\nEnd.\n');
  expect(await brain.settle(name)).toMatchObject({ saved: false, heldPath: 'note.md' });
  await brain.project();
  await brain.close();
  brain = await open(at);
  expect(await brain.text(name)).toBe('# Note\n\nTop, typed.\n\nEnd.\n');
  expect(read).not.toHaveBeenCalled();

  dataless.delete(path);
  expect(await brain.disk('note.md')).toBe(outside);
  await brain.pass();
  await brain.pass();
  expect(await brain.disk('note.md')).toBe('# Note\n\nTop, typed.\n\nFin.\n');
  expect(brain.id(name)).toBe(id);
});

test('new, resized, replaced and modified online-only files do not block scans, and inline files open normally', async () => {
  const at = await emptyRoot();
  const path = (name: string) => join(at.folder, name);
  const files = ['new.md', 'size.md', 'inode.md', 'time.md', 'extra.md', 'more.md'];
  const stamp = 1_700_000_000;
  await put(at.folder, {
    'size.md': 'A',
    'same.md': 'A',
    'inode.md': 'A',
    'time.md': 'A',
    'inline.md': 'A',
    'empty.md': '',
  });
  for (const name of [...files.slice(1, 4), 'inline.md']) await utimes(path(name), stamp, stamp);
  await (await open(at)).close();

  await rename(path('inode.md'), path('old.bin'));
  await put(at.folder, {
    'new.md': 'B',
    'extra.md': 'C',
    'more.md': 'D',
    'size.md': 'BB',
    'inode.md': 'B',
    'time.md': 'B',
    'inline.md': 'B',
  });
  for (const name of ['size.md', 'inode.md', 'inline.md']) await utimes(path(name), stamp, stamp);
  const attempted = new Set<string>();
  for (const name of [...files, 'same.md'])
    dataless.set(path(name), async () => {
      attempted.add(name);
      throw Object.assign(new Error('offline'), { code: 'ETIMEDOUT' });
    });
  inline.add(path('inline.md'));
  inline.add(path('empty.md'));
  onTestFinished(() => {
    dataless.clear();
    inline.clear();
  });
  const brain = await open(at);
  expect(attempted).toEqual(new Set());
  expect(downloads).toHaveLength(4);
  for (const reader of downloads) reader.emit('close', 1);
  await brain.pass();
  expect(new Set(downloads.map((reader) => reader.path))).toEqual(new Set(files.map(path)));
  expect(await brain.text(page('inline.md'))).toBe('B');
  expect(await brain.text(page('empty.md'))).toBe('');
  expect(brain.id(page('new.md'))).toBeUndefined();
  expect(await brain.text(page('time.md'))).toBe('A');
  dataless.clear();
  await brain.pass();
  expect(await brain.text(page('time.md'))).toBe('B');
  expect(await brain.text(page('new.md'))).toBe('B');
});

test('a watcher update and a restart leave app saves and later additions online-only', async () => {
  const at = await emptyRoot();
  await put(at.folder, { 'note.md': '# Note\n' });
  let brain = await open(at);
  await brain.type(page('note.md'), '# Revised\n');
  await brain.project();
  expect(await brain.disk('note.md')).toBe('# Revised\n');
  await put(at.folder, { 'later.txt': 'New page' });
  await utimes(join(at.folder, 'later.txt'), 1_700_000_000, 1_700_000_000);
  await brain.pass();
  await put(at.folder, { 'replacement.tmp': '# Revised\n' });
  await rename(join(at.folder, 'replacement.tmp'), join(at.folder, 'note.md'));
  await utimes(join(at.folder, 'later.txt'), 1_000_000_001, 1_000_000_001);
  await brain.pass();
  const read = vi.fn(async () => {
    throw Object.assign(new Error('offline'), { code: 'ECANCELED' });
  });
  onTestFinished(() => {
    dataless.clear();
  });
  for (const name of ['note.md', 'later.txt']) {
    const path = join(at.folder, name);
    dataless.set(path, read);
    await latestNativeSubscriptionOn(at.folder).deliver([{ path, type: 'update' }]);
  }
  await brain.pass();
  await brain.close();
  brain = await open(at);
  expect(await brain.text(page('note.md'))).toBe('# Revised\n');
  expect(await brain.text(page('later.txt'))).toBe('New page');
  expect(downloads).toHaveLength(0);
  expect(read).not.toHaveBeenCalled();
});

test('a first import leaves online-only pages and pictures in place until they are readable', async () => {
  const at = await emptyRoot();
  await put(at.folder, {
    'travel.md': '# Travel\n',
    'packing.txt': 'Socks',
    'map.png': 'picture',
  });
  const read = vi.fn(async () => {
    throw Object.assign(new Error('offline'), { code: 'ETIMEDOUT' });
  });
  for (const name of ['travel.md', 'packing.txt', 'map.png'])
    dataless.set(join(at.folder, name), read);
  onTestFinished(() => {
    dataless.clear();
  });
  const brain = await open(at);
  await brain.pass();
  expect(read).not.toHaveBeenCalled();
  expect(brain.id(page('travel.md'))).toBeUndefined();
  expect(brain.pending()).toEqual(new Set(['travel.md', 'packing.txt', 'map.png']));
  dataless.clear();
  await brain.pass();
  expect(await brain.text(page('travel.md'))).toBe('# Travel\n');
  expect(brain.pending()).toEqual(new Set());
});

test('a new online-only page is named even when Git changes the folder during the scan that finds it', async () => {
  const at = await emptyRoot();
  git(at.folder, 'init', '-q');
  const failRead = blockDownloads();
  const brain = await open(at);
  await brain.pass();
  await put(at.folder, { 'travel.md': '# Travel\n' });
  const path = join(at.folder, 'travel.md');
  dataless.set(path, failRead);
  const gitLock = join(at.folder, '.git', 'index.lock');
  const look = vi.spyOn(dataless, 'has').mockImplementation((file) => {
    if (file === path) writeFileSync(gitLock, '');
    return dataless.get(file) !== undefined;
  });
  const cutShort = await brain.pass();
  look.mockRestore();
  expect(cutShort.fenced).toBeDefined();
  expect(brain.pending()).toEqual(new Set(['travel.md']));
});

test('a pending edit retries a stalled and a failed download, including after a restart', async () => {
  const clock = createManualClock();
  onTestFinished(installWatcherClock(clock));
  const at = await emptyRoot();
  const path = join(at.folder, 'note.md');
  const name = page('note.md');
  await put(at.folder, { 'note.md': '# Note\n\nTop.\n\nEnd.\n' });
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  onTestFinished(() => {
    vi.useRealTimers();
    dataless.clear();
  });
  let brain = await open(at);
  await brain.pass();
  vi.useRealTimers();
  const read = vi.fn(async () => {
    throw Object.assign(new Error('offline'), { code: 'ETIMEDOUT' });
  });
  dataless.set(path, read);
  await brain.type(name, '# Note\n\nFirst.\n\nEnd.\n');
  await brain.pass();
  expect(read).not.toHaveBeenCalled();
  expect(downloads).toHaveLength(1);
  await brain.pass();
  expect(downloads).toHaveLength(1);
  clock.advance(30_000);
  await brain.pass();
  expect(downloads[0].kill).toHaveBeenCalledOnce();
  expect(downloads).toHaveLength(2);
  downloads[1].emit('close', 1);
  await brain.pass();
  expect(downloads).toHaveLength(2);
  await put(at.folder, { 'a.md': 'A', 'b.md': 'B', 'c.md': 'C' });
  for (const file of ['a.md', 'b.md', 'c.md']) dataless.set(join(at.folder, file), read);
  clock.advance(30_000);
  await brain.pass();
  const edits = () => downloads.filter((reader) => reader.path === path);
  expect(edits()).toHaveLength(3);
  await brain.close();
  expect(edits()[2].signal.aborted).toBe(true);
  brain = await open(at);
  expect(edits()).toHaveLength(4);
  await brain.type(name, '# Note\n\nLatest.\n\nEnd.\n');
  await writeFile(path, '# Note\n\nTop.\n\nOutside.\n');
  dataless.delete(path);
  edits()[3].emit('close', 0);
  await brain.unsettled();
  expect(await brain.text(name)).toBe('# Note\n\nLatest.\n\nOutside.\n');
  clock.advance(2_000);
  await brain.pass();
  expect(await brain.disk('note.md')).toBe('# Note\n\nLatest.\n\nOutside.\n');
});

const ARRIVAL = { timeout: 15_000 };

function blockDownloads() {
  const read = vi.fn(async (): Promise<never> => {
    throw new Error('Read before download');
  });
  onTestFinished(() => {
    dataless.clear();
    expect(read).not.toHaveBeenCalled();
  });
  return read;
}

function finishDownloads() {
  for (const reader of downloads) {
    dataless.delete(reader.path);
    reader.emit('close', 0);
  }
}

test('only new and changed online attachments are fetched and admitted when they arrive', async () => {
  const at = await emptyRoot();
  const failRead = blockDownloads();
  const path = (name: string) => join(at.folder, name);
  await put(at.folder, {
    '.gitignore': 'draft.png\n',
    'keep.png': 'original',
    'chart.png': 'first',
    'edited.png': 'old',
  });
  await writeFile(path('table.csv'), Buffer.from([255, 254, 65, 0]));
  const saved = new Date('2026-11-14T09:30:00.500Z');
  await utimes(path('keep.png'), saved, saved);
  await (await open(at)).close();
  const movedByTheProvider = new Date(saved.getTime() - 1);
  await utimes(path('keep.png'), movedByTheProvider, movedByTheProvider);
  await put(at.folder, {
    'chart.png': 'replacement',
    'report.pdf': '%PDF-1.4\n%%EOF\n',
    'edited.png': 'new',
    'draft.png': 'ignored',
    'private.pem': 'private',
  });
  await utimes(path('edited.png'), 1_700_000_000, 1_700_000_000);
  for (const name of [
    'chart.png',
    'edited.png',
    'report.pdf',
    'keep.png',
    'draft.png',
    'private.pem',
    'table.csv',
  ])
    dataless.set(path(name), failRead);
  const brain = await open(at);
  await brain.pass();
  expect(brain.asset('report.pdf')).toBeUndefined();
  expect(brain.asset('chart.png')?.byteLength).toBe(5);
  expect(brain.pending()).toEqual(new Set(['chart.png', 'edited.png', 'report.pdf']));
  expect(downloads).toHaveLength(2);
  const { downloadAssets } = LocalFileSync.prototype;
  const duringPass: ReadonlySet<string>[] = [];
  const asked = vi.spyOn(LocalFileSync.prototype, 'downloadAssets').mockImplementation(function (
    this: LocalFileSync,
    files,
  ) {
    duringPass.push(brain.pending());
    return downloadAssets.call(this, files);
  });
  await brain.pass();
  asked.mockRestore();
  expect(duringPass).toHaveLength(1);
  expect([...duringPass[0]]).toEqual(
    expect.arrayContaining(['chart.png', 'edited.png', 'report.pdf']),
  );
  finishDownloads();
  await expect.poll(() => downloads.length, ARRIVAL).toBe(3);
  finishDownloads();
  const edited = await sha256Hex(Buffer.from('new'));
  await expect.poll(() => brain.asset('edited.png')?.sha256, ARRIVAL).toBe(edited);
  await expect.poll(() => brain.asset('report.pdf'), ARRIVAL).toBeDefined();
  expect(brain.asset('chart.png')?.byteLength).toBe(11);
  await expect.poll(brain.pending, ARRIVAL).toEqual(new Set());
  await brain.close();
  expect(downloads.map(({ path }) => path).sort()).toEqual(
    ['chart.png', 'edited.png', 'report.pdf'].map(path),
  );
});

const PICTURE = { bytes: Buffer.from('picture'), name: (stem: string) => `${stem}.png` };
const TABLE = {
  bytes: Buffer.from('caf\xe9;1\n', 'latin1'),
  name: (stem: string) => `${stem}.csv`,
};

async function brainWithAnOnlineFile({ bytes, name }: typeof PICTURE) {
  const file = name('map');
  const at = await emptyRoot();
  const failRead = blockDownloads();
  const path = (name: string) => join(at.folder, name);
  await put(at.folder, { 'note.md': `[Map](${file})\n`, [file]: '' });
  await writeFile(path(file), bytes);
  await utimes(path(file), 1_700_000_000, 1_700_000_000);
  const brain = await open(at);
  await brain.pass();
  await utimes(path(file), 1_699_999_999.999_999, 1_699_999_999.999_999);
  dataless.set(path(file), failRead);
  const known = brain.asset(file);
  if (known?.sha256 === undefined) throw new Error('The attachment was not taken in');
  return { at, brain, path, failRead, known, sha256: known.sha256 };
}

test('an online-only picture renamed outside the app keeps its identity and its links without being read', async () => {
  const { brain, path, failRead, known, sha256 } = await brainWithAnOnlineFile(PICTURE);
  expect((await brain.assetsWith(sha256)).intact).toEqual(['map.png']);
  await rename(path('map.png'), path('plan.png'));
  dataless.set(path('plan.png'), failRead);
  await brain.pass();
  await brain.pass();
  expect(brain.asset('map.png')).toBeUndefined();
  expect(brain.asset('plan.png')?.assetId).toBe(known.assetId);
  expect(await brain.disk('note.md')).toBe('[Map](plan.png)\n');
  expect((await brain.assetsWith(sha256)).intact).toEqual(['plan.png']);
  expect(downloads).toHaveLength(0);
});

test.each([
  { by: 'name', key: () => 'map.png' },
  { by: 'checksum', key: (sha256: string) => `assets/sha256-${sha256}.png` },
])(
  'an online-only picture opened by its $by is read outside the server until it is here',
  async ({ key }) => {
    const { brain, path, sha256 } = await brainWithAnOnlineFile(PICTURE);
    const views = [brain.show(key(sha256)), brain.show(key(sha256))];
    await expect
      .poll(() => downloads.map((reader) => reader.path), ARRIVAL)
      .toEqual([path('map.png')]);
    finishDownloads();
    expect(await Promise.all(views)).toEqual(['picture', 'picture']);
    expect(downloads).toHaveLength(1);
  },
);

test('an online-only picture replaced while it is awaited is not shown for the old checksum', async () => {
  const { brain, path, sha256 } = await brainWithAnOnlineFile(PICTURE);
  const view = brain.show(`assets/sha256-${sha256}.png`);
  await expect.poll(() => downloads.length, ARRIVAL).toBe(1);
  await writeFile(path('map.png'), 'erutcip');
  finishDownloads();
  expect(await view).toEqual({ failed: 'The file changed while it was awaited' });
});

test('an online-only picture that is gone when it is opened gives way to another file with its content', async () => {
  const { at, brain, path, sha256 } = await brainWithAnOnlineFile(PICTURE);
  await put(at.folder, { 'twin.png': 'picture' });
  await brain.pass();
  await rm(path('map.png'));
  expect(await brain.show('map.png')).toEqual({ refused: 'not-found' });
  expect(await brain.show(`assets/sha256-${sha256}.png`)).toBe('picture');
});

const withPosixNames = test.skipIf(process.platform === 'win32');

withPosixNames(
  'an online-only picture that becomes a link while it is awaited does not show the other file',
  async () => {
    const { at, brain, path } = await brainWithAnOnlineFile(PICTURE);
    await put(at.folder, { 'other.png': 'erutcip' });
    const view = brain.show('map.png');
    await expect.poll(() => downloads.length, ARRIVAL).toBe(1);
    await rm(path('map.png'));
    await symlink(path('other.png'), path('map.png'));
    finishDownloads();
    expect(await view).toEqual({ failed: 'The file changed while it was awaited' });
  },
);

withPosixNames(
  'an online-only picture with a backslash in its name is read outside the server',
  async () => {
    const at = await emptyRoot();
    const failRead = blockDownloads();
    await put(at.folder, { 'a\\b.png': 'picture' });
    const brain = await open(at);
    dataless.set(join(at.folder, 'a\\b.png'), failRead);
    const view = brain.show('a\\b.png');
    await expect.poll(() => downloads.length, ARRIVAL).toBe(1);
    finishDownloads();
    expect(await view).toBe('picture');
  },
);

test('an online-only picture whose first download fails is asked for once more', async () => {
  const { brain, path } = await brainWithAnOnlineFile(PICTURE);
  const view = brain.show('map.png');
  await expect.poll(() => downloads.length, ARRIVAL).toBe(1);
  downloads[0].emit('close', 1);
  await expect
    .poll(() => downloads.map((reader) => reader.path), ARRIVAL)
    .toEqual([path('map.png'), path('map.png')]);
  dataless.delete(path('map.png'));
  downloads[1].emit('close', 0);
  expect(await view).toBe('picture');
});

test('opened online-only pictures take turns, one that fails twice says so, and closing ends the rest', async () => {
  const at = await emptyRoot();
  const failRead = blockDownloads();
  const names = Array.from({ length: 10 }, (_, index) => `p${index}.png`);
  await put(at.folder, Object.fromEntries(names.map((name) => [name, name])));
  const brain = await open(at);
  await brain.pass();
  for (const name of names) dataless.set(join(at.folder, name), failRead);
  const views = new Map(names.map((name) => [join(at.folder, name), brain.show(name)]));
  await expect.poll(() => downloads.length, ARRIVAL).toBe(8);
  const [failed] = downloads;
  failed.emit('close', 1);
  await expect.poll(() => downloads[8]?.path, ARRIVAL).toBe(failed.path);
  downloads[8].emit('close', 1);
  expect(await views.get(failed.path)).toEqual({
    failed: 'The file is only online and could not be downloaded',
  });
  await expect.poll(() => downloads.length, ARRIVAL).toBe(10);
  await brain.close();
  const running = downloads.filter((reader) => reader.path !== failed.path);
  for (const reader of running) expect(reader.signal.aborted).toBe(true);
});

test('an online-only table renamed outside the app is asked for and comes in under its new name', async () => {
  const { brain, path, failRead } = await brainWithAnOnlineFile(TABLE);
  await rename(path('map.csv'), path('plan.csv'));
  dataless.set(path('plan.csv'), failRead);
  await brain.pass();
  await brain.pass();
  expect(downloads.map((reader) => reader.path)).toEqual([path('plan.csv')]);
  finishDownloads();
  const { heldNames } = await brain.pass();
  expect(heldNames).toBeUndefined();
  expect(brain.asset('plan.csv')?.byteLength).toBe(TABLE.bytes.length);
  expect(brain.asset('map.csv')).toBeUndefined();
});

test('an online-only table whose folder is renamed outside the app keeps its identity and is asked for once', async () => {
  const { brain, path, failRead, known } = await brainWithAnOnlineFile({
    bytes: TABLE.bytes,
    name: (stem) => `trips/${stem}.csv`,
  });
  await rename(path('trips'), path('journeys'));
  dataless.set(path('journeys/map.csv'), failRead);
  for (let pass = 0; pass < 3; pass++) await brain.pass();
  expect(brain.asset('journeys/map.csv')?.assetId).toBe(known.assetId);
  expect(downloads.map((reader) => reader.path)).toEqual([path('journeys/map.csv')]);
  finishDownloads();
  await brain.pass();
  expect(brain.asset('journeys/map.csv')?.assetId).toBe(known.assetId);
  expect(await readFile(path('journeys/map.csv'))).toEqual(TABLE.bytes);
  expect(await brain.disk('note.md')).toBe('[Map](journeys/map.csv)\n');
});

test('a copy of an online-only picture never takes the bytes of an original that changed outside the app', async () => {
  const { brain, path, sha256 } = await brainWithAnOnlineFile(PICTURE);
  await brain.copyAsset('map.png');
  await brain.pass();
  await writeFile(path('map.png'), 'changed elsewhere');
  await brain.pass();
  finishDownloads();
  await brain.pass();
  await brain.pass();
  expect(brain.asset('map.png')?.byteLength).toBe('changed elsewhere'.length);
  expect(existsSync(path('map copy.png'))).toBe(false);
  expect(brain.asset('map copy.png')?.sha256).toBe(sha256);
});

test('a new page that takes the old name of an online-only table leaves the table whole', async () => {
  const { brain, path, known } = await brainWithAnOnlineFile(TABLE);
  await brain.renameAsset('map.csv', 'plan.csv');
  await brain.create(page('map.csv'), 'new;page\n');
  await brain.pass();
  expect(brain.asset('plan.csv')?.assetId).toBe(known.assetId);
  finishDownloads();
  await brain.pass();
  await brain.pass();
  expect(brain.asset('plan.csv')?.assetId).toBe(known.assetId);
  expect(await readFile(path('plan.csv'))).toEqual(TABLE.bytes);
  expect(await brain.disk('map.csv')).toBe('new;page\n');
});

test.each([
  { where: 'its file', renamedTo: undefined },
  { where: 'its file in a folder that was renamed as well', renamedTo: 'journeys' },
])('a page keeps its text when an online-only attachment is moved over $where', async (row) => {
  const { at, brain, path, failRead } = await brainWithAnOnlineFile(TABLE);
  await put(at.folder, { 'trips/prices.csv': 'tea;2\n' });
  await brain.pass();
  const id = brain.id(page('trips/prices.csv'));
  expect(id).toBeDefined();
  if (row.renamedTo !== undefined) await rename(path('trips'), path(row.renamedTo));
  const file = `${row.renamedTo ?? 'trips'}/prices.csv`;
  await rename(path('map.csv'), path(file));
  dataless.set(path(file), failRead);
  for (let pass = 0; pass < 3; pass++) await brain.pass();
  expect(brain.id(page(file))).toBe(id);
  await brain.close();
  downloads.length = 0;
  const reopened = await open(at);
  for (let pass = 0; pass < 2; pass++) await reopened.pass();
  expect(downloads.map((reader) => reader.path)).toEqual([path(file)]);
  finishDownloads();
  const { conflicts } = await reopened.pass();
  expect(conflicts).toEqual([id]);
  expect(reopened.id(page(file))).toBe(id);
  expect(await reopened.text(page(file))).toBe('tea;2\n');
  expect(await readFile(path(file))).toEqual(TABLE.bytes);
});

type OnlineFileBrain = Awaited<ReturnType<typeof brainWithAnOnlineFile>>['brain'];
type OnlineFileChange = {
  readonly change: string;
  readonly apply: (brain: OnlineFileBrain, name: (stem: string) => string) => Promise<unknown>;
  readonly after: Readonly<Record<string, boolean>>;
};

const ONLINE_FILE_CHANGES: readonly OnlineFileChange[] = [
  {
    change: 'a rename',
    apply: (brain, name) => brain.renameAsset(name('map'), name('plan')),
    after: { map: false, plan: true },
  },
  {
    change: 'two renames',
    apply: async (brain, name) => {
      await brain.renameAsset(name('map'), name('plan'));
      await brain.pass();
      await brain.renameAsset(name('plan'), name('route'));
    },
    after: { map: false, plan: false, route: true },
  },
  {
    change: 'a deletion',
    apply: (brain, name) => brain.deleteAsset(name('map')),
    after: { map: false },
  },
  {
    change: 'a copy',
    apply: (brain, name) => brain.copyAsset(name('map')),
    after: { map: true, 'map copy': true },
  },
  {
    change: 'a copy whose original is then deleted',
    apply: async (brain, name) => {
      await brain.copyAsset(name('map'));
      await brain.pass();
      await brain.deleteAsset(name('map'));
    },
    after: { map: false, 'map copy': true },
  },
];

test.each(
  ONLINE_FILE_CHANGES.flatMap((row) => [
    { ...row, kind: 'picture', file: PICTURE },
    { ...row, kind: 'table in an old encoding', file: TABLE },
  ]),
)(
  '$change of an online-only $kind waits for its file and asks for it, also after a restart',
  async ({ apply, after, file: { bytes, name } }) => {
    const { at, brain, path } = await brainWithAnOnlineFile({ bytes, name });
    const stems = Object.keys(after);
    await apply(brain, name);
    await brain.pass();
    const waiting = () => stems.map((stem) => [stem, existsSync(path(name(stem)))]);
    const untouched = stems.map((stem) => [stem, stem === 'map']);
    expect(waiting()).toEqual(untouched);
    expect(brain.pending()).toEqual(new Set());
    expect(downloads.map((reader) => reader.path)).toEqual([path(name('map'))]);
    await brain.close();
    downloads.length = 0;
    const reopened = await open(at);
    await reopened.pass();
    expect(waiting()).toEqual(untouched);
    expect(reopened.pending()).toEqual(new Set());
    expect(downloads.map((reader) => reader.path)).toEqual([path(name('map'))]);
    finishDownloads();
    await reopened.pass();
    await reopened.pass();
    expect(waiting()).toEqual(Object.entries(after));
    for (const stem of stems)
      if (after[stem]) expect(await readFile(path(name(stem)))).toEqual(bytes);
    expect(reopened.errors).toEqual([]);
  },
);

test('slow films keep downloading through a page edit and stalled readers eventually retry', async () => {
  const clock = createManualClock();
  onTestFinished(installWatcherClock(clock));
  const at = await emptyRoot();
  const failRead = blockDownloads();
  await put(at.folder, { 'note.md': 'before' });
  const brain = await open(at);
  const note = join(at.folder, 'note.md');
  const films = ['a.mp4', 'b.mp4'].map((name) => join(at.folder, name));
  for (const film of films) {
    await writeFile(film, '');
    await truncate(film, 2 ** 31);
  }
  for (const path of [...films, note]) dataless.set(path, failRead);
  await brain.pass();
  expect(downloads.map(({ path }) => path).sort()).toEqual(films);
  const initial = downloads.slice();
  await brain.type(page('note.md'), 'after');
  await brain.pass();
  expect(downloads[2].path).toBe(note);
  dataless.delete(note);
  downloads[2].emit('close', 0);
  await brain.unsettled();
  clock.advance(60_000);
  await brain.pass();
  expect(await brain.disk('note.md')).toBe('after');
  for (const reader of initial) expect(reader.kill).not.toHaveBeenCalled();
  clock.advance(3 * 60 * 60 * 1000);
  await brain.pass();
  expect(
    downloads
      .slice(3)
      .map(({ path }) => path)
      .sort(),
  ).toEqual(films);
  clock.advance(3 * 60 * 60 * 1000);
  await brain.pass();
  expect(downloads).toHaveLength(5);
  await brain.close();
  for (const reader of downloads.slice(3)) expect(reader.signal.aborted).toBe(true);
});

test('a file that needs a header check stays out until its bytes arrive and pass', async () => {
  const at = await emptyRoot();
  const failRead = blockDownloads();
  await put(at.folder, {
    '.gitignore': 'skip.key\n',
    'slides.key': 'PK\u0003\u0004slides',
    '._slides.key': 'metadata',
    'skip.key': 'PK\u0003\u0004ignored',
    'hidden.key': 'private',
    'other.key': 'PK\u0003\u0004other',
    'dist/server.key': 'built',
    '.ssh/deploy.key': 'secret',
    '.agents/skills/pdf/SKILL.md': '---\nname: pdf\ndescription: PDFs\n---\n',
    '.agents/skills/pdf/deck.key': 'PK\u0003\u0004deck',
  });
  const deck = '.agents/skills/pdf/deck.key';
  const withheld = ['skip.key', '._slides.key', 'dist/server.key', '.ssh/deploy.key'];
  for (const name of [deck, 'slides.key', 'hidden.key', ...withheld])
    dataless.set(join(at.folder, name), failRead);
  const brain = await open(at);
  expect(brain.asset('slides.key')).toBeUndefined();
  for (const name of [deck, 'slides.key']) expect(brain.nameRefusal(name)).toContain('only online');
  await expect(brain.renameAsset('other.key', 'slides.key')).rejects.toThrow(
    'File already exists.',
  );
  for (const name of withheld) expect(brain.nameRefusal(name)).toBeUndefined();
  finishDownloads();
  await expect.poll(() => downloads.length, ARRIVAL).toBe(3);
  finishDownloads();
  for (const name of [deck, 'slides.key'])
    await expect.poll(() => brain.asset(name), ARRIVAL).toBeDefined();
  expect(downloads.map(({ path }) => path).sort()).toEqual(
    [deck, 'hidden.key', 'slides.key'].map((name) => join(at.folder, name)),
  );
  expect(brain.asset('hidden.key')).toBeUndefined();
});

test('binary tables and new text files share the attachment limit while a page saves', async () => {
  const at = await emptyRoot();
  const failRead = blockDownloads();
  const path = (name: string) => join(at.folder, name);
  const tables = ['a.csv', 'b.csv', 'c.csv', 'd.csv'];
  await put(at.folder, { 'note.md': 'before' });
  for (const name of tables) await writeFile(path(name), Buffer.from([255, 254, 65, 0]));
  const brain = await open(at);
  for (const name of [...tables, 'new.csv']) {
    await writeFile(path(name), Buffer.from([255, 254, 65, 0, 66, 0]));
    dataless.set(path(name), failRead);
  }
  await brain.pass();
  dataless.set(path('note.md'), failRead);
  await brain.type(page('note.md'), 'after');
  await brain.pass();
  expect(downloads).toHaveLength(3);
  expect(downloads[2].path).toBe(path('note.md'));
});
