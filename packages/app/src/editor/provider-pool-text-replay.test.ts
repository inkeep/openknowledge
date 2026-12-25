import { randomUUID } from 'node:crypto';
import { MarkdownManager, parsedBodyOf } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { updateYFragment } from '@tiptap/y-tiptap';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { sharedExtensions } from './extensions/shared.ts';
import { ProviderPool } from './provider-pool.test-helper';
import { waitForPageReplay } from './provider-pool-scenes.test-helper';
import { writeReplayOutboxEntry } from './replay-outbox';
import { receivePageFromServer, serverPage } from './server-frames.test-helper';
import { localBrainScope } from './stored-names.test-helper';

const schema = getSchema(sharedExtensions);
const markdown = new MarkdownManager({ extensions: sharedExtensions });

const PAGE = '# Notes\n\nSettled paragraph.\n';
const PAGE_AND_LINE = `${PAGE}\nUnsent line.\n`;
const PAGE_MOVED_ON = '# Notes\n\nA different paragraph, authored elsewhere.\n';

interface SavedEdit {
  readonly delta: Uint8Array;
  readonly fullState: Uint8Array;
}

function setEditorText(doc: Y.Doc, text: string) {
  updateYFragment(
    doc,
    doc.getXmlFragment('default'),
    schema.nodeFromJSON(markdown.parseWithFallback(parsedBodyOf(text))),
    { mapping: new Map(), isOMark: new Map() },
  );
}

function savedEdit(before: string, edit: (doc: Y.Doc) => void): SavedEdit {
  const doc = new Y.Doc();
  doc.transact(() => {
    doc.getText('source').insert(0, before);
    setEditorText(doc, before);
  });
  const vector = Y.encodeStateVector(doc);
  edit(doc);
  const saved = {
    delta: Y.encodeStateAsUpdate(doc, vector),
    fullState: Y.encodeStateAsUpdate(doc),
  };
  doc.destroy();
  return saved;
}

function typedInSource(before: string, after: string): SavedEdit {
  return savedEdit(before, (doc) => {
    const source = doc.getText('source');
    source.delete(0, source.length);
    source.insert(0, after);
  });
}

async function openOnServerPage(text: string, saved: SavedEdit) {
  const documentPath = `${randomUUID()}.md`;
  const storageScope = localBrainScope(randomUUID());
  await writeReplayOutboxEntry(
    { branch: UNKNOWN_BRANCH_SENTINEL, documentPath, storageScope },
    saved,
  );
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', { storageScope });
  onTestFinished(() => pool.dispose());
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('Expected the page to open');
  const source = entry.provider.document.getText('source');
  const undo = new Y.UndoManager(source);
  receivePageFromServer(entry.provider, serverPage(text));
  await waitForPageReplay(pool);
  return { source, undo };
}

const pageWithHead = (head: string, body: string, eol = '\n') =>
  `${head}${body.replaceAll('\n', eol)}`;
const EDITED_IN_EDITOR = '# Notes\n\nSettled paragraph, edited in the editor.\n';

const heads = [
  ['frontmatter followed directly by the body', '---\ntitle: Notes\n---\n', '\n'],
  ['one blank line after the frontmatter', '---\ntitle: Notes\n---\n\n', '\n'],
  ['two blank lines after the frontmatter', '---\ntitle: Notes\n---\n\n\n', '\n'],
  ['three blank lines after the frontmatter', '---\ntitle: Notes\n---\n\n\n\n', '\n'],
  ['one leading blank line', '\n', '\n'],
  ['a byte-order mark', '\uFEFF', '\n'],
  ['Windows line endings and a leading blank line', '\r\n', '\r\n'],
  ['Windows line endings and two leading blank lines', '\r\n\r\n', '\r\n'],
  [
    'Windows line endings and two blank lines after the frontmatter',
    '---\r\ntitle: Notes\r\n---\r\n\r\n\r\n',
    '\r\n',
  ],
] as const;

test.each<{ what: string; server: string; saved: SavedEdit; shown: string }>([
  {
    what: 'a line typed in the source',
    server: PAGE,
    saved: typedInSource(PAGE, PAGE_AND_LINE),
    shown: PAGE_AND_LINE,
  },
  {
    what: 'blank lines, which only the source shows',
    server: PAGE,
    saved: typedInSource(PAGE, '# Notes\n\n\n\nSettled paragraph.\n'),
    shown: '# Notes\n\n\n\nSettled paragraph.\n',
  },
  {
    what: 'a deleted line that the page still shows',
    server: PAGE_AND_LINE,
    saved: savedEdit(PAGE_AND_LINE, (doc) =>
      doc.getText('source').delete(PAGE.length, PAGE_AND_LINE.length - PAGE.length),
    ),
    shown: PAGE,
  },
  {
    what: 'words typed in the editor of an empty page',
    server: '',
    saved: savedEdit('', (doc) => setEditorText(doc, 'Typed into an empty page.\n')),
    shown: 'Typed into an empty page.\n',
  },
  ...heads.map(([head, start, eol]) => ({
    what: `words typed in the editor of a page with ${head}`,
    server: pageWithHead(start, PAGE, eol),
    saved: savedEdit(pageWithHead(start, PAGE, eol), (doc) =>
      setEditorText(doc, pageWithHead(start, EDITED_IN_EDITOR, eol)),
    ),
    shown: pageWithHead(start, EDITED_IN_EDITOR, eol),
  })),
])(
  'an edit saved without the page’s version comes back into the page the server still has, and Undo leaves it: $what',
  async ({ server, saved, shown }) => {
    const { source, undo } = await openOnServerPage(server, saved);
    expect(source.toString()).toBe(shown);

    undo.undo();
    expect(source.toString()).toBe(shown);
  },
);

test('an edit saved without the page’s version stands beside what others wrote meanwhile, and Undo leaves both', async () => {
  const { fullState } = typedInSource(PAGE, PAGE_AND_LINE);
  const { source, undo } = await openOnServerPage(PAGE_MOVED_ON, { delta: fullState, fullState });
  expect(source.toString()).toContain('authored elsewhere');
  expect(source.toString()).toContain('Unsent line.');

  undo.undo();
  expect(source.toString()).toContain('authored elsewhere');
  expect(source.toString()).toContain('Unsent line.');
});
