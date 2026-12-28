import { randomUUID } from 'node:crypto';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { SYNC_FRAME } from '../lib/fake-collab-socket.test-helper';
import { UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { homeNavigation } from './device-brain.test-helper';
import {
  makePool,
  receiveServerUpdate,
  scope,
  waitForPageReplay,
  wireSessions,
} from './provider-pool-scenes.test-helper';
import * as recoveredEdits from './recovered-edits';
import { editsBeingKeptSettled } from './recovery-failure';
import * as replayOutbox from './replay-outbox';
import { serverPage } from './server-frames.test-helper';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from './stored-names.test-helper';

const THIS_DEVICE = { namespace: scope.namespace, storageScope: localBrainScope() };

function newPage(instance: string | null = null) {
  const pool = makePool(instance, null, undefined, true);
  const documentPath = randomUUID();
  expect(pool.holdUntilCreated(documentPath)).toBe(true);
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('Expected a new page');
  pool.setActive(documentPath);
  const { provider } = entry;
  const source = provider.document.getText('source');
  const releases: (() => void)[] = [];
  const running: Promise<unknown>[] = [];
  onTestFinished(async () => {
    for (const release of releases) release();
    await Promise.allSettled(running);
    pool.dispose();
    await editsBeingKeptSettled();
    vi.restoreAllMocks();
  });
  const copies = async () =>
    (await recoveredEdits.readRecoveredEdits(THIS_DEVICE)).filter(
      (copy) => copy.documentPath === documentPath,
    );
  return {
    pool,
    documentPath,
    entry,
    source,
    copies,
    copiedTexts: async () => (await copies()).map(({ markdown }) => markdown),
    async storedHere() {
      const key = { ...THIS_DEVICE, documentPath, branch: UNKNOWN_BRANCH_SENTINEL };
      const stored = await recoveredEdits.readStoredDocument(key);
      const text = stored?.document.getText('source').toString();
      stored?.document.destroy();
      return text;
    },
    hold() {
      const reached = Promise.withResolvers<void>();
      const resumed = Promise.withResolvers<void>();
      releases.push(resumed.resolve);
      return {
        reached: reached.promise,
        resume: resumed.resolve,
        async before<T>(work: () => Promise<T>): Promise<T> {
          reached.resolve();
          await resumed.promise;
          return work();
        },
      };
    },
    leave(departure?: AbortSignal) {
      const leaving = pool.prepareForNavigation(departure);
      running.push(leaving);
      return leaving;
    },
    async isCreated(signal: AbortSignal) {
      pool.releaseCreated(documentPath);
      const transport = wireSessions.get(provider.configuration.websocketProvider);
      assert(transport);
      await vi.waitFor(() => transport.latest().open(), { interval: 1 });
      await vi.waitFor(() => expect(transport.latest().sentKinds()).toContain(SYNC_FRAME), {
        interval: 1,
      });
      receiveServerUpdate(provider, documentPath, Y.encodeStateAsUpdate(serverPage('')));
      expect(entry.hasSynced).toBe(true);
      await waitForPageReplay(pool, signal);
      expect(provider.unsyncedChanges).toBeGreaterThan(0);
    },
  };
}

const TYPED = 'typed first';

test.for<{
  readonly when: string;
  readonly created: boolean;
  readonly adds: readonly string[];
  readonly writeFails?: boolean;
}>([
  { when: 'nothing was typed meanwhile', created: true, adds: [] },
  { when: 'words typed meanwhile are kept too', created: true, adds: [' and more'] },
  { when: 'they cannot be kept', created: true, adds: [' and more'], writeFails: true },
  { when: 'typing goes on through two copies', created: false, adds: [' and more', ' and last'] },
  { when: 'the next copy fails', created: false, adds: [' and more'], writeFails: true },
])(
  'the app leaves a new page (created during the copy: $created) with all its words copied, or stays: $when',
  async ({ created, adds, writeFails = false }) => {
    const { pool, documentPath, entry, source, copiedTexts, leave } = newPage();
    const createKey = randomUUID();
    await pool.noteCreateKey(documentPath, createKey);
    source.insert(0, TYPED);
    if (adds.length > 0) await pool.noteCreateKey(documentPath, createKey);
    await leave();
    const typing = [...adds];
    const steps: string[] = [];
    const aborted = Promise.withResolvers<void>();
    let written = '';
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      ...args
    ) {
      const request = put.call(this, value, ...args);
      if (this.name !== 'edits' || value.docName !== documentPath) return request;
      const isFirst = typing.length === adds.length && written === '';
      steps.push(...pool.navigationSaveSteps.list());
      this.transaction.addEventListener('complete', () => {
        written = value.markdown;
      });
      if (isFirst && created) pool.releaseCreated(documentPath);
      if (writeFails && value.markdown !== TYPED) {
        this.transaction.addEventListener('abort', () => aborted.resolve());
        request.addEventListener('success', () => this.transaction.abort());
      } else {
        source.insert(source.length, typing.shift() ?? '');
      }
      return request;
    });

    const [{ status }] = await Promise.allSettled([leave()]);

    expect(pool.documentPathsAwaitingCreate().includes(documentPath)).toBe(!created);
    expect(entry.persistence).toBeNull();
    const all = [TYPED, ...adds].join('');
    expect(source.toString()).toBe(all);
    if (writeFails) {
      await aborted.promise;
      expect(status).toBe('rejected');
      expect(await copiedTexts()).toEqual([TYPED]);
      return;
    }
    expect(status).toBe('fulfilled');
    expect(written).toBe(all);
    expect(await copiedTexts()).toEqual([all]);
    if (created) return;
    expect(steps).toContainEqual(expect.stringMatching(/^held-page-write /));
    expect(steps).toContainEqual(expect.stringMatching(/^held-page-update /));
    expect(pool.navigationSaveSteps.list()).toEqual([]);
  },
);

