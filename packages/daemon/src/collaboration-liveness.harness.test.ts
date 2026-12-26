import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import {
  awaitFileWatcherIndexed,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { createDaemonLiveness } from './collaboration-liveness.ts';
import { bindGuardedDoc } from './doc-connection.ts';

const INDEX_WAIT_MS = 45_000;

let server: TestServer;
let documentPath: string;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});
beforeEach(async () => {
  documentPath = `heartbeat-${crypto.randomUUID()}.md`;
  writeFileSync(join(server.contentDir, documentPath), '# Quiet\n');
  await awaitFileWatcherIndexed(server, documentPath, INDEX_WAIT_MS);
}, 2 * INDEX_WAIT_MS);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const QUIET_SECONDS = 125;

async function bindQuietDoc(liveness: CollaborationLiveness) {
  const sockets: WebSocket[] = [];
  const closed: number[] = [];
  const tracked = vi.spyOn(liveness, 'track');
  const accepted = vi.spyOn(server.hocuspocus, 'handleConnection');
  class Socket extends WebSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
      this.addEventListener('close', ({ code }) => closed.push(code));
    }
  }
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const connection = await bindGuardedDoc({
    serverUrl: server.baseUrl,
    documentPath,
    path: documentPath,
    liveness,
    transport: { fetch, WebSocketPolyfill: Socket },
  });
  const provider = tracked.mock.calls[0]?.[0];
  const serverConnection = accepted.mock.results[0]?.value;
  if (!provider || !serverConnection) throw new Error('Expected both ends of the connection');
  const clientSocket = provider.configuration.websocketProvider;
  const age = {
    provider: (ms: number) => {
      clientSocket.lastMessageReceived -= ms;
    },
    server: (ms: number) => {
      serverConnection.lastMessageReceivedAt -= ms;
    },
  };
  return { connection, provider, sockets, closed, age };
}

