import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseHocuspocusAuthToken } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { switchBrainScope } from '../lib/brain-scope';
import {
  initialSyncStatus,
  type SyncDotModel,
  type SyncDotStatus,
  type SyncFacts,
  stepSyncStatus,
} from '../lib/sync-status';
import type { ClientPersistenceProvider, FullStateFlush } from './client-persistence';
import { receiveNamedPageDraft } from './named-page-draft';
import { ProviderPool, type ResumedHeldPage } from './provider-pool.test-helper';
import {
  type RecoveredEdit,
  type RecoveryScope,
  readRecoveredEdits,
  removeRecoveredEdit,
  saveRecoveredEdit,
} from './recovered-edits';
import { currentRecoveryFailure, editsBeingKeptSettled } from './recovery-failure';
import { cloudBrainScope, localBrainScope } from './stored-names.test-helper';

const copyWrites = vi.hoisted(() => ({
  held: false as boolean | string,
  waiting: [] as Array<() => void>,
  failingSaves: 0,
  failingRemovals: 0,
  removalsHeld: false,
  removalsWaiting: [] as Array<() => void>,
  failsRemoval: null as null | (() => boolean),
}));
const offered = vi.hoisted(() => ({ copies: [] as Array<{ documentPath: string; id: string }> }));

vi.mock('./recovered-edits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./recovered-edits')>();
  return {
    ...actual,
    saveRecoveredEdit: async (...args: Parameters<typeof actual.saveRecoveredEdit>) => {
      const { held } = copyWrites;
      if ((held === true || held === args[1].documentPath) && args[1].heldBy !== undefined)
        await new Promise<void>((resume) => copyWrites.waiting.push(resume));
      if (copyWrites.failingSaves > 0 && args[1].heldBy !== undefined) {
        copyWrites.failingSaves -= 1;
        throw new Error('copy write failed');
      }
      return actual.saveRecoveredEdit(...args);
    },
    removeRecoveredEdit: async (...args: Parameters<typeof actual.removeRecoveredEdit>) => {
      if (copyWrites.failsRemoval?.() === true) throw new Error('copy removal failed');
      if (copyWrites.failingRemovals > 0) {
        copyWrites.failingRemovals -= 1;
        throw new Error('copy removal failed');
      }
      if (copyWrites.removalsHeld)
        await new Promise<void>((resume) => copyWrites.removalsWaiting.push(resume));
      return actual.removeRecoveredEdit(...args);
    },
  };
});

vi.mock('./recovered-edits-notice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./recovered-edits-notice')>();
  return {
    ...actual,
    showRecoveredEdit: (...args: Parameters<typeof actual.showRecoveredEdit>) => {
      offered.copies.push({ documentPath: args[1].documentPath, id: args[1].id });
      actual.showRecoveredEdit(...args);
    },
  };
});

const DUMMY_WS = 'ws://localhost:1/collab';
const RECOVERY_SCOPE = { namespace: null, storageScope: localBrainScope() };
const NOW = 1_000_000;
const HEALTHY: SyncFacts = {
  brain: 'cloud',
  connection: 'synced',
  pending: [],
  unreadable: [],
  creating: [],
  created: [],
  settingUp: false,
  setupFailed: false,
  movingToCloud: false,
  keptPages: [],
  recoveryFailed: false,
  problems: [],
  account: null,
  accessPaused: false,
};

const pools = new Set<ProviderPool>();

beforeEach(async () => {
  await editsBeingKeptSettled();
  await waitUntil(
    async () => (await heldPageCopyLocks()).length === 0,
    'the pools of the test before to let go of their copies',
  );
  for (const { id } of await readRecoveredEdits(RECOVERY_SCOPE))
    await removeRecoveredEdit(RECOVERY_SCOPE, id);
});

afterEach(() => {
  copyWrites.held = false;
  copyWrites.failingSaves = 0;
  copyWrites.failingRemovals = 0;
  copyWrites.removalsHeld = false;
  copyWrites.failsRemoval = null;
  for (const resume of copyWrites.waiting.splice(0)) resume();
  for (const resume of copyWrites.removalsWaiting.splice(0)) resume();
  vi.restoreAllMocks();
  for (const pool of pools) pool.dispose();
  pools.clear();
});

function openPool(): ProviderPool {
  const pool = new ProviderPool(3, DUMMY_WS);
  pools.add(pool);
  return pool;
}

function disposePool(pool: ProviderPool): void {
  pools.delete(pool);
  pool.dispose();
}

async function waitUntil(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await wait(10);
  }
}

function typeKeystrokes(fragment: Y.XmlFragment, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const content = new Y.XmlText();
  paragraph.insert(0, [content]);
  fragment.push([paragraph]);
  for (const [index, character] of [...text].entries()) content.insert(index, character);
}

function heldDocument(pool: ProviderPool, documentPath: string): Y.Doc {
  const entry = pool.peek(documentPath);
  if (entry?.kind !== 'active') throw new Error(`${documentPath} is not open in the pool`);
  return entry.provider.document;
}

function openHeldPage(pool: ProviderPool, documentPath: string, text: string): void {
  pool.holdUntilCreated(documentPath);
  pool.open(documentPath);
  pool.setActive(documentPath);
  typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), text);
}

async function recoveryCopiesOf(
  documentPath: string,
  scope: RecoveryScope = RECOVERY_SCOPE,
): Promise<Array<Pick<RecoveredEdit, 'markdown' | 'reason'>>> {
  return (await readRecoveredEdits(scope))
    .filter((edit) => edit.documentPath === documentPath)
    .map(({ markdown, reason }) => ({ markdown, reason }));
}

