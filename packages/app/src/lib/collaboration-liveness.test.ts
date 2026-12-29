import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  CollaborationLiveness,
  LIVENESS_IDLE_MS,
  LIVENESS_TICK_MS,
} from '@inkeep/openknowledge-core/collaboration-liveness';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import { AWARENESS_FRAME, fakeCollabSockets } from './fake-collab-socket.test-helper';
import { createCollaborationProvider } from './managed-collaboration-provider';

class ManualTicker {
  starts = 0;
  stops = 0;
  private onTick: (() => void) | null = null;
  start(onTick: () => void): void {
    this.starts += 1;
    this.onTick = onTick;
  }
  stop(): void {
    this.stops += 1;
    this.onTick = null;
  }
  get running(): boolean {
    return this.onTick !== null;
  }
  fire(): void {
    this.onTick?.();
  }
}

vi.hoisted(() => {
  vi.useFakeTimers();
});

const providers: HocuspocusProvider[] = [];

afterEach(() => {
  for (const provider of providers.splice(0)) provider.destroy();
});

function sessionProvider(Socket: unknown, liveness: CollaborationLiveness): HocuspocusProvider {
  const session = new CollaborationSession(
    'wss://cloud.test/projects/p/collab',
    new CollaborationLifecycle(),
    { websocket: { WebSocketPolyfill: Socket }, liveness },
  );
  const provider = createCollaborationProvider({ name: 'liveness-doc' }, session);
  provider.on('destroy', () => session.dispose());
  providers.push(provider);
  return provider;
}

async function connectedProvider(liveness: CollaborationLiveness) {
  const { Socket, latest } = fakeCollabSockets();
  const provider = sessionProvider(Socket, liveness);
  await vi.waitFor(() => latest());
  const socket = latest();
  socket.open();
  await vi.waitFor(() => expect(provider.isAuthenticated || socket.sent.length >= 2).toBe(true));
  socket.receive('1');
  return { provider, socket };
}

function idleFor(ms: number, ticker: ManualTicker): void {
  for (let elapsed = 0; elapsed < ms; elapsed += LIVENESS_TICK_MS) {
    vi.advanceTimersByTime(LIVENESS_TICK_MS);
    ticker.fire();
  }
}

function enabledLiveness() {
  const ticker = new ManualTicker();
  const liveness = new CollaborationLiveness(ticker);
  liveness.setMode('ping');
  return { ticker, liveness };
}

function remoteState(state: Record<string, unknown>): Uint8Array {
  const peer = new Awareness(new Y.Doc());
  peer.setLocalState(state);
  const update = encodeAwarenessUpdate(peer, [peer.clientID]);
  peer.destroy();
  return update;
}

describe('collaboration liveness pings', () => {
  test('pings an open socket only once it has heard nothing for the idle window', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { socket } = await connectedProvider(liveness);
    const before = socket.sent.length;

    vi.advanceTimersByTime(LIVENESS_IDLE_MS - 1);
    ticker.fire();
    expect(socket.sent.slice(before)).toEqual([]);

    vi.advanceTimersByTime(1);
    ticker.fire();
    expect(socket.sent.slice(before)).toEqual(['ok-ping']);

    socket.receive('1');
    vi.advanceTimersByTime(LIVENESS_TICK_MS);
    ticker.fire();
    expect(socket.sent.slice(before)).toEqual(['ok-ping']);
  });

  test('answered pings keep a quiet socket open past the provider timeout', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    const closes: unknown[] = [];
    provider.configuration.websocketProvider.on('close', (event: unknown) => closes.push(event));

    idleFor(120_000, ticker);

    expect(closes).toEqual([]);
    expect(socket.readyState).toBe(1);
    expect(provider.configuration.websocketProvider.status).toBe('connected');
    expect(socket.sentKinds().filter((kind) => kind === 'text:ok-ping').length).toBe(
      120_000 / LIVENESS_IDLE_MS,
    );
  });

  test('the same quiet socket is closed by the provider timeout without the capability', async () => {
    const ticker = new ManualTicker();
    const liveness = new CollaborationLiveness(ticker);
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    const closes: unknown[] = [];
    provider.configuration.websocketProvider.on('close', (event: unknown) => closes.push(event));

    idleFor(60_000, ticker);

    expect(ticker.starts).toBe(0);
    expect(socket.sentKinds()).not.toContain('text:ok-ping');
    expect(closes.length).toBeGreaterThan(0);
  });

  test('never pings a socket that is still connecting or has not heard from the server', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { Socket, latest } = fakeCollabSockets();
    sessionProvider(Socket, liveness);
    await vi.waitFor(() => latest());
    const socket = latest();

    idleFor(LIVENESS_IDLE_MS * 2, ticker);
    expect(socket.sent).toEqual([]);

    socket.open();
    idleFor(LIVENESS_IDLE_MS, ticker);
    expect(socket.sentKinds()).not.toContain('text:ok-ping');
  });

  test('runs its ticker only while the capability is on and a provider is tracked', async () => {
    const ticker = new ManualTicker();
    const liveness = new CollaborationLiveness(ticker);
    const { provider } = await connectedProvider(liveness);
    expect(ticker.running).toBe(false);

    liveness.setMode('ping');
    expect(ticker.running).toBe(true);

    providers.splice(providers.indexOf(provider), 1);
    provider.destroy();
    expect(ticker.running).toBe(false);
  });

  test('turns itself off for the page when a pinged socket is closed as an unknown frame', async () => {
    const ticker = new ManualTicker();
    const refusals: number[] = [];
    const liveness = new CollaborationLiveness(ticker, {
      onUnansweredPing: () => refusals.push(1),
    });
    liveness.setMode('ping');
    const { socket } = await connectedProvider(liveness);

    idleFor(LIVENESS_IDLE_MS, ticker);
    expect(socket.sentKinds()).toContain('text:ok-ping');
    socket.closeFromServer(1009, 'OK Cloud message limit exceeded');

    expect(liveness.enabled).toBe(false);
    expect(refusals).toEqual([1]);
    liveness.setMode('ping');
    expect(liveness.enabled).toBe(false);
  });

  test('stays on when the socket that closes with 1009 had answered its ping', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { socket } = await connectedProvider(liveness);
    socket.answerPings = true;

    idleFor(LIVENESS_IDLE_MS, ticker);
    socket.closeFromServer(1009, 'OK Cloud message limit exceeded');

    expect(liveness.enabled).toBe(true);
  });
});