test('a quiet direct daemon binding stays on one real socket past two timeout windows', async () => {
  const { connection, provider, sockets, closed, age } = await bindQuietDoc(createDaemonLiveness());
  const counts: number[] = [];
  connection.onUnsyncedChanges((count) => counts.push(count));
  try {
    await connection.waitForIdle(5_000);
    for (let second = 0; second < QUIET_SECONDS; second += 1) {
      age.provider(1_000);
      age.server(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await connection.waitForIdle(5_000);
    }
    expect(sockets).toHaveLength(1);
    expect(closed).toEqual([]);
    expect(provider.awareness).toBeNull();
    expect(connection.readSource()).toBe('# Quiet\n');
    expect(counts.filter((count) => count === 1).length).toBeGreaterThanOrEqual(3);
    expect(counts.at(-1)).toBe(0);
    expect(connection.hasUnsyncedChanges).toBe(false);
  } finally {
    connection.destroy();
  }
});

test.each(['provider', 'server'] as const)(
  'without probes, the %s gives a binding up in the same quiet time',
  async (side) => {
    const { connection, closed, age } = await bindQuietDoc(
      new CollaborationLiveness({ start() {}, stop() {} }),
    );
    try {
      await connection.waitForIdle(5_000);
      for (let second = 0; second < QUIET_SECONDS; second += 1) {
        age[side](1_000);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await expect.poll(() => closed, { timeout: 5_000 }).not.toEqual([]);
    } finally {
      connection.destroy();
    }
  },
);

test('a fallback acknowledgement cannot clear a source write still awaiting its own acknowledgement', async () => {
  const liveness = createDaemonLiveness();
  const tracked = vi.spyOn(liveness, 'track');
  const connection = await bindGuardedDoc({
    serverUrl: server.baseUrl,
    documentPath,
    path: documentPath,
    liveness,
  });
  const provider = tracked.mock.calls[0]?.[0];
  if (!provider) throw new Error('Expected the daemon provider');
  try {
    await connection.waitForIdle(5_000);
    const acks: MessageEvent[] = [];
    const heldUpdates: Uint8Array[] = [];
    const websocket = provider.configuration.websocketProvider;
    const send = websocket.send.bind(websocket);
    vi.spyOn(websocket, 'send').mockImplementation((data: unknown) => {
      if (!(data instanceof Uint8Array)) throw new Error('Expected binary fallback');
      const addressLength = data[0];
      if (addressLength === undefined || addressLength >= 128)
        throw new Error('Expected short test document address');
      if (data[addressLength + 1] === 0 && data[addressLength + 2] === 2) heldUpdates.push(data);
      else send(data);
    });
    const receive = provider.onMessage.bind(provider);
    vi.spyOn(provider, 'onMessage').mockImplementation((event) => {
      const bytes = new Uint8Array(event.data);
      const addressLength = bytes[0];
      if (addressLength === undefined || addressLength >= 128)
        throw new Error('Expected short test document address');
      if (bytes[addressLength + 1] === 8) acks.push(event);
      else receive(event);
    });
    provider.configuration.websocketProvider.lastMessageReceived = Date.now() - 15_000;
    liveness.tick();
    expect(connection.hasUnsyncedChanges).toBe(true);
    await pollUntil(() => acks.length === 1, 5_000);
    connection.transactSource((source) => source.insert(source.length, '\nLocal write\n'));
    expect(heldUpdates).toHaveLength(1);
    expect(getServerState(server, documentPath)?.ytext.toString()).toBe('# Quiet\n');
    expect(provider.unsyncedChanges).toBe(2);
    liveness.tick();
    expect(provider.unsyncedChanges).toBe(2);
    const probeAck = acks[0];
    if (!probeAck) throw new Error('Expected probe acknowledgement');
    receive(probeAck);
    expect(provider.unsyncedChanges).toBe(1);
    expect(connection.hasUnsyncedChanges).toBe(true);
    expect(getServerState(server, documentPath)?.ytext.toString()).toBe('# Quiet\n');
    for (const update of heldUpdates) send(update);
    await pollUntil(() => acks.length === 2, 5_000);
    const writeAck = acks[1];
    if (!writeAck) throw new Error('Expected write acknowledgement');
    receive(writeAck);
    await connection.waitForIdle(5_000);
    expect(getServerState(server, documentPath)?.ytext.toString()).toBe('# Quiet\n\nLocal write\n');
  } finally {
    connection.destroy();
  }
});

test('an unanswered fallback still reconnects a broken socket and sends later writes', async () => {
  const liveness = createDaemonLiveness();
  const tracked = vi.spyOn(liveness, 'track');
  const sockets: WebSocket[] = [];
  class Socket extends WebSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  const connection = await bindGuardedDoc({
    serverUrl: server.baseUrl,
    documentPath,
    path: documentPath,
    liveness,
    transport: { fetch, WebSocketPolyfill: Socket },
  });
  const provider = tracked.mock.calls[0]?.[0];
  if (!provider) throw new Error('Expected the daemon provider');
  try {
    await connection.waitForIdle(5_000);
    const socket = sockets[0];
    if (!socket) throw new Error('Expected socket');
    vi.spyOn(socket, 'send').mockImplementation(() => {});
    provider.configuration.websocketProvider.lastMessageReceived = Date.now() - 15_000;
    liveness.tick();
    expect(connection.hasUnsyncedChanges).toBe(true);
    provider.configuration.websocketProvider.lastMessageReceived -= 15_000;
    await pollUntil(() => sockets.length === 2, 40_000);
    await connection.waitForIdle(10_000);
    connection.transactSource((source) => source.insert(source.length, '\nRecovered\n'));
    await connection.waitForIdle(5_000);
    expect(getServerState(server, documentPath)?.ytext.toString()).toBe('# Quiet\n\nRecovered\n');
  } finally {
    connection.destroy();
  }
}, 70_000);
