import './idb-preload';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import {
  createClientPersistence,
  UNKNOWN_BRANCH_SENTINEL,
} from '../../src/editor/client-persistence';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import {
  isHeldByServer,
  readRecoveredEdits,
  readStoredDocument,
} from '../../src/editor/recovered-edits';
import { readReplayOutboxEntry } from '../../src/editor/replay-outbox';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import { CollaborationLifecycle } from '../../src/lib/collaboration-lifecycle';
import { CollaborationSession } from '../../src/lib/collaboration-session';
import { toast } from '../../src/lib/toast';
import { readBrainServer } from '../brain-server.test-helper';
import { attachSystemDocSubscriber, refreshServerInfoAt } from './renderer-harness.test-helper';
import {
  agentWriteMd,
  type CreateInspectableServerOptions,
  createDocument,
  createInspectableServer,
  createPublicationHold,
  createRestartableServer,
  createTestClient,
  deletePageRequest,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type RestartableServer,
  readTestDoc,
  seedPoolServerInstanceId,
  testTimeoutForPhases,
} from './test-harness';

const cleanups: Array<() => Promise<void> | void> = [];
const noticesOfEarlierTests = new Set<unknown>();

function noticeIds(): Set<unknown> {
  const shown = vi.mocked(toast.show).mock.calls;
  return new Set(shown.flatMap(([{ tone, id }]) => (tone === 'warning' ? [id] : [])));
}

function noticesShown(): number {
  return noticeIds().difference(noticesOfEarlierTests).size;
}

beforeEach(() => {
  vi.spyOn(toast, 'show');
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  for (const id of noticeIds()) noticesOfEarlierTests.add(id);
  vi.restoreAllMocks();
  toast.clearAll();
}, 30_000);

const SEED_MD = '# Kept Doc\n\nBase paragraph.\n';
const WINDOW_OPENS_MS = 20_000;
const EVERYTHING_SENT_MS = 15_000;
const TWO_SERVERS_TWO_WINDOWS_MS = testTimeoutForPhases(
  HARNESS_BOOT_TIMEOUT_MS,
  WINDOW_OPENS_MS,
  EVERYTHING_SENT_MS,
  HARNESS_BOOT_TIMEOUT_MS,
  WINDOW_OPENS_MS,
  EVERYTHING_SENT_MS,
  40_000,
);

function occurrences(text: string, marker: string): number {
  return text.split(marker).length - 1;
}

interface WindowOptions {
  readonly persistenceFactory?: typeof createClientPersistence;
  readonly clearDataTimeoutMs?: number;
  readonly hearsSaves?: 'before the page opens' | 'once the page is open';
}

async function hearSaves(pool: ProviderPool, port: number): Promise<void> {
  const saves = attachSystemDocSubscriber(pool, port);
  cleanups.push(() => saves.dispose());
  await saves.ready;
  await refreshServerInfoAt(pool, `http://127.0.0.1:${port}`);
}

