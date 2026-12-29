import {
  type CloudAccountRef,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
  type ScopedStorageScope,
  storageName,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  deleteStoredDatabase,
  openExistingStoredDatabase,
  openStoredDatabase,
  storedDatabaseExists,
  storedDatabaseName,
  storedDatabasesWithBase,
  storedDocumentCopy,
} from './indexed-db';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.example'));
const CLOUD_BRAIN_ID = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const LOCAL_BRAIN_ID = issued(parseDeviceBrainId('11111111-2222-4333-8444-555555555555'));

function cloudBrain(account: CloudAccountRef): ScopedStorageScope {
  return { per: 'brain', brain: { host: 'cloud', account, brainId: CLOUD_BRAIN_ID } };
}

const SHOWN = cloudBrain({ server: SERVER, accountId: 'usr_1' });
const LONGER_ID = cloudBrain({ server: SERVER, accountId: 'usr_12' });
const LOCAL: ScopedStorageScope = {
  per: 'brain',
  brain: { host: 'device', brainId: LOCAL_BRAIN_ID },
};

function settled(request: IDBOpenDBRequest): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result ?? undefined);
    request.onerror = () => reject(request.error);
  });
}

async function created(base: string, scope: ScopedStorageScope, tail: readonly string[] = []) {
  const name = issued(storedDatabaseName(base, scope, tail));
  (await settled(openStoredDatabase(name, 1)))?.close();
  return name;
}

afterEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  for (const { name } of await indexedDB.databases())
    if (name !== undefined) await settled(indexedDB.deleteDatabase(name));
});

describe('a database kept through the accessor', () => {
  test("is named under its scope with its tail, so a local brain's copy names its brain", async () => {
    const doc = new Y.Doc();
    doc.getText('source').insert(0, 'kept');
    const copy = storedDocumentCopy(
      issued(storedDatabaseName('ydoc-v1', LOCAL, ['main', 'instance-1', 'notes/plan'])),
      doc,
    );
    await copy.whenSynced;
    await copy.destroy();

    expect((await indexedDB.databases()).map(({ name }) => name)).toEqual([
      'ok@local/11111111-2222-4333-8444-555555555555:ydoc-v1:main:instance-1:notes%2Fplan',
    ]);
  });

  test('is listed with its tail under its scope only, never under an account whose id begins the same', async () => {
    await created('ydoc-v1', SHOWN, ['main', 'notes/plan']);
    await created('ydoc-v1', SHOWN, ['main', 'guides/setup']);
    await created('ydoc-v1', LONGER_ID, ['main', 'notes/plan']);
    await created('replay-outbox-v1', SHOWN, ['main', 'notes/plan']);

    const listed = (await storedDatabasesWithBase('ydoc-v1', SHOWN)).map(({ tail }) => tail);

    expect(listed).toEqual(
      expect.arrayContaining([
        ['main', 'notes/plan'],
        ['main', 'guides/setup'],
      ]),
    );
    expect(listed).toHaveLength(2);
  });

  test('exists once opened and is gone once deleted', async () => {
    const name = await created('recovered-edits-v2', SHOWN);

    expect(await storedDatabaseExists(name)).toBe(true);
    await settled(deleteStoredDatabase(name));
    expect(await storedDatabaseExists(name)).toBe(false);
  });

  test('is not created by opening it as an existing one, though the listing still names it', async () => {
    const name = issued(storedDatabaseName('ydoc-v1', SHOWN, ['main', 'notes/plan']));
    const listing = vi.spyOn(indexedDB, 'databases');
    onTestFinished(() => listing.mockRestore());
    listing.mockResolvedValueOnce([{ name, version: 1 }]);

    expect(await openExistingStoredDatabase(name)).toBeNull();
    expect(await storedDatabaseExists(name)).toBe(false);
  });
});

test.each([LOCAL, SHOWN])(
  'a confirmed deletion removes only scoped cache entries and keeps recoverable work for $brain.host',
  async (scope) => {
    const { clearBrainBrowserStorage } = await import('./clear-brain');
    if (scope.per !== 'brain' || !scope.brain) throw new Error('Expected a brain');
    const sibling = scope.brain.host === 'cloud' ? LONGER_ID : SHOWN;
    const disposable = [
      'editor-tabs-v3',
      'omnibar-recents-v1',
      'dock-arrangement-v1',
      'capacity-warning-dismissed-v1',
      'rebuilt-brain-notice-dismissed-v1',
      'set-aside-brain-notice-dismissed-v1',
      'earlier-brains-notice-dismissed-v1',
      'legacy-conflict-notice-dismissed-v1',
      'device-brain-settings',
      'acp-agent-commands-v1',
      'cache-v1',
    ];
    const cloud = [
      'cloud-folder-dismissed-incidents-v1',
      'cloud-folder-first-sync-v1',
      'offline-bootstrap-v1',
      'cancelled-imports-v1',
    ];
    const session = ['editor-tabs-v3', 'ok-add-to-cloud-resume-v1', 'narrow-workspace-v1'];
    const protectedBases = [
      'doc-lineage-epochs-v1',
      'recovered-edits-v2',
      'replay-outbox-v1',
      'pending-draft-moves-v1',
      'pending-draft-change-v1',
      'pending-documents-v1',
      'saved-pending-markers-v1',
      'ask-ai-draft-v2',
      'agent-chat-drafts-v1',
      'agent-chat-draft-files-v1',
      'agent-chat-drafts-evicted-v1',
      'offline-assets-v1',
      'ok-local-diagnostics-v1',
      'future-cache',
    ];
    const item = (base: string, owner: ScopedStorageScope = scope) =>
      issued(storageName(`${base}:file`, owner));
    for (const base of [...disposable, ...cloud, ...session, ...protectedBases]) {
      localStorage.setItem(item(base), 'saved');
      sessionStorage.setItem(item(base), 'saved');
      localStorage.setItem(item(base, sibling), 'saved');
    }
    const ydoc = issued(storedDatabaseName('ydoc-v1', scope, ['unsent.md']));
    const original = new Y.Doc();
    const writer = storedDocumentCopy(ydoc, original);
    await writer.whenSynced;
    original.getText('source').insert(0, 'unsent work');
    await writer.destroy();
    original.destroy();
    const caches = ['offline-listing-v1', 'comment-agent-launches-v1'];
    const removed = await Promise.all(caches.map((base) => created(base, scope)));
    const kept = await Promise.all([
      ...caches.map((base) => created(base, sibling)),
      ...protectedBases.map((base) => created(base, scope)),
    ]);
    await clearBrainBrowserStorage(scope.brain);
    for (const base of [...disposable, ...cloud, ...session, ...protectedBases]) {
      const cleared =
        disposable.includes(base) || (scope.brain.host === 'cloud' && cloud.includes(base));
      expect(localStorage.getItem(item(base)), base).toBe(cleared ? null : 'saved');
      expect(sessionStorage.getItem(item(base)), base).toBe(
        session.includes(base) ? null : 'saved',
      );
      expect(localStorage.getItem(item(base, sibling))).toBe('saved');
    }
    for (const name of removed) expect(await storedDatabaseExists(name)).toBe(false);
    for (const name of [...kept, ydoc]) expect(await storedDatabaseExists(name)).toBe(true);
    const restored = new Y.Doc();
    const reader = storedDocumentCopy(ydoc, restored);
    await reader.whenSynced;
    expect(restored.getText('source').toString()).toBe('unsent work');
    await reader.destroy();
    restored.destroy();
  },
);
