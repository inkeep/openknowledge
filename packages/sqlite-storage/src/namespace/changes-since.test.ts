import { randomUUID } from 'node:crypto';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { KnownFileReference } from '@inkeep/openknowledge-core/schemas/api';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import { boundFolderIdentityForTest } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  ChangesUnavailableError,
  createFileListing,
  createListingRevisionReader,
  type FileListItem,
  type FileListing,
  type FileListingQuery,
  ListingChangedError,
} from '../../../server/src/file-listing.ts';
import type { WriteEntity } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { appendLogUpdate } from '../doclog/append.ts';
import {
  disableBrainFeed,
  ensureBrainFeedEnabled,
  pauseBrainFeedStamping,
  resumeBrainFeedAfterReset,
  runBrainFeedBackfill,
} from '../feed/brain-feed.ts';
import { runLinkTablesBackfill } from '../link-tables/backfill.ts';
import { refreshHeadPageMeta, writeHeadMirrorRow } from '../persistence/head-mirror.ts';
import {
  createStoredHeadStatReader,
  createUnmirroredPageReader,
} from '../persistence/head-mirror-read.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { SqliteNamespaceRepository } from './repository.ts';

const attribution = { actor: 'tester', session: 'changes-test', summary: undefined };

let db: NodeBrainDb;
let statements: string[];
let registry: SqliteDocRegistry;
let listing: FileListing;
let brainId: string;
let beforePositionRead: () => Promise<unknown>;
let beforeTreeRead: () => Promise<unknown>;

const MOVES_NO_ENTRY: ReadonlySet<WriteEntity> = new Set([
  'document-modified-time',
  'document-head',
  'document-log',
  'search-job',
  'link-index',
]);