async function poolOn(
  server: { readonly port: number },
  documentPath: string,
  { hearsSaves, ...options }: WindowOptions = {},
): Promise<ProviderPool> {
  const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`, options);
  cleanups.push(() => pool.dispose());
  pool.setOnDocDeleted(({ documentPath: deleted }) => {
    void pool.closeAndClearPersistence(deleted, false, 'document-deleted');
  });
  await seedPoolServerInstanceId(server, pool);
  if (hearsSaves === 'before the page opens') await hearSaves(pool, server.port);
  pool.open(documentPath);
  pool.setActive(documentPath);
  await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50, 'pool synced');
  await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);
  await pollUntil(
    () => pool.getActive()?.persistence?.synced === true,
    10_000,
    50,
    'this device to keep a copy of the page',
  );
  if (hearsSaves === 'once the page is open') await hearSaves(pool, server.port);
  return pool;
}

function typeParagraph(pool: ProviderPool, marker: string): void {
  const provider = pool.getActive()?.provider;
  if (provider === undefined) throw new Error('the pool shows no document');
  const paragraph = new Y.XmlElement('paragraph');
  const text = new Y.XmlText();
  text.applyDelta([{ insert: marker }]);
  paragraph.insert(0, [text]);
  provider.document.getXmlFragment('default').push([paragraph]);
  expect(provider.unsyncedChanges).toBeGreaterThan(0);
}

function typeInSourceMode(pool: ProviderPool, marker: string): void {
  const provider = pool.getActive()?.provider;
  if (provider === undefined) throw new Error('the pool shows no document');
  const source = provider.document.getText('source');
  source.insert(source.length, `\n${marker}\n`);
  expect(provider.unsyncedChanges).toBeGreaterThan(0);
}

async function serverGoesAway(server: RestartableServer, pools: readonly ProviderPool[]) {
  server.killNetwork();
  await server.exited;
  await pollUntil(
    () => pools.every((pool) => pool.getActive()?.syncState === 'disconnected'),
    5_000,
    25,
    'every pool saw its server go away',
  );
}

async function expectMarkerOnce(
  server: RestartableServer,
  pool: ProviderPool,
  documentPath: string,
  marker: string,
) {
  const live = () => pool.getActive()?.provider.document.getText('source').toString() ?? '';
  await pollUntil(() => occurrences(live(), marker) === 1, 10_000, 25, `${marker} in the document`);
  await pollUntil(
    () => occurrences(readTestDoc(server.contentDir, documentPath), marker) === 1,
    10_000,
    25,
    `${marker} on disk`,
  );
}

describe('unsent typing kept for the next server of the same brain', () => {
  test(
    'keeps a source insertion and a visual deletion that are too large to send to the restarted server',
    async () => {
      let server = await createInspectableServer();
      cleanups.push(() => server.shutdown());
      const documentPath = 'mixed-restart-edits.md';
      const initialMarkdown = 'Keep this paragraph.\n\nDelete this paragraph.\n';
      writeFileSync(join(server.contentDir, documentPath), initialMarkdown, 'utf8');

      const storageScope = localBrainScope(randomUUID());
      const recoveryScope = { namespace: null, storageScope };
      const url = `ws://127.0.0.1:${server.port}/collab`;
      const session = new CollaborationSession(url, new CollaborationLifecycle(), {
        websocket: { WebSocketPolyfill: WebSocket },
      });
      const pool = new ProviderPool(3, url, { session, storageScope });
      let sawConnectionLoss = false;
      const stopHolding = session.holdOnLoss(() => {
        sawConnectionLoss = true;
      });
      cleanups.push(() => {
        stopHolding();
        pool.dispose();
        session.dispose();
      });

      const firstInstance = await seedPoolServerInstanceId(server, pool);
      const entry = pool.open(documentPath);
      if (entry?.kind !== 'active') throw new Error('Expected the page to open');
      pool.setActive(documentPath);
      const doc = entry.provider.document;
      const source = doc.getText('source');
      const visual = doc.getXmlFragment('default');
      await pollUntil(
        () => entry.hasSynced && source.toString() === initialMarkdown && visual.length === 2,
        10_000,
        50,
        'the initial page in both editor roots',
      );
      expect(await readRecoveredEdits(recoveryScope)).toEqual([]);

      server.killNetwork();
      await pollUntil(
        () => sawConnectionLoss && entry.syncState === 'disconnected',
        10_000,
        50,
        'the lost connection held for restart recovery',
      );
      const replayByteLimit = 1024 * 1024;
      const insertion = `\n${'x'.repeat(replayByteLimit + 1)}\nSource insert.\n`;
      source.insert(source.length, insertion);
      visual.delete(1, 1);
      expect(Y.encodeStateAsUpdate(doc).byteLength).toBeGreaterThan(replayByteLimit);
      expect(pool.documentPathsWithPendingEdits()).toContain(documentPath);
      const branch = entry.persistenceBranch;

      server = await server.gracefulRestartOnSamePort();
      expect(await seedPoolServerInstanceId(server, pool)).not.toBe(firstInstance);
      await pool.awaitMismatchSettled();

      session.releaseHold();
      const copies = async () =>
        (await readRecoveredEdits(recoveryScope)).filter(
          (edit) => edit.documentPath === documentPath && edit.branch === branch,
        );
      const recovered = async (markdown: string) =>
        (await copies()).some((copy) => copy.markdown === markdown);
      await pollUntil(
        async () =>
          (await recovered(initialMarkdown + insertion)) &&
          (await recovered('Keep this paragraph.\n')),
        10_000,
        50,
        'the source insertion and the visual deletion as recovered copies',
      );
      expect(await copies(), 'one copy for each editor form').toHaveLength(2);
      expect(await readReplayOutboxEntry({ storageScope, branch, documentPath })).toBeNull();
    },
    testTimeoutForPhases(10_000, 10_000, 2_500, 10_000),
  );

  test('typing made while the server was gone reaches the server that answers at another address, once', async () => {
    let server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'kept-doc.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    const before = await poolOn(server, documentPath);
    const firstPort = server.port;

    await serverGoesAway(server, [before]);
    typeParagraph(before, 'KEPT-ACROSS-ADDRESS-4f1c');
    await before.keepUnsentEditsForNextServer();
    before.dispose();

    server = await server.killAndRestartOnAnotherPort({ downtimeMs: 200 });
    cleanups.push(() => server.shutdown());
    expect(server.port).not.toBe(firstPort);
    const after = await poolOn(server, documentPath);

    await expectMarkerOnce(server, after, documentPath, 'KEPT-ACROSS-ADDRESS-4f1c');
    expect(
      await readReplayOutboxEntry({
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath,
        storageScope: localBrainScope(),
      }),
    ).toBeNull();
    expect(occurrences(readTestDoc(server.contentDir, documentPath), '# Kept Doc')).toBe(1);
  }, 70_000);

  test('two windows that both typed into one document during the outage both keep their typing, once, whichever new window syncs first', async () => {
    let server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'shared-doc.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    const first = await poolOn(server, documentPath);
    const second = await poolOn(server, documentPath);

    await serverGoesAway(server, [first, second]);
    typeParagraph(first, 'FIRST-WINDOW-TYPED-8a20');
    typeParagraph(second, 'SECOND-WINDOW-TYPED-3d97');
    await first.keepUnsentEditsForNextServer();
    await second.keepUnsentEditsForNextServer();
    first.dispose();
    second.dispose();

    server = await server.killAndRestartOnAnotherPort({ downtimeMs: 200 });
    cleanups.push(() => server.shutdown());
    const [firstAgain, secondAgain] = await Promise.all([
      poolOn(server, documentPath),
      poolOn(server, documentPath),
    ]);

    for (const pool of [firstAgain, secondAgain]) {
      await expectMarkerOnce(server, pool, documentPath, 'FIRST-WINDOW-TYPED-8a20');
      await expectMarkerOnce(server, pool, documentPath, 'SECOND-WINDOW-TYPED-3d97');
    }
    expect(
      await readReplayOutboxEntry({
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath,
        storageScope: localBrainScope(),
      }),
    ).toBeNull();
  }, 90_000);
});

