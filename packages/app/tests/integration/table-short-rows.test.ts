import type { Node as PmNode } from '@tiptap/pm/model';
import { type Command, EditorState } from '@tiptap/pm/state';
import {
  addColumnBefore,
  addRowAfter,
  CellSelection,
  cellAround,
  deleteCellSelection,
  deleteColumn,
  deleteRow,
} from '@tiptap/pm/tables';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { tableWithMovedColumn } from '../../src/editor/table-controls/useTableDragReorder';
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

const TASKS = `| Task | Owner | Status |
| --- | --- | --- |
| Prep | Ada |
| Draft |
| Plan | Dima | First |
| Total |
`;

function cellReading(doc: PmNode, text: string) {
  let at = -1;
  doc.descendants((node, position) => {
    if (node.type.spec.tableRole?.endsWith('cell') && node.textContent === text) at = position;
  });
  const $cell = at < 0 ? null : cellAround(doc.resolve(at + 1));
  if (!$cell) throw new Error(`no cell reads "${text}"`);
  return $cell;
}

function edit(client: TestClient, change: (doc: PmNode) => PmNode) {
  const doc = yXmlFragmentToProseMirrorRootNode(client.fragment, schema);
  client.doc.transact(() =>
    updateYFragment(client.doc, client.fragment, change(doc), {
      mapping: new Map(),
      isOMark: new Map(),
    }),
  );
}

function withCells(select: (doc: PmNode) => CellSelection, command: Command) {
  return (doc: PmNode) => {
    let result = doc;
    const ran = command(EditorState.create({ doc, selection: select(doc) }), (tr) => {
      result = tr.doc;
    });
    if (!ran) throw new Error('the table command did not run');
    return result;
  };
}

const rowOf = (text: string) => (doc: PmNode) => CellSelection.rowSelection(cellReading(doc, text));
const columnOf = (text: string) => (doc: PmNode) =>
  CellSelection.colSelection(cellReading(doc, text));

test.each([
  {
    page: 'a file',
    change: 'deleting a short row',
    apply: withCells(rowOf('Prep'), deleteRow),
    saved: ['Task|Owner|Status', 'Draft', 'Plan|Dima|First', 'Total'],
  },
  {
    page: 'a file',
    change: 'adding a row below a short row',
    apply: withCells(rowOf('Draft'), addRowAfter),
    saved: ['Task|Owner|Status', 'Prep|Ada', 'Draft', '', 'Plan|Dima|First', 'Total'],
  },
  {
    page: 'a file',
    change: 'adding a column',
    apply: withCells(columnOf('First'), addColumnBefore),
    saved: ['Task|Owner||Status', 'Prep|Ada', 'Draft', 'Plan|Dima||First', 'Total'],
  },
  {
    page: 'a file',
    change: 'deleting a column',
    apply: withCells(columnOf('Dima'), deleteColumn),
    saved: ['Task|Status', 'Prep', 'Draft', 'Plan|First', 'Total'],
  },
  {
    page: 'a file',
    change: 'cutting cells across short rows',
    apply: withCells(
      (doc) =>
        CellSelection.create(doc, cellReading(doc, 'Ada').pos, cellReading(doc, 'First').pos),
      deleteCellSelection,
    ),
    saved: ['Task|Owner|Status', 'Prep', 'Draft', 'Plan', 'Total'],
  },
  {
    page: 'a file',
    change: 'filling the last cell of a short row',
    apply: (doc: PmNode) => {
      const table = doc.child(0);
      const rows = table.children.map((row, index) => {
        const cells = [...row.children];
        while (cells.length < 3) cells.push(schema.nodes.tableCell.createAndFill() as PmNode);
        if (index === 2)
          cells[2] = schema.nodes.tableCell.create(
            null,
            schema.nodes.paragraph.create(null, schema.text('Late')),
          );
        return row.type.create(row.attrs, cells);
      });
      return doc.type.create(null, [table.type.create(table.attrs, rows)]);
    },
    saved: ['Task|Owner|Status', 'Prep|Ada', 'Draft||Late', 'Plan|Dima|First', 'Total'],
  },
  {
    page: 'a page an agent wrote',
    change: 'moving a column',
    apply: (doc: PmNode) => {
      const table = doc.child(0);
      return doc.type.create(null, [tableWithMovedColumn(table, 0, 3)]);
    },
    saved: ['Owner|Status|Task', 'Ada||Prep', '||Draft', 'Dima|First|Plan', '||Total'],
  },
])('$change in $page saves every value under its heading', async ({ page, apply, saved }) => {
  const documentPath = `table-${crypto.randomUUID()}.md`;
  if (page === 'a file') {
    await createDocument(server, documentPath, TASKS);
  } else {
    await createDocument(server, documentPath);
    await agentWriteMd(server, TASKS, { documentPath, position: 'replace' });
  }
  const client = await createTestClient(server.port, documentPath, { createOnStoreBacked: false });
  try {
    expect(await awaitConvergedServerText(server, client)).toBe(TASKS);
    await pollUntil(() => client.fragment.length === 1);

    edit(client, apply);
    const local = yXmlFragmentToProseMirrorRootNode(client.fragment, schema);
    const source = await awaitConvergedServerText(server, client);
    const cells = source
      .trimEnd()
      .split('\n')
      .filter((_, line) => line !== 1)
      .map((line) =>
        line
          .split('|')
          .slice(1, -1)
          .map((cell) => cell.trim())
          .join('|')
          .replace(/\|+$/, ''),
      );
    expect(cells).toEqual(saved);
    expect(yXmlFragmentToProseMirrorRootNode(client.fragment, schema).toJSON()).toEqual(
      local.toJSON(),
    );
    await pollUntil(() => readTestDoc(server.contentDir, client.documentPath) === source);
  } finally {
    await client.cleanup();
  }
});
