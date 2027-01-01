import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, {
  appendFileSync,
  type BigIntStats,
  lstatSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CustodyStore,
  createLinkReplace,
  type DocKey,
  daemonFsAdapter,
  Materializer,
  PublicationFileError,
  type PublicationFsAdapter,
  publicationArtifactPath,
} from '@inkeep/openknowledge-daemon';
import { publishFile, syncFileAndParents } from '@inkeep/openknowledge-native-config';
import { stageFileContent } from '@inkeep/openknowledge-server';
import { MAX_LCS_CELLS } from '@inkeep/openknowledge-server/merge';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { stageTextOnlyContent } from '@inkeep/openknowledge-server/text-only-write';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  type BrainStorageBundle,
  createBrainStorageProviders,
} from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { type NodeBrainDb, openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  isPublicationArtifactOf,
  publicationArtifactPrefix,
} from '../../daemon/src/publication-artifact.test-helper.ts';
import { createBrainContentFilter } from './brain-file-admission.ts';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import { KEPT_VERSION_NOTICE_REASON } from './document-notices.ts';
import { changeAfterBirth, writeBornAfter } from './file-birth.test-helper.ts';
import { reconcileLocalFile } from './file-intake.ts';
import { LocalFileSync, type LocalFileSyncOptions } from './file-sync.ts';
import { GitTransitionDuringPass, type LocalGitFence } from './git-fence.ts';
import { LocalBrainImport } from './import.ts';
import { identifyRoot, inventoryImportedDocs } from './inventory.ts';
import { LocalProjector } from './projector.ts';

function stagingThrough(adapter: PublicationFsAdapter): PublicationFsAdapter {
  const publish = adapter.publish;
  if (publish === undefined) return adapter;
  return {
    ...adapter,
    publish: async (from, to) => {
      if (from.includes('.publication-draft.tmp.')) publishFile(from, to, false);
      else await publish(from, to);
    },
  };
}

const base = 'Accounted version A.\n';
const earlier = 'Earlier canonical version B.\n';
const latest = 'Latest canonical version C.\n';

async function fixture(
  additional: readonly { name: string; content: string }[] = [],
  initialContent = base,
  { birthTimesKnown = false, extension = 'md' } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-projector-recovery-')));
  const resources: {
    db?: NodeBrainDb;
    importer?: LocalBrainImport;
    sync?: LocalFileSync;
    storage?: BrainStorageBundle;
    lease?: Awaited<ReturnType<BrainStorageBundle['lease']['acquire']>>;
  } = {};
  onTestFinished(async () => {
    await resources.sync?.close();
    try {
      await resources.storage?.collaborationPersistence.drain?.(5000);
    } finally {
      try {
        await resources.lease?.release();
      } finally {
        resources.importer?.close();
        resources.db?.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  const folder = join(root, 'content');
  const state = join(root, 'state');
  for (const path of [folder, state]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await mkdir(path);
  }
  const mainFile = `note.${extension}`;
  const target = join(folder, mainFile);
  for (const { name, content } of [{ name: mainFile, content: initialContent }, ...additional]) {
    const path = join(folder, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, { flag: 'wx', flush: true });
    if (birthTimesKnown) await changeAfterBirth(path);
  }
  const databasePath = join(root, 'project.sqlite');
  if (lstatSync(databasePath, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  const db = openNodeSqliteDb(databasePath);
  resources.db = db;
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
  const importer = await LocalBrainImport.open({
    db,
    folder,
    stateDir: state,
    projectId: brainId,
    bindingId,
    generation,
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  });
  resources.importer = importer;
  await importer.stage();
  await importer.activate(async () => {});
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  resources.storage = storage;
  resources.lease = await storage.lease.acquire();
  const rows = (
    await db.query<{
      doc_id: string;
      current_epoch: string;
      name: string;
    }>(
      `SELECT d.doc_id, d.current_epoch, d.name
      FROM docs d JOIN replica r ON d.doc_id = r.doc_id WHERE r.workspace_id = ?`,
      [`${bindingId}:${generation}:1`],
    )
  ).rows;
  const documents = new Map(rows.map((row) => [row.name, { ...row, seq: 1 }]));
  const primary = documents.get(mainFile);
  if (!primary) throw new Error('Missing imported document');
  const key: DocKey = { workspaceId: `${bindingId}:${generation}:1`, docId: primary.doc_id };
  const published: number[] = [];
  const storedPage = (row: { doc_id: string; current_epoch: string }) =>
    storage.transactCanonical((tx) => {
      const page = new Y.Doc();
      try {
        replayDocStateInTransaction(tx, page, parseDocId(row.doc_id), row.current_epoch);
        return { update: Y.encodeStateAsUpdate(page), text: page.getText('source').toString() };
      } finally {
        page.destroy();
      }
    });
  const edit = async (content: string, name = 'note') => {
    const row = documents.get(`${name}.${extension}`);
    if (!row) throw new Error('Missing imported document');
    const stage = extension === 'md' ? stageFileContent : stageTextOnlyContent;
    const bytes = stage((await storedPage(row)).update, content);
    row.seq++;
    await storage.transactCanonical((tx) =>
      appendLogUpdate(tx, {
        docId: parseDocId(row.doc_id),
        epoch: row.current_epoch,
        bytes,
        principal: 'user',
        session: 'editor',
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
    const ticket = (await LocalProjectionJournal.pending(db, bindingId)).at(-1);
    if (!ticket) throw new Error('Missing pending publication');
    expect(Buffer.from(await LocalProjectionJournal.readBytes(db, ticket)).toString('utf8')).toBe(
      content,
    );
    return ticket;
  };
  const projector = (
    fsAdapter?: PublicationFsAdapter,
    logger?: ConstructorParameters<typeof LocalProjector>[0]['logger'],
  ) =>
    new LocalProjector({
      fsAdapter: fsAdapter === undefined ? undefined : stagingThrough(fsAdapter),
      logger,
      db,
      folder,
      bindingId,
      transactCanonical: storage.transactCanonical,
      onPublished: async (ticket) => {
        published.push(ticket.operationId);
      },
    });
  return {
    root,
    folder,
    target,
    db,
    storage,
    key,
    bindingId,
    published,
    edit,
    page: async () => (await storedPage(primary)).text,
    disk: (name = 'note') => readFile(join(folder, `${name}.${extension}`), 'utf8'),
    publication: () =>
      storage.transactCanonical((tx) => CustodyStore.fromTransaction(tx).readPublication(key)),
    projector,
    acceptDisk: async () => {
      const bytes = await readFile(target);
      const entry = lstatSync(target, { bigint: true });
      return storage.transactCanonical((tx) => {
        const head = tx.query<{ current_epoch: string; seq: number }>(
          `SELECT d.current_epoch, COALESCE(MAX(u.seq), 0) AS seq
          FROM docs d LEFT JOIN doc_updates u ON u.doc_id = d.doc_id AND u.epoch = d.current_epoch
          WHERE d.doc_id = ? GROUP BY d.current_epoch`,
          [key.docId],
        ).rows[0];
        if (!head) throw new Error('Missing current document head');
        return reconcileLocalFile(
          tx,
          {
            bindingId,
            generation,
            bindingEpoch: 1,
            docId: parseDocId(key.docId),
            relPath: mainFile,
            bytes,
            fileIdentity: `${entry.dev}:${entry.ino}`,
            expectedHead: { epoch: head.current_epoch, seq: head.seq },
          },
          undefined,
        );
      });
    },
    files: async (
      activeProjector: LocalFileSyncOptions['projector'] = projector(),
      publishResident: (docId: string) => Promise<void> = async () => undefined,
      filter: LocalFileSyncOptions['filter'] = {
        isExcluded: () => false,
        isDirExcluded: (path) => path === '.openknowledge',
      },
      gitFence?: LocalFileSyncOptions['gitFence'],
    ) => {
      const sync = new LocalFileSync({
        db,
        storage,
        root: await identifyRoot(folder),
        bindingId,
        filter,
        projector: activeProjector,
        publishResident,
        ...(gitFence === undefined ? {} : { gitFence }),
      });
      resources.sync = sync;
      return sync;
    },
  };
}

function gatedProjector(f: Awaited<ReturnType<typeof fixture>>) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let waiting = true;
  const projector = new LocalProjector({
    db: f.db,
    bindingId: f.bindingId,
    folder: f.folder,
    transactCanonical: async (body) => {
      if (waiting) {
        waiting = false;
        reached.resolve();
        await release.promise;
      }
      return f.storage.transactCanonical(body);
    },
  });
  return {
    projector,
    enter: (operation: Promise<unknown>) =>
      Promise.race([
        reached.promise,
        operation.then(() => {
          throw new Error('Operation finished before its fixture gate');
        }),
      ]),
    release: () => release.resolve(),
    finish: async (operations: readonly Promise<unknown>[]) => {
      release.resolve();
      await Promise.allSettled(operations);
    },
  };
}

async function importedFile(f: Awaited<ReturnType<typeof fixture>>, relPath: string) {
  for await (const file of inventoryImportedDocs(await identifyRoot(f.folder), {
    isExcluded: () => false,
    isDirExcluded: () => false,
  }))
    if (file.relPath === relPath) return file;
  throw new Error('Fixture inventory did not contain the requested file');
}

test('concurrent drains share the first skip option and leave its skipped ticket pending', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const g = gatedProjector(f);
  const operations: Promise<unknown>[] = [];
  try {
    const first = g.projector.drain({ skip: (path) => path === 'note.md' });
    operations.push(first);
    await g.enter(first);
    const second = g.projector.drain({ skip: () => false });
    operations.push(second);
    g.release();
    expect(await first).toEqual({ settled: 0, conflicts: [] });
    expect(await second).toEqual({ settled: 0, conflicts: [] });
    expect(await f.disk()).toBe(base);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
    expect(await g.projector.drain()).toEqual({ settled: 1, conflicts: [] });
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  } finally {
    await g.finish(operations);
  }
});

test('concurrent recoveries share the first skip option and retain its owned publication', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const interruption = new Error('Interrupted after the staged fixture write');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        writeFile: async (path, content, options) => {
          await daemonFsAdapter.writeFile(path, content, options);
          throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const owned = await f.publication();
  if (owned === null) throw new Error('Expected the interrupted publication');
  const g = gatedProjector(f);
  const operations: Promise<unknown>[] = [];
  try {
    const first = g.projector.recoverOwnedPublications({ skip: (path) => path === 'note.md' });
    operations.push(first);
    await g.enter(first);
    const second = g.projector.recoverOwnedPublications({ skip: () => false });
    operations.push(second);
    g.release();
    expect(await first).toEqual({ settled: 0, conflicts: [] });
    expect(await second).toEqual({ settled: 0, conflicts: [] });
    expect((await f.publication())?.id).toBe(owned.id);
    expect(await f.disk()).toBe(base);
    await g.projector.recoverOwnedPublications();
    expect(await f.publication()).toBeNull();
    expect(await f.disk()).toBe(base);
    await g.projector.drain();
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  } finally {
    await g.finish(operations);
  }
});

test('each admission retains its own owner while projection and recovery wait behind it', async () => {
  const f = await fixture();
  await f.edit(earlier);
  await f.projector().drain();
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  const destination = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted after fixture rename publication');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === destination) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const file = await importedFile(f, 'renamed.md');
  const owned = await f.publication();
  if (owned === null) throw new Error('Expected the interrupted rename publication');
  const g = gatedProjector(f);
  const operations: Promise<unknown>[] = [];
  const order: string[] = [];
  try {
    const first = g.projector.admitPublicationDestination(file, f.key.docId).then((result) => {
      order.push('owned admission');
      return result;
    });
    operations.push(first);
    await g.enter(first);
    const second = g.projector.admitPublicationDestination(file, randomUUID()).then((result) => {
      order.push('foreign admission');
      return result;
    });
    const drain = g.projector.drain({ skip: (path) => path === 'renamed.md' }).then((result) => {
      order.push('drain');
      return result;
    });
    const recovery = g.projector
      .recoverOwnedPublications({ skip: (path) => path === 'renamed.md' })
      .then((result) => {
        order.push('recovery');
        return result;
      });
    operations.push(second, drain, recovery);
    g.release();
    expect(await first).toEqual({ kind: 'accounted', docId: f.key.docId });
    expect(await second).toEqual({ kind: 'unrelated' });
    expect(await drain).toEqual({ settled: 0, conflicts: [] });
    expect(await recovery).toEqual({ settled: 0, conflicts: [] });
    expect(order).toEqual(['owned admission', 'foreign admission', 'drain', 'recovery']);
    expect((await f.publication())?.id).toBe(owned.id);
    expect(await readFile(destination, 'utf8')).toBe(earlier);
  } finally {
    await g.finish(operations);
  }
});

test('recovery and admission complete after the active projection pass', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const file = await importedFile(f, 'note.md');
  const g = gatedProjector(f);
  const operations: Promise<unknown>[] = [];
  const order: string[] = [];
  try {
    const first = g.projector.drain().then((result) => {
      order.push('drain');
      return result;
    });
    operations.push(first);
    await g.enter(first);
    const recovery = g.projector.recoverOwnedPublications().then((result) => {
      order.push('recovery');
      return result;
    });
    const admission = g.projector.admitPublicationDestination(file, f.key.docId).then((result) => {
      order.push('admission');
      return result;
    });
    operations.push(recovery, admission);
    g.release();
    expect(await first).toEqual({ settled: 1, conflicts: [] });
    expect(await recovery).toEqual({ settled: 0, conflicts: [] });
    expect(await admission).toEqual({ kind: 'unrelated' });
    expect(order).toEqual(['drain', 'recovery', 'admission']);
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  } finally {
    await g.finish(operations);
  }
});

test('waiting operations receive the original binding failure and a later call can proceed', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const file = await importedFile(f, 'note.md');
  const g = gatedProjector(f);
  const operations: Promise<unknown>[] = [];
  const rejection = (operation: Promise<unknown>) =>
    operation.then(
      () => {
        throw new Error('Expected the paused binding to refuse the operation');
      },
      (error: unknown) => error,
    );
  try {
    const active = g.projector.drain();
    const first = rejection(active);
    operations.push(first);
    await g.enter(active);
    const recovery = rejection(g.projector.recoverOwnedPublications());
    const admission = rejection(g.projector.admitPublicationDestination(file, f.key.docId));
    operations.push(recovery, admission);
    await f.db.query("UPDATE local_projection_bindings SET state = 'paused' WHERE binding_id = ?", [
      f.bindingId,
    ]);
    g.release();
    const failure = await first;
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: 'Local project binding is not active' });
    expect(await recovery).toBe(failure);
    expect(await admission).toBe(failure);
    const later = await rejection(g.projector.recoverOwnedPublications());
    expect(later).toMatchObject({ message: 'Local project binding is not active' });
    expect(later).not.toBe(failure);
    await f.db.query("UPDATE local_projection_bindings SET state = 'active' WHERE binding_id = ?", [
      f.bindingId,
    ]);
    expect(await g.projector.drain()).toEqual({ settled: 1, conflicts: [] });
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  } finally {
    await g.finish(operations);
  }
});

test.each(['capture', 'publication'] as const)(
  'recovery after %s publishes the current revision without settling a superseded ticket',
  async (boundary) => {
    const f = await fixture();
    const prior = await f.edit(earlier);
    await f.db.query(
      boundary === 'capture'
        ? `CREATE TRIGGER interrupt_publication BEFORE UPDATE ON pending_op
          WHEN NEW.op_id = 'ok:publication:v1'
            AND json_extract(CAST(NEW.payload AS TEXT), '$.phase') = 'captured'
          BEGIN SELECT RAISE(ABORT, 'publication checkpoint unavailable'); END`
        : `CREATE TRIGGER interrupt_publication BEFORE UPDATE ON local_projection_obligations
          BEGIN SELECT RAISE(ABORT, 'publication checkpoint unavailable'); END`,
    );
    await expect(f.projector().drain()).rejects.toThrow('publication checkpoint unavailable');
    expect((await f.publication())?.seq).toBe(prior.operationId);
    await f.db.query('DROP TRIGGER interrupt_publication');
    const current = await f.edit(latest);
    await f.storage.transactCanonical((tx) => {
      tx.query('UPDATE local_projection_obligations SET superseded_by = ? WHERE operation_id = ?', [
        current.operationId,
        prior.operationId,
      ]);
    });
    const pass = await f.projector().drain();
    expect(pass, JSON.stringify({ root: f.root, boundary })).toEqual({ settled: 1, conflicts: [] });
    expect(await f.disk()).toBe(latest);
    expect(await f.publication()).toBeNull();
    expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
    expect(
      (
        await f.db.query<{ settled_at: number | null }>(
          'SELECT settled_at FROM local_projection_obligations WHERE operation_id = ?',
          [prior.operationId],
        )
      ).rows[0]?.settled_at,
    ).toBeNull();
    expect(await LocalProjectionJournal.isSettled(f.db, current)).toBe(true);
    expect(f.published).toEqual([current.operationId]);
  },
);

test('recovery retires a completed publication when no projection ticket remains pending', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  await f.db.query(`CREATE TRIGGER interrupt_retirement BEFORE DELETE ON pending_op
    WHEN OLD.op_id = 'ok:publication:v1'
    BEGIN SELECT RAISE(ABORT, 'publication retirement unavailable'); END`);
  await expect(f.projector().drain()).rejects.toThrow('publication retirement unavailable');
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
  expect((await f.publication())?.seq).toBe(ticket.operationId);
  await f.db.query('DROP TRIGGER interrupt_retirement');
  expect(await f.projector().drain()).toEqual({ settled: 0, conflicts: [] });
  expect(await f.publication(), JSON.stringify({ root: f.root })).toBeNull();
  expect(await f.disk()).toBe(earlier);
  expect(f.published).toEqual([]);
});

test('a publication recovered after a stop before it settled records the published file with its birth time', async () => {
  const f = await fixture();
  await changeAfterBirth(f.folder);
  const ticket = await f.edit(earlier);
  await f.db.query(`CREATE TRIGGER interrupt_settlement BEFORE UPDATE OF settled_at ON local_projection_obligations
    WHEN NEW.settled_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'settlement unavailable'); END`);
  await expect(f.projector().drain()).rejects.toThrow('settlement unavailable');
  expect(await f.disk()).toBe(earlier);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
  await f.db.query('DROP TRIGGER interrupt_settlement');
  await f.projector().recoverOwnedPublications();

  const published = lstatSync(f.target, { bigint: true });
  expect(
    (
      await f.db.query<{ file_identity: string | null; file_birth: string | null }>(
        'SELECT file_identity, file_birth FROM doc_mapping WHERE workspace_id = ? AND doc_id = ?',
        [f.key.workspaceId, f.key.docId],
      )
    ).rows,
  ).toEqual([
    {
      file_identity: `${published.dev}:${published.ino}`,
      file_birth: String(published.birthtimeNs),
    },
  ]);
});

test.each([
  ['', undefined],
  [' and takes the words that still waited', latest],
])(
  'a file renamed after a stop before its save settled stays the same page%s',
  async (_, waiting) => {
    const f = await fixture();
    await f.edit(earlier);
    await f.db.query(`CREATE TRIGGER interrupt_settlement BEFORE UPDATE OF settled_at ON local_projection_obligations
    WHEN NEW.settled_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'settlement unavailable'); END`);
    await expect(f.projector().drain()).rejects.toThrow('settlement unavailable');
    expect(await f.disk()).toBe(earlier);
    await f.db.query('DROP TRIGGER interrupt_settlement');
    if (waiting !== undefined) await f.edit(waiting);
    await rename(f.target, join(f.folder, 'renamed.md'));

    const sync = await f.files();
    for (let pass = 0; pass < 2; pass += 1) await sync.reconcile();

    expect(f.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(f.key.docId);
    expect(f.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeUndefined();
    expect(await readdir(f.folder)).toEqual(['renamed.md']);
    expect(await f.disk('renamed')).toBe(waiting ?? earlier);
  },
);

test.each(
  (['existing path', 'renamed path'] as const).flatMap((destination) =>
    (['in place', 'atomically'] as const).map((save) => ({ destination, save })),
  ),
)(
  'a save $save after publication at the $destination keeps its ticket pending and its neighbor moving',
  async ({ destination, save }) => {
    const healthyNext = 'The healthy document continues to project.\n';
    const outside = 'The folder save following the visible publication.\n';
    const f = await fixture([{ name: 'healthy.md', content: base }]);
    let heldTicket = await f.edit(earlier);
    const moving = destination === 'renamed path';
    if (moving) {
      expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
      expect(await f.disk()).toBe(earlier);
      expect(
        await f.storage.docRegistry.rename({
          scope: 'doc',
          from: storedDocumentPath('note.md'),
          to: storedDocumentPath('renamed.md'),
          attribution: { actor: 'user', session: 'editor', summary: undefined },
        }),
      ).toMatchObject({ ok: true });
      const renamed = (await LocalProjectionJournal.pending(f.db, f.bindingId))
        .filter((ticket) => ticket.docId === f.key.docId)
        .at(-1);
      if (renamed === undefined) throw new Error('Missing renamed publication');
      heldTicket = renamed;
    }
    const target = join(f.folder, heldTicket.relPath);
    const healthyTicket = await f.edit(healthyNext, 'healthy');
    const priorPublished = [...f.published];
    const publish = daemonFsAdapter.publish;
    if (publish === undefined) throw new Error('Missing production publication seam');
    let saved = false;
    const projector = f.projector({
      ...daemonFsAdapter,
      publish: async (from, to) => {
        await publish(from, to);
        if (saved || to !== target) return;
        expect(await readFile(target, 'utf8')).toBe(earlier);
        if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error('Fixture writes refuse symlinks');
        if (save === 'in place') await writeFile(target, outside, { flush: true });
        else {
          const temporary = `${target}.tmp.${randomUUID()}`;
          if (lstatSync(temporary, { throwIfNoEntry: false })?.isSymbolicLink())
            throw new Error('Fixture writes refuse symlinks');
          await writeFile(temporary, outside, { flag: 'wx', flush: true });
          await rename(temporary, target);
        }
        saved = true;
      },
    });
    expect(await projector.drain()).toEqual({ settled: 1, conflicts: [f.key.docId] });
    expect(saved).toBe(true);
    expect(await readFile(target, 'utf8')).toBe(outside);
    expect(await LocalProjectionJournal.isSettled(f.db, heldTicket)).toBe(false);
    expect(await LocalProjectionJournal.isSettled(f.db, healthyTicket)).toBe(true);
    expect(await f.disk('healthy')).toBe(healthyNext);
    expect(f.published).toEqual([...priorPublished, healthyTicket.operationId]);
    expect(
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      ),
    ).toContainEqual(expect.objectContaining({ ours: outside, theirs: earlier }));
    if (moving) {
      expect(await f.disk()).toBe(earlier);
      expect(await f.publication()).toMatchObject({
        sourceRemoval: { relPath: 'note.md', completed: false },
      });
    }
    expect(await f.projector().recoverOwnedPublications()).toEqual({
      settled: 0,
      conflicts: [f.key.docId],
    });
    expect(await LocalProjectionJournal.isSettled(f.db, heldTicket)).toBe(false);
    expect(await readFile(target, 'utf8')).toBe(outside);
    if (moving) expect(await f.disk()).toBe(earlier);
  },
);

test('a late outside save holds its document while a later healthy publication completes', async () => {
  const healthyBase = 'Healthy document before projection.\n';
  const healthyNext = 'Healthy document after projection.\n';
  const outside = 'Outside save after the publication check.\n';
  const f = await fixture([{ name: 'healthy.md', content: healthyBase }]);
  const heldTicket = await f.edit(earlier);
  const healthyTicket = await f.edit(healthyNext, 'healthy');
  expect(heldTicket.operationId).toBeLessThan(healthyTicket.operationId);
  let savedOutside = false;
  const projector = f.projector({
    ...daemonFsAdapter,
    unlink: async (path) => {
      await unlink(path);
      if (!savedOutside && path.startsWith(publicationArtifactPrefix(f.target, 'capture'))) {
        expect(await f.disk()).toBe(earlier);
        if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error('Fixture writes refuse symlinks');
        await writeFile(f.target, outside, { flush: true });
        savedOutside = true;
      }
    },
  });
  const outcome = await projector.drain().then(
    (pass) => ({ kind: 'completed', pass }),
    (error: unknown) => ({ kind: 'aborted', error: String(error) }),
  );
  expect(savedOutside).toBe(true);
  expect(await f.disk()).toBe(outside);
  expect(await LocalProjectionJournal.isSettled(f.db, heldTicket)).toBe(false);
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(conflicts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        reason: 'changed-during-publication',
        ours: outside,
        theirs: earlier,
      }),
    ]),
  );
  expect(
    {
      outcome,
      healthyDisk: await f.disk('healthy'),
      healthySettled: await LocalProjectionJournal.isSettled(f.db, healthyTicket),
      published: f.published,
    },
    JSON.stringify({ root: f.root, savedOutside }),
  ).toEqual({
    outcome: { kind: 'completed', pass: { settled: 1, conflicts: [f.key.docId] } },
    healthyDisk: healthyNext,
    healthySettled: true,
    published: [healthyTicket.operationId],
  });
});

