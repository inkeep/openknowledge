import { randomUUID } from 'node:crypto';
import { MessageType } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../../tests/integration/harness-boot-timeout';
import {
  createdPath,
  createPageRequest,
  createTestServer,
  fetchPrincipalId,
  seedPoolServerInstanceId,
  type TestServer,
} from '../../tests/integration/test-harness';
import { ProviderPool } from './provider-pool.test-helper';
import { cloudBrainScope, localBrainScope } from './stored-names.test-helper';

type PoolOptions = NonNullable<ConstructorParameters<typeof ProviderPool>[2]>;
export type OpenPage = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

const PATIENCE = { timeout: 10_000 };

export function eventually<Value>(read: () => Value | Promise<Value>) {
  return expect.poll(read, PATIENCE);
}

function isReceipt(event: Event): boolean {
  if (!(event instanceof MessageEvent) || !(event.data instanceof ArrayBuffer)) return false;
  const frame = createDecoder(new Uint8Array(event.data));
  if (event.data.byteLength < 2) return false;
  readVarString(frame);
  return readVarUint(frame) === MessageType.SyncStatus;
}

export function windowsOnAServer() {
  const NativeWebSocket = globalThis.WebSocket;
  const sockets = new Set<WebSocket>();
  const pools = new Set<ProviderPool>();
  const sent: { documentPath: string; bytes: number }[] = [];
  let server: TestServer;
  let account: string;
  let brainId = randomUUID();
  let offline = false;
  let withheld: (() => void)[] | null = null;

  beforeAll(async () => {
    server = await createTestServer();
    account = await fetchPrincipalId(server);
  }, HARNESS_BOOT_TIMEOUT_MS);

  afterAll(() => server?.cleanup());

  beforeEach(() => {
    offline = false;
    withheld = null;
    sent.length = 0;
    brainId = randomUUID();
    vi.stubGlobal(
      'WebSocket',
      class extends NativeWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(offline ? 'ws://127.0.0.1:1' : url, protocols);
          sockets.add(this);
        }

        override send(data: Parameters<WebSocket['send']>[0]): void {
          if (data instanceof Uint8Array && data.length > 1) {
            const [documentPath = ''] = readVarString(createDecoder(data)).split('\u0000');
            sent.push({ documentPath, bytes: data.length });
          }
          super.send(data);
        }

        override addEventListener(
          type: string,
          listener: EventListenerOrEventListenerObject,
          options?: boolean | AddEventListenerOptions,
        ): void {
          super.addEventListener(
            type,
            (event) => {
              const deliver = () =>
                typeof listener === 'function' ? listener(event) : listener.handleEvent(event);
              if (withheld !== null && isReceipt(event)) withheld.push(deliver);
              else deliver();
            },
            options,
          );
        }
      },
    );
  });

  afterEach(() => {
    for (const pool of pools) pool.dispose();
    pools.clear();
    for (const socket of sockets) socket.close();
    sockets.clear();
    vi.unstubAllGlobals();
  });

  const storageScope = (): ScopedStorageScope => cloudBrainScope(account, brainId);
  const live = (documentPath: string) => server.hocuspocus.documents.get(documentPath);

  const scene = {
    get server() {
      return server;
    },

    get brainId() {
      return brainId;
    },

    recoveryScope: () => ({
      namespace: `cloud-project:${server.port}`,
      accountId: account,
      storageScope: storageScope(),
    }),

    async openWindow({
      maxSize = 4,
      onThisComputer = false,
      ...options
    }: Pick<PoolOptions, 'lifecycle' | 'peekStoredLineageEpoch'> & {
      maxSize?: number;
      onThisComputer?: boolean;
    } = {}): Promise<ProviderPool> {
      const pool = new ProviderPool(maxSize, `${server.wsUrl}/collab`, {
        ...(onThisComputer
          ? { storageScope: localBrainScope(brainId) }
          : { ...scene.recoveryScope(), storageNamespace: `cloud-project:${server.port}` }),
        ...options,
      });
      pools.add(pool);
      pool.setTabIdentity({ principalId: account, tabSessionId: randomUUID() });
      await seedPoolServerInstanceId(server, pool);
      return pool;
    },

    async closeWindow(pool: ProviderPool): Promise<void> {
      await pool.prepareForNavigation();
      pool.dispose();
      pools.delete(pool);
    },

    async createPage(content = ''): Promise<string> {
      const response = await createPageRequest(server, {
        path: `page-${randomUUID()}.md`,
        content,
      });
      expect(response.ok).toBe(true);
      return createdPath(response);
    },

    async show<const Paths extends readonly string[]>(
      pool: ProviderPool,
      ...documentPaths: Paths
    ): Promise<{ [Path in keyof Paths]: OpenPage }> {
      pool.setActivityPaths(new Set(documentPaths));
      const pages = documentPaths.map((documentPath) => {
        const page = pool.open(documentPath);
        if (page?.kind !== 'active') throw new Error(`${documentPath} did not open`);
        return page;
      }) as { [Path in keyof Paths]: OpenPage };
      if (documentPaths[0] !== undefined) pool.setActive(documentPaths[0]);
      if (!offline) for (const page of pages) await scene.untilSaved(page);
      return pages;
    },

    async untilSaved(page: OpenPage): Promise<void> {
      await eventually(() => page.persistence?.synced).toBe(true);
      await eventually(() => page.provider.isSynced).toBe(true);
      await eventually(() => page.provider.unsyncedChanges).toBe(0);
    },

    async untilNothingWaits(pool: ProviderPool): Promise<void> {
      await eventually(() => pool.unsavedWorkReport()).toEqual({
        sources: [],
        documentPaths: [],
      });
    },

    async goOffline(): Promise<void> {
      offline = true;
      for (const socket of sockets) socket.close();
      await eventually(() =>
        [...pools].every((pool) => pool.session.websocket.status === 'disconnected'),
      ).toBe(true);
    },

    async goOnline(): Promise<void> {
      offline = false;
      for (const pool of pools) await pool.session.websocket.connect();
    },

    withholdReceipts(): void {
      withheld = [];
    },

    releaseReceipts(): void {
      const receipts = withheld ?? [];
      withheld = null;
      for (const deliver of receipts) deliver();
    },

    liveText: (documentPath: string) => live(documentPath)?.getText('source').toString(),

    async serverText(documentPath: string): Promise<string> {
      return (
        scene.liveText(documentPath) ??
        (await server.readStoredHead(storedDocumentPath(documentPath))) ??
        ''
      );
    },

    async untilServerHas(documentPath: string, text: string): Promise<void> {
      await eventually(() => scene.serverText(documentPath)).toContain(text);
    },

    connections: (documentPath: string) => live(documentPath)?.getConnectionsCount() ?? 0,

    bytesSent: (documentPath: string) =>
      sent.reduce((sum, frame) => sum + (frame.documentPath === documentPath ? frame.bytes : 0), 0),

    forgetSent(): void {
      sent.length = 0;
    },
  };
  return scene;
}
