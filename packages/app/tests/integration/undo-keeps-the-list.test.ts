import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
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

const PAGE = '- [ ] one\n- [ ] words\n- [ ] three\n';
const WORDS = 'words';
const EDITOR_ORIGIN = Symbol('editor');

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

interface Writer {
  readonly client: TestClient;
  readonly undoManager: Y.UndoManager;
}

async function openPage(documentPath: string): Promise<Writer> {
  const client = await createTestClient(server.port, documentPath, { skipInvariantWatcher: true });
  onTestFinished(client.cleanup);
  const undoManager = new Y.UndoManager(client.fragment, {
    trackedOrigins: new Set([EDITOR_ORIGIN]),
  });
  return { client, undoManager };
}

async function newPage(): Promise<string> {
  const documentPath = `undo-${crypto.randomUUID()}.md`;
  await createDocument(server, documentPath, PAGE);
  return documentPath;
}

function editAtTheWords(
  { client }: Writer,
  change: (tr: Transform, from: number, to: number) => void,
) {
  const page = yXmlFragmentToProseMirrorRootNode(client.fragment, schema);
  const tr = new Transform(page);
  page.descendants((node, pos) => {
    if (node.type.name === 'paragraph' && node.textContent === WORDS)
      change(tr, pos, pos + node.nodeSize);
  });
  expect(tr.docChanged).toBe(true);
  client.doc.transact(() => {
    updateYFragment(client.doc, client.fragment, tr.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
  }, EDITOR_ORIGIN);
}

async function savedFile({ client }: Writer): Promise<string> {
  const text = await awaitConvergedServerText(server, client);
  const read = () => readTestDoc(server.contentDir, client.documentPath);
  await pollUntil(() => read() === text, 5000);
  return read();
}

test('Undo of code put in front of a to-do keeps its words and the other to-dos in the file', async () => {
  const writer = await openPage(await newPage());
  const { paragraph, codeBlock } = schema.nodes;
  editAtTheWords(writer, (tr, from) => {
    tr.insert(from, [
      paragraph.create(),
      codeBlock.create({ language: 'ts' }, schema.text('let a = 1;')),
    ]);
  });
  expect(await savedFile(writer)).toContain('let a = 1;');

  writer.undoManager.undo();

  expect(await savedFile(writer)).toMatch(/^- \[ \] one\n- \[ \] .*\bwords\n.*- \[ \] three\n$/s);
});

test('Undo of a paragraph in a to-do whose own words somebody else deleted keeps the list in the file', async () => {
  const documentPath = await newPage();
  const adding = await openPage(documentPath);
  const deleting = await openPage(documentPath);
  editAtTheWords(adding, (tr, _from, to) => {
    tr.insert(to, schema.nodes.paragraph.create(null, schema.text('added')));
  });
  await awaitConvergedServerText(server, adding.client);
  await awaitConvergedServerText(server, deleting.client);
  editAtTheWords(deleting, (tr, from, to) => {
    tr.delete(from, to);
  });
  await awaitConvergedServerText(server, deleting.client);
  await awaitConvergedServerText(server, adding.client);
  expect(await savedFile(adding)).toBe('- [ ] one\n- [ ] added\n- [ ] three\n');

  adding.undoManager.undo();

  expect(await savedFile(adding)).toBe('- [ ] one\n- [ ] &#x20;\n- [ ] three\n');
});
