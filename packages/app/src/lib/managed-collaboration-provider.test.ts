import {
  type HocuspocusProvider,
  type HocuspocusProviderWebsocketConfiguration,
  WebSocketStatus,
} from '@hocuspocus/provider';
import { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  type TestContext,
  test,
  vi,
} from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { createTestServer, type TestServer } from '../../tests/integration/test-harness';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import {
  type CollaborationProviderConfiguration,
  createCollaborationProvider,
  manageCollaborationProvider,
} from './managed-collaboration-provider';
import { waitForFirstSync } from './wait-for-first-sync.test-helper';

const BROWSER_TOKEN = JSON.stringify({ clientConnectionType: 'browser' });
const NO_SERVER = 'ws://127.0.0.1:1';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
});

beforeEach(() => server.settleLocalFiles());

afterAll(() => server.cleanup());

interface SessionOptions {
  readonly url?: string;
  readonly liveness?: CollaborationLiveness;
  readonly websocket?: Partial<HocuspocusProviderWebsocketConfiguration>;
}

function openSession(
  lifecycle: CollaborationLifecycle,
  { url = `${server.wsUrl}/collab`, liveness, websocket }: SessionOptions = {},
) {
  const session = new CollaborationSession(url, lifecycle, {
    websocket: { WebSocketPolyfill: WebSocket, ...websocket },
    liveness,
  });
  onTestFinished(() => session.dispose());
  return session;
}

function subscribe(
  session: CollaborationSession,
  purpose: string,
  configuration: Partial<CollaborationProviderConfiguration> = {},
): HocuspocusProvider {
  const provider = createCollaborationProvider(
    { token: BROWSER_TOKEN, name: `${purpose}-${crypto.randomUUID()}.md`, ...configuration },
    session,
  );
  onTestFinished(() => provider.destroy());
  return provider;
}

function until(state: () => boolean): Promise<void> {
  return expect.poll(state, { interval: 5 }).toBe(true);
}

async function suspendedLifecycle() {
  const lifecycle = new CollaborationLifecycle();
  lifecycle.register({ suspend: () => {}, resume: () => {} }, 0);
  await suspend(lifecycle);
  return lifecycle;
}

function suspend(lifecycle: CollaborationLifecycle) {
  lifecycle.setEnabled(true);
  lifecycle.suspendNow();
  return until(() => lifecycle.isSuspended);
}

function useFakeIntervals() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

function pingCadence(): CollaborationLiveness {
  const liveness = new CollaborationLiveness({ start: () => {}, stop: () => {} });
  liveness.setMode('ping');
  return liveness;
}

async function hiddenTabWithPeer(context: TestContext, liveness: CollaborationLiveness) {
  const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
  const session = openSession(lifecycle, { liveness });
  const system = subscribe(session, 'system');
  const document = subscribe(session, 'document');
  const managedSystem = manageCollaborationProvider(system, { connectedWhileHidden: true });
  const managedDocument = manageCollaborationProvider(document, {});
  const peer = subscribe(openSession(new CollaborationLifecycle()), 'peer', {
    name: system.configuration.name,
  });
  await waitForFirstSync(context, system, document, peer);
  const peerSees = () => peer.awareness?.getStates().get(system.document.clientID)?.user?.name;
  system.awareness?.setLocalState({ user: { name: 'Ada' } });
  await expect.poll(peerSees).toBe('Ada');
  let reconnects = 0;
  session.websocket.on('connect', () => {
    reconnects += 1;
  });
  lifecycle.setEnabled(true);
  lifecycle.setHidden(true);
  await until(() => managedDocument.suspended);
  return { lifecycle, system, managedSystem, document, peerSees, reconnects: () => reconnects };
}