beforeEach(async () => {
  statements = [];
  db = openNodeSqliteDb(':memory:', { interceptor: (text) => statements.push(text) });
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({
    db,
    brainId,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
    observer: { docKindChanged: refreshHeadPageMeta },
  });
  await db.transaction(ensureBrainFeedEnabled);
  await fillChangeRecord();
  let writes = 0;
  let moves = 0;
  db.onWrites((written) => {
    writes += 1;
    if ([...written].some((entity) => !MOVES_NO_ENTRY.has(entity))) moves += 1;
  });
  beforePositionRead = async () => {};
  beforeTreeRead = async () => {};
  const repository = new SqliteNamespaceRepository(db, brainId, registry);
  listing = createFileListing({
    namespace: {
      listFileTree: async (scope) => {
        const write = beforeTreeRead;
        beforeTreeRead = async () => {};
        await write();
        return repository.listFileTree(scope);
      },
      resolveDirectory: (path) => repository.resolveDirectory(path),
      changesSince: (since, limit) => repository.changesSince(since, limit),
      changePosition: async () => {
        const write = beforePositionRead;
        beforePositionRead = async () => {};
        await write();
        return repository.changePosition();
      },
    },
    revision: createListingRevisionReader(
      () => `${writes}.${registry.getGeneration()}`,
      () => `${moves}.${registry.getGeneration()}`,
    ),
    stats: { statStoredHeads: createStoredHeadStatReader({ db, registry }) },
    pageIdentityFallback: createUnmirroredPageReader({ db, registry }),
  });
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

const wholeBrain: FileListingQuery = {
  kinds: undefined,
  folder: null,
  recursive: true,
  sortBy: 'name',
  sortOrder: 'asc',
  group: 'none',
  nameOrder: 'natural',
  cursor: undefined,
  limit: 5000,
  includeTotalCount: false,
  includeDownloadLink: false,
  ifNoneMatch: undefined,
};

async function fillChangeRecord(): Promise<void> {
  while ((await runBrainFeedBackfill(db))?.complete === false);
}

async function pageOf(query: Partial<FileListingQuery> = {}) {
  const answer = await listing.list({ ...wholeBrain, ...query });
  if (answer.kind !== 'page') throw new Error('the listing answered without a page');
  return answer.page;
}

async function tokenNow(): Promise<string> {
  const { changeToken } = await pageOf();
  if (changeToken === undefined) throw new Error('the listing carried no change token');
  return changeToken;
}

const restated = (item: FileListItem) =>
  item.kind === 'symlink' || (item.kind === 'asset' && item.status !== 'complete');

const idOf = (reference: KnownFileReference) =>
  reference.kind === 'document'
    ? reference.documentId
    : reference.kind === 'asset'
      ? reference.assetId
      : reference.folderId;

const byId = (items: Iterable<FileListItem>) => [...items].sort((a, b) => (a.id < b.id ? -1 : 1));

function yUpdate(text: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, text);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

async function createPage(path: string, text = 'Text.\n'): Promise<boolean> {
  const created = await registry.createSeeded(storedDocumentPath(path), attribution, yUpdate(text));
  return created.ok;
}

async function edit(path: DocumentPath, text: string, mirrored: boolean): Promise<boolean> {
  const lineage = registry.lookupForLoad(path);
  if (lineage === undefined) return false;
  const { id: docId, epoch } = lineage;
  await db.transaction((tx) =>
    appendLogUpdate(tx, {
      docId,
      epoch,
      bytes: yUpdate(text),
      principal: 'tester',
      session: 'changes-test',
      brainId,
      actorTimestamp: Date.now(),
      summary: null,
    }),
  );
  if (!mirrored) return true;
  const { rows } = await db.query<{ seq: number }>(
    'SELECT head_seq AS seq FROM doc_log_state WHERE doc_id = ?',
    [docId],
  );
  return writeHeadMirrorRow(db, { docId, epoch, seq: Number(rows[0]?.seq), mdText: text });
}

function assetFile(content: string) {
  return {
    ext: 'png',
    sha256: content.repeat(64).slice(0, 64),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'changes-test',
    now: new Date(),
  };
}

async function ageFolderChanges(): Promise<void> {
  await db.query('UPDATE directory_revisions SET updated_at = updated_at - 3600000');
}

async function startUpload(
  filename: string,
  folder = '',
  startedAt = Date.now(),
): Promise<string | undefined> {
  const uploadId = randomUUID();
  const reserved = await registry.reserveUpload({
    assertCurrent() {},
    uploadId,
    now: startedAt,
    expiresAt: startedAt + 60_000,
    hardExpiresAt: startedAt + 600_000,
    declaredSize: 7,
    declaredContentType: 'application/octet-stream',
    declaredExt: 'mp4',
    mode: 'single',
    partSize: 7,
    partCount: 1,
    uploadedBy: 'tester',
    uploadedVia: undefined,
    idempotencyKey: undefined,
    requestHash: randomUUID(),
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target: { kind: 'create', assetId: randomUUID(), folder, filename, sha256Claim: undefined },
  });
  return reserved.kind === 'created' ? uploadId : undefined;
}

function randomFrom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

test.for([1, 2, 3, 4, 5, 6])(
  'the listing kept from changes equals a complete new one after any run of changes (seed %i)',
  async (seed) => {
    const random = randomFrom(seed);
    let made = 0;
    let items: readonly FileListItem[] = [];
    const pick = <Kind extends FileListItem['kind']>(kind: Kind) => {
      const found = items.filter(
        (item): item is Extract<FileListItem, { kind: Kind }> =>
          item.kind === kind && !(item.kind === 'asset' && item.status !== 'complete'),
      );
      return found[random(found.length)];
    };
    const anyFolder = () => (random(3) === 0 ? '' : (pick('folder')?.path ?? ''));
    const inFolder = (name: string) => {
      const folder = anyFolder();
      return folder === '' ? name : `${folder}/${name}`;
    };
    const fresh = (prefix: string) => {
      made += 1;
      return `${prefix}-${made}`;
    };
    const steps: Record<string, () => Promise<boolean>> = {
      'create a page': () => createPage(inFolder(`${fresh('page')}.md`), `# Title ${made}\n`),
      'create a page in new folders': () =>
        createPage(inFolder(`${fresh('deep')}/${fresh('er')}/page.md`)),
      'create a folder': async () =>
        (await registry.createFolder({ path: inFolder(fresh('folder')), attribution })).ok,
      'edit a page': async () => {
        const page = pick('document');
        return (
          page !== undefined &&
          edit(storedDocumentPath(page.path), `# Edited ${fresh('title')}\n`, random(2) === 0)
        );
      },
      'rename or move a page': async () => {
        const page = pick('document');
        const to = storedDocumentPath(
          inFolder(`${fresh('moved')}.${random(3) === 0 ? 'txt' : 'md'}`),
        );
        return (
          page !== undefined &&
          (
            await registry.rename({
              scope: 'doc',
              from: storedDocumentPath(page.path),
              to,
              attribution,
            })
          ).ok
        );
      },
      'rename or move a folder': async () => {
        const folder = pick('folder');
        const to = inFolder(fresh('moved-folder'));
        return (
          folder !== undefined &&
          !`${to}/`.startsWith(`${folder.path}/`) &&
          (await registry.rename({ scope: 'subtree', from: folder.path, to, attribution })).ok
        );
      },
      'delete a page': async () => {
        const page = pick('document');
        return (
          page !== undefined &&
          (
            await registry.delete({
              scope: 'doc',
              path: storedDocumentPath(page.path),
              attribution,
            })
          ).ok
        );
      },
      'delete a folder': async () => {
        const folder = pick('folder');
        return (
          folder !== undefined &&
          (await registry.delete({ scope: 'subtree', path: folder.path, attribution })).ok
        );
      },
      'restore from the trash': async () => {
        const trash = await registry.listTrash();
        const entry = trash[random(trash.length)];
        return (
          entry !== undefined &&
          (await registry.restoreTrashEntry({ entryId: entry.id, attribution })).ok
        );
      },
      'make a page executable': async () => {
        const page = pick('document');
        return (
          page !== undefined &&
          (
            await registry.setExecutable({
              name: storedDocumentPath(page.path),
              executable: !page.executable,
              boundFolder: boundFolderIdentityForTest(),
            })
          ).ok
        );
      },
      'create an asset': async () =>
        (
          await registry.createAsset({
            folder: anyFolder(),
            filename: `${fresh('image')}.png`,
            ...assetFile('ab'),
          })
        ).ok,
      'move an asset': async () => {
        const asset = pick('asset');
        return (
          asset !== undefined &&
          (
            await registry.renameAssetRecord({
              fromPath: asset.path,
              toPath: inFolder(`${fresh('moved-image')}.png`),
              attribution,
            })
          ).ok
        );
      },
      'delete an asset': async () => {
        const asset = pick('asset');
        return (
          asset !== undefined &&
          (await registry.deleteAssetRecord({ path: asset.path, attribution })).ok
        );
      },
      'link to a page': async () => {
        const page = pick('document');
        return (
          page !== undefined &&
          (
            await registry.createSymlink({
              path: `${fresh('link')}.md`,
              target: page.path,
              attribution,
            })
          ).ok
        );
      },
      'remove a link': async () => {
        const link = pick('symlink');
        return (
          link !== undefined && (await registry.removeSymlink({ path: link.path, attribution })).ok
        );
      },
      'start an upload': async () => {
        const path = inFolder(`${fresh('clip')}.mp4`);
        const slash = path.lastIndexOf('/');
        const startedAt = Date.now() - random(2) * 60 * 60 * 1000;
        const uploadId = await startUpload(
          path.slice(slash + 1),
          path.slice(0, Math.max(0, slash)),
          startedAt,
        );
        if (uploadId !== undefined) running.push({ uploadId, startedAt });
        return uploadId !== undefined;
      },
      'let an upload run out': async () => {
        const [upload] = running.splice(random(running.length), 1);
        return (
          upload !== undefined &&
          (await registry.settleUploadExpiry(upload.uploadId, upload.startedAt + 120_000)).kind ===
            'moved'
        );
      },
      'delete an unfinished upload': async () => {
        const upload = items.find((item) => item.kind === 'asset' && item.status === 'incomplete');
        return (
          upload !== undefined &&
          (await registry.deleteAssetRecord({ path: upload.path, attribution })).ok
        );
      },
    };
    const running: { readonly uploadId: string; readonly startedAt: number }[] = [];
    const names = Object.keys(steps);
    const done = new Set<string>();
    const act = async () => {
      const name = names[random(names.length)] ?? '';
      if (!(await steps[name]?.())) return undefined;
      done.add(name);
      return name;
    };
    const windows: { known: Map<string, FileListItem>; token: string }[] = [
      { known: new Map(), token: await tokenNow() },
    ];
    for (let round = 0; round < 120; round += 1) {
      await ageFolderChanges();
      const ran: (string | undefined)[] = [];
      for (let step = random(5); step >= 0; step -= 1) {
        ran.push(await act());
        items = (await pageOf()).items;
      }
      beforePositionRead = async () => ran.push('while a new window lists', await act());
      const opened = await pageOf();
      if (opened.changeToken === undefined) throw new Error('the listing carried no token');
      items = (await pageOf()).items;
      for (const window of windows) {
        const changes = await pageOf({ changeToken: window.token });
        if (changes.changes === undefined || changes.changeToken === undefined)
          throw new Error('the changes came without what is gone or without a token');
        for (const [id, item] of window.known) if (restated(item)) window.known.delete(id);
        for (const gone of changes.changes.removed) window.known.delete(idOf(gone));
        for (const item of changes.items) window.known.set(item.id, item);
        window.token = changes.changeToken;
        expect(byId(window.known.values()), `round ${round}: ${ran.join(', ')}`).toEqual(
          byId(items),
        );
      }
      windows.splice(1, 1, {
        known: new Map(opened.items.map((item) => [item.id, item])),
        token: opened.changeToken,
      });
    }
    expect(names.filter((name) => !done.has(name))).toEqual([]);
  },
);

describe('a token is refused, so that the caller lists everything again,', () => {
  const expectRefused = async (changeToken: string, limit = wholeBrain.limit) =>
    expect(pageOf({ changeToken, limit })).rejects.toThrow(ListingChangedError);

  beforeEach(async () => {
    await createPage('first.md');
    await createPage('second.md');
  });

  test('once the record of a deleted entry it did not cover was cleaned up', async () => {
    const token = await tokenNow();
    await registry.delete({ scope: 'doc', path: storedDocumentPath('first.md'), attribution });
    await db.query('UPDATE brain_feed_state SET prune_floor = head_pos');
    await expectRefused(token);
  });

  test('once the brain was replaced by an import, even when it is changed as often as before', async () => {
    const token = await tokenNow();
    await db.transaction(pauseBrainFeedStamping);
    await createPage('imported.md');
    await db.transaction(resumeBrainFeedAfterReset);
    for (let page = 0; page < 5; page += 1) await createPage(`later-${page}.md`);
    expect(await pageOf()).not.toHaveProperty('changeToken');
    await fillChangeRecord();
    await expectRefused(token);
    await createPage('after-the-import.md');
    const { items } = await pageOf({ changeToken: await tokenNow(), limit: 1 });
    expect(items).toEqual([]);
  });

  test('while an import is running, when no new token is sent either', async () => {
    const token = await tokenNow();
    await db.transaction(pauseBrainFeedStamping);
    await createPage('imported.md');
    await expectRefused(token);
    expect(await pageOf()).not.toHaveProperty('changeToken');
  });

  test('where changes are not recorded, which also sends no token', async () => {
    const token = await tokenNow();
    await db.transaction(disableBrainFeed);
    await createPage('third.md');
    await expectRefused(token);
    expect(await pageOf()).not.toHaveProperty('changeToken');
  });

  test('once more pages, or more in a renamed folder, changed than the page can hold', async () => {
    for (let page = 0; page < 4; page += 1) await createPage(`folder/page-${page}.md`);
    const token = await tokenNow();
    await registry.rename({ scope: 'subtree', from: 'folder', to: 'renamed', attribution });
    await expectRefused(token, 4);
    expect((await pageOf({ changeToken: token, limit: 5 })).items).toHaveLength(5);

    const later = await tokenNow();
    for (let page = 0; page < 4; page += 1) await createPage(`later-${page}.md`);
    await expectRefused(later, 3);
  });

  test('but a listing read again after half a day carries a new one, which its new ETag shows', async () => {
    const answer = () => listing.list(wholeBrain);
    const first = await answer();
    expect(await answer()).toEqual(first);
    vi.useFakeTimers({ now: Date.now() + 13 * 60 * 60 * 1000, toFake: ['Date'] });
    const later = await answer();
    if (first.kind !== 'page' || later.kind !== 'page') throw new Error('expected two pages');
    expect(later.page.items).toEqual(first.page.items);
    expect(later.etag).not.toBe(first.etag);
  });

  test('a day after the complete listing its changes were added to', async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    let token = await tokenNow();
    for (let hour = 0; hour < 23; hour += 1) {
      vi.setSystemTime(Date.now() + 60 * 60 * 1000);
      token = (await pageOf({ changeToken: token })).changeToken ?? '';
    }
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    await expectRefused(token);
  });

  test('when no server issued it', async () => {
    await expectRefused('c1.bm90IGEgdG9rZW4');
    await expectRefused('anything');
  });
});

test('a folder is listed when the unfinished upload in it is given up long after it stopped', async () => {
  await registry.createFolder({ path: 'clips', attribution });
  const anHourAgo = Date.now() - 60 * 60 * 1000;
  const uploadId = await startUpload('clip.mp4', 'clips', anHourAgo);
  if (uploadId === undefined) throw new Error('the upload did not start');
  await registry.settleUploadExpiry(uploadId, anHourAgo + 120_000);
  await ageFolderChanges();
  const token = await tokenNow();
  await registry.deleteAssetRecord({ path: 'clips/clip.mp4', attribution });

  const [listed] = (await pageOf()).items;
  expect(listed).toMatchObject({ path: 'clips', hasChildren: false });
  expect((await pageOf({ changeToken: token })).items).toEqual([listed]);
});

test('a page is listed when its title is derived anew without an edit', async () => {
  await createPage('page.md');
  const path = storedDocumentPath('page.md');
  await edit(path, '# Title\n', true);
  await db.query("UPDATE doc_md_heads SET page_title = 'By an older rule'");
  const token = await tokenNow();
  while (!(await runLinkTablesBackfill(db)).settled);

  expect((await pageOf({ changeToken: token })).items).toMatchObject([{ path, title: 'Title' }]);
});

test('a change made while a complete listing waits to read its position is in the listing or in its next changes', async () => {
  await createPage('first.md');
  await createPage('second.md');
  await pageOf();
  await edit(storedDocumentPath('first.md'), '# Moves the revision, not the tree\n', false);
  beforePositionRead = () =>
    registry.delete({ scope: 'doc', path: storedDocumentPath('second.md'), attribution });

  const { items, changeToken } = await pageOf();
  const kept = new Map(items.map((item) => [item.id, item]));
  const changes = await pageOf({ changeToken });
  for (const gone of changes.changes?.removed ?? []) kept.delete(idOf(gone));
  expect([...kept.values()].map((item) => item.path)).toEqual(['first.md']);
});

test('changed entries are looked up one by one, never by reading every entry of the brain', async () => {
  const token = await tokenNow();
  await createPage('new-folder/page.md');
  statements = [];
  await pageOf({ changeToken: token });

  const plans = [];
  for (const statement of statements.filter((text) => /^\s*(SELECT|WITH)\b/.test(text))) {
    const { rows } = await db.query<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${statement}`,
      Array.from(statement.matchAll(/\?/g), () => '[]'),
    );
    plans.push(...rows.map((row) => row.detail));
  }
  expect(plans).toEqual(expect.arrayContaining([expect.stringContaining('(doc_id=?)')]));
  expect(
    plans.filter((plan) => /SCAN (docs|folders|assets|c|n)\b|\(brain_id=\?\)/.test(plan)),
  ).toEqual([]);
});

test('a token and the ETag it came with answer that nothing changed, an older token never does', async () => {
  const listed = async () => {
    const answer = await listing.list(wholeBrain);
    if (answer.kind !== 'page') throw new Error('expected a page');
    return { changeToken: answer.page.changeToken, ifNoneMatch: answer.etag };
  };
  await createPage('page.md');
  const before = await listed();
  expect(await listing.list({ ...wholeBrain, ...before })).toEqual({
    kind: 'unchanged',
    etag: before.ifNoneMatch,
  });
  await createPage('next.md');
  const { ifNoneMatch } = await listed();
  for (const asked of [before, { ...before, ifNoneMatch }])
    expect(await listing.list({ ...wholeBrain, ...asked })).toMatchObject({
      page: { items: [{ path: 'next.md' }] },
    });
});

test('one new folder fits the smallest page', async () => {
  const token = await tokenNow();
  await registry.createFolder({ path: 'folder', attribution });
  expect((await pageOf({ changeToken: token, limit: 1 })).items).toHaveLength(1);
  expect((await pageOf({ changeToken: await tokenNow(), limit: 1 })).items).toHaveLength(1);
});

test('a later page is refused when an entry went while the evicted listing was read again', async () => {
  for (const name of ['a', 'b', 'c', 'd']) await createPage(`${name}.md`);
  const folders = Array.from({ length: 9 }, (_, index) => `folder-${index}`);
  for (const path of folders) await registry.createFolder({ path, attribution });
  const first = await pageOf({ limit: 2 });
  for (const path of folders) await pageOf({ folder: { path } });
  const read = vi.fn(() =>
    registry.delete({ scope: 'doc', path: storedDocumentPath('a.md'), attribution }),
  );
  beforeTreeRead = read;
  await expect(pageOf({ limit: 2, cursor: first.nextCursor ?? undefined })).rejects.toThrow(
    ListingChangedError,
  );
  expect(read).toHaveBeenCalledOnce();
});

test('changes come in the order of the complete listing', async () => {
  const token = await tokenNow();
  for (const name of ['z/file10.md', 'b.md', 'a/file2.md', 'Alpha.md']) await createPage(name);
  const complete = (await pageOf()).items.map((item) => item.path);
  expect((await pageOf({ changeToken: token })).items.map((item) => item.path)).toEqual(complete);
});

test('nothing changed: the answer is empty and its token still works', async () => {
  await createPage('page.md');
  const { changeToken, ...nothing } = await pageOf({ changeToken: await tokenNow() });
  expect(nothing).toEqual({
    items: [],
    changes: { removed: [] },
    nextCursor: null,
    folderRevision: null,
  });
  await createPage('next.md');
  const next = await pageOf({ changeToken: changeToken });
  expect(next.items.map((item) => item.path)).toEqual(['next.md']);
});

test.for<Partial<FileListingQuery>>([
  { recursive: false },
  { folder: { path: 'folder' } },
  { kinds: ['document'] },
  { includeTotalCount: true },
  { includeDownloadLink: true },
  { sortBy: 'updatedAt' },
  { sortOrder: 'desc' },
  { group: 'folders' },
  { nameOrder: 'upper' },
])('changes come only for the whole brain, not with %j', async (query) => {
  await registry.createFolder({ path: 'folder', attribution });
  await expect(pageOf({ ...query, changeToken: await tokenNow() })).rejects.toThrow(
    ChangesUnavailableError,
  );
});
