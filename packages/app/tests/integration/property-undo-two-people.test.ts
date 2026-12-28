import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import {
  type FrontmatterEdit,
  frontmatterEditOf,
  takeBackFrontmatterEdit,
} from '@inkeep/openknowledge-core/bridge';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertBridgeInvariant,
  createTestClient,
  createTestServer,
  type TestClient,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function person(documentPath: string) {
  const client = await createTestClient(server.port, documentPath);
  const properties = bindFrontmatterDoc(client.provider);
  const edits: FrontmatterEdit[] = [];
  client.doc.on('afterTransaction', (transaction) => {
    const edit = transaction.local ? frontmatterEditOf(transaction) : undefined;
    if (edit !== undefined) edits.push(edit);
  });
  onTestFinished(async () => {
    properties.dispose();
    await client.cleanup();
  });
  return { client, properties, edits };
}

async function everyoneReads(clients: readonly TestClient[], source: string): Promise<void> {
  await expect
    .poll(() => clients.map(({ ytext }) => ytext.toString()), { timeout: 10_000 })
    .toEqual(clients.map(() => source));
  for (const { ytext, fragment } of clients) assertBridgeInvariant(ytext, fragment);
}

test('taking back my property edit keeps what another person changed since, for both, and Redo does it again', async () => {
  const documentPath = `property-undo-${crypto.randomUUID()}.md`;
  const start = '---\ntitle: Trip\nstatus: draft\nowner: Ana\n---\nMeeting notes\n';
  await agentWriteMd(server, start, { documentPath, position: 'replace' });
  const me = await person(documentPath);
  const them = await person(documentPath);
  const both = [me.client, them.client];
  await everyoneReads(both, start);

  me.properties.patch({ status: null });
  await everyoneReads(both, '---\ntitle: Trip\nowner: Ana\n---\nMeeting notes\n');
  them.properties.patch({ title: 'Hike' });
  const changed = '---\ntitle: Hike\nowner: Ana\n---\nMeeting notes\n';
  await everyoneReads(both, changed);

  takeBackFrontmatterEdit(me.client.ytext, me.edits[0], 'undo');
  await everyoneReads(both, '---\ntitle: Hike\nstatus: draft\nowner: Ana\n---\nMeeting notes\n');

  takeBackFrontmatterEdit(me.client.ytext, me.edits[1], 'redo');
  await everyoneReads(both, changed);
});