describe('collaboration liveness awareness', () => {
  test.each([
    ['a person alone', { user: { name: 'Ada' } }, null],
    ['a watcher beside another watcher', { watching: true }, { watching: true }],
    [
      'a person beside a server state without a user',
      { user: { name: 'Ada' }, humanPresence: { currentDoc: 'a' } },
      { agentPresence: { agent: {} } },
    ],
  ])('%s is not renewed, so an idle socket carries only pings', async (_label, local, remote) => {
    const { ticker, liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    const awareness = provider.awareness;
    if (!awareness) throw new Error('expected awareness');
    awareness.setLocalState(local);
    const before = socket.sent.length;

    if (remote !== null) applyAwarenessUpdate(awareness, remoteState(remote), provider);
    idleFor(25_000, ticker);

    expect(
      socket
        .sentKinds()
        .slice(before)
        .filter((kind) => kind !== 'text:ok-ping'),
    ).toEqual([]);
  });

  test.each([
    ['a person answers another person', { user: { name: 'Ada' } }, { user: { name: 'Grace' } }],
    [
      'a person answers someone watching without a name',
      { user: { name: 'Ada' } },
      { watching: true },
    ],
    [
      'someone watching without a name answers a person',
      { watching: true },
      { user: { name: 'Grace' } },
    ],
  ])('%s at once and renews while they stay', async (_label, local, remote) => {
    const { ticker, liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    const awareness = provider.awareness;
    if (!awareness) throw new Error('expected awareness');
    awareness.setLocalState(local);
    idleFor(30_000, ticker);
    const beforePeer = socket.sent.length;

    applyAwarenessUpdate(awareness, remoteState(remote), provider);

    expect(socket.sentKinds().slice(beforePeer)).toEqual([AWARENESS_FRAME]);
    const afterAnnounce = socket.sent.length;
    idleFor(20_000, ticker);
    expect(socket.sentKinds().slice(afterAnnounce)).toContain(AWARENESS_FRAME);
  });

  const PERSON = { user: { name: 'Ada' } };
  const WATCHER = { watching: true };
  const SERVER = { agentPresence: { agent: {} } };
  test.each([
    ['a person among 20 people answers', PERSON, { people: 20, watchers: 0 }, [AWARENESS_FRAME]],
    ['a person among 21 people does not answer', PERSON, { people: 21, watchers: 0 }, []],
    [
      'a watcher beside a person and 20 watchers does not',
      WATCHER,
      { people: 1, watchers: 20 },
      [],
    ],
    [
      'a watcher among 21 watchers answers the first person',
      WATCHER,
      { people: 0, watchers: 21 },
      [AWARENESS_FRAME],
    ],
  ])('%s when somebody else arrives', async (_label, local, { people, watchers }, answer) => {
    const { liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness);
    const awareness = provider.awareness;
    if (!awareness) throw new Error('expected awareness');
    for (const state of [
      SERVER,
      ...Array.from({ length: people }, () => PERSON),
      ...Array.from({ length: watchers }, () => WATCHER),
    ])
      applyAwarenessUpdate(awareness, remoteState(state), provider);
    awareness.setLocalState(local);
    const beforeNewcomer = socket.sent.length;

    applyAwarenessUpdate(awareness, remoteState({ user: { name: 'Grace' } }), provider);

    expect(socket.sentKinds().slice(beforeNewcomer)).toEqual(answer);
  });

  test('without the capability a lone state renews and a new peer gets no extra announcement', async () => {
    const ticker = new ManualTicker();
    const liveness = new CollaborationLiveness(ticker);
    const { provider, socket } = await connectedProvider(liveness);
    const awareness = provider.awareness;
    if (!awareness) throw new Error('expected awareness');
    awareness.setLocalState({ user: { name: 'Ada' } });
    const beforePeer = socket.sent.length;

    applyAwarenessUpdate(awareness, remoteState({ user: { name: 'Grace' } }), provider);
    expect(socket.sent.length).toBe(beforePeer);

    vi.advanceTimersByTime(20_000);
    expect(socket.sentKinds().slice(beforePeer)).toContain(AWARENESS_FRAME);
  });
});