async function quitTheApp(pool: ProviderPool): Promise<void> {
  await pool.prepareForNavigation();
  pool.dispose();
}

async function nextServer(server: RestartableServer): Promise<RestartableServer> {
  const next = await server.killAndRestartOnAnotherPort({ downtimeMs: 200 });
  cleanups.push(() => next.shutdown());
  return next;
}

async function everythingKeptHasReachedTheServer(pool: ProviderPool): Promise<void> {
  await pollUntil(
    () => {
      const entry = pool.getActive();
      return (
        entry?.kind === 'active' &&
        entry.hasSynced &&
        entry.persistence?.synced === true &&
        entry.provider.unsyncedChanges === 0 &&
        !pool.hasPendingReplay()
      );
    },
    15_000,
    25,
    'the kept copy loaded and nothing left to send',
  );
}

async function copiesKept(name: string): Promise<string[]> {
  const edits = await readRecoveredEdits({ namespace: null, storageScope: localBrainScope() });
  return edits.filter((edit) => edit.documentPath === name).map((edit) => edit.markdown);
}

function shownText(pool: ProviderPool): string {
  return pool.getActive()?.provider.document.getText('source').toString() ?? '';
}

function copyOf(page: Y.Doc, takesUpdates: () => boolean): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(page));
  page.on('update', (update: Uint8Array) => {
    if (takesUpdates()) Y.applyUpdate(copy, update);
  });
  return copy;
}

test.each([
  { save: 'is refused', flush: () => Promise.reject(new Error('the disk is full')) },
  { save: 'never answers', flush: () => new Promise<never>(() => {}) },
])(
  'typing in an open page outlives its server though saving its copy $save',
  async ({ flush }) => {
    const server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'copy-not-saved.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    let copiesOpened = 0;
    let deviceSaves = true;
    const pool = await poolOn(server, documentPath, {
      clearDataTimeoutMs: 500,
      persistenceFactory: (args) => {
        copiesOpened += 1;
        if (copiesOpened > 1) return createClientPersistence(args);
        const doc = copyOf(args.doc, () => deviceSaves);
        const persistence = createClientPersistence({ ...args, doc });
        const save = persistence.flushFullState.bind(persistence);
        persistence.flushFullState = () => (deviceSaves ? save() : flush());
        return persistence;
      },
    });
    await everythingKeptHasReachedTheServer(pool);
    expect(copiesOpened).toBe(1);

    await serverGoesAway(server, [pool]);
    deviceSaves = false;
    typeParagraph(pool, 'KEPT-WITHOUT-ITS-COPY-6d02');
    const next = await server.killAndRestartOnSamePort({ downtimeMs: 0 });
    cleanups.push(() => next.shutdown());
    await seedPoolServerInstanceId(next, pool);

    await expectMarkerOnce(next, pool, documentPath, 'KEPT-WITHOUT-ITS-COPY-6d02');
    expect(occurrences(shownText(pool), 'Base paragraph.')).toBe(1);
  },
  TWO_SERVERS_TWO_WINDOWS_MS,
);