test('a save finishes when the first answer about a created page arrives while its text is being copied', async ({
  signal,
}) => {
  const { pool, documentPath, entry, source, copies, hold, leave, isCreated } = newPage();
  source.insert(0, TYPED);
  await pool.noteCreateKey(documentPath, randomUUID());
  const save = recoveredEdits.saveRecoveredEdit;
  const copying = hold();
  vi.spyOn(recoveredEdits, 'saveRecoveredEdit').mockImplementationOnce((...copy) =>
    copying.before(() => save(...copy)),
  );

  const leaving = leave();
  await copying.reached;
  await isCreated(signal);
  copying.resume();

  await expect(leaving).resolves.toBeUndefined();
  expect(await copies()).toMatchObject([{ markdown: TYPED }]);
  expect((await copies())[0]?.heldState).toEqual(Y.encodeStateAsUpdate(entry.provider.document));
});

test('Home keeps an answered page before its local copy attaches', async () => {
  const { pool, documentPath, source, copies } = newPage();
  const home = homeNavigation(TEST_LOCAL_BRAIN_ID, { pool, leave: () => pool.dispose() });
  source.insert(0, TYPED);
  const key = randomUUID();
  await pool.noteCreateKey(documentPath, key);
  pool.releaseCreated(documentPath);

  expect(await home.goHome()).toBe('Home');
  await editsBeingKeptSettled();
  expect(await copies()).toMatchObject([
    { markdown: TYPED, resume: { create: 'answered', idempotencyKey: key } },
  ]);
});

test('Home stores words typed after its save, in a new page that gets its copy on this device only then', async () => {
  const { pool, documentPath, entry, source, storedHere } = newPage();
  const home = homeNavigation(TEST_LOCAL_BRAIN_ID, { pool, leave: () => pool.dispose() });
  source.insert(0, TYPED);
  const prepare = pool.prepareForNavigation.bind(pool);
  vi.spyOn(pool, 'prepareForNavigation').mockImplementationOnce(async (departure) => {
    await prepare(departure);
    pool.releaseCreated(documentPath);
    expect(entry.persistence).toBeNull();
    pool.setExpectedServerInstanceId('server-one');
    await entry.persistenceAttachTask;
    assert.isNotNull(entry.persistence);
    await entry.persistence.whenSynced;
    source.insert(source.length, ' and after');
  });

  let stored: string | undefined;
  const reached = await home.goHome(async () => {
    stored = await storedHere();
    return undefined;
  });

  expect(reached).toBe('Home');
  expect(stored).toBe(`${TYPED} and after`);
});

test.for<{
  readonly leaving: string;
  readonly created: 'before' | 'meanwhile' | 'meanwhile, without an answer';
  readonly typesOn?: boolean;
}>([
  { leaving: 'a reload', created: 'meanwhile' },
  { leaving: 'a reload', created: 'meanwhile, without an answer' },
  { leaving: 'Home', created: 'meanwhile' },
  { leaving: 'a reload with typing during the save', created: 'meanwhile', typesOn: true },
  { leaving: 'a reload with typing during the save', created: 'before', typesOn: true },
])(
  '$leaving stores the whole text of a new page on this device, created $created',
  async ({ leaving, created, typesOn = false }, { signal }) => {
    const { pool, documentPath, entry, source, copiedTexts, storedHere, hold, leave, isCreated } =
      newPage('server-one');
    source.insert(0, TYPED);
    await pool.noteCreateKey(documentPath, randomUUID());
    if (created === 'before') await isCreated(signal);
    const read = replayOutbox.readReplayOutboxEntry;
    const lookup = hold();
    vi.spyOn(replayOutbox, 'readReplayOutboxEntry').mockImplementationOnce((key) =>
      lookup.before(() => read(key)),
    );

    const saving = leave(leaving === 'Home' ? new AbortController().signal : undefined);
    await lookup.reached;
    if (created === 'meanwhile') await isCreated(signal);
    if (created === 'meanwhile, without an answer') pool.releaseCreated(documentPath);
    await vi.waitFor(async () => expect(await copiedTexts()).toEqual([]), { interval: 1 });
    expect(entry.hasSynced).toBe(created !== 'meanwhile, without an answer');
    expect(await storedHere()).toBe(TYPED);
    const { persistence } = entry;
    assert.isNotNull(persistence);
    const flush = persistence.flushFullState.bind(persistence);
    let written = '';
    vi.spyOn(persistence, 'flushFullState').mockImplementation(async () => {
      const result = await flush();
      written = source.toString();
      if (typesOn && written === TYPED) source.insert(source.length, ' and later');
      return result;
    });
    lookup.resume();

    await expect(saving).resolves.toBeUndefined();
    const all = typesOn ? `${TYPED} and later` : TYPED;
    expect(source.toString()).toBe(all);
    expect(written).toBe(all);
    expect(await storedHere()).toBe(all);
  },
);