async function heldCopyIds(documentPath: string): Promise<string[]> {
  return (await readRecoveredEdits(RECOVERY_SCOPE)).flatMap((edit) =>
    edit.documentPath === documentPath && edit.heldBy !== undefined ? [edit.id] : [],
  );
}

async function heldPageCopyLocks(): Promise<string[]> {
  const { held = [] } = await navigator.locks.query();
  return held.flatMap(({ name }) =>
    name?.startsWith('ok-held-page-copy:') === true ? [name] : [],
  );
}

function reported(
  warnings: { mock: { calls: unknown[][] } },
  event: string,
  documentPath: string,
): boolean {
  return warnings.mock.calls.some(
    ([line]) => String(line).includes(`"event":"${event}"`) && String(line).includes(documentPath),
  );
}

async function offeredByNextWindow(): Promise<Array<{ documentPath: string; id: string }>> {
  const marker = await saveRecoveredEdit(RECOVERY_SCOPE, {
    documentPath: `marker-${randomUUID()}`,
    branch: 'main',
    markdown: 'Marker\n',
    reason: 'merge-unavailable',
    editorKind: undefined,
  });
  offered.copies.length = 0;
  openPool();
  await waitUntil(
    () => offered.copies.some(({ id }) => id === marker.id),
    'the next window to offer the copies it read',
  );
  return [...offered.copies];
}

function dotReadingHolds(pool: ProviderPool, initial: Partial<SyncFacts>) {
  let notified = false;
  pool.addUnsyncedWorkListener(() => {
    notified = true;
  });
  const holds = (): Pick<SyncFacts, 'creating' | 'created'> => {
    const { awaiting, created } = pool.heldNewPages();
    return { creating: awaiting, created };
  };
  let facts: SyncFacts = { ...HEALTHY, ...initial, ...holds() };
  let model: SyncDotModel = initialSyncStatus(facts, NOW);
  const set = (next: Partial<SyncFacts>) => {
    facts = { ...facts, ...next };
    model = stepSyncStatus(model, { kind: 'facts', facts }, NOW);
  };
  return {
    status: (): SyncDotStatus => model.status,
    set,
    readHoldsIfNotified: () => {
      if (!notified) return;
      notified = false;
      set(holds());
    },
  };
}

function refusal(documentPath: string) {
  return {
    kind: 'create-failed',
    documentPath,
    detail: null,
    keptIn: 'window',
    attempt: 'refused',
  } as const;
}

describe('what the sync dot reads of new pages a pool holds until they are created', () => {
  test('a named draft pins the first sync to the receipt, never just its path', async () => {
    const pool = openPool();
    const path = `named-${randomUUID()}.md`;
    const id = randomUUID();
    const draft = pool.startNamedPageDraft(path);
    draft.update('Mine');
    expect(draft.open(path, id, 'Mine')).toBe(true);
    const entry = pool.peek(path);
    if (entry?.kind !== 'active') throw new Error('Expected a held editor');
    receiveNamedPageDraft(entry.provider, (text) => {
      typeKeystrokes(entry.provider.document.getXmlFragment('default'), text);
      return true;
    });
    expect(parseHocuspocusAuthToken(await entry.provider.getToken())?.expectedDocumentId).toBe(id);
    expect(pool.documentPathsAwaitingCreate()).toEqual([]);
    expect(pool.hasUnsavedWork()).toBe(true);
    expect(pool.unsavedWorkReport().sources).not.toContain('unkept-draft');
  });

  test('a held draft claims the created document ID before the provider first syncs', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    const moved = `${documentPath}-moved`;
    const documentId = randomUUID();
    openHeldPage(pool, documentPath, 'Draft');
    expect(pool.moveAwaitingCreate(documentPath, moved, () => {})).toBe(true);
    const entry = pool.peek(moved);
    if (entry?.kind !== 'active') throw new Error('Expected a held editor');
    pool.releaseCreated(moved, documentId);
    expect(entry.provider.document.getXmlFragment('default').toString()).toContain('Draft');
    expect(parseHocuspocusAuthToken(await entry.provider.getToken())?.expectedDocumentId).toBe(
      documentId,
    );
  });

  test('when the create committed without an ID, the editor text becomes a recovery copy', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Unsynced text');
    expect(pool.noteCreateRefused(documentPath, { committed: true })).toBe('abandoned');
    await expect
      .poll(() => recoveryCopiesOf(documentPath))
      .toEqual([{ markdown: 'Unsynced text\n', reason: 'created-page-not-saved' }]);
  });

  test.each([
    { page: 'nobody has written in', saved: '', unsent: '', makesWay: true },
    { page: 'with saved words', saved: 'Ideas', unsent: null, makesWay: false },
    { page: 'with unsent words', saved: '', unsent: 'Ideas', makesWay: false },
    { page: 'whose words went a moment ago', saved: 'Ideas', unsent: '', makesWay: false },
  ])(
    'an open page $page makes way for a new one of its name: $makesWay',
    ({ saved, unsent, makesWay }) => {
      const pool = openPool();
      const documentPath = `untitled-${randomUUID()}`;
      const open = pool.open(documentPath);
      if (open?.kind !== 'active') throw new Error('Expected an open page');
      emitProviderEvent(open.provider, 'synced', { state: true });
      const onServer = new Y.Doc();
      onServer.getText('source').insert(0, saved);
      Y.applyUpdate(open.provider.document, Y.encodeStateAsUpdate(onServer), open.provider);
      onServer.destroy();
      const text = open.provider.document.getText('source');
      if (unsent === '') text.delete(0, text.length);
      else if (unsent !== null) text.insert(0, unsent);

      expect(pool.holdUntilCreated(documentPath)).toBe(makesWay);

      expect(pool.entries.get(documentPath) === open).toBe(!makesWay);
      expect(pool.documentPathsAwaitingCreate()).toEqual(makesWay ? [documentPath] : []);
    },
  );

  test('offline, a page created once back online says back online', () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    const dot = dotReadingHolds(pool, { connection: 'offline' });

    pool.holdUntilCreated(documentPath);
    dot.readHoldsIfNotified();
    dot.set({ connection: 'synced' });
    pool.releaseCreated(documentPath);
    dot.readHoldsIfNotified();

    expect(dot.status()).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('offline, a page under the name of a page created earlier, refused and closed, ends with nothing saved', () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    pool.holdUntilCreated(documentPath);
    pool.releaseCreated(documentPath);
    const dot = dotReadingHolds(pool, { connection: 'offline' });

    expect(pool.holdUntilCreated(documentPath)).toBe(true);
    pool.open(documentPath);
    dot.readHoldsIfNotified();
    expect(dot.status()).toEqual({
      kind: 'offline',
      pages: [],
      creating: [documentPath],
      lastSyncedAt: null,
    });
    dot.set({ connection: 'synced', problems: [refusal(documentPath)] });
    expect(pool.noteCreateRefused(documentPath)).toBe('kept');
    pool.close(documentPath);
    dot.set({ problems: [] });
    dot.readHoldsIfNotified();

    expect(pool.documentPathsAwaitingCreate()).toEqual([]);
    expect(dot.status()).toEqual({ kind: 'hidden' });
  });

  test('offline, a page that moves to a free name and is created between two reads counts once', () => {
    const pool = openPool();
    const taken = `untitled-${randomUUID()}`;
    const free = `${taken}-2`;
    const dot = dotReadingHolds(pool, { connection: 'offline' });

    pool.holdUntilCreated(taken);
    dot.readHoldsIfNotified();
    dot.set({ connection: 'synced' });
    expect(pool.moveAwaitingCreate(taken, free, () => {})).toBe(true);
    pool.releaseCreated(free);
    dot.readHoldsIfNotified();

    expect(dot.status()).toEqual({ kind: 'back-online', pages: 1 });
  });
});