describe('unsent typing kept when the app closes before the next server answers', () => {
  test('the reopened page and its file have it once', async () => {
    const server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'closed-doc.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    const before = await poolOn(server, documentPath);

    await serverGoesAway(server, [before]);
    typeParagraph(before, 'KEPT-ACROSS-A-QUIT-71be');
    await quitTheApp(before);

    const restarted = await nextServer(server);
    const after = await poolOn(restarted, documentPath);

    await everythingKeptHasReachedTheServer(after);
    await expectMarkerOnce(restarted, after, documentPath, 'KEPT-ACROSS-A-QUIT-71be');
    expect(occurrences(shownText(after), 'Base paragraph.')).toBe(1);
  }, 70_000);

  test('two windows that both typed into one page keep both texts, once', async () => {
    const server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    const documentPath = 'two-windows-doc.md';
    writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
    const first = await poolOn(server, documentPath);
    const second = await poolOn(server, documentPath);

    await serverGoesAway(server, [first, second]);
    typeParagraph(first, 'FIRST-WINDOW-QUIT-c402');
    typeParagraph(second, 'SECOND-WINDOW-QUIT-9e6d');
    await quitTheApp(first);
    await quitTheApp(second);

    const restarted = await nextServer(server);
    const after = await poolOn(restarted, documentPath);

    await everythingKeptHasReachedTheServer(after);
    await expectMarkerOnce(restarted, after, documentPath, 'FIRST-WINDOW-QUIT-c402');
    await expectMarkerOnce(restarted, after, documentPath, 'SECOND-WINDOW-QUIT-9e6d');
    expect(occurrences(shownText(after), 'Base paragraph.')).toBe(1);
  }, 70_000);

  test.each([
    { moment: 'as the page opens', savedCopyLoaded: false },
    { moment: 'once the saved copy has loaded', savedCopyLoaded: true },
  ])(
    'it outlives a server that is replaced again $moment',
    async ({ savedCopyLoaded }) => {
      const server = await createRestartableServer({ keepContentDir: true });
      cleanups.push(() => server.shutdown());
      const documentPath = 'replaced-twice-doc.md';
      writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
      const before = await poolOn(server, documentPath);

      await serverGoesAway(server, [before]);
      typeParagraph(before, 'KEPT-ACROSS-TWO-SERVERS-5d13');
      await quitTheApp(before);

      const restarted = await nextServer(server);
      const { serverInstanceId } = await readBrainServer(`http://127.0.0.1:${restarted.port}`);
      const after = new ProviderPool(3, `ws://127.0.0.1:${restarted.port}/collab`);
      cleanups.push(() => after.dispose());
      after.setExpectedServerInstanceId('a-server-gone-before-the-page-loaded');
      const page = after.open(documentPath);
      after.setActive(documentPath);
      if (page?.kind !== 'active') throw new Error('the page did not open');
      if (savedCopyLoaded) expect(await page.persistence?.whenSynced).toBe('loaded');
      after.setExpectedServerInstanceId(serverInstanceId);
      await after.awaitMismatchSettled();

      await everythingKeptHasReachedTheServer(after);
      await expectMarkerOnce(restarted, after, documentPath, 'KEPT-ACROSS-TWO-SERVERS-5d13');
      expect(occurrences(shownText(after), 'Base paragraph.')).toBe(1);
    },
    70_000,
  );

  test.each([
    { mode: 'visual', type: typeParagraph },
    { mode: 'source', type: typeInSourceMode },
  ])(
    'typed in $mode mode, it is offered as a recovered copy when another page took the name meanwhile',
    async ({ type }) => {
      const server = await createRestartableServer({ keepContentDir: true });
      cleanups.push(() => server.shutdown());
      const documentPath = 'replaced-page.md';
      writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
      const before = await poolOn(server, documentPath);

      await serverGoesAway(server, [before]);
      type(before, 'KEPT-FROM-THE-OLD-PAGE-20fa');
      await quitTheApp(before);

      const restarted = await nextServer(server);
      expect((await deletePageRequest(restarted.port, documentPath)).status).toBe(200);
      await createDocument(restarted.port, documentPath);
      await agentWriteMd(restarted.port, 'The new page under the same name.\n', {
        documentPath,
        position: 'replace',
      });
      const after = await poolOn(restarted, documentPath);

      await pollUntil(
        async () =>
          (await readRecoveredEdits({ namespace: null, storageScope: localBrainScope() })).some(
            (edit) =>
              edit.documentPath === documentPath &&
              occurrences(edit.markdown, 'KEPT-FROM-THE-OLD-PAGE-20fa') === 1,
          ),
        15_000,
        25,
        'the unsent typing is offered as a recovered copy',
      );
      await everythingKeptHasReachedTheServer(after);
      expect(shownText(after)).toBe('The new page under the same name.\n');
      expect(readTestDoc(restarted.contentDir, documentPath)).toBe(
        'The new page under the same name.\n',
      );
    },
    70_000,
  );
});

