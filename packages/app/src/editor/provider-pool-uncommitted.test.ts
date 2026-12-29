import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  createTestServer,
  pollUntil,
  seedPoolServerInstanceId,
} from '../../tests/integration/test-harness';
import { ProviderPool } from './provider-pool.test-helper';

const DUMMY_WS = 'ws://localhost:1/collab';

let pool: ProviderPool | undefined;

afterEach(() => {
  pool?.dispose();
  pool = undefined;
});

function openSyncedPage(documentPath: string) {
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an active entry');
  entry.hasSynced = true;
  return { pool, entry };
}

test('an edit the database has not confirmed is uncommitted', () => {
  const documentPath = `uncommitted-${randomUUID()}`;
  const { pool, entry } = openSyncedPage(documentPath);
  entry.provider.document.getText('source').insert(0, 'draft');
  expect(entry.provider.unsyncedChanges).toBeGreaterThan(0);
  expect(pool.documentPathsUncommitted()).toEqual([documentPath]);
});

test('an edit the database confirmed is not uncommitted while the folder copy is still being written', () => {
  const documentPath = `folder-pending-${randomUUID()}`;
  const { pool, entry } = openSyncedPage(documentPath);
  const beforeEdit = Y.encodeStateVector(entry.provider.document);
  pool.observeDiskAck(documentPath, beforeEdit);
  entry.provider.document.getText('source').insert(0, 'draft');
  while (entry.provider.unsyncedChanges > 0) entry.provider.decrementUnsyncedChanges();

  expect(pool.documentPathsWithPendingEdits()).toEqual([documentPath]);
  expect(pool.documentPathsUncommitted()).toEqual([]);
});

test("a save report that overtakes another window's edit never makes the page look unsaved", () => {
  const documentPath = `report-first-${randomUUID()}`;
  const { pool, entry } = openSyncedPage(documentPath);
  const { document } = entry.provider;
  const elsewhere = new Y.Doc();
  elsewhere.getText('source').insert(0, 'typed in another window');

  pool.observeDiskAck(documentPath, Y.encodeStateVector(elsewhere));
  expect(pool.documentPathsWithPendingEdits()).toEqual([]);

  Y.applyUpdate(document, Y.encodeStateAsUpdate(elsewhere), entry.provider);
  expect(document.getText('source').toString()).toBe('typed in another window');
  expect(pool.documentPathsWithPendingEdits()).toEqual([]);

  document.getText('source').insert(0, 'typed here, ');
  expect(pool.documentPathsWithPendingEdits()).toEqual([documentPath]);
});

test('a page with nothing unsent is not uncommitted', () => {
  const documentPath = `clean-${randomUUID()}`;
  const { pool } = openSyncedPage(documentPath);
  expect(pool.documentPathsUncommitted()).toEqual([]);
});

test('a page nobody typed in is neither uncommitted nor unsaved work while its first sync request waits for an answer', () => {
  const documentPath = `waiting-${randomUUID()}`;
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an active entry');
  entry.provider.forceSync();
  expect(entry.provider.unsyncedChanges).toBe(1);
  expect(pool.documentPathsUncommitted()).toEqual([]);
  expect(pool.hasUnsavedWork()).toBe(false);
  expect(pool.unsavedWorkReport()).toEqual({ sources: [], documentPaths: [] });

  entry.provider.document.getText('source').insert(0, 'draft');
  expect(pool.documentPathsUncommitted()).toEqual([documentPath]);
  expect(pool.hasUnsavedWork()).toBe(true);
  expect(pool.unsavedWorkReport()).toMatchObject({ documentPaths: [documentPath] });
});

test('the server confirming an edit reports the page as committed, and a folder write acknowledgement or a later sync request does not change that', async () => {
  const server = await createTestServer();
  try {
    const live = new ProviderPool(3, `${server.wsUrl}/collab`);
    pool = live;
    await seedPoolServerInstanceId(server, live);
    const documentPath = `committed-${randomUUID()}.md`;
    live.open(documentPath);
    live.setActive(documentPath);
    await pollUntil(() => live.getActive()?.provider.isSynced === true, 10_000, 50);
    const committed: string[] = [];
    live.addCommitListener((name) => committed.push(name));
    const provider = live.getActive()?.provider;
    if (provider === undefined) throw new Error('expected an open page');

    live.observeDiskAck(documentPath, Y.encodeStateVector(provider.document));
    expect(committed).toEqual([]);

    provider.document.getText('source').insert(0, 'confirmed text');
    await pollUntil(() => committed.includes(documentPath), 10_000, 50);
    await pollUntil(() => provider.unsyncedChanges === 0, 10_000, 50);
    expect(live.documentPathsUncommitted()).toEqual([]);

    provider.forceSync();
    expect(provider.unsyncedChanges).toBe(1);
    expect(live.documentPathsUncommitted()).toEqual([]);

    const metadata = provider.document.getMap('metadata');
    for (const edit of [() => metadata.set('owner', 'me'), () => metadata.delete('owner')]) {
      await pollUntil(() => provider.unsyncedChanges === 0, 10_000, 50);
      edit();
      expect(live.documentPathsUncommitted()).toEqual([documentPath]);
      provider.forceSync();
      expect(live.documentPathsUncommitted()).toEqual([documentPath]);
    }
  } finally {
    pool?.dispose();
    pool = undefined;
    await server.cleanup();
  }
});
