import { type HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import { crowdSpread } from '@inkeep/openknowledge-core/collaboration-reconnect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { CLOUD_DISCONNECT_NOTICE_MS } from './cloud-connection-copy';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { applyCloudReconnectBackoff } from './collaboration-reconnect';
import { CollaborationSession } from './collaboration-session';
import { createCollaborationProvider } from './managed-collaboration-provider';

const CLOUD_PAGE = '/projects/9b89488d-c34f-438e-97d3-c661a3ab8ebc/all-hands';
const LOCAL_PAGE = '/';
const COLLAB_URL = 'wss://cloud.example/projects/9b89488d-c34f-438e-97d3-c661a3ab8ebc/collab';
const PING_FRAME = 9;
const NEW_SIGN_IN = { code: 1008, reason: COLLABORATION_CLOSE_REASON.authenticationRefresh };
const LONG_AFTER_CONNECTING_MS = 60_000;

type Listener = (event: unknown) => void;

class FakeSocket {
  static readonly created: FakeSocket[] = [];
  readonly createdAt = Date.now();
  binaryType = 'blob';
  readyState = 0;
  private readonly listeners = new Map<string, Set<Listener>>();

  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.created.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(): void {}

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.dispatch('close', { code: 1000, reason: '' }));
  }

  accept(): void {
    this.readyState = 1;
    this.dispatch('open', {});
    this.dispatch('message', { data: new Uint8Array([PING_FRAME]).buffer });
  }

  drop(event = { code: 1006, reason: '' }): void {
    this.readyState = 3;
    this.dispatch('close', event);
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function latestSocket(): FakeSocket {
  const socket = FakeSocket.created.at(-1);
  if (socket === undefined) throw new Error('No socket was opened');
  return socket;
}

function windowAt(pathname: string) {
  return Object.assign(new EventTarget(), {
    location: { pathname },
    CustomEvent: globalThis.CustomEvent,
  });
}

const transports: HocuspocusProviderWebsocket[] = [];
const providers: HocuspocusProvider[] = [];
const sessions: CollaborationSession[] = [];

function connectedCloudTransport(spreadMs: () => number | undefined = () => undefined): {
  transport: HocuspocusProviderWebsocket;
  socket: FakeSocket;
} {
  const transport = new HocuspocusProviderWebsocket({
    url: COLLAB_URL,
    WebSocketPolyfill: FakeSocket,
    autoConnect: false,
  });
  transports.push(transport);
  applyCloudReconnectBackoff(transport, spreadMs);
  void transport.connect();
  const socket = latestSocket();
  socket.accept();
  return { transport, socket };
}

async function advanceUntilNextSocket(before = FakeSocket.created.length): Promise<FakeSocket> {
  while (FakeSocket.created.length === before) await vi.advanceTimersToNextTimerAsync();
  return latestSocket();
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.created.length = 0;
  vi.stubGlobal('window', windowAt(CLOUD_PAGE));
});