test('file sync recovers an interrupted displacement before classifying the missing target', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const interruption = new Error('Interrupted after owned displacement');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const publication = await f.publication();
  if (!publication) throw new Error('Missing interrupted publication');
  expect(publication.seq).toBe(ticket.operationId);
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  expect(await readFile(publicationArtifactPath(f.target, publication, 'capture'), 'utf8')).toBe(
    base,
  );
  const pass = await (await f.files()).reconcile();
  expect(
    {
      pass,
      disk: lstatSync(f.target, { throwIfNoEntry: false }) ? await f.disk() : null,
      settled: await LocalProjectionJournal.isSettled(f.db, ticket),
    },
    JSON.stringify({ root: f.root, publication }),
  ).toMatchObject({
    pass: { namespaceChanges: [], conflicts: [], projection: { settled: 1, conflicts: [] } },
    disk: earlier,
    settled: true,
  });
});

async function stopWhenMovedAside(
  f: Awaited<ReturnType<typeof fixture>>,
  file: string,
  step: 'moved' | 'about to move' = 'moved',
): Promise<string> {
  const reached = Promise.withResolvers<string>();
  const stopped = f.projector({
    ...daemonFsAdapter,
    rename: async (from, to) => {
      if (from !== file || step === 'moved') await daemonFsAdapter.rename(from, to);
      if (from !== file) return;
      reached.resolve(to);
      await new Promise<never>(() => undefined);
    },
  });
  return Promise.race([
    reached.promise,
    stopped.drain().then(() => {
      throw new Error('The original file was not moved aside');
    }),
  ]);
}

const publications = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).listPublications(f.key.workspaceId),
  );

async function projectorBesideNested(
  f: Awaited<ReturnType<typeof fixture>>,
  folder: string,
  fsAdapter: PublicationFsAdapter = daemonFsAdapter,
) {
  const filter = await createBrainContentFilter({
    projectDir: f.folder,
    contentDir: f.folder,
    excludedRoots: [folder],
  });
  expect(filter.isDirExcluded('team')).toBe(true);
  return new LocalProjector({
    db: f.db,
    bindingId: f.bindingId,
    folder: f.folder,
    fsAdapter,
    transactCanonical: f.storage.transactCanonical,
    createWalkSnapshot: () => filter.createDiscoverySnapshot(),
  });
}

test.each([
  ['two-step save', earlier],
  ['deletion', base],
])(
  'a %s interrupted before its folder became nested recovers the page at its own name',
  async (operation, expected) => {
    const f = await fixture([{ name: 'team/page.md', content: base }]);
    const folder = join(f.folder, 'team');
    const file = join(folder, 'page.md');
    if (operation === 'deletion')
      await f.db.query('UPDATE docs SET deleted_at = ? WHERE name = ?', [Date.now(), 'page.md']);
    else await f.edit(earlier, 'page');
    const [ticket] = await LocalProjectionJournal.pending(f.db, f.bindingId);
    if (!ticket) throw new Error('Missing publication');
    expect(ticket.deleted).toBe(operation === 'deletion');
    const capture = await stopWhenMovedAside(f, file);
    expect(await readFile(capture, 'utf8')).toBe(base);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });

    const projector = await projectorBesideNested(f, folder);
    await projector.drain();
    expect(await readFile(file, 'utf8')).toBe(expected);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  },
);

test.each([
  ['page.md', 'about to move', base],
  ['page.md', 'moved', base],
  ['team/renamed.md', 'moved', 'Words another app saved.\n'],
] as const)(
  'a move to %s that stopped with its original %s aside keeps that file once its folder is nested',
  async (to, step, text) => {
    const f = await fixture([{ name: 'team/page.md', content: base }]);
    const folder = join(f.folder, 'team');
    const file = join(folder, 'page.md');
    const before = lstatSync(file, { bigint: true });
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('team/page.md'),
        to: storedDocumentPath(to),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const aside = await stopWhenMovedAside(f, file, step);
    expect(await readFile(join(f.folder, to), 'utf8')).toBe(base);
    if (text !== base) await writeFile(aside, text);

    const projector = await projectorBesideNested(f, folder);
    await projector.drain();
    await projector.drain();
    expect(await readFile(file, 'utf8')).toBe(text);
    expect(lstatSync(file, { bigint: true }).ino).toBe(before.ino);
    expect(await readFile(join(f.folder, to), 'utf8')).toBe(base);
    expect(await publications(f)).toEqual([]);
  },
);

test.each(['deleted', 'moved'])(
  'a stuck move whose page was then %s leaves the file it had placed in a nested brain',
  async (left) => {
    const f = await fixture([
      { name: 'page.md', content: base },
      { name: 'team/other.md', content: base },
    ]);
    const folder = join(f.folder, 'team');
    const placed = join(folder, 'page.md');
    const move = async (from: string, to: string) =>
      expect(
        await f.storage.docRegistry.rename({
          scope: 'doc',
          from: storedDocumentPath(from),
          to: storedDocumentPath(to),
          attribution: { actor: 'user', session: 'editor', summary: undefined },
        }),
      ).toMatchObject({ ok: true });
    await move('page.md', 'team/page.md');
    const stopped = f.projector({
      ...daemonFsAdapter,
      publish: async (from, to) => {
        await link(from, to);
        await rm(from);
        if (to === placed) throw new Error('Interrupted after the moved page landed');
      },
    });
    await expect(stopped.drain()).rejects.toThrow('Interrupted');
    await writeFile(join(f.folder, 'page.md'), 'Words another app saved.\n');
    expect((await f.projector().drain()).conflicts).toHaveLength(1);
    const before = lstatSync(placed, { bigint: true });
    if (left === 'moved') await move('team/page.md', 'free.md');
    else await f.db.query('UPDATE docs SET deleted_at = ? WHERE name = ?', [Date.now(), 'page.md']);

    const taken: string[] = [];
    const projector = await projectorBesideNested(f, folder, {
      ...daemonFsAdapter,
      rename: async (from, to) => {
        if (from === placed) taken.push(to);
        await daemonFsAdapter.rename(from, to);
      },
    });
    await projector.drain();
    await projector.drain();
    expect.soft(taken).toEqual([]);
    expect(await publications(f)).toEqual([]);
    expect(await readFile(placed, 'utf8')).toBe(base);
    expect(lstatSync(placed, { bigint: true }).ino).toBe(before.ino);
  },
);

test.each([
  ['team/renamed.md', 'words its new owner wrote'],
  ['team/renamed.md', 'a folder'],
  ['renamed.md', 'a folder, while the page has moved on'],
] as const)(
  'a stopped move to %s gives its original back to a nested brain when the new name holds %s',
  async (to, obstacle) => {
    const f = await fixture([{ name: 'team/page.md', content: base }]);
    const folder = join(f.folder, 'team');
    const file = join(folder, 'page.md');
    const destination = join(f.folder, to);
    const before = lstatSync(file, { bigint: true });
    const move = async (from: string, target: string) =>
      expect(
        await f.storage.docRegistry.rename({
          scope: 'doc',
          from: storedDocumentPath(from),
          to: storedDocumentPath(target),
          attribution: { actor: 'user', session: 'editor', summary: undefined },
        }),
      ).toMatchObject({ ok: true });
    await move('team/page.md', to);
    await stopWhenMovedAside(f, file);
    if (obstacle === 'words its new owner wrote') await writeFile(destination, 'Their words.\n');
    else {
      await rm(destination);
      await mkdir(destination);
    }
    if (obstacle === 'a folder, while the page has moved on') await move(to, 'free.md');

    const projector = await projectorBesideNested(f, folder);
    await projector.drain();
    expect(await readFile(file, 'utf8')).toBe(base);
    expect(lstatSync(file, { bigint: true }).ino).toBe(before.ino);
    if (obstacle === 'words its new owner wrote')
      expect(await readFile(destination, 'utf8')).toBe('Their words.\n');
  },
);

test.each(['another file', 'its own second name'])(
  'a file set aside for a deletion is not lost when a nested brain has %s at its name',
  async (occupant) => {
    const f = await fixture([{ name: 'team/page.md', content: base }]);
    const folder = join(f.folder, 'team');
    const file = join(folder, 'page.md');
    const before = lstatSync(file, { bigint: true });
    await f.db.query('UPDATE docs SET deleted_at = ? WHERE name = ?', [Date.now(), 'page.md']);
    const capture = await stopWhenMovedAside(f, file);
    if (occupant === 'another file') await writeFile(file, 'Their newer page.\n');
    else await link(capture, file);

    const projector = await projectorBesideNested(f, folder);
    await projector.drain();
    if (occupant === 'another file') {
      expect(await readFile(file, 'utf8')).toBe('Their newer page.\n');
      expect(lstatSync(capture, { bigint: true }).ino).toBe(before.ino);
    } else {
      expect(lstatSync(file, { bigint: true })).toMatchObject({ ino: before.ino, nlink: 1n });
      expect(lstatSync(capture, { throwIfNoEntry: false })).toBeUndefined();
    }
    expect(await publications(f)).toEqual([]);
  },
);

test('a file set aside for a deletion waits under its hidden name while a folder stands at its own name in a nested brain', async () => {
  const f = await fixture([{ name: 'team/page.md', content: base }]);
  const folder = join(f.folder, 'team');
  const file = join(folder, 'page.md');
  await f.db.query('UPDATE docs SET deleted_at = ? WHERE name = ?', [Date.now(), 'page.md']);
  const capture = await stopWhenMovedAside(f, file);
  await mkdir(file);

  const projector = await projectorBesideNested(f, folder);
  await projector.drain();
  expect(await readFile(capture, 'utf8')).toBe(base);
  await rm(file, { recursive: true });
  await projector.drain();
  expect(await readFile(file, 'utf8')).toBe(base);
});

test.each(['consumer', 'projector'] as const)(
  '%s recovers the exact owned hardlink pair left by interrupted publication',
  async (surface) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);
    const interruption = new Error('Interrupted between native publication link and unlink');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            if (lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink())
              throw new Error('Fixture writes refuse symlinks');
            await link(from, to);
            throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    const publication = await f.publication();
    if (!publication) throw new Error('Missing interrupted publication');
    const stage = publicationArtifactPath(f.target, publication, 'stage');
    const targetStat = lstatSync(f.target, { bigint: true });
    const stageStat = lstatSync(stage, { bigint: true });
    expect(targetStat.nlink).toBe(2n);
    expect(stageStat.nlink).toBe(2n);
    expect(`${targetStat.dev}:${targetStat.ino}`).toBe(publication.stagedIdentity);
    expect(`${stageStat.dev}:${stageStat.ino}`).toBe(publication.stagedIdentity);
    const outcome = await (surface === 'consumer'
      ? (await f.files()).reconcile()
      : f.projector().drain()
    ).then(
      () => ({ kind: 'completed' }),
      (error: unknown) => ({ kind: 'refused', error: String(error) }),
    );
    expect(
      {
        outcome,
        links: lstatSync(f.target).nlink,
        disk: await f.disk(),
        settled: await LocalProjectionJournal.isSettled(f.db, ticket),
        publication: await f.publication(),
      },
      JSON.stringify({ root: f.root, surface, outcome }),
    ).toMatchObject({
      outcome: { kind: 'completed' },
      links: 1,
      disk: earlier,
      settled: true,
      publication: null,
    });
  },
);

test.each(['no server has opened since', 'an earlier version refused it since'] as const)(
  'a page whose save stopped while its temporary file had two names is saved by the next server when %s',
  async (since) => {
    const f = await fixture();
    await f.edit(earlier);
    const linked = Promise.withResolvers<void>();
    void new LocalProjector({
      db: f.db,
      folder: f.folder,
      bindingId: f.bindingId,
      transactCanonical: f.storage.transactCanonical,
      fsAdapter: {
        ...daemonFsAdapter,
        publish: async (from, to) => {
          await link(from, to);
          linked.resolve();
          await new Promise(() => {});
        },
      },
    }).drain();
    await linked.promise;
    const stopped = await f.publication();
    if (stopped === null) throw new Error('Expected an interrupted publication');
    expect(
      (['draft', 'stage'] as const).map(
        (source) => lstatSync(publicationArtifactPath(f.target, stopped, source)).nlink,
      ),
    ).toEqual([2, 2]);
    expect(await f.disk()).toBe(base);
    if (since === 'an earlier version refused it since')
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).recordConflict(
          f.key,
          {
            reason: 'publication-recovery-refused:path-refusal',
            base,
            ours: base,
            theirs: earlier,
          },
          stopped.seq,
        ),
      );
    const typedSince = await f.edit(latest);

    const pass = await f.projector().drain();

    expect(pass.conflicts).toEqual([]);
    expect(await f.disk()).toBe(latest);
    expect(await LocalProjectionJournal.isSettled(f.db, typedSince)).toBe(true);
    expect(await f.publication()).toBeNull();
    expect(
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      ),
    ).toEqual([]);
    expect((await readdir(f.folder)).filter((name) => name.startsWith('.ok-'))).toEqual([]);
  },
);

test.each(['directory', 'symlink'] as const)(
  'an unreadable publication target that became a %s holds only its document',
  async (entry) => {
    const f = await fixture([{ name: 'healthy.md', content: base }]);
    const blocked = await f.edit(earlier);
    const interruption = new Error('Interrupted after retaining the original file');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            if (from === f.target) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    const publication = await f.publication();
    if (publication === null) throw new Error('Expected an interrupted publication');
    const capture = publicationArtifactPath(f.target, publication, 'capture');
    const unrelated = join(f.root, 'unrelated.md');
    if (lstatSync(unrelated, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(unrelated, latest, { flag: 'wx', flush: true });
    if (entry === 'directory') await mkdir(f.target);
    else await symlink(unrelated, f.target);
    const healthy = await f.edit(latest, 'healthy');

    const pass = await f.projector().drain();

    expect(pass).toEqual({ settled: 1, conflicts: [f.key.docId] });
    expect(await f.disk('healthy')).toBe(latest);
    expect(await LocalProjectionJournal.isSettled(f.db, healthy)).toBe(true);
    expect(await LocalProjectionJournal.isSettled(f.db, blocked)).toBe(false);
    expect(await f.publication()).toMatchObject({ id: publication.id });
    expect(await readFile(capture, 'utf8')).toBe(base);
    expect(await readFile(unrelated, 'utf8')).toBe(latest);
    expect(lstatSync(f.target).isSymbolicLink()).toBe(entry === 'symlink');
    expect(
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      ),
    ).toContainEqual(expect.objectContaining({ ours: base, theirs: earlier }));
  },
);

test('publication recovery still refuses a replacement brain root', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const projector = f.projector();
  const retainedRoot = join(f.root, 'retained-content');
  if (lstatSync(retainedRoot, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await rename(f.folder, retainedRoot);
  await mkdir(f.folder);

  await expect(projector.recoverOwnedPublications()).rejects.toMatchObject({
    name: 'BrainFolderGoneError',
    reason: 'replaced',
  });
  expect(await readFile(join(retainedRoot, 'note.md'), 'utf8')).toBe(base);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
});

test('publication recovery propagates a folder-wide storage failure', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const interruption = new Error('Interrupted after retaining the original file');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const publication = await f.publication();
  const failure = Object.assign(new Error('Storage is full'), { code: 'ENOSPC' });

  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async () => {
          throw failure;
        },
      })
      .recoverOwnedPublications(),
  ).rejects.toBe(failure);
  expect(await f.publication()).toMatchObject({ id: publication?.id });
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
});

test('a folder that cannot publish keeps its file in place and projects once publication works', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const unsupported = Object.assign(new Error('Operation not permitted (os error 1)'), {
    code: 'GenericFailure',
  });

  const held = await new LocalProjector({
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async () => {
        throw unsupported;
      },
    },
    db: f.db,
    folder: f.folder,
    bindingId: f.bindingId,
    transactCanonical: f.storage.transactCanonical,
    onPublished: async () => undefined,
  }).drain();
  expect(held.failedPublications).toEqual([
    {
      docId: f.key.docId,
      relPath: ticket.relPath,
      code: 'GenericFailure',
      message: 'Operation not permitted (os error 1)',
    },
  ]);
  expect.soft(await f.disk()).toBe(base);
  expect
    .soft((await readdir(f.folder)).filter((name) => name.includes('.publication-')))
    .toEqual([]);
  expect.soft(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);

  expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
  expect(await f.disk()).toBe(earlier);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
});

const codedFailure = (code: string) =>
  Object.assign(new Error(`Recovery failed with ${code}`), { code });

test.each([
  {
    name: 'EPERM',
    failure: codedFailure('EPERM'),
    kind: 'not-permitted',
    retained: false,
    unwritten: true,
  },
  {
    name: 'EACCES',
    failure: codedFailure('EACCES'),
    kind: 'access-denied',
    retained: false,
    unwritten: true,
  },
  {
    name: 'ENOENT',
    failure: codedFailure('ENOENT'),
    kind: 'not-found',
    retained: false,
    unwritten: true,
  },
  {
    name: 'ENOTDIR',
    failure: codedFailure('ENOTDIR'),
    kind: 'not-directory',
    retained: true,
    unwritten: false,
  },
  {
    name: 'EISDIR',
    failure: codedFailure('EISDIR'),
    kind: 'is-directory',
    retained: true,
    unwritten: false,
  },
  {
    name: 'ELOOP',
    failure: codedFailure('ELOOP'),
    kind: 'symlink-cycle',
    retained: true,
    unwritten: false,
  },
  {
    name: 'changed-during-read',
    failure: new PublicationFileError(
      'changed-during-read',
      'Publication file changed while being read',
    ),
    kind: 'changed-during-read',
    retained: false,
    unwritten: true,
  },
  {
    name: 'non-regular target',
    failure: new PublicationFileError(
      'not-regular-file',
      'Publication target is not a regular file',
    ),
    kind: 'not-regular-file',
    retained: true,
    unwritten: false,
  },
])(
  'a $name recovery failure is logged, retained only when it cannot clear on its own, and released once recovery succeeds',
  async ({ name, failure, kind, retained, unwritten }) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);
    const interruption = new Error('Interrupted after retaining the original file');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            if (from === f.target) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    const warn = vi.fn();

    expect(
      await f
        .projector(
          {
            ...daemonFsAdapter,
            publish: async () => {
              throw failure;
            },
          },
          { warn },
        )
        .recoverOwnedPublications(),
    ).toEqual({
      settled: 0,
      conflicts: [f.key.docId],
      ...(unwritten
        ? {
            failedPublications: [
              {
                docId: f.key.docId,
                relPath: 'note.md',
                code: name,
                message: failure.message,
              },
            ],
          }
        : {}),
    });
    const reasons = async () =>
      (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason);
    expect(await reasons()).toEqual(retained ? [`publication-recovery-refused:${kind}`] : []);

    expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
    expect(await f.disk()).toBe(earlier);
    expect(await reasons()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ docId: f.key.docId, relPath: 'note.md', err: failure }),
      expect.any(String),
    );
  },
);

