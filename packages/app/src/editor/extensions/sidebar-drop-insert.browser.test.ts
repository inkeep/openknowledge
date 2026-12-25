import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeSelection } from '@tiptap/pm/state';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  forgetSidebarDragPayload,
  OK_SIDEBAR_DRAG_MIME,
  type SidebarDragPayload,
  writeSidebarDragPayload,
} from '@/lib/sidebar-drag';
import { insertLocal, readUndoManager } from '../editor-rig.test-helper';
import { getSharedMarkdownManager } from '../utils/md-singleton';
import { sharedExtensions } from './shared';
import { isClosedToSidebarDrop, SidebarDropInsert } from './sidebar-drop-insert';

const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  forgetSidebarDragPayload();
  vi.restoreAllMocks();
});

function mountPage(markdown: string, documentPath = 'notes/today.md'): Editor {
  const ydoc = new Y.Doc();
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [
      ...sharedExtensions,
      Collaboration.configure({ document: ydoc }),
      SidebarDropInsert.configure({ documentPath }),
    ],
  });
  editor.commands.setContent(getSharedMarkdownManager().parse(markdown));
  disposers.push(() => {
    editor.destroy();
    ydoc.destroy();
    host.remove();
  });
  return editor;
}

function pageMarkdown(editor: Editor): string {
  return getSharedMarkdownManager().serialize(editor.getJSON()).trimEnd();
}

function sidebarDragData(payload: SidebarDragPayload) {
  const transfer = new DataTransfer();
  Object.defineProperty(transfer, 'dropEffect', { value: 'none', writable: true });
  writeSidebarDragPayload(transfer, payload);
  return transfer;
}

function gapAfterFirstBlock(editor: Editor): number {
  return editor.state.doc.child(0).nodeSize;
}

function dispatchDrag(
  editor: Editor,
  type: 'dragover' | 'drop',
  pos: number,
  transfer: DataTransfer,
) {
  vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos, inside: -1, affinity: 1 });
  const target = editor.view.dom.querySelector('p');
  if (!target) throw new Error('page has no paragraph to drop on');
  const event = new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: 40,
    clientY: 24,
    dataTransfer: transfer,
  });
  let reachedDocument = false;
  const witness = () => {
    reachedDocument = true;
  };
  document.addEventListener(type, witness);
  target.dispatchEvent(event);
  document.removeEventListener(type, witness);
  return { prevented: event.defaultPrevented, reachedDocument };
}

test('a sidebar page dropped between two paragraphs is inserted there as its own wiki-link block', () => {
  const editor = mountPage('Bravo\n\nCharlie');

  const outcome = dispatchDrag(
    editor,
    'drop',
    gapAfterFirstBlock(editor),
    sidebarDragData({
      v: 2,
      kind: 'doc',
      path: storedDocumentPath('guides/setup.md'),
      size: null,
    }),
  );

  expect(pageMarkdown(editor)).toBe('Bravo\n\n[[guides/setup]]\n\nCharlie');
  expect(outcome).toEqual({ prevented: true, reachedDocument: true });
});

test('a sidebar image dropped between two paragraphs is inserted as an image block and selected', () => {
  const editor = mountPage('Bravo\n\nCharlie');

  dispatchDrag(
    editor,
    'drop',
    gapAfterFirstBlock(editor),
    sidebarDragData({ v: 2, kind: 'asset', assetPath: 'assets/diagram.png', mediaKind: 'image' }),
  );

  expect(pageMarkdown(editor)).toBe('Bravo\n\n<img src="/assets/diagram.png" />\n\nCharlie');
  const selection = editor.state.selection;
  expect(selection).toBeInstanceOf(NodeSelection);
  if (!(selection instanceof NodeSelection)) return;
  expect(
    getSharedMarkdownManager()
      .serialize({ type: 'doc', content: [selection.node.toJSON()] })
      .trimEnd(),
  ).toBe('<img src="/assets/diagram.png" />');
});

test('a sidebar document with no embed shape becomes a link relative to the page with the caret after it', () => {
  const editor = mountPage('Bravo\n\nCharlie', 'notes/today.md');
  const gap = gapAfterFirstBlock(editor);

  dispatchDrag(
    editor,
    'drop',
    gap,
    sidebarDragData({
      v: 2,
      kind: 'doc',
      path: storedDocumentPath('diagrams/flow.mmd'),
      size: null,
    }),
  );

  expect(pageMarkdown(editor)).toBe('Bravo\n\n[flow.mmd](../diagrams/flow.mmd)\n\nCharlie');
  expect(editor.state.selection.empty).toBe(true);
  expect(editor.state.selection.from).toBe(gap + 1 + 'flow.mmd'.length);
});

