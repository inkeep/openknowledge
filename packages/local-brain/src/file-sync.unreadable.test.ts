import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLogger, stageFileContent } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import type { LocalFileSyncPass } from './file-sync.ts';
import { openLocalBrainRuntime } from './runtime.ts';
import {
  cannotDeny,
  notFetchedByWindows,
  UNREADABLE_FILES,
} from './unreadable-files.test-helper.ts';

vi.mock('../../server/src/native-watcher.ts', async () => {
  const { nativeWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return nativeWatcherModule;
});

vi.mock('node:fs', async (importOriginal) => {
  const { withSyncReadsOffTheDisk } = await import('./unreadable-files.test-helper.ts');
  return withSyncReadsOffTheDisk(await importOriginal<typeof import('node:fs')>());
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const { withFilesOffTheDisk } = await import('./unreadable-files.test-helper.ts');
  return withFilesOffTheDisk(await importOriginal<typeof import('node:fs/promises')>());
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
  return {
    folder,
    errors,
    close,
    failedWrites: () => failedWrites,
    pass: (): Promise<LocalFileSyncPass> => runtime.files.reconcile(),
    project: (): Promise<LocalFileSyncPass> => runtime.files.project(),
    unsettled: () => runtime.files.unsettledReason(),
    betweenPasses: (change: () => Promise<void>) => runtime.files.withFilesSettled(change),
    settle: (name: DocumentPath) =>
      runtime.files.settleAfterAgentWrite(name, { intake: true, budgetMs: 10_000 }),
    id: (name: DocumentPath) => docRegistry.idForPath(name),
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

  test.skipIf(skip)(
    `an agent write to a page whose file ${file} is answered with the file and the reason`,
    async () => {
      const at = await emptyRoot();
      await put(at.folder, { 'note.md': '# Note\n' });
      const brain = await open(at);
      await brain.pass();
      close(join(at.folder, 'note.md'));
      await brain.pass();
      await brain.type(page('note.md'), '# Note\n\nTyped.\n');
      expect(await brain.settle(page('note.md'))).toMatchObject({
        saved: false,
        heldPath: 'note.md',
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