test.each([
  ['own publication files', 'unlink'],
  ['sync of its new name', 'sync'],
] as const)(
  "a fault on a stopped rename's %s, after another app rewrote its new name and the page moved on, is recorded as a refusal and released once it clears",
  async (_where, faulting) => {
    const f = await fixture();
    const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    const destination = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted after the renamed page landed');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === destination) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    const outside = 'Another app rewrote the new name.\n';
    await writeFile(destination, outside, { flush: true });
    const sync = await f.files(f.projector());
    await sync.reconcile();
    const reasons = async () =>
      (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason);
    expect(await reasons()).toContain('publication-destination-changed');
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('renamed.md'),
        to: storedDocumentPath('free.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    const faulted: string[] = [];
    const faulty = f.projector({
      ...daemonFsAdapter,
      unlink: async (path) => {
        if (faulting === 'unlink' && path.includes('.publication-')) {
          faulted.push(path);
          throw codedFailure('EISDIR');
        }
        await unlink(path);
      },
      sync: async (path) => {
        if (faulting === 'sync' && path === destination) {
          faulted.push(path);
          throw codedFailure('EISDIR');
        }
        syncFileAndParents(path);
      },
    });

    expect({
      pass: await faulty.recoverOwnedPublications(),
      reasons: await reasons(),
      phase: (await f.publication())?.phase,
      faulted: faulted.length > 0,
    }).toEqual({
      pass: {
        settled: 0,
        conflicts: [f.key.docId],
        recoveryHolds: [
          {
            docId: f.key.docId,
            hold: { relPath: 'renamed.md', hazard: 'outside-file', page: 'renamed' },
          },
        ],
      },
      reasons: [
        'recovery-required',
        'publication-destination-changed',
        'publication-recovery-refused:is-directory',
      ],
      phase: 'held',
      faulted: true,
    });

    for (let pass = 0; pass < 2; pass += 1) await sync.reconcile();

    expect({
      reasons: await reasons(),
      publication: await f.publication(),
      moved: await f.disk('free'),
      destination: await readFile(destination, 'utf8'),
      oldFile: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
    }).toEqual({
      reasons: [],
      publication: null,
      moved: base,
      destination: outside,
      oldFile: false,
    });
  },
);

test("a fault on a stopped rename's own publication files, while a second link holds its new name after the page moved on, is recorded as that page's refusal while another page saves, and the page lands once the fault clears", async () => {
  const f = await fixture([{ name: 'healthy.md', content: base }]);
  const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const destination = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted after the renamed page landed');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === destination) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  await link(destination, join(f.root, 'extra-link.md'));
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('renamed.md'),
      to: storedDocumentPath('free.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const healthy = await f.edit(latest, 'healthy');
  const reasons = async () =>
    (
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      )
    ).map((conflict) => conflict.reason);
  const faulted: string[] = [];
  const faulty = f.projector({
    ...daemonFsAdapter,
    unlink: async (path) => {
      if (isPublicationArtifactOf(path, destination)) {
        faulted.push(path);
        throw busyFile();
      }
      await unlink(path);
    },
  });

  const pass = await faulty.drain();

  expect({
    conflicts: pass.conflicts,
    failed: pass.failedPublications,
    reasons: await reasons(),
    phase: (await f.publication())?.phase,
    faulted: faulted.length > 0,
    healthy: await f.disk('healthy'),
    healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
  }).toEqual({
    conflicts: [f.key.docId],
    failed: undefined,
    reasons: ['publication-recovery-refused:path-refusal'],
    phase: 'captured',
    faulted: true,
    healthy: latest,
    healthySettled: true,
  });

  for (let again = 0; again < 2; again += 1) await f.projector().drain();

  expect({
    reasons: await reasons(),
    publication: await f.publication(),
    moved: await f.disk('free'),
    destination: await readFile(destination, 'utf8'),
    links: lstatSync(destination).nlink,
    oldFile: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
  }).toEqual({
    reasons: [],
    publication: null,
    moved: base,
    destination: base,
    links: 2,
    oldFile: false,
  });
});

test("a fault on a stopped rename's own publication files, while a second link holds its new name after the page moved on, leaves its first name to be removed once the fault and the link are both gone, so no copy of the page stays behind", async () => {
  const f = await fixture();
  const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const destination = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted after the renamed page landed');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === destination) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const extraLink = join(f.root, 'extra-link.md');
  await link(destination, extraLink);
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('renamed.md'),
      to: storedDocumentPath('free.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const faulted: string[] = [];
  const faulty = f.projector({
    ...daemonFsAdapter,
    unlink: async (path) => {
      if (isPublicationArtifactOf(path, destination)) {
        faulted.push(path);
        throw busyFile();
      }
      await unlink(path);
    },
  });
  expect({ pass: (await faulty.drain()).conflicts, faulted: faulted.length > 0 }).toEqual({
    pass: [f.key.docId],
    faulted: true,
  });

  await rm(extraLink);
  const sync = await f.files(f.projector());
  for (let pass = 0; pass < 2; pass += 1) await sync.reconcile();

  expect({
    publication: await f.publication(),
    moved: await f.disk('free'),
    oldFile: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
    stoppedName: lstatSync(destination, { throwIfNoEntry: false }) !== undefined,
    pages: (
      await f.db.query<{ name: string }>(
        'SELECT name FROM docs WHERE deleted_at IS NULL ORDER BY name',
      )
    ).rows.map(({ name }) => name),
  }).toEqual({
    publication: null,
    moved: base,
    oldFile: false,
    stoppedName: false,
    pages: ['free.md'],
  });
});

test.each<
  readonly [
    string,
    'draft' | 'stage',
    'folder' | 'symlink' | 'pipe',
    'path-refusal' | 'write-escape',
  ]
>([
  ['a folder at its draft file', 'draft', 'folder', 'write-escape'],
  ['a dangling symbolic link at its draft file', 'draft', 'symlink', 'path-refusal'],
  ...(process.platform === 'win32'
    ? []
    : [['a named pipe at its stage file', 'stage', 'pipe', 'path-refusal'] as const]),
])(
  "a stopped rename held by a second link at its new name after the page moved on, with %s, keeps that page's refusal while another page saves, and the page lands once the entry is removed",
  async (_entry, artifact, kind, refusal) => {
    const f = await fixture([{ name: 'healthy.md', content: base }]);
    const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    const destination = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted after the renamed page landed');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === destination) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    await link(destination, join(f.root, 'extra-link.md'));
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('renamed.md'),
        to: storedDocumentPath('free.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    const publication = await f.publication();
    if (publication === null) throw new Error('Expected the stopped rename');
    const entry = publicationArtifactPath(destination, publication, artifact);
    expect(lstatSync(entry, { throwIfNoEntry: false })).toBeUndefined();
    if (kind === 'folder') await mkdir(entry);
    else if (kind === 'symlink') await symlink(join(f.folder, 'nowhere.md'), entry);
    else execFileSync('mkfifo', [entry]);
    const healthy = await f.edit(latest, 'healthy');
    const reasons = async () =>
      (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason);

    const pass = await f.projector().drain();

    expect({
      conflicts: pass.conflicts,
      failed: pass.failedPublications,
      refused: (await reasons()).filter((reason) =>
        reason.startsWith('publication-recovery-refused:'),
      ),
      publication: (await f.publication())?.id,
      healthy: await f.disk('healthy'),
      healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
    }).toEqual({
      conflicts: [f.key.docId],
      failed: undefined,
      refused: [`publication-recovery-refused:${refusal}`],
      publication: publication.id,
      healthy: latest,
      healthySettled: true,
    });

    await rm(entry, { recursive: true });
    for (let again = 0; again < 2; again += 1) await f.projector().drain();

    expect({
      reasons: await reasons(),
      publication: await f.publication(),
      moved: await f.disk('free'),
      destination: await readFile(destination, 'utf8'),
      links: lstatSync(destination).nlink,
      oldFile: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
    }).toEqual({
      reasons: [],
      publication: null,
      moved: base,
      destination: base,
      links: 2,
      oldFile: false,
    });
  },
);

test('a document whose recovery a link refused is released once the link is removed', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const interruption = new Error('Interrupted after retaining the original file');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  await symlink(join(f.root, 'elsewhere.md'), f.target);
  const sync = await f.files(f.projector());
  const reasons = async () =>
    (
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      )
    ).map((conflict) => conflict.reason);

  expect(
    { pass: await sync.reconcile(), reasons: await reasons() },
    JSON.stringify({ root: f.root }),
  ).toMatchObject({
    pass: { projection: { conflicts: [f.key.docId] } },
    reasons: [expect.stringMatching(/^publication-recovery-refused:/)],
  });
  await unlink(f.target);
  const pass = await sync.reconcile();

  expect(
    { pass, reasons: await reasons(), publication: await f.publication(), disk: await f.disk() },
    JSON.stringify({ root: f.root }),
  ).toMatchObject({
    pass: { conflicts: [], projection: { settled: 1, conflicts: [] } },
    reasons: [],
    publication: null,
    disk: earlier,
  });
});

test('a refusal left behind by a stop right after its publication retired releases on the next pass', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const interruption = new Error('Interrupted after retaining the original file');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  await symlink(join(f.root, 'elsewhere.md'), f.target);
  const stop = new Error('Stopped right after the publication retired');
  let armed = false;
  const projector = new LocalProjector({
    db: f.db,
    bindingId: f.bindingId,
    folder: f.folder,
    transactCanonical: async (body) => {
      const result = await f.storage.transactCanonical(body);
      if (armed && (await f.publication()) === null) {
        armed = false;
        throw stop;
      }
      return result;
    },
  });
  const sync = await f.files(projector);
  const reasons = async () =>
    (
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readConflicts(f.key),
      )
    ).map((conflict) => conflict.reason);
  await sync.reconcile();
  expect(await reasons()).toEqual([expect.stringMatching(/^publication-recovery-refused:/)]);

  await unlink(f.target);
  armed = true;
  await expect(sync.reconcile()).rejects.toBe(stop);
  expect({ publication: await f.publication(), reasons: await reasons() }).toEqual({
    publication: null,
    reasons: [expect.stringMatching(/^publication-recovery-refused:/)],
  });
  const pass = await sync.reconcile();

  expect(
    { pass, reasons: await reasons(), disk: await f.disk() },
    JSON.stringify({ root: f.root }),
  ).toMatchObject({
    pass: { conflicts: [], projection: { settled: 1, conflicts: [] } },
    reasons: [],
    disk: earlier,
  });
});

test.each([
  {
    name: 'retried',
    first: codedFailure('EPERM'),
    firstKind: 'not-permitted',
    next: codedFailure('EACCES'),
    nextKind: 'access-denied',
  },
  {
    name: 'refused',
    first: codedFailure('ENOTDIR'),
    firstKind: 'not-directory',
    next: codedFailure('EISDIR'),
    nextKind: 'is-directory',
  },
])(
  'a $name recovery failure that recurs is logged once per kind across passes',
  async ({ first, firstKind, next, nextKind }) => {
    const f = await fixture();
    await f.edit(earlier);
    const interruption = new Error('Interrupted after retaining the original file');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            if (from === f.target) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    const warn = vi.fn();
    let failure = first;
    const projector = f.projector(
      {
        ...daemonFsAdapter,
        publish: async () => {
          throw failure;
        },
      },
      { warn },
    );
    const failureKinds = () =>
      warn.mock.calls
        .filter(([, message]) => String(message).startsWith('document publication recovery'))
        .map(([fields]) => fields.kind);

    await projector.recoverOwnedPublications();
    await projector.recoverOwnedPublications();
    await projector.drain();
    expect(failureKinds()).toEqual([firstKind]);

    failure = next;
    await projector.recoverOwnedPublications();
    await projector.recoverOwnedPublications();
    expect(failureKinds()).toEqual([firstKind, nextKind]);
  },
);

test('an equal-content projection accounts for a later outside save before settlement', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await writeFile(f.target, earlier, { flush: true });
  const captureFile = CustodyStore.prototype.captureFile;
  let changed = false;
  const capture = vi.spyOn(CustodyStore.prototype, 'captureFile').mockImplementation(function (
    this: CustodyStore,
    key,
    relPath,
    bytes,
    reason,
  ) {
    captureFile.call(this, key, relPath, bytes, reason);
    if (!changed && key.docId === f.key.docId && reason === 'before-publication') {
      changed = true;
      writeFileSync(f.target, latest, { flush: true });
    }
  });
  onTestFinished(() => capture.mockRestore());

  const pass = await f.projector().drain();

  expect(changed).toBe(true);
  expect(pass).toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(await f.disk()).toBe(latest);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
  expect(
    await f.storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).readConflicts(f.key),
    ),
  ).toContainEqual(expect.objectContaining({ ours: latest, theirs: earlier }));
});

test('publication recovery continues to refuse an additional unrelated hardlink', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const interruption = new Error('Interrupted between native publication link and unlink');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          if (lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink())
            throw new Error('Fixture writes refuse symlinks');
          await link(from, to);
          throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const other = join(f.folder, 'unrelated.md');
  if (lstatSync(other, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await link(f.target, other);
  expect(lstatSync(f.target).nlink).toBe(3);
  await expect(f.projector().drain()).resolves.toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(await f.publication()).not.toBeNull();
  expect(await f.disk()).toBe(earlier);
  expect(await readFile(other, 'utf8')).toBe(earlier);
});

test.each([
  ['', base, async () => undefined],
  [
    ' that a backup has linked too',
    base,
    (moved: string, root: string) => link(moved, join(root, 'backup.md')),
  ],
  [' and written to since', latest, (moved: string) => writeFile(moved, latest)],
])(
  'a page saves again when an interrupted save had left its second name on a file renamed meanwhile%s',
  async (_, movedText, afterwards) => {
    const f = await fixture();
    await f.edit(earlier);
    const moved = join(f.folder, 'moved.md');
    const interruption = new Error('Interrupted after another program renamed the original file');
    const native = createLinkReplace();
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          linkReplace: {
            supports: (path, purpose) => native.supports(path, purpose),
            link: (target, aside, displaced) => native.link(target, aside, displaced),
            replace: async (from, target) => {
              await rename(target, moved);
              await rename(from, target);
              throw interruption;
            },
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    expect(lstatSync(moved).nlink).toBe(2);
    await afterwards(moved, f.root);

    const sync = await f.files(f.projector());
    await sync.reconcile();
    await f.edit('Written after the interruption.\n');
    await sync.reconcile();

    expect(await f.disk()).toBe('Written after the interruption.\n');
    expect(await readFile(moved, 'utf8')).toBe(movedText);
    expect((await readdir(f.folder)).filter((name) => name.includes('.publication-'))).toEqual([]);
    expect(await f.publication()).toBeNull();
  },
);

test.each(['current', 'superseded'] as const)(
  'rename recovery removes the original source for a %s publication ticket',
  async (revision) => {
    const f = await fixture();
    await f.storage.transactCanonical((tx) => {
      tx.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', f.key.docId]);
    });
    const prior = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
    if (!prior) throw new Error('Missing rename publication');
    const newTarget = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted after rename destination publication');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === newTarget) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    expect(await f.disk()).toBe(base);
    expect(await readFile(newTarget, 'utf8')).toBe(base);
    expect(
      await f.storage.transactCanonical(
        (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
      ),
    ).toBe('note.md');
    let current = prior;
    let finalName = 'renamed';
    if (revision === 'superseded') {
      finalName = 'final';
      await f.storage.transactCanonical((tx) => {
        tx.query('UPDATE docs SET name = ? WHERE doc_id = ?', [`${finalName}.md`, f.key.docId]);
      });
      const next = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
      if (!next) throw new Error('Missing superseding rename publication');
      current = next;
      await f.storage.transactCanonical((tx) => {
        tx.query(
          'UPDATE local_projection_obligations SET superseded_by = ? WHERE operation_id = ?',
          [current.operationId, prior.operationId],
        );
      });
    }
    const pass = await f.projector().drain();
    expect(
      {
        pass,
        originalPresent: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
        finalDisk: await f.disk(finalName),
        settled: await LocalProjectionJournal.isSettled(f.db, current),
      },
      JSON.stringify({ root: f.root, revision }),
    ).toEqual({
      pass: { settled: 1, conflicts: [] },
      originalPresent: false,
      finalDisk: base,
      settled: true,
    });
    if (revision === 'superseded') {
      expect(lstatSync(newTarget, { throwIfNoEntry: false })).toBeUndefined();
      expect(await LocalProjectionJournal.isSettled(f.db, prior)).toBe(false);
    }
    expect(f.published).toEqual([current.operationId]);
  },
);

test.each(['displacement', 'owned hardlink'] as const)(
  'owned recovery before inventory lets file sync finish an interrupted %s',
  async (boundary) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);
    const interruption = new Error('Interrupted at an owned filesystem operation');
    const adapter: PublicationFsAdapter =
      boundary === 'displacement'
        ? {
            ...daemonFsAdapter,
            rename: async (from, to) => {
              await daemonFsAdapter.rename(from, to);
              if (from === f.target) throw interruption;
            },
          }
        : {
            ...daemonFsAdapter,
            publish: async (from, to) => {
              if (lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink())
                throw new Error('Fixture writes refuse symlinks');
              await link(from, to);
              throw interruption;
            },
          };
    await expect(f.projector(adapter).drain()).rejects.toBe(interruption);
    const projector = f.projector();
    expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });
    expect(lstatSync(f.target).nlink).toBe(1);
    expect(await f.publication()).toBeNull();
    const pass = await (await f.files(projector)).reconcile();
    expect(pass, JSON.stringify({ root: f.root, boundary })).toMatchObject({
      namespaceChanges: [],
      conflicts: [],
      projection: { settled: 1, conflicts: [] },
    });
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  },
);

const dividedBase = '# First\n\nFirst paragraph.\n\n# Second\n\nSecond paragraph.\n';
const dividedIncoming = dividedBase.replace('First paragraph.', 'Canonical first.');
const dividedOutside = dividedBase.replace('Second paragraph.', 'Outside second.');
const dividedMerged = dividedIncoming.replace('Second paragraph.', 'Outside second.');

test('file intake can account a held outside save without recovery resurrecting its conflict', async () => {
  const f = await fixture([], dividedBase);
  const prior = await f.edit(dividedIncoming);
  let outsideSaved = false;
  const interrupted = f.projector({
    ...daemonFsAdapter,
    rename: async (from, to) => {
      if (!outsideSaved && from === f.target) {
        if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error('Fixture writes refuse symlinks');
        await writeFile(f.target, dividedOutside, { flush: true });
        outsideSaved = true;
      }
      await daemonFsAdapter.rename(from, to);
    },
  });
  expect(await interrupted.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(outsideSaved).toBe(true);
  expect(await f.disk()).toBe(dividedOutside);
  expect(await f.publication()).toMatchObject({ phase: 'held', seq: prior.operationId });
  const projector = f.projector();
  expect(await projector.recoverOwnedPublications()).toEqual({
    settled: 0,
    conflicts: [f.key.docId],
  });
  const pass = await (await f.files(projector)).reconcile();
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(
    { pass, conflicts, disk: await f.disk(), publication: await f.publication() },
    JSON.stringify({ root: f.root, prior: prior.operationId }),
  ).toMatchObject({
    pass: { accepted: 1, conflicts: [], projection: { settled: 1, conflicts: [] } },
    conflicts: [],
    disk: dividedMerged,
    publication: null,
  });
  expect(await LocalProjectionJournal.isSettled(f.db, prior)).toBe(false);
  expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
});

test('file intake merges an outside save made through the page between its link and its replacement', async () => {
  const f = await fixture([], dividedBase);
  const prior = await f.edit(dividedIncoming);
  const native = createLinkReplace();
  let outsideSaved = false;
  const projector = f.projector({
    ...daemonFsAdapter,
    linkReplace: {
      supports: (path, purpose) => native.supports(path, purpose),
      link: (target, aside, displaced) => native.link(target, aside, displaced),
      replace: async (from, target, displaced, beforeRename) => {
        if (!outsideSaved) {
          if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
            throw new Error('Fixture writes refuse symlinks');
          writeFileSync(target, dividedOutside);
          outsideSaved = true;
        }
        return native.replace(from, target, displaced, beforeRename);
      },
    },
  });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(outsideSaved).toBe(true);
  expect(await f.disk()).toBe(dividedOutside);
  const pass = await (await f.files(projector)).reconcile();
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(
    { pass, conflicts, disk: await f.disk(), publication: await f.publication() },
    JSON.stringify({ root: f.root, prior: prior.operationId }),
  ).toMatchObject({
    pass: { accepted: 1, conflicts: [], projection: { settled: 1, conflicts: [] } },
    conflicts: [],
    disk: dividedMerged,
    publication: null,
  });
  expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
});

test.each([
  ['written over', (path: string, content: string) => writeFile(path, content)],
  [
    'replaced',
    async (path: string, content: string) => {
      await writeFile(`${path}.save`, content);
      await rename(`${path}.save`, path);
    },
  ],
] as const)(
  'a page saves again when its file, %s during a save, changes once more before the page has read it',
  async (_, saveOutside) => {
    const f = await fixture([], dividedBase);
    await f.edit(dividedIncoming);
    const native = createLinkReplace();
    let outsideSaves = 0;
    const projector = f.projector({
      ...daemonFsAdapter,
      linkReplace: {
        supports: (path, purpose) => native.supports(path, purpose),
        link: async (target, aside, displaced) => {
          const linked = await native.link(target, aside, displaced);
          if (outsideSaves++ === 0) await saveOutside(target, `${dividedOutside}First.\n`);
          return linked;
        },
        replace: (from, target, displaced, beforeRename) =>
          native.replace(from, target, displaced, beforeRename),
      },
    });
    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
    expect(await f.disk()).toBe(`${dividedOutside}First.\n`);
    await saveOutside(f.target, dividedOutside);

    const sync = await f.files(projector);
    await sync.reconcile();
    await sync.reconcile();

    expect(await f.disk()).toBe(dividedMerged);
    expect(await f.publication()).toBeNull();
    expect((await readdir(f.folder)).filter((name) => name.includes('.publication-'))).toEqual([]);
  },
);

test.each([
  ['renamed.md', 'a new file takes its name'],
  ['renamed.tmp.md', 'a new file takes its name'],
  ['renamed.md', 'nothing takes its name'],
] as const)(
  'a page saves again when its file is renamed to %s and written during a save and %s',
  async (name, then) => {
    const newFile = then === 'a new file takes its name';
    const f = await fixture([], dividedBase, { birthTimesKnown: !newFile && !ntfs });
    await f.edit(dividedIncoming);
    const renamed = join(f.folder, name);
    const native = createLinkReplace();
    let outsideSaves = 0;
    const projector = f.projector({
      ...daemonFsAdapter,
      linkReplace: {
        supports: (path, purpose) => native.supports(path, purpose),
        link: async (target, aside, displaced) => {
          const linked = await native.link(target, aside, displaced);
          if (outsideSaves++ === 0) {
            await rename(target, renamed);
            await writeFile(renamed, 'Written after the rename.\n');
            if (newFile) await writeFile(target, dividedOutside);
          }
          return linked;
        },
        replace: (from, target, displaced, beforeRename) =>
          native.replace(from, target, displaced, beforeRename),
      },
    });
    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });

    const sync = await f.files(projector);
    await sync.reconcile();
    await sync.reconcile();

    expect(await f.publication()).toBeNull();
    const moved = await readFile(renamed, 'utf8');
    if (newFile) {
      expect(await f.disk()).toBe(dividedMerged);
      expect(moved).toBe('Written after the rename.\n');
    } else {
      expect(moved).toContain('Written after the rename.');
      expect(moved).toContain('Canonical first.');
    }
    expect((await readdir(f.folder)).filter((name) => name.includes('.publication-'))).toEqual([]);
  },
);