test('a sidebar document whose path has spaces saves as one link to that file', () => {
  const editor = mountPage('Bravo\n\nCharlie', 'notes/today.md');

  dispatchDrag(
    editor,
    'drop',
    gapAfterFirstBlock(editor),
    sidebarDragData({
      v: 2,
      kind: 'doc',
      path: storedDocumentPath('Team Notes/Data Flow.mmd'),
      size: null,
    }),
  );

  const saved = getSharedMarkdownManager().parse(pageMarkdown(editor)).content?.[1]?.content;
  expect(saved).toEqual([
    expect.objectContaining({
      type: 'text',
      text: 'Data Flow.mmd',
      marks: [expect.objectContaining({ type: 'link' })],
    }),
  ]);
  const href = saved?.[0]?.marks?.[0]?.attrs?.href;
  expect(resolveAssetBrainPath(String(href), 'notes/today.md', { literal: false })).toBe(
    'Team Notes/Data Flow.mmd',
  );
});

test.each(['deploy.sh', 'build.py', 'main.rs'])(
  'a sidebar file named like a web address, %s, stays a link to that file',
  (name) => {
    const editor = mountPage('Bravo\n\nCharlie', 'notes/today.md');

    dispatchDrag(
      editor,
      'drop',
      gapAfterFirstBlock(editor),
      sidebarDragData({
        v: 2,
        kind: 'doc',
        path: storedDocumentPath(`notes/${name}`),
        size: null,
      }),
    );

    expect(pageMarkdown(editor)).toBe(`Bravo\n\n[${name}](${name})\n\nCharlie`);
  },
);

test('a sidebar file whose name has a blank line is claimed and inserts nothing', () => {
  const editor = mountPage('Bravo\n\nCharlie');

  const outcome = dispatchDrag(
    editor,
    'drop',
    gapAfterFirstBlock(editor),
    sidebarDragData({
      v: 2,
      kind: 'doc',
      path: storedDocumentPath('notes/a\n\n<https:evil.example>\n\nb.mmd'),
      size: null,
    }),
  );

  expect(outcome.prevented).toBe(true);
  expect(pageMarkdown(editor)).toBe('Bravo\n\nCharlie');
});

const pageLink: SidebarDragPayload = {
  v: 2,
  kind: 'doc',
  path: storedDocumentPath('guides/setup.md'),
  size: null,
};
const imageFile: SidebarDragPayload = {
  v: 2,
  kind: 'asset',
  assetPath: 'assets/diagram.png',
  mediaKind: 'image',
};

test.each([
  { item: 'page', at: 'start', offset: 0, payload: pageLink, page: '[[guides/setup]]Alpha Bravo' },
  { item: 'page', at: 'middle', offset: 3, payload: pageLink, page: 'Alp[[guides/setup]]ha Bravo' },
  { item: 'page', at: 'end', offset: 11, payload: pageLink, page: 'Alpha Bravo[[guides/setup]]' },
  {
    item: 'image',
    at: 'start',
    offset: 0,
    payload: imageFile,
    page: '<img src="/assets/diagram.png" />\n\nAlpha Bravo',
  },
  {
    item: 'image',
    at: 'middle',
    offset: 3,
    payload: imageFile,
    page: 'Alp\n\n<img src="/assets/diagram.png" />\n\nha Bravo',
  },
  {
    item: 'image',
    at: 'end',
    offset: 11,
    payload: imageFile,
    page: 'Alpha Bravo\n\n<img src="/assets/diagram.png" />',
  },
])(
  'a sidebar $item dropped at the $at of paragraph text lands at that point',
  ({ offset, payload, page }) => {
    const editor = mountPage('Alpha Bravo');

    dispatchDrag(editor, 'drop', 1 + offset, sidebarDragData(payload));

    expect(pageMarkdown(editor)).toBe(page);
  },
);

test('a drop is its own undo step between the typing before and after it', () => {
  const editor = mountPage('Bravo\n\nCharlie');
  readUndoManager(editor)?.clear();
  insertLocal(editor, ' before', 1 + 'Bravo'.length);

  dispatchDrag(
    editor,
    'drop',
    gapAfterFirstBlock(editor),
    sidebarDragData({
      v: 2,
      kind: 'doc',
      path: storedDocumentPath('guides/setup.md'),
      size: null,
    }),
  );
  insertLocal(editor, ' after', editor.state.doc.content.size - 1);
  expect(pageMarkdown(editor)).toBe('Bravo before\n\n[[guides/setup]]\n\nCharlie after');

  editor.commands.undo();
  expect(pageMarkdown(editor)).toBe('Bravo before\n\n[[guides/setup]]\n\nCharlie');
  editor.commands.undo();
  expect(pageMarkdown(editor)).toBe('Bravo before\n\nCharlie');
});

