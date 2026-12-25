import { rmSync } from 'node:fs';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import * as decoding from 'lib0/decoding';
import { afterAll, afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import {
  createPageRequest,
  createTestServer,
  deletePageRequest,
  type TestServer,
} from '../../tests/integration/test-harness';
import { createWorkerSandbox } from '../../tests/stress/_helpers/worker-sandbox';
import {
  __reapTimedOutEntries,
  __resetSyncPromiseCache,
  getSyncTimeoutMs,
  syncPromise,
} from '../editor/sync-promise';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';

const BROWSER_TOKEN = JSON.stringify({ clientConnectionType: 'browser' });
const AUTH_FRAME = 2;
const FAST_RECONNECT = { initialDelay: 0, delay: 10, minDelay: 10, jitter: false };

const sandbox = createWorkerSandbox('ok-shared-subscription-');
let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ contentDir: sandbox.contentDir });
});

afterAll(async () => {
  try {
    await server.cleanup();
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
});

afterEach(__resetSyncPromiseCache);

function pageName(purpose: string): string {
  return `${purpose}-${crypto.randomUUID()}.md`;
}

function sourceOf(provider: HocuspocusProvider): Y.Text {
  return provider.document.getText('source');
}

function servedText(name: string): string | undefined {
  return server.hocuspocus.documents.get(name)?.getText('source').toString();
}

function refusalsOf(provider: HocuspocusProvider): string[] {
  const reasons: string[] = [];
  provider.on('authenticationFailed', ({ reason }: { reason: string }) => reasons.push(reason));
  return reasons;
}

async function connectSocket() {
  const socket = new HocuspocusProviderWebsocket({
    url: `${server.wsUrl}/collab`,
    WebSocketPolyfill: WebSocket,
    autoConnect: false,
    ...FAST_RECONNECT,
  });
  onTestFinished(() => socket.destroy());
  let opens = 0;
  socket.on('open', () => {
    opens += 1;
  });
  void socket.connect().catch(() => {});
  await expect.poll(() => opens).toBe(1);
  return {
    socket,
    opens: () => opens,
    subscribe(name: string, token: string | (() => Promise<string>) = BROWSER_TOKEN) {
      const provider = new HocuspocusProvider({
        websocketProvider: socket,
        name,
        document: new Y.Doc(),
        sessionAwareness: true,
        token,
      });
      onTestFinished(() => provider.destroy());
      provider.attach();
      return provider;
    },
  };
}

function openSession(lifecycle = new CollaborationLifecycle()) {
  const session = new CollaborationSession(`${server.wsUrl}/collab`, lifecycle, {
    websocket: { WebSocketPolyfill: WebSocket, ...FAST_RECONNECT },
  });
  onTestFinished(() => session.dispose());
  let opens = 0;
  session.websocket.on('open', () => {
    opens += 1;
  });
  return {
    session,
    opens: () => opens,
    subscribe(name: string) {
      const provider = session.createProvider({ token: BROWSER_TOKEN, name });
      onTestFinished(() => provider.destroy());
      return provider;
    },
  };
}

function holdServerWork(hook: 'onAuthenticate' | 'onLoadDocument', name: string) {
  const gate = Promise.withResolvers<void>();
  onTestFinished(() => gate.resolve());
  const work = { started: 0, finished: 0, release: () => gate.resolve() };
  server.hocuspocus.configuration.extensions.unshift({
    [hook]: async ({ documentName }: { documentName: string }) => {
      if (documentName !== name) return;
      work.started += 1;
      await gate.promise;
      work.finished += 1;
    },
  });
  return work;
}

async function expectStillLive(peer: HocuspocusProvider) {
  sourceOf(peer).insert(0, 'still live ');
  await expect.poll(() => servedText(peer.configuration.name)).toMatch(/^still live /);
}

test('identity withdrawal stops an established session immediately and retains its pending edits', async () => {
  const { session, subscribe } = openSession();
  const name = pageName('withdraw');
  const page = subscribe(name);
  await expect.poll(() => page.isSynced).toBe(true);
  sourceOf(page).insert(0, 'acknowledged');
  await expect.poll(() => servedText(name)).toBe('acknowledged');
  const served = server.hocuspocus.documents.get(name)?.getText('source');

  session.withdrawIdentity();
  sourceOf(page).insert(12, ' private pending edit');
  session.attach(page);
  session.resumeSubscription(page);
  page.forceSync();

  expect(page.isAttached).toBe(false);
  expect(session.websocket.shouldConnect).toBe(false);
  await expect
    .poll(() => session.websocket.webSocket?.readyState ?? WebSocket.CLOSED)
    .toBe(WebSocket.CLOSED);
  expect(served?.toString()).toBe('acknowledged');
  expect(sourceOf(page).toString()).toBe('acknowledged private pending edit');
});

test.each(['earlier', 'later'] as const)(
  'a second subscriber to a page joins it on the same socket, and releasing the %s one leaves the other live',
  async (released) => {
    const { subscribe, opens } = await connectSocket();
    const name = pageName('shared');
    const first = subscribe(name);
    await expect.poll(() => first.isSynced).toBe(true);
    sourceOf(first).insert(0, 'shared content');
    const second = subscribe(name);
    await expect.poll(() => second.isSynced).toBe(true);
    expect(sourceOf(second).toString()).toBe('shared content');

    const [gone, survivor] = released === 'earlier' ? [first, second] : [second, first];
    gone.detach();
    expect(gone.isSynced).toBe(false);
    sourceOf(survivor).insert(14, ' remains live');
    await expect.poll(() => servedText(name)).toBe('shared content remains live');
    server.hocuspocus.documents.get(name)?.getText('source').insert(0, 'server: ');
    await expect
      .poll(() => sourceOf(survivor).toString())
      .toBe('server: shared content remains live');
    expect(survivor.isSynced).toBe(true);
    expect(opens()).toBe(1);
  },
);

test('cancelled authentication cannot attach late or interrupt a healthy peer', async () => {
  const { subscribe, opens } = await connectSocket();
  const name = pageName('held-auth');
  const authentication = holdServerWork('onAuthenticate', name);
  const peer = subscribe(pageName('healthy'));
  await expect.poll(() => peer.isSynced).toBe(true);
  const held = subscribe(name);
  await expect.poll(() => authentication.started).toBe(1);
  held.detach();
  authentication.release();
  await expect.poll(() => authentication.finished).toBe(1);

  await expectStillLive(peer);
  expect(held.isAuthenticated).toBe(false);
  expect(held.isAttached).toBe(false);
  expect(server.hocuspocus.documents.has(name)).toBe(false);
  expect(opens()).toBe(1);
});

test('one cancelled waiter leaves a same-document load live for its peer', async () => {
  const { subscribe, opens } = await connectSocket();
  const name = pageName('shared-load');
  const load = holdServerWork('onLoadDocument', name);
  const embed = subscribe(name);
  const editor = subscribe(name);
  await expect.poll(() => load.started).toBe(1);
  embed.detach();
  load.release();
  await expect.poll(() => editor.isSynced).toBe(true);

  await expectStillLive(editor);
  expect(embed.isSynced).toBe(false);
  expect(load.started).toBe(1);
  expect(opens()).toBe(1);
});

test('a late token cannot authenticate a replacement attachment', async () => {
  const { socket, subscribe, opens } = await connectSocket();
  const gate = Promise.withResolvers<void>();
  let tokens = 0;
  let lateTokenReturned = false;
  const provider = subscribe(pageName('token'), async () => {
    tokens += 1;
    if (tokens === 1) {
      await gate.promise;
      lateTokenReturned = true;
    }
    return BROWSER_TOKEN;
  });
  const retiredKey = provider.effectiveName;
  provider.detach();
  provider.sessionId = crypto.randomUUID();
  provider.attach();
  await expect.poll(() => provider.isSynced).toBe(true);
  const send = vi.spyOn(socket.webSocket ?? expect.unreachable('the socket is open'), 'send');

  gate.resolve();
  await expect.poll(() => lateTokenReturned).toBe(true);
  await expectStillLive(provider);

  const sentTypes = send.mock.calls.map(([frame]) => {
    if (!(frame instanceof Uint8Array)) throw new Error('expected a binary frame');
    const decoder = decoding.createDecoder(new Uint8Array(frame));
    decoding.readVarString(decoder);
    return decoding.readVarUint(decoder);
  });
  expect(sentTypes).not.toHaveLength(0);
  expect(sentTypes).not.toContain(AUTH_FRAME);
  expect(provider.effectiveName).not.toBe(retiredKey);
  expect(provider.isAuthenticated).toBe(true);
  expect(socket.configuration.providerMap.size).toBe(1);
  expect(opens()).toBe(1);
});

test('a session suspends after offline page edits have synchronized', async () => {
  const lifecycle = new CollaborationLifecycle();
  lifecycle.setEnabled(true);
  const { session, subscribe } = openSession(lifecycle);
  const name = pageName('offline');
  const page = subscribe(name);
  await expect.poll(() => page.isSynced).toBe(true);

  session.websocket.disconnect();
  await expect.poll(() => session.websocket.webSocket).toBe(null);
  sourceOf(page).insert(0, 'An offline edit.\n');
  await session.websocket.connect();
  await expect.poll(() => page.isSynced).toBe(true);
  await expect.poll(() => servedText(name)).toBe('An offline edit.\n');

  lifecycle.suspendNow();
  await expect.poll(() => lifecycle.isSuspended).toBe(true);
  expect(page.isAttached).toBe(false);
  expect(session.websocket.shouldConnect).toBe(false);
});

test('one physical 1008 close independently resynchronizes every eligible subscription', async () => {
  const { session, subscribe, opens } = openSession();
  const name = pageName('recovery');
  const editor = subscribe(name);
  const embed = subscribe(name);
  const system = subscribe(pageName('system'));
  const allSynced = () => editor.isSynced && embed.isSynced && system.isSynced;
  await expect.poll(allSynced).toBe(true);
  sourceOf(editor).insert(0, 'before loss');
  await expect.poll(() => sourceOf(embed).toString()).toBe('before loss');

  const closed = new Promise<void>((resolve) =>
    session.websocket.on('close', () => {
      sourceOf(editor).insert(11, ' pending');
      sourceOf(system).insert(0, 'system pending');
      expect(editor.isSynced).toBe(false);
      expect(embed.isSynced).toBe(false);
      resolve();
    }),
  );
  session.websocket.webSocket?.close(1008, 'recoverable transport test');
  await closed;
  await expect.poll(opens).toBe(2);
  await expect.poll(allSynced).toBe(true);
  await expect.poll(() => sourceOf(embed).toString()).toBe('before loss pending');
  await expect.poll(() => servedText(system.configuration.name)).toBe('system pending');
  expect(session.websocket.configuration.providerMap.size).toBe(3);
});

test('a partially initialized failed load remains quarantined until observer cleanup finishes', async () => {
  const { subscribe, opens } = await connectSocket();
  const name = pageName('partial-load');
  const cleanup = Promise.withResolvers<void>();
  onTestFinished(() => cleanup.resolve());
  let loads = 0;
  let cleaning = false;
  let destroyed = false;
  server.hocuspocus.configuration.extensions.unshift({
    async onLoadDocument({ documentName, document }) {
      if (documentName !== name) return;
      loads += 1;
      if (loads !== 1) return;
      document.on('destroy', () => {
        destroyed = true;
      });
      throw new Error('partial initialization test');
    },
    async beforeUnloadDocument({ documentName }) {
      if (documentName !== name || loads !== 1) return;
      cleaning = true;
      await cleanup.promise;
    },
  });
  const failed = subscribe(name);
  await expect.poll(() => cleaning).toBe(true);
  failed.detach();
  const retry = subscribe(name);
  const refusals = refusalsOf(retry);
  await expect.poll(() => refusals).toContain('temporarily-unavailable');
  expect(loads).toBe(1);
  expect(destroyed).toBe(false);
  retry.detach();

  cleanup.resolve();
  await expect.poll(() => destroyed).toBe(true);
  await expect.poll(() => server.hocuspocus.loadingDocuments.has(name)).toBe(false);
  const fresh = subscribe(name);
  await expect.poll(() => fresh.isSynced).toBe(true);
  expect(loads).toBe(2);
  expect(opens()).toBe(1);
});

test('failed partial observer cleanup preserves quarantine and reports the error', async () => {
  const { subscribe } = await connectSocket();
  const name = pageName('cleanup-failure');
  const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => {
    reported.mockRestore();
  });
  let loads = 0;
  server.hocuspocus.configuration.extensions.unshift({
    async onLoadDocument({ documentName }) {
      if (documentName !== name) return;
      loads += 1;
      throw new Error('partial load');
    },
    async beforeUnloadDocument({ documentName }) {
      if (documentName === name) throw new Error('observer cleanup failed');
    },
  });
  const failed = subscribe(name);
  await expect.poll(() => reported.mock.calls.length).toBeGreaterThan(0);
  failed.detach();
  const refusals = refusalsOf(subscribe(name));
  await expect.poll(() => refusals).toContain('temporarily-unavailable');
  expect(loads).toBe(1);
  const quarantine = 'Hocuspocus: failed document cleanup quarantined';
  expect(reported.mock.calls.filter(([message]) => message === quarantine)).toEqual([
    [
      quarantine,
      {
        documentName: name,
        loadError: expect.objectContaining({ message: 'partial load' }),
        cleanupError: expect.objectContaining({ message: 'observer cleanup failed' }),
      },
    ],
  ]);
});

