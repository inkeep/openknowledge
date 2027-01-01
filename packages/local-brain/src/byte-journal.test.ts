import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import {
  access,
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  AttachmentPutBackError,
  isContentTrashPutError,
  PinoLogger,
  scopedDeleteSourceAtMove,
  scopedRestoreTarget,
  snapshotServerContentScope,
} from '@inkeep/openknowledge-server';
import type { CatalogTrash } from '@inkeep/openknowledge-server/storage-runtime';
import { SqliteByteJournalRecords } from '@inkeep/openknowledge-sqlite-storage/byte-journal-records';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { type NodeBrainDb, openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import {
  createSqliteDocRegistry,
  type SqliteDocRegistry,
} from '@inkeep/openknowledge-sqlite-storage/registry/registry';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { LocalByteJournal, type LocalByteJournalOptions } from './byte-journal.ts';
import { type OsTrash, type OsTrashOutcome, osTrashUsing } from './os-trash.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const LIFETIME_MS = 30 * DAY_MS;
const T0 = 1_800_000_000_000;
const attribution = { actor: 'tester', session: 'byte-journal-test', summary: undefined };
const original = {
  'media/clip.png': 'movie',
  'media/stills/one.png': 'one',
  'media/stills/two.png': 'two',
};
const never = () => new Promise<never>(() => undefined);

describe('LocalByteJournal', () => {
  let directory: string;
  let content: string;
  let state: string;
  let db: NodeBrainDb;
  let brainId: string;
  let registry: SqliteDocRegistry;
  let now: number;
  let assetIds: Record<string, string>;
  const opened: LocalByteJournal[] = [];

  beforeEach(async () => {
    now = T0;
    directory = await realpath(await mkdtemp(join(tmpdir(), 'ok-byte-journal-')));
    content = join(directory, 'content');
    state = join(directory, 'state');
    await mkdir(join(content, 'media/stills'), { recursive: true });
    await mkdir(state);
    for (const [path, text] of Object.entries(original)) await writeFile(join(content, path), text);
    db = openNodeSqliteDb(join(state, 'project.sqlite'), { now: () => now });
    await applyLocalBrainMigrations(db);
    brainId = randomUUID();
    registry = await createSqliteDocRegistry({
      db,
      brainId,
      trashLifetimeMs: LIFETIME_MS,
      deletedDocCleanup: true,
    });
    assetIds = {};
    for (const path of Object.keys(original)) {
      const slash = path.lastIndexOf('/');
      const created = await registry.createAsset({
        folder: path.slice(0, slash),
        filename: path.slice(slash + 1),
        ext: '.png',
        sha256: createHash('sha256').update(path).digest('hex'),
        byteLength: 3,
        contentType: 'image/png',
        uploadedBy: 'tester',
        uploadedVia: attribution.session,
        now: new Date(now),
      });
      if (!created.ok) throw new Error(`upload ${path} failed: ${created.reason}`);
      assetIds[path] = created.record.assetId;
    }
    now += 1;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(opened.splice(0).map((journal) => journal.close()));
    vi.useRealTimers();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const journalWith = (
    options: Partial<LocalByteJournalOptions> = {},
    { crashes = false }: { readonly crashes?: boolean } = {},
  ) => {
    const journal = new LocalByteJournal({
      db,
      projectId: brainId,
      folder: content,
      stateDirectory: state,
      files: { withFilesSettled: (operation) => operation() },
      assets: { hold: async () => () => undefined },
      osTrash: async (path) => {
        await rm(path, { recursive: true });
        return { kind: 'moved' };
      },
      assertRestoreTarget: () => undefined,
      assertDeleteSourceAtMove: () => undefined,
      ...options,
    });
    if (!crashes) opened.push(journal);
    return journal;
  };
  const crashingJournal = (options: Partial<LocalByteJournalOptions> = {}) =>
    journalWith(options, { crashes: true });
  const catalogTrash = (): CatalogTrash => {
    const trash = registry.catalogTrash();
    if (trash === undefined) throw new Error('the registry keeps no trash');
    return trash;
  };
  const eraseAssetRow = async (path: string) => {
    await db.query('PRAGMA foreign_keys = OFF');
    await db.query('DELETE FROM assets WHERE asset_id = ?', [assetIds[path]]);
    await db.query('PRAGMA foreign_keys = ON');
  };
  const records = () => new SqliteByteJournalRecords(db, brainId);
  const deleteAttachment = (journal: LocalByteJournal, path: string) =>
    journal.deleteAsset(path, assetIds[path] ?? '', () =>
      registry.deleteAssetRecord({ path, attribution }),
    );
  const deleteMedia = async () => {
    const deleted = await registry.delete({ scope: 'subtree', path: 'media', attribution });
    if (!deleted.ok || deleted.tombstone?.scope !== 'subtree')
      throw new Error('the folder delete failed');
    return deleted.tombstone;
  };
  const takeAll = async (journal: LocalByteJournal) => {
    for (const path of Object.keys(original))
      expect(await journal.takeRemoved({ assetId: assetIds[path] ?? '', relPath: path })).toBe(
        'taken',
      );
  };
  const entryIdOf = (kind: 'asset' | 'folder', id: string, deletedAt: number) =>
    `${kind}:${id}:${deletedAt}`;
  const restore = (trash: CatalogTrash, entryId: string) => trash.restore({ entryId, attribution });
  const read = async (path: string) => readFile(join(content, path), 'utf8');
  const absent = async (path: string) =>
    expect(access(join(content, path))).rejects.toMatchObject({ code: 'ENOENT' });
  const mediaFiles = async () =>
    Object.fromEntries(
      await Promise.all(Object.keys(original).map(async (path) => [path, await read(path)])),
    );
  const journalDirectory = () => join(state, 'trash');
  const journalContents = async () => (await readdir(journalDirectory()).catch(() => [])).sort();
  const failsWith = (code: string) => Object.assign(new Error(code), { code });
  const copyAsJournalDoes = (from: string, to: string) =>
    cp(from, to, {
      errorOnExist: true,
      force: false,
      mode: constants.COPYFILE_EXCL,
      preserveTimestamps: true,
    });
  const onContentVolume = (file: string) => file.startsWith(`${content}${sep}`);
  const withinOneVolume =
    (place: (from: string, to: string) => Promise<void>) => async (from: string, to: string) => {
      if (onContentVolume(from) !== onContentVolume(to)) throw failsWith('EXDEV');
      await place(from, to);
    };
  const twoVolumes = { rename: withinOneVolume(rename), link: withinOneVolume(link) };
  const writeDraft = async (
    to: string,
    opened: (identity: string) => Promise<void>,
    bytes: string | Buffer,
  ) => {
    await using draft = await open(to, 'wx');
    const stat = await draft.stat({ bigint: true });
    await opened(`${stat.dev}:${stat.ino}`);
    await draft.writeFile(bytes);
  };
  const roundTimes = async (to: string) => {
    const copied = await lstat(to);
    await utimes(to, Math.floor(copied.atimeMs / 1_000), Math.floor(copied.mtimeMs / 1_000));
  };
  const copyRoundingTimes = async (
    from: string,
    to: string,
    opened: (identity: string) => Promise<void>,
  ) => {
    await writeDraft(to, opened, await readFile(from));
    const source = await lstat(from);
    await utimes(to, source.atime, source.mtime);
    await roundTimes(to);
  };
  const refusing = async (statement: string, operation: () => Promise<unknown>) => {
    await db.query(`CREATE TEMP TRIGGER refused ${statement}
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    try {
      await operation();
    } finally {
      await db.query('DROP TRIGGER refused');
    }
  };
  const rowRemovals = 'BEFORE DELETE ON main.local_byte_journal';
  const storedFile = async () => {
    const [row] = await records().list();
    if (row === undefined) throw new Error('The attachment has no journal row');
    return join(journalDirectory(), row.journalId, row.storedLeaf);
  };
  const clipEntry = (deletedAt: number) =>
    entryIdOf('asset', assetIds['media/clip.png'] ?? '', deletedAt);
  const onceReceiptsAreSaved = (count: number, act: () => Promise<void>) => {
    const save = SqliteByteJournalRecords.prototype.expectRestoreIdentity;
    let saved = 0;
    vi.spyOn(SqliteByteJournalRecords.prototype, 'expectRestoreIdentity').mockImplementation(
      async function (this: SqliteByteJournalRecords, ...receipt) {
        await save.apply(this, receipt);
        saved += 1;
        if (saved === count) await act();
      },
    );
  };
  const copiedThenStops =
    (reached: PromiseWithResolvers<void>) => async (from: string, to: string) => {
      if (from.startsWith(content)) throw failsWith('EXDEV');
      await rename(from, to);
      reached.resolve();
      await never();
    };
  const logged = (level: 'info' | 'warn') => {
    const spy = vi.spyOn(PinoLogger.prototype, level);
    return () => spy.mock.calls.map(([data]) => data as Record<string, unknown>);
  };
  const messages = (level: 'warn') => {
    const spy = vi.spyOn(PinoLogger.prototype, level);
    return () => spy.mock.calls.map(([, message]) => message);
  };
  const recordingOsTrash = (answer: Awaited<ReturnType<OsTrash>>['kind'] = 'moved') => {
    const sent: string[] = [];
    const osTrash: OsTrash = async (path) => {
      sent.push(path);
      if (answer === 'moved') {
        await rm(path, { recursive: true });
        return { kind: 'moved' };
      }
      if (answer === 'unavailable') return { kind: 'unavailable' };
      return { kind: answer, helper: '/usr/bin/trash', error: new Error(answer) };
    };
    return { sent, osTrash };
  };

  describe('attachments', () => {
    test('a deleted attachment waits in the journal and its restore puts it back byte for byte', async () => {
      const journal = journalWith();
      const deleted = await deleteAttachment(journal, 'media/clip.png');

      expect(deleted).toMatchObject({ ok: true, path: 'media/clip.png' });
      await absent('media/clip.png');
      const [row] = await records().list();
      expect(row).toMatchObject({
        assetId: assetIds['media/clip.png'],
        deletedAt: T0 + 1,
        stage: 'held',
        byteLength: 5,
      });

      const trash = journal.decorate(catalogTrash());
      const restored = await restore(
        trash,
        entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1),
      );
      expect(restored).toMatchObject({ ok: true, state: 'restored' });
      expect(restored).not.toHaveProperty('bytesMissing');
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('an attachment whose name starts with two dots is deleted into the journal and restored', async () => {
      await writeFile(join(content, '..notes.png'), 'dots');
      const created = await registry.createAsset({
        folder: '',
        filename: '..notes.png',
        ext: '.png',
        sha256: createHash('sha256').update('..notes.png').digest('hex'),
        byteLength: 4,
        contentType: 'image/png',
        uploadedBy: 'tester',
        uploadedVia: attribution.session,
        now: new Date(now),
      });
      if (!created.ok) throw new Error(`upload failed: ${created.reason}`);
      const journal = journalWith();

      const deleted = await journal.deleteAsset('..notes.png', created.record.assetId, () =>
        registry.deleteAssetRecord({ path: '..notes.png', attribution }),
      );

      expect(deleted).toMatchObject({ ok: true, path: '..notes.png' });
      await absent('..notes.png');
      expect(await records().list()).toMatchObject([
        { assetId: created.record.assetId, stage: 'held' },
      ]);
      const restored = await restore(
        journal.decorate(catalogTrash()),
        entryIdOf('asset', created.record.assetId, T0 + 1),
      );
      expect(restored).toMatchObject({ ok: true, restoredPath: '..notes.png' });
      expect(await read('..notes.png')).toBe('dots');
    });

    test('an attachment whose catalog delete is refused is put back and leaves no row', async () => {
      const journal = journalWith();
      const refused = await journal.deleteAsset(
        'media/clip.png',
        assetIds['media/clip.png'] ?? '',
        async () => ({ ok: false, reason: 'uploading' }),
      );

      expect(refused).toEqual({ ok: false, reason: 'uploading' });
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('a delete that cannot record the moved attachment says it is in the journal, and the next pass puts it back', async () => {
      const path = 'media/clip.png';
      await refusing('BEFORE UPDATE OF stage ON main.local_byte_journal', async () => {
        await expect(deleteAttachment(journalWith(), path)).rejects.toBeInstanceOf(
          AttachmentPutBackError,
        );
      });
      await absent(path);
      expect(await readFile(await storedFile(), 'utf8')).toBe(original[path]);

      await journalWith().reconcile();
      expect(await mediaFiles()).toEqual(original);
      expect(await records().list()).toEqual([]);
    });

    test('an attachment whose catalog delete throws is put back and the error passes on', async () => {
      const journal = journalWith();
      await expect(
        journal.deleteAsset('media/clip.png', assetIds['media/clip.png'] ?? '', async () => {
          throw new Error('catalog down');
        }),
      ).rejects.toThrow('catalog down');

      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
    });

    test('a put-back blocked by a file the journal does not know keeps the attachment, and the next pass puts it back once the way is clear', async () => {
      const journal = journalWith();
      const failure = journal.deleteAsset(
        'media/clip.png',
        assetIds['media/clip.png'] ?? '',
        async () => {
          await writeFile(join(content, 'media/clip.png'), 'someone else');
          throw new Error('catalog down');
        },
      );

      await expect(failure).rejects.toBeInstanceOf(AttachmentPutBackError);
      expect(await read('media/clip.png')).toBe('someone else');
      expect(await records().list()).toMatchObject([{ stage: 'held', deletedAt: null }]);

      await rm(join(content, 'media/clip.png'));
      await journalWith().reconcile();
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
    });

    test('a permanent delete hands the attachment off at once', async () => {
      const { sent, osTrash } = recordingOsTrash();
      const journal = journalWith({ osTrash });
      const deleted = await journal.deleteAsset(
        'media/clip.png',
        assetIds['media/clip.png'] ?? '',
        () => registry.deleteAssetRecord({ path: 'media/clip.png', attribution, permanent: true }),
      );

      expect(deleted).toMatchObject({ ok: true });
      expect(sent).toEqual([expect.stringMatching(/clip\.png$/)]);
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('a restored attachment whose file is in neither the journal nor the brain reports missing bytes', async () => {
      await registry.deleteAssetRecord({ path: 'media/clip.png', attribution });
      await rm(join(content, 'media/clip.png'));

      const restored = await restore(
        journalWith().decorate(catalogTrash()),
        entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1),
      );
      expect(restored).toMatchObject({ ok: true, state: 'restored', bytesMissing: true });
    });

    test('a restore never overwrites a file the journal does not know, and reports the bytes missing', async () => {
      const journal = journalWith();
      await deleteAttachment(journal, 'media/clip.png');
      await writeFile(join(content, 'media/clip.png'), 'someone else');

      const restored = await restore(
        journal.decorate(catalogTrash()),
        entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1),
      );
      expect(restored).toMatchObject({ ok: true, bytesMissing: true });
      expect(await read('media/clip.png')).toBe('someone else');
      expect(await records().list()).toMatchObject([{ stage: 'held', byteLength: 5 }]);
    });

    test('a restore keeps the stored attachment when another file with its size and time sits in its place', async () => {
      const journal = journalWith();
      await deleteAttachment(journal, 'media/clip.png');
      const stored = await storedFile();
      const { atime, mtime } = await lstat(stored);
      await chmod(stored, 0o444);
      const replacement = join(content, 'media/clip.png');
      await writeFile(replacement, 'other');
      const { mode } = await lstat(replacement);
      await utimes(replacement, atime, mtime);

      expect(await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1))).toMatchObject({
        ok: true,
        bytesMissing: true,
      });
      expect(await read('media/clip.png')).toBe('other');
      expect((await lstat(replacement)).mode).toBe(mode);
      expect(await readFile(stored, 'utf8')).toBe('movie');
    });

    test('a folder that replaced an attachment stays in place through delete and restore', async () => {
      const journal = journalWith();
      await rm(join(content, 'media/clip.png'));
      await mkdir(join(content, 'media/clip.png'));
      await writeFile(join(content, 'media/clip.png/theirs.txt'), 'theirs');
      await deleteAttachment(journal, 'media/clip.png');
      expect(await read('media/clip.png/theirs.txt')).toBe('theirs');
      expect(await records().list()).toEqual([]);

      const restored = await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1));
      expect(restored).toMatchObject({ ok: true, bytesMissing: true });
      expect(await read('media/clip.png/theirs.txt')).toBe('theirs');
      expect(await records().list()).toEqual([]);
    });

    test.each([
      ['a file', 'on one drive', undefined],
      ['a file', 'on one drive without hard links', 'EPERM'],
      ['a file', 'on another drive', 'EXDEV'],
      ['a folder', 'on another drive', 'EXDEV'],
    ] as const)(
      'a restore keeps %s that takes its place at the last moment %s, and keeps the stored attachment',
      async (occupant, _drive, refusal) => {
        const path = 'media/clip.png';
        await deleteAttachment(journalWith(), path);
        const stored = await storedFile();
        const theirs = join(content, path, ...(occupant === 'a folder' ? ['theirs.png'] : []));
        onceReceiptsAreSaved(1, async () => {
          await mkdir(dirname(theirs), { recursive: true });
          await writeFile(theirs, 'just saved');
        });
        const refuse = async () => {
          throw failsWith(refusal ?? '');
        };
        const journal = journalWith({
          fileOps: {
            ...(refusal === undefined ? {} : { link: refuse }),
            ...(refusal === 'EXDEV' ? { rename: refuse } : {}),
          },
        });

        expect(await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1))).toMatchObject({
          ok: true,
          bytesMissing: true,
        });
        expect(await readFile(theirs, 'utf8')).toBe('just saved');
        expect(await readFile(stored, 'utf8')).toBe('movie');
      },
    );

    test('deleting an attachment again while the row of its finished restore remains stores its file again', async () => {
      const path = 'media/clip.png';
      const first = journalWith();
      await deleteAttachment(first, path);
      await refusing(rowRemovals, async () => {
        await restore(first.decorate(catalogTrash()), clipEntry(T0 + 1));
        await first.close();
      });
      expect(await read(path)).toBe('movie');
      expect(await records().list()).toHaveLength(1);
      now += 1;
      await refusing(rowRemovals, async () => {
        const refusal = await deleteAttachment(journalWith(), path).catch((error) => error);
        expect(isContentTrashPutError(refusal)).toBe(true);
      });
      expect(await read(path)).toBe('movie');

      const journal = journalWith();
      await deleteAttachment(journal, path);
      await absent(path);
      expect(await readFile(await storedFile(), 'utf8')).toBe('movie');
      const restored = await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 2));
      expect(restored).not.toHaveProperty('bytesMissing');
      expect(await read(path)).toBe('movie');
    });

    test.each([
      ['no pass', async () => undefined],
      [
        'a pass of an earlier version',
        async (journalId: string, deletedAt: number) =>
          records().rebind(journalId, T0 + 1, deletedAt),
      ],
    ] as const)(
      'a folder deleted while the row of a finished restore remains stores the attachment again after %s went over that row',
      async (_label, passOver) => {
        const first = journalWith();
        await deleteAttachment(first, 'media/clip.png');
        await refusing(rowRemovals, async () => {
          await restore(first.decorate(catalogTrash()), clipEntry(T0 + 1));
          await first.close();
        });
        const [emptied] = await records().list();
        now += 1;
        const tombstone = await deleteMedia();
        await passOver(emptied?.journalId ?? '', tombstone.deletedAt);

        const journal = journalWith();
        await takeAll(journal);
        await journal.reconcile();
        expect(await records().list()).toHaveLength(Object.keys(original).length);
        for (const path of Object.keys(original)) await absent(path);
        const restored = await restore(
          journal.decorate(catalogTrash()),
          entryIdOf('folder', tombstone.folderId, tombstone.deletedAt),
        );
        expect(restored).not.toHaveProperty('bytesMissing');
        expect(await mediaFiles()).toEqual(original);
      },
    );

    test('deleting an attachment again after a blocked restore keeps its bytes for the new entry and leaves the unknown file in place', async () => {
      const { sent, osTrash } = recordingOsTrash();
      const journal = journalWith({ osTrash });
      const assetId = assetIds['media/clip.png'] ?? '';
      const trash = journal.decorate(catalogTrash());
      await deleteAttachment(journal, 'media/clip.png');
      await writeFile(join(content, 'media/clip.png'), 'someone else');
      expect(await restore(trash, entryIdOf('asset', assetId, T0 + 1))).toMatchObject({
        ok: true,
        bytesMissing: true,
      });
      now += 1;

      expect(await deleteAttachment(journal, 'media/clip.png')).toMatchObject({ ok: true });
      expect(await read('media/clip.png')).toBe('someone else');
      await journal.reconcile();
      expect(sent).toEqual([]);
      expect(await records().list()).toMatchObject([{ deletedAt: T0 + 2, byteLength: 5 }]);

      await rm(join(content, 'media/clip.png'));
      const restored = await restore(trash, entryIdOf('asset', assetId, T0 + 2));
      expect(restored).toMatchObject({ ok: true, restoredPath: 'media/clip.png' });
      expect(restored).not.toHaveProperty('bytesMissing');
      expect(await read('media/clip.png')).toBe('movie');
    });

    test('a folder deleted after a blocked restore keeps the attachment’s bytes for the folder entry', async () => {
      const { sent, osTrash } = recordingOsTrash();
      const journal = journalWith({ osTrash });
      const trash = journal.decorate(catalogTrash());
      await deleteAttachment(journal, 'media/clip.png');
      await writeFile(join(content, 'media/clip.png'), 'someone else');
      expect(
        await restore(trash, entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1)),
      ).toMatchObject({ ok: true, bytesMissing: true });
      now += 1;

      const tombstone = await deleteMedia();
      await journal.reconcile();
      expect(sent).toEqual([]);
      expect(await records().list()).toMatchObject([
        { deletedAt: tombstone.deletedAt, byteLength: 5 },
      ]);

      await rm(join(content, 'media/clip.png'));
      const restored = await restore(
        trash,
        entryIdOf('folder', tombstone.folderId, tombstone.deletedAt),
      );
      expect(restored).not.toHaveProperty('bytesMissing');
      expect(await mediaFiles()).toEqual(original);
    });

    test('a put-back through a folder swapped for a link out of the brain is refused, and the journal keeps the attachment', async () => {
      const outside = join(directory, 'outside-media');
      const assertRestoreTarget = scopedRestoreTarget(snapshotServerContentScope(content), content);
      const failure = journalWith({ assertRestoreTarget }).deleteAsset(
        'media/clip.png',
        assetIds['media/clip.png'] ?? '',
        async () => {
          await rename(join(content, 'media'), outside);
          await symlink(outside, join(content, 'media'));
          throw new Error('catalog down');
        },
      );

      await expect(failure).rejects.toBeInstanceOf(AttachmentPutBackError);
      expect(await readdir(outside)).toEqual(['stills']);
      expect(await records().list()).toMatchObject([
        { stage: 'held', deletedAt: null, byteLength: 5 },
      ]);

      await journalWith({ assertRestoreTarget }).reconcile();
      expect(await readdir(outside)).toEqual(['stills']);
      expect(await records().list()).toMatchObject([
        { stage: 'held', deletedAt: null, byteLength: 5 },
      ]);
      expect(await journalContents()).toHaveLength(1);
    });
  });

  describe('the lane step', () => {
    test('a restore through a link that leaves the brain is refused before the catalog restore, so the row stays held and a later restore still works', async () => {
      const journal = journalWith();
      await deleteAttachment(journal, 'media/clip.png');
      const entryId = entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1);
      const checked: string[] = [];
      const links = (refuse: boolean) => ({
        refuseSymlinkedRestore: async () => undefined,
        assertPlacement: () => undefined,
        refuseUnfollowedLink: (path: string) => {
          checked.push(path);
          if (refuse) throw new Error('media is a link out of the brain');
        },
      });

      const refused = await restore(journal.decorate(catalogTrash(), links(true)), entryId).catch(
        (error: unknown) => error,
      );

      expect(refused).toMatchObject({ message: 'media is a link out of the brain' });
      expect(checked).toEqual(['media/clip.png']);
      expect((await catalogTrash().list()).map((entry) => entry.id)).toEqual([entryId]);
      expect(await records().list()).toMatchObject([{ stage: 'held', deletedAt: T0 + 1 }]);
      await absent('media/clip.png');

      expect(await restore(journal.decorate(catalogTrash(), links(false)), entryId)).toMatchObject({
        ok: true,
        restoredPath: 'media/clip.png',
      });
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
    });

    test('an attachment removed outside the app is stored, and restores with its file', async () => {
      await registry.deleteAssetRecord({ path: 'media/stills/one.png', attribution });
      const journal = journalWith();
      const entry = {
        assetId: assetIds['media/stills/one.png'] ?? '',
        relPath: 'media/stills/one.png',
      };

      expect(await journal.takeRemoved(entry)).toBe('taken');
      await absent('media/stills/one.png');
      expect(await journal.takeRemoved(entry)).toBe('taken');
      expect(await records().list()).toHaveLength(1);

      const restored = await restore(
        journal.decorate(catalogTrash()),
        entryIdOf('asset', entry.assetId, T0 + 1),
      );
      expect(restored).toMatchObject({ ok: true });
      expect(restored).not.toHaveProperty('bytesMissing');
      expect(await read('media/stills/one.png')).toBe('one');
    });

    test('an attachment the lane reaches after a crash left its row before the move is moved in before start, and restores with its file', async () => {
      await registry.deleteAssetRecord({ path: 'media/stills/one.png', attribution });
      const entry = {
        assetId: assetIds['media/stills/one.png'] ?? '',
        relPath: 'media/stills/one.png',
      };
      const reached = Promise.withResolvers<void>();
      void crashingJournal({
        fileOps: {
          rename: async () => {
            reached.resolve();
            await never();
          },
        },
      }).takeRemoved(entry);
      await reached.promise;

      const journal = journalWith();
      expect(await journal.takeRemoved(entry)).toBe('taken');
      await absent('media/stills/one.png');
      await journal.start();
      expect(await records().list()).toMatchObject([{ assetId: entry.assetId, stage: 'held' }]);

      const restored = await restore(
        journal.decorate(catalogTrash()),
        entryIdOf('asset', entry.assetId, T0 + 1),
      );
      expect(restored).toMatchObject({ ok: true });
      expect(restored).not.toHaveProperty('bytesMissing');
      expect(await read('media/stills/one.png')).toBe('one');
    });

    test('an attachment removed outside the app with no restorable entry goes to the system trash, and a live one is left alone', async () => {
      await registry.deleteAssetRecord({
        path: 'media/stills/one.png',
        attribution,
        permanent: true,
      });
      await eraseAssetRow('media/stills/two.png');
      const { sent, osTrash } = recordingOsTrash();
      const journal = journalWith({ osTrash });

      for (const path of ['media/stills/one.png', 'media/stills/two.png'])
        expect(await journal.takeRemoved({ assetId: assetIds[path] ?? '', relPath: path })).toBe(
          'taken',
        );
      expect(
        await journal.takeRemoved({
          assetId: assetIds['media/clip.png'] ?? '',
          relPath: 'media/clip.png',
        }),
      ).toBe('left');

      expect(sent).toEqual([
        expect.stringMatching(/one\.png$/),
        expect.stringMatching(/two\.png$/),
      ]);
      await absent('media/stills/one.png');
      await absent('media/stills/two.png');
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('once the system trash times out on a removed attachment, the attachments taken after it wait in the journal for the next pass', async () => {
      for (const path of Object.keys(original))
        await registry.deleteAssetRecord({ path, attribution, permanent: true });
      const timesOut = recordingOsTrash('timed-out');
      const journal = journalWith({ osTrash: timesOut.osTrash });

      await takeAll(journal);
      expect(timesOut.sent).toHaveLength(1);
      expect(await records().list()).toHaveLength(2);
      for (const path of Object.keys(original)) await absent(path);

      const { sent, osTrash } = recordingOsTrash();
      await journalWith({ osTrash }).reconcile();
      expect(sent).toHaveLength(2);
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });
  });

  describe('folders', () => {
    test.each([false, true])(
      'a folder restore returns every attachment byte for byte (concurrent pass: %s)',
      async (concurrent) => {
        const journal = journalWith({
          pauseAfterCatalogRestore: async () => {
            if (concurrent) await journal.reconcile();
          },
        });
        const tombstone = await deleteMedia();
        await takeAll(journal);
        await absent('media/clip.png');
        await absent('media/stills/one.png');
        expect(await records().list()).toHaveLength(3);

        const restored = await restore(
          journal.decorate(catalogTrash()),
          entryIdOf('folder', tombstone.folderId, tombstone.deletedAt),
        );
        expect(restored).toMatchObject({ ok: true, state: 'restored' });
        expect(restored).not.toHaveProperty('bytesMissing');
        expect(await mediaFiles()).toEqual(original);
        expect(await records().list()).toEqual([]);
        expect(await journalContents()).toEqual([]);
      },
    );

    test.each([false, true])(
      'a folder restore reports a lost attachment and returns the rest (concurrent pass: %s)',
      async (concurrent) => {
        const journal = journalWith({
          pauseAfterCatalogRestore: async () => {
            if (concurrent) await journal.reconcile();
          },
        });
        const tombstone = await deleteMedia();
        await takeAll(journal);
        const lost = (await records().list()).find(
          (row) => row.assetId === assetIds['media/stills/two.png'],
        );
        await rm(join(journalDirectory(), lost?.journalId ?? 'none'), { recursive: true });

        const restored = await restore(
          journal.decorate(catalogTrash()),
          entryIdOf('folder', tombstone.folderId, tombstone.deletedAt),
        );
        expect(restored).toMatchObject({ ok: true, bytesMissing: true });
        expect(await read('media/clip.png')).toBe('movie');
        expect(await read('media/stills/one.png')).toBe('one');
        await absent('media/stills/two.png');
        expect(await records().list()).toEqual([]);
      },
    );

    test('a folder restored while another entry deleted at the same moment stays in the trash reports nothing missing', async () => {
      const journal = journalWith();
      const deleted = await registry.delete({
        scope: 'subtree',
        path: 'media/stills',
        attribution,
      });
      if (!deleted.ok || deleted.tombstone?.scope !== 'subtree')
        throw new Error('the folder delete failed');
      const stills = deleted.tombstone;
      await registry.deleteAssetRecord({ path: 'media/clip.png', attribution });
      await takeAll(journal);
      expect(stills.deletedAt).toBe(T0 + 1);

      const restored = await restore(
        journal.decorate(catalogTrash()),
        entryIdOf('folder', stills.folderId, stills.deletedAt),
      );
      expect(restored).toMatchObject({ ok: true, state: 'restored' });
      expect(restored).not.toHaveProperty('bytesMissing');
      expect(await read('media/stills/one.png')).toBe('one');
      expect(await read('media/stills/two.png')).toBe('two');
      await absent('media/clip.png');
      expect(await records().list()).toMatchObject([{ assetId: assetIds['media/clip.png'] }]);
    });
  });

  describe('cross-device moves', () => {
    test('an attachment swapped for a symlink out of the brain after the delete began answers path-escape and moves nothing', async () => {
      const outside = join(directory, 'outside');
      await mkdir(outside);
      await writeFile(join(outside, 'clip.png'), 'kept outside');
      const journal = journalWith({
        assertDeleteSourceAtMove: scopedDeleteSourceAtMove(
          snapshotServerContentScope(content),
          content,
        ),
        assets: {
          hold: async () => {
            await rm(join(content, 'media/clip.png'));
            await symlink(join(outside, 'clip.png'), join(content, 'media/clip.png'));
            return () => undefined;
          },
        },
      });

      const refusal = await deleteAttachment(journal, 'media/clip.png').catch(
        (error: unknown) => error,
      );

      expect(isContentTrashPutError(refusal)).toBe(true);
      expect(refusal).toMatchObject({
        cause: {
          message: 'This path reaches outside the content directory, so nothing was deleted.',
        },
      });
      expect(await readFile(join(outside, 'clip.png'), 'utf8')).toBe('kept outside');
      expect(await read('media/clip.png')).toBe('kept outside');
      expect(await catalogTrash().list()).toEqual([]);
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('a cross-device move copies, clears the original, and restores byte for byte', async () => {
      const file = join(content, 'media/clip.png');
      await chmod(file, 0o644);
      const { mode } = await lstat(file);
      const journal = journalWith({ fileOps: twoVolumes });
      await deleteAttachment(journal, 'media/clip.png');
      await absent('media/clip.png');

      expect(
        await restore(
          journal.decorate(catalogTrash()),
          entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1),
        ),
      ).toMatchObject({ ok: true });
      expect((await lstat(file)).mode).toBe(mode);
      expect(await mediaFiles()).toEqual(original);
    });

    test('a retried restore reports the attachment present after a cross-device copy and failed completion', async () => {
      const path = 'media/clip.png';
      const journal = journalWith({
        fileOps: twoVolumes,
      });
      const trash = journal.decorate(catalogTrash());
      const deleted = await deleteAttachment(journal, path);
      if (!deleted.ok || deleted.trashEntryId === undefined)
        throw new Error('The attachment delete did not return a trash entry');
      const entryId = deleted.trashEntryId;
      await absent(path);
      expect(await trash.list()).toMatchObject([
        { id: entryId, path, bytes: original[path].length },
      ]);

      const [held] = await records().list();
      if (held === undefined) throw new Error('The deleted attachment has no journal row');
      const stored = join(journalDirectory(), held.journalId, held.storedLeaf);
      expect(await readFile(stored, 'utf8')).toBe(original[path]);
      const archived = await lstat(stored, { bigint: true });
      await db.query(`CREATE TEMP TRIGGER refuse_restore_completion BEFORE DELETE ON local_byte_journal
        BEGIN SELECT RAISE(ABORT, 'completion refused'); END`);

      const first = await restore(trash, entryId);
      expect(first).toMatchObject({
        ok: true,
        state: 'restored',
        restoredPath: path,
      });
      expect(first).not.toHaveProperty('bytesMissing');
      expect(await read(path)).toBe(original[path]);
      const arrived = await lstat(join(content, path), { bigint: true });
      expect([arrived.dev, arrived.ino]).not.toEqual([archived.dev, archived.ino]);
      await expect(access(stored)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await trash.list()).toEqual([]);

      await journal.reconcile();
      expect(await restore(trash, entryId)).not.toHaveProperty('bytesMissing');
      expect(await records().list()).toMatchObject([{ journalId: held.journalId }]);
      await db.query('DROP TRIGGER refuse_restore_completion');
      expect(await records().list()).toMatchObject([{ journalId: held.journalId }]);

      const retried = await restore(trash, entryId);
      expect(retried).toMatchObject({ ok: true, state: 'already-live', restoredPath: path });
      expect(await read(path)).toBe(original[path]);
      expect(await records().list()).toEqual([]);
      expect(await trash.list()).toEqual([]);
      expect(retried).not.toHaveProperty('bytesMissing');
    });

    test('a pending restore receipt identifies the copy that arrived on the content volume', async () => {
      const path = 'media/clip.png';
      const journal = journalWith({
        fileOps: twoVolumes,
      });
      const deleted = await deleteAttachment(journal, path);
      if (!deleted.ok || deleted.trashEntryId === undefined)
        throw new Error('The attachment delete did not return a trash entry');
      const [held] = await records().list();
      if (held === undefined) throw new Error('The deleted attachment has no journal row');
      const stored = join(journalDirectory(), held.journalId, held.storedLeaf);
      const archived = await lstat(stored, { bigint: true });
      await db.query(`CREATE TEMP TRIGGER hold_receipt BEFORE DELETE ON main.local_byte_journal
        BEGIN SELECT RAISE(ABORT, 'completion refused'); END`);

      const first = await restore(journal.decorate(catalogTrash()), deleted.trashEntryId);
      expect(first).toMatchObject({ ok: true, restoredPath: path });
      await journal.close();
      expect(await read(path)).toBe(original[path]);
      await expect(access(stored)).rejects.toMatchObject({ code: 'ENOENT' });
      const arrived = await lstat(join(content, path), { bigint: true });
      expect([arrived.dev, arrived.ino]).not.toEqual([archived.dev, archived.ino]);
      expect(await records().get(held.journalId)).toMatchObject({
        restoreIdentity: `${arrived.dev}:${arrived.ino}`,
      });
    });

    test.skipIf(process.platform === 'win32')(
      'a cross-device restore never copies through a link in place of its stored file',
      async () => {
        const path = 'media/clip.png';
        await deleteAttachment(journalWith(), path);
        const stored = await storedFile();
        const target = join(directory, 'other');
        await writeFile(target, 'other');
        await rm(stored);
        await symlink(target, stored);
        const journal = journalWith({ fileOps: twoVolumes });
        await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1));
        await journal.close();
        await absent(path);
        expect((await lstat(stored)).isSymbolicLink()).toBe(true);
        expect(await readFile(target, 'utf8')).toBe('other');
      },
    );

    test('a restore leaves a replacement at the draft name alone before publication', async () => {
      const path = 'media/clip.png';
      await deleteAttachment(journalWith(), path);
      const stored = await storedFile();
      let replaced = '';
      const journal = journalWith({
        fileOps: {
          ...twoVolumes,
          flush: async (draft) => {
            if (replaced) return;
            replaced = draft;
            await writeFile(join(content, 'replacement'), 'other');
            await rename(join(content, 'replacement'), draft);
          },
        },
      });
      await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1));
      await journal.close();
      expect(await readFile(replaced, 'utf8')).toBe('other');
      expect(await readFile(stored, 'utf8')).toBe('movie');
      await journalWith({ fileOps: twoVolumes }).reconcile();
      expect(await readFile(replaced, 'utf8')).toBe('other');
      expect(await read(path)).toBe('movie');
    });

    test('a failed exclusive copy leaves the file that took the draft name alone', async () => {
      const path = 'media/clip.png';
      await deleteAttachment(journalWith(), path);
      const stored = await storedFile();
      let occupied = '';
      const journal = journalWith({
        fileOps: {
          ...twoVolumes,
          copy: async (_from, to, opened) => {
            if (occupied) throw failsWith('ENOSPC');
            occupied = to;
            await writeFile(to, 'theirs', { flag: 'wx' });
            await writeDraft(to, opened, 'movie');
          },
        },
      });
      await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1));
      await journal.close();
      await absent(path);
      expect(await readFile(stored, 'utf8')).toBe('movie');
      await journalWith({ fileOps: twoVolumes }).reconcile();
      expect(await readFile(occupied, 'utf8')).toBe('theirs');
      expect(await read(path)).toBe('movie');
    });

    test('a cross-device restore succeeds when the destination stores only whole-second timestamps', async () => {
      const path = 'media/clip.png';
      const fineTimestamp = 1_731_000_001.456;
      const wholeSecond = Math.floor(fineTimestamp);
      await utimes(join(content, path), fineTimestamp, fineTimestamp);
      const journal = journalWith({
        fileOps: {
          ...twoVolumes,
          copy: copyRoundingTimes,
        },
      });
      const trash = journal.decorate(catalogTrash());
      const deleted = await deleteAttachment(journal, path);
      if (!deleted.ok || deleted.trashEntryId === undefined)
        throw new Error('The attachment delete did not return a trash entry');
      await absent(path);
      expect(await trash.list()).toMatchObject([{ id: deleted.trashEntryId, path }]);

      const [held] = await records().list();
      if (held === undefined) throw new Error('The deleted attachment has no journal row');
      const stored = join(journalDirectory(), held.journalId, held.storedLeaf);
      expect(await readFile(stored, 'utf8')).toBe(original[path]);
      const archived = await lstat(stored, { bigint: true });
      expect(archived.mtimeNs / 1_000_000_000n).toBe(BigInt(wholeSecond));

      const restored = await restore(trash, deleted.trashEntryId);
      await journal.close();
      expect(restored).toMatchObject({ ok: true, state: 'restored', restoredPath: path });
      expect(await read(path)).toBe(original[path]);
      const arrived = await lstat(join(content, path), { bigint: true });
      expect([arrived.dev, arrived.ino]).not.toEqual([archived.dev, archived.ino]);
      expect(arrived.mtimeNs).toBe(BigInt(wholeSecond) * 1_000_000_000n);
      expect(archived.mtimeNs - arrived.mtimeNs).toBeGreaterThan(1_000_000n);
      expect(restored).not.toHaveProperty('bytesMissing');
      expect(await records().list()).toEqual([]);
      await expect(access(stored)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await trash.list()).toEqual([]);
    });

    test('a cross-device delete clears the original when the journal stores only whole-second timestamps', async () => {
      const path = 'media/clip.png';
      await utimes(join(content, path), 1_731_000_001.456, 1_731_000_001.456);
      const journal = journalWith({
        fileOps: {
          ...twoVolumes,
          stage: async (from, to) => {
            await copyAsJournalDoes(from, to);
            await roundTimes(to);
          },
        },
      });

      await deleteAttachment(journal, path);
      await absent(path);
      expect(await readFile(await storedFile(), 'utf8')).toBe(original[path]);
    });

    test('a restore retried after its receipt was refused accepts the copy whose timestamp the drive rounded', async () => {
      const path = 'media/clip.png';
      await utimes(join(content, path), 1_731_000_001.456, 1_731_000_001.456);
      const fileOps = { ...twoVolumes, copy: copyRoundingTimes };
      const first = journalWith({ fileOps });
      await deleteAttachment(first, path);
      const stored = await storedFile();
      await refusing(
        'BEFORE UPDATE OF restore_identity ON main.local_byte_journal WHEN OLD.restore_identity IS NEW.restore_identity',
        async () => {
          await restore(first.decorate(catalogTrash()), clipEntry(T0 + 1));
          await first.close();
        },
      );
      expect(await read(path)).toBe(original[path]);
      expect(await readFile(stored, 'utf8')).toBe(original[path]);

      const retried = await restore(
        journalWith({ fileOps }).decorate(catalogTrash()),
        clipEntry(T0 + 1),
      );
      expect(retried).toMatchObject({ ok: true, state: 'already-live' });
      expect(retried).not.toHaveProperty('bytesMissing');
      expect(await records().list()).toEqual([]);
    });

    test.each([
      ['cross-device', twoVolumes],
      ['same-device', {}],
    ])(
      'a %s restore keeps the stored attachment until the returned file is on the drive',
      async (_volumes, volumes) => {
        const path = 'media/clip.png';
        const first = journalWith({
          fileOps: {
            ...volumes,
            flush: async (file) => {
              if (onContentVolume(file)) throw failsWith('EIO');
            },
          },
        });
        await deleteAttachment(first, path);
        const stored = await storedFile();

        expect(await restore(first.decorate(catalogTrash()), clipEntry(T0 + 1))).toMatchObject({
          ok: true,
          bytesMissing: true,
        });
        await first.close();
        expect(await readFile(stored, 'utf8')).toBe(original[path]);

        await journalWith({ fileOps: volumes }).reconcile();
        expect(await read(path)).toBe(original[path]);
        expect(await records().list()).toEqual([]);
        expect(await journalContents()).toEqual([]);
      },
    );

    test('a cross-device restore keeps the stored attachment when its copy changes while the receipt is saved', async () => {
      const path = 'media/clip.png';
      const journal = journalWith({ fileOps: twoVolumes });
      await deleteAttachment(journal, path);
      const stored = await storedFile();
      onceReceiptsAreSaved(3, async () => {
        expect(await read(path)).toBe(original[path]);
        await writeFile(join(content, path), 'edited');
      });

      expect(await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1))).toMatchObject({
        ok: true,
        bytesMissing: true,
      });
      expect(await read(path)).toBe('edited');
      expect(await readFile(stored, 'utf8')).toBe(original[path]);
    });

    test('a cross-device delete whose stored copy cannot reach the drive deletes nothing', async () => {
      const journal = journalWith({
        fileOps: {
          ...twoVolumes,
          flush: async () => {
            throw failsWith('EIO');
          },
        },
      });

      const refusal = await deleteAttachment(journal, 'media/clip.png').catch(
        (error: unknown) => error,
      );
      expect(isContentTrashPutError(refusal)).toBe(true);
      expect(refusal).toMatchObject({ cause: { code: 'EIO' } });
      expect(await mediaFiles()).toEqual(original);
      expect(await catalogTrash().list()).toEqual([]);
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test.each([
      ['stays', async () => undefined],
      ['was removed by another app during the copy', (file: string) => rm(file)],
    ])(
      'a cross-device delete whose stored name cannot reach the drive leaves the attachment in the brain when the original %s',
      async (_original, afterCopy) => {
        const journal = journalWith({
          fileOps: {
            ...twoVolumes,
            stage: async (from, to) => {
              await copyAsJournalDoes(from, to);
              if (onContentVolume(from)) await afterCopy(from);
            },
            flush: async (file) => {
              if (!onContentVolume(file) && file === (await storedFile())) throw failsWith('EIO');
            },
          },
        });

        await expect(deleteAttachment(journal, 'media/clip.png')).rejects.toMatchObject({
          cause: { code: 'EIO' },
        });
        expect(await mediaFiles()).toEqual(original);
        expect(await catalogTrash().list()).toEqual([]);
        expect(await records().list()).toEqual([]);
        expect(await journalContents()).toEqual([]);
      },
    );

    test.skipIf(process.platform === 'win32')(
      'a cross-device delete keeps a file that another app put at the path while the bytes were compared',
      async () => {
        const path = 'media/clip.png';
        const aside = join(directory, 'aside');
        const journal = journalWith({ fileOps: twoVolumes });
        const probe = await open(join(content, path));
        const handles = Object.getPrototypeOf(probe);
        await probe.close();
        const readHandle = handles.read;
        let swapped = false;
        vi.spyOn(handles, 'read').mockImplementation(async function (this: unknown, ...args) {
          if (!swapped) {
            swapped = true;
            await rename(join(content, 'media'), aside);
            await mkdir(join(content, 'media'));
            await writeFile(join(content, path), 'other');
          }
          return readHandle.apply(this, args);
        });

        await deleteAttachment(journal, path);
        expect(swapped).toBe(true);
        expect(await read(path)).toBe('other');
        expect(await readFile(join(aside, 'clip.png'), 'utf8')).toBe(original[path]);
        expect(await readFile(await storedFile(), 'utf8')).toBe(original[path]);
      },
    );

    test('a restore records its empty draft before copying a read-only attachment', async () => {
      const path = 'media/clip.png';
      await chmod(join(content, path), 0o444);
      await deleteAttachment(journalWith(), path);
      let emptyDraft: { identity: string; size: bigint } | undefined;
      onceReceiptsAreSaved(2, async () => {
        const folder = join(content, 'media');
        const name = (await readdir(folder)).find((file) => file !== 'stills');
        assert(name);
        const stat = await lstat(join(folder, name), { bigint: true });
        emptyDraft = { identity: `${stat.dev}:${stat.ino}`, size: stat.size };
      });
      let writable = false;
      const journal = journalWith({
        fileOps: {
          ...twoVolumes,
          flush: async (file) => {
            if (file !== join(content, path)) writable = Boolean((await lstat(file)).mode & 0o200);
          },
        },
      });
      await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1));
      const placed = await lstat(join(content, path), { bigint: true });
      expect(emptyDraft).toEqual({ identity: `${placed.dev}:${placed.ino}`, size: 0n });
      expect(writable).toBe(true);
      expect(placed.mode & 0o222n).toBe(0n);
      expect(await read(path)).toBe(original[path]);
    });

    test.each(['writable', 'read-only'])('a restart finishes a %s copy', async (state) => {
      const mode = state === 'writable' ? 0o600 : 0o555;
      const path = 'media/clip.png';
      const destination = join(content, path);
      await chmod(destination, 0o444);
      await deleteAttachment(journalWith(), path);
      const reached = Promise.withResolvers<void>();
      const interrupted = crashingJournal({
        fileOps: {
          ...twoVolumes,
          flush: async (draft) => {
            await chmod(draft, mode);
            await rename(draft, destination);
            reached.resolve();
            await never();
          },
        },
      });
      void restore(interrupted.decorate(catalogTrash()), clipEntry(T0 + 1));
      await reached.promise;
      expect((await lstat(destination)).mode & 0o200).toBe(mode & 0o200);
      expect(await readFile(await storedFile(), 'utf8')).toBe(original[path]);
      await journalWith().start();
      expect((await lstat(destination)).mode & 0o222).toBe(0);
      expect(await read(path)).toBe(original[path]);
      expect(await records().list()).toEqual([]);
    });

    test.each(['copy', 'flush', 'occupied'])(
      'a failed restore removes its own draft immediately (%s)',
      async (failure) => {
        const path = 'media/clip.png';
        const destination = join(content, path);
        await chmod(destination, 0o444);
        await deleteAttachment(journalWith(), path);
        const stored = await storedFile();
        const warnings = messages('warn');
        let draft = '';
        const journal = journalWith({
          fileOps: {
            ...twoVolumes,
            ...(failure === 'copy' && {
              copy: async (_from, to, opened) => {
                draft = to;
                await writeDraft(to, opened, 'mo');
                throw failsWith('ENOSPC');
              },
            }),
            flush: async (file) => {
              draft = file;
              if (failure === 'flush') throw failsWith('EIO');
              await writeFile(destination, 'their file', { flag: 'wx' });
            },
          },
        });
        expect(await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1))).toMatchObject({
          ok: true,
          bytesMissing: true,
        });
        await journal.close();
        expect(draft).not.toBe('');
        await expect(access(draft)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readFile(stored, 'utf8')).toBe(original[path]);
        if (failure === 'occupied') {
          expect(warnings()).toContainEqual(expect.stringContaining('does not know'));
          expect(await read(path)).toBe('their file');
          expect((await lstat(destination)).mode & 0o200).toBeTruthy();
        } else await absent(path);
      },
    );

    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'a cleanup failure leaves the occupied restore path on hold and logs the cleanup error',
      async () => {
        const path = 'media/clip.png';
        await deleteAttachment(journalWith(), path);
        const stored = await storedFile();
        const warnings = logged('warn');
        const hold = vi.fn(async () => () => undefined);
        const journal = journalWith({
          assets: { hold },
          fileOps: {
            ...twoVolumes,
            flush: async () => {
              await writeFile(join(content, path), 'other', { flag: 'wx' });
              await chmod(stored, 0o000);
            },
          },
        });
        await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1));
        expect(hold).toHaveBeenCalledWith(path);
        expect(warnings()).toContainEqual(expect.objectContaining({ errorCode: 'EACCES' }));
        expect(await read(path)).toBe('other');
      },
    );

    test('a read-only attachment crosses devices into the journal and back', async () => {
      const path = 'media/clip.png';
      await chmod(join(content, path), 0o444);
      const journal = journalWith({ fileOps: twoVolumes });
      await deleteAttachment(journal, path);
      await absent(path);

      const restored = await restore(journal.decorate(catalogTrash()), clipEntry(T0 + 1));
      expect(restored).not.toHaveProperty('bytesMissing');
      expect(await read(path)).toBe(original[path]);
      expect((await lstat(join(content, path))).mode & 0o222).toBe(0);
      expect(await records().list()).toEqual([]);
    });

    test('a cross-device restore keeps the attachment when its copy differs after the first block', async () => {
      const path = 'media/clip.png';
      const archivedBytes = Buffer.alloc(96 * 1024, 7);
      const landedBytes = Buffer.from(archivedBytes);
      landedBytes[landedBytes.length - 1] = 8;
      const fineTimestamp = 1_731_000_001.456;
      await writeFile(join(content, path), archivedBytes);
      await utimes(join(content, path), fineTimestamp, fineTimestamp);
      const warns = messages('warn');
      const journal = journalWith({
        fileOps: {
          ...twoVolumes,
          copy: async (_from, to, opened) => {
            await writeDraft(to, opened, landedBytes);
            await utimes(to, Math.floor(fineTimestamp), Math.floor(fineTimestamp));
          },
        },
      });
      const deleted = await deleteAttachment(journal, path);
      if (!deleted.ok || deleted.trashEntryId === undefined)
        throw new Error('The attachment delete did not return a trash entry');
      const [held] = await records().list();
      if (held === undefined) throw new Error('The deleted attachment has no journal row');
      const stored = join(journalDirectory(), held.journalId, held.storedLeaf);
      expect(await readFile(stored)).toEqual(archivedBytes);

      await restore(journal.decorate(catalogTrash()), deleted.trashEntryId);
      await journal.close();
      expect(await readFile(join(content, path))).toEqual(landedBytes);
      expect(await readFile(stored)).toEqual(archivedBytes);
      expect(await records().list()).toMatchObject([{ journalId: held.journalId }]);
      expect(warns()).toContainEqual(expect.stringContaining('could not be verified'));
    });

    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'a retried restore names a failed verification when the copy its receipt records has changed size',
      async () => {
        const path = 'media/clip.png';
        const warns = messages('warn');
        const journal = journalWith({
          fileOps: twoVolumes,
        });
        const trash = journal.decorate(catalogTrash());
        const deleted = await deleteAttachment(journal, path);
        if (!deleted.ok || deleted.trashEntryId === undefined)
          throw new Error('The attachment delete did not return a trash entry');
        const [held] = await records().list();
        if (held === undefined) throw new Error('The deleted attachment has no journal row');
        const archiveFolder = join(journalDirectory(), held.journalId);
        const stored = join(archiveFolder, held.storedLeaf);

        await chmod(archiveFolder, 0o555);
        try {
          await restore(trash, deleted.trashEntryId);
          await journal.reconcile();
        } finally {
          await chmod(archiveFolder, 0o755);
        }
        expect(await readFile(stored, 'utf8')).toBe(original[path]);
        const arrived = await lstat(join(content, path), { bigint: true });
        expect(await records().get(held.journalId)).toMatchObject({
          restoreIdentity: `${arrived.dev}:${arrived.ino}`,
        });
        await writeFile(join(content, path), ' edited', { flag: 'a' });

        await restore(trash, deleted.trashEntryId);
        await journal.close();
        expect(await read(path)).toBe(`${original[path]} edited`);
        expect(await readFile(stored, 'utf8')).toBe(original[path]);
        expect(await records().list()).toMatchObject([{ journalId: held.journalId }]);
        expect(warns()).toContainEqual(expect.stringContaining('could not be verified'));
        expect(warns()).not.toContainEqual(expect.stringContaining('does not know'));
      },
    );

    test('a cross-device copy that fails partway leaves no partial copy and no row', async () => {
      const journal = journalWith({
        fileOps: {
          rename: async () => {
            throw failsWith('EXDEV');
          },
          stage: async (_from, to) => {
            await writeFile(to, 'mov');
            throw failsWith('ENOSPC');
          },
        },
      });

      await expect(deleteAttachment(journal, 'media/clip.png')).rejects.toMatchObject({
        cause: { code: 'ENOSPC' },
      });
      expect(await mediaFiles()).toEqual(original);
      expect(await catalogTrash().list()).toEqual([]);
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('a cross-device move that cannot clear its original puts it back and keeps no row', async () => {
      const journal = journalWith({
        fileOps: {
          ...twoVolumes,
          unlink: async (path) => {
            await rm(path);
            throw failsWith('EBUSY');
          },
        },
      });

      await expect(deleteAttachment(journal, 'media/clip.png')).rejects.toMatchObject({
        cause: { code: 'EBUSY' },
      });
      expect(await mediaFiles()).toEqual(original);
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('a cross-device move that can neither clear nor put back its original keeps it, and it restores', async () => {
      const journal = journalWith({
        fileOps: {
          ...twoVolumes,
          copy: async () => {
            throw failsWith('ENOSPC');
          },
          unlink: async (path) => {
            await rm(path, { force: true });
            throw failsWith('EBUSY');
          },
        },
      });

      const failure = deleteAttachment(journal, 'media/clip.png');
      await expect(failure).rejects.toBeInstanceOf(AttachmentPutBackError);
      await expect(failure).rejects.toMatchObject({ cause: { code: 'EBUSY' } });
      expect(await records().list()).toMatchObject([
        { assetId: assetIds['media/clip.png'], stage: 'held', deletedAt: null, byteLength: 5 },
      ]);
      await absent('media/clip.png');

      await journalWith().reconcile();
      expect(await mediaFiles()).toEqual(original);
      expect(await records().list()).toEqual([]);
    });

    test('a cross-device move leaves an original that changed after its copy, and says so', async () => {
      const warns = messages('warn');
      const journal = journalWith({
        fileOps: {
          ...twoVolumes,
          stage: async (from, to) => {
            await copyAsJournalDoes(from, to);
            await writeFile(join(content, 'media/clip.png'), 'edited since');
          },
        },
      });

      await deleteAttachment(journal, 'media/clip.png');
      expect(await read('media/clip.png')).toBe('edited since');
      expect(await records().list()).toMatchObject([{ stage: 'held', byteLength: 5 }]);
      expect(warns()).toContain(
        'A cross-volume move left the file in place because it changed after the copy',
      );
    });
  });

  describe('crash recovery', () => {
    test('a crash after the row insert and before the move drops the row and leaves the source', async () => {
      const reached = Promise.withResolvers<void>();
      void deleteAttachment(
        crashingJournal({
          fileOps: {
            rename: async () => {
              reached.resolve();
              await never();
            },
          },
        }),
        'media/clip.png',
      );
      await reached.promise;

      await journalWith().start();
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('a crash during a cross-device copy removes the staging copy and drops the row', async () => {
      const reached = Promise.withResolvers<void>();
      void deleteAttachment(
        crashingJournal({
          fileOps: {
            rename: async () => {
              throw failsWith('EXDEV');
            },
            stage: async (from, to) => {
              await cp(from, to);
              reached.resolve();
              await never();
            },
          },
        }),
        'media/clip.png',
      );
      await reached.promise;
      expect((await journalContents()).some((name) => name.startsWith('.staging-'))).toBe(true);

      await journalWith().start();
      expect(await mediaFiles()).toEqual(original);
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('a power cut once a cross-device delete has stored its copy leaves the attachment whole and free', async () => {
      const cut = Promise.withResolvers<void>();
      const inMemoryOnly = new Set<number>();
      void deleteAttachment(
        crashingJournal({
          fileOps: {
            ...twoVolumes,
            stage: async (from, to) => {
              await copyAsJournalDoes(from, to);
              inMemoryOnly.add((await lstat(to)).ino);
            },
            flush: async (path) => {
              inMemoryOnly.delete((await lstat(path)).ino);
            },
            rename: withinOneVolume(async (from, to) => {
              await rename(from, to);
              if (inMemoryOnly.has((await lstat(to)).ino)) await truncate(to);
              cut.resolve();
              await never();
            }),
          },
        }),
        'media/clip.png',
      );
      await cut.promise;

      await journalWith({ fileOps: twoVolumes }).start();
      expect(await mediaFiles()).toEqual(original);
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('a crash after the copy and before the original was cleared clears it at start, and the attachment restores', async () => {
      const copied = Promise.withResolvers<void>();
      void deleteAttachment(
        crashingJournal({ fileOps: { rename: copiedThenStops(copied) } }),
        'media/clip.png',
      );
      await copied.promise;
      expect(await mediaFiles()).toEqual(original);
      await registry.deleteAssetRecord({ path: 'media/clip.png', attribution });

      const restarted = journalWith();
      await restarted.start();
      await absent('media/clip.png');
      expect(await records().list()).toMatchObject([
        { stage: 'held', sourceIdentity: null, deletedAt: T0 + 1 },
      ]);

      expect(
        await restore(
          restarted.decorate(catalogTrash()),
          entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1),
        ),
      ).toMatchObject({ ok: true });
      expect(await mediaFiles()).toEqual(original);
    });

    test.each(['before', 'after'])(
      'a crash after the copy and %s the catalog delete leaves the original alone once its folder belongs to another brain',
      async (moment) => {
        const copied = Promise.withResolvers<void>();
        void deleteAttachment(
          crashingJournal({ fileOps: { rename: copiedThenStops(copied) } }),
          'media/clip.png',
        );
        await copied.promise;
        if (moment === 'after')
          await registry.deleteAssetRecord({ path: 'media/clip.png', attribution });
        const before = await lstat(join(content, 'media/clip.png'));
        await mkdir(join(content, 'media/.openknowledge'));
        await writeFile(join(content, 'media/.openknowledge/config.yml'), '');
        const scope = snapshotServerContentScope(content);

        const journal = journalWith({
          assertRestoreTarget: scopedRestoreTarget(scope, content),
          assertDeleteSourceAtMove: scopedDeleteSourceAtMove(scope, content),
        });
        await journal.start();
        const taken = journal.takeRemoved({
          assetId: assetIds['media/clip.png'] ?? '',
          relPath: 'media/clip.png',
        });
        if (moment === 'after') await expect(taken).rejects.toThrow(/nested brain/);
        else expect(await taken).toBe('left');
        expect(await read('media/clip.png')).toBe('movie');
        expect((await lstat(join(content, 'media/clip.png'))).ino).toBe(before.ino);
      },
    );

    test('a crash after the move and before the catalog delete puts the attachment back at start', async () => {
      const reached = Promise.withResolvers<void>();
      void crashingJournal().deleteAsset('media/clip.png', assetIds['media/clip.png'] ?? '', () => {
        reached.resolve();
        return never();
      });
      await reached.promise;
      await absent('media/clip.png');

      await journalWith().start();
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
    });

    test('a crash before the catalog delete leaves the attachment held when a file the journal does not know took its place', async () => {
      const warns = messages('warn');
      const reached = Promise.withResolvers<void>();
      void crashingJournal().deleteAsset('media/clip.png', assetIds['media/clip.png'] ?? '', () => {
        reached.resolve();
        return never();
      });
      await reached.promise;
      await writeFile(join(content, 'media/clip.png'), 'someone else');

      await journalWith().start();
      expect(await read('media/clip.png')).toBe('someone else');
      expect(await records().list()).toMatchObject([{ stage: 'held', deletedAt: null }]);
      expect(warns()).toContain(
        'Kept a file in the journal because a file the journal does not know sits where it belongs',
      );
    });

    test('a crash after the catalog delete and before the bind binds the row at start', async () => {
      const reached = Promise.withResolvers<void>();
      void crashingJournal().deleteAsset(
        'media/clip.png',
        assetIds['media/clip.png'] ?? '',
        async () => {
          await registry.deleteAssetRecord({ path: 'media/clip.png', attribution });
          reached.resolve();
          return never();
        },
      );
      await reached.promise;
      expect(await records().list()).toMatchObject([{ deletedAt: null }]);

      const restarted = journalWith();
      await restarted.start();
      expect(await records().list()).toMatchObject([{ stage: 'held', deletedAt: T0 + 1 }]);
      await absent('media/clip.png');
      expect(
        await restore(
          restarted.decorate(catalogTrash()),
          entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1),
        ),
      ).toMatchObject({ ok: true });
      expect(await read('media/clip.png')).toBe('movie');
    });

    test('a crash after the catalog restore and before the move-back returns the bytes at start', async () => {
      await deleteAttachment(journalWith(), 'media/clip.png');
      const reached = Promise.withResolvers<void>();
      const entryId = entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1);
      void restore(
        crashingJournal({
          pauseAfterCatalogRestore: () => {
            reached.resolve();
            return never();
          },
        }).decorate(catalogTrash()),
        entryId,
      );
      await reached.promise;
      await absent('media/clip.png');

      await journalWith().start();
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
    });

    test('a restore retried as already live finishes the move-back an interrupted restore left', async () => {
      await deleteAttachment(journalWith(), 'media/clip.png');
      const reached = Promise.withResolvers<void>();
      const entryId = entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1);
      void restore(
        crashingJournal({
          pauseAfterCatalogRestore: () => {
            reached.resolve();
            return never();
          },
        }).decorate(catalogTrash()),
        entryId,
      );
      await reached.promise;

      const retried = await restore(journalWith().decorate(catalogTrash()), entryId);
      expect(retried).toMatchObject({ ok: true, state: 'already-live' });
      expect(retried).not.toHaveProperty('bytesMissing');
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
    });

    test.each(['free', 'occupied', 'draft replaced', 'draft edited'])(
      'a stopped cross-device restore restarts with its destination %s',
      async (destination) => {
        const path = 'media/clip.png';
        await deleteAttachment(journalWith(), path);
        const stored = await storedFile();
        const reached = Promise.withResolvers<void>();
        let draft = '';
        const interrupted = crashingJournal({
          fileOps: {
            ...twoVolumes,
            copy: async (_from, to, opened) => {
              draft = to;
              await writeDraft(to, opened, 'mo');
              reached.resolve();
              await never();
            },
          },
        });
        void restore(interrupted.decorate(catalogTrash()), clipEntry(T0 + 1));
        await reached.promise;
        await absent(path);
        expect(await readFile(stored, 'utf8')).toBe('movie');
        if (destination === 'occupied')
          await writeFile(join(content, path), 'theirs', { flag: 'wx' });

        if (destination === 'draft replaced') {
          await writeFile(join(content, 'replacement'), 'mo');
          await rename(join(content, 'replacement'), draft);
        }
        if (destination === 'draft edited') await writeFile(draft, 'my');

        const restarted = journalWith({ fileOps: twoVolumes });
        await restarted.start();
        await restarted.close();
        if (destination === 'draft replaced') expect(await readFile(draft, 'utf8')).toBe('mo');
        else if (destination === 'draft edited') expect(await readFile(draft, 'utf8')).toBe('my');
        else expect((await readdir(join(content, 'media'))).sort()).toEqual(['clip.png', 'stills']);
        if (destination === 'occupied') {
          expect(await read(path)).toBe('theirs');
          expect(await readFile(stored, 'utf8')).toBe('movie');
        } else {
          expect(await read(path)).toBe('movie');
          expect(await records().list()).toEqual([]);
        }
      },
    );

    test('a crash during the return after the bytes arrived drops the row at start', async () => {
      await deleteAttachment(journalWith(), 'media/clip.png');
      const reached = Promise.withResolvers<void>();
      void restore(
        crashingJournal({
          fileOps: {
            link: async (from, to) => {
              await link(from, to);
              reached.resolve();
              await never();
            },
          },
        }).decorate(catalogTrash()),
        entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1),
      );
      await reached.promise;
      expect(await records().list()).toMatchObject([{ restoreIdentity: expect.any(String) }]);

      await journalWith().start();
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('a crash during the return before the bytes arrived retries the return at start', async () => {
      await deleteAttachment(journalWith(), 'media/clip.png');
      const reached = Promise.withResolvers<void>();
      void restore(
        crashingJournal({
          fileOps: {
            link: async () => {
              reached.resolve();
              await never();
            },
          },
        }).decorate(catalogTrash()),
        entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1),
      );
      await reached.promise;
      await absent('media/clip.png');

      await journalWith().start();
      expect(await read('media/clip.png')).toBe('movie');
      expect(await records().list()).toEqual([]);
    });

    test('a crash during the return with a file the journal does not know at the destination keeps the bytes and reports them missing', async () => {
      await deleteAttachment(journalWith(), 'media/clip.png');
      const reached = Promise.withResolvers<void>();
      const entryId = entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1);
      void restore(
        crashingJournal({
          fileOps: {
            link: async () => {
              reached.resolve();
              await never();
            },
          },
        }).decorate(catalogTrash()),
        entryId,
      );
      await reached.promise;
      await writeFile(join(content, 'media/clip.png'), 'someone else');

      const retried = await restore(journalWith().decorate(catalogTrash()), entryId);
      expect(retried).toMatchObject({ ok: true, state: 'already-live', bytesMissing: true });
      expect(await read('media/clip.png')).toBe('someone else');
      expect(await records().list()).toMatchObject([{ stage: 'held' }]);
    });

    test('a crash during the handoff re-runs it in the pass start begins', async () => {
      await deleteAttachment(journalWith(), 'media/clip.png');
      now += LIFETIME_MS;
      const reached = Promise.withResolvers<void>();
      void crashingJournal({
        osTrash: async () => {
          reached.resolve();
          return never();
        },
      }).reconcile();
      await reached.promise;

      const { sent, osTrash } = recordingOsTrash();
      await journalWith({ osTrash }).start();
      await expect.poll(async () => (await records().list()).length).toBe(0);
      expect(sent).toHaveLength(1);
      expect(await journalContents()).toEqual([]);
    });

    test('a crash during the handoff after the stored files left drops the row in the pass start begins', async () => {
      await deleteAttachment(journalWith(), 'media/clip.png');
      now += LIFETIME_MS;
      const reached = Promise.withResolvers<void>();
      void crashingJournal({
        osTrash: async (path) => {
          await rm(path, { recursive: true });
          reached.resolve();
          return never();
        },
      }).reconcile();
      await reached.promise;

      const { sent, osTrash } = recordingOsTrash();
      await journalWith({ osTrash }).start();
      await expect.poll(async () => (await records().list()).length).toBe(0);
      expect(sent).toEqual([]);
    });

    test('a crash after the erase and before the handoff hands off in the pass start begins', async () => {
      await deleteAttachment(journalWith(), 'media/clip.png');
      await eraseAssetRow('media/clip.png');

      const { sent, osTrash } = recordingOsTrash();
      await journalWith({ osTrash }).start();
      await expect.poll(async () => (await records().list()).length).toBe(0);
      expect(sent).toEqual([expect.stringMatching(/clip\.png$/)]);
    });
  });

  describe('entry end', () => {
    const deleteTwo = async (journal: LocalByteJournal) => {
      await deleteAttachment(journal, 'media/clip.png');
      await deleteAttachment(journal, 'media/stills/one.png');
    };

    test('an entry past its lifetime is handed to the system trash, and a restorable one is kept', async () => {
      const { sent, osTrash } = recordingOsTrash();
      const journal = journalWith({ osTrash });
      await deleteAttachment(journal, 'media/clip.png');
      now += LIFETIME_MS - 1;
      await deleteAttachment(journal, 'media/stills/one.png');
      await journal.reconcile();
      expect(sent).toEqual([]);

      now += 1;
      await journal.reconcile();
      expect(sent).toEqual([expect.stringMatching(/clip\.png$/)]);
      expect(await records().list()).toMatchObject([{ assetId: assetIds['media/stills/one.png'] }]);
    });

    test('deleting an entry for good hands it off', async () => {
      const { sent, osTrash } = recordingOsTrash();
      const journal = journalWith({ osTrash });
      await deleteTwo(journal);

      await journal.decorate(catalogTrash()).deleteForGood({
        entryId: entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1),
      });
      expect(sent).toEqual([expect.stringMatching(/clip\.png$/)]);
      expect(await records().list()).toHaveLength(1);
    });

    test('emptying the trash hands every entry off', async () => {
      const { sent, osTrash } = recordingOsTrash();
      const journal = journalWith({ osTrash });
      await deleteTwo(journal);

      await journal.decorate(catalogTrash()).empty({});
      expect(sent).toHaveLength(2);
      expect(await records().list()).toEqual([]);
      expect(await journalContents()).toEqual([]);
    });

    test('an erased catalog row hands its entry off', async () => {
      const { sent, osTrash } = recordingOsTrash();
      const journal = journalWith({ osTrash });
      await deleteAttachment(journal, 'media/clip.png');
      await eraseAssetRow('media/clip.png');

      await journal.reconcile();
      expect(sent).toHaveLength(1);
      expect(await records().list()).toEqual([]);
    });

    test.each([
      ['fails', 'failed'],
      ['is unavailable', 'unavailable'],
    ] as const)(
      'when the system trash %s, an ended entry is deleted outright',
      async (_label, answer) => {
        const { sent, osTrash } = recordingOsTrash(answer);
        const journal = journalWith({ osTrash });
        await deleteTwo(journal);

        await journal.decorate(catalogTrash()).empty({});
        expect(sent).toHaveLength(answer === 'failed' ? 2 : 1);
        expect(await records().list()).toEqual([]);
        expect(await journalContents()).toEqual([]);
      },
    );

    test('once the system trash times out, the entries not yet tried wait for the next pass', async () => {
      const timesOut = recordingOsTrash('timed-out');
      const journal = journalWith({ osTrash: timesOut.osTrash });
      await deleteTwo(journal);

      await journal.decorate(catalogTrash()).empty({});
      expect(timesOut.sent).toHaveLength(1);
      expect(await records().list()).toHaveLength(1);

      const { sent, osTrash } = recordingOsTrash();
      await journalWith({ osTrash }).reconcile();
      expect(sent).toHaveLength(1);
      expect(await records().list()).toEqual([]);
    });

    test('an entry the system trash timed out on is handed off by the hourly sweep with no other trigger', async () => {
      const helper = { answer: 'timed-out' as 'timed-out' | 'moved' };
      const sent: string[] = [];
      const osTrash: OsTrash = async (path) => {
        sent.push(path);
        if (helper.answer === 'timed-out')
          return { kind: 'timed-out', helper: '/usr/bin/trash', error: new Error('timed out') };
        await rm(path, { recursive: true });
        return { kind: 'moved' };
      };
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const journal = journalWith({ osTrash });
      await journal.start();
      await deleteTwo(journal);
      now += LIFETIME_MS;

      await journal.reconcile();
      expect(sent).toHaveLength(1);
      expect(await records().list()).toHaveLength(1);

      helper.answer = 'moved';
      vi.advanceTimersByTime(60 * 60 * 1000);
      await expect.poll(async () => (await records().list()).length).toBe(0);
      expect(sent).toHaveLength(2);
      expect(await journalContents()).toEqual([]);
    });

    test('a restore places its own bytes without waiting on the system trash for an unrelated ended entry', async () => {
      const helper = Promise.withResolvers<Awaited<ReturnType<OsTrash>>>();
      const reached = Promise.withResolvers<'helper'>();
      const sent: string[] = [];
      const journal = journalWith({
        osTrash: (path) => {
          sent.push(path);
          reached.resolve('helper');
          return helper.promise;
        },
      });
      await deleteAttachment(journal, 'media/clip.png');
      now += LIFETIME_MS;
      await deleteAttachment(journal, 'media/stills/one.png');
      const own = entryIdOf('asset', assetIds['media/stills/one.png'] ?? '', T0 + 1 + LIFETIME_MS);

      const first = await Promise.race([
        restore(journal.decorate(catalogTrash()), own),
        reached.promise,
      ]);
      const sentBeforeReturn = sent.length;
      helper.resolve({ kind: 'moved' });

      expect(first).toMatchObject({ ok: true, restoredPath: 'media/stills/one.png' });
      expect(first).not.toHaveProperty('bytesMissing');
      expect(sentBeforeReturn).toBe(0);
      expect(await read('media/stills/one.png')).toBe('one');
    });

    test('each ended entry logs one erase event with no path, name or id', async () => {
      const infos = logged('info');
      const journal = journalWith({ osTrash: recordingOsTrash('failed').osTrash });
      await deleteAttachment(journal, 'media/clip.png');
      await journal.decorate(catalogTrash()).deleteForGood({
        entryId: entryIdOf('asset', assetIds['media/clip.png'] ?? '', T0 + 1),
      });

      expect(infos().filter((data) => data.event === 'byte-journal.erase')).toEqual([
        { event: 'byte-journal.erase', fate: 'deleted', reason: 'failed', bytes: 5 },
      ]);
    });

    test('a platform with no system trash helper deletes ended entries and says so', async () => {
      const infos = logged('info');
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const journal = journalWith({ osTrash: undefined });
      await deleteAttachment(journal, 'media/clip.png');
      await journal.decorate(catalogTrash()).empty({});

      expect(infos().filter((data) => data.event === 'byte-journal.erase')).toEqual([
        { event: 'byte-journal.erase', fate: 'deleted', reason: 'no-helper', bytes: 5 },
      ]);
      expect(await journalContents()).toEqual([]);
    });
  });

  describe('osTrashUsing', () => {
    test('a descendant holding the helper pipes cannot postpone the timeout', async ({
      signal,
    }) => {
      await using tether = createServer();
      await once(tether.listen({ host: '127.0.0.1', port: 0, signal }), 'listening', { signal });
      const address = tether.address();
      assert(address && typeof address === 'object');

      const startDescendant = `
        const { spawn } = require('node:child_process');
        spawn(process.execPath, ['--input-type=commonjs', '-e', process.argv[1], process.argv[2]], {
          stdio: ['ignore', 'inherit', 'inherit'],
          env: { SystemRoot: process.env.SystemRoot },
        });
      `;
      const holdPipes = `
        const { writeSync } = require('node:fs');
        const { createConnection, Socket } = require('node:net');
        if (!(process.stdout instanceof Socket) || !(process.stderr instanceof Socket)) {
          throw new Error('Expected inherited helper output pipes');
        }
        writeSync(1, 'stdout');
        writeSync(2, 'stderr');
        createConnection({ host: '127.0.0.1', port: Number(process.argv[1]) }).resume();
      `;
      const command = process.execPath;
      const timeoutMs = 200;
      const trash = osTrashUsing(
        {
          command,
          args: () => [
            '--input-type=commonjs',
            '-e',
            startDescendant,
            holdPipes,
            String(address.port),
          ],
        },
        timeoutMs,
      );

      const connected = once(tether, 'connection', { signal });
      let outcome: OsTrashOutcome | undefined;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const completed = trash('/x').then((result) => {
        outcome = result;
        return result;
      });
      const [descendant] = await Promise.race([
        connected,
        completed.then(({ kind }) => {
          throw new Error(`Trash helper settled before the descendant was ready (${kind})`);
        }),
      ]).finally(() => {
        vi.advanceTimersByTime(timeoutMs);
        vi.useRealTimers();
      });

      assert(descendant instanceof Socket);
      const onSocketError = vi.fn();
      descendant.once('error', onSocketError);
      const closed = new Promise<void>((resolve) => {
        descendant.once('close', () => resolve());
      });
      try {
        await setImmediate();
        expect(onSocketError).not.toHaveBeenCalled();
        expect(descendant.destroyed).toBe(false);
        expect(outcome).toMatchObject({ kind: 'timed-out', helper: command });
      } finally {
        descendant.destroy();
        await closed;
      }
    }, 2_000);

    test.skipIf(process.platform === 'win32')(
      'a helper reports moved, failed, unavailable or timed out',
      async () => {
        expect(
          await osTrashUsing({ command: '/usr/bin/true', args: () => [] }, 5_000)('/x'),
        ).toEqual({
          kind: 'moved',
        });
        expect(
          await osTrashUsing({ command: '/usr/bin/false', args: () => [] }, 5_000)('/x'),
        ).toMatchObject({ kind: 'failed', helper: '/usr/bin/false' });
        expect(await osTrashUsing(undefined, 200)('/x')).toEqual({ kind: 'unavailable' });
        expect(
          await osTrashUsing({ command: '/nonexistent/trash', args: (path) => [path] }, 200)('/x'),
        ).toEqual({ kind: 'unavailable' });
        expect(
          await osTrashUsing({ command: '/bin/sleep', args: () => ['30'] }, 200)('/x'),
        ).toMatchObject({ kind: 'timed-out', helper: '/bin/sleep' });
      },
    );
  });
});
