import { endStepsAtRestore } from '@inkeep/openknowledge-core/bridge';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentUndo,
  agentWriteMdSession,
  awaitConvergedServerText,
  createDocument,
  createTestClient,
  createTestServer,
  listDocumentVersions,
  pollUntil,
  readTestDoc,
  restoreVersionRequest,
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
  onTestFinished(endStepsAtRestore(undoManager));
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

test('Once an earlier version is restored, no Undo of older steps changes the page, neither the person’s nor an agent’s', async () => {
  const documentPath = await newPage();
  const writer = await openPage(documentPath);
  const [created] = (await listDocumentVersions(server.port, documentPath, { limit: 1 })).items;
  if (created === undefined) throw new Error('The page lists no version');
  const sessionId = await agentWriteMdSession(server, PAGE.replace('three', 'four'), {
    documentPath,
    agentId: 'undo-over-a-restore',
    position: 'replace',
  });
  await awaitConvergedServerText(server, writer.client);
  editAtTheWords(writer, (tr, from, to) => {
    tr.delete(from, to);
  });
  const edited = await savedFile(writer);
  expect(edited).toContain('four');
  expect(edited).not.toContain(WORDS);

  const { version } = created;
  expect((await restoreVersionRequest(server, { documentPath, version })).status).toBe(200);
  await pollUntil(() => writer.client.ytext.toString() === PAGE, 5000);

  writer.undoManager.undo();
  await agentUndo(server, { documentPath, sessionId, steps: 'all' });

  expect(await savedFile(writer)).toBe(PAGE);
});