afterEach(() => {
  for (const provider of providers.splice(0)) provider.destroy();
  for (const session of sessions.splice(0)) session.dispose();
  for (const transport of transports.splice(0)) transport.destroy();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('cloud collaboration reconnects', () => {
  test.each([
    { random: 0, reconnectsAfterMs: 1_000 },
    { random: 0.999, reconnectsAfterMs: 8_992 },
  ])(
    'with Math.random() at $random, a socket the server dropped reconnects after $reconnectsAfterMs ms',
    async ({ random, reconnectsAfterMs }) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      const { socket } = connectedCloudTransport();
      const droppedAt = Date.now();

      socket.drop();
      await vi.advanceTimersByTimeAsync(reconnectsAfterMs - 1);
      expect(FakeSocket.created).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(FakeSocket.created).toHaveLength(2);
      expect(latestSocket().createdAt - droppedAt).toBe(reconnectsAfterMs);
    },
  );

  test.each([
    { random: 0.999, expected: [999, 1_998, 3_996, 7_992, 7_992] },
    { random: 0, expected: [0, 0, 0, 0, 0] },
  ])(
    'with Math.random() at $random, failed reconnect attempts wait $expected ms',
    async ({ random, expected }) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      connectedCloudTransport().socket.drop();
      let attempt = await advanceUntilNextSocket();

      const waits: number[] = [];
      while (waits.length < expected.length) {
        const failedAt = Date.now();
        attempt.drop();
        attempt = await advanceUntilNextSocket();
        waits.push(attempt.createdAt - failedAt);
      }

      expect(waits).toEqual(expected);
    },
  );

  test('a socket the server closed for a new sign-in reconnects at once', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { socket } = connectedCloudTransport();
    await vi.advanceTimersByTimeAsync(LONG_AFTER_CONNECTING_MS);

    socket.drop(NEW_SIGN_IN);
    await vi.advanceTimersByTimeAsync(0);

    expect(FakeSocket.created).toHaveLength(2);
    latestSocket().accept();
    await vi.advanceTimersByTimeAsync(LONG_AFTER_CONNECTING_MS);
    expect(FakeSocket.created).toHaveLength(2);
  });

  test('when the dial after a new sign-in fails, the next ones back off', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { socket } = connectedCloudTransport();
    await vi.advanceTimersByTimeAsync(LONG_AFTER_CONNECTING_MS);
    socket.drop(NEW_SIGN_IN);
    let attempt = await advanceUntilNextSocket();

    const waits: number[] = [];
    while (waits.length < 3) {
      const failedAt = Date.now();
      attempt.drop();
      attempt = await advanceUntilNextSocket();
      waits.push(attempt.createdAt - failedAt);
    }

    expect(waits).toEqual([999, 1_998, 3_996]);
  });

  test('a server that closes every new socket for a new sign-in is not dialed in a loop', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { socket } = connectedCloudTransport();
    await vi.advanceTimersByTimeAsync(LONG_AFTER_CONNECTING_MS);
    socket.drop(NEW_SIGN_IN);
    const again = await advanceUntilNextSocket();
    again.accept();

    const closedAt = Date.now();
    again.drop(NEW_SIGN_IN);

    expect((await advanceUntilNextSocket()).createdAt - closedAt).toBe(5_000);
  });

  test('a page that connects again by itself during that close is not dialed twice', async () => {
    const { transport, socket } = connectedCloudTransport();
    await vi.advanceTimersByTimeAsync(LONG_AFTER_CONNECTING_MS);
    transport.on('disconnect', () => {
      void transport.connect();
    });

    socket.drop(NEW_SIGN_IN);
    await vi.advanceTimersByTimeAsync(0);

    expect(FakeSocket.created).toHaveLength(2);
  });

  test('a socket closed for a new sign-in after its page let go stays closed', async () => {
    const { transport, socket } = connectedCloudTransport();
    await vi.advanceTimersByTimeAsync(LONG_AFTER_CONNECTING_MS);
    transport.on('disconnect', () => {
      transport.shouldConnect = false;
    });

    socket.drop(NEW_SIGN_IN);
    await vi.advanceTimersByTimeAsync(LONG_AFTER_CONNECTING_MS);

    expect(FakeSocket.created).toHaveLength(1);
  });

  test('an intentional disconnect reconnects at once, and only a drop by the server waits', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { transport } = connectedCloudTransport();

    transport.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    void transport.connect();
    expect(FakeSocket.created).toHaveLength(2);
    expect(latestSocket().createdAt).toBe(FakeSocket.created[0]?.createdAt);

    latestSocket().accept();
    const droppedAt = Date.now();
    latestSocket().drop();
    const reconnected = await advanceUntilNextSocket();

    expect(reconnected.createdAt - droppedAt).toBe(5_000);
  });

  test.each([
    { project: 'cloud', page: CLOUD_PAGE, reconnectsAfterMs: 5_000 },
    { project: 'local', page: LOCAL_PAGE, reconnectsAfterMs: 1_000 },
  ])(
    'a $project collaboration provider reconnects $reconnectsAfterMs ms after the server drops it',
    async ({ page, reconnectsAfterMs }) => {
      vi.stubGlobal('window', windowAt(page));
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const session = new CollaborationSession(COLLAB_URL, new CollaborationLifecycle(), {
        websocket: { WebSocketPolyfill: FakeSocket },
      });
      sessions.push(session);
      const provider = createCollaborationProvider(
        { name: 'all-hands', document: new Y.Doc() },
        session,
      );
      providers.push(provider);
      await vi.advanceTimersByTimeAsync(0);
      latestSocket().accept();
      const droppedAt = Date.now();

      latestSocket().drop();
      const reconnected = await advanceUntilNextSocket();

      expect(reconnected.createdAt - droppedAt).toBe(reconnectsAfterMs);
    },
  );
});