describe('manageCollaborationProvider', () => {
  test.for(['at once', 'later'])(
    'a page opened while the window is suspended stays detached, whatever its barrier says, until the window returns %s',
    async (returns, context) => {
      const lifecycle = await suspendedLifecycle();
      const onSuspend = vi.fn();
      const provider = subscribe(openSession(lifecycle), 'late');
      const managed = manageCollaborationProvider(provider, {
        prepareSuspend: async () => false,
        onSuspend,
      });
      if (returns === 'later') {
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(managed.suspended).toBe(true);
        expect(provider.isAttached).toBe(false);
      }

      lifecycle.resume();
      await waitForFirstSync(context, provider);
      expect(provider.isAttached).toBe(true);
      expect(managed.suspended).toBe(false);
      expect(onSuspend).toHaveBeenCalledTimes(1);
    },
  );

  test('vetoes active session suspension when its barrier rejects', async (context) => {
    const lifecycle = new CollaborationLifecycle();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      warning.mockRestore();
    });
    const provider = subscribe(openSession(lifecycle), 'rejected');
    manageCollaborationProvider(provider, {
      prepareSuspend: () => Promise.reject(new Error('not ready')),
    });
    await waitForFirstSync(context, provider);

    lifecycle.setEnabled(true);
    lifecycle.suspendNow();
    await until(() => warning.mock.calls.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lifecycle.isSuspended).toBe(false);
    expect(provider.isAttached).toBe(true);
  });

  test('stops retries and frames while suspended, then reconnects with a fresh sync handshake', async (context) => {
    const lifecycle = new CollaborationLifecycle();
    const document = new Y.Doc();
    const session = openSession(lifecycle, {
      websocket: { delay: 10, initialDelay: 0, minDelay: 10, jitter: false },
    });
    const provider = subscribe(session, 'managed', { document });
    const managed = manageCollaborationProvider(provider, {});
    let sent = 0;
    let connections = 0;
    let syncs = 0;
    provider.on('outgoingMessage', () => {
      sent += 1;
    });
    session.websocket.on('connect', () => {
      connections += 1;
    });
    provider.on('synced', () => {
      syncs += 1;
    });
    await waitForFirstSync(context, provider);
    provider.awareness?.setLocalStateField('user', { name: 'Ada' });

    await suspend(lifecycle);
    await until(() => session.websocket.status === WebSocketStatus.Disconnected);
    const whileSuspended = { sent, connections };
    document.getText('content').insert(0, 'offline update');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect({ sent, connections }).toEqual(whileSuspended);
    expect(session.websocket.shouldConnect).toBe(false);
    expect(provider.isSynced).toBe(false);

    lifecycle.resume();
    await until(() => provider.isSynced);
    expect(managed.suspended).toBe(false);
    expect(connections).toBe(whileSuspended.connections + 1);
    expect(syncs).toBe(2);
    expect(provider.document).toBe(document);
    expect(provider.awareness?.getLocalState()).toEqual({ user: { name: 'Ada' } });

    const peer = subscribe(openSession(new CollaborationLifecycle()), 'peer', {
      name: provider.configuration.name,
    });
    await waitForFirstSync(context, peer);
    expect(peer.document.getText('content').toString()).toBe('offline update');
  });

  test('preserves the document and undo history across repeated suspension', async (context) => {
    const lifecycle = new CollaborationLifecycle();
    const document = new Y.Doc();
    const text = document.getText('content');
    const undoManager = new Y.UndoManager(text);
    const provider = subscribe(openSession(lifecycle), 'undo', { document });
    const managed = manageCollaborationProvider(provider, {});
    await waitForFirstSync(context, provider);
    text.insert(0, 'first');
    undoManager.stopCapturing();

    for (const value of [' second', ' third']) {
      await suspend(lifecycle);
      expect(managed.suspended).toBe(true);
      lifecycle.resume();
      await until(() => provider.isSynced);
      text.insert(text.length, value);
      undoManager.stopCapturing();
    }

    undoManager.undo();
    expect(text.toString()).toBe('first second');
    undoManager.undo();
    expect(text.toString()).toBe('first');
    expect(provider.document).toBe(document);
  });

  test('a provider allowed to stay connected keeps its socket while hidden under the liveness capability, withdrawing and restoring presence over it', async (context) => {
    const tab = await hiddenTabWithPeer(context, pingCadence());

    expect(tab.managedSystem.suspended).toBe(false);
    expect(tab.system.isAttached).toBe(true);
    expect(tab.system.configuration.websocketProvider.status).toBe(WebSocketStatus.Connected);
    expect(tab.system.awareness?.getLocalState()).toBeNull();
    await expect.poll(tab.peerSees).toBeUndefined();
    expect(tab.document.isAttached).toBe(false);

    tab.lifecycle.setHidden(false);

    await expect.poll(tab.peerSees).toBe('Ada');
    await until(() => tab.document.isSynced);
    expect(tab.reconnects()).toBe(0);
  });

  test('a provider kept connected while hidden detaches once the liveness capability is withdrawn', async (context) => {
    const liveness = pingCadence();
    const tab = await hiddenTabWithPeer(context, liveness);

    liveness.setMode(null);

    expect(tab.managedSystem.suspended).toBe(true);
    expect(tab.system.isAttached).toBe(false);
    expect(tab.system.configuration.websocketProvider.shouldConnect).toBe(false);

    tab.lifecycle.setHidden(false);
    await until(() => tab.system.isSynced);
    await expect.poll(tab.peerSees).toBe('Ada');
    expect(tab.reconnects()).toBe(1);
  });

  test('force sync runs in a visible window, stops while kept connected for a hidden one, and restarts on return', async () => {
    useFakeIntervals();
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const session = openSession(lifecycle, { url: NO_SERVER, liveness: pingCadence() });
    const provider = subscribe(session, 'quiet');
    const forceSync = vi.spyOn(provider, 'forceSync');
    manageCollaborationProvider(provider, { forceSyncInterval: 10, connectedWhileHidden: true });
    await vi.advanceTimersByTimeAsync(35);
    expect(forceSync).toHaveBeenCalledTimes(3);

    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(1);
    forceSync.mockClear();
    await vi.advanceTimersByTimeAsync(100);
    expect(forceSync).not.toHaveBeenCalled();
    expect(session.websocket.shouldConnect).toBe(true);

    lifecycle.setHidden(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(forceSync).toHaveBeenCalledTimes(1);
  });

  test('a page whose management ends is force-synced no more', async () => {
    useFakeIntervals();
    const session = openSession(new CollaborationLifecycle(), { url: NO_SERVER });
    const provider = subscribe(session, 'unmanaged');
    const managed = manageCollaborationProvider(provider, { forceSyncInterval: 10 });
    const forceSync = vi.spyOn(provider, 'forceSync');
    await vi.advanceTimersByTimeAsync(15);
    managed.dispose();
    await vi.advanceTimersByTimeAsync(30);
    expect(forceSync).toHaveBeenCalledTimes(1);
  });

  test('a destroyed page takes no part in a later suspension', async () => {
    const lifecycle = new CollaborationLifecycle();
    const provider = subscribe(openSession(lifecycle, { url: NO_SERVER }), 'destroyed');
    const onSuspend = vi.fn();
    const managed = manageCollaborationProvider(provider, { onSuspend });
    provider.destroy();
    await suspend(lifecycle);
    expect(onSuspend).not.toHaveBeenCalled();
    expect(managed.suspended).toBe(false);
  });

  test('respects document resume and force-sync eligibility on a shared connection', async (context) => {
    const lifecycle = new CollaborationLifecycle();
    const session = openSession(lifecycle);
    const visible = subscribe(session, 'visible');
    const hidden = subscribe(session, 'hidden');
    let canResume = true;
    let canForceSync = false;
    const forceSync = vi.spyOn(hidden, 'forceSync');
    const visibleManaged = manageCollaborationProvider(visible);
    const hiddenManaged = manageCollaborationProvider(hidden, {
      canResume: () => canResume,
      canForceSync: () => canForceSync,
      forceSyncInterval: 10,
    });
    await waitForFirstSync(context, visible, hidden);

    canResume = false;
    await suspend(lifecycle);
    lifecycle.resume();
    await until(() => visible.isSynced);
    expect(visibleManaged.suspended).toBe(false);
    expect(hiddenManaged.suspended).toBe(true);
    expect(hidden.isAttached).toBe(false);

    const physicalSocket = session.websocket.webSocket;
    canResume = true;
    hiddenManaged.resume();
    await until(() => hidden.isSynced);
    expect(forceSync).not.toHaveBeenCalled();
    canForceSync = true;
    await until(() => forceSync.mock.calls.length > 0);

    hiddenManaged.suspend();
    expect(visible.isAttached).toBe(true);
    expect(session.websocket.webSocket).toBe(physicalSocket);
    expect(session.websocket.shouldConnect).toBe(true);
  });

  test('drains one subscription while the lifecycle and its siblings stay suspended', async (context) => {
    const lifecycle = new CollaborationLifecycle();
    const session = openSession(lifecycle);
    const dirty = subscribe(session, 'dirty');
    const idle = subscribe(session, 'idle');
    const dirtyManaged = manageCollaborationProvider(dirty);
    const idleManaged = manageCollaborationProvider(idle);
    await waitForFirstSync(context, dirty, idle);
    await suspend(lifecycle);
    dirty.document.getText('content').insert(0, 'background edit');
    dirtyManaged.resume();
    await until(() => dirty.isSynced && dirty.unsyncedChanges === 0);
    expect(lifecycle.isSuspended).toBe(true);
    expect(idleManaged.suspended).toBe(true);
    expect(idle.isAttached).toBe(false);
    dirtyManaged.suspend();
    expect(session.websocket.shouldConnect).toBe(false);
    lifecycle.resume();
    await until(() => dirty.isSynced && idle.isSynced);
    expect(dirty.document.getText('content').toString()).toBe('background edit');
  });
});