describe('unsent typing in a page that is no longer on screen', () => {
  const left = 'left-behind.md';
  const shown = 'moved-on.md';

  async function leftDuringTheOutage(marker: string) {
    const server = await createRestartableServer({ keepContentDir: true });
    cleanups.push(() => server.shutdown());
    for (const name of [left, shown])
      writeFileSync(join(server.contentDir, name), SEED_MD, 'utf-8');
    const pool = await poolOn(server, left);
    await serverGoesAway(server, [pool]);
    typeParagraph(pool, marker);
    pool.open(shown);
    pool.setActive(shown);
    expect(pool.documentPathsUncommitted()).toEqual([left]);
    return { server, pool };
  }

  test.each([{ window: 'left open' }, { window: 'closed' }] as const)(
    'it reaches its file without the page being opened again, with the window $window',
    async ({ window }) => {
      const marker = 'LEFT-FOR-ANOTHER-PAGE-6f20';
      const { server, pool } = await leftDuringTheOutage(marker);

      let next: RestartableServer;
      let after = pool;
      if (window === 'left open') {
        next = await server.killAndRestartOnSamePort({ downtimeMs: 0 });
        cleanups.push(() => next.shutdown());
        await seedPoolServerInstanceId(next, pool);
      } else {
        await quitTheApp(pool);
        next = await nextServer(server);
        after = await poolOn(next, shown);
      }

      await pollUntil(
        () => occurrences(readTestDoc(next.contentDir, left), marker) === 1,
        30_000,
        25,
        'the typing to reach the file of the page that was left',
      );
      await pollUntil(() => after.documentPathsUncommitted().length === 0, 10_000, 25);
      expect(after.getActivePath()).toBe(shown);
      expect(readTestDoc(next.contentDir, shown)).toBe(SEED_MD);
      expect(noticesShown()).toBe(0);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );

  test(
    'it is offered when the page was deleted before anyone opened it again',
    async () => {
      const marker = 'LEFT-THEN-DELETED-91bc';
      const { server, pool } = await leftDuringTheOutage(marker);
      await quitTheApp(pool);
      const next = await nextServer(server);
      expect((await deletePageRequest(next.port, left)).status).toBe(200);

      await poolOn(next, shown);

      await pollUntil(() => noticesShown() > 0, 30_000, 25, 'the typing to be offered');
      expect(await copiesKept(left)).toEqual([`${SEED_MD}\n${marker}\n`]);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );
});

describe('typing the next server took but had not written', () => {
  test(
    'it is offered when the page is deleted before its file has it',
    async () => {
      const documentPath = 'taken-then-deleted.md';
      const marker = 'KEPT-THEN-DELETED-4d7a';
      const server = await createRestartableServer({ keepContentDir: true });
      cleanups.push(() => server.shutdown());
      writeFileSync(join(server.contentDir, documentPath), SEED_MD, 'utf-8');
      const before = await poolOn(server, documentPath);
      await serverGoesAway(server, [before]);
      typeParagraph(before, marker);
      await quitTheApp(before);

      const hold = createPublicationHold();
      hold.hold(documentPath);
      const next = await createInspectableServer({
        contentDir: server.contentDir,
        keepContentDir: true,
        ...hold.options,
      });
      cleanups.push(() => next.shutdown());
      const after = await poolOn(next, documentPath, { hearsSaves: 'before the page opens' });
      await everythingKeptHasReachedTheServer(after);
      await pollUntil(
        () => {
          const entry = after.getActive();
          return entry?.kind === 'active' && entry.lastDiskAckedSV !== null;
        },
        5_000,
        25,
        'the window to hear what the file holds',
      );
      await pollUntil(
        () => occurrences(shownText(after), marker) === 1,
        10_000,
        25,
        `${marker} in the Markdown of the page`,
      );
      expect(readTestDoc(next.contentDir, documentPath)).toBe(SEED_MD);

      await after.closeAndClearPersistence(documentPath, false, 'document-deleted');

      expect(await copiesKept(documentPath)).toEqual([`${SEED_MD}\n${marker}\n`]);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );
});

describe('a file opened on its own, whose next server knows nothing of its history', () => {
  async function serverFor(
    name: string,
    markdown: string,
    options: CreateInspectableServerOptions = {},
  ) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-lone-file-')));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
    const contentDir = join(root, 'content');
    mkdirSync(contentDir);
    writeFileSync(join(contentDir, name), markdown, 'utf-8');
    const server = await createInspectableServer({
      ...options,
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: name,
    });
    cleanups.push(() => server.shutdown());
    return server;
  }

  function writtenByTheServer(pool: ProviderPool): boolean {
    const entry = pool.getActive();
    if (entry?.kind !== 'active' || entry.lastDiskAckedSV === null) return false;
    const { clientID, store } = entry.provider.document;
    return (
      (Y.decodeStateVector(entry.lastDiskAckedSV).get(clientID) ?? 0) >= Y.getState(store, clientID)
    );
  }

  test(
    'typing its last server never took is offered, once, when it is reopened',
    async () => {
      const name = 'never-taken.md';
      const server = await serverFor(name, SEED_MD);
      const before = await poolOn(server, name);
      server.killNetwork();
      await pollUntil(() => before.getActive()?.syncState === 'disconnected', 5_000, 25);
      typeParagraph(before, 'NEVER-TAKEN-3b7c');
      await quitTheApp(before);

      const after = await poolOn(await serverFor(name, readTestDoc(server.contentDir, name)), name);

      await everythingKeptHasReachedTheServer(after);
      await pollUntil(() => noticesShown() > 0, 10_000, 25, 'the unsent typing to be offered');
      expect(noticesShown()).toBe(1);
      expect(await copiesKept(name)).toEqual([`${SEED_MD}\nNEVER-TAKEN-3b7c\n`]);
      expect(shownText(after)).toBe(SEED_MD);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );

  test.each([{ window: 'closed' }, { window: 'left open' }] as const)(
    'typing its last server took but never wrote is offered, once, with the window $window',
    async ({ window }) => {
      const name = 'taken-not-written.md';
      const hold = createPublicationHold();
      const server = await serverFor(name, SEED_MD, hold.options);
      const before = await poolOn(server, name, { hearsSaves: 'before the page opens' });
      await pollUntil(() => writtenByTheServer(before), 10_000, 25, 'the server to vouch for it');
      hold.hold(name);
      typeParagraph(before, 'TAKEN-NOT-WRITTEN-8e41');
      await everythingKeptHasReachedTheServer(before);
      expect(writtenByTheServer(before)).toBe(false);

      if (window === 'closed') await quitTheApp(before);
      else server.killNetwork();
      const file = readTestDoc(server.contentDir, name);
      const next = await serverFor(name, file, window === 'closed' ? {} : { port: server.port });
      const after = window === 'closed' ? await poolOn(next, name) : before;

      await pollUntil(() => noticesShown() > 0, 20_000, 25, 'the unwritten typing to be offered');
      await everythingKeptHasReachedTheServer(after);
      expect(noticesShown()).toBe(1);
      expect(await copiesKept(name)).toEqual([`${SEED_MD}\nTAKEN-NOT-WRITTEN-8e41\n`]);
      expect(shownText(after)).toBe(SEED_MD);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );

  test(
    'text its last server took from elsewhere but never wrote is offered, though the page first opened with it',
    async () => {
      const name = 'opened-not-written.md';
      const hold = createPublicationHold();
      const server = await serverFor(name, SEED_MD, hold.options);
      const elsewhere = await createTestClient(server.port, name, {
        skipInvariantWatcher: true,
        resetOnCleanup: false,
        createOnStoreBacked: false,
      });
      cleanups.push(() => elsewhere.cleanup());
      hold.hold(name);
      elsewhere.ytext.insert(elsewhere.ytext.length, '\nFROM-ELSEWHERE-5b3e\n');
      await pollUntil(() => elsewhere.provider.unsyncedChanges === 0, 10_000, 25);
      const before = await poolOn(server, name, { hearsSaves: 'before the page opens' });
      expect(occurrences(shownText(before), 'FROM-ELSEWHERE-5b3e')).toBe(1);
      expect(readTestDoc(server.contentDir, name)).toBe(SEED_MD);
      await quitTheApp(before);

      const after = await poolOn(await serverFor(name, SEED_MD), name);

      await pollUntil(() => noticesShown() > 0, 20_000, 25, 'the unwritten text to be offered');
      expect(noticesShown()).toBe(1);
      expect(await copiesKept(name)).toEqual([`${SEED_MD}\nFROM-ELSEWHERE-5b3e\n`]);
      expect(shownText(after)).toBe(SEED_MD);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );

  test.each([
    { hearsSaves: 'before the page opens', typesAgain: true },
    { hearsSaves: 'before the page opens', typesAgain: false },
    { hearsSaves: 'once the page is open', typesAgain: false },
  ] as const)(
    'typing its last server never wrote is offered, once, though the window was reloaded and heard what was written $hearsSaves (typed again: $typesAgain)',
    async ({ hearsSaves, typesAgain }) => {
      const name = 'reloaded-not-written.md';
      const hold = createPublicationHold();
      const server = await serverFor(name, SEED_MD, hold.options);
      const before = await poolOn(server, name, { hearsSaves: 'before the page opens' });
      await pollUntil(() => writtenByTheServer(before), 10_000, 25, 'the server to vouch for it');
      hold.hold(name);
      typeParagraph(before, 'BEFORE-THE-RELOAD-27de');
      await everythingKeptHasReachedTheServer(before);
      await quitTheApp(before);
      const reloaded = await poolOn(server, name, { hearsSaves });
      if (typesAgain) typeParagraph(reloaded, 'AFTER-THE-RELOAD-c18b');
      await everythingKeptHasReachedTheServer(reloaded);
      await quitTheApp(reloaded);

      const after = await poolOn(await serverFor(name, readTestDoc(server.contentDir, name)), name);

      await pollUntil(() => noticesShown() > 0, 20_000, 25, 'the unwritten typing to be offered');
      await everythingKeptHasReachedTheServer(after);
      expect(noticesShown()).toBe(1);
      const typed = ['BEFORE-THE-RELOAD-27de', ...(typesAgain ? ['AFTER-THE-RELOAD-c18b'] : [])];
      expect(await copiesKept(name)).toEqual([`${SEED_MD}\n${typed.join('\n\n')}\n`]);
      expect(shownText(after)).toBe(SEED_MD);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );

  test(
    'typing its last server never took is offered, once, and the page reopens as saved, though its old copy cannot be cleared',
    async () => {
      const name = 'copy-not-cleared.md';
      const server = await serverFor(name, SEED_MD);
      const before = await poolOn(server, name);
      server.killNetwork();
      await pollUntil(() => before.getActive()?.syncState === 'disconnected', 5_000, 25);
      typeParagraph(before, 'KEPT-BESIDE-A-STUCK-COPY-1a9f');
      await quitTheApp(before);

      const next = await serverFor(name, readTestDoc(server.contentDir, name));
      const after = new ProviderPool(3, `ws://127.0.0.1:${next.port}/collab`, {
        persistenceFactory: (args) => {
          const persistence = createClientPersistence(args);
          persistence.clearData = () => Promise.reject(new Error('the delete is blocked'));
          return persistence;
        },
      });
      cleanups.push(() => after.dispose());
      await seedPoolServerInstanceId(next, after);
      after.open(name);
      after.setActive(name);

      await pollUntil(() => noticesShown() > 0, 10_000, 25, 'the unsent typing to be offered');
      await everythingKeptHasReachedTheServer(after);
      expect(await copiesKept(name)).toEqual([`${SEED_MD}\nKEPT-BESIDE-A-STUCK-COPY-1a9f\n`]);
      expect(noticesShown()).toBe(1);
      expect(shownText(after)).toBe(SEED_MD);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );

  test(
    'typing its last server wrote is not offered, though the file has changed elsewhere since',
    async () => {
      const name = 'written-then-changed.md';
      const server = await serverFor(name, SEED_MD);
      const before = await poolOn(server, name, { hearsSaves: 'before the page opens' });
      typeParagraph(before, 'WRITTEN-THEN-CHANGED-c95a');
      await pollUntil(
        () => writtenByTheServer(before) && before.getActive()?.provider.unsyncedChanges === 0,
        10_000,
        25,
        'the server to write the typing',
      );
      await quitTheApp(before);

      const changed = 'Rewritten by something else.\n';
      const after = await poolOn(await serverFor(name, changed), name);

      await everythingKeptHasReachedTheServer(after);
      expect(await copiesKept(name)).toEqual([]);
      expect(noticesShown()).toBe(0);
      expect(shownText(after)).toBe(changed);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );

  test(
    'a deletion its last server never took is offered, once, when it is reopened',
    async () => {
      const name = 'never-deleted.md';
      const server = await serverFor(name, SEED_MD);
      const before = await poolOn(server, name, { hearsSaves: 'before the page opens' });
      server.killNetwork();
      await pollUntil(() => before.getActive()?.syncState === 'disconnected', 5_000, 25);
      before.getActive()?.provider.document.getXmlFragment('default').delete(1, 1);
      await quitTheApp(before);

      const after = await poolOn(await serverFor(name, readTestDoc(server.contentDir, name)), name);

      await everythingKeptHasReachedTheServer(after);
      await pollUntil(() => noticesShown() > 0, 10_000, 25, 'the unsent deletion to be offered');
      expect(noticesShown()).toBe(1);
      expect(await copiesKept(name)).toEqual(['# Kept Doc\n']);
      expect(shownText(after)).toBe(SEED_MD);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );

  test(
    'typing its file already has is not offered, though the window closed before the saved copy caught up',
    async () => {
      const name = 'already-saved.md';
      const server = await serverFor(name, SEED_MD);
      const window: { confirmsStored: boolean; open: boolean } = {
        confirmsStored: true,
        open: true,
      };
      const persistenceFactory: typeof createClientPersistence = (args) => {
        const doc = copyOf(args.doc, () => window.open);
        const persistence = createClientPersistence({ ...args, doc });
        const confirm = persistence.recordConfirmedServerState?.bind(persistence);
        persistence.recordConfirmedServerState = async (state) => {
          if (window.confirmsStored) await confirm?.(state);
        };
        const store = persistence.storeUpdate.bind(persistence);
        persistence.storeUpdate = async (...update) => {
          if (window.open) await store(...update);
        };
        return persistence;
      };
      const before = await poolOn(server, name, {
        persistenceFactory,
        hearsSaves: 'before the page opens',
      });
      await everythingKeptHasReachedTheServer(before);
      typeParagraph(before, 'Typed just');
      const page = before.getActive()?.provider.document.getXmlFragment('default');
      const line = page?.get(page.length - 1);
      const text = line instanceof Y.XmlElement ? line.get(0) : undefined;
      if (!(text instanceof Y.XmlText)) throw new Error('the page lost the typed line');
      const stored = () =>
        readStoredDocument({
          branch: UNKNOWN_BRANCH_SENTINEL,
          documentPath: name,
          storageScope: localBrainScope(),
        });
      await pollUntil(
        async () => {
          const copy = await stored();
          const hasFirstWords = copy?.document.getText('source').toString().includes('Typed just');
          return copy !== null && hasFirstWords === true && isHeldByServer(copy);
        },
        10_000,
        25,
        'the saved copy to know the server took the first words',
      );
      window.confirmsStored = false;
      text.insert(text.length, ' before it close');
      await pollUntil(
        async () =>
          (await stored())?.document.getXmlFragment('default').toString().includes('it close') ===
          true,
        10_000,
        25,
        'the saved copy to hold most of the typing',
      );
      window.open = false;
      text.insert(text.length, 'd.');
      const saved = `${SEED_MD}\nTyped just before it closed.\n`;
      await pollUntil(
        () => readTestDoc(server.contentDir, name) === saved,
        10_000,
        25,
        'the file to have all of it',
      );
      before.dispose();
      const copy = await stored();
      expect(copy === null || isHeldByServer(copy)).toBe(false);

      const after = await poolOn(await serverFor(name, saved), name);

      await everythingKeptHasReachedTheServer(after);
      await pollUntil(
        async () => (await copiesKept(name)).length === 0,
        10_000,
        25,
        'nothing kept for typing the file has',
      );
      expect(noticesShown()).toBe(0);
      expect(shownText(after)).toBe(saved);
    },
    TWO_SERVERS_TWO_WINDOWS_MS,
  );
});