describe('a cloud window that was told how many windows share the brain', () => {
  test.each([
    { told: 1_000, within: 1_999 },
    { told: 8_000, within: 8_992 },
    { told: undefined, within: 8_992 },
  ])('to spread over $told ms, comes back within $within ms', async ({ told, within }) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { socket } = connectedCloudTransport(() => told);
    const droppedAt = Date.now();

    socket.drop();

    expect((await advanceUntilNextSocket()).createdAt - droppedAt).toBe(within);
  });

  test('is back before the app says it is offline, however many they are', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1 - Number.EPSILON);
    const { socket } = connectedCloudTransport(() => crowdSpread(1_000_000).spreadMs);
    const droppedAt = Date.now();

    socket.drop();

    expect((await advanceUntilNextSocket()).createdAt - droppedAt).toBeLessThan(
      CLOUD_DISCONNECT_NOTICE_MS,
    );
  });

  test('dials when it was due, however often its pages connect meanwhile', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { transport, socket } = connectedCloudTransport(() => 8_000);
    const droppedAt = Date.now();

    socket.drop();
    for (let turned = 0; turned < 3; turned += 1) {
      await vi.advanceTimersByTimeAsync(2_500);
      void transport.connect();
    }

    expect((await advanceUntilNextSocket()).createdAt - droppedAt).toBe(8_992);
  });

  test('dials at once when a page connects between dials that failed', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { transport, socket } = connectedCloudTransport(() => 8_000);
    socket.drop();
    (await advanceUntilNextSocket()).drop();

    void transport.connect();
    await vi.advanceTimersByTimeAsync(0);

    expect(FakeSocket.created).toHaveLength(3);
  });

  test('dials at once when its page let go during the wait and comes back', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { transport, socket } = connectedCloudTransport(() => 8_000);
    socket.drop();
    await vi.advanceTimersByTimeAsync(3_000);
    transport.disconnect();

    void transport.connect();
    await vi.advanceTimersByTimeAsync(0);

    expect(FakeSocket.created).toHaveLength(2);
  });

  test('in a small team dials at once when the network returns', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { transport, socket } = connectedCloudTransport(() => 1_000);
    socket.drop();
    await vi.advanceTimersByTimeAsync(500);

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);

    expect(FakeSocket.created).toHaveLength(2);
    latestSocket().accept();
    transport.destroy();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.created).toHaveLength(2);
  });

  test('in a small team dials at once each time the network returns, also after a dial that failed', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { socket } = connectedCloudTransport(() => 1_000);
    socket.drop();
    for (const dials of [2, 3]) {
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeSocket.created).toHaveLength(dials);
      latestSocket().drop();
    }
  });

  test('in a crowd takes a random moment of its spread when the network returns, never later than it was due', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { socket } = connectedCloudTransport(() => 8_000);
    const droppedAt = Date.now();
    socket.drop();
    await vi.advanceTimersByTimeAsync(3_000);
    window.dispatchEvent(new Event('online'));
    random.mockReturnValue(0.25);
    window.dispatchEvent(new Event('online'));

    expect((await advanceUntilNextSocket()).createdAt - droppedAt).toBe(5_000);

    latestSocket().accept();
    random.mockReturnValue(0.5);
    const droppedAgainAt = Date.now();
    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(3_000);
    window.dispatchEvent(new Event('online'));
    expect((await advanceUntilNextSocket()).createdAt - droppedAgainAt).toBe(5_000);
  });

  test('dials at once when its tab is shown again, not when it is hidden', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { socket } = connectedCloudTransport(() => 8_000);
    socket.drop();
    for (const [visibilityState, dials] of [
      ['hidden', 1],
      ['visible', 2],
    ] as const) {
      Object.assign(window, { document: { visibilityState } });
      window.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeSocket.created).toHaveLength(dials);
    }
  });
});
