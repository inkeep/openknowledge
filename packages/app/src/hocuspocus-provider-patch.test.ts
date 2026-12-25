import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { UNCONNECTED_SOCKET } from '@/test-utils/hocuspocus-provider.test-helper';

const RECONNECT_DELAY_MS = 1_000;
const SILENCE_LIMIT_MS = 10_000;
const FORCED_CLOSE = { event: { code: 4408, reason: 'forced' } };

class OwnedWebSocket {
  static instances: OwnedWebSocket[] = [];
  readonly listeners = new Map<string, Set<(payload: unknown) => void>>();
  readonly url: string;
  readyState = 0;
  binaryType = 'arraybuffer';
  identifier = '';
  closed = false;

  constructor(url: string) {
    this.url = url;
    OwnedWebSocket.instances.push(this);
  }

  addEventListener(name: string, handler: (payload: unknown) => void): void {
    const handlers = this.listeners.get(name) ?? new Set();
    handlers.add(handler);
    this.listeners.set(name, handlers);
  }

  removeEventListener(name: string, handler: (payload: unknown) => void): void {
    this.listeners.get(name)?.delete(handler);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  emit(name: string, payload: unknown = {}): void {
    for (const handler of this.listeners.get(name) ?? []) handler(payload);
  }
}

beforeEach(() => {
  OwnedWebSocket.instances = [];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

async function openConnection() {
  const websocket = new HocuspocusProviderWebsocket({
    url: 'ws://localhost:1/collab',
    autoConnect: false,
    WebSocketPolyfill: OwnedWebSocket,
    messageReconnectTimeout: SILENCE_LIMIT_MS,
    delay: RECONNECT_DELAY_MS,
    initialDelay: 0,
    minDelay: RECONNECT_DELAY_MS,
    maxDelay: RECONNECT_DELAY_MS,
    jitter: false,
    maxAttempts: 1,
  });
  onTestFinished(() => {
    websocket.destroy();
  });
  void websocket.connect();
  await Promise.resolve();
  const [socket] = OwnedWebSocket.instances;
  if (socket === undefined) throw new Error('the provider opened no socket');
  socket.emit('open', {});
  socket.emit('message', { data: new Uint8Array([9]).buffer });
  await Promise.resolve();
  return { websocket, socket };
}

test('a connection that goes silent and never finishes closing is reported closed to its listeners, then opened again', async () => {
  const { websocket, socket } = await openConnection();
  const closes: unknown[] = [];
  websocket.on('close', (payload: unknown) => closes.push(payload));

  websocket.lastMessageReceived = 1;
  await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS * 0.3);
  expect(socket.closed).toBe(true);
  expect(closes).toEqual([FORCED_CLOSE]);

  await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
  expect(OwnedWebSocket.instances).toHaveLength(2);
});

test('leaving while a dropped connection waits to reconnect opens no further socket', async () => {
  const { websocket, socket } = await openConnection();
  const timersBeforeClose = vi.getTimerCount();
  socket.emit('close', { code: 1006, reason: 'fixture-drop' });
  expect(vi.getTimerCount() - timersBeforeClose, 'the drop queues one reconnect').toBe(1);

  websocket.destroy();
  await vi.runOnlyPendingTimersAsync();

  expect(OwnedWebSocket.instances).toHaveLength(1);
  expect(websocket.shouldConnect).toBe(false);
});

test('a page announces that it synced once, and does not announce losing sync', () => {
  const provider = new HocuspocusProvider({ ...UNCONNECTED_SOCKET, name: 'edge-gate' });
  onTestFinished(() => provider.destroy());
  const seen: unknown[] = [];
  provider.on('synced', (payload: unknown) => seen.push(payload));

  provider.synced = true;
  provider.synced = true;
  provider.synced = false;

  expect(seen).toEqual([{ state: true }]);
});
