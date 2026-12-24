import type { Node as PmNode } from '@tiptap/pm/model';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  awaitConvergedServerText,
  createDocument,
  createTestClient,
  createTestServer,
  pollUntil,
  readTestDoc,
  schema,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const TASKS = `| Task | Owner | Status |
| --- | --- | --- |
| Prep | Ada |
| Draft |
| Plan | Dima | First |
| Total |
`;

function withFirstColumnLast(doc: PmNode): PmNode {
  const table = doc.child(0);
  const rows = table.children.map((row) => {
    const cells = [...row.children];
    while (cells.length < 3) cells.push(schema.nodes.tableCell.createAndFill() as PmNode);
    return row.type.create(row.attrs, [...cells.slice(1), cells[0] as PmNode]);
  });
  return doc.type.create(null, [table.type.create(table.attrs, rows)]);
}

test.each(['a file', 'a page an agent wrote'])(
  'a column moved in a table with short rows in %s takes every value along',
  async (page) => {
    const documentPath = `table-${crypto.randomUUID()}.md`;
    if (page === 'a file') {
      await createDocument(server, documentPath, TASKS);
    } else {
      await createDocument(server, documentPath);
      await agentWriteMd(server, TASKS, { documentPath, position: 'replace' });
    }
    const client = await createTestClient(server.port, documentPath, {
      createOnStoreBacked: false,
    });
    try {
      expect(await awaitConvergedServerText(server, client)).toBe(TASKS);
      await pollUntil(() => client.fragment.length === 1);

      const moved = withFirstColumnLast(yXmlFragmentToProseMirrorRootNode(client.fragment, schema));
      client.doc.transact(() =>
        updateYFragment(client.doc, client.fragment, moved, {
          mapping: new Map(),
          isOMark: new Map(),
        }),
      );

      const saved = await awaitConvergedServerText(server, client);
      expect(saved).toBe(`| Owner | Status | Task |
| --- | --- | --- |
| Ada |  | Prep |
|  |  | Draft |
| Dima | First | Plan |
|  |  | Total |
`);
      expect(yXmlFragmentToProseMirrorRootNode(client.fragment, schema).eq(moved)).toBe(true);
      await pollUntil(() => readTestDoc(server.contentDir, documentPath) === saved);
    } finally {
      await client.cleanup();
    }
  },
);