test("a sidebar drop of a payload this window's sidebar did not write is claimed and inserts nothing", () => {
  const editor = mountPage('Bravo\n\nCharlie');
  const written = sidebarDragData({
    v: 2,
    kind: 'doc',
    path: storedDocumentPath('guides/setup.md'),
    size: null,
  });
  const outside = new DataTransfer();
  outside.setData(
    OK_SIDEBAR_DRAG_MIME,
    JSON.stringify({
      v: 2,
      kind: 'doc',
      path: 'guides/other.md',
      size: null,
    }),
  );
  outside.setData('text/plain', 'guides/other');

  const outcome = dispatchDrag(editor, 'drop', gapAfterFirstBlock(editor), outside);

  expect(outcome.prevented).toBe(true);
  expect(pageMarkdown(editor)).toBe('Bravo\n\nCharlie');

  dispatchDrag(editor, 'drop', gapAfterFirstBlock(editor), written);
  expect(pageMarkdown(editor)).toBe('Bravo\n\n[[guides/setup]]\n\nCharlie');
});

test('a sidebar drag over the page is accepted as a copy, kept from the page, and shows one drop line', () => {
  const editor = mountPage('Bravo\n\nCharlie');
  const transfer = sidebarDragData({
    v: 2,
    kind: 'doc',
    path: storedDocumentPath('guides/setup.md'),
    size: null,
  });
  const host = editor.view.dom.parentElement;
  if (!host) throw new Error('Expected a mounted editor');
  host.style.position = 'relative';

  const outcome = dispatchDrag(editor, 'dragover', gapAfterFirstBlock(editor), transfer);

  expect(outcome).toEqual({ prevented: true, reachedDocument: false });
  expect(transfer.dropEffect).toBe('copy');
  expect(host.querySelectorAll('.prosemirror-dropcursor-block')).toHaveLength(1);
  expect(host.querySelectorAll('.prosemirror-dropcursor-inline')).toHaveLength(0);
});

function findNode(editor: Editor, matches: (node: ProseMirrorNode) => boolean): ProseMirrorNode {
  let found: ProseMirrorNode | null = null;
  editor.state.doc.descendants((node) => {
    if (!found && matches(node)) found = node;
    return !found;
  });
  if (!found) throw new Error('fixture page is missing the node under test');
  return found;
}

function byType(type: string, componentName?: string) {
  return (node: ProseMirrorNode) =>
    node.type.name === type &&
    (componentName === undefined || node.attrs.componentName === componentName);
}

const closedNodePage = [
  '```js',
  'const x = 1;',
  '```',
  '',
  'Inline <Badge text="b" /> here',
  '',
  '<img src="/a.png" />',
  '',
  '![[x.pdf]]',
  '',
  '$$',
  'x^2',
  '$$',
  '',
  '<Callout>',
  '',
  'Inside',
  '',
  '</Callout>',
  '',
  '# Heading',
  '',
  '> Quote',
  '',
  '- item',
  '',
  '| a | b |',
  '| - | - |',
  '| c | d |',
].join('\n');

test('a sidebar item can land in text, a list, a table or a callout, never inside code, a card or raw source', () => {
  const editor = mountPage(closedNodePage);
  const closed = (matches: (node: ProseMirrorNode) => boolean) =>
    isClosedToSidebarDrop(findNode(editor, matches));

  expect({
    paragraph: closed(byType('paragraph')),
    heading: closed(byType('heading')),
    blockquote: closed(byType('blockquote')),
    listItem: closed(byType('listItem')),
    tableCell: closed(byType('tableCell')),
    callout: closed(byType('jsxComponent', 'Callout')),
  }).toEqual({
    paragraph: false,
    heading: false,
    blockquote: false,
    listItem: false,
    tableCell: false,
    callout: false,
  });
  expect({
    codeBlock: closed(byType('codeBlock')),
    inlineJsx: closed(byType('jsxInline')),
    image: closed(byType('jsxComponent', 'img')),
    fileCard: closed(byType('jsxComponent', 'WikiEmbedFile')),
    math: closed(byType('jsxComponent', 'DollarMath')),
  }).toEqual({ codeBlock: true, inlineJsx: true, image: true, fileCard: true, math: true });

  const { schema } = editor.state;
  const raw = schema.nodes.rawMdxFallback?.create(null, schema.text('<Widget title="w" />'));
  if (!raw) throw new Error('schema has no raw MDX fallback node');
  expect(isClosedToSidebarDrop(raw)).toBe(true);
});