test('the server’s blank paragraph does not stay beside what was typed into a new page whose letters are confirmed before the page arrives', () => {
  const pool = openPool();
  const documentPath = `untitled-${randomUUID()}`;
  const server = new Y.Doc();
  server.getXmlFragment('default').push([new Y.XmlElement('paragraph')]);
  pool.holdUntilCreated(documentPath);
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('Expected an open page');
  const { provider } = entry;
  const fragment = provider.document.getXmlFragment('default');
  pool.releaseCreated(documentPath);

  typeKeystrokes(fragment, 'Typed at once');
  emitProviderEvent(provider, 'synced', { state: true });
  Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(server), provider);

  expect(fragment.toString()).toBe('<paragraph>Typed at once</paragraph>');
});

describe('a new page whose first view is still on screen when the page has another name', () => {
  const textOf = (doc: Y.Doc) => doc.getXmlFragment('default').toString();

  function showNewPage(pool: ProviderPool): { name: string; shown: Y.Doc } {
    const name = `untitled-${randomUUID()}`;
    pool.holdUntilCreated(name);
    pool.open(name);
    pool.setActivityPaths(new Set([name]));
    return { name, shown: heldDocument(pool, name) };
  }

  function rename(pool: ProviderPool, from: string): string {
    const to = `untitled-${randomUUID()}`;
    expect(pool.moveAwaitingCreate(from, to, () => pool.setActive(to))).toBe(true);
    return to;
  }

  function serverSendsBlankPage(pool: ProviderPool, name: string): void {
    const server = new Y.Doc();
    server.getXmlFragment('default').push([new Y.XmlElement('paragraph')]);
    const entry = pool.peek(name);
    if (entry?.kind !== 'active') throw new Error('Expected an open page');
    Y.applyUpdate(entry.provider.document, Y.encodeStateAsUpdate(server), entry.provider);
  }

  test('what is typed there first is the whole page, without the server’s blank paragraph', () => {
    const pool = openPool();
    const { name, shown } = showNewPage(pool);
    const stored = rename(pool, name);
    pool.releaseCreated(stored);

    typeKeystrokes(shown.getXmlFragment('default'), 'Typed');
    serverSendsBlankPage(pool, stored);

    expect(textOf(heldDocument(pool, stored))).toBe('<paragraph>Typed</paragraph>');
    expect(textOf(shown)).toBe('<paragraph>Typed</paragraph>');
  });

  test('that view gets the paragraph that the server sends, for the letters to go into', () => {
    const pool = openPool();
    const { name, shown } = showNewPage(pool);
    const stored = rename(pool, name);
    pool.releaseCreated(stored);

    serverSendsBlankPage(pool, stored);

    expect(textOf(shown)).toBe('<paragraph></paragraph>');
  });

  test('what is typed there is in the page also when its next name was taken too', () => {
    const pool = openPool();
    const { name, shown } = showNewPage(pool);
    const stored = rename(pool, rename(pool, name));

    typeKeystrokes(shown.getXmlFragment('default'), 'Typed');

    expect(textOf(heldDocument(pool, stored))).toBe('<paragraph>Typed</paragraph>');
  });
});

