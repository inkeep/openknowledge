import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  agentWriteMd,
  createTestClient,
  createTestClients,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  readTestDoc,
  type TestServer,
} from './test-harness';

describe('editor lifecycle flush/resync (client<->server)', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await createTestServer();
  }, HARNESS_BOOT_TIMEOUT_MS);
  afterAll(async () => {
    await server.cleanup();
  });

  it('force-sync flush lands a pending delta on the SERVER (IDB-only would not)', async () => {
    const client = await createTestClient(server.port, undefined, {
      syncControl: true,
      skipInvariantWatcher: true,
    });
    try {
      const MARKER = 'FLUSHONHIDEMARKER7c1a';

      client.setDropOutbound(true);
      client.doc.transact(() => {
        client.ytext.insert(0, MARKER);
      });
      expect(client.provider.unsyncedChanges).toBeGreaterThan(0);

      const beforeFlush = getServerState(server, client.documentPath);
      expect(beforeFlush?.ytext.toString().includes(MARKER) ?? false).toBe(false);

      client.setDropOutbound(false);
      client.provider.forceSync();

      await pollUntil(
        () =>
          getServerState(server, client.documentPath)?.ytext.toString().includes(MARKER) ?? false,
        5_000,
      );
      expect(getServerState(server, client.documentPath)?.ytext.toString()).toContain(MARKER);
    } finally {
      await client.cleanup();
    }
  });

  it('resync-on-visible: a client that missed a server edit reconverges', async () => {
    const client = await createTestClient(server.port, undefined, {
      syncControl: true,
      skipInvariantWatcher: true,
    });
    try {
      const SERVER_EDIT = 'SERVEREDITWHILEHIDDEN91b2';

      client.pauseSync();
      await agentWriteMd(server.port, SERVER_EDIT, {
        documentPath: client.documentPath,
        position: 'replace',
      });

      expect(client.ytext.toString().includes(SERVER_EDIT)).toBe(false);

      client.resumeSync();
      client.provider.forceSync();

      await pollUntil(() => client.ytext.toString().includes(SERVER_EDIT), 5_000);
      expect(client.ytext.toString()).toContain(SERVER_EDIT);

      const serverState = getServerState(server, client.documentPath);
      expect(client.ytext.toString()).toBe(serverState?.ytext.toString());
    } finally {
      await client.cleanup();
    }
  });

  it('a paste over text whose previous edit got lost never empties the page for others and lands without a forced sync', async () => {
    const [writer, reader] = await createTestClients(server.port, {
      count: 2,
      perClientOptions: { syncControl: true, skipInvariantWatcher: true },
    });
    try {
      const PAGE = 'The text of the page.\n';
      const PASTED = 'A pasted paragraph.\n';
      writer.doc.transact(() => writer.ytext.insert(0, PAGE));
      await pollUntil(() => reader.ytext.toString() === PAGE, 5_000);
      await pollUntil(() => readTestDoc(server.contentDir, writer.documentPath) === PAGE, 5_000);
      const shownToReader: string[] = [];
      reader.ytext.observe(() => shownToReader.push(reader.ytext.toString()));

      writer.setDropOutbound(true);
      writer.doc.transact(() => writer.ytext.insert(writer.ytext.length, 'lost'));
      writer.setDropOutbound(false);
      writer.doc.transact(() => {
        writer.ytext.delete(0, writer.ytext.length);
        writer.ytext.insert(0, PASTED);
      });

      await pollUntil(() => reader.ytext.toString() === PASTED, 5_000);
      expect(shownToReader.filter((text) => text === '' || text.includes('lost'))).toEqual([]);
      expect(getServerState(server, writer.documentPath)?.ytext.toString()).toBe(PASTED);
      await pollUntil(() => readTestDoc(server.contentDir, writer.documentPath) === PASTED, 5_000);
    } finally {
      await Promise.all([writer.cleanup(), reader.cleanup()]);
    }
  });
});
