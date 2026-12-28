import { existsSync, type PathLike } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLogger, stageFileContent } from '@inkeep/openknowledge-server';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { expect, onTestFinished, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { LocalFileSync } from './file-sync.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

const rewritten = vi.hoisted(() => ({
  path: undefined as string | undefined,
  readsBefore: 0,
  reads: 0,
}));

vi.mock('../../server/src/native-watcher.ts', async () => {
  const { nativeWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return nativeWatcherModule;
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof fs.open = async (path: PathLike, ...rest) => {
    const handle = await fs.open(path, ...rest);
    if (String(path) !== rewritten.path) return handle;
    const read = handle.readFile.bind(handle);
    return Object.assign(handle, {
      readFile: async () => {
        const bytes = await read();
        if (rewritten.reads++ >= rewritten.readsBefore) await fs.appendFile(path, 'More.\n');
        return bytes;
      },
    });
  };
  return { ...fs, open };
});

const BUSY = 'Busy.\n';
const OTHER = 'Other.\n';
const EDITED = 'Other, edited in the app.\n';

async function folderBrain() {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-changing-file-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(folder);
  await writeFile(join(folder, 'busy.md'), BUSY);
  await writeFile(join(folder, 'other.md'), OTHER);
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  onTestFinished(() => runtime.close());
  await runtime.files.close();
  onTestFinished(() => {
    rewritten.path = undefined;
  });
  const { storage } = runtime;
  const projector = new LocalProjector({
    db: runtime.project.db,
    bindingId: runtime.project.bindingId,
    folder,
    transactCanonical: storage.transactCanonical,
  });
  const files = new LocalFileSync({
    db: runtime.project.db,
    storage,
    root: await identifyRoot(folder),
    filter: runtime.project.intakeFilter,
    bindingId: runtime.project.bindingId,
    projector,
    publishResident: async () => undefined,
  });
  onTestFinished(() => files.close());
  const id = (path: string) => storage.docRegistry.idForPath(storedDocumentPath(path));
  return {
    folder,
    files,
    projector,
    id,
    rewriteDuringReads: (path: string, readsBefore = 0) => {
      rewritten.path = join(folder, path);
      rewritten.readsBefore = readsBefore;
      rewritten.reads = 0;
    },
    stopRewriting: () => {
      expect(rewritten.reads).toBeGreaterThan(rewritten.readsBefore);
      rewritten.path = undefined;
    },
    disk: (path: string) => readFile(join(folder, path), 'utf8'),
    stored: async (path: string) => {
      const head = await storage.collaborationPersistence.readStoredHead(storedDocumentPath(path));
      return head.ok ? head.content : undefined;
    },
    edit: (path: string, text: string) => {
      const docId = id(path);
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
    },
    createInApp: async (path: string) => {
      const created = await storage.docRegistry.create(storedDocumentPath(path), {
        actor: 'user',
        session: 'editor',
        summary: undefined,
      });
      expect(created).toMatchObject({ ok: true });
    },
  };
}

test('a file rewritten during every read is set aside while a pass takes in and saves the other files', async () => {
  const brain = await folderBrain();
  const busy = brain.id('busy.md');
  await brain.edit('busy.md', `${BUSY}\nTyped in the app.\n`);
  await brain.edit('other.md', EDITED);
  await writeFile(join(brain.folder, 'new.md'), 'New.\n');
  brain.rewriteDuringReads('busy.md');

  const pass = await brain.files.reconcile();

  expect(pass.heldNames).toEqual([
    { relPath: 'busy.md', hazard: 'unreadable', kind: 'document', code: 'changed-during-read' },
  ]);
  expect(await brain.disk('other.md')).toBe(EDITED);
  expect(await brain.stored('new.md')).toBe('New.\n');
  expect(brain.id('busy.md')).toBe(busy);
  expect(await brain.disk('busy.md')).not.toContain('Typed in the app.');

  brain.stopRewriting();
  expect((await brain.files.reconcile()).heldNames).toBeUndefined();
  expect(brain.id('busy.md')).toBe(busy);
  const settled = await brain.disk('busy.md');
  expect(settled).toContain('More.');
  expect(settled).toContain('Typed in the app.');
  expect(await brain.stored('busy.md')).toBe(settled);
});

test.each(['document', 'exec'])(
  '%s reports the writer when the file changes during the read and the edit saves afterwards',
  async (via) => {
    const brain = await folderBrain();
    const name = storedDocumentPath('busy.md');
    await brain.edit(name, `${BUSY}\nTyped in the app.\n`);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    brain.rewriteDuringReads(name);
    const answer =
      via === 'document'
        ? await brain.files.settleAfterAgentWrite(name, { intake: true, budgetMs: 5_000 })
        : (await brain.files.settleExecWrites([name], 5_000)).get(name);
    brain.stopRewriting();
    expect(answer).toEqual({ saved: false, reason: 'writing' });
    const outside = await brain.disk(name);
    expect(outside).toContain('More.');
    expect(outside).not.toContain('Typed in the app.');
    await brain.files.reconcile();
    const saved = await brain.disk(name);
    expect(saved.split('More.')).toHaveLength(outside.split('More.').length);
    expect(saved.split('Typed in the app.')).toHaveLength(2);
    expect(await brain.stored(name)).toBe(saved);
  },
);

test('a page whose file changes while its save reads it waits for the next save while the others are written', async () => {
  const brain = await folderBrain();
  await brain.edit('busy.md', `${BUSY}\nTyped in the app.\n`);
  await brain.edit('other.md', EDITED);
  brain.rewriteDuringReads('busy.md');

  expect(await brain.projector.drain()).toEqual({
    settled: 1,
    conflicts: [],
    failedPublications: [
      {
        docId: brain.id('busy.md'),
        relPath: 'busy.md',
        code: 'changed-during-read',
        message: 'Publication file changed while being read',
      },
    ],
  });

  expect(await brain.disk('other.md')).toBe(EDITED);
  expect(await brain.disk('busy.md')).not.toContain('Typed in the app.');
  brain.stopRewriting();
});

test('a file that changes while it is checked against a new page of its name does not end the pass', async () => {
  const brain = await folderBrain();
  await brain.createInApp('busy-too.md');
  await writeFile(join(brain.folder, 'busy-too.md'), 'Written outside.\n');
  await brain.edit('other.md', EDITED);
  brain.rewriteDuringReads('busy-too.md', 1);

  const warn = vi.spyOn(getLogger('local-file-sync'), 'warn');
  onTestFinished(() => warn.mockRestore());
  const pass = await brain.files.reconcile();
  expect(pass.heldNames).toEqual([
    { relPath: 'busy-too.md', hazard: 'unreadable', kind: 'document', code: 'changed-during-read' },
  ]);

  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      outcome: 'held-names',
      heldUnreadable: [{ relPath: 'busy-too.md', code: 'changed-during-read' }],
    }),
    expect.any(String),
  );
  expect(await brain.disk('other.md')).toBe(EDITED);
  expect(await brain.disk('busy-too.md')).toContain('Written outside.');
  brain.stopRewriting();
  await brain.files.reconcile();
  expect(await brain.stored('busy-too.md')).toBe(await brain.disk('busy-too.md'));
});

test("a page whose file is renamed to a new page's name while a program still writes it stays live", async () => {
  const brain = await folderBrain();
  const busy = brain.id('busy.md');
  await brain.createInApp('made.md');
  await brain.edit('busy.md', `${BUSY}\nTyped in the app.\n`);
  await rename(join(brain.folder, 'busy.md'), join(brain.folder, 'made.md'));
  brain.rewriteDuringReads('made.md', 1);

  await brain.files.reconcile();

  brain.stopRewriting();
  expect(brain.id('busy.md')).toBe(busy);
  expect(existsSync(join(brain.folder, 'busy.md'))).toBe(false);
  expect(await brain.disk('made.md')).toContain(BUSY);
});