describe('the recovery copy of a new page a pool holds until it is created', () => {
  test('a Cloud update cannot reload past an unkept draft, even when no page is open', async () => {
    const pool = new ProviderPool(3, DUMMY_WS, {
      accountId: 'account',
      storageNamespace: randomUUID(),
    });
    pools.add(pool);
    const path = `named-${randomUUID()}.md`;
    const draft = pool.startNamedPageDraft(path);
    copyWrites.failingSaves = 1;
    draft.update('Keep me');
    await expect(pool.prepareForNavigation()).rejects.toThrow(
      'New file draft not kept on this device',
    );
    expect(pool.unsavedWorkReport()).toEqual({ sources: ['unkept-draft'], documentPaths: [path] });
    await pool.prepareForNavigation();
    expect(pool.hasUnsavedWork()).toBe(false);
    draft.leave();
  });

  test('closing the dialog during a failed write leaves the newest draft recoverable by Try again', async () => {
    const pool = openPool();
    const path = `named-${randomUUID()}.md`;
    const draft = pool.startNamedPageDraft(path);
    draft.update('First');
    await expect.poll(() => recoveryCopiesOf(path)).toMatchObject([{ markdown: 'First' }]);
    copyWrites.failingSaves = 2;
    draft.update('First and second');
    expect(pool.hasUnsavedWork()).toBe(true);
    draft.leave();
    await waitUntil(() => currentRecoveryFailure() !== null, 'the device refusal');
    currentRecoveryFailure()?.keepAgain?.();
    await waitUntil(() => currentRecoveryFailure()?.retryFailed === true, 'the second refusal');
    expect(pool.hasUnsavedWork()).toBe(true);
    const saved = vi.fn();
    const stop = pool.addUnsyncedWorkListener(() => {
      if (!pool.hasUnsavedWork()) saved();
    });
    currentRecoveryFailure()?.keepAgain?.();
    await waitUntil(() => currentRecoveryFailure() === null, 'Try again to write the draft');
    stop();
    expect(saved).toHaveBeenCalled();
    expect(pool.hasUnsavedWork()).toBe(false);
    expect(await recoveryCopiesOf(path)).toEqual([
      { markdown: 'First and second', reason: 'named-page-draft' },
    ]);
    expect(pool.documentPathsAwaitingCreate()).toEqual([]);
  });

  test.each(['same', 'different'])(
    'opening the %s brain during retry does not expose the superseded draft',
    async (destination) => {
      const pool = openPool();
      const path = `named-${randomUUID()}.md`;
      const draft = pool.startNamedPageDraft(path);
      draft.update('Old');
      await editsBeingKeptSettled();
      copyWrites.failingSaves = 1;
      draft.update('Latest');
      draft.leave();
      await editsBeingKeptSettled();
      copyWrites.removalsHeld = true;
      const retry = draft.retry();
      await waitUntil(
        () => copyWrites.removalsWaiting.length === 1,
        'the superseded draft removal',
      );
      expect(await heldCopyIds(path)).toHaveLength(2);
      disposePool(pool);
      switchBrainScope({ brainPath: null });
      if (destination === 'same') {
        const offers = await offeredByNextWindow();
        expect(offers.filter((copy) => copy.documentPath === path)).toEqual([]);
      } else {
        pools.add(new ProviderPool(3, DUMMY_WS, { storageScope: localBrainScope(randomUUID()) }));
      }
      copyWrites.removalsHeld = false;
      copyWrites.removalsWaiting.shift()?.();
      await retry;
      await waitUntil(
        async () => (await heldPageCopyLocks()).length === 0,
        'the retry to release its lock',
      );
      expect(await recoveryCopiesOf(path)).toEqual([
        { markdown: 'Latest', reason: 'named-page-draft' },
      ]);
      const ids = offered.copies
        .filter((copy) => copy.documentPath === path)
        .map((copy) => copy.id);
      expect(ids).toEqual(destination === 'same' ? await heldCopyIds(path) : []);
    },
  );

  test('a copy that fails to be kept after its page was created leaves no recovery failure', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Hidden as it landed');
    const warnings = vi.spyOn(console, 'warn');
    copyWrites.held = true;
    copyWrites.failingSaves = 1;

    pool.flushOnHide();
    await waitUntil(() => copyWrites.waiting.length === 1, 'the copy write to start');
    pool.releaseCreated(documentPath);
    copyWrites.held = false;
    copyWrites.waiting.pop()?.();
    await waitUntil(
      () => reported(warnings, 'ok-pool-held-page-copy-failed', documentPath),
      'the copy write to fail',
    );

    expect(currentRecoveryFailure()).toBeNull();
  });

  test("Try again after a new page moved keeps the page's newest text under its new name", async () => {
    const pool = openPool();
    const taken = `untitled-${randomUUID()}`;
    const free = `${taken}-2`;
    openHeldPage(pool, taken, 'Moved after a failure');
    await waitUntil(
      async () => (await heldCopyIds(taken)).length === 1,
      'the copy written as the text was typed',
    );
    const warnings = vi.spyOn(console, 'warn');
    copyWrites.failingSaves = 1;
    pool.flushOnHide();
    await waitUntil(
      () =>
        reported(warnings, 'ok-pool-held-page-copy-failed', taken) &&
        currentRecoveryFailure() !== null,
      'the failed copy to be reported',
    );

    expect(pool.moveAwaitingCreate(taken, free, () => {})).toBe(true);
    typeKeystrokes(heldDocument(pool, free).getXmlFragment('default'), 'Newer');
    currentRecoveryFailure()?.keepAgain?.();
    await waitUntil(() => currentRecoveryFailure() === null, 'Try again to keep the copy');

    expect(await recoveryCopiesOf(free)).toEqual([
      { markdown: 'Moved after a failure\n\nNewer\n', reason: 'page-not-created' },
    ]);
    expect(await recoveryCopiesOf(taken)).toEqual([]);
    pool.releaseCreated(free);
    expect(await recoveryCopiesOf(free)).toEqual([
      { markdown: 'Moved after a failure\n\nNewer\n', reason: 'page-not-created' },
    ]);
    expect(await heldPageCopyLocks()).toHaveLength(1);
  });

  test.each([
    { action: 'move', create: 'sending', keepsKey: false },
    { action: 'new retry', create: 'sending', keepsKey: false },
    { action: 'resumed retry', create: 'sending', keepsKey: true },
    { action: 'answered retry', create: 'answered', keepsKey: true },
  ] as const)(
    'the copy on the device tells before a request after a $action whether it was answered and which key it repeats',
    async ({ action, create, keepsKey }) => {
      const pool = openPool();
      const original = `untitled-${randomUUID()}`;
      const path = action === 'move' ? `${original}-2` : original;
      openHeldPage(pool, original, 'Still here');
      const key = randomUUID();
      const sentAt = Date.now() - 60_000;
      vi.setSystemTime(sentAt);
      const noted = pool.noteCreateKey(original, key);
      vi.useRealTimers();
      await noted;
      if (action === 'move') {
        pool.moveAwaitingCreate(original, path, () => pool.setActive(path));
      } else {
        pool.noteCreateRefused(original);
        pool.beginCreateRetry(
          original,
          action === 'new retry' ? 'new' : action === 'resumed retry' ? 'resumed' : 'answered',
        );
      }
      await pool.prepareForNavigation();

      expect(await readRecoveredEdits(RECOVERY_SCOPE)).toContainEqual(
        expect.objectContaining({
          documentPath: path,
          markdown: 'Still here\n',
          resume: {
            create,
            idempotencyKey: keepsKey ? key : null,
            keyFirstSentAt: keepsKey ? sentAt : null,
          },
        }),
      );
    },
  );

  test('a create key whose copy fails to be written is reported and not counted as kept, and the next send writes it again', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Key first');
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 1,
      'the copy written as the text was typed',
    );
    const key = randomUUID();
    copyWrites.failingSaves = 1;

    await pool.noteCreateKey(documentPath, key);
    expect(currentRecoveryFailure()).not.toBeNull();

    await pool.noteCreateKey(documentPath, key);
    expect(
      (await readRecoveredEdits(RECOVERY_SCOPE)).find((edit) => edit.documentPath === documentPath)
        ?.resume?.idempotencyKey,
    ).toBe(key);
    expect(currentRecoveryFailure()).toBeNull();
  });

  test("a created page's copy stays until the page's own copy on this device has stored its text, then goes", async () => {
    const heldFlushes: Array<() => void> = [];
    const pageCopy: ClientPersistenceProvider = {
      whenSynced: Promise.resolve('loaded' as const),
      synced: true,
      destroy: async () => {},
      clearData: async () => {},
      storeUpdate: async () => {},
      flushFullState: () =>
        new Promise<FullStateFlush>((stored) => {
          heldFlushes.push(() => stored('loaded-into-document'));
        }),
    };
    const pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: () => pageCopy,
      peekStoredLineageEpoch: async () => null,
    });
    pools.add(pool);
    onTestFinished(() => {
      for (const stored of heldFlushes.splice(0)) stored();
    });
    pool.setExpectedServerInstanceId('server-instance');
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Stored on this device');
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 1,
      'the copy written as the text was typed',
    );

    pool.releaseCreated(documentPath);
    await waitUntil(
      () => heldFlushes.length === 1,
      "the page's own copy on this device to start storing its text",
    );
    expect(await heldCopyIds(documentPath)).toHaveLength(1);

    heldFlushes.shift()?.();
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 0,
      "the copy to go once the page's own copy has stored the text",
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([]);
  });

  test("a created page's copy stays when its own copy on this device fails to store the text", async () => {
    let flushes = 0;
    const failedFlush = Promise.withResolvers<void>();
    const pageCopy: ClientPersistenceProvider = {
      whenSynced: Promise.resolve('loaded' as const),
      synced: true,
      destroy: async () => {},
      clearData: async () => {},
      storeUpdate: async () => {},
      flushFullState: () => {
        flushes += 1;
        if (flushes > 1) return Promise.resolve('loaded-into-document' as const);
        const failed = Promise.reject(new Error('flushFullState transaction aborted'));
        failed.catch(() => failedFlush.resolve());
        return failed;
      },
    };
    const pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: () => pageCopy,
      peekStoredLineageEpoch: async () => null,
    });
    pools.add(pool);
    pool.setExpectedServerInstanceId('server-instance');
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Kept on failure');
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 1,
      'the copy written as the text was typed',
    );

    pool.releaseCreated(documentPath);
    await failedFlush.promise;
    await wait(0);
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Still kept');

    await waitUntil(
      async () =>
        (await recoveryCopiesOf(documentPath)).some(
          ({ markdown }) => markdown === 'Kept on failure\n\nStill kept\n',
        ),
      'the copy to keep taking the text typed after the failed store',
    );
    expect(await heldCopyIds(documentPath)).toHaveLength(1);
  });

  test('undoing the last paragraph while the earlier copy is being removed keeps the final text on disposal', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Kept');
    await pool.noteCreateKey(documentPath, randomUUID());
    pool.releaseCreated(documentPath);
    const fragment = heldDocument(pool, documentPath).getXmlFragment('default');
    copyWrites.removalsHeld = true;
    typeKeystrokes(fragment, 'Removed');
    await waitUntil(() => copyWrites.removalsWaiting.length === 1, 'removal of the first copy');
    fragment.delete(1, 1);
    disposePool(pool);

    await readRecoveredEdits(RECOVERY_SCOPE);
    copyWrites.removalsHeld = false;
    copyWrites.removalsWaiting.pop()?.();
    await waitUntil(async () => (await heldPageCopyLocks()).length === 0, 'the final save');
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Kept\n', reason: 'created-page-not-saved' },
    ]);
  });

  test.each([
    { closes: 'before the page is created' },
    { closes: 'while the save is running' },
    { closes: 'after the save failed on screen, with nothing typed since' },
  ])(
    'closing the tab $closes reports that the unsent new page is not saved on this device, until the page is opened again',
    async ({ closes }) => {
      const pool = openPool();
      const documentPath = `untitled-${randomUUID()}`;
      openHeldPage(pool, documentPath, 'Unsent');
      pool.setActivityPaths(new Set([documentPath]));
      await pool.noteCreateKey(documentPath, randomUUID());
      const warnings = vi.spyOn(console, 'warn');
      const saveFailed = () => reported(warnings, 'ok-pool-held-page-copy-failed', documentPath);
      const type = (text: string) =>
        typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), text);
      copyWrites.failingSaves = Number.POSITIVE_INFINITY;
      if (closes === 'before the page is created') pool.closeTab(documentPath);
      copyWrites.held = closes === 'while the save is running';
      pool.releaseCreated(documentPath);
      type('More');
      if (copyWrites.held)
        await waitUntil(() => copyWrites.waiting.length === 1, 'the save to be on its way');
      if (closes.startsWith('after')) {
        await waitUntil(saveFailed, 'the save to fail on screen');
        expect(currentRecoveryFailure()).toBeNull();
      }
      if (closes !== 'before the page is created') pool.closeTab(documentPath);
      copyWrites.waiting.shift()?.();
      await waitUntil(() => currentRecoveryFailure() !== null, 'the failed save to be reported');

      copyWrites.failingSaves = 0;
      copyWrites.held = false;
      for (const resume of copyWrites.waiting.splice(0)) resume();
      currentRecoveryFailure()?.keepAgain?.();
      await waitUntil(() => currentRecoveryFailure() === null, 'the device save to succeed');
      expect(await recoveryCopiesOf(documentPath)).toEqual([
        { markdown: 'Unsent\n\nMore\n', reason: 'created-page-not-saved' },
      ]);

      pool.open(documentPath);
      warnings.mockClear();
      copyWrites.failingSaves = Number.POSITIVE_INFINITY;
      type('Seen');
      await waitUntil(saveFailed, 'the save to fail on screen again');
      expect(currentRecoveryFailure()).toBeNull();
    },
  );

  test('switching Cloud brains waits until the answered page is stored, before persistence attaches', async () => {
    const pool = new ProviderPool(3, DUMMY_WS, {
      accountId: 'writer',
      storageNamespace: 'https://cloud.example.com/projects/notes',
    });
    pools.add(pool);
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Packing list');
    await pool.noteCreateKey(documentPath, randomUUID());
    pool.releaseCreated(documentPath);
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Tent');

    copyWrites.failingSaves = Number.POSITIVE_INFINITY;
    await expect(pool.prepareForNavigation()).rejects.toThrow('copy write failed');

    copyWrites.failingSaves = 0;
    await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
    expect(
      await recoveryCopiesOf(documentPath, {
        namespace: null,
        storageScope: cloudBrainScope('writer'),
      }),
    ).toEqual([{ markdown: 'Packing list\n\nTent\n', reason: 'created-page-not-saved' }]);
  });

  test.each([
    { first: 'is still being written', failingSaves: 0 },
    { first: 'could not be written', failingSaves: 1 },
  ])(
    'an answered page whose first copy $first when its pool goes is offered as a recovery copy',
    async ({ failingSaves }) => {
      const pool = openPool();
      const documentPath = `untitled-${randomUUID()}`;
      pool.holdUntilCreated(documentPath);
      pool.open(documentPath);
      pool.setActive(documentPath);
      await pool.noteCreateKey(documentPath, randomUUID());
      const warnings = vi.spyOn(console, 'warn');
      copyWrites.held = failingSaves === 0;
      copyWrites.failingSaves = failingSaves;
      typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Only here');
      await waitUntil(
        () =>
          copyWrites.waiting.length === 1 ||
          reported(warnings, 'ok-pool-held-page-copy-failed', documentPath),
        'the first copy to be on its way or to fail',
      );
      pool.releaseCreated(documentPath);
      disposePool(pool);

      await waitUntil(
        () => offered.copies.some((copy) => copy.documentPath === documentPath),
        'the closed pool to offer the text',
      );
      copyWrites.held = false;
      copyWrites.waiting.pop()?.();
      await waitUntil(
        async () => (await heldPageCopyLocks()).length === 0,
        'the closed pool to let go of the first copy',
      );
      expect(await heldCopyIds(documentPath)).toEqual([]);
      expect(await recoveryCopiesOf(documentPath)).toEqual([
        { markdown: 'Only here\n', reason: 'created-page-not-saved' },
      ]);
    },
  );

  test('the next pool resumes a page answered just before disposal with its key and last words', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    const key = randomUUID();
    openHeldPage(pool, documentPath, 'First');
    await pool.noteCreateKey(documentPath, key);
    pool.releaseCreated(documentPath, randomUUID());
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Last');
    disposePool(pool);

    const next = openPool();
    next.open(documentPath);
    next.setActive(documentPath);
    const resumed: ResumedHeldPage[] = [];
    onTestFinished(
      next.resumeHeldPages({
        freeName: (name) => storedDocumentPath(`${name}-2`),
        keyStillRemembered: () => true,
        resumed: (page) => resumed.push(page),
      }),
    );
    await waitUntil(
      () => resumed.length > 0 || offered.copies.some((copy) => copy.documentPath === documentPath),
      'the next pool to resume or offer recovery',
    );
    expect(resumed).toMatchObject([
      { documentPath, createKey: { kind: 'answered', idempotencyKey: key } },
    ]);
    expect(heldDocument(next, documentPath).getXmlFragment('default').toString()).toBe(
      '<paragraph>First</paragraph><paragraph>Last</paragraph>',
    );
    expect(next.getActivePath()).toBe(documentPath);
  });

  test('the next pool resumes a page whose copy is still being written when its pool closes', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    const key = randomUUID();
    openHeldPage(pool, documentPath, 'First');
    await waitUntil(async () => (await heldCopyIds(documentPath)).length === 1, 'the first copy');
    const [lock] = await heldPageCopyLocks();
    const writeWaits = (what: string) => waitUntil(() => copyWrites.waiting.length === 1, what);
    copyWrites.held = documentPath;
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Last');
    await writeWaits('the copy with the last words');
    void pool.noteCreateKey(documentPath, key);
    disposePool(pool);
    copyWrites.waiting.shift()?.();
    await writeWaits('the copy with the create key');
    copyWrites.waiting.shift()?.();
    await writeWaits('the closing copy');

    const next = openPool();
    const resumed: ResumedHeldPage[] = [];
    onTestFinished(
      next.resumeHeldPages({
        freeName: (name) => storedDocumentPath(`${name}-2`),
        keyStillRemembered: () => true,
        resumed: (page) => resumed.push(page),
      }),
    );
    await waitUntil(
      async () =>
        (await navigator.locks.query()).pending?.some(({ name }) => name === lock) === true,
      'the next pool to wait for the page',
    );
    copyWrites.held = false;
    copyWrites.waiting.shift()?.();
    const thisPage = () => resumed.filter((page) => page.documentPath === documentPath);
    await waitUntil(() => thisPage().length === 1, 'the next pool to resume the page');
    expect(thisPage()).toMatchObject([{ createKey: { kind: 'resumed', idempotencyKey: key } }]);
    expect(heldDocument(next, documentPath).getXmlFragment('default').toString()).toBe(
      '<paragraph>First</paragraph><paragraph>Last</paragraph>',
    );
  });

  test('a created page whose text has not reached the server, closed with its pool, leaves one recovery copy and none that would create it again', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Not saved yet');
    await pool.prepareForNavigation();
    expect(await heldCopyIds(documentPath)).toHaveLength(1);

    pool.releaseCreated(documentPath);
    expect(await heldPageCopyLocks()).toHaveLength(1);
    disposePool(pool);

    await waitUntil(
      async () => (await heldPageCopyLocks()).length === 0,
      'the closed pool to let go of the copy',
    );
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 0,
      'the copy of the page being created to give way to its recovery copy',
    );
    const offered = await offeredByNextWindow();
    expect(offered.filter(({ documentPath: name }) => name === documentPath)).toHaveLength(1);
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Not saved yet\n', reason: 'created-page-not-saved' },
    ]);
  });

  test('a page closed with its pool, whose superseded copy cannot be removed then, lets go of its lock once a later try removes it', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'First');
    await pool.prepareForNavigation();
    const warnings = vi.spyOn(console, 'warn');
    copyWrites.failsRemoval = () =>
      !reported(warnings, 'ok-pool-held-page-copy-left-behind', documentPath);
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Second');
    await pool.prepareForNavigation();

    disposePool(pool);
    await waitUntil(
      () => reported(warnings, 'ok-pool-held-page-copy-left-behind', documentPath),
      'the superseded copy left behind to be reported',
    );
    await waitUntil(
      async () => (await heldPageCopyLocks()).length === 0,
      'a later try to remove the superseded copy and let go of the lock',
    );

    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'First\n\nSecond\n', reason: 'page-not-created' },
    ]);
  });

  test.each([
    [
      'closing its focused tab',
      (pool: ProviderPool, documentPath: string) => {
        expect(pool.noteCreateRefused(documentPath)).toBe('kept');
        pool.close(documentPath);
        pool.setVisiblePaths(new Set());
        pool.clearActive();
      },
    ],
    [
      'a refusal after its tab closed, while the editor still holds the page',
      (pool: ProviderPool, documentPath: string) => {
        pool.close(documentPath);
        pool.setVisiblePaths(new Set());
        pool.clearActive();
        expect(pool.noteCreateRefused(documentPath)).toBe('abandoned');
      },
    ],
  ])(
    'a refused page given up by %s leaves no page open and keeps its text as a recovery copy',
    async (_, giveUp) => {
      const pool = openPool();
      const documentPath = `untitled-${randomUUID()}`;
      openHeldPage(pool, documentPath, 'Refused text');
      pool.setVisiblePaths(new Set([documentPath]));
      pool.setActivityPaths(new Set([documentPath]));

      giveUp(pool, documentPath);

      expect(pool.peek(documentPath)).toBeNull();
      expect(pool.getActivePath()).toBeNull();
      expect(pool.documentPathsAwaitingCreate()).toEqual([]);
      await waitUntil(
        async () =>
          (await heldCopyIds(documentPath)).length === 0 &&
          (await recoveryCopiesOf(documentPath)).length === 1 &&
          (await heldPageCopyLocks()).length === 0,
        'the text to be kept as a recovery copy and the copy of the page being created to be let go',
      );
      expect(await recoveryCopiesOf(documentPath)).toEqual([
        { markdown: 'Refused text\n', reason: 'page-not-created' },
      ]);
    },
  );
});