const artifactsIn = async (folder: string) =>
  (await readdir(folder)).filter((name) => name.includes('.publication-'));

const replaceOutside = (path: string, content: string) => {
  writeFileSync(`${path}.save`, content);
  renameSync(`${path}.save`, path);
};

type OutsideWrite = (page: string) => void;

function writingBeforeReplacements(writes: readonly OutsideWrite[]) {
  const native = createLinkReplace();
  let replacements = 0;
  return {
    ...daemonFsAdapter,
    linkReplace: {
      supports: (path, purpose) => native.supports(path, purpose),
      link: (target, aside, displaced) => native.link(target, aside, displaced),
      replace: (from, target, displaced, beforeRename) => {
        writes[replacements++]?.(target);
        return native.replace(from, target, displaced, beforeRename);
      },
    },
  } satisfies PublicationFsAdapter;
}

const writeOutside: OutsideWrite = (page) => writeFileSync(page, `${dividedOutside}First.\n`);

test.each([
  {
    second: 'gets another line from a program that read the save',
    first: writeOutside,
    write: (page: string) => writeFileSync(page, `${dividedIncoming}Second.\n`),
    both: `${dividedMerged}First.\nSecond.\n`,
  },
  {
    second: 'is written over without the last line of that change',
    first: writeOutside,
    write: (page: string) => writeFileSync(page, dividedOutside),
    both: `${dividedMerged}First.\n`,
  },
  {
    second: 'is replaced without the last line of that change',
    first: writeOutside,
    write: (page: string) => replaceOutside(page, dividedOutside),
    both: `${dividedMerged}First.\n`,
  },
  {
    second: 'is removed and written anew with another line changed',
    first: (page: string) => writeFileSync(page, `${dividedBase}First.\n`),
    write: (page: string) => {
      rmSync(page);
      writeFileSync(page, dividedOutside);
    },
    both: `${dividedMerged}First.\n`,
  },
])(
  'every line of an outside change made during a save stays when the file $second before that change is put back, and the page saves again',
  async ({ first, write, both }) => {
    const f = await fixture([], dividedBase);
    await f.edit(dividedIncoming);
    const projector = f.projector(writingBeforeReplacements([first, write]));
    await projector.drain();
    const sync = await f.files(projector);
    await sync.reconcile();
    await sync.reconcile();

    expect(await f.disk()).toBe(both);
    expect(await f.publication()).toBeNull();
    expect(await artifactsIn(f.folder)).toEqual([]);
  },
);

test('a line that a program removed during a save is gone from the page at once, although the file got another line before that change was put back', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const projector = f.projector(
    writingBeforeReplacements([
      (page) => writeFileSync(page, dividedBase.replace('# Second\n\n', '')),
      (page) => writeFileSync(page, `${dividedIncoming}Second.\n`),
    ]),
  );
  await projector.drain();
  const sync = await f.files(projector);
  await sync.reconcile();
  await sync.reconcile();

  expect(await f.disk()).toBe(`${dividedIncoming.replace('# Second\n\n', '')}Second.\n`);
  expect(await f.publication()).toBeNull();
});

test('a line that two programs changed during one save stays in both versions, and the page says so', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const projector = f.projector(
    writingBeforeReplacements([
      (page) => writeFileSync(page, dividedOutside),
      (page) =>
        writeFileSync(page, dividedIncoming.replace('Second paragraph.', 'Another second.')),
    ]),
  );
  await projector.drain();
  const sync = await f.files(projector);
  await sync.reconcile();
  await sync.reconcile();

  const saved = await f.disk();
  expect(saved.match(/(?:Canonical first|Outside second|Another second)\./g)?.toSorted()).toEqual([
    'Another second.',
    'Canonical first.',
    'Outside second.',
  ]);
  expect(await f.publication()).toBeNull();
  const notices = await f.db.query<{ reason: string }>('SELECT reason FROM notice');
  expect(notices.rows.map(({ reason }) => reason)).toEqual([KEPT_VERSION_NOTICE_REASON]);
});

test('a page saves again when its file, changed in place during a save, is replaced by a version that holds that change too', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const projector = f.projector(
    writingBeforeReplacements([
      (page) => {
        writeOutside(page);
        replaceOutside(page, `${dividedOutside}First.\nSecond.\n`);
      },
    ]),
  );
  await projector.drain();
  const sync = await f.files(projector);
  await sync.reconcile();
  await sync.reconcile();

  expect(await f.disk()).toBe(`${dividedMerged}First.\nSecond.\n`);
  expect(await f.publication()).toBeNull();
  expect(await artifactsIn(f.folder)).toEqual([]);
});

const heldWithHiddenChange = async (first: OutsideWrite = writeOutside) => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const projector = f.projector(
    writingBeforeReplacements([
      first,
      (page) => writeFileSync(page, `${dividedIncoming}Second.\n`),
    ]),
  );
  await projector.drain();
  expect(await f.publication()).toMatchObject({ phase: 'held' });
  return { f, projector, both: `${dividedMerged}First.\nSecond.\n` };
};

function writingDuringPutBack() {
  const writes: OutsideWrite[] = [
    writeOutside,
    (page) => writeFileSync(page, `${dividedIncoming}Second.\n`),
  ];
  const adapter = {
    ...daemonFsAdapter,
    linkReplace: createLinkReplace({
      rename: async (from, to) => {
        writes.shift()?.(to);
        publishFile(from, to, true);
      },
    }),
  } satisfies PublicationFsAdapter;
  return { adapter, writes };
}

test('a line that is typed on after a save stands once when another program wrote into the saved file in the instant it was hidden', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const { adapter, writes } = writingDuringPutBack();
  const projector = f.projector(adapter);
  await projector.drain();
  expect(writes).toEqual([]);
  expect(await f.disk()).toBe(`${dividedOutside}First.\n`);
  await f.edit(dividedIncoming.replace('Canonical first.', 'Canonical first, typed on.'));
  const sync = await f.files(projector);
  await sync.reconcile();
  await sync.reconcile();

  expect(await f.disk()).toBe(
    `${dividedMerged.replace('Canonical first.', 'Canonical first, typed on.')}First.\nSecond.\n`,
  );
  expect(await f.publication()).toBeNull();
});

test.each(['free', 'taken'])(
  'a file moved to a %s name before recovery keeps both outside writes and the app edit on one page',
  async (name) => {
    const f = await fixture([], dividedBase);
    const { adapter } = writingDuringPutBack();
    const projector = f.projector(adapter);
    const sync = await f.files(projector);
    await changeAfterBirth(f.folder);
    await sync.reconcile();
    await f.edit(dividedIncoming);
    await projector.drain();
    expect(await f.disk()).toBe(`${dividedOutside}First.\n`);

    const moved = storedDocumentPath('moved.md');
    const registry = f.storage.docRegistry;
    const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
    await rename(f.target, join(f.folder, moved));
    if (name === 'taken') {
      expect(
        await registry.createSeeded(moved, attribution, stageFileContent(undefined, 'Owner.\n')),
      ).toMatchObject({ ok: true });
      expect(await sync.reconcile()).toMatchObject({
        heldNames: [{ renamedFrom: 'note.md', relPath: moved }],
      });
      expect(
        await registry.rename({
          scope: 'doc',
          from: moved,
          to: storedDocumentPath('owner.md'),
          attribution,
        }),
      ).toMatchObject({ ok: true });
    }
    for (let pass = 0; pass < 3; pass++) await sync.reconcile();

    expect(registry.idForPath(moved)).toBe(f.key.docId);
    expect(registry.list().toSorted()).toEqual(
      name === 'taken' ? ['moved.md', 'owner.md'] : ['moved.md'],
    );
    if (name === 'taken') expect(await f.disk('owner')).toBe('Owner.\n');
    const lines = (await f.disk('moved')).split('\n');
    for (const text of ['Canonical first.', 'Outside second.', 'First.', 'Second.'])
      expect(lines.filter((line) => line === text)).toHaveLength(1);
    expect(await f.publication()).toBeNull();
    expect(await artifactsIn(f.folder)).toEqual([]);
  },
);

test('an outside change in a hidden file reaches the page when its file is deleted before the page has read it', async () => {
  const { f, projector } = await heldWithHiddenChange();
  await rm(f.target);
  const sync = await f.files(projector);
  for (let pass = 0; pass < 4; pass += 1) await sync.reconcile();

  expect(await f.disk()).toBe(`${dividedMerged}First.\n`);
  expect(await f.publication()).toBeNull();
  expect(await artifactsIn(f.folder)).toEqual([]);
});

test('a hidden file that is not UTF-8 goes back to the name of its page when the file there is deleted', async () => {
  const foreign = Buffer.from([0xff, 0xfe, 0x41, 0x00]);
  const { f, projector } = await heldWithHiddenChange((page) => writeFileSync(page, foreign));
  await rm(f.target);
  const sync = await f.files(projector);
  for (let pass = 0; pass < 3; pass += 1) await sync.reconcile();

  expect(await readFile(f.target)).toEqual(foreign);
});

test('a hidden file that a power cut filled with zero bytes leaves the page as it is, and the page saves again', async () => {
  const lastSaved = new Date('2020-01-01');
  const { f, projector } = await heldWithHiddenChange((page) => {
    writeFileSync(page, '\0'.repeat(dividedBase.length));
    utimesSync(page, lastSaved, lastSaved);
  });
  laterBy(2 * tenSeconds);
  const sync = await f.files(projector);
  for (let pass = 0; pass < 3; pass += 1) await sync.reconcile();

  expect(await f.disk()).toBe(`${dividedIncoming}Second.\n`);
  expect(await f.publication()).toBeNull();
  expect(await artifactsIn(f.folder)).toEqual([]);
});

test('a hidden change is read when a power cut filled the visible file with zero bytes', async () => {
  const { f, projector } = await heldWithHiddenChange((page) =>
    writeFileSync(page, `Outside title.\n\n${dividedBase}`),
  );
  const lastSaved = new Date('2020-01-01');
  await writeFile(f.target, '\0'.repeat(dividedIncoming.length));
  utimesSync(f.target, lastSaved, lastSaved);
  const sync = await f.files(projector);
  await sync.reconcile();
  laterBy(2 * tenSeconds);
  for (let pass = 0; pass < 3; pass += 1) await sync.reconcile();

  expect(await f.disk()).toBe(`Outside title.\n\n${dividedIncoming}`);
  expect(await f.publication()).toBeNull();
});

test('a page whose file is deleted right after it has read a hidden change gets its file back with every line once', async () => {
  const { f, projector, both } = await heldWithHiddenChange();
  let published = 0;
  const sync = await f.files(projector, async () => {
    published += 1;
    if (published === 2) await rm(f.target);
  });
  for (let pass = 0; pass < 4; pass += 1) await sync.reconcile();

  expect(published).toBe(2);
  expect(await f.disk()).toBe(both);
  expect(await f.publication()).toBeNull();
});

test('a page whose file is renamed in the instant an outside change is put back keeps that change and saves again', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const adapter = writingBeforeReplacements([writeOutside]);
  let links = 0;
  const projector = f.projector({
    ...adapter,
    linkReplace: {
      ...adapter.linkReplace,
      link: async (page, aside, displaced) => {
        const linked = await adapter.linkReplace.link(page, aside, displaced);
        links += 1;
        if (links === 2) renameSync(page, join(f.folder, 'renamed.md'));
        return linked;
      },
    },
  });
  await projector.drain();
  const sync = await f.files(projector);
  for (let pass = 0; pass < 4; pass += 1) await sync.reconcile();

  expect(await f.disk()).toBe(`${dividedMerged}First.\n`);
  expect(await f.publication()).toBeNull();
  expect(await artifactsIn(f.folder)).toEqual([]);
});

test('an outside change in a hidden file is taken in once when the app stops right after the page has read it', async () => {
  const { f, projector, both } = await heldWithHiddenChange();
  let published = 0;
  const stopping = await f.files(projector, async () => {
    published += 1;
    if (published === 2) throw new Error('Stopped after the hidden change was taken in');
  });
  await expect(stopping.reconcile()).rejects.toThrow('Stopped after the hidden change');
  await stopping.close();
  const sync = await f.files(f.projector());
  for (let pass = 0; pass < 3; pass += 1) await sync.reconcile();

  expect(await f.disk()).toBe(both);
  expect(await f.publication()).toBeNull();
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a hidden change that cannot be read holds only its own page, and is taken in once it can be read',
  async () => {
    const f = await fixture([{ name: 'other.md', content: base }], dividedBase);
    await f.edit(dividedIncoming);
    const projector = f.projector(
      writingBeforeReplacements([
        writeOutside,
        (page) => writeFileSync(page, `${dividedIncoming}Second.\n`),
      ]),
    );
    await projector.drain();
    const hidden = join(f.folder, (await artifactsIn(f.folder))[0] ?? '');
    await chmod(hidden, 0o000);
    await f.edit(latest, 'other');
    const sync = await f.files(projector);
    await sync.reconcile();
    expect(await readFile(join(f.folder, 'other.md'), 'utf8')).toBe(latest);

    await chmod(hidden, 0o644);
    await sync.reconcile();
    await sync.reconcile();

    expect(await f.disk()).toBe(`${dividedMerged}First.\nSecond.\n`);
    expect(await f.publication()).toBeNull();
  },
);

test('an agent that writes to a page whose save is held on a hidden outside change is told that its edit is saved', async () => {
  const { f, projector, both } = await heldWithHiddenChange();
  const sync = await f.files(projector);

  expect(
    await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: true,
      budgetMs: 5000,
    }),
  ).toMatchObject({ saved: true });
  expect(await f.disk()).toBe(both);
});

test.each([
  {
    brings: 'Git conflict markers',
    change: Buffer.from(`${dividedBase}<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> other\n`),
  },
  { brings: 'text that is not UTF-8', change: Buffer.from(`${dividedBase}Caf\u00e9.\n`, 'latin1') },
])(
  'a hidden change that brings $brings stays in its hidden file, and the page stays held, until the program has mended it',
  async ({ change }) => {
    const f = await fixture([], dividedBase);
    await f.edit(dividedIncoming);
    const projector = f.projector(
      writingBeforeReplacements([
        (page) => writeFileSync(page, change),
        (page) => writeFileSync(page, `${dividedIncoming}Second.\n`),
      ]),
    );
    await projector.drain();
    await f.edit(dividedIncoming.replace('# First', '# First, typed on'));
    const sync = await f.files(projector);
    await sync.reconcile();
    await sync.reconcile();

    const hidden = await artifactsIn(f.folder);
    expect(hidden).toHaveLength(1);
    expect(await readFile(join(f.folder, hidden[0] ?? ''))).toEqual(change);
    expect(await f.publication()).toMatchObject({ phase: 'held' });

    writeFileSync(join(f.folder, hidden[0] ?? ''), `${dividedBase}First.\n`);
    await sync.reconcile();
    await sync.reconcile();

    expect(await f.disk()).toBe(
      `${dividedIncoming.replace('# First', '# First, typed on')}First.\nSecond.\n`,
    );
    expect(await f.publication()).toBeNull();
  },
);

test('a hidden change that is too large to merge is tried again only when the page has changed', async () => {
  const paragraphs = (word: string) =>
    `${Array.from({ length: Math.ceil(Math.sqrt(MAX_LCS_CELLS)) + 10 }, (_, row) => `${word} ${row}.`).join('\n\n')}\n`;
  const f = await fixture([], paragraphs('Before'));
  await f.edit(paragraphs('Typed'));
  const projector = f.projector(
    writingBeforeReplacements([
      (page) => writeFileSync(page, paragraphs('Outside')),
      (page) => writeFileSync(page, `${paragraphs('Typed')}\nSecond.\n`),
    ]),
  );
  await projector.drain();
  let published = 0;
  const sync = await f.files(projector, async () => {
    published += 1;
  });
  await sync.reconcile();
  const publishedOnce = published;
  const attempts = vi.spyOn(CustodyStore.prototype, 'commit');
  onTestFinished(() => attempts.mockRestore());
  await sync.reconcile();
  expect(attempts).not.toHaveBeenCalled();
  expect(published).toBe(publishedOnce);

  await f.edit(`${paragraphs('Typed')}\nSecond, typed on.\n`);
  await sync.reconcile();
  expect(attempts).toHaveBeenCalled();
  expect(await f.publication()).toMatchObject({ phase: 'held' });
});

const tenSeconds = 10_000;

const laterBy = (ms: number) => {
  vi.useFakeTimers({ toFake: ['Date'], now: vi.getRealSystemTime() + ms });
  onTestFinished(() => {
    vi.useRealTimers();
  });
};

const finishedSinceTheLastPass = async () => {
  laterBy(0);
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const projector = f.projector(
    writingBeforeReplacements([
      (page) => writeFileSync(page, ''),
      (page) => writeFileSync(page, `${dividedIncoming}Second.\n`),
    ]),
  );
  await projector.drain();
  const sync = await f.files(projector);
  await sync.reconcile();
  const [stillWritten = ''] = await artifactsIn(f.folder);
  writeFileSync(join(f.folder, stillWritten), `${dividedOutside}First.\n`);
  return { f, projector, sync };
};

test('an agent that writes to a page is told of a hidden outside change that was finished since the last pass', async () => {
  const { sync } = await finishedSinceTheLastPass();

  expect(await sync.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 5000)).toMatchObject({
    kind: 'taken-in',
  });
});

test('a hidden outside change is left to the save when a Git operation starts before an agent write has read it', async () => {
  const { f, projector, sync } = await finishedSinceTheLastPass();
  await sync.close();
  let gitMoved = false;
  const fence = {
    observe: () => undefined,
    assertUnchanged: () => {
      if (gitMoved) throw new GitTransitionDuringPass();
    },
    persisted: async () => true,
    historyMark: () => undefined,
    operationMark: () => '',
    learnNestedRoot: () => false,
  } as unknown as LocalGitFence;
  const fenced = await f.files(projector, undefined, undefined, fence);
  const transact = f.storage.transactCanonical;
  const compared = vi.spyOn(f.storage, 'transactCanonical').mockImplementation(async (body) => {
    const outcome = await transact(body);
    gitMoved ||= (outcome as { kind?: string } | undefined)?.kind === 'unchanged';
    return outcome;
  });

  expect(await fenced.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 5000)).toEqual({
    kind: 'deferred',
  });
  expect(gitMoved).toBe(true);
  expect(await f.disk()).toBe(`${dividedIncoming}Second.\n`);

  compared.mockRestore();
  gitMoved = false;
  await fenced.reconcile();
  await fenced.reconcile();

  expect(await f.disk()).toBe(`${dividedMerged}First.\nSecond.\n`);
  expect(await f.publication()).toBeNull();
});

test('an agent is told of every paragraph that stands twice when its page takes in a change of its file and a hidden one', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const projector = f.projector(
    writingBeforeReplacements([
      (page) => writeFileSync(page, dividedBase.replace('Second paragraph.', 'Hidden second.')),
      (page) => writeFileSync(page, dividedIncoming.replace('# First', '# First, changed')),
    ]),
  );
  await projector.drain();
  await f.edit(
    dividedIncoming
      .replace('# First', '# First, typed on')
      .replace('Second paragraph.', 'Second, typed on.'),
  );
  const sync = await f.files(projector, async () => {
    throw new Error('The live document takes no change');
  });

  expect(await sync.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 5000)).toMatchObject({
    kind: 'taken-in',
    mergeOutcome: 'both-kept',
    keptBlocks: { duplicated: 2 },
  });
});

test('a page keeps its text while a program that emptied the file during a save is still writing it, and takes the text in when it has', async () => {
  laterBy(0);
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const projector = f.projector(
    writingBeforeReplacements([
      (page) => writeFileSync(page, ''),
      (page) => writeFileSync(page, `${dividedIncoming}Second.\n`),
    ]),
  );
  await projector.drain();
  const sync = await f.files(projector);
  await sync.reconcile();
  expect(await f.disk()).toBe(`${dividedIncoming}Second.\n`);
  expect(await f.publication()).toMatchObject({ phase: 'held' });

  const [stillWritten = ''] = await artifactsIn(f.folder);
  writeFileSync(join(f.folder, stillWritten), `${dividedOutside}First.\n`);
  await sync.reconcile();
  await sync.reconcile();

  expect(await f.disk()).toBe(`${dividedMerged}First.\nSecond.\n`);
  expect(await f.publication()).toBeNull();
});

test('a new version that a program writes in pieces reaches the page whole when a save falls between the pieces', async () => {
  laterBy(0);
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const pieces = [
    '# First, written anew\n',
    '\nFirst paragraph.\n\n# Second\n\nSecond paragraph.\n',
  ];
  const projector = f.projector(
    writingBeforeReplacements([
      (page) => writeFileSync(page, pieces[0] ?? ''),
      (page) => writeFileSync(page, `${dividedIncoming}Second.\n`),
    ]),
  );
  await projector.drain();
  const sync = await f.files(projector);
  await sync.reconcile();
  expect(await f.disk()).toBe(`${dividedIncoming}Second.\n`);

  const [stillWritten = ''] = await artifactsIn(f.folder);
  appendFileSync(join(f.folder, stillWritten), pieces[1] ?? '');
  await sync.reconcile();
  await sync.reconcile();

  expect(await f.disk()).toBe(
    `${dividedIncoming.replace('# First', '# First, written anew')}Second.\n`,
  );
  expect(await f.publication()).toBeNull();
});

test('a program that cut the end off the file during a save is taken at its word after ten seconds', async () => {
  const f = await fixture([], `${dividedBase}\nLast paragraph.\n`);
  await f.edit(`${dividedIncoming}\nLast paragraph.\n`);
  const projector = f.projector(
    writingBeforeReplacements([
      (page) => writeFileSync(page, dividedBase),
      (page) =>
        writeFileSync(
          page,
          `${dividedIncoming.replace('# First', '# First, changed')}\nLast paragraph.\n`,
        ),
    ]),
  );
  await projector.drain();
  laterBy(tenSeconds + 1000);
  const sync = await f.files(projector);
  await sync.reconcile();
  await sync.reconcile();

  expect((await f.disk()).trimEnd()).toBe(
    dividedIncoming.replace('# First', '# First, changed').trimEnd(),
  );
  expect(await f.publication()).toBeNull();
});

