import { type HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { applyCollaborationReconnectBackoff } from '@inkeep/openknowledge-core/collaboration-reconnect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import { createCollaborationProvider } from './managed-collaboration-provider';

const CLOUD_PAGE = '/projects/9b89488d-c34f-438e-97d3-c661a3ab8ebc/all-hands';
const LOCAL_PAGE = '/';
const COLLAB_URL = 'wss://cloud.example/projects/9b89488d-c34f-438e-97d3-c661a3ab8ebc/collab';
const PING_FRAME = 9;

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

  drop(): void {
    this.readyState = 3;
    this.dispatch('close', { code: 1006, reason: '' });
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

const transports: HocuspocusProviderWebsocket[] = [];
const providers: HocuspocusProvider[] = [];
const sessions: CollaborationSession[] = [];

function connectedCloudTransport(): { transport: HocuspocusProviderWebsocket; socket: FakeSocket } {
  const transport = new HocuspocusProviderWebsocket({
    url: COLLAB_URL,
    WebSocketPolyfill: FakeSocket,
    autoConnect: false,
  });
  transports.push(transport);
  applyCollaborationReconnectBackoff(transport);
  void transport.connect();
  const socket = latestSocket();
  socket.accept();
  return { transport, socket };
}

async function advanceUntilNextSocket(): Promise<FakeSocket> {
  const before = FakeSocket.created.length;
  while (FakeSocket.created.length === before) await vi.advanceTimersToNextTimerAsync();
  return latestSocket();
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.created.length = 0;
  vi.stubGlobal('window', {
    location: { pathname: CLOUD_PAGE },
    dispatchEvent: () => true,
    CustomEvent: globalThis.CustomEvent,
  });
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
      vi.stubGlobal('window', {
        location: { pathname: page },
        dispatchEvent: () => true,
        CustomEvent: globalThis.CustomEvent,
      });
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