describe('a copy of a new page that a crashed window had already created', () => {
  async function keepCopyOfCreatedPage(
    documentPath: string,
    key: string,
    create: 'sending' | 'answered' = 'answered',
  ): Promise<number> {
    const firstSentAt = Date.now() - 60_000;
    const created = new Y.Doc();
    typeKeystrokes(created.getXmlFragment('default'), 'Typed after it was created');
    await saveRecoveredEdit(RECOVERY_SCOPE, {
      documentPath,
      branch: '_unknown_',
      markdown: 'Typed after it was created\n',
      reason: 'created-page-not-saved',
      editorKind: undefined,
      heldBy: `ok-held-page-copy:${randomUUID()}`,
      heldState: Y.encodeStateAsUpdate(created),
      resume: { create, idempotencyKey: key, keyFirstSentAt: firstSentAt },
    });
    created.destroy();
    return firstSentAt;
  }

  test('records on its copy, as soon as the create is answered, that the page was created', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Typed before the answer');
    const key = randomUUID();
    await pool.noteCreateKey(documentPath, key);
    await pool.prepareForNavigation();

    pool.releaseCreated(documentPath);

    await waitUntil(
      async () =>
        (await readRecoveredEdits(RECOVERY_SCOPE)).some(
          (edit) => edit.documentPath === documentPath && edit.resume?.create === 'answered',
        ),
      'the copy to record that the create was answered',
    );
    expect(
      (await readRecoveredEdits(RECOVERY_SCOPE))
        .filter((edit) => edit.documentPath === documentPath)
        .map(({ reason, resume }) => ({ reason, resume: resume?.idempotencyKey })),
    ).toEqual([{ reason: 'created-page-not-saved', resume: key }]);
  });

  test.each(['sending', 'answered'] as const)(
    'resumes only unanswered pages once the %s create key is forgotten',
    async (state) => {
      const documentPath = `untitled-${randomUUID()}`;
      const key = randomUUID();
      const firstSentAt = await keepCopyOfCreatedPage(documentPath, key, state);
      offered.copies.length = 0;
      const pool = openPool();
      const resumed: ResumedHeldPage[] = [];
      onTestFinished(
        pool.resumeHeldPages({
          freeName: (name) => storedDocumentPath(`${name}-2`),
          keyStillRemembered: () => false,
          resumed: (page) => resumed.push(page),
        }),
      );

      await waitUntil(
        () =>
          resumed.length > 0 ||
          offered.copies.some(({ documentPath: name }) => name === documentPath),
        'the next window to create the page again or offer its copy',
      );

      if (state === 'sending') {
        expect(resumed).toEqual([
          { documentPath, createKey: { kind: 'resumed', idempotencyKey: key, firstSentAt } },
        ]);
        expect(heldDocument(pool, documentPath).getXmlFragment('default').toString()).toBe(
          '<paragraph>Typed after it was created</paragraph>',
        );
        expect(offered.copies).toEqual([]);
        return;
      }
      expect(resumed).toEqual([]);
      expect(pool.documentPathsAwaitingCreate()).toEqual([]);
      expect(await recoveryCopiesOf(documentPath)).toEqual([
        { markdown: 'Typed after it was created\n', reason: 'created-page-not-saved' },
      ]);
    },
  );

  test('is created again only under the key the server still remembers, and a refusal offers it as a recovery copy instead of moving it or offering Try again', async () => {
    const documentPath = `untitled-${randomUUID()}`;
    const key = randomUUID();
    const firstSentAt = await keepCopyOfCreatedPage(documentPath, key);
    const pool = openPool();
    pool.open(documentPath);
    pool.setActive(documentPath);
    const { promise: resumed, resolve } = Promise.withResolvers<ResumedHeldPage>();
    onTestFinished(
      pool.resumeHeldPages({
        freeName: (name) => storedDocumentPath(`${name}-2`),
        keyStillRemembered: () => true,
        resumed: resolve,
      }),
    );

    expect(await resumed).toEqual({
      documentPath,
      createKey: { kind: 'answered', idempotencyKey: key, firstSentAt },
    });
    expect(pool.moveAwaitingCreate(documentPath, `${documentPath}-2`, () => {})).toBe(false);
    expect(pool.noteCreateRefused(documentPath)).toBe('abandoned');
    expect(pool.documentPathsAwaitingCreate()).toEqual([]);
    expect(pool.peek(documentPath)?.kind).toBe('active');
    expect(pool.getActivePath()).toBe(documentPath);
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 0,
      'the copy of the page being created to give way to its recovery copy',
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Typed after it was created\n', reason: 'created-page-not-saved' },
    ]);
  });

  test('refused after its tab closed, while the editor still holds the page, leaves no page open and is offered as a recovery copy', async () => {
    const documentPath = `untitled-${randomUUID()}`;
    const key = randomUUID();
    const firstSentAt = await keepCopyOfCreatedPage(documentPath, key);
    const pool = openPool();
    pool.open(documentPath);
    pool.setActive(documentPath);
    pool.setVisiblePaths(new Set([documentPath]));
    pool.setActivityPaths(new Set([documentPath]));
    const { promise: resumed, resolve } = Promise.withResolvers<ResumedHeldPage>();
    onTestFinished(
      pool.resumeHeldPages({
        freeName: (name) => storedDocumentPath(`${name}-2`),
        keyStillRemembered: () => true,
        resumed: resolve,
      }),
    );
    expect(await resumed).toEqual({
      documentPath,
      createKey: { kind: 'answered', idempotencyKey: key, firstSentAt },
    });

    pool.close(documentPath);
    pool.setVisiblePaths(new Set());
    pool.clearActive();
    expect(pool.documentPathsAwaitingCreate()).toEqual([documentPath]);
    expect(pool.peek(documentPath)?.kind).toBe('active');

    expect(pool.noteCreateRefused(documentPath)).toBe('abandoned');
    expect(pool.peek(documentPath)).toBeNull();
    expect(pool.getActivePath()).toBeNull();
    expect(pool.documentPathsAwaitingCreate()).toEqual([]);
    await waitUntil(
      async () =>
        (await heldCopyIds(documentPath)).length === 0 &&
        (await recoveryCopiesOf(documentPath)).length === 1 &&
        (await heldPageCopyLocks()).length === 0,
      'the text to be kept as a recovery copy and the copy of the page being created to be let go',
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Typed after it was created\n', reason: 'created-page-not-saved' },
    ]);
  });
});