const pageInFolder = async (
  writes: readonly OutsideWrite[],
  renameAt: 'first link' | 'put-back',
) => {
  const f = await fixture([{ name: 'docs/page.md', content: dividedBase }]);
  await f.edit(dividedIncoming, 'page');
  const adapter = writingBeforeReplacements(writes);
  let links = 0;
  const projector = f.projector({
    ...adapter,
    linkReplace: {
      ...adapter.linkReplace,
      link: async (page, aside, displaced) => {
        const linked = await adapter.linkReplace.link(page, aside, displaced);
        links += 1;
        if (links === (renameAt === 'first link' ? 1 : 2))
          renameSync(join(f.folder, 'docs'), join(f.folder, 'notes'));
        return linked;
      },
    },
  });
  await projector.drain().catch(() => undefined);
  return { f, projector, page: join(f.folder, 'notes', 'page.md') };
};

test('a page whose folder is renamed during a save stays one page, and is saved there once the hidden name that travelled along is ten seconds old', async () => {
  laterBy(0);
  const { f, projector, page } = await pageInFolder([], 'first link');
  const sync = await f.files(projector);
  for (let pass = 0; pass < 3; pass += 1) await sync.reconcile();
  expect(lstatSync(page).nlink).toBe(2);

  laterBy(tenSeconds + 1000);
  for (let pass = 0; pass < 3; pass += 1) await sync.reconcile();

  expect(await readFile(page, 'utf8')).toBe(dividedIncoming);
  expect(lstatSync(page).nlink).toBe(1);
  expect(lstatSync(join(f.folder, 'docs'), { throwIfNoEntry: false })).toBeUndefined();
});

test('an outside change made during a save reaches the page when its folder is renamed before the change is put back', async () => {
  const { f, projector, page } = await pageInFolder([writeOutside], 'put-back');
  const sync = await f.files(projector);
  for (let pass = 0; pass < 4; pass += 1) await sync.reconcile();

  expect(await readFile(page, 'utf8')).toBe(`${dividedMerged}First.\n`);
  expect(await artifactsIn(dirname(page))).toEqual([]);
  expect(lstatSync(join(f.folder, 'docs'), { throwIfNoEntry: false })).toBeUndefined();
});

test('a shorter text that a program wrote during a save reaches the page after its folder was renamed, once ten seconds have passed', async () => {
  laterBy(0);
  const shorter = '# First, changed\n\nFirst paragraph.\n';
  const { f, projector, page } = await pageInFolder(
    [(path) => writeFileSync(path, shorter)],
    'put-back',
  );
  const sync = await f.files(projector);
  for (let pass = 0; pass < 4; pass += 1) await sync.reconcile();
  expect(await readFile(page, 'utf8')).toBe(dividedIncoming);

  laterBy(tenSeconds + 1000);
  await sync.reconcile();
  await sync.reconcile();

  expect(await readFile(page, 'utf8')).toBe(
    shorter.replace('First paragraph.', 'Canonical first.'),
  );
  expect(await artifactsIn(dirname(page))).toEqual([]);
});

test('a second name that a save of another app may still need is removed only after ten seconds', async () => {
  laterBy(0);
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const hidden = publicationArtifactPath(f.target, { id: randomUUID() }, 'capture');
  await link(f.target, hidden);
  const sync = await f.files();
  await sync.reconcile();
  expect(lstatSync(hidden).nlink).toBe(2);

  laterBy(tenSeconds + 1000);
  await sync.reconcile();
  await sync.reconcile();

  expect(await f.disk()).toBe(dividedIncoming);
  expect(await artifactsIn(f.folder)).toEqual([]);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a left-over second name that cannot be removed holds only its own page, and goes once it can be removed',
  async () => {
    const f = await fixture([{ name: 'docs/page.md', content: base }]);
    const page = join(f.folder, 'docs', 'page.md');
    await link(page, publicationArtifactPath(page, { id: randomUUID() }, 'capture'));
    laterBy(tenSeconds + 1000);
    await chmod(dirname(page), 0o555);
    onTestFinished(() => chmod(dirname(page), 0o755));
    await f.edit(latest);
    const sync = await f.files();
    await sync.reconcile();
    expect(await f.disk()).toBe(latest);

    await chmod(dirname(page), 0o755);
    await sync.reconcile();

    expect(lstatSync(page).nlink).toBe(1);
  },
);

test('left-over second names in many folders go in one pass, and the pages take outside changes again', async () => {
  const names = ['a', 'b', 'c', 'd', 'e'].map((folder) => `${folder}/page.md`);
  const f = await fixture(names.map((name) => ({ name, content: base })));
  const pages = names.map((name) => join(f.folder, name));
  for (const page of pages)
    await link(page, publicationArtifactPath(page, { id: randomUUID() }, 'capture'));
  laterBy(tenSeconds + 1000);
  const sync = await f.files();
  await sync.reconcile();
  expect(pages.map((page) => lstatSync(page).nlink)).toEqual(pages.map(() => 1));

  for (const page of pages) writeFileSync(page, latest);
  const pass = await sync.reconcile();
  expect(pass.accepted).toBe(pages.length);
});

const listingsOf = async (folder: string, during: () => Promise<unknown>) => {
  const spies = [vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs.promises, 'readdir')];
  syncBuiltinESMExports();
  try {
    await during();
    return spies.flatMap(({ mock }) => mock.calls).filter(([path]) => path === folder).length;
  } finally {
    for (const spy of spies) spy.mockRestore();
    syncBuiltinESMExports();
  }
};

test('a folder is listed as often in a pass however many of its pages have a second name elsewhere', async () => {
  const listingsWithLinked = async (pages: number) => {
    const names = Array.from({ length: pages }, (_, index) => `linked-${index}.md`);
    const f = await fixture(names.map((name) => ({ name, content: base })));
    await mkdir(join(f.root, 'copy'));
    for (const name of names) await link(join(f.folder, name), join(f.root, 'copy', name));
    const sync = await f.files();
    return listingsOf(f.folder, () => sync.reconcile());
  };
  const withOne = await listingsWithLinked(1);

  expect(withOne).toBeGreaterThan(0);
  expect(await listingsWithLinked(5)).toBe(withOne);
});

test('a page whose folder is renamed after an outside change was put back stays one page with that change', async () => {
  const f = await fixture([{ name: 'docs/page.md', content: dividedBase }]);
  await f.edit(dividedIncoming, 'page');
  const projector = f.projector(writingBeforeReplacements([writeOutside]));
  await projector.drain();
  await rename(join(f.folder, 'docs'), join(f.folder, 'notes'));
  const sync = await f.files(projector);
  for (let pass = 0; pass < 4; pass += 1) await sync.reconcile();

  expect(await readFile(join(f.folder, 'notes', 'page.md'), 'utf8')).toBe(
    `${dividedMerged}First.\n`,
  );
  expect(lstatSync(join(f.folder, 'docs'), { throwIfNoEntry: false })).toBeUndefined();
});

const crash = new Error('Synthetic crash');

test('a page saves again when the app stopped while a file that another program had just written had a second name', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const adapter = writingBeforeReplacements([writeOutside]);
  let links = 0;
  const interrupted = f.projector({
    ...adapter,
    linkReplace: {
      ...adapter.linkReplace,
      link: async (page, aside, displaced) => {
        links += 1;
        if (links === 1) return adapter.linkReplace.link(page, aside, displaced);
        replaceOutside(page, `${dividedIncoming}Second.\n`);
        await link(page, aside);
        throw crash;
      },
    },
    unlink: async () => {
      throw crash;
    },
  });
  await interrupted.drain().catch(() => undefined);
  expect(lstatSync(f.target).nlink).toBe(2);

  laterBy(tenSeconds + 1000);
  const sync = await f.files(f.projector());
  for (let pass = 0; pass < 4; pass += 1) await sync.reconcile();

  expect(await f.disk()).toBe(`${dividedMerged}First.\nSecond.\n`);
  expect(lstatSync(f.target).nlink).toBe(1);
  expect(await f.publication()).toBeNull();
  expect(await artifactsIn(f.folder)).toEqual([]);
});

test('a page saves again when the app stopped right after a save and a program then added a line and took it out again', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const native = createLinkReplace();
  let stoppedAfterReplace = false;
  const interrupted = f.projector({
    ...daemonFsAdapter,
    linkReplace: {
      supports: (path, purpose) => native.supports(path, purpose),
      link: (page, aside, displaced) => native.link(page, aside, displaced),
      replace: async (from, page, displaced, beforeRename) => {
        await native.replace(from, page, displaced, beforeRename);
        stoppedAfterReplace = true;
        throw crash;
      },
    },
    unlink: async () => {
      throw crash;
    },
  });
  await expect(interrupted.drain()).rejects.toBe(crash);
  expect(stoppedAfterReplace).toBe(true);
  expect(await f.disk()).toBe(dividedIncoming);

  replaceOutside(f.target, `${dividedIncoming}Added.\n`);
  const projector = f.projector();
  await projector.drain();
  replaceOutside(f.target, dividedIncoming);
  const sync = await f.files(projector);
  await sync.reconcile();
  await sync.reconcile();

  expect(await f.disk()).toBe(dividedIncoming);
  expect(await f.publication()).toBeNull();
  expect(await artifactsIn(f.folder)).toEqual([]);

  const next = `${dividedIncoming}Saved again.\n`;
  await f.edit(next);
  await projector.drain();
  expect(await f.disk()).toBe(next);
  expect(await f.publication()).toBeNull();
  expect(await artifactsIn(f.folder)).toEqual([]);
});

test.each([
  ['while the new file is flushed', 'elsewhere', ['..', 'backup.md']],
  ['in the instant before the rename', 'elsewhere', ['..', 'backup.md']],
  ['while the new file is flushed', 'beside the page that is no page', ['note.md.bak']],
  ['in the instant before the rename', 'beside the page that is no page', ['note.md.bak']],
] as const)(
  'an outside change made %s that stands only in its hidden file and in a backup %s reaches the page, and the page saves again',
  async (moment, _, backup) => {
    const f = await fixture([], dividedBase);
    await f.edit(dividedIncoming);
    let outsideSaves = 0;
    const saveAndBackUpAt = async (now: typeof moment) => {
      if (now !== moment || outsideSaves++ > 0) return;
      await link(f.target, join(f.folder, ...backup));
      await writeFile(f.target, dividedOutside);
    };
    const projector = f.projector({
      ...daemonFsAdapter,
      linkReplace: createLinkReplace({
        sync: async (path) => {
          syncFileAndParents(path);
          await saveAndBackUpAt('while the new file is flushed');
        },
        rename: async (from, to) => {
          await saveAndBackUpAt('in the instant before the rename');
          publishFile(from, to, true);
        },
      }),
    });
    await projector.drain();
    expect(outsideSaves).toBeGreaterThan(0);
    const sync = await f.files(projector);
    await sync.reconcile();
    await sync.reconcile();

    expect(await f.disk()).toBe(dividedMerged);
    expect(await f.publication()).toBeNull();
    expect(await readFile(join(f.folder, ...backup), 'utf8')).toBe(dividedOutside);
    expect(await artifactsIn(f.folder)).toEqual([]);
  },
);

test('a page written and renamed in the instant before the rename keeps both files and saves again', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const renamed = join(f.folder, 'renamed.md');
  let outsideSaves = 0;
  const projector = f.projector({
    ...daemonFsAdapter,
    linkReplace: createLinkReplace({
      rename: async (from, to) => {
        if (outsideSaves++ === 0) {
          await writeFile(f.target, 'Written before the rename.\n');
          await rename(f.target, renamed);
        }
        publishFile(from, to, true);
      },
    }),
  });
  await projector.drain();
  const sync = await f.files(projector);
  for (let pass = 0; pass < 4; pass += 1) await sync.reconcile();

  expect(await f.publication()).toBeNull();
  expect(await f.disk()).toBe(dividedIncoming);
  expect(await readFile(renamed, 'utf8')).toBe('Written before the rename.\n');
  expect((await readdir(f.folder)).filter((name) => name.includes('.publication-'))).toEqual([]);
});

test('a second outside change stays in the folder when a backup elsewhere has linked the file that a save is about to take back', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  const native = createLinkReplace();
  let replacements = 0;
  const projector = f.projector({
    ...daemonFsAdapter,
    linkReplace: {
      supports: (path, purpose) => native.supports(path, purpose),
      link: (target, aside, displaced) => native.link(target, aside, displaced),
      replace: async (from, target, displaced, beforeRename) => {
        replacements += 1;
        if (replacements === 1) await writeFile(target, dividedOutside);
        if (replacements === 2) {
          await link(target, join(f.root, 'backup.md'));
          await writeFile(target, `${dividedOutside}Newest.\n`);
        }
        return native.replace(from, target, displaced, beforeRename);
      },
    },
  });
  await projector.drain();
  expect(replacements).toBeGreaterThan(1);
  const sync = await f.files(projector);
  for (let pass = 0; pass < 4; pass += 1) await sync.reconcile();

  const texts = await Promise.all(
    (await readdir(f.folder, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => readFile(join(f.folder, entry.name), 'utf8')),
  );
  expect(texts.some((text) => text.includes('Newest.'))).toBe(true);
});

test.each(['renamed', 'linked'] as const)(
  'a publication abandoned when a read met an outside save as the page was %s aside stays held while disk and store differ, and the full pass that takes the save in releases it',
  async (aside) => {
    const f = await fixture([], dividedBase);
    await f.edit(dividedIncoming);
    let saved = false;
    const saveThenFailRead = async (): Promise<never> => {
      saved = true;
      if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await writeFile(f.target, dividedOutside, { flush: true });
      throw new PublicationFileError(
        'changed-during-read',
        'Publication file changed before being read',
      );
    };
    const native = createLinkReplace();
    const interrupted = f.projector(
      aside === 'renamed'
        ? {
            ...daemonFsAdapter,
            rename: async (from, to) => {
              if (!saved && from === f.target) await saveThenFailRead();
              await daemonFsAdapter.rename(from, to);
            },
          }
        : {
            ...daemonFsAdapter,
            linkReplace: {
              supports: (path, purpose) => native.supports(path, purpose),
              link: async (target, other, owned) => {
                if (!saved && owned.source === 'capture') await saveThenFailRead();
                return native.link(target, other, owned);
              },
              replace: (from, target, owned, beforeRename) =>
                native.replace(from, target, owned, beforeRename),
            },
          },
    );
    expect(await interrupted.drain()).toMatchObject({
      settled: 0,
      conflicts: [],
      failedPublications: [{ docId: f.key.docId, code: 'changed-during-read' }],
    });
    expect(saved).toBe(true);
    expect(await f.publication()).toMatchObject({
      phase: 'prepared',
      displacedBytes: null,
      displacedIdentity: aside === 'renamed' ? null : expect.any(String),
    });
    const projector = f.projector();
    expect(await projector.recoverOwnedPublications()).toEqual({
      settled: 0,
      conflicts: [f.key.docId],
    });
    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
    expect(await f.publication()).toMatchObject({ phase: 'held' });
    expect(await f.disk()).toBe(dividedOutside);

    const pass = await (await f.files(projector)).reconcile();

    const conflicts = await f.storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).readConflicts(f.key),
    );
    expect(
      { pass, conflicts, disk: await f.disk(), publication: await f.publication() },
      JSON.stringify({ root: f.root }),
    ).toMatchObject({
      pass: { accepted: 1, conflicts: [], projection: { settled: 1, conflicts: [] } },
      conflicts: [],
      disk: dividedMerged,
      publication: null,
    });
    expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
  },
);

test('held publication warnings identify changed conflict rows while a healthy sibling settles', async () => {
  const healthyBase = 'Healthy base before the hold.\n';
  const healthyNext = 'Healthy publication beside the hold.\n';
  const outside = 'Outside bytes retained by the hold.\n';
  const f = await fixture([{ name: 'healthy.md', content: healthyBase }]);
  await f.edit(earlier);
  const healthy = await f.edit(healthyNext, 'healthy');
  const warnings: unknown[] = [];
  let changed = false;
  const options = {
    db: f.db,
    folder: f.folder,
    bindingId: f.bindingId,
    transactCanonical: f.storage.transactCanonical,
    logger: { warn: (record: unknown) => warnings.push(record) },
    fsAdapter: {
      ...daemonFsAdapter,
      rename: async (from: string, to: string) => {
        if (!changed && from === f.target) {
          changed = true;
          await writeFile(from, outside, { flush: true });
        }
        await rename(from, to);
      },
    },
  };
  const projector = new LocalProjector(options);
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [f.key.docId] });
  expect(changed).toBe(true);
  expect(await f.disk()).toBe(outside);
  expect(await f.disk('healthy')).toBe(healthyNext);
  expect((await LocalProjectionJournal.status(f.db, f.bindingId, healthy.docId)).state).toBe(
    'settled',
  );
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(conflicts).toContainEqual(
    expect.objectContaining({ reason: 'unaccounted-file', ours: outside, theirs: earlier }),
  );
  expect.soft(warnings).toEqual([
    expect.objectContaining({
      docId: f.key.docId,
      relPath: 'note.md',
      reason: 'unaccounted-file',
    }),
  ]);
  expect(await projector.recoverOwnedPublications()).toEqual({
    settled: 0,
    conflicts: [f.key.docId],
  });
  expect.soft(warnings).toHaveLength(1);
  expect(await f.disk()).toBe(outside);
});

function storeWrites(f: Awaited<ReturnType<typeof fixture>>) {
  const changes = async () =>
    (await f.db.query<{ n: number }>('SELECT total_changes() AS n')).rows[0]?.n ?? 0;
  return async (pass: () => Promise<unknown>) => {
    const before = await changes();
    const result = await pass();
    return { result, writes: (await changes()) - before };
  };
}

async function heldPage() {
  const f = await fixture();
  await f.edit(earlier);
  const outside = 'Outside bytes retained by the hold.\n';
  let saved = false;
  const projector = f.projector({
    ...daemonFsAdapter,
    rename: async (from, to) => {
      if (!saved && from === f.target) {
        saved = true;
        await writeFile(from, outside, { flush: true });
      }
      await daemonFsAdapter.rename(from, to);
    },
  });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(await f.publication()).toMatchObject({ phase: 'held', holdReason: 'unaccounted-file' });
  return { f, projector, outside, writesDuring: storeWrites(f) };
}

test('a held page whose inputs have not changed is not evaluated again by later passes', async () => {
  const { f, projector, outside, writesDuring } = await heldPage();
  const held = { result: { settled: 0, conflicts: [f.key.docId] } };
  const first = await writesDuring(() => projector.recoverOwnedPublications());
  expect(first).toMatchObject(held);
  expect(first.writes).toBeGreaterThan(0);

  for (const pass of [
    () => projector.recoverOwnedPublications(),
    () => projector.drain(),
    () => projector.recoverOwnedPublications(),
  ])
    expect(await writesDuring(pass)).toEqual({ ...held, writes: 0 });
  expect(await f.publication()).toMatchObject({ phase: 'held' });
  expect(await f.disk()).toBe(outside);
});

test.each([
  [
    'its publication record',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      const held = await f.publication();
      if (held === null) throw new Error('Missing held publication');
      await f.storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).writePublication(f.key, {
          ...held,
          localBytes: Buffer.from('A later outside version.\n'),
        }),
      );
    },
  ],
  [
    'the page file on disk',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      const later = new Date(Date.now() + 60_000);
      await utimes(f.target, later, later);
    },
  ],
  [
    'its publication stage file',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      const held = await f.publication();
      if (held === null) throw new Error('Missing held publication');
      const later = new Date(Date.now() + 60_000);
      await utimes(publicationArtifactPath(f.target, held, 'stage'), later, later);
    },
  ],
  [
    'its base',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      await f.storage.transactCanonical((tx) =>
        tx.query('UPDATE base_content SET seq = seq + 1 WHERE workspace_id = ? AND doc_id = ?', [
          f.key.workspaceId,
          f.key.docId,
        ]),
      );
    },
  ],
  [
    'its mapping',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      await f.storage.transactCanonical((tx) =>
        tx.query(
          "UPDATE doc_mapping SET content_hash = 'changed' WHERE workspace_id = ? AND doc_id = ?",
          [f.key.workspaceId, f.key.docId],
        ),
      );
    },
  ],
  [
    'the store head',
    async ({ f }: Awaited<ReturnType<typeof heldPage>>) => {
      await f.edit(latest);
    },
  ],
])('a held page is evaluated again when %s changes', async (_input, change) => {
  const page = await heldPage();
  const { f, projector, writesDuring } = page;
  await projector.recoverOwnedPublications();
  expect(await writesDuring(() => projector.recoverOwnedPublications())).toMatchObject({
    writes: 0,
  });

  await change(page);

  const next = await writesDuring(() => projector.recoverOwnedPublications());
  expect(next).toMatchObject({ result: { settled: 0, conflicts: [f.key.docId] } });
  expect(next.writes).toBeGreaterThan(0);
});

test('a held page records its conflict again each time the conflict is cleared', async () => {
  const { f, projector, outside } = await heldPage();
  const conflicts = () =>
    f.storage.transactCanonical((tx) => CustodyStore.fromTransaction(tx).readConflicts(f.key));
  await projector.recoverOwnedPublications();
  for (const _round of [1, 2]) {
    await f.storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).clearConflicts(f.key),
    );
    expect(await conflicts()).toEqual([]);
    expect(await projector.recoverOwnedPublications()).toEqual({
      settled: 0,
      conflicts: [f.key.docId],
    });
    expect(await conflicts()).toContainEqual(
      expect.objectContaining({ reason: 'unaccounted-file', ours: outside }),
    );
  }
});

test('a held rename is evaluated again when the file at its old path changes', async () => {
  const outside = 'An outside save at the renamed path.\n';
  const f = await fixture();
  await f.edit(earlier);
  expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  const target = join(f.folder, 'renamed.md');
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing production publication seam');
  let saved = false;
  const projector = f.projector({
    ...daemonFsAdapter,
    publish: async (from, to) => {
      await publish(from, to);
      if (saved || to !== target) return;
      saved = true;
      await writeFile(target, outside, { flush: true });
    },
  });
  expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
  expect(await f.publication()).toMatchObject({
    phase: 'held',
    sourceRemoval: { relPath: 'note.md', completed: false },
  });
  const writesDuring = storeWrites(f);
  await projector.recoverOwnedPublications();
  expect(await writesDuring(() => projector.recoverOwnedPublications())).toMatchObject({
    writes: 0,
  });

  const later = new Date(Date.now() + 60_000);
  await utimes(f.target, later, later);

  const next = await writesDuring(() => projector.recoverOwnedPublications());
  expect(next).toMatchObject({ result: { settled: 0, conflicts: [f.key.docId] } });
  expect(next.writes).toBeGreaterThan(0);
  expect(await f.disk()).toBe(earlier);
  expect(await readFile(target, 'utf8')).toBe(outside);
});

