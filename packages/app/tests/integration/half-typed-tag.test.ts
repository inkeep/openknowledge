import { afterAll, assert, beforeAll, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createTestClient,
  createTestServer,
  pollUntil,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const PAGE = '# Top\n\nAbove.\n\n## Middle\n\nBelow.\n';

test('typing a tag in Markdown leaves every block above it as it was at each keystroke, and ends as the block', async () => {
  const documentPath = `half-typed-tag-${crypto.randomUUID()}.md`;
  await agentWriteMd(server.port, PAGE, { documentPath, position: 'replace' });
  const client = await createTestClient(server.port, documentPath);
  try {
    await pollUntil(() => client.ytext.toString() === PAGE, 5_000);
    await awaitConvergedServerText(server, client);
    const above = client.fragment.toArray().map(String);
    expect(above).toHaveLength(4);

    const typed = '\n<Callout>\n\nHello\n\n</Callout>\n';
    for (const [index, character] of Array.from(typed).entries()) {
      client.doc.transact(() => client.ytext.insert(PAGE.length + index, character), 'user-edit');
      await awaitConvergedServerText(server, client);
      expect(
        client.fragment.toArray().slice(0, above.length).map(String),
        `after ${JSON.stringify(typed.slice(0, index + 1))}`,
      ).toEqual(above);
    }

    expect(client.ytext.toString()).toBe(PAGE + typed);
    const [tag, ...more] = client.fragment.toArray().slice(above.length);
    assert(tag instanceof Y.XmlElement && more.length === 0);
    expect(tag.nodeName).toBe('jsxComponent');
    expect(String(tag)).toContain('Hello');
    assertBridgeInvariant(client.ytext, client.fragment);
  } finally {
    await client.cleanup();
  }
});
