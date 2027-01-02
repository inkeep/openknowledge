import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { afterEach, assert, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  forgetSidebarDragPayload,
  OK_SIDEBAR_DRAG_MIME,
  type SidebarDragPayload,
  writeSidebarDragPayload,
} from '@/lib/sidebar-drag';
import { imageRequestsDuring } from '../../../tests/foundation/image-requests.test-helper';
import { mountClipboardEditor } from '../clipboard/clipboard-editor.test-helper';
import { insertLocal, readUndoManager } from '../editor-rig.test-helper';
import { getSharedMarkdownManager } from '../utils/md-singleton';
import { sharedExtensions } from './shared';
import { SidebarDropInsert } from './sidebar-drop-insert';

const disposers: (() => void)[] = [];
const HEIGHTS = { middle: 0.5, 'upper half': 0.2, 'lower half': 0.8 };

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

function dropOnText(
  editor: Editor,
  before: string,
  transfer: DataTransfer,
  height?: keyof typeof HEIGHTS,
) {
  return dragOnText(editor, 'drop', before, transfer, height);
}

function dragOnText(
  editor: Editor,
  type: 'dragover' | 'drop',
  before: string,
  transfer: DataTransfer,
  height: keyof typeof HEIGHTS = 'middle',
) {
  let pos: number | undefined =
    before === '' && editor.state.doc.textContent === '' ? 1 : undefined;
  editor.state.doc.descendants((node, start) => {
    const at = node.isText ? (node.text?.indexOf(before) ?? -1) : -1;
    if (at >= 0) pos ??= start + at + before.length;
  });
  if (pos === undefined) throw new Error(`The page does not say ${before}`);
  return dropAt(editor, type, pos, transfer, height);
}

function dropAt(
  editor: Editor,
  type: 'dragover' | 'drop',
  pos: number,
  transfer: DataTransfer,
  height: keyof typeof HEIGHTS = 'middle',
) {
  const caret = editor.view.coordsAtPos(pos);
  const point = {
    clientX: caret.left,
    clientY: caret.top + (caret.bottom - caret.top) * HEIGHTS[height],
  };
  const under = document.elementFromPoint(point.clientX, point.clientY) ?? editor.view.dom;
  const event = new DragEvent(type, {
    ...point,
    bubbles: true,
    cancelable: true,
    dataTransfer: transfer,
  });
  (editor.view.dom.contains(under) ? under : editor.view.dom).dispatchEvent(event);
  return event;
}