test.each([
  ['returns to its published text', base, 'deleted'],
  ['still differs from its published text', latest, 'recreated'],
] as const)(
  'a held document whose file is deleted and whose canonical text %s is settled by file sync beside another document',
  async (_, canonical, expected) => {
    const healthyBase = 'Healthy base before the deletion.\n';
    const healthyNext = 'Healthy publication beside the held deletion.\n';
    const outside = 'Outside bytes retained by the hold.\n';
    const f = await fixture([{ name: 'healthy.md', content: healthyBase }]);
    await f.edit(earlier);
    let changed = false;
    const projector = new LocalProjector({
      db: f.db,
      folder: f.folder,
      bindingId: f.bindingId,
      transactCanonical: f.storage.transactCanonical,
      fsAdapter: {
        ...daemonFsAdapter,
        rename: async (from: string, to: string) => {
          if (!changed && from === f.target) {
            changed = true;
            await writeFile(from, outside, { flush: true });
          }
          await rename(from, to);
        },
      },
    });
    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
    expect(await f.publication()).toMatchObject({ phase: 'held' });
    await f.edit(canonical);
    await rm(f.target);
    const healthy = await f.edit(healthyNext, 'healthy');
    const outcome = await (await f.files(projector)).reconcile().then(
      (pass) => ({ kind: 'reconciled', pass }),
      (error: unknown) => ({ kind: 'rejected', message: String(error) }),
    );
    const document = await f.db.query<{ deleted_at: number | null }>(
      'SELECT deleted_at FROM docs WHERE doc_id = ?',
      [f.key.docId],
    );
    expect(
      {
        outcome,
        publication: (await f.publication())?.phase ?? null,
        deleted: document.rows[0]?.deleted_at !== null,
        mapping:
          (await f.storage.transactCanonical(
            (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
          )) ?? null,
        conflicts: await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        ),
        healthy: (await LocalProjectionJournal.status(f.db, f.bindingId, healthy.docId)).state,
        healthyDisk: await f.disk('healthy'),
        note: lstatSync(f.target, { throwIfNoEntry: false }) ? await f.disk() : null,
        outsideRetained: (
          await f.db.query<{ bytes: Uint8Array }>(
            'SELECT bytes FROM recovery_version WHERE doc_id = ?',
            [f.key.docId],
          )
        ).rows.some((row) => Buffer.from(row.bytes).toString('utf8') === outside),
      },
      JSON.stringify({ root: f.root }),
    ).toEqual({
      outcome: {
        kind: 'reconciled',
        pass: expect.objectContaining({
          conflicts: [],
          namespaceChanges: [],
          projection: expect.objectContaining({ conflicts: [] }),
        }),
      },
      publication: null,
      deleted: expected === 'deleted',
      mapping: expected === 'deleted' ? null : 'note.md',
      conflicts: [],
      healthy: 'settled',
      healthyDisk: healthyNext,
      note: expected === 'deleted' ? null : canonical,
      outsideRetained: true,
    });
  },
);

test('recovery does not label an outside rewrite as its old publication after intake advances the base', async () => {
  const f = await fixture([], dividedBase);
  const prior = await f.edit(dividedIncoming);
  const interruption = new Error('Interrupted after native publication');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const identity = lstatSync(f.target, { bigint: true });
  const save = async (content: string) => {
    if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(f.target, content, { flush: true });
    const observed = lstatSync(f.target, { bigint: true });
    expect(`${observed.dev}:${observed.ino}`).toBe(`${identity.dev}:${identity.ino}`);
  };
  await save(dividedOutside);
  const accepted = await f.acceptDisk();
  if (accepted.kind !== 'accepted')
    throw new Error(`Intake did not accept outside save: ${accepted.kind}`);
  expect(accepted.operationId).toBeGreaterThan(prior.operationId);
  const durableBase = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readBase(f.key),
  );
  expect(Buffer.from(durableBase?.baseBytes ?? []).toString('utf8')).toBe(dividedOutside);
  const current = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
  if (!current) throw new Error('Missing merged publication ticket');
  expect(Buffer.from(await LocalProjectionJournal.readBytes(f.db, current)).toString('utf8')).toBe(
    dividedMerged,
  );
  await save(dividedIncoming);
  const projector = f.projector();
  expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });
  const pass = await projector.drain();
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(
    {
      pass,
      disk: await f.disk(),
      settled: await LocalProjectionJournal.isSettled(f.db, current),
      conflicts,
    },
    JSON.stringify({ root: f.root, prior: prior.operationId, current: current.operationId }),
  ).toMatchObject({
    pass: { settled: 0, conflicts: [f.key.docId] },
    disk: dividedIncoming,
    settled: false,
    conflicts: expect.arrayContaining([
      expect.objectContaining({ ours: dividedIncoming, theirs: dividedMerged }),
    ]),
  });
});

test('file sync accepts a held rename source without treating the owned destination as a new file', async () => {
  const healthyBase = 'Healthy document before rename recovery.\n';
  const healthyNext = 'Healthy document after rename recovery.\n';
  const f = await fixture([{ name: 'healthy.md', content: healthyBase }], dividedBase);
  await f.edit(dividedIncoming);
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  const healthy = await f.edit(healthyNext, 'healthy');
  const newTarget = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted before original rename source removal');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === newTarget) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  expect(await readFile(newTarget, 'utf8')).toBe(dividedIncoming);
  expect(await f.disk()).toBe(dividedIncoming);
  const acknowledged = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readBase(f.key),
  );
  expect(Buffer.from(acknowledged?.baseBytes ?? []).toString('utf8')).toBe(dividedIncoming);
  if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await writeFile(f.target, dividedOutside, { flush: true });
  const projector = f.projector();
  expect(await projector.recoverOwnedPublications()).toEqual({
    settled: 0,
    conflicts: [f.key.docId],
  });
  const pass = await (await f.files(projector)).reconcile();
  expect(
    {
      pass,
      destination: await readFile(newTarget, 'utf8'),
      originalPresent: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
      healthyDisk: await f.disk('healthy'),
      healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
    },
    JSON.stringify({ root: f.root }),
  ).toMatchObject({
    pass: {
      accepted: 1,
      namespaceChanges: [],
      conflicts: [],
      projection: { settled: 2, conflicts: [] },
    },
    destination: dividedOutside,
    originalPresent: false,
    healthyDisk: healthyNext,
    healthySettled: true,
  });
});

test('rename recovery does not label an outside destination rewrite as its old publication after source intake', async () => {
  const f = await fixture([], dividedBase);
  await f.edit(dividedIncoming);
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    }),
  ).toMatchObject({ ok: true });
  const prior = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
  if (!prior) throw new Error('Missing renamed publication ticket');
  const destination = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted after native rename publication');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === destination) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  expect(await readFile(destination, 'utf8')).toBe(dividedIncoming);
  expect(await f.disk()).toBe(dividedIncoming);
  const acknowledged = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readBase(f.key),
  );
  expect(Buffer.from(acknowledged?.baseBytes ?? []).toString('utf8')).toBe(dividedIncoming);
  if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await writeFile(f.target, dividedOutside, { flush: true });
  const accepted = await f.acceptDisk();
  if (accepted.kind !== 'accepted')
    throw new Error(`Intake did not accept outside source save: ${accepted.kind}`);
  expect(accepted.operationId).toBeGreaterThan(prior.operationId);
  expect(
    await f.storage.transactCanonical(
      (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
    ),
  ).toBe('note.md');
  const current = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
  if (!current) throw new Error('Missing merged rename publication ticket');
  expect(Buffer.from(await LocalProjectionJournal.readBytes(f.db, current)).toString('utf8')).toBe(
    dividedOutside,
  );
  const identity = lstatSync(destination, { bigint: true });
  for (const content of ['A later outside destination draft.\n', dividedIncoming]) {
    if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(destination, content, { flush: true });
    const observed = lstatSync(destination, { bigint: true });
    expect(`${observed.dev}:${observed.ino}`).toBe(`${identity.dev}:${identity.ino}`);
  }
  const projector = f.projector();
  await projector.recoverOwnedPublications();
  const pass = await projector.drain();
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(
    {
      pass,
      destination: await readFile(destination, 'utf8'),
      settled: await LocalProjectionJournal.isSettled(f.db, current),
      conflicts,
    },
    JSON.stringify({ root: f.root, prior: prior.operationId, current: current.operationId }),
  ).toMatchObject({
    pass: { settled: 0, conflicts: [f.key.docId] },
    destination: dividedIncoming,
    settled: false,
    conflicts: expect.arrayContaining([
      expect.objectContaining({ ours: dividedIncoming, theirs: dividedOutside }),
    ]),
  });
});

test.each([
  'same inode rewrite',
  'different inode',
  'changed content',
  'nonowned hardlink',
  'foreign owner',
] as const)('active rename intake preserves a %s after source acknowledgment', async (change) => {
  const healthyBase = 'Healthy document before active intent intake.\n';
  const healthyNext = 'Healthy document after active intent intake.\n';
  const f = await fixture([{ name: 'healthy.md', content: healthyBase }], dividedBase);
  await f.edit(dividedIncoming);
  const attribution = { actor: 'user', session: 'editor', summary: undefined };
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const healthy = await f.edit(healthyNext, 'healthy');
  const destination = join(f.folder, 'renamed.md');
  const interruption = new Error('Interrupted after native rename destination publication');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          publishFile(from, to, false);
          if (to === destination) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const initial = lstatSync(destination, { bigint: true });
  expect(await f.disk()).toBe(dividedIncoming);
  if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await writeFile(f.target, dividedOutside, { flush: true });
  let changed = false;
  let foreignId: string | undefined;
  const outsideDraft = 'A later destination draft after source acknowledgment.\n';
  const sync = await f.files(f.projector(), async (docId) => {
    if (docId !== f.key.docId || changed) return;
    const acknowledged = await f.storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).readBase(f.key),
    );
    expect(Buffer.from(acknowledged?.baseBytes ?? []).toString('utf8')).toBe(dividedOutside);
    if (change === 'foreign owner') {
      expect(
        await f.storage.docRegistry.rename({
          scope: 'doc',
          from: storedDocumentPath('renamed.md'),
          to: storedDocumentPath('elsewhere.md'),
          attribution,
        }),
      ).toMatchObject({ ok: true });
      expect(
        await f.storage.docRegistry.create(storedDocumentPath('renamed.md'), attribution),
      ).toMatchObject({
        ok: true,
      });
      foreignId = f.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'));
      expect(foreignId).toBeDefined();
      expect(foreignId).not.toBe(f.key.docId);
    } else if (change === 'nonowned hardlink') {
      const other = join(f.root, 'unrelated-link');
      if (lstatSync(other, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await link(destination, other);
      expect(lstatSync(destination).nlink).toBe(2);
    } else {
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      if (change === 'different inode') {
        const retained = join(f.root, 'previous-destination');
        if (lstatSync(retained, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error('Fixture writes refuse symlinks');
        await rename(destination, retained);
        await writeFile(destination, dividedIncoming, { flag: 'wx', flush: true });
      } else {
        await writeFile(destination, outsideDraft, { flush: true });
        if (change === 'same inode rewrite')
          await writeFile(destination, dividedIncoming, { flush: true });
      }
      const observed = lstatSync(destination, { bigint: true });
      if (change === 'different inode')
        expect(`${observed.dev}:${observed.ino}`).not.toBe(`${initial.dev}:${initial.ino}`);
      else expect(`${observed.dev}:${observed.ino}`).toBe(`${initial.dev}:${initial.ino}`);
    }
    changed = true;
  });
  const outcome = await sync.reconcile().then(
    (pass) => ({ kind: 'completed' as const, pass }),
    (error: unknown) => ({ kind: 'refused' as const, error: String(error) }),
  );
  expect(changed).toBe(true);
  expect(await readFile(destination, 'utf8')).toBe(
    change === 'changed content' ? outsideDraft : dividedIncoming,
  );
  expect(
    await f.storage.transactCanonical(
      (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
    ),
  ).toBe('note.md');
  if (change === 'nonowned hardlink') {
    expect(outcome, JSON.stringify({ root: f.root, change })).toMatchObject({
      kind: 'refused',
      error: expect.stringContaining('hardlink'),
    });
    expect(await readFile(join(f.root, 'unrelated-link'), 'utf8')).toBe(dividedIncoming);
    return;
  }
  if (change === 'foreign owner') {
    expect(outcome, JSON.stringify({ root: f.root, change })).toMatchObject({
      kind: 'completed',
      pass: {
        namespaceChanges: ['renamed.md'],
        held: expect.arrayContaining([f.key.docId, foreignId]),
        projection: { conflicts: [] },
      },
    });
    expect(f.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(foreignId);
    expect(await f.disk('healthy')).toBe(healthyNext);
    expect(await LocalProjectionJournal.isSettled(f.db, healthy)).toBe(true);
    return;
  }
  const conflicts = await f.storage.transactCanonical((tx) =>
    CustodyStore.fromTransaction(tx).readConflicts(f.key),
  );
  expect(
    {
      outcome,
      conflicts,
      healthyDisk: await f.disk('healthy'),
      healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
    },
    JSON.stringify({ root: f.root, change }),
  ).toMatchObject({
    outcome: {
      kind: 'completed',
      pass: {
        namespaceChanges: [],
        conflicts: [f.key.docId],
        projection: { settled: 1, conflicts: [f.key.docId] },
      },
    },
    conflicts: expect.arrayContaining([
      expect.objectContaining({
        ours: change === 'changed content' ? outsideDraft : dividedIncoming,
        theirs: dividedOutside,
      }),
    ]),
    healthyDisk: healthyNext,
    healthySettled: true,
  });
});

test.each([
  { action: 'removed', released: true },
  { action: 'restored', released: false },
] as const)(
  'a document held for a rewritten rename destination is released when that file is $action: $released',
  async ({ action, released }) => {
    const f = await fixture([], dividedBase);
    await f.edit(dividedIncoming);
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const destination = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted after native rename destination publication');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === destination) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(f.target, dividedOutside, { flush: true });
    const outsideDraft = 'Another app rewrote the rename destination.\n';
    let rewritten = false;
    const sync = await f.files(f.projector(), async (docId) => {
      if (docId !== f.key.docId || rewritten) return;
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await writeFile(destination, outsideDraft, { flush: true });
      rewritten = true;
    });
    const hold = async () => ({
      reasons: (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason),
      publication: (await f.publication())?.phase ?? null,
      mapping:
        (await f.storage.transactCanonical(
          (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
        )) ?? null,
      draftRetained: (
        await f.db.query<{ bytes: Uint8Array }>(
          'SELECT bytes FROM recovery_version WHERE doc_id = ?',
          [f.key.docId],
        )
      ).rows.some((row) => Buffer.from(row.bytes).toString('utf8') === outsideDraft),
    });
    const heldPass = await sync.reconcile();
    expect(rewritten).toBe(true);
    expect(
      { pass: heldPass, hold: await hold() },
      JSON.stringify({ root: f.root, action }),
    ).toMatchObject({
      pass: { projection: { conflicts: [f.key.docId] } },
      hold: {
        reasons: expect.arrayContaining(['publication-destination-changed']),
        publication: 'held',
        mapping: 'note.md',
        draftRetained: true,
      },
    });

    if (action === 'removed') await rm(destination);
    else {
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await writeFile(destination, dividedIncoming, { flush: true });
    }
    const pass = await sync.reconcile();

    expect({ pass, hold: await hold() }, JSON.stringify({ root: f.root, action })).toMatchObject(
      released
        ? {
            pass: { conflicts: [], namespaceChanges: [], projection: { conflicts: [] } },
            hold: { reasons: [], publication: null, mapping: 'renamed.md', draftRetained: true },
          }
        : {
            pass: { projection: { conflicts: [f.key.docId] } },
            hold: {
              reasons: expect.arrayContaining(['publication-destination-changed']),
              publication: 'held',
              mapping: 'note.md',
              draftRetained: true,
            },
          },
    );
  },
);

test.each(['in place', 'as a new file'] as const)(
  'a document held for a rewritten rename destination is released when its page text is restored there %s',
  async (restore) => {
    const f = await fixture([], dividedBase);
    await f.edit(dividedIncoming);
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const destination = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted after native rename destination publication');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === destination) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(f.target, dividedOutside, { flush: true });
    const outsideDraft = 'Another app rewrote the rename destination.\n';
    let rewritten = false;
    const sync = await f.files(f.projector(), async (docId) => {
      if (docId !== f.key.docId || rewritten) return;
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await writeFile(destination, outsideDraft, { flush: true });
      rewritten = true;
    });
    const hold = async () => ({
      reasons: (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason),
      publication: (await f.publication())?.phase ?? null,
      mapping:
        (await f.storage.transactCanonical(
          (tx) => CustodyStore.fromTransaction(tx).readMapping(f.key)?.relPath,
        )) ?? null,
      draftRetained: (
        await f.db.query<{ bytes: Uint8Array }>(
          'SELECT bytes FROM recovery_version WHERE doc_id = ?',
          [f.key.docId],
        )
      ).rows.some((row) => Buffer.from(row.bytes).toString('utf8') === outsideDraft),
    });
    const heldPass = await sync.reconcile();
    const held = await hold();
    expect(rewritten).toBe(true);
    expect({ pass: heldPass, held }, JSON.stringify({ root: f.root, restore })).toMatchObject({
      pass: { projection: { conflicts: [f.key.docId] } },
      held: {
        reasons: expect.arrayContaining(['publication-destination-changed']),
        publication: 'held',
        mapping: 'note.md',
        draftRetained: true,
      },
    });
    await sync.reconcile();
    expect(await hold()).toEqual(held);

    const pending = (await LocalProjectionJournal.pending(f.db, f.bindingId)).filter(
      (ticket) => ticket.docId === f.key.docId,
    );
    expect(pending.map((ticket) => ticket.relPath)).toEqual(['renamed.md']);
    const [revision] = pending;
    if (revision === undefined) throw new Error('Missing pending rename');
    const pageText = await LocalProjectionJournal.readBytes(f.db, revision);
    if (restore === 'in place') {
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      await writeFile(destination, pageText, { flush: true });
    } else {
      const replacement = join(f.root, 'replacement.md');
      await writeFile(replacement, pageText, { flag: 'wx', flush: true });
      await rename(replacement, destination);
    }
    const pass = await sync.reconcile();

    expect(
      {
        pass,
        hold: await hold(),
        destination: await f.disk('renamed'),
        sourceRemoved: lstatSync(f.target, { throwIfNoEntry: false }) === undefined,
      },
      JSON.stringify({ root: f.root, restore }),
    ).toMatchObject({
      pass: { conflicts: [], namespaceChanges: [], projection: { conflicts: [] } },
      hold: { reasons: [], publication: null, mapping: 'renamed.md', draftRetained: true },
      destination: Buffer.from(pageText).toString('utf8'),
      sourceRemoved: true,
    });
  },
);

test.each([
  'captured earlier destination',
  'captured before current acknowledgment',
  'current acknowledged destination',
] as const)(
  'active rename intake accounts the %s independently of the later read',
  async (boundary) => {
    const healthyBase = 'Healthy document before the inventory handoff.\n';
    const healthyNext = 'Healthy document after the inventory handoff.\n';
    const f = await fixture([{ name: 'healthy.md', content: healthyBase }], dividedBase);
    await f.edit(dividedIncoming);
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const healthy = await f.edit(healthyNext, 'healthy');
    const destination = join(f.folder, 'renamed.md');
    const interruption = new Error('Interrupted before the inventory handoff');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          publish: async (from, to) => {
            publishFile(from, to, false);
            if (to === destination) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    await writeFile(f.target, dividedOutside, { flush: true });
    const captured = 'An outside destination version present during inventory.\n';
    let wroteBeforeInventory = false;
    let wroteAfterInventory = false;
    const sync = await f.files(
      f.projector(),
      async (docId) => {
        if (docId !== f.key.docId) return;
        if (boundary !== 'current acknowledged destination')
          expect(wroteBeforeInventory).toBe(true);
        if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new Error('Fixture writes refuse symlinks');
        await writeFile(
          destination,
          boundary === 'captured earlier destination' ? dividedIncoming : dividedOutside,
          { flush: true },
        );
        wroteAfterInventory = true;
      },
      {
        isExcluded: (path) => {
          if (
            boundary !== 'current acknowledged destination' &&
            path === 'renamed.md' &&
            !wroteBeforeInventory
          ) {
            if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
              throw new Error('Fixture writes refuse symlinks');
            writeFileSync(destination, captured, { flush: true });
            wroteBeforeInventory = true;
          }
          return false;
        },
        isDirExcluded: (path) => path === '.openknowledge',
      },
    );
    const pass = await sync.reconcile();
    expect(wroteAfterInventory).toBe(true);
    expect(await f.disk('healthy')).toBe(healthyNext);
    expect(await LocalProjectionJournal.isSettled(f.db, healthy)).toBe(true);
    const conflicts = await f.storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).readConflicts(f.key),
    );
    if (boundary !== 'current acknowledged destination') {
      expect(
        { pass, conflicts, destination: await readFile(destination, 'utf8') },
        JSON.stringify({ root: f.root, boundary }),
      ).toMatchObject({
        pass: {
          namespaceChanges: [],
          conflicts: [f.key.docId],
          projection: { settled: 1, conflicts: [f.key.docId] },
        },
        conflicts: expect.arrayContaining([
          expect.objectContaining({ ours: captured, theirs: dividedOutside }),
          ...(boundary === 'captured earlier destination'
            ? [expect.objectContaining({ ours: dividedIncoming, theirs: dividedOutside })]
            : []),
        ]),
        destination: boundary === 'captured earlier destination' ? dividedIncoming : dividedOutside,
      });
    } else {
      expect(
        {
          pass,
          conflicts,
          destination: await readFile(destination, 'utf8'),
          sourcePresent: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
        },
        JSON.stringify({ root: f.root, boundary }),
      ).toMatchObject({
        pass: {
          accepted: 1,
          namespaceChanges: [],
          conflicts: [],
          projection: { settled: 2, conflicts: [] },
        },
        conflicts: [],
        destination: dividedOutside,
        sourcePresent: false,
      });
    }
  },
);

const ntfs = process.platform === 'win32';

function mappingOfLandedFile(landed: BigIntStats | undefined) {
  return {
    relPath: 'note.md',
    fileIdentity: `${landed?.dev}:${landed?.ino}`,
    ...(ntfs ? {} : { fileBirth: String(landed?.birthtimeNs) }),
  };
}

test('a deletion after publication survives interruption after its base settles', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  await f.db.query(`CREATE TRIGGER interrupt_absence_retirement BEFORE DELETE ON pending_op
    WHEN OLD.op_id = 'ok:publication:v1'
    BEGIN SELECT RAISE(ABORT, 'absence retirement unavailable'); END`);
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing publication seam');
  let removed: BigIntStats | undefined;
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          await publish(from, to);
          if (to !== f.target || removed !== undefined) return;
          expect(await f.disk()).toBe(earlier);
          removed = lstatSync(f.target, { bigint: true });
          await unlink(f.target);
        },
      })
      .drain(),
  ).rejects.toThrow('absence retirement unavailable');
  expect(removed).toBeDefined();
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  await f.storage.transactCanonical((tx) => {
    const custody = CustodyStore.fromTransaction(tx);
    expect(new TextDecoder().decode(custody.readBase(f.key)?.baseBytes)).toBe(earlier);
    expect(custody.readAcknowledgedFile(f.key)).toBeNull();
    expect(custody.readMapping(f.key)).toMatchObject(mappingOfLandedFile(removed));
  });
  expect(await f.publication()).toMatchObject({ publicationSucceeded: true, localBytes: null });
  await f.db.query('DROP TRIGGER interrupt_absence_retirement');
  const projector = f.projector();
  expect(await projector.recoverOwnedPublications()).toEqual({ settled: 0, conflicts: [] });
  expect(await f.publication()).toBeNull();
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  expect(await (await f.files(projector)).reconcile()).toMatchObject({
    namespaceChanges: [],
    conflicts: [],
    projection: { conflicts: [] },
  });
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeUndefined();
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
});