test('the readiness deadline cancels only its held attachment and Retry uses a fresh key', async () => {
  const { session, subscribe } = openSession();
  const name = pageName('timeout');
  const authentication = holdServerWork('onAuthenticate', name);
  const peer = subscribe(pageName('timeout-peer'));
  const held = subscribe(name);
  const failure = syncPromise(name, held).catch((error: Error) => error);
  await expect.poll(() => authentication.started === 1 && peer.isSynced).toBe(true);
  const retiredKey = held.effectiveName;

  expect(__reapTimedOutEntries(Date.now() + getSyncTimeoutMs() + 1)).toBe(1);
  expect(await failure).toMatchObject({ name: 'SyncTimeoutError' });
  expect(held.isAttached).toBe(false);
  expect(peer.isSynced).toBe(true);
  authentication.release();
  await expect.poll(() => authentication.finished).toBe(1);
  await expectStillLive(peer);
  expect(held.isAuthenticated).toBe(false);

  session.attach(held);
  await expect.poll(() => held.isSynced).toBe(true);
  expect(held.effectiveName).not.toBe(retiredKey);
  expect(session.websocket.configuration.providerMap.size).toBe(2);
});

test('permission denial and document deletion leave the healthy shared peer live', async () => {
  const { subscribe, opens } = await connectSocket();
  const healthy = subscribe(pageName('healthy-permission'));
  await expect.poll(() => healthy.isSynced).toBe(true);
  const deniedPath = pageName('denied');
  server.hocuspocus.configuration.extensions.unshift({
    async onAuthenticate({ documentName }) {
      if (documentName === deniedPath) throw new Error('permission denied');
    },
  });
  const denied = subscribe(deniedPath);
  const refusals = refusalsOf(denied);
  await expect.poll(() => refusals).toEqual(['permission-denied']);
  expect(denied.isSynced).toBe(false);
  expect(server.hocuspocus.documents.has(deniedPath)).toBe(false);

  const deletedPath = pageName('deleted');
  const created = await createPageRequest(server, { path: deletedPath });
  expect(created.status, await created.clone().text()).toBe(201);
  const deleted = subscribe(deletedPath);
  await expect.poll(() => deleted.isSynced).toBe(true);
  let closed = false;
  deleted.on('close', () => {
    closed = true;
  });
  const removed = await deletePageRequest(server, deletedPath);
  expect(removed.status).toBe(200);
  await expect.poll(() => closed).toBe(true);

  await expectStillLive(healthy);
  expect(healthy.isSynced).toBe(true);
  expect(opens()).toBe(1);
});

test('a session retries a retired load without interrupting its healthy peer or starting a second load', async () => {
  const { session, subscribe, opens } = openSession();
  const name = pageName('automatic-retry');
  const load = holdServerWork('onLoadDocument', name);
  const held = subscribe(name);
  const peer = subscribe(pageName('retry-peer'));
  const refusals = refusalsOf(held);
  await expect.poll(() => load.started === 1 && peer.isSynced).toBe(true);
  const retiredKey = held.effectiveName;
  session.detach(held);
  session.attach(held);
  const ready = syncPromise(name, held);
  await expect.poll(() => refusals.length).toBeGreaterThanOrEqual(2);
  expect(new Set(refusals)).toEqual(new Set(['temporarily-unavailable']));
  expect(load.started).toBe(1);
  expect(held.isSynced).toBe(false);
  sourceOf(held).insert(0, 'edit retained through retry');
  await expectStillLive(peer);

  load.release();
  await ready;
  await expect.poll(() => servedText(name)).toBe('edit retained through retry');
  expect(held.effectiveName).not.toBe(retiredKey);
  expect(load.started).toBe(2);
  expect(opens()).toBe(1);
});