function dragged(payload: SidebarDragPayload, marked?: SidebarDragPayload[]): DataTransfer {
  const transfer = new DataTransfer();
  writeSidebarDragPayload(transfer, payload, marked);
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
const bill: SidebarDragPayload = {
  v: 2,
  kind: 'asset',
  assetPath: 'assets/bill.pdf',
  mediaKind: null,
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

test.each([
  {
    line: 'an empty step',
    page: '1. Verify\n2.\n3. Count',
    saved: '1. Verify\n2. <img src="/assets/diagram.png" />\n   Use drawer two.\n3. Count',
  },
  {
    line: 'an empty line between two lists',
    page: '1. Verify\n\n\n\n- Count',
    saved: '1. Verify\n\n<img src="/assets/diagram.png" />\n\nUse drawer two.\n\n- Count',
  },
])('words typed after an image is dropped on $line go below it', ({ page, saved }) => {
  const editor = mountPage(page);
  let empty: number | undefined;
  editor.state.doc.descendants((node, pos) => {
    if (node.isTextblock && node.content.size === 0) empty ??= pos + 1;
  });
  assert(empty !== undefined);
  dropAt(editor, 'drop', empty, dragged(image));
  editor.view.dispatch(editor.state.tr.insertText('Use drawer two.'));
  expect(pageMarkdown(editor)).toBe(saved);
});

test.each([
  {
    item: 'a picture',
    into: 'the end of a done to-do',
    payload: image,
    page: '- [x] Secure the gate\n- [ ] Check power',
    before: 'gate',
    saved:
      '- [x] Secure the gate\n  <img src="/assets/diagram.png" />\n  East entrance\n- [ ] Check power',
  },
  {
    item: 'a picture',
    into: 'a table cell',
    payload: image,
    page: '| Taxi | Proof |\n| --- | --- |\n| Finn | Bill |',
    before: 'Bill',
    saved:
      '| Taxi | Proof |\n| --- | --- |\n| Finn | Bill![diagram](/assets/diagram.png)East entrance |',
  },
  {
    item: 'a PDF',
    into: 'a table cell',
    payload: bill,
    page: '| Taxi | Proof |\n| --- | --- |\n| Finn | Bill |',
    before: 'Bill',
    saved:
      '| Taxi | Proof |\n| --- | --- |\n| Finn | Bill[bill.pdf](../assets/bill.pdf)East entrance |',
  },
  {
    item: 'a page',
    into: 'a sentence',
    payload: setup,
    page: 'Alpha Bravo',
    before: 'Alp',
    saved: 'Alp[[guides/setup]]East entranceha Bravo',
  },
])(
  'words typed after $item is dropped into $into go behind it',
  ({ payload, page, before, saved }) => {
    const editor = mountPage(page);
    dropOnText(editor, before, dragged(payload));
    editor.view.dispatch(editor.state.tr.insertText('East entrance'));
    expect(pageMarkdown(editor)).toBe(saved);
  },
);

test.each([
  ['page', setup, '[[guides/setup]]'],
  ['image', image, '[diagram.png](../assets/diagram.png)'],
])('a sidebar %s dropped into a hidden note stays in it, in one line', (_item, payload, link) => {
  const editor = mountPage('Price. %%ask Ana about it%% end.');
  dropOnText(editor, 'ask Ana ', dragged(payload));
  expect(pageMarkdown(editor)).toBe(`Price. %%ask Ana ${link}about it%% end.`);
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

test('a picture from Files stays inline in its cell after reopening the page', async () => {
  const table = (picture: string) =>
    `| Week | Route |\n| --- | --- |\n| One | From${picture} here |`;
  const editor = mountPage(table(''));
  dropOnText(editor, 'From', dragged({ ...image, assetPath: 'assets/diagram.svg' }));
  const saved = pageMarkdown(editor);
  const src = '/assets/diagram.svg';
  expect(saved).toBe(table(`![diagram](${src})`));
  await imageRequestsDuring({ written: src, shown: src }, async () => {
    const reopened = await mountClipboardEditor(saved, 'notes/today.md');
    expect(pageMarkdown(reopened)).toBe(saved);
    const picture = () => reopened.view.dom.querySelector<HTMLImageElement>('td img');
    await expect.poll(() => picture()?.naturalWidth).toBe(8);
    expect(picture()?.getAttribute('src')).toBe(src);
  });

  editor.commands.undo();
  expect(pageMarkdown(editor)).toBe(table(''));
});

test('a sidebar file named like a web address stays a link to that file', () => {
  const editor = mountPage('Bravo');
  dropOnText(editor, 'Bravo', dragged(file('scripts/deploy.sh')));
  expect(pageMarkdown(editor)).toBe('Bravo[deploy.sh](../scripts/deploy.sh)');
});

const folder: SidebarDragPayload = { v: 2, kind: 'folder', folderPath: 'plans' };

test.each([
  {
    into: 'a hidden note in a sentence',
    page: 'Alpha %%ask first%% Bravo',
    after: 'ask ',
    saved:
      'Alpha %%ask first%% Bravo\n\n%%[[guides/setup]]%%\n\n[%%diagram.png%%](../assets/diagram.png)',
  },
  {
    into: 'a paragraph',
    page: 'Alpha Bravo\n\nCharlie',
    after: 'Bravo',
    saved: 'Alpha Bravo\n\n[[guides/setup]]\n\n<img src="/assets/diagram.png" />\n\n\nCharlie',
  },
  {
    into: 'an empty page',
    page: '',
    after: '',
    saved: '[[guides/setup]]\n\n<img src="/assets/diagram.png" />',
  },
  {
    into: 'a point that has points of its own',
    page: '1. Alpha\n   - Bravo\n2. Charlie',
    after: 'Alpha',
    saved:
      '1. Alpha\n   - Bravo\n2. [[guides/setup]]\n3. <img src="/assets/diagram.png" />\n4. Charlie',
  },
  {
    into: 'a to-do',
    page: '- [x] Alpha',
    after: 'Alpha',
    second: file('guides/other.md'),
    saved: '- [x] Alpha\n- [ ] [[guides/setup]]\n- [ ] [[guides/other]]',
  },
  {
    into: 'a to-do above a plain point',
    page: '- [x] Alpha\n- Bravo',
    after: 'Alpha',
    second: file('guides/other.md'),
    saved: '- [x] Alpha\n- [ ] [[guides/setup]]\n- [ ] [[guides/other]]\n- Bravo',
  },
  {
    into: 'a plain point above a to-do',
    page: '- Alpha\n- [x] Bravo',
    after: 'Alpha',
    second: file('guides/other.md'),
    saved: '- Alpha\n- [[guides/setup]]\n- [[guides/other]]\n- [x] Bravo',
  },
  {
    into: 'the upper half of a to-do below a plain point',
    page: '- Alpha\n- [x] Bravo',
    after: 'Bravo',
    height: 'upper half' as const,
    second: file('guides/other.md'),
    saved: '- Alpha\n- [ ] [[guides/setup]]\n- [ ] [[guides/other]]\n- [x] Bravo',
  },
  {
    into: 'a table cell with a page and an image selected',
    page: '| a | b |\n| --- | --- |\n| Alpha | d |',
    after: 'Alp',
    saved:
      '| a | b |\n| --- | --- |\n| Alpha<br />[[guides/setup]]<br />![diagram](/assets/diagram.png) | d |',
  },
  {
    into: 'a table cell with a page and a PDF selected',
    page: '| a | b |\n| --- | --- |\n| Alpha | d |',
    after: 'Alp',
    second: bill,
    saved:
      '| a | b |\n| --- | --- |\n| Alpha<br />[[guides/setup]]<br />[bill.pdf](../assets/bill.pdf) | d |',
  },
  {
    into: 'a table cell',
    page: '| Alpha | b |\n| --- | --- |\n| c | d |',
    after: 'Alpha',
    second: file('guides/other.md'),
    saved: '| Alpha<br />[[guides/setup]]<br />[[guides/other]] | b |\n| --- | --- |\n| c | d |',
  },
])(
  'marked items dropped into $into take a line each, without the folder, in one undo step',
  ({ page, after, height = 'lower half' as const, second = image, saved }) => {
    const editor = mountPage(page);
    const before = pageMarkdown(editor);
    readUndoManager(editor)?.clear();
    dropOnText(editor, after, dragged(folder, [setup, folder, second]), height);
    expect(pageMarkdown(editor)).toBe(saved);
    editor.commands.undo();
    expect(pageMarkdown(editor)).toBe(before);
  },
);

test.each([
  [
    'a picture last',
    [setup, image],
    '[[guides/setup]]\n\n<img src="/assets/diagram.png" />\n\nnext',
  ],
  ['a page last', [image, setup], '<img src="/assets/diagram.png" />\n\n[[guides/setup]]next'],
] as const)(
  'after marked items with %s, the next words stand behind them',
  (_last, marked, dropped) => {
    for (const [page, above] of [
      ['Alpha\n\nBravo', 'Alpha\n\n'],
      ['Bravo', ''],
    ]) {
      const editor = mountPage(page);
      dropOnText(editor, 'Bra', dragged(setup, [...marked]), 'upper half');
      editor.view.dispatch(editor.state.tr.insertText('next'));
      expect(pageMarkdown(editor)).toBe(`${above}${dropped}\n\nBravo`);
    }
  },
);

test('marked items dragged over the upper half of a line show their line above it and land there', () => {
  const editor = mountPage('Alpha\n\nBravo');
  const transfer = dragged(setup, [setup, file('guides/other.md')]);

  dragOnText(editor, 'dragover', 'Bra', transfer, 'upper half');
  const [alpha, bravo] = [...editor.view.dom.querySelectorAll('p')].map((paragraph) =>
    paragraph.getBoundingClientRect(),
  );
  const lines = [...document.querySelectorAll('.prosemirror-dropcursor-block')];
  expect(lines).toHaveLength(1);
  const { top, bottom } = lines[0].getBoundingClientRect();
  expect((top + bottom) / 2).toBeGreaterThanOrEqual(alpha.bottom - 1);
  expect((top + bottom) / 2).toBeLessThanOrEqual(bravo.top + 1);

  dropOnText(editor, 'Bra', transfer, 'upper half');
  expect(pageMarkdown(editor)).toBe('Alpha\n\n[[guides/setup]]\n\n[[guides/other]]\n\nBravo');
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