test('a deletion that lands just before its publication settles removes the page instead of restoring it, and a new file given its number is a new page', async () => {
  const f = await fixture();
  if (!ntfs) await changeAfterBirth(f.folder);
  const ticket = await f.edit(earlier);
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing publication seam');
  let published = false;
  let removed: BigIntStats | undefined;
  const projector = f.projector({
    ...daemonFsAdapter,
    publish: async (from, to) => {
      await publish(from, to);
      if (to === f.target) published = true;
    },
    unlink: async (path) => {
      if (published && removed === undefined) {
        expect(await f.disk()).toBe(earlier);
        removed = lstatSync(f.target, { bigint: true });
        await unlink(f.target);
      }
      await unlink(path);
    },
  });

  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(removed).toBeDefined();
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  expect(await f.publication()).toBeNull();
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  await f.storage.transactCanonical((tx) => {
    const custody = CustodyStore.fromTransaction(tx);
    expect(new TextDecoder().decode(custody.readBase(f.key)?.baseBytes)).toBe(earlier);
    expect(custody.readAcknowledgedFile(f.key)).toBeNull();
    expect(custody.readConflicts(f.key)).toEqual([]);
    expect(custody.readMapping(f.key)).toMatchObject(mappingOfLandedFile(removed));
  });
  const other = join(f.folder, 'other.md');
  await writeBornAfter(other, ntfs ? latest : earlier, String(removed?.birthtimeNs));
  if (!ntfs) await changeAfterBirth(other);
  const successor = lstatSync(other, { bigint: true });
  await f.db.query('UPDATE doc_mapping SET file_identity = ? WHERE doc_id = ?', [
    `${successor.dev}:${successor.ino}`,
    f.key.docId,
  ]);

  expect(await (await f.files(projector)).reconcile()).toMatchObject({
    namespaceChanges: [],
    conflicts: [],
    projection: { conflicts: [] },
  });
  const created = f.storage.docRegistry.idForPath(storedDocumentPath('other.md'));
  expect(created).toBeDefined();
  expect(created).not.toBe(f.key.docId);
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeUndefined();
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
});

test.each(['before', 'after'] as const)(
  'a renamed page deleted as its rename lands, %s the materializer reads it back, keeps the rename in conflict',
  async (window) => {
    const f = await fixture();
    await f.edit(earlier);
    expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('renamed.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const ticket = (await LocalProjectionJournal.pending(f.db, f.bindingId))
      .filter((pending) => pending.docId === f.key.docId)
      .at(-1);
    if (ticket === undefined) throw new Error('Missing renamed publication');
    const destination = join(f.folder, ticket.relPath);
    const publish = daemonFsAdapter.publish;
    if (publish === undefined) throw new Error('Missing publication seam');
    let published = false;
    let removed = false;
    const remove = async () => {
      expect(await readFile(destination, 'utf8')).toBe(earlier);
      await unlink(destination);
      removed = true;
    };
    const projector = f.projector({
      ...daemonFsAdapter,
      publish: async (from, to) => {
        await publish(from, to);
        if (to !== destination) return;
        published = true;
        if (window === 'before') await remove();
      },
      unlink: async (path) => {
        if (window === 'after' && published && !removed) await remove();
        await unlink(path);
      },
    });

    expect(await projector.drain()).toEqual({ settled: 0, conflicts: [f.key.docId] });
    expect(removed).toBe(true);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
    expect(lstatSync(destination, { throwIfNoEntry: false })).toBeUndefined();
    expect(await f.disk()).toBe(earlier);
  },
);

test('recovery retains an outside save observed before publication retirement', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const interruption = new Error('Interrupted after publishing the recovery destination');
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing publication seam');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          await publish(from, to);
          if (to === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  expect(await f.disk()).toBe(earlier);
  const publication = await f.publication();
  expect(publication).not.toBeNull();
  const commitBase = CustodyStore.prototype.commitBase;
  let wroteOutside = false;
  const commit = vi.spyOn(CustodyStore.prototype, 'commitBase').mockImplementation(function (
    this: CustodyStore,
    ...args
  ) {
    const result = commitBase.apply(this, args);
    if (result && args[0].docId === f.key.docId && !wroteOutside) {
      if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      writeFileSync(f.target, latest, { flush: true });
      wroteOutside = true;
    }
    return result;
  });
  onTestFinished(() => commit.mockRestore());

  await f.projector().recoverOwnedPublications();

  expect(wroteOutside).toBe(true);
  expect(await f.disk()).toBe(latest);
  const nextOutside = 'A later outside save D.\n';
  if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  await writeFile(f.target, nextOutside, { flush: true });
  expect(await f.disk()).toBe(nextOutside);
  expect(
    (await f.db.query<{ bytes: Buffer }>('SELECT bytes FROM recovery_version')).rows.map((row) =>
      row.bytes.toString('utf8'),
    ),
  ).toContain(latest);
});

test('absence recovery retains a recreation observed before a later save', async () => {
  const f = await fixture();
  await f.edit(earlier);
  await f.db.query(`CREATE TRIGGER interrupt_absence_retirement BEFORE DELETE ON pending_op
    WHEN OLD.op_id = 'ok:publication:v1'
    BEGIN SELECT RAISE(ABORT, 'absence retirement unavailable'); END`);
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing publication seam');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          await publish(from, to);
          if (to === f.target) await unlink(f.target);
        },
      })
      .drain(),
  ).rejects.toThrow('absence retirement unavailable');
  expect(await f.publication()).toMatchObject({ publicationSucceeded: true, localBytes: null });
  await f.db.query('DROP TRIGGER interrupt_absence_retirement');
  const outside = 'Outside recreation D.\n';
  const later = 'Later outside save E.\n';
  const recover = Materializer.prototype.recover;
  let recreated = false;
  const recovery = vi.spyOn(Materializer.prototype, 'recover').mockImplementation(async function (
    this: Materializer,
    key,
  ) {
    const result = await recover.call(this, key);
    if (key.docId === f.key.docId && result?.kind === 'held' && result.local === null) {
      expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
      writeFileSync(f.target, outside, { flag: 'wx', flush: true });
      recreated = true;
    }
    return result;
  });
  onTestFinished(() => recovery.mockRestore());
  const recordConflict = CustodyStore.prototype.recordConflict;
  let superseded = false;
  const conflict = vi.spyOn(CustodyStore.prototype, 'recordConflict').mockImplementation(function (
    this: CustodyStore,
    ...args
  ) {
    if (args[0].docId === f.key.docId && recreated && !superseded) {
      if (lstatSync(f.target, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('Fixture writes refuse symlinks');
      writeFileSync(f.target, later, { flush: true });
      superseded = true;
    }
    return recordConflict.apply(this, args);
  });
  onTestFinished(() => conflict.mockRestore());

  expect(await f.projector().recoverOwnedPublications()).toMatchObject({
    conflicts: [f.key.docId],
  });
  expect(recreated).toBe(true);
  expect(superseded).toBe(true);
  expect(await f.disk()).toBe(later);
  expect(
    (await f.db.query<{ bytes: Buffer }>('SELECT bytes FROM recovery_version')).rows.map((row) =>
      row.bytes.toString('utf8'),
    ),
  ).toContain(outside);
});

test.runIf(probeCaseInsensitiveTmp())(
  'a case-only rename whose file rename fails on a case-insensitive disk leaves the file in place, reports the page as not written, and publishes it once renaming works',
  async () => {
    const f = await fixture();
    expect(
      await f.storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('note.md'),
        to: storedDocumentPath('Note.md'),
        attribution: { actor: 'user', session: 'editor', summary: undefined },
      }),
    ).toMatchObject({ ok: true });
    const renamed = (await LocalProjectionJournal.pending(f.db, f.bindingId)).at(-1);
    if (!renamed) throw new Error('Missing pending rename');
    const busy = Object.assign(new Error('Resource busy or locked'), { code: 'EBUSY' });
    const respelled = join(f.folder, 'Note.md');
    const reasons = async () =>
      (
        await f.storage.transactCanonical((tx) =>
          CustodyStore.fromTransaction(tx).readConflicts(f.key),
        )
      ).map((conflict) => conflict.reason);
    const pages = async () => (await readdir(f.folder)).filter((name) => name.endsWith('.md'));

    const held = await f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          if (from === f.target && to === respelled) throw busy;
          await daemonFsAdapter.rename(from, to);
        },
      })
      .drain();

    expect(held.failedPublications).toEqual([
      { docId: f.key.docId, relPath: 'Note.md', code: 'EBUSY', message: 'Resource busy or locked' },
    ]);

    expect(await pages()).toEqual(['note.md']);
    expect(await f.disk()).toBe(base);
    expect(await reasons()).toEqual([]);
    expect(await f.publication()).toBeNull();
    expect(await LocalProjectionJournal.isSettled(f.db, renamed)).toBe(false);

    const edited = await f.edit(latest);
    expect((await f.projector().drain()).conflicts).toEqual([]);

    expect(await pages()).toEqual(['Note.md']);
    expect(await readFile(respelled, 'utf8')).toBe(latest);
    expect(await reasons()).toEqual([]);
    expect(await LocalProjectionJournal.isSettled(f.db, edited)).toBe(true);
  },
);

test('a page whose interrupted publication cannot be finished waits while another page publishes, and finishes once its file can be written', async () => {
  const f = await fixture([{ name: 'healthy.md', content: base }]);
  const ticket = await f.edit(earlier);
  const interruption = new Error('Interrupted after retaining the original file');
  await expect(
    f
      .projector({
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          if (from === f.target) throw interruption;
        },
      })
      .drain(),
  ).rejects.toBe(interruption);
  const healthy = await f.edit(latest, 'healthy');

  const held = await f
    .projector({
      ...daemonFsAdapter,
      publish: async (from, to) => {
        if (to === f.target) throw busyFile();
        await daemonFsAdapter.publish?.(from, to);
      },
    })
    .drain();

  expect({
    failed: held.failedPublications?.map(({ relPath, code }) => ({ relPath, code })),
    healthy: await f.disk('healthy'),
    healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
    pageSettled: await LocalProjectionJournal.isSettled(f.db, ticket),
  }).toEqual({
    failed: [{ relPath: 'note.md', code: 'EBUSY' }],
    healthy: latest,
    healthySettled: true,
    pageSettled: false,
  });

  expect(await f.projector().drain()).toMatchObject({ conflicts: [] });
  expect(await f.disk()).toBe(earlier);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
});

test.each([
  { code: 'EACCES', message: 'EACCES: permission denied' },
  { code: 'EPERM', message: 'EPERM: operation not permitted' },
  { code: 'ENOENT', message: 'ENOENT: no such file or directory' },
])(
  'a page whose interrupted publication cannot be finished with $code names its file and the error to a write and to withFilesSettled, and lands once the error clears',
  async ({ code, message }) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);
    const interruption = new Error('Interrupted after retaining the original file');
    await expect(
      f
        .projector({
          ...daemonFsAdapter,
          rename: async (from, to) => {
            await daemonFsAdapter.rename(from, to);
            if (from === f.target) throw interruption;
          },
        })
        .drain(),
    ).rejects.toBe(interruption);
    let failing = true;
    const sync = await f.files(
      f.projector({
        ...daemonFsAdapter,
        publish: async (from, to) => {
          if (failing)
            throw Object.assign(new Error(`${message}, rename '${from}' -> '${to}'`), {
              code,
              syscall: 'rename',
            });
          await daemonFsAdapter.publish?.(from, to);
        },
      }),
    );

    expect(
      await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: false,
        budgetMs: 10_000,
      }),
    ).toEqual({
      saved: false,
      reason: 'write-error',
      heldPath: 'note.md',
      heldKind: 'file',
      cause: `OpenKnowledge could not write note.md (${message}) and tries again on every pass; clearing that error, for example by closing an app that holds the file open, releases the page`,
    });
    expect(
      await sync.withFilesSettled(async () => 'ran').catch((error: Error) => error.message),
    ).toBe(
      `Local files have unresolved changes (files and folders OpenKnowledge could not write, retried on every pass: note.md (${message}))`,
    );

    failing = false;
    expect(
      await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: false,
        budgetMs: 10_000,
      }),
    ).toEqual({
      saved: true,
    });
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a page whose folder cannot be searched fails for the pass while another page saves, and saves once the folder can be searched again',
  async () => {
    const f = await fixture([
      { name: 'locked/page.md', content: base },
      { name: 'healthy.md', content: base },
    ]);
    const page = await f.edit(earlier, 'page');
    const healthy = await f.edit(latest, 'healthy');
    const locked = join(f.folder, 'locked');
    await chmod(locked, 0o000);
    onTestFinished(() => chmod(locked, 0o755));

    const pass = await f.projector().drain();
    await chmod(locked, 0o755);

    expect({
      failed: pass.failedPublications?.map(({ relPath, code }) => ({ relPath, code })),
      healthy: await f.disk('healthy'),
      healthySettled: await LocalProjectionJournal.isSettled(f.db, healthy),
      pageSettled: await LocalProjectionJournal.isSettled(f.db, page),
    }).toEqual({
      failed: [{ relPath: 'locked/page.md', code: 'EACCES' }],
      healthy: latest,
      healthySettled: true,
      pageSettled: false,
    });

    expect(await f.projector().drain()).toMatchObject({ conflicts: [] });
    expect(await f.disk('locked/page')).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, page)).toBe(true);
  },
);

test.each(['folder', 'symlink'] as const)(
  'a page renamed onto a name a %s holds and renamed on before the next pass lands at its new name, leaving the first name as it was',
  async (entry) => {
    const f = await fixture();
    const attribution = { actor: 'user', session: 'editor', summary: undefined } as const;
    const held = join(f.folder, 'renamed.md');
    const elsewhere = join(f.root, 'elsewhere.md');
    if (entry === 'folder') {
      await mkdir(held);
      await writeFile(join(held, 'inner.md'), latest);
    } else await symlink(elsewhere, held);
    for (const [from, to] of [
      [storedDocumentPath('note.md'), storedDocumentPath('renamed.md')],
      [storedDocumentPath('renamed.md'), storedDocumentPath('free.md')],
    ])
      expect(
        await f.storage.docRegistry.rename({ scope: 'doc', from, to, attribution }),
      ).toMatchObject({ ok: true });

    const pass = await f.projector().drain();

    expect({
      pass,
      moved: await f.disk('free'),
      oldFile: lstatSync(f.target, { throwIfNoEntry: false }) !== undefined,
      held:
        entry === 'folder' ? await readFile(join(held, 'inner.md'), 'utf8') : await readlink(held),
      next: await f.projector().drain(),
    }).toEqual({
      pass: { settled: 1, conflicts: [] },
      moved: base,
      oldFile: false,
      held: entry === 'folder' ? latest : elsewhere,
      next: { settled: 0, conflicts: [] },
    });
  },
);

const busyFile = () =>
  Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', syscall: 'rename' });

function projectorFailingAt(
  f: Awaited<ReturnType<typeof fixture>>,
  failsAt: (target: string) => boolean,
  during: () => Promise<void> | void = () => undefined,
  gitFence?: { unchanged(): boolean },
) {
  return new LocalProjector({
    fsAdapter: {
      ...daemonFsAdapter,
      exchange: {
        supports: async (target, purpose) => purpose === 'publish' && failsAt(target),
        swap: async () => {
          await during();
          throw busyFile();
        },
      },
    },
    db: f.db,
    folder: f.folder,
    bindingId: f.bindingId,
    transactCanonical: f.storage.transactCanonical,
    onPublished: async () => undefined,
    ...(gitFence === undefined ? {} : { gitFence }),
  });
}

test('a page whose next revision is at a new name waits behind its revision that cannot be written', async () => {
  const f = await fixture();
  const first = await f.edit(earlier);
  await f.storage.transactCanonical((tx) => {
    tx.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['renamed.md', f.key.docId]);
  });
  const renamed = await f.edit(latest);
  const newTarget = join(f.folder, 'renamed.md');

  const held = await projectorFailingAt(f, (to) => to === f.target).drain();

  expect({
    failed: held.failedPublications?.map(({ relPath, code }) => ({ relPath, code })),
    original: await f.disk(),
    renamedPresent: lstatSync(newTarget, { throwIfNoEntry: false }) !== undefined,
    firstSettled: await LocalProjectionJournal.isSettled(f.db, first),
    renamedSettled: await LocalProjectionJournal.isSettled(f.db, renamed),
  }).toEqual({
    failed: [{ relPath: 'note.md', code: 'EBUSY' }],
    original: base,
    renamedPresent: false,
    firstSettled: false,
    renamedSettled: false,
  });

  expect(await f.projector().drain()).toMatchObject({ conflicts: [] });
  expect(lstatSync(f.target, { throwIfNoEntry: false })).toBeUndefined();
  expect(await f.disk('renamed')).toBe(latest);
  expect(await LocalProjectionJournal.isSettled(f.db, renamed)).toBe(true);
});

test('a file failure while the brain folder is replaced stops the pass instead of holding the page', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const retainedRoot = join(f.root, 'retained-content');

  await expect(
    projectorFailingAt(
      f,
      () => true,
      async () => {
        await rename(f.folder, retainedRoot);
        await mkdir(f.folder);
      },
    ).drain(),
  ).rejects.toMatchObject({ name: 'BrainFolderGoneError', reason: 'replaced' });
  expect(await readFile(join(retainedRoot, 'note.md'), 'utf8')).toBe(base);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
});

test('a file failure while Git changes the brain stops the pass as fenced instead of holding the page', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  let transition = false;

  const pass = await projectorFailingAt(
    f,
    () => true,
    () => {
      transition = true;
    },
    { unchanged: () => !transition },
  ).drain();

  expect(pass).toEqual({ settled: 0, conflicts: [], fenced: true });
  expect(await f.disk()).toBe(base);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
});

test('a file failure while the binding is paused stops the pass instead of holding the page', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const pause = () =>
    f.db.query("UPDATE local_projection_bindings SET state = 'paused' WHERE binding_id = ?", [
      f.bindingId,
    ]);

  await expect(
    new LocalProjector({
      fsAdapter: {
        ...daemonFsAdapter,
        publish: async () => {
          await pause();
          throw busyFile();
        },
      },
      db: f.db,
      folder: f.folder,
      bindingId: f.bindingId,
      transactCanonical: f.storage.transactCanonical,
      onPublished: async () => undefined,
    }).drain(),
  ).rejects.toThrow('Local project binding is not active');
  await f.db.query("UPDATE local_projection_bindings SET state = 'active' WHERE binding_id = ?", [
    f.bindingId,
  ]);
  expect(await f.projector().drain()).toEqual({ settled: 1, conflicts: [] });
  expect(await f.disk()).toBe(earlier);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
});

test('a full disk while a page is written stops the pass instead of holding the page', async () => {
  const f = await fixture();
  const ticket = await f.edit(earlier);
  const full = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });

  await expect(
    new LocalProjector({
      fsAdapter: {
        ...daemonFsAdapter,
        publish: async () => {
          throw full;
        },
      },
      db: f.db,
      folder: f.folder,
      bindingId: f.bindingId,
      transactCanonical: f.storage.transactCanonical,
      onPublished: async () => undefined,
    }).drain(),
  ).rejects.toBe(full);
  expect(await f.disk()).toBe(base);
  expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
});

function projectorPublishingWith(
  f: Awaited<ReturnType<typeof fixture>>,
  failure: () => unknown,
  logger?: ConstructorParameters<typeof LocalProjector>[0]['logger'],
) {
  return new LocalProjector({
    fsAdapter: {
      ...daemonFsAdapter,
      publish: async (from, to) => {
        const error = failure();
        if (error !== undefined) throw error;
        await daemonFsAdapter.publish?.(from, to);
      },
    },
    logger,
    db: f.db,
    folder: f.folder,
    bindingId: f.bindingId,
    transactCanonical: f.storage.transactCanonical,
    onPublished: async () => undefined,
  });
}

test.each([
  {
    name: 'a read-only volume',
    error: Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }),
  },
  {
    name: 'an exhausted disk quota',
    error: Object.assign(new Error('EDQUOT: disk quota exceeded'), { code: 'EDQUOT' }),
  },
  {
    name: 'too many open files in the process',
    error: Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }),
  },
  {
    name: 'too many open files in the system',
    error: Object.assign(new Error('ENFILE: file table overflow'), { code: 'ENFILE' }),
  },
  {
    name: 'a full disk reported by the native publish step',
    error: Object.assign(
      new Error(
        process.platform === 'win32'
          ? 'There is not enough space on the disk. (os error 112)'
          : 'No space left on device (os error 28)',
      ),
      { code: 'GenericFailure' },
    ),
  },
  {
    name: 'a native publish error that is not an operating system error',
    error: Object.assign(new Error('Publication must stay in one directory'), {
      code: 'GenericFailure',
    }),
  },
])(
  '$name while a page is written stops the pass instead of holding the page',
  async ({ error }) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);

    await expect(projectorPublishingWith(f, () => error).drain()).rejects.toBe(error);
    expect(await f.disk()).toBe(base);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(false);
  },
);

