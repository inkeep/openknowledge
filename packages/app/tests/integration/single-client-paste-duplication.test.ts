import { afterAll, beforeAll, expect, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  awaitConvergedServerText,
  createTestClient,
  createTestServer,
  type TestClient,
  type TestServer,
} from './test-harness';

const PARA = 'This is a pasted body paragraph.';

function paragraph(text: string): Y.XmlElement {
  const el = new Y.XmlElement('paragraph');
  el.insert(0, [new Y.XmlText(text)]);
  return el;
}

let server: TestServer;
let client: TestClient;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await client?.cleanup();
  await server?.cleanup();
});

test('a single client duplicating a paragraph forward-propagates both copies into Y.Text', async () => {
  client = await createTestClient(server.port, undefined, { skipInvariantWatcher: true });

  client.doc.transact(() => {
    client.fragment.insert(client.fragment.length, [paragraph(PARA)]);
  });
  const mid = await awaitConvergedServerText(server, client, { timeoutMs: 10_000 });
  expect(mid.match(/This is a pasted body paragraph\./g)?.length).toBe(1);

  client.doc.transact(() => {
    client.fragment.insert(client.fragment.length, [paragraph(PARA)]);
  });
  const bytes = await awaitConvergedServerText(server, client, { timeoutMs: 15_000 });
  expect(bytes.match(/This is a pasted body paragraph\./g)?.length ?? 0).toBe(2);
}, 30_000);

test('pasting a duplicate of a SERVER-DERIVED component block forward-propagates (shape agrees)', async () => {
  const client3 = await createTestClient(server.port, undefined, { skipInvariantWatcher: true });
  const steps = '<Tabs>\n\n<Tab>\n\nCloned step body content.\n\n</Tab>\n\n</Tabs>\n';
  try {
    client3.doc.transact(() => client3.ytext.insert(0, steps));
    const seeded = await awaitConvergedServerText(server, client3, { timeoutMs: 10_000 });
    expect(seeded.match(/Cloned step body content\./g)?.length).toBe(1);

    const component = client3.fragment
      .toArray()
      .find((child) => child instanceof Y.XmlElement && child.nodeName === 'jsxComponent');
    expect(component).toBeInstanceOf(Y.XmlElement);
    client3.doc.transact(() => {
      client3.fragment.insert(client3.fragment.length, [(component as Y.XmlElement).clone()]);
    });
    const bytes = await awaitConvergedServerText(server, client3, { timeoutMs: 15_000 });
    expect(bytes.match(/Cloned step body content\./g)?.length ?? 0).toBe(2);
    expect(bytes.match(/<Tabs>/g)?.length ?? 0).toBe(2);
  } finally {
    await client3.cleanup();
  }
}, 30_000);

test('pasting a duplicate of SERVER-DERIVED content still forward-propagates (shape agrees)', async () => {
  const client2 = await createTestClient(server.port, undefined, { skipInvariantWatcher: true });
  const marker = 'This is a source-authored body paragraph.';
  try {
    client2.doc.transact(() => client2.ytext.insert(0, `${marker}\n`));
    const seeded = await awaitConvergedServerText(server, client2, { timeoutMs: 10_000 });
    expect(seeded.match(/source-authored body paragraph/g)?.length).toBe(1);

    client2.doc.transact(() => {
      const el = new Y.XmlElement('paragraph');
      el.insert(0, [new Y.XmlText(marker)]);
      client2.fragment.insert(client2.fragment.length, [el]);
    });
    const bytes = await awaitConvergedServerText(server, client2, { timeoutMs: 15_000 });
    expect(bytes.match(/source-authored body paragraph/g)?.length ?? 0).toBe(2);
  } finally {
    await client2.cleanup();
  }
}, 30_000);
