import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { afterEach, expect, test } from 'vitest';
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
import { SidebarDropInsert } from './sidebar-drop-insert';

const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  forgetSidebarDragPayload();
});

function mountPage(markdown: string): Editor {
  const ydoc = new Y.Doc();
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [
      ...sharedExtensions,
      Collaboration.configure({ document: ydoc }),
      SidebarDropInsert.configure({ documentPath: 'notes/today.md' }),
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

function dropOnText(editor: Editor, before: string, transfer: DataTransfer) {
  let pos: number | undefined;
  editor.state.doc.descendants((node, start) => {
    const at = node.isText ? (node.text?.indexOf(before) ?? -1) : -1;
    if (at >= 0) pos ??= start + at + before.length;
  });
  if (pos === undefined) throw new Error(`The page does not say ${before}`);
  const caret = editor.view.coordsAtPos(pos);
  const point = { clientX: caret.left, clientY: (caret.top + caret.bottom) / 2 };
  const under = document.elementFromPoint(point.clientX, point.clientY) ?? editor.view.dom;
  const event = new DragEvent('drop', {
    ...point,
    bubbles: true,
    cancelable: true,
    dataTransfer: transfer,
  });
  (editor.view.dom.contains(under) ? under : editor.view.dom).dispatchEvent(event);
  return event;
}

function dragged(payload: SidebarDragPayload): DataTransfer {
  const transfer = new DataTransfer();
  writeSidebarDragPayload(transfer, payload);
  return transfer;
}

const file = (path: string): SidebarDragPayload => ({
  v: 2,
  kind: 'doc',
  path: storedDocumentPath(path),
  size: null,
});
const setup = file('guides/setup.md');
const image: SidebarDragPayload = {
  v: 2,
  kind: 'asset',
  assetPath: 'assets/diagram.png',
  mediaKind: 'image',
};

test.each([
  {
    item: 'page',
    at: 'start',
    before: '',
    payload: setup,
    page: '[[guides/setup]]Alpha Bravo',
  },
  {
    item: 'page',
    at: 'middle',
    before: 'Alp',
    payload: setup,
    page: 'Alp[[guides/setup]]ha Bravo',
  },
  { item: 'page', at: 'end', before: 'Bravo', payload: setup, page: 'Alpha Bravo[[guides/setup]]' },
  {
    item: 'image',
    at: 'start',
    before: '',
    payload: image,
    page: '<img src="/assets/diagram.png" />\n\nAlpha Bravo',
  },
  {
    item: 'image',
    at: 'middle',
    before: 'Alp',
    payload: image,
    page: 'Alp\n\n<img src="/assets/diagram.png" />\n\nha Bravo',
  },
  {
    item: 'image',
    at: 'end',
    before: 'Bravo',
    payload: image,
    page: 'Alpha Bravo\n\n<img src="/assets/diagram.png" />',
  },
])('a sidebar $item dropped at the $at of a paragraph lands there', ({ before, payload, page }) => {
  const editor = mountPage('Alpha Bravo');
  dropOnText(editor, before, dragged(payload));
  expect(pageMarkdown(editor)).toBe(page);
});

test('a page dropped in a heading, quote, list or table lands inside it', () => {
  const page = (link: string) =>
    [
      `# Hea${link}ding`,
      `> Quo${link}te`,
      `- ite${link}m`,
      `| cel${link}l | b |\n| --- | --- |\n| c | d |`,
    ].join('\n\n');
  const editor = mountPage(page(''));
  expect(pageMarkdown(editor)).toBe(page(''));
  for (const word of ['Hea', 'Quo', 'ite', 'cel']) dropOnText(editor, word, dragged(setup));
  expect(pageMarkdown(editor)).toBe(page('[[guides/setup]]'));
});

test('a sidebar file named like a web address stays a link to that file', () => {
  const editor = mountPage('Bravo');
  dropOnText(editor, 'Bravo', dragged(file('scripts/deploy.sh')));
  expect(pageMarkdown(editor)).toBe('Bravo[deploy.sh](../scripts/deploy.sh)');
});

test('a drop is its own undo step between the typing before and after it', () => {
  const editor = mountPage('Bravo');
  readUndoManager(editor)?.clear();
  insertLocal(editor, ' before', 1 + 'Bravo'.length);
  dropOnText(editor, 'before', dragged(setup));
  insertLocal(editor, ' after', editor.state.doc.content.size - 1);
  expect(pageMarkdown(editor)).toBe('Bravo before[[guides/setup]] after');

  editor.commands.undo();
  expect(pageMarkdown(editor)).toBe('Bravo before[[guides/setup]]');
  editor.commands.undo();
  expect(pageMarkdown(editor)).toBe('Bravo before');
});

test("a sidebar drop of a payload this window's sidebar did not write is claimed and inserts nothing", () => {
  const editor = mountPage('Bravo');
  const written = dragged(setup);
  const outside = new DataTransfer();
  outside.setData(
    OK_SIDEBAR_DRAG_MIME,
    JSON.stringify({ v: 2, kind: 'doc', path: 'guides/other.md', size: null }),
  );
  outside.setData('text/plain', 'guides/other');

  expect(dropOnText(editor, 'Bravo', outside).defaultPrevented).toBe(true);
  expect(pageMarkdown(editor)).toBe('Bravo');

  dropOnText(editor, 'Bravo', written);
  expect(pageMarkdown(editor)).toBe('Bravo[[guides/setup]]');
});