test.each([
  {
    code: 'EISDIR',
    message: 'EISDIR: illegal operation on a directory',
    change: 'a folder is at that path; moving or renaming that folder releases the page',
    short: 'a folder is at that path',
  },
  {
    code: 'ENOTDIR',
    message: 'ENOTDIR: not a directory',
    change:
      'a file is where a folder in that path should be; moving or renaming that file releases the page',
    short: 'a file is where a folder in that path should be',
  },
  {
    code: 'ELOOP',
    message: 'ELOOP: too many symbolic links encountered',
    change:
      'a symbolic link in that path leads back to itself; replacing that link releases the page',
    short: 'a symbolic link in that path leads back to itself',
  },
])(
  'a page that cannot be written for $code is held until its path changes on disk, without a promise that a later pass clears it',
  async ({ code, message, change, short }) => {
    const f = await fixture();
    const ticket = await f.edit(earlier);
    let failing = true;
    const sync = await f.files(
      projectorPublishingWith(f, () =>
        failing
          ? Object.assign(new Error(`${message}, rename 'stage' -> 'note.md'`), {
              code,
              syscall: 'rename',
            })
          : undefined,
      ),
    );

    expect(
      await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: false,
        budgetMs: 10_000,
      }),
    ).toEqual({
      saved: false,
      reason: 'path-held',
      hazard: 'publication-failed',
      heldPath: 'note.md',
      heldKind: 'file',
      cause: `OpenKnowledge cannot write note.md (${message}) until it changes on disk: ${change}`,
    });
    expect(await sync.withFilesSettled(async () => 'ran')).toBe('ran');
    await expect(sync.flushDocument(storedDocumentPath('note.md'))).rejects.toThrow(
      `Local document note.md is held (files and folders OpenKnowledge cannot write until they change on disk: note.md (${message}; ${short}))`,
    );

    failing = false;
    expect(
      await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: false,
        budgetMs: 10_000,
      }),
    ).toEqual({
      saved: true,
    });
    expect(await f.disk()).toBe(earlier);
    expect(await LocalProjectionJournal.isSettled(f.db, ticket)).toBe(true);
  },
);

test('a page that stays busy warns once across passes, and again only after it was written in between', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const warn = vi.fn();
  let busy = true;
  const projector = projectorPublishingWith(f, () => (busy ? busyFile() : undefined), { warn });
  const failureWarnings = () =>
    warn.mock.calls.filter(([, message]) =>
      String(message).startsWith('a change could not be written to disk'),
    ).length;

  for (let pass = 0; pass < 3; pass++)
    expect((await projector.drain()).failedPublications).toEqual([
      expect.objectContaining({ relPath: 'note.md', code: 'EBUSY' }),
    ]);
  expect(failureWarnings()).toBe(1);

  busy = false;
  expect(await projector.drain()).toMatchObject({ settled: 1, conflicts: [] });
  await f.edit(latest);
  busy = true;
  await projector.drain();
  expect(failureWarnings()).toBe(2);
});

test.each(['edit', 'rename'] as const)(
  'an own %s settles when moving the page into place gives it a new file identity',
  async (operation) => {
    const f = await fixture();
    await f.edit(earlier);
    let destination = f.target;
    if (operation === 'rename') {
      expect(await f.projector().drain()).toMatchObject({ settled: 1, conflicts: [] });
      expect(
        await f.storage.docRegistry.rename({
          scope: 'doc',
          from: storedDocumentPath('note.md'),
          to: storedDocumentPath('renamed.md'),
          attribution: { actor: 'user', session: 'editor', summary: undefined },
        }),
      ).toMatchObject({ ok: true });
      destination = join(f.folder, 'renamed.md');
    }
    const renumbered: string[] = [];
    const projector = f.projector({
      ...daemonFsAdapter,
      publish: async (from, to) => {
        publishFile(from, to, false);
        if (to !== destination) return;
        const moved = lstatSync(to, { bigint: true });
        const fresh = `${to}.renumbered`;
        writeFileSync(fresh, await readFile(to), { flag: 'wx' });
        await rename(fresh, to);
        const landed = lstatSync(to, { bigint: true });
        if (landed.ino !== moved.ino) renumbered.push(to);
      },
    });

    expect(await projector.drain()).toMatchObject({ settled: 1, conflicts: [] });
    expect(renumbered).toEqual([destination]);
    expect(await readFile(destination, 'utf8')).toBe(earlier);
    expect(lstatSync(f.target, { throwIfNoEntry: false }) !== undefined).toBe(operation === 'edit');
    expect(await f.publication()).toBeNull();
    expect(await LocalProjectionJournal.pending(f.db, f.bindingId)).toEqual([]);
    expect((await readdir(f.folder)).filter((name) => name.includes('.publication-'))).toEqual([]);
  },
);

describe('another program saves the file right after the app did, while somebody types on in a line', () => {
  const synced = '# Monday\n\nBuy milk.\n\n# Tuesday\n\nWash the car.\n';
  const under = (heading: string, line: string, text = synced): string =>
    text.replace(`# ${heading}\n`, `# ${heading}\n\n${line}\n`);
  const saved = under('Monday', 'Call Jo');
  const typed = under('Monday', 'Call Joel tonight.');
  const belowMilk = (line: string): string =>
    synced.replace('Buy milk.\n', `Buy milk.\n\n${line}\n`);

  const movedMilk = (gap = '\n\n'): string =>
    `Buy milk.${gap}${synced.replace('Buy milk.\n\n', '')}`;
  const quotedMilk = `${synced.replace('Buy milk.\n\n', '')}\n> Buy milk.\n`;
  const code = (line: string, below: string): string =>
    `# Plan\n\n\`\`\`js\n${line}\n\`\`\`\n${below}\n`;
  const call = (name: string): string => `function ${name}() {\n  run('${name}');\n}\n`;
  const chores = (name: string): string =>
    ['buys milk', 'washes the car', 'calls Jo', 'pays the rent']
      .map((chore) => `${name} ${chore}.\n`)
      .join('\n');

  const long = `${synced}\n${Array.from({ length: Math.ceil(Math.sqrt(MAX_LCS_CELLS)) + 10 }, (_, row) => `Row ${row}.`).join('\n\n')}\n`;

  test.each([
    {
      does: 'adds a paragraph elsewhere',
      outside: `${saved}\nPay the rent.\n`,
      merged: `${typed}\nPay the rent.\n`,
    },
    {
      does: 'adds a paragraph after the app stopped',
      stops: true,
      outside: `${saved}\nPay the rent.\n`,
      merged: `${typed}\nPay the rent.\n`,
    },
    {
      does: 'adds a paragraph right above that line',
      outside: under('Monday', 'Pay the rent.\n\nCall Jo'),
      merged: under('Monday', 'Pay the rent.\n\nCall Joel tonight.'),
    },
    {
      does: 'changes that line as well',
      outside: under('Monday', 'Call Jo and Ann'),
      merged: under('Monday', 'Call Joel tonight.\n\nCall Jo and Ann'),
    },
    {
      does: 'adds a paragraph to an older copy',
      outside: `${synced}\nPay the rent.\n`,
      merged: `${typed}\nPay the rent.\n`,
    },
    {
      does: 'writes the same words in an older copy',
      outside: under('Tuesday', 'Call Jo'),
      merged: under('Tuesday', 'Call Jo', typed),
    },
    {
      does: 'adds a paragraph elsewhere, and somebody deletes that line',
      page: synced,
      outside: `${saved}\nPay the rent.\n`,
      merged: `${synced}\nPay the rent.\n`,
    },
    {
      does: 'writes the same words in an older copy, and the line is left as it is',
      page: saved,
      outside: under('Tuesday', 'Call Jo'),
      merged: under('Tuesday', 'Call Jo', saved),
    },
    {
      does: 'edits the heading right above that line',
      outside: saved.replace('# Monday', '# Monday morning'),
      merged: typed.replace('# Monday', '# Monday morning'),
    },
    {
      does: 'edits the paragraph right above that line',
      save: belowMilk('Call Jo'),
      page: belowMilk('Call Joel tonight.'),
      outside: belowMilk('Call Jo').replace('milk', 'oat milk'),
      merged: belowMilk('Call Joel tonight.').replace('milk', 'oat milk'),
    },
    {
      does: 'removes the paragraph right above that line',
      save: belowMilk('Call Jo'),
      page: belowMilk('Call Joel tonight.'),
      outside: belowMilk('Call Jo').replace('Buy milk.\n\n', ''),
      merged: belowMilk('Call Joel tonight.').replace('Buy milk.\n\n', ''),
    },
    {
      does: 'edits what stands right above and right below that line',
      outside: saved.replace('# Monday', '# Monday morning').replace('milk', 'oat milk'),
      merged: typed.replace('# Monday', '# Monday morning').replace('milk', 'oat milk'),
    },
    {
      does: 'puts a blank line between a heading and that line in a text file',
      extension: 'txt',
      save: synced.replace('# Monday\n', '# Monday\nCall Jo\n'),
      page: synced.replace('# Monday\n', '# Monday\nCall Joel tonight.\n'),
      outside: saved,
      merged: typed,
    },
    {
      does: 'keeps two separate changes of that save in a text file and edits a line between them',
      extension: 'txt',
      save: saved.replace('car', 'bike'),
      page: typed.replace('car', 'bike'),
      outside: saved.replace('car', 'bike').replace('milk', 'oat milk'),
      merged: typed.replace('car', 'bike').replace('milk', 'oat milk'),
    },
    {
      does: 'adds a paragraph to a save in which somebody moved another one, and the move is undone',
      save: movedMilk(),
      page: synced,
      outside: `${movedMilk()}\nPay the rent.\n`,
      merged: `${synced}\nPay the rent.\n`,
    },
    {
      does: 'adds a paragraph to a save in which somebody dragged another one into a quote, and the move is undone',
      save: quotedMilk,
      page: synced,
      outside: `${quotedMilk}\nPay the rent.\n`,
      merged: `${synced}\nPay the rent.\n`,
    },
    {
      does: 'adds a paragraph to a save in which somebody deleted another one, and the deletion is undone',
      save: synced.replace('Buy milk.\n\n', ''),
      page: synced,
      outside: `${synced.replace('Buy milk.\n\n', '')}\nPay the rent.\n`,
      merged: `${synced}\nPay the rent.\n`,
    },
    {
      does: 'adds a paragraph to a save in which somebody also moved another one',
      save: under('Tuesday', 'Call Jo', movedMilk()),
      page: under('Tuesday', 'Call Joel tonight.', movedMilk()),
      outside: `${under('Tuesday', 'Call Jo', movedMilk())}\nPay the rent.\n`,
      merged: `${under('Tuesday', 'Call Joel tonight.', movedMilk())}\nPay the rent.\n`,
    },
    {
      does: 'adds a second line to a save that set its first one apart from the code block above it',
      before: code('run', 'Pay the rent.'),
      save: code('run fas', '\nPay the rent.'),
      page: code('run faster', '\nPay the rent.'),
      outside: code('run fas', '\nPay the rent.\nBuy eggs.'),
      merged: code('run faster', '\nPay the rent.\nBuy eggs.'),
    },
    {
      does: 'changes a line that somebody had changed in that save and takes back',
      save: synced.replace('milk', 'milk and eggs'),
      page: synced,
      outside: synced.replace('milk', 'milk and eggs today'),
      merged: synced.replace('milk', 'milk and eggs today'),
    },
    {
      does: 'adds a line to a text file in which somebody moved another one, and the move is undone',
      extension: 'txt',
      save: movedMilk('\n'),
      page: synced,
      outside: `${movedMilk('\n')}Pay the rent.\n`,
      merged: `${synced}Pay the rent.\n`,
    },
    {
      does: 'puts a function on top of a code file in which somebody moved another one, and the move is undone',
      extension: 'ts',
      before: [call('one'), call('two')].join('\n'),
      save: [call('two'), call('one')].join('\n'),
      page: [call('one'), call('two')].join('\n'),
      outside: [call('three'), call('two'), call('one')].join('\n'),
      merged: [call('three'), call('two'), call('one')].join('\n'),
    },
    {
      does: 'changes one of the two lines of a diagram that were changed in that save',
      extension: 'mmd',
      before: 'graph TD\n  A[Dock] --> B[Seal]\n  B --> C[Load]\n',
      save: 'graph TD\n  A[Gate] --> B[Seal]\n  B --> C[Check]\n',
      page: 'graph TD\n  A[Gate] --> B[Seal]\n  B --> C[Check]\n',
      outside: 'graph TD\n  A[Gate] --> B[Audit]\n  B --> C[Check]\n',
      merged: 'graph TD\n  A[Gate] --> B[Audit]\n  B --> C[Check]\n',
    },
    {
      does: 'adds a paragraph to a text file after a save that changed all the others',
      extension: 'txt',
      before: chores('Ann'),
      save: chores('Anna'),
      page: chores('Anna'),
      outside: `${chores('Anna')}\nWater the plants.\n`,
      merged: `${chores('Anna')}\nWater the plants.\n`,
    },
    {
      does: 'spells a line of an older code file differently that is deleted in that save',
      extension: 'py',
      before: "start()\nsend('Ann')\nclose()\n",
      save: 'start()\nclose()\n',
      page: 'start()\nclose()\n',
      outside: 'start()\nsend("Ann")\nclose()\n',
      merged: 'start()\nclose()\n',
    },
    {
      does: 'adds a line to an older copy, and that save added one that equals its neighbour',
      extension: 'txt',
      before: 'Call Jo.\nWash the car.\n',
      save: 'Call Jo.\nCall Jo.\nWash the car.\n',
      page: 'Call Jo.\nCall Jo.\nWash the car.\n',
      outside: 'Buy milk.\nCall Jo.\nWash the car.\n',
      merged: 'Buy milk.\nCall Jo.\nCall Jo.\nWash the car.\n',
    },
    {
      does: 'removes a line from an older copy, and that save removed one of two equal ones',
      extension: 'txt',
      before: 'Wash the car.\nCall Jo.\nCall Jo.\n',
      save: 'Wash the car.\nCall Jo.\n',
      page: 'Wash the car.\nCall Jo.\n',
      outside: 'Call Jo.\nCall Jo.\n',
      merged: 'Call Jo.\n',
    },
    {
      does: 'removes a paragraph that somebody had copied into a list in that save, and the copy is undone',
      save: `${synced}\n- Buy milk.\n`,
      page: synced,
      outside: `${synced.replace('Buy milk.\n\n', '')}\n- Buy milk.\n`,
      merged: `${synced.replace('Buy milk.\n\n', '')}\n- Buy milk.\n`,
    },
    {
      does: 'adds a function to a code file in which somebody deleted another one, and the deletion is undone',
      extension: 'ts',
      before: [call('one'), call('two')].join('\n'),
      save: call('two'),
      page: [call('one'), call('two')].join('\n'),
      outside: [call('two'), call('three')].join('\n'),
      merged: [call('one'), call('two'), call('three')].join('\n'),
    },
    {
      does: 'adds a function to an older code file, and that save only added a closing bracket',
      extension: 'ts',
      before: `${call('one')}finish();\n`,
      save: `${call('one')}}\nfinish();\n`,
      page: `${call('one')}}\nfinish();\n`,
      outside: `${call('one')}${call('two')}finish();\n`,
      merged: `${call('one')}}\n${call('two')}finish();\n`,
    },
    {
      does: 'removes a line from an older code file, and that save only removed an empty one',
      extension: 'py',
      before: 'start()\nstore()\n\n',
      save: 'start()\nstore()\n',
      page: 'start()\nstore()\n',
      outside: 'start()\n',
      merged: 'start()\nstore()\n',
    },
    {
      does: 'replaces a line in an older text file that somebody had moved in that save',
      extension: 'txt',
      before: 'Buy milk.\nWash the car.\n',
      save: 'Wash the car.\nBuy milk.\n',
      page: 'Wash the car.\nBuy milk.\n',
      outside: 'Wash the car.\nPay the rent.\n',
      merged: 'Wash the car.\nBuy milk.\nPay the rent.\n',
    },
    {
      does: 'removes the empty line below the line of that save in a text file',
      extension: 'txt',
      before: 'Buy milk.\nWash the car.\n',
      save: 'Call Jo\n\nWash the car.\n',
      page: 'Call Joel tonight.\n\nWash the car.\n',
      outside: 'Call Jo\nWash the car.\n',
      merged: 'Call Joel tonight.\nWash the car.\n',
    },
    {
      does: 'removes the line right below the one of that save in a text file, and the page is left as it is',
      extension: 'txt',
      before: 'Buy milk.\nWash the car.\n',
      save: 'Call Jo\nWash the car.\n',
      page: 'Call Jo\nWash the car.\n',
      outside: 'Call Jo\n',
      merged: 'Call Jo\n',
    },
    {
      does: 'adds a paragraph to a very long save that somebody has undone',
      save: long,
      page: synced,
      outside: `${long}\nPay the rent.\n`,
      merged: `${long}\nPay the rent.\n`,
    },
  ])(
    'it $does: nothing is lost or doubled',
    async ({
      before = synced,
      save = saved,
      page = typed,
      outside,
      merged,
      stops = false,
      extension = 'md',
    }) => {
      const f = await fixture([], before, { extension });
      await saveBesideAnotherProgram(f, { saved: save, outside, stops });

      await f.edit(page);
      await (await f.files()).reconcile();

      expect(await f.page()).toBe(merged);
      expect(await f.disk()).toBe(merged);
    },
  );

  test.each([
    {
      does: 'right below that line',
      saved: 'milk\nbre\n',
      outside: 'milk\nbre\neggs\n',
      page: 'milk\nbread\n',
      merged: 'milk\nbread\neggs\n',
    },
    {
      does: 'that begins with the same letter to an older copy',
      saved: 'milk\nb\n',
      outside: 'milk\nbutter\n',
      page: 'milk\nb\n',
      merged: 'milk\nb\nbutter\n',
    },
    {
      does: 'and takes away the blank one at the end',
      saved: 'milk\nbre\n\n',
      outside: 'eggs\nmilk\nbre\n',
      page: 'milk\nbread\n\n',
      merged: 'eggs\nmilk\nbread\n',
    },
    {
      does: 'where somebody deletes the next one',
      saved: 'bre\nmilk\n',
      outside: 'bre\neggs\nmilk\n',
      page: 'bread\n',
      merged: 'bre\neggs\nbread\n',
    },
  ])('it adds a line to a text file $does: no line is lost', async (saves) => {
    const f = await fixture([], 'milk\n', { extension: 'txt' });
    await saveBesideAnotherProgram(f, saves);

    await f.edit(saves.page);
    await (await f.files()).reconcile();

    expect(await f.disk()).toBe(saves.merged);
  });

  const bothChanged = saved.replace('car', 'bike');

  test.each([
    {
      does: 'removes a paragraph and puts it back',
      save: saved,
      first: saved.replace('Buy milk.\n\n', ''),
      edits: [],
      last: saved,
    },
    {
      does: 'takes back a part of that save and writes it again after somebody took it back too',
      save: bothChanged,
      first: saved,
      edits: [saved],
      last: bothChanged,
    },
  ])('it $does: its last version stands', async ({ save, first, edits, last }) => {
    const f = await fixture([], synced);
    await saveBesideAnotherProgram(f, { saved: save, outside: first });
    expect(await f.acceptDisk()).toMatchObject({ kind: 'accepted' });
    for (const text of edits) await f.edit(text);
    expect(await f.publication()).not.toBeNull();

    await writeFile(f.target, last);
    expect(await f.acceptDisk()).toMatchObject({ kind: 'accepted' });
    await (await f.files()).reconcile();

    expect(await f.page()).toBe(last);
    expect(await f.disk()).toBe(last);
  });

  test.each(['md', 'txt'])(
    'it adds a paragraph after each of four saves of a .%s file, and somebody undoes the last words in between: every word stands there once',
    async (extension) => {
      const f = await fixture([], synced, { extension });
      const files = await f.files();
      const withLine = async (line: string): Promise<string> =>
        (await f.page()).replace(/# Monday\n(\nCall .*\n)?/, `# Monday\n\n${line}\n`);
      const rounds = [
        { line: 'Call Jo', typedOn: ['Call Joel'], paragraph: 'Pay the rent.' },
        {
          line: 'Call Joel tonight',
          typedOn: ['Call Joel', 'Call Joel tomorrow'],
          paragraph: 'Water the plants.',
        },
        {
          line: 'Call Joel tomorrow at',
          typedOn: ['Call Joel tomorrow at no'],
          paragraph: 'Book a room.',
        },
        {
          line: 'Call Joel tomorrow at noon',
          typedOn: ['Call Joel tomorrow at noon.'],
          paragraph: 'Send the letter.',
        },
      ];
      for (const { line, typedOn, paragraph } of rounds) {
        const read = await withLine(line);
        await saveBesideAnotherProgram(f, { saved: read, outside: `${read}\n${paragraph}\n` });
        for (const text of typedOn) await f.edit(await withLine(text));
        await files.reconcile();
      }

      const page = await f.page();
      expect(page).toBe(
        [
          under('Monday', 'Call Joel tomorrow at noon.'),
          ...rounds.map(({ paragraph }) => `${paragraph}\n`),
        ].join('\n'),
      );
      expect(await f.disk()).toBe(page);
    },
  );
});

async function saveBesideAnotherProgram(
  f: Awaited<ReturnType<typeof fixture>>,
  { saved, outside, stops = false }: { saved: string; outside: string; stops?: boolean },
): Promise<void> {
  await f.edit(saved);
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing production publication seam');
  const saving = f.projector({
    ...daemonFsAdapter,
    publish: async (from, to) => {
      await publish(from, to);
      if (to !== f.target) return;
      if (stops) throw crash;
      await writeFile(to, outside);
    },
  });
  if (stops) {
    await expect(saving.drain()).rejects.toBe(crash);
    await writeFile(f.target, outside);
    await f.projector().drain();
  } else await saving.drain();
  expect(await f.disk()).toBe(outside);
}
