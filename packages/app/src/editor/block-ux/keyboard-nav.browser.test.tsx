import { cleanup } from '@testing-library/react';
import { GapCursor } from '@tiptap/pm/gapcursor';
import {
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { type Editor, EditorContent, isMacOS, useEditor } from '@tiptap/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { withEmptyFileList } from '../../../tests/browser/editor-files.test-helper';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import realShotUrl from '../../../tests/stress/_fixtures/real-shot.png?url';
import { ASK_COMPOSER_HEIGHT_RESERVE_PX, publishAskComposerHeight } from '../ask-composer-inset';
import { BubbleMenuBar } from '../bubble-menu/BubbleMenuBar';
import { DOCUMENT_SCROLL_HOST_CLASS, DOCUMENT_SCROLL_HOST_SELECTOR } from '../document-scrollports';
import { textPosition } from '../editor-rig.test-helper';
import { sharedExtensions } from '../extensions/shared';
import { getSharedMarkdownManager } from '../utils/md-singleton';

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

withEmptyFileList();

const editorLabel = 'Document content';
const uncaughtErrors: string[] = [];
const recordUncaughtError = (event: ErrorEvent) => {
  uncaughtErrors.push(String(event.message));
};

beforeEach(() => {
  uncaughtErrors.length = 0;
  window.addEventListener('error', recordUncaughtError);
});

afterEach(() => {
  window.removeEventListener('error', recordUncaughtError);
});

type SelectionSummary = { kind: string; from: number; to: number; nodeType: string | null };

function describeSelection(selection: Transaction['selection']): SelectionSummary {
  return {
    kind: selection instanceof NodeSelection ? 'node' : selection.constructor.name,
    from: selection.from,
    to: selection.to,
    nodeType: selection instanceof NodeSelection ? selection.node.type.name : null,
  };
}

function DocumentWithToolbar({
  content,
  onEditor,
}: {
  content: object;
  onEditor: (editor: Editor) => void;
}) {
  const [mountedEditor, setMountedEditor] = useState<Editor | null>(null);
  const editor = useEditor({
    extensions: sharedExtensions,
    editable: true,
    content,
    immediatelyRender: true,
    editorProps: { attributes: { role: 'textbox', 'aria-label': editorLabel } },
    onCreate: ({ editor }) => {
      onEditor(editor);
      setMountedEditor(editor);
    },
  });
  return (
    <CollaborationSessionContext value={null}>
      <PageListProvider enabled={false}>
        <div className={`${DOCUMENT_SCROLL_HOST_CLASS} h-dvh overflow-y-auto p-12`}>
          <EditorContent editor={editor} />
        </div>
        {mountedEditor && <BubbleMenuBar editor={mountedEditor} />}
      </PageListProvider>
    </CollaborationSessionContext>
  );
}

function renderDocument(content: object) {
  let mounted: Editor | null = null;
  renderWithI18n(
    <DocumentWithToolbar
      content={content}
      onEditor={(editor) => {
        mounted = editor;
      }}
    />,
  );
  return () => mounted ?? expect.unreachable('editor mounted');
}

function trackDispatchedSelections(editor: Editor): SelectionSummary[] {
  const dispatched: SelectionSummary[] = [];
  editor.registerPlugin(
    new Plugin({
      key: new PluginKey('dispatched-selections'),
      filterTransaction: (transaction) => {
        dispatched.push(describeSelection(transaction.selection));
        return true;
      },
    }),
  );
  return dispatched;
}

function textNodeSelections(selections: SelectionSummary[]): SelectionSummary[] {
  return selections.filter(
    (selection) => selection.kind === 'node' && selection.nodeType === 'text',
  );
}

function toolbarIsVisible(): boolean {
  return (
    page
      .getByTestId('bubble-menu-bar')
      .query()
      ?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) === true
  );
}

async function nodeSelectInlineNodeAfter(
  getEditor: () => Editor,
  clickText: string,
  textStart: number,
) {
  await page.viewport(1000, 800);
  await page.getByText(clickText, { exact: false }).first().click();
  await expect.element(page.getByRole('textbox', { name: editorLabel })).toHaveFocus();
  getEditor().commands.setTextSelection(textStart);
  await expect.poll(() => getEditor().state.selection.from).toBe(textStart);
  await userEvent.keyboard('{ArrowRight}{ArrowRight}');
  await expect.poll(() => getEditor().state.selection.from).toBe(textStart + 2);
  await userEvent.keyboard('{ArrowRight}');
  await expect.poll(() => describeSelection(getEditor().state.selection).kind).toBe('node');
  await expect.poll(toolbarIsVisible).toBe(true);
}

function paragraphWithInlineNode(node: object) {
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'ab' },
          node,
          { type: 'text', text: ' trailing words here' },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'Second line of text' }] },
    ],
  };
}

const INLINE_NODES_FOLLOWED_BY_TEXT: Array<[string, object]> = [
  ['tag', { type: 'tag', attrs: { value: 'sample' } }],
  ['image', { type: 'image', attrs: { src: PIXEL, alt: 'pixel' } }],
];

for (const [name, node] of INLINE_NODES_FOLLOWED_BY_TEXT) {
  test(`ArrowDown from a selected inline ${name} followed by text moves on without node-selecting the text or breaking the formatting toolbar`, async () => {
    const getEditor = renderDocument(paragraphWithInlineNode(node));
    await nodeSelectInlineNodeAfter(getEditor, 'trailing words here', 1);
    const dispatched = trackDispatchedSelections(getEditor());

    await userEvent.keyboard('{ArrowDown}');

    await expect
      .poll(() => ({ uncaughtErrors: [...uncaughtErrors], toolbarVisible: toolbarIsVisible() }))
      .toEqual({ uncaughtErrors: [], toolbarVisible: false });
    expect(textNodeSelections(dispatched)).toEqual([]);
    expect(getEditor().state.selection.empty).toBe(true);
  });
}

test('ArrowUp from a selected inline tag after text in a later paragraph moves on without node-selecting text', async () => {
  const getEditor = renderDocument({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'First line words' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'ab' },
          { type: 'tag', attrs: { value: 'sample' } },
          { type: 'text', text: ' tail words' },
        ],
      },
    ],
  });
  const secondParagraphStart = 'First line words'.length + 3;
  await nodeSelectInlineNodeAfter(getEditor, 'tail words', secondParagraphStart);
  const dispatched = trackDispatchedSelections(getEditor());

  await userEvent.keyboard('{ArrowUp}');

  await expect
    .poll(() => ({ uncaughtErrors: [...uncaughtErrors], toolbarVisible: toolbarIsVisible() }))
    .toEqual({ uncaughtErrors: [], toolbarVisible: false });
  expect(textNodeSelections(dispatched)).toEqual([]);
  expect(getEditor().state.selection.empty).toBe(true);
});

function openDocument(content: object): Promise<Editor> {
  const ready = Promise.withResolvers<Editor>();
  renderWithI18n(<DocumentWithToolbar content={content} onEditor={ready.resolve} />);
  return ready.promise;
}

async function openMarkdown(source: string, blockCount = 0): Promise<Editor> {
  const editor = await openDocument(getSharedMarkdownManager().parse(source));
  await vi.waitFor(() => expect(blocks()).toHaveLength(blockCount));
  return editor;
}

async function openBlocks(...content: object[]): Promise<Editor> {
  await page.viewport(1000, 800);
  const editor = await openDocument({ type: 'doc', content });
  editor.view.dom.focus();
  return editor;
}

async function putCaretIn(editor: Editor, text: string, edge: 'start' | 'end'): Promise<void> {
  const start = textPosition(editor, text);
  editor
    .chain()
    .focus()
    .setTextSelection(edge === 'start' ? start : start + text.length)
    .run();
  await expect.element(page.getByRole('textbox', { name: editorLabel })).toHaveFocus();
}

const blocks = () => [...document.querySelectorAll<HTMLElement>('.jsx-component-wrapper')];

function blockTitled(title: string): HTMLElement {
  const block = blocks().findLast(({ textContent }) => textContent.includes(title));
  return block ?? expect.unreachable(`no block reads "${title}"`);
}

const selectedBlocks = () => blocks().filter((block) => block.dataset.selected === 'true');

function hasOutline(block: HTMLElement): boolean {
  const { opacity, borderTopColor, borderTopWidth } = getComputedStyle(block, '::after');
  return opacity === '1' && borderTopColor !== 'rgba(0, 0, 0, 0)' && borderTopWidth !== '0px';
}

function selectBlock(editor: Editor, componentName: string): void {
  editor.state.doc.descendants((node, pos) => {
    if (node.attrs.componentName === componentName) editor.commands.setNodeSelection(pos);
  });
}

describe('a block component beside text', () => {
  test.each([
    { key: 'ArrowDown', from: 'Above', edge: 'end', selects: 'First' },
    { key: 'ArrowRight', from: 'Above', edge: 'end', selects: 'First' },
    { key: 'ArrowUp', from: 'Below', edge: 'start', selects: 'Second' },
    { key: 'ArrowLeft', from: 'Below', edge: 'start', selects: 'Second' },
  ] as const)(
    '$key from the text beside a block with nothing to type in selects that block only',
    async ({ key, from, edge, selects }) => {
      const editor = await openMarkdown(
        'Above\n\n<Callout type="note" title="First" />\n\n<Callout type="tip" title="Second" />\n\nBelow\n',
        2,
      );
      await putCaretIn(editor, from, edge);

      await userEvent.keyboard(`{${key}}`);

      await expect.poll(selectedBlocks).toEqual([blockTitled(selects)]);
    },
  );

  test.each([
    { key: 'ArrowDown', from: 'Above', edge: 'end', typed: ['Above', 'XInside', 'Below'] },
    { key: 'ArrowRight', from: 'Above', edge: 'end', typed: ['Above', 'XInside', 'Below'] },
    { key: 'ArrowLeft', from: 'Below', edge: 'start', typed: ['Above', 'InsideX', 'Below'] },
    { key: 'ArrowUp', from: 'Below', edge: 'start', typed: ['Above', 'InsideX', 'Below'] },
    { key: 'ArrowUp', from: 'Inside', edge: 'start', typed: ['AboveX', 'Inside', 'Below'] },
  ] as const)(
    'typing after $key from the $edge of "$from", around a block with text in it, reads $typed',
    async ({ key, from, edge, typed }) => {
      const editor = await openMarkdown(
        'Above\n\n<Callout type="note">\n\nInside\n\n</Callout>\n\nBelow\n',
        1,
      );
      await putCaretIn(editor, from, edge);

      await userEvent.keyboard(`{${key}}X`);

      const paragraphs: string[] = [];
      editor.state.doc.descendants((node) => {
        if (node.isTextblock) paragraphs.push(node.textContent);
      });
      expect(paragraphs).toEqual(typed);
    },
  );
});

describe('a selected block component', () => {
  const NESTED =
    '<Callout type="note">\n\n<Accordion title="Inner">\n\nText\n\n</Accordion>\n\n</Callout>\n';

  test.each(['Callout', 'Accordion'])(
    'is the only block shown as selected, when the %s of two nested blocks is',
    async (componentName) => {
      const editor = await openMarkdown(NESTED, 2);

      selectBlock(editor, componentName);

      await expect.poll(selectedBlocks).not.toEqual([]);
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));

      expect(selectedBlocks().map((block) => block.dataset.componentType)).toEqual([
        componentName.toLowerCase(),
      ]);
    },
  );

  test.each([
    { colors: 'ordinary colors', emulate: async () => {} },
    { colors: 'high contrast', emulate: () => emulateForcedColors('dark') },
  ])('can be told apart from the block beside it in $colors', async ({ emulate }) => {
    await emulate();
    const editor = await openMarkdown(
      '<Accordion title="Beside" />\n\n<Callout type="note" title="Chosen">\n\nHeld text\n\n</Callout>\n',
      2,
    );

    selectBlock(editor, 'Callout');

    await expect.poll(() => hasOutline(blockTitled('Chosen'))).toBe(true);
    expect(hasOutline(blockTitled('Beside'))).toBe(false);
    await expect.element(page.getByText('Held text')).toBeVisible();
  });

  test('a selected file can be told apart in high contrast, where its background color is not shown', async () => {
    await emulateForcedColors('dark');
    const editor = await openMarkdown('<File src="/one.pdf" />\n\n<File src="/two.pdf" />\n', 2);

    editor.commands.setNodeSelection(0);

    await expect.poll(() => hasOutline(blockTitled('one.pdf'))).toBe(true);
    expect(hasOutline(blockTitled('two.pdf'))).toBe(false);
  });

  test('shows its outline again once a drag of it is given up', async () => {
    const editor = await openMarkdown('<Callout type="note" title="Held" />\n', 1);
    const block = blockTitled('Held');
    selectBlock(editor, 'Callout');
    await expect.poll(() => hasOutline(block)).toBe(true);

    block.dispatchEvent(new DragEvent('dragstart', { bubbles: true }));
    await expect.poll(() => hasOutline(block)).toBe(false);
    block.dispatchEvent(new DragEvent('dragend', { bubbles: true }));

    await expect.poll(() => hasOutline(block)).toBe(true);
  });

  test('shows its outline at once for a reader who asked for less motion', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await openMarkdown('<Callout type="note" title="Still" />\n', 1);

    expect(getComputedStyle(blockTitled('Still'), '::after').transitionDuration).toBe('0s');
  });
});

test('a click into the source of a block that could not be read makes that block the selected one', async () => {
  const editor = await openDocument({
    type: 'doc',
    content: [
      { type: 'rawMdxFallback', content: [{ type: 'text', text: '<Foo>some text</Bar>' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Below' }] },
    ],
  });
  await putCaretIn(editor, 'Below', 'end');

  const source = page.getByRole('textbox', { name: /^Editing broken MDX source/ });
  await expect.element(source).toHaveClass('cm-content');
  await userEvent.click(source);

  await expect
    .poll(() => describeSelection(editor.state.selection).nodeType)
    .toBe('rawMdxFallback');
});

test.each([
  { image: '<img src="/dot.png" />', alt: 'no alt text', asks: true },
  { image: '<img src="/dot.png" alt="" />', alt: 'an alt text left empty on purpose', asks: false },
  { image: '<img src="/dot.png" alt="A dot" />', alt: 'an alt text', asks: false },
])('an image with $alt keeps its settings button on show: $asks', async ({ image, asks }) => {
  await userEvent.hover(document.body, { position: { x: 0, y: 0 } });
  await openMarkdown(`${image}\n`, 1);

  const settings = page.getByRole('button', { name: 'Image properties' }).element();
  const chrome = settings.closest('.jsx-component-chrome');
  if (chrome === null) throw new Error('The settings button is outside the block controls');
  await expect.poll(() => getComputedStyle(chrome).opacity).toBe(asks ? '1' : '0');
});

test('the toolbar of a selected paragraph stays closed when the editor has lost the keyboard, until somebody comes back', async () => {
  const editor = await openBlocks(paragraph('alpha'));
  editor.commands.setNodeSelection(0);
  await expect.poll(toolbarIsVisible).toBe(true);
  editor.commands.setTextSelection(1);
  await expect.poll(toolbarIsVisible).toBe(false);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  editor.commands.setNodeSelection(0);
  editor.view.dom.blur();
  await vi.advanceTimersByTimeAsync(1000);
  vi.useRealTimers();

  expect(describeSelection(editor.state.selection).nodeType).toBe('paragraph');
  expect(toolbarIsVisible()).toBe(false);

  editor.view.dom.focus();
  await expect.poll(toolbarIsVisible).toBe(true);
});

const paragraph = (text: string) => ({
  type: 'paragraph',
  content: text === '' ? [] : [{ type: 'text', text }],
});
const component = (componentName: string, props: object, ...content: object[]) => ({
  type: 'jsxComponent',
  attrs: { componentName, kind: 'element', props },
  content,
});
const callout = (...content: object[]) => component('Callout', { type: 'note' }, ...content);
const closedAccordion = component('Accordion', { title: 'Closed' }, paragraph('hidden'));
const tableOf = (...rows: (string | object[])[][]) => ({
  type: 'table',
  content: rows.map((cells, row) => ({
    type: 'tableRow',
    content: cells.map((cell) => ({
      type: row === 0 ? 'tableHeader' : 'tableCell',
      content: typeof cell === 'string' ? [paragraph(cell)] : cell,
    })),
  })),
});
const table = (...cells: string[]) => tableOf(cells);
const quote = (...content: object[]) => ({ type: 'blockquote', content });
const divider = { type: 'thematicBreak' };
const htmlPreview = {
  type: 'codeBlock',
  attrs: { language: 'html', meta: 'preview' },
  content: [{ type: 'text', text: 'hidden' }],
};

const BLOCKS_WITH_TEXT: Array<[string, object]> = [
  ['paragraph', paragraph('beta')],
  ['list', { type: 'list', content: [{ type: 'listItem', content: [paragraph('beta')] }] }],
  ['quote', quote(paragraph('beta'))],
  ['code block', { type: 'codeBlock', content: [{ type: 'text', text: 'beta' }] }],
];

function textAndBlocks(editor: Editor): { text: string; blocks: string[] } {
  const blocks: string[] = [];
  editor.state.doc.descendants((node) => {
    if (!node.isText) blocks.push(node.type.name);
  });
  return { text: editor.state.doc.textContent, blocks };
}

const arrowKeys = ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'];

test.each(arrowKeys)('%s skips a closed accordion from the adjacent line', async (key) => {
  const forward = key === 'ArrowDown' || key === 'ArrowRight';
  const editor = await openBlocks(paragraph('above'), closedAccordion, paragraph('below'));
  await putCaretIn(editor, forward ? 'above' : 'below', forward ? 'end' : 'start');
  await userEvent.keyboard(`{${key}}`);
  expect(editor.state.selection.head).toBe(
    forward ? textPosition(editor, 'below') : textPosition(editor, 'above') + 'above'.length,
  );
});

test.each(arrowKeys)('%s from a selected divider skips a closed accordion', async (key) => {
  const forward = key === 'ArrowDown' || key === 'ArrowRight';
  const line = paragraph('Visible');
  const editor = forward
    ? await openBlocks(divider, closedAccordion, line)
    : await openBlocks(line, closedAccordion, divider);
  editor.view.focus();
  editor.commands.setNodeSelection(forward ? 0 : editor.state.doc.content.size - 1);
  await userEvent.keyboard(`{${key}}X`);
  expect(editor.state.doc.child(forward ? 2 : 0).textContent).toBe(
    forward ? 'XVisible' : 'VisibleX',
  );
});

test('Up out of a callout skips the closed accordion above it', async () => {
  const editor = await openBlocks(paragraph('Top'), closedAccordion, callout(paragraph('Inside')));
  await putCaretIn(editor, 'Inside', 'start');
  await userEvent.keyboard('{ArrowUp}');
  expect(editor.state.selection.head).toBe(textPosition(editor, 'Top') + 'Top'.length);
});

test.each(arrowKeys)('%s from a gap skips a closed accordion before paste', async (key) => {
  const forward = key === 'ArrowDown' || key === 'ArrowRight';
  const line = paragraph('Last');
  const editor = forward
    ? await openBlocks(closedAccordion, line)
    : await openBlocks(line, closedAccordion);
  const { doc, tr } = editor.state;
  const gap = new GapCursor(doc.resolve(forward ? 0 : doc.content.size));
  editor.view.dispatch(tr.setSelection(gap));

  await userEvent.keyboard(`{${key}}`);
  editor.view.pasteText('X');

  expect(editor.state.doc.children.map((block) => block.textContent)).toEqual(
    forward ? ['hidden', 'XLast'] : ['LastX', 'hidden'],
  );
});

const lastTable = tableOf(['Item'], ['Tea']);

test.each([
  { place: 'page', block: lastTable, key: 'ArrowRight' },
  { place: 'right-to-left page', block: lastTable, key: 'ArrowLeft' },
  {
    place: 'list',
    block: {
      type: 'list',
      content: [{ type: 'listItem', content: [paragraph('Before'), lastTable] }],
    },
    key: 'ArrowRight',
  },
  { place: 'quote', block: quote(lastTable), key: 'ArrowRight' },
  { place: 'callout', block: callout(paragraph('Before'), lastTable), key: 'ArrowRight' },
])(
  '$key at the final gap after a table in a $place leaves the next word below it',
  async ({ block, key }) => {
    if (key === 'ArrowLeft') readRightToLeft();
    const editor = await openBlocks(paragraph('Above'), block);
    await putCaretIn(editor, 'Tea', 'end');
    await userEvent.keyboard('{ArrowDown}');
    if (block !== lastTable) await userEvent.keyboard('{ArrowRight}');
    expect(editor.state.selection).toBeInstanceOf(GapCursor);
    expect(editor.state.selection.head).toBe(editor.state.doc.content.size);
    const before = editor.state.doc.children.map((node) => node.textContent);

    await userEvent.keyboard(`{${key}}OK`);

    expect(editor.state.doc.children.map((node) => node.textContent)).toEqual([...before, 'OK']);
  },
);

test('Up at the gap before a divider leaves the editor usable', async () => {
  const editor = await openBlocks(divider, paragraph('Last'));
  const { doc, tr } = editor.state;
  editor.view.dispatch(tr.setSelection(new GapCursor(doc.resolve(0))));
  await userEvent.keyboard('{ArrowUp}X');
  expect(uncaughtErrors).toEqual([]);
  expect(editor.state.doc.textContent).toBe('XLast');
});

test.each(['ArrowUp', 'ArrowDown'])(
  '%s places the caret on the selected paragraph edge beside a closed accordion at the page edge',
  async (key) => {
    const down = key === 'ArrowDown';
    const line = paragraph('Keep me');
    const editor = down
      ? await openBlocks(line, closedAccordion)
      : await openBlocks(closedAccordion, line);
    editor.commands.setNodeSelection(textPosition(editor, 'Keep me') - 1);

    await userEvent.keyboard(`{${key}}`);
    expect(editor.state.selection.head).toBe(
      textPosition(editor, 'Keep me') + (down ? 'Keep me'.length : 0),
    );
  },
);

test('an arrow stays in place when only a closed accordion follows', async () => {
  const editor = await openBlocks(paragraph('above'), closedAccordion);
  await putCaretIn(editor, 'above', 'end');
  const { head } = editor.state.selection;
  await userEvent.keyboard('{ArrowDown}');
  expect(editor.state.selection.head).toBe(head);
});

const closedTable = component('Accordion', { title: 'Closed' }, table('hidden'));
const picture = component('img', { src: '/dot.png', alt: 'A dot' });

test.each([
  ['table inside a closed accordion', closedTable],
  ['picture inside a closed accordion', component('Accordion', { title: 'Closed' }, picture)],
  ['table inside a closed accordion in a quote', quote(closedTable)],
] as const)('Down skips the gap before a %s', async (_, folded) => {
  const editor = await openBlocks(paragraph('above'), folded, paragraph('below'));
  await putCaretIn(editor, 'above', 'end');
  await userEvent.keyboard('{ArrowDown}');
  editor.view.pasteText('X');
  expect(editor.state.doc.child(2).textContent).toBe('Xbelow');
});

const cellsInHeader = table('left', 'right');
const cellsBelowHeader = tableOf(['one', 'two'], ['left', 'right']);

test.each([
  { key: 'ArrowDown', from: 'left', place: 'in a header row', cells: cellsInHeader },
  { key: 'ArrowDown', from: 'right', place: 'in a header row', cells: cellsInHeader },
  { key: 'ArrowDown', from: 'left', place: 'below a header row', cells: cellsBelowHeader },
  { key: 'ArrowDown', from: 'right', place: 'below a header row', cells: cellsBelowHeader },
  { key: 'ArrowUp', from: 'left', place: 'in a header row', cells: cellsInHeader },
  { key: 'ArrowUp', from: 'right', place: 'in a header row', cells: cellsInHeader },
])(
  '$key out of the $from cell $place of a table skips a closed accordion',
  async ({ key, from, cells }) => {
    const down = key === 'ArrowDown';
    const editor = down
      ? await openBlocks(cells, closedAccordion, paragraph('Visible'))
      : await openBlocks(paragraph('Visible'), closedAccordion, cells);
    await putCaretIn(editor, from, down ? 'end' : 'start');
    await userEvent.keyboard(`{${key}}`);
    expect(editor.state.selection.head).toBe(
      textPosition(editor, 'Visible') + (down ? 0 : 'Visible'.length),
    );
  },
);

test('Down in a table above a closed accordion goes to the cell below', async () => {
  const cells = tableOf(['one', 'two'], ['three', 'four']);
  const editor = await openBlocks(cells, closedAccordion, paragraph('Visible'));
  await putCaretIn(editor, 'two', 'end');
  await userEvent.keyboard('{ArrowDown}');
  expect(editor.state.selection.head).toBe(textPosition(editor, 'four'));
});

test.each(['ArrowUp', 'ArrowLeft'])(
  '%s from a selected first cell skips a closed accordion above the table',
  async (key) => {
    const editor = await openBlocks(paragraph('Top'), closedAccordion, table('left', 'right'));
    const cell = textPosition(editor, 'left') - 2;
    editor.view.dispatch(
      editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cell)),
    );
    await userEvent.keyboard(`{${key}}`);
    expect(editor.state.selection.head).toBe(textPosition(editor, 'Top') + 'Top'.length);
  },
);

test('typing after Up from a selected first cell keeps its text when only a closed accordion is above', async () => {
  const editor = await openBlocks(closedAccordion, table('left', 'right'));
  const cell = textPosition(editor, 'left') - 2;
  editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cell)));
  await userEvent.keyboard('{ArrowUp}X');
  expect(editor.state.doc.textContent).toBe('hiddenXleftright');
});

test.each(arrowKeys)('%s from a text selection between two blocks throws nothing', async (key) => {
  const editor = await openBlocks(divider, divider, paragraph('Last'));
  editor.commands.setTextSelection(1);
  await userEvent.keyboard(`{${key}}`);
  expect(uncaughtErrors).toEqual([]);
});

function readRightToLeft(): void {
  const { dir } = document.documentElement;
  onTestFinished(() => {
    document.documentElement.dir = dir;
  });
  document.documentElement.dir = 'rtl';
}

test.each([
  {
    key: 'ArrowRight',
    text: 'Before',
    offset: 'Before'.length,
    holds: 'text',
    fold: closedAccordion,
  },
  {
    key: 'ArrowRight',
    text: 'Before',
    offset: 'Before'.length,
    holds: 'a table',
    fold: closedTable,
  },
  { key: 'ArrowLeft', text: 'After', offset: 0, holds: 'text', fold: closedAccordion },
  { key: 'ArrowLeft', text: 'After', offset: 0, holds: 'a table', fold: closedTable },
])(
  'in a right-to-left interface $key from a selected block above a closed accordion with $holds goes to "$text"',
  async ({ key, text, offset, fold }) => {
    readRightToLeft();
    const editor = await openBlocks(
      paragraph('Before'),
      paragraph('Chosen'),
      fold,
      paragraph('After'),
    );
    editor.commands.setNodeSelection(textPosition(editor, 'Chosen') - 1);
    await userEvent.keyboard(`{${key}}`);
    expect(editor.state.selection.head).toBe(textPosition(editor, text) + offset);
  },
);

test.each([
  { key: 'ArrowRight', after: [paragraph('below')], text: ['aboveX', 'hidden', 'below'] },
  { key: 'ArrowDown', after: [paragraph('below')], text: ['above', 'hidden', 'Xbelow'] },
  { key: 'ArrowDown', after: [], text: ['aboveX', 'hidden'] },
])(
  'typing after $key from marked text above a closed accordion reads $text',
  async ({ key, after, text }) => {
    const editor = await openBlocks(paragraph('above'), closedTable, ...after);
    const start = textPosition(editor, 'above');
    editor.commands.setTextSelection({ from: start, to: start + 'above'.length });
    await userEvent.keyboard(`{${key}}X`);
    expect(editor.state.doc.children.map((block) => block.textContent)).toEqual(text);
  },
);

const textsOf = (editor: Editor) => editor.state.doc.children.map((block) => block.textContent);

test.each(arrowKeys)('%s from a gap beside a picture skips a closed accordion', async (key) => {
  const forward = key === 'ArrowDown' || key === 'ArrowRight';
  const editor = await openBlocks(
    paragraph('Before'),
    closedAccordion,
    picture,
    picture,
    closedAccordion,
    paragraph('After'),
  );
  const { doc, tr } = editor.state;
  const [before, fold, first] = doc.children;
  const between = before.nodeSize + fold.nodeSize + first.nodeSize;
  editor.view.dispatch(tr.setSelection(new GapCursor(doc.resolve(between))));

  await userEvent.keyboard(`{${key}}`);
  editor.view.pasteText('X');

  expect(textsOf(editor)).toEqual(
    forward
      ? ['Before', 'hidden', '', '', 'hidden', 'XAfter']
      : ['BeforeX', 'hidden', '', '', 'hidden', 'After'],
  );
});

test.each(['ArrowRight', 'ArrowLeft'])(
  '%s from a selected paragraph beside a picture skips a closed accordion',
  async (key) => {
    const forward = key === 'ArrowRight';
    const blocks = [paragraph('Chosen'), picture, closedAccordion, paragraph('Visible')];
    const editor = await openBlocks(...(forward ? blocks : blocks.toReversed()));
    editor.commands.setNodeSelection(textPosition(editor, 'Chosen') - 1);

    await userEvent.keyboard(`{${key}}`);
    editor.view.pasteText('X');

    const texts = ['Chosen', '', 'hidden', forward ? 'XVisible' : 'VisibleX'];
    expect(textsOf(editor)).toEqual(forward ? texts : texts.toReversed());
  },
);

test('Down from a selected paragraph above a picture and a closed accordion selects the picture', async () => {
  const editor = await openBlocks(paragraph('Chosen'), picture, closedAccordion);
  editor.commands.setNodeSelection(0);
  await userEvent.keyboard('{ArrowDown}');
  expect(describeSelection(editor.state.selection).nodeType).toBe('jsxComponent');
  expect(editor.state.selection.from).toBe(editor.state.doc.child(0).nodeSize);
});

test('Right between two pictures above a closed accordion stops at the gap before going on', async () => {
  const editor = await openBlocks(picture, picture, closedAccordion, paragraph('After'));
  editor.commands.setNodeSelection(0);
  await userEvent.keyboard('{ArrowRight}X');
  expect(textsOf(editor)).toEqual(['', 'X', '', 'hidden', 'After']);
});

test.each(['ArrowRight', 'ArrowDown', 'ArrowLeft'])(
  '%s from a selected picture stops before a callout with a picture beside a closed accordion',
  async (key) => {
    const forward = key !== 'ArrowLeft';
    const blocks = [picture, callout(picture), closedAccordion, paragraph('Visible')];
    const editor = await openBlocks(
      ...(forward ? blocks : [...blocks.toReversed(), paragraph('Below')]),
    );
    const above = forward ? [] : editor.state.doc.children.slice(0, 3);
    editor.commands.setNodeSelection(above.reduce((size, { nodeSize }) => size + nodeSize, 0));
    await userEvent.keyboard(`{${key}}X`);
    const texts = ['', 'X', '', 'hidden', 'Visible'];
    expect(textsOf(editor)).toEqual(forward ? texts : [...texts.toReversed(), 'Below']);
  },
);

test('in a right-to-left interface Left from a selected divider below a closed accordion goes between it and a picture', async () => {
  readRightToLeft();
  const editor = await openBlocks(closedAccordion, divider, picture);
  editor.commands.setNodeSelection(editor.state.doc.child(0).nodeSize);
  await userEvent.keyboard('{ArrowLeft}');
  editor.view.pasteText('X');
  expect(textsOf(editor)).toEqual(['hidden', '', 'X', '']);
});

test('in a right-to-left interface a second Left goes on from the gap between two pictures below a closed accordion', async () => {
  readRightToLeft();
  const editor = await openBlocks(closedAccordion, picture, picture, paragraph('After'));
  editor.commands.setNodeSelection(editor.state.doc.child(0).nodeSize);
  await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
  editor.view.pasteText('X');
  expect(textsOf(editor)).toEqual(['hidden', '', '', 'XAfter']);
});

test.each([
  { interfaceReads: 'left to right', words: 'לפני', key: 'ArrowLeft' },
  { interfaceReads: 'right to left', words: 'Before', key: 'ArrowRight' },
])(
  '$key goes on past a closed accordion in a quote that reads "$words" while the interface reads $interfaceReads',
  async ({ interfaceReads, words, key }) => {
    if (interfaceReads === 'right to left') readRightToLeft();
    const editor = await openBlocks(
      quote(paragraph(words), picture, closedAccordion, paragraph('Visible')),
    );
    editor.commands.setNodeSelection(textPosition(editor, words) + words.length + 1);
    await userEvent.keyboard(`{${key}}`);
    expect(editor.state.selection.head).toBe(textPosition(editor, 'Visible'));
  },
);

test('in a right-to-left interface Left from a selected divider goes between it and a closed accordion that ends the page', async () => {
  readRightToLeft();
  const editor = await openBlocks(paragraph('Keep me'), divider, closedAccordion);
  editor.commands.setNodeSelection(textPosition(editor, 'Keep me') + 'Keep me'.length + 1);
  await userEvent.keyboard('{ArrowLeft}');
  editor.view.pasteText('X');
  expect(textsOf(editor)).toEqual(['Keep me', '', 'X', 'hidden']);
});

test('in a right-to-left interface Right leads from the gap before a closed accordion back to the divider', async () => {
  readRightToLeft();
  const editor = await openBlocks(paragraph('Keep me'), divider, closedAccordion);
  const { doc } = editor.state;
  const beforeDivider = doc.child(0).nodeSize;
  editor.commands.setNodeSelection(beforeDivider);
  await userEvent.keyboard('{ArrowLeft}{ArrowRight}');
  expect(editor.state.selection).toBeInstanceOf(NodeSelection);
  expect(editor.state.selection.from).toBe(beforeDivider);
});

test.each([
  { key: 'ArrowRight', text: 'left', offset: 0 },
  { key: 'ArrowLeft', text: 'Top', offset: 'Top'.length },
])(
  'in a right-to-left interface $key from a selected cell below a closed accordion goes to "$text"',
  async ({ key, text, offset }) => {
    readRightToLeft();
    const editor = await openBlocks(paragraph('Top'), closedAccordion, table('left', 'right'));
    const cell = textPosition(editor, 'left') - 2;
    editor.view.dispatch(
      editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cell)),
    );
    await userEvent.keyboard(`{${key}}`);
    expect(editor.state.selection.head).toBe(textPosition(editor, text) + offset);
  },
);

const hebrew = 'שלום';
const hebrewBelow = 'עולם';
const latinThenHebrew = `abcdef ${hebrew}`;
const at = (line: number, offset: number) => ({ line, offset });

async function markThenPress(
  key: string,
  lines: string[],
  [anchor, head]: ReturnType<typeof at>[],
  { above = [], below = [] }: { above?: object[]; below?: object[] } = {},
) {
  const middle = lines.map(paragraph);
  const editor = await openBlocks(
    paragraph('Top'),
    ...above,
    ...middle,
    ...below,
    paragraph('Bottom'),
  );
  const { doc, tr } = editor.state;
  const starts: number[] = [];
  doc.forEach((block, offset) => {
    if (block.isTextblock) starts.push(offset + 1);
  });
  const place = ({ line, offset }: typeof head) => starts[line + 1] + offset;
  editor.view.dispatch(tr.setSelection(TextSelection.create(doc, place(anchor), place(head))));
  await userEvent.keyboard(`{${key}}`);
  await expect.poll(() => editor.state.selection.empty).toBe(true);
  const { $head } = editor.state.selection;
  const landed = at(starts.indexOf($head.start()) - 1, $head.parentOffset);
  cleanup();
  return landed;
}

test.each([
  { key: 'ArrowLeft', lines: ['Alpha', 'Beta'], marked: [at(0, 0), at(1, 0)] },
  { key: 'ArrowRight', lines: ['Alpha', 'Beta'], marked: [at(1, 4), at(0, 5)] },
  { key: 'ArrowRight', lines: ['Alpha', ''], marked: [at(0, 0), at(1, 0)] },
  { key: 'ArrowLeft', lines: ['', 'Alpha'], marked: [at(1, 5), at(0, 0)] },
  { key: 'ArrowRight', lines: [hebrew], marked: [at(0, 4), at(0, 0)] },
  { key: 'ArrowLeft', lines: [hebrew], marked: [at(0, 0), at(0, 4)] },
  { key: 'ArrowRight', lines: [hebrew], marked: [at(0, 3), at(0, 1)] },
  { key: 'ArrowLeft', lines: [latinThenHebrew], marked: [at(0, 4), at(0, 1)] },
  { key: 'ArrowRight', lines: [latinThenHebrew], marked: [at(0, 1), at(0, 9)] },
  { key: 'ArrowLeft', lines: [hebrew, hebrewBelow], marked: [at(0, 0), at(1, 0)] },
  { key: 'ArrowRight', lines: [hebrew, hebrewBelow], marked: [at(0, 1), at(1, 2)] },
  { key: 'ArrowRight', lines: ['Alpha', hebrew], marked: [at(0, 1), at(1, 2)] },
])(
  '$key from text marked in $lines lands beside a closed accordion where it lands without one',
  async ({ key, lines, marked }) => {
    const landed = await markThenPress(key, lines, marked);
    expect(await markThenPress(key, lines, marked, { above: [closedTable] })).toEqual(landed);
    expect(await markThenPress(key, lines, marked, { below: [closedTable] })).toEqual(landed);
  },
);

test.each([
  { key: 'ArrowDown', text: 'Start' },
  { key: 'ArrowRight', text: 'Start' },
  { key: 'ArrowLeft', text: hebrew },
])('typing after $key at the end of "$text" skips an HTML preview', async ({ key, text }) => {
  const editor = await openBlocks(paragraph(text), htmlPreview, paragraph('Next'));
  await putCaretIn(editor, text, 'end');

  await userEvent.keyboard(`{${key}}X`);

  expect(textsOf(editor)).toEqual([text, 'hidden', 'XNext']);
});

test.each(['ArrowUp', 'ArrowLeft'])('typing after %s skips an empty HTML preview', async (key) => {
  const emptyPreview = { ...htmlPreview, content: [] };
  const editor = await openBlocks(paragraph('Start'), emptyPreview, paragraph('Next'));
  await putCaretIn(editor, 'Next', 'start');

  await userEvent.keyboard(`{${key}}X`);

  expect(textsOf(editor)).toEqual(['StartX', '', 'Next']);
});

const WORD_KEY = isMacOS() ? 'Alt' : 'Control';

describe('marking past an HTML preview with Shift', () => {
  const above = { from: 'alpha', edge: 'end' } as const;
  const below = { from: 'omega', edge: 'start' } as const;
  const mark = async (editor: Editor, ...keys: string[]) => {
    for (const key of keys) {
      const { head } = editor.state.selection;
      await userEvent.keyboard(`{Shift>}{${key}}{/Shift}`);
      await expect.poll(() => editor.state.selection.head).not.toBe(head);
    }
  };
  const ends = ({ state: { selection } }: Editor) => [selection.anchor, selection.head];

  test.each([
    { key: 'ArrowDown', ...above },
    { key: 'ArrowRight', ...above },
    { key: 'ArrowUp', ...below },
    { key: 'ArrowLeft', ...below },
  ])('$key takes the preview as a whole', async ({ key, from, edge }) => {
    const editor = await openBlocks(paragraph('alpha'), htmlPreview, paragraph('omega'));
    await putCaretIn(editor, from, edge);

    await mark(editor, key);
    await userEvent.keyboard('{Delete}');

    expect(textsOf(editor)).toEqual(['alpha', 'omega']);
  });

  test.each([
    { key: 'ArrowDown', ...above, left: ['alpha'] },
    { key: 'ArrowRight', ...above, left: ['alphamega'] },
    { key: 'ArrowUp', ...below, left: ['omega'] },
    { key: 'ArrowLeft', ...below, left: ['alphomega'] },
  ])('a third $key goes on into the text behind two of them', async ({ key, from, edge, left }) => {
    const editor = await openBlocks(
      paragraph('alpha'),
      htmlPreview,
      htmlPreview,
      paragraph('omega'),
    );
    await putCaretIn(editor, from, edge);

    await mark(editor, key, key, key);
    await userEvent.keyboard('{Delete}');

    expect(textsOf(editor)).toEqual(left);
  });

  test.each([
    { key: 'ArrowDown', blocks: [paragraph('alpha'), htmlPreview], ...above },
    { key: 'ArrowRight', blocks: [paragraph('alpha'), htmlPreview], ...above },
    { key: 'ArrowUp', blocks: [htmlPreview, paragraph('omega')], ...below },
    { key: 'ArrowLeft', blocks: [htmlPreview, paragraph('omega')], ...below },
  ])(
    '$key, once more at the edge of the page, keeps it marked',
    async ({ key, blocks, from, edge }) => {
      const editor = await openBlocks(...blocks);
      await putCaretIn(editor, from, edge);

      await mark(editor, key);
      await userEvent.keyboard(`{Shift>}{${key}}{/Shift}{Delete}`);

      expect(textsOf(editor)).toEqual([from]);
    },
  );

  test.each(['Control', 'Alt'])('%s+Shift goes on from beside it as well', async (modifier) => {
    const editor = await openBlocks(paragraph('alpha'), htmlPreview, paragraph('omega'));
    const press = (key: string) =>
      userEvent.keyboard(`{${modifier}>}{Shift>}{${key}}{/Shift}{/${modifier}}`);

    const letters = modifier === WORD_KEY ? 5 : 0;

    await putCaretIn(editor, 'alpha', 'end');
    await mark(editor, 'ArrowDown');
    await press('ArrowRight');
    const omega = textPosition(editor, 'omega');
    await expect.poll(() => editor.state.selection.head).toBe(omega + letters);

    await putCaretIn(editor, 'omega', 'start');
    await mark(editor, 'ArrowUp');
    await press('ArrowLeft');
    const alpha = textPosition(editor, 'alpha');
    await expect.poll(() => editor.state.selection.head).toBe(alpha + 'alpha'.length - letters);
  });

  const lines = [paragraph('alpha'), paragraph('beta')];
  const items = lines.map((line) => ({ type: 'listItem', content: [line] }));

  test.each([
    { block: 'list', content: { type: 'list', content: items } },
    { block: 'callout', content: callout(...lines) },
    { block: 'code block', content: codeLines('alpha\nbeta') },
    { block: 'quote that begins with a preview', content: quote(htmlPreview, ...lines) },
  ])('a second ArrowDown takes the first line of a $block too', async ({ content }) => {
    const editor = await openBlocks(paragraph('start'), htmlPreview, content, paragraph('omega'));
    await putCaretIn(editor, 'start', 'end');
    const { anchor } = editor.state.selection;

    await mark(editor, 'ArrowDown', 'ArrowDown');

    const isInsetByIcon = [0, 1];
    const lettersIn = () => editor.state.selection.head - textPosition(editor, 'beta');
    await expect.poll(lettersIn).toBeOneOf(isInsetByIcon);
    expect(editor.state.selection.anchor).toBe(anchor);
  });

  test.each([
    { place: 'beside it', blocks: [table('alpha', 'beta')] },
    { place: 'first in a quote', blocks: [quote(table('alpha', 'beta'), paragraph('beside'))] },
  ])('ArrowDown takes a table $place too, as a whole', async ({ blocks }) => {
    const editor = await openBlocks(paragraph('start'), htmlPreview, ...blocks, paragraph('omega'));
    await putCaretIn(editor, 'start', 'end');
    const { anchor } = editor.state.selection;

    await mark(editor, 'ArrowDown');

    const [start, head] = ends(editor);
    expect(start).toBe(anchor);
    expect(editor.state.doc.resolve(head).nodeBefore?.type.name).toBe('table');
  });

  test('ArrowUp takes a table above it too, as a whole', async () => {
    const editor = await openBlocks(table('alpha', 'beta'), htmlPreview, paragraph('omega'));
    await putCaretIn(editor, 'omega', 'start');
    const { anchor } = editor.state.selection;

    await mark(editor, 'ArrowUp');

    expect(ends(editor)).toEqual([anchor, 0]);
  });

  test('a second ArrowUp goes on into the open tab above it, not past the group', async () => {
    const tab = (label: string, ...lines: string[]) =>
      component('Tab', { label }, ...lines.map(paragraph));
    const tabs = component('Tabs', {}, tab('Garden', 'alpha', 'beta'), tab('Kitchen', 'hidden'));
    const editor = await openBlocks(paragraph('start'), tabs, htmlPreview, paragraph('omega'));
    await putCaretIn(editor, 'omega', 'start');

    await mark(editor, 'ArrowUp', 'ArrowUp');

    expect(editor.state.selection.$head.parent.textContent).toBe('alpha');
  });

  test('back at a start between two of them, the next letter stands there', async () => {
    const editor = await openBlocks(htmlPreview, htmlPreview, paragraph('omega'));
    const between = editor.state.doc.resolve(htmlPreview.content[0].text.length + 2);
    editor.view.dispatch(editor.state.tr.setSelection(new GapCursor(between)));
    editor.view.focus();

    await userEvent.keyboard(EXTEND_TO_START);
    await mark(editor, 'ArrowDown');
    await userEvent.keyboard('!');

    expect(textsOf(editor)).toEqual(['hidden', '!', 'hidden', 'omega']);
  });

  test.each([
    { above: 'a picture, a line and a divider', blocks: [picture, paragraph('a'), divider], by: 2 },
    { above: 'a line and two dividers', blocks: [paragraph('a'), divider, divider], by: 1 },
  ])(
    'a step back from the end of a page with $above lets go of the last divider alone',
    async ({ blocks, by }) => {
      const editor = await openBlocks(...blocks);
      await userEvent.keyboard(`${TO_START}${EXTEND_TO_END}`);
      const [anchor, end] = ends(editor);

      await mark(editor, 'ArrowLeft');

      expect(ends(editor)).toEqual([anchor, end - by]);
    },
  );

  test.each(['ArrowDown', 'ArrowRight'])(
    '%s from the start of a page lets go of a divider and keeps the table below it marked',
    async (key) => {
      const editor = await openBlocks(divider, table('alpha', 'beta'), paragraph('omega'));
      await putCaretIn(editor, 'omega', 'start');
      const { anchor } = editor.state.selection;
      await userEvent.keyboard(EXTEND_TO_START);

      await mark(editor, key);

      expect(ends(editor)).toEqual([anchor, 1]);
    },
  );

  test('a step back to a list item that was selected as a block leaves nothing marked', async () => {
    const item = { type: 'listItem', content: [paragraph('alpha')] };
    const editor = await openBlocks(divider, { type: 'list', content: [item] });
    const beforeItem = textPosition(editor, 'alpha') - 2;
    editor.chain().setNodeSelection(beforeItem).focus().run();
    await userEvent.keyboard(EXTEND_TO_START);

    await mark(editor, 'ArrowDown');

    expect(editor.state.selection.empty).toBe(true);
  });

  test('a step that ends in the text of a closed accordion, as in Firefox, goes on past it', async () => {
    const editor = await openBlocks(paragraph('alpha'), closedAccordion, paragraph('omega'));
    await putCaretIn(editor, 'alpha', 'end');
    await userEvent.keyboard('{Shift}');

    const { node, offset } = editor.view.domAtPos(textPosition(editor, 'hidden') + 1);
    getSelection()?.extend(node, offset);

    await expect.poll(() => editor.state.selection.head).toBe(textPosition(editor, 'omega') - 1);
  });

  test('the way back takes it out again', async () => {
    const editor = await openBlocks(paragraph('alpha'), htmlPreview, paragraph('omega'));
    await putCaretIn(editor, 'alpha', 'end');

    await mark(editor, 'ArrowDown', 'ArrowUp');
    await userEvent.keyboard('!');

    expect(textsOf(editor)).toEqual(['alpha!', 'hidden', 'omega']);
  });
});

describe('marking into and past a block with Shift', () => {
  const press = (key: string) => userEvent.keyboard(`{Shift>}{${key}}{/Shift}`);
  const linesReached = async (editor: Editor, key: string, presses: number) => {
    const lines: string[] = [];
    for (let i = 0; i < presses; i++) {
      const { head } = editor.state.selection;
      await press(key);
      await expect.poll(() => editor.state.selection.head).not.toBe(head);
      lines.push(editor.state.selection.$head.parent.textContent);
    }
    return lines;
  };

  const openAccordion = component(
    'Accordion',
    { title: 'Open', defaultOpen: true },
    paragraph('one'),
    paragraph('two'),
  );
  const boxes = [
    { box: 'callout', content: callout(paragraph('one'), paragraph('two')) },
    { box: 'callout that holds nothing', content: callout(), lines: [] },
    { box: 'open accordion', content: openAccordion },
    { box: 'callout around an open accordion', content: callout(openAccordion) },
    {
      box: 'code block',
      content: { type: 'codeBlock', content: [{ type: 'text', text: 'one' }] },
      lines: ['one'],
    },
  ];
  test.each(boxes)(
    'ArrowDown goes through a $box line by line and on below it',
    async ({ content, lines = ['one', 'two'] }) => {
      const editor = await openBlocks(paragraph('alpha'), content, paragraph('omega'));
      await putCaretIn(editor, 'alpha', 'start');

      expect(await linesReached(editor, 'ArrowDown', lines.length + 1)).toEqual([
        ...lines,
        'omega',
      ]);
      expect(editor.state.selection.anchor).toBe(textPosition(editor, 'alpha'));
    },
  );

  test.each(boxes)(
    'ArrowUp goes through a $box line by line and on above it',
    async ({ content, lines = ['one', 'two'] }) => {
      const editor = await openBlocks(paragraph('alpha'), content, paragraph('omega'));
      await putCaretIn(editor, 'omega', 'start');

      for (const line of [...lines.toReversed(), 'alpha']) {
        expect(await linesReached(editor, 'ArrowUp', 1)).toEqual([line]);
        if (line === lines.at(-1)) expect(editor.state.selection.$head.parentOffset).toBe(0);
      }
      expect(editor.state.selection.anchor).toBe(textPosition(editor, 'omega'));
    },
  );

  test('from the middle of a line ArrowDown reaches the middle of the first line of a callout', async () => {
    const words = 'one two three four five six seven eight';
    const editor = await openBlocks(paragraph(words), callout(paragraph(words.toUpperCase())));
    editor.commands.setTextSelection(textPosition(editor, 'five'));
    editor.view.focus();

    await linesReached(editor, 'ArrowDown', 1);

    const { $head } = editor.state.selection;
    expect($head.parent.textContent).toBe(words.toUpperCase());
    expect($head.parentOffset).toBeGreaterThan(8);
    expect($head.parentOffset).toBeLessThan(words.length - 8);
  });

  const line = paragraph('one two three four');
  test.each([
    { way: 'a table', presses: 1, content: [line, table('a', 'b')] },
    {
      way: 'a table and two more lines',
      presses: 2,
      content: [line, table('a', 'b'), paragraph('short'), paragraph('omega')],
    },
    {
      way: 'a table and a short line above a callout',
      presses: 2,
      content: [line, table('a', 'b'), paragraph('short'), callout(paragraph('omega'))],
    },
    { way: 'the callout it is in and a table', presses: 1, content: [callout(line), table('a')] },
  ])('from the middle of a line past $way and back no word stays marked', async (row) => {
    const editor = await openBlocks(...row.content);
    editor.commands.setTextSelection(textPosition(editor, 'three'));
    editor.view.focus();
    const start = editor.state.selection.toJSON();

    await linesReached(editor, 'ArrowDown', row.presses);
    await linesReached(editor, 'ArrowUp', row.presses);

    expect(editor.state.selection.toJSON()).toEqual(start);
  });

  test('ArrowDown goes through the rows of a long line before it goes into a callout', async () => {
    const long = 'many words '.repeat(40).trim();
    const editor = await openBlocks(paragraph(long), callout(paragraph('one')));
    await putCaretIn(editor, long, 'start');

    expect(await linesReached(editor, 'ArrowDown', 1)).toEqual([long]);
  });

  test.each([
    { key: 'ArrowRight', from: 'alpha', edge: 'end' },
    { key: 'ArrowLeft', from: 'omega', edge: 'start' },
  ] as const)(
    '$key at the edge of a line takes a divider and keeps both lines',
    async ({ key, from, edge }) => {
      const editor = await openBlocks(paragraph('alpha'), divider, paragraph('omega'));
      await putCaretIn(editor, from, edge);

      await press(key);
      await userEvent.keyboard('{Delete}');

      expect(textsOf(editor)).toEqual(['alpha', 'omega']);
    },
  );

  test.each([
    { block: 'a picture', content: picture },
    { block: 'a divider', content: divider },
    { block: 'a closed accordion', content: closedAccordion },
    { block: 'a closed accordion around a table', content: closedTable },
    { block: 'the title of a callout', content: callout(paragraph('omega')) },
  ])('ArrowDown past $block and ArrowUp again end where the marking began', async ({ content }) => {
    const editor = await openBlocks(paragraph('a longer line'), content, paragraph('omega'));
    await putCaretIn(editor, 'a longer line', 'end');
    const { head } = editor.state.selection;

    expect(await linesReached(editor, 'ArrowDown', 1)).toEqual(['omega']);
    await press('ArrowUp');

    await expect.poll(() => editor.state.selection.head).toBe(head);
  });

  test('a second ArrowUp, from above a preview in a callout, takes one line of it', async () => {
    const editor = await openBlocks(
      paragraph('alpha'),
      callout(paragraph('one'), htmlPreview),
      paragraph('omega'),
    );
    await putCaretIn(editor, 'omega', 'start');

    await linesReached(editor, 'ArrowUp', 2);

    expect(editor.state.selection.head).toBe(textPosition(editor, 'alpha') + 'alpha'.length);
  });

  test('a second ArrowRight takes the empty line behind a preview, not the divider below that', async () => {
    const editor = await openBlocks(
      paragraph('alpha'),
      htmlPreview,
      paragraph(''),
      divider,
      paragraph('omega'),
    );
    await putCaretIn(editor, 'alpha', 'end');

    await linesReached(editor, 'ArrowRight', 2);
    await userEvent.keyboard('{Delete}');

    expect(textAndBlocks(editor).text).toBe('alphaomega');
    expect(textAndBlocks(editor).blocks).toContain('thematicBreak');
  });

  test('ArrowDown stops on the empty row that ends a line above a callout', async () => {
    const line = {
      type: 'paragraph',
      content: [{ type: 'text', text: 'alpha' }, { type: 'hardBreak' }],
    };
    const editor = await openBlocks(line, callout(paragraph('one')));
    await putCaretIn(editor, 'alpha', 'start');

    await linesReached(editor, 'ArrowDown', 1);

    expect(editor.state.selection.head).toBe(textPosition(editor, 'alpha') + 'alpha'.length + 1);
  });

  test.each([
    { above: 'an HTML preview', first: htmlPreview },
    { above: 'a table', first: table('three', 'four') },
  ])(
    'a second ArrowDown takes the line between $above and a table, and the table',
    async ({ first }) => {
      const editor = await openBlocks(
        paragraph('alpha'),
        first,
        paragraph('between'),
        table('one', 'two'),
        paragraph('omega'),
      );
      await putCaretIn(editor, 'alpha', 'end');

      await linesReached(editor, 'ArrowDown', 2);
      await userEvent.keyboard('{Delete}');

      expect(textsOf(editor)).toEqual(['alpha', 'omega']);
    },
  );

  const tab = (label: string, text: string) => component('Tab', { label }, paragraph(text));
  const threeTabs = component('Tabs', {}, tab('A', 'one'), tab('B', 'two'), tab('C', 'three'));
  test.each([
    { key: 'ArrowRight', edge: 'end', beside: 'omega' },
    { key: 'ArrowLeft', edge: 'start', beside: 'alpha' },
  ] as const)(
    '$key at the edge of an open tab goes on beside the tabs and leaves the hidden ones alone',
    async ({ key, edge, beside }) => {
      for (const modifier of ['', `{${WORD_KEY}>}`]) {
        const editor = await openBlocks(paragraph('alpha'), threeTabs, paragraph('omega'));
        await page.getByRole('tab', { name: 'B', exact: true }).click();
        await putCaretIn(editor, 'two', edge);

        await userEvent.keyboard(`${modifier}{Shift>}{${key}}{/Shift}{/${WORD_KEY}}`);
        expect(editor.state.selection.$head.parent.textContent).toBe(beside);
        await userEvent.keyboard('{Delete}');

        expect(editor.state.doc.textContent).toContain('one');
        expect(editor.state.doc.textContent).toContain('three');
        cleanup();
      }
    },
  );

  test.each([
    { key: 'ArrowDown', left: ['alpha', 'onethree'] },
    { key: 'ArrowUp', left: ['onethree', 'omega'] },
  ])(
    '$key from a tab selected as a block marks its text and the line beside the tabs, no hidden tab',
    async ({ key, left }) => {
      const editor = await openBlocks(paragraph('alpha'), threeTabs, paragraph('omega'));
      await page.getByRole('tab', { name: 'B', exact: true }).click();
      editor
        .chain()
        .setNodeSelection(textPosition(editor, 'two') - 2)
        .focus()
        .run();

      await press(key);
      await userEvent.keyboard('{Delete}');

      expect(textsOf(editor).filter(Boolean)).toEqual(left);
    },
  );

  test.each([
    { place: 'at the end of the page', blocks: [paragraph('alpha'), picture] },
    {
      place: 'that is a tab itself',
      blocks: [component('Tabs', {}, picture, tab('B', 'two')), paragraph('omega')],
    },
  ])('a selected picture $place stays selected as a block', async ({ blocks }) => {
    const editor = await openBlocks(...blocks);
    selectBlock(editor, 'img');
    editor.view.focus();
    const selected = editor.state.selection.toJSON();

    await press('ArrowDown');
    await press('ArrowRight');

    expect(editor.state.selection.toJSON()).toEqual(selected);
  });

  test('Bold keeps what was marked from a selected picture to behind a divider', async () => {
    const editor = await openBlocks(picture, paragraph('alpha'), divider);
    selectBlock(editor, 'img');
    editor.view.focus();
    await press('ArrowRight');
    await userEvent.keyboard(EXTEND_TO_END);
    const marked = editor.state.selection.toJSON();

    await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');

    expect(
      editor.state.doc.rangeHasMark(0, editor.state.doc.content.size, editor.schema.marks.strong),
    ).toBe(true);
    expect(editor.state.selection.toJSON()).toEqual(marked);
  });

  test('by word, ArrowRight at the end of a line takes the first word of a callout below it', async () => {
    const editor = await openBlocks(
      paragraph('alpha'),
      callout(paragraph('one two')),
      paragraph('omega'),
    );
    await putCaretIn(editor, 'alpha', 'end');

    await userEvent.keyboard(`{${WORD_KEY}>}{Shift>}{ArrowRight}{/Shift}{/${WORD_KEY}}`);

    const behindWord = textPosition(editor, 'one') + 'one'.length;
    await expect.poll(() => editor.state.selection.head).toBe(behindWord);
  });

  test('by word, ArrowRight from a callout takes the first word of a Hebrew line below it', async () => {
    const editor = await openBlocks(
      callout(paragraph('alpha')),
      quote(paragraph(`${hebrew} ${hebrewBelow}`)),
    );
    await putCaretIn(editor, 'alpha', 'end');

    await userEvent.keyboard(`{${WORD_KEY}>}{Shift>}{ArrowRight}{/Shift}{/${WORD_KEY}}`);

    const behindWord = textPosition(editor, hebrew) + hebrew.length;
    await expect.poll(() => editor.state.selection.head).toBe(behindWord);
    expect(editor.state.selection.anchor).toBe(textPosition(editor, 'alpha') + 'alpha'.length);
  });

  test.each([
    { system: 'Linux', by: 'letter', key: 'ArrowRight' },
    { system: 'Linux', by: 'word', key: 'ArrowLeft' },
    { system: 'Windows', by: 'letter', key: 'ArrowLeft' },
    { system: 'Mac', by: 'word', key: 'ArrowRight' },
  ])(
    'in Firefox on $system $key by $by at the end of a Hebrew line takes the divider below it',
    async ({ system, by, key }) => {
      const userAgent = vi.spyOn(navigator, 'userAgent', 'get');
      const platform = vi.spyOn(navigator, 'platform', 'get');
      onTestFinished(() => [userAgent, platform].forEach((spy) => void spy.mockRestore()));
      const editor = await openBlocks(quote(paragraph(hebrew)), divider, paragraph('omega'));
      await putCaretIn(editor, hebrew, 'end');
      userAgent.mockReturnValue(`${system} Firefox/162.0`);
      platform.mockReturnValue(system);

      const held = by === 'word' ? `{${WORD_KEY}>}` : '';
      await userEvent.keyboard(`${held}{Shift>}{${key}}{/Shift}{/${WORD_KEY}}`);

      expect(editor.state.selection.$head.nodeBefore?.type.name).toBe('thematicBreak');
    },
  );

  test('ArrowRight at the end of an inline component goes on in its line, not past the divider below', async () => {
    const key = {
      type: 'jsxInline',
      attrs: { componentName: 'Key' },
      content: [{ type: 'text', text: 'beta' }],
    };
    const words = [{ type: 'text', text: 'alpha ' }, key, { type: 'text', text: ' gamma' }];
    const editor = await openBlocks(
      { type: 'paragraph', content: words },
      divider,
      paragraph('omega'),
    );
    await putCaretIn(editor, 'beta', 'end');

    await press('ArrowRight');

    await expect.poll(() => editor.state.selection.empty).toBe(false);
    expect(editor.state.selection.$head.index(0)).toBe(0);
  });

  test('back where a marking began above a picture, the cursor shows there again', async () => {
    const editor = await openBlocks(picture, paragraph('alpha'));
    await putCaretIn(editor, 'alpha', 'end');
    await userEvent.keyboard(`${TO_START}{Shift>}{ArrowDown}{/Shift}`);

    const { node, offset } = editor.view.domAtPos(textPosition(editor, 'alpha'));
    getSelection()?.setBaseAndExtent(node, offset, editor.view.dom, 0);

    await expect.poll(() => editor.state.selection).toBeInstanceOf(GapCursor);
  });

  const cells = table('one', 'two');
  const tables = [
    { place: 'beside the line', content: cells },
    { place: 'first in a quote', content: quote(cells, paragraph('beside')) },
    { place: 'alone in a quote', content: quote(cells) },
  ];
  test.each(
    ['ArrowDown', 'ArrowRight'].flatMap((key) => tables.map((table) => ({ ...table, key }))),
  )('$key takes a table $place as a whole', async ({ key, content }) => {
    const editor = await openBlocks(paragraph('alpha'), content, paragraph('omega'));
    await putCaretIn(editor, 'alpha', 'end');
    const { anchor } = editor.state.selection;

    await press(key);

    const { selection } = editor.state;
    expect(selection.anchor).toBe(anchor);
    expect(selection.$head.nodeBefore?.type.name).toBe('table');
  });

  test.each(['ArrowUp', 'ArrowLeft'])('%s below a table takes it as a whole', async (key) => {
    const editor = await openBlocks(paragraph('alpha'), cells, paragraph('omega'));
    await putCaretIn(editor, 'omega', 'start');

    await press(key);
    await userEvent.keyboard('{Delete}');

    expect(textsOf(editor)).toEqual(['alpha', 'omega']);
  });

  test.each([
    { key: 'ArrowDown', left: 'alpha' },
    { key: 'ArrowUp', left: 'omega' },
  ])(
    '$key from a picture that is selected takes it and the line beside it',
    async ({ key, left }) => {
      const editor = await openBlocks(paragraph('alpha'), picture, paragraph('omega'));
      selectBlock(editor, 'img');
      editor.view.focus();

      await press(key);
      await expect.poll(() => editor.state.selection).toBeInstanceOf(TextSelection);
      await userEvent.keyboard('{Delete}');

      const { text, blocks } = textAndBlocks(editor);
      expect(text).toBe(left);
      expect(blocks).not.toContain('jsxComponent');
    },
  );

  test('a marking that began above a first preview stays when one goes on pressing at the end of the page', async () => {
    const editor = await openBlocks(htmlPreview, paragraph('alpha'));
    const above = new GapCursor(editor.state.doc.resolve(0));
    editor.view.dispatch(editor.state.tr.setSelection(above));
    editor.view.focus();
    await linesReached(editor, 'ArrowDown', 2);

    await press('ArrowDown');
    await userEvent.keyboard('{Delete}');

    expect(textsOf(editor)).toEqual(['']);
  });
});

test.each([
  {
    place: 'behind the words of a cell',
    key: 'ArrowDown',
    from: 'one',
    rows: [
      [[paragraph('one'), htmlPreview], 'two'],
      ['three', 'four'],
    ],
    line: 'Xthree',
  },
  {
    place: 'above the words of a cell',
    key: 'ArrowUp',
    from: 'four',
    rows: [
      ['one', 'two'],
      ['three', [htmlPreview, paragraph('four')]],
    ],
    line: 'twoX',
  },
  {
    place: 'first in the next cell',
    key: 'ArrowDown',
    from: 'one',
    rows: [
      ['one', 'two'],
      [[htmlPreview, paragraph('three')], 'four'],
    ],
    line: 'Xthree',
  },
  {
    place: 'alone in the next cell',
    key: 'ArrowUp',
    from: 'five',
    rows: [
      ['one', 'two'],
      [[htmlPreview], 'four'],
      ['five', 'six'],
    ],
    line: 'oneX',
  },
  {
    place: 'above an inner table',
    key: 'ArrowDown',
    from: 'one',
    rows: [
      [[paragraph('one'), htmlPreview, tableOf(['three'])], 'two'],
      ['four', 'five'],
    ],
    line: 'Xthree',
  },
  {
    place: 'at the end of the column',
    key: 'ArrowDown',
    from: 'three',
    rows: [
      ['one', 'two'],
      [[paragraph('three'), htmlPreview], 'four'],
    ],
    line: 'XNext',
  },
])('typing after $key passes an HTML preview $place in the same column', async (each) => {
  const { key, from, rows, line } = each;
  const editor = await openBlocks(paragraph('Top'), tableOf(...rows), paragraph('Next'));
  await putCaretIn(editor, from, key === 'ArrowDown' ? 'end' : 'start');

  await userEvent.keyboard(`{${key}}X`);

  expect(editor.state.selection.$head.parent.textContent).toBe(line);
});

test('Down goes into a table whose first cell holds only an HTML preview', async () => {
  const editor = await openBlocks(paragraph('Top'), tableOf([[htmlPreview], 'two']));
  await putCaretIn(editor, 'Top', 'end');

  await userEvent.keyboard('{ArrowDown}X');

  expect(editor.state.selection.$head.parent.textContent).toBe('Xtwo');
});

test('an empty line in Hebrew text goes back with Right and past an HTML preview with Left', async () => {
  const editor = await openBlocks(
    quote(paragraph(hebrew), divider, paragraph(''), htmlPreview, paragraph('Next')),
  );
  const line = textPosition(editor, hebrew) + hebrew.length + 3;

  editor.commands.setTextSelection(line);
  await userEvent.keyboard('{ArrowRight}');
  expect(describeSelection(editor.state.selection).nodeType).toBe('thematicBreak');

  editor.commands.setTextSelection(line);
  await userEvent.keyboard('{ArrowLeft}X');
  expect(editor.state.selection.$head.parent.textContent).toBe('XNext');
});

test('Up out of a callout skips the hidden code of the HTML preview above it', async () => {
  const editor = await openBlocks(paragraph('Top'), htmlPreview, callout(paragraph('Inside')));
  await putCaretIn(editor, 'Inside', 'start');
  await userEvent.keyboard('{ArrowUp}');
  expect(editor.state.selection.head).toBe(textPosition(editor, 'Top') + 'Top'.length);
});

test('typing after Down from a selected divider goes between it and a closed accordion that ends the page', async () => {
  const editor = await openBlocks(paragraph('Keep me'), divider, closedAccordion);
  editor.commands.setNodeSelection(textPosition(editor, 'Keep me') + 'Keep me'.length + 1);
  await userEvent.keyboard('{ArrowDown}X');
  expect(editor.state.doc.children.map((block) => block.textContent)).toEqual([
    'Keep me',
    '',
    'X',
    'hidden',
  ]);
});

test.each([...BLOCKS_WITH_TEXT, ['table', table('beta')], ['callout', callout(paragraph('beta'))]])(
  'a letter after Escape in a %s goes in at the caret',
  async (_, block) => {
    const editor = await openBlocks(paragraph('alpha'), block);
    await putCaretIn(editor, 'beta', 'end');
    const { blocks } = textAndBlocks(editor);

    await userEvent.keyboard('{Escape}!');

    expect(textAndBlocks(editor)).toEqual({ text: 'alphabeta!', blocks });
  },
);

const SELECTED_BLOCKS = [
  { name: 'paragraph', block: paragraph('beta'), text: 'beta', opens: 'hardBreak' },
  { name: 'quote', block: quote(paragraph('beta')), text: 'beta', opens: 'hardBreak' },
  { name: 'callout', block: callout(paragraph('beta')), text: 'beta', opens: 'hardBreak' },
  {
    name: 'code block',
    block: { type: 'codeBlock', content: [{ type: 'text', text: 'beta' }] },
    text: 'beta',
    opens: 'paragraph',
  },
  { name: 'empty code block', block: { type: 'codeBlock' }, text: '', opens: 'paragraph' },
  { name: 'table', block: table('beta'), text: 'beta', opens: 'paragraph' },
  { name: 'divider', block: divider, text: '', opens: 'paragraph' },
];

test.each(SELECTED_BLOCKS)(
  'a letter after Escape on a selected $name goes in behind its last text or the text above',
  async ({ block, text }) => {
    const editor = await openBlocks(paragraph('alpha'), block);
    const { blocks } = textAndBlocks(editor);
    editor.commands.setNodeSelection('alpha'.length + 2);

    await userEvent.keyboard('{Escape}!');

    expect(textAndBlocks(editor)).toEqual({ text: `alpha${text}!`, blocks });
  },
);

test('Escape on a selected divider that begins the page puts the caret into the text below it', async () => {
  const editor = await openBlocks(divider, paragraph('beta'));
  const { blocks } = textAndBlocks(editor);
  await putCaretIn(editor, 'beta', 'end');
  editor.commands.setNodeSelection(0);

  await userEvent.keyboard('{Escape}!');

  expect(textAndBlocks(editor)).toEqual({ text: '!beta', blocks });
});

describe.each([
  ['Shift+Enter', '{Shift>}{Enter}{/Shift}'],
  ['Ctrl or Cmd+Enter', '{ControlOrMeta>}{Enter}{/ControlOrMeta}'],
])('%s', (_key, keys) => {
  test.each(SELECTED_BLOCKS)(
    'on a selected $name keeps it and opens a line behind its text or below it',
    async ({ block, text, opens }) => {
      const editor = await openBlocks(paragraph('alpha'), block);
      const { blocks } = textAndBlocks(editor);
      editor.commands.setNodeSelection('alpha'.length + 2);

      await userEvent.keyboard(keys);
      expect(textAndBlocks(editor).blocks).toEqual([...blocks, opens]);
      await userEvent.keyboard('!');

      expect(textAndBlocks(editor)).toEqual({
        text: `alpha${text}!`,
        blocks: [...blocks, opens],
      });
    },
  );
});

test('Escape after Select all puts the caret after the last text, and a second one leaves the editor', async () => {
  const editor = await openBlocks(paragraph('alpha'), paragraph('beta'), divider);
  const { blocks } = textAndBlocks(editor);

  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Escape}!');
  expect(textAndBlocks(editor)).toEqual({ text: 'alphabeta!', blocks });

  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Escape}{Escape}');
  await expect.poll(() => document.activeElement).not.toBe(editor.view.dom);
});

test.each([
  ['a closed accordion', closedAccordion],
  ['a formula block with text inside', component('Math', { formula: 'x' }, paragraph('hidden'))],
  ['an HTML block shown as a preview', htmlPreview],
])(
  'Escape after Select all on a page that ends in %s puts the caret after the text above it',
  async (_, block) => {
    const editor = await openBlocks(paragraph('alpha'), paragraph('beta'), block);
    await expect.element(page.getByText('hidden')).toBeInTheDocument();
    const { blocks } = textAndBlocks(editor);

    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Escape}');
    expect(describeSelection(editor.state.selection)).toMatchObject({
      kind: 'TextSelection',
      from: textPosition(editor, 'beta') + 'beta'.length,
    });

    await userEvent.keyboard('!');
    expect(textAndBlocks(editor)).toEqual({ text: 'alphabeta!hidden', blocks });
  },
);

test('Escape after Select all on a page that ends in tabs puts the caret into the tab on the screen', async () => {
  const tab = (label: string, text: string) => component('Tab', { label }, paragraph(text));
  const editor = await openBlocks(
    component('Tabs', {}, tab('One', 'alpha'), tab('Two', 'beta'), tab('Three', 'gamma')),
  );
  await userEvent.click(page.getByRole('tab', { name: 'One' }));
  await expect.element(page.getByText('alpha')).toBeVisible();
  await expect.element(page.getByText('gamma')).not.toBeVisible();
  editor.view.focus();

  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Escape}');
  expect(editor.state.selection.from).toBe(textPosition(editor, 'alpha') + 'alpha'.length);

  await userEvent.keyboard('!');
  expect(editor.state.doc.textContent).toBe('alpha!betagamma');
});

test.each([
  ['no text', divider],
  ['no text on the screen', closedAccordion],
])('Escape after Select all leaves the editor when the page has %s', async (_, block) => {
  const editor = await openBlocks(block);

  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Escape}');

  await expect.poll(() => document.activeElement).not.toBe(editor.view.dom);
});

test.each([
  ['alpha', 'beta', 'alphabeta!'],
  ['beta', 'alpha', 'alpha!beta'],
])(
  'Escape with the cells from %s to %s selected puts the caret in the last one',
  async (from, to, text) => {
    const editor = await openBlocks(table('alpha', 'beta'));
    const { doc, tr } = editor.state;
    const cellOf = (cell: string) => textPosition(editor, cell) - 2;
    editor.view.dispatch(tr.setSelection(CellSelection.create(doc, cellOf(from), cellOf(to))));

    await userEvent.keyboard('{Escape}!');

    expect(editor.state.doc.textContent).toBe(text);
  },
);

test.each([
  ...BLOCKS_WITH_TEXT,
  [
    'picture',
    { type: 'paragraph', content: [{ type: 'image', attrs: { src: PIXEL, alt: 'pixel' } }] },
  ],
])(
  'an arrow from a selected divider goes into a %s, above and below, and a letter replaces nothing',
  async (_, block) => {
    const editor = await openBlocks(block, divider, paragraph('middle'), divider, block);
    const { blocks } = textAndBlocks(editor);
    const text = editor.state.doc.child(0).textContent;

    for (const arrow of ['{ArrowDown}', '{ArrowUp}']) {
      await putCaretIn(editor, 'middle', 'end');
      await userEvent.keyboard(`${arrow}${arrow}!`);
    }

    expect(textAndBlocks(editor).blocks).toEqual(blocks);
    expect(editor.state.doc.children.map((node) => node.textContent)).toEqual([
      `${text}!`,
      '',
      'middle',
      '',
      `!${text}`,
    ]);
    expect(uncaughtErrors).toEqual([]);
  },
);

test('an arrow from a selected paragraph still selects an empty callout next to it', async () => {
  const editor = await openBlocks(callout(), paragraph('middle'), callout(), paragraph('end'));
  const middle = textPosition(editor, 'middle') - 1;

  for (const [arrow, from] of [
    ['{ArrowUp}', 0],
    ['{ArrowDown}', middle + 'middle'.length + 2],
  ] as const) {
    editor.commands.setNodeSelection(middle);
    await userEvent.keyboard(arrow);
    expect(describeSelection(editor.state.selection)).toMatchObject({
      from,
      nodeType: 'jsxComponent',
    });
  }
});

test.each(['Callout', 'GFMCallout'])(
  'Backspace in an empty %s takes it out, and what is typed next stands in its place',
  async (name) => {
    const empty = component(name, { type: 'note' }, paragraph(''));
    const editor = await openBlocks(paragraph('Above'), empty, paragraph('Below'));
    editor.commands.setTextSelection('Above'.length + 4);

    await userEvent.keyboard('{Backspace}Plans');

    expect(getSharedMarkdownManager().serialize(editor.getJSON())).toBe(
      'Above\n\nPlans\n\nBelow\n',
    );
  },
);

test.each([
  ['a title', component('Callout', { type: 'note', title: 'Careful' }, paragraph(''))],
  ['more text', callout(paragraph(''), paragraph('Careful'))],
])('Backspace on an empty line leaves a callout with %s where it is', async (_what, block) => {
  const editor = await openBlocks(paragraph('Above'), block);
  const before = editor.getJSON();
  editor.commands.setTextSelection('Above'.length + 4);

  await userEvent.keyboard('{Backspace}');

  expect(editor.getJSON()).toEqual(before);
});

const toDos = (...items: string[]) => ({
  type: 'list',
  content: items.map((item) => ({
    type: 'listItem',
    attrs: { checked: false },
    content: [paragraph(item)],
  })),
});
const codeLines = (text: string) => ({ type: 'codeBlock', content: [{ type: 'text', text }] });

const TO_START = isMacOS() ? '{Meta>}{ArrowUp}{/Meta}' : '{Control>}{Home}{/Control}';
const TO_END = isMacOS() ? '{Meta>}{ArrowDown}{/Meta}' : '{Control>}{End}{/Control}';
const EXTEND_TO_START = isMacOS()
  ? '{Shift>}{Home}{/Shift}'
  : '{Control>}{Shift>}{Home}{/Shift}{/Control}';
const EXTEND_TO_END = isMacOS()
  ? '{Shift>}{End}{/Shift}'
  : '{Control>}{Shift>}{End}{/Shift}{/Control}';

describe('from a page’s start or end that is no text', () => {
  const picture = component('img', { src: PIXEL, alt: 'pixel' });

  test.each<[string, object, string[]]>([
    ['paragraph', paragraph('alpha'), ['!alpha']],
    ['picture', picture, ['!', '']],
    ['closed accordion', closedAccordion, ['!', 'hidden']],
  ])(
    'marking to the end and back to the start marks nothing below a first %s',
    async (_, first, start) => {
      const editor = await openBlocks(first, paragraph('omega'));
      await putCaretIn(editor, 'omega', 'end');

      await userEvent.keyboard(`${TO_START}${EXTEND_TO_END}`);
      expect(editor.state.selection.empty).toBe(false);
      await userEvent.keyboard(`${EXTEND_TO_START}!`);

      expect(textsOf(editor)).toEqual([...start, 'omega']);
    },
  );

  test.each<[string, object, string[]]>([
    ['paragraph', paragraph('omega'), ['omega!']],
    ['picture', picture, ['', '!']],
    ['closed accordion', closedAccordion, ['hidden', '!']],
  ])(
    'marking to the start and back to the end marks nothing above a last %s',
    async (_, last, end) => {
      const editor = await openBlocks(paragraph('alpha'), last);
      await putCaretIn(editor, 'alpha', 'start');

      await userEvent.keyboard(`${TO_END}${EXTEND_TO_START}`);
      expect(editor.state.selection.empty).toBe(false);
      await userEvent.keyboard(`${EXTEND_TO_END}!`);

      expect(textsOf(editor)).toEqual(['alpha', ...end]);
    },
  );

  test.each<[string, object, string[]]>([
    ['closed accordion', closedAccordion, ['!', 'hidden', 'hidden', 'omega']],
    ['picture', picture, ['!', '', 'hidden', 'omega']],
  ])(
    'Shift and Right above a %s select it, and back at the start nothing',
    async (_, first, texts) => {
      const editor = await openBlocks(first, closedAccordion, paragraph('omega'));
      await putCaretIn(editor, 'omega', 'end');

      await userEvent.keyboard(`${TO_START}{Shift>}{ArrowRight}{/Shift}`);
      expect(describeSelection(editor.state.selection)).toMatchObject({ kind: 'node', from: 0 });

      await userEvent.keyboard(`${EXTEND_TO_START}!`);
      expect(textsOf(editor)).toEqual(texts);
    },
  );

  test.each<[string, object]>([
    ['closed accordion', closedAccordion],
    ['picture', picture],
  ])('Shift and Left below a %s select it, and marking to the end keeps it so', async (_, last) => {
    const editor = await openBlocks(paragraph('alpha'), closedAccordion, last);
    await putCaretIn(editor, 'alpha', 'start');

    await userEvent.keyboard(`${TO_END}{Shift>}{ArrowLeft}{/Shift}`);
    const selected = { kind: 'node', to: editor.state.doc.content.size };
    expect(describeSelection(editor.state.selection)).toMatchObject(selected);

    await userEvent.keyboard(EXTEND_TO_END);
    expect(describeSelection(editor.state.selection)).toMatchObject(selected);
  });

  test('a second Shift and Right takes a closed accordion behind the selected block too', async () => {
    const editor = await openBlocks(picture, closedAccordion, paragraph('omega'));
    await putCaretIn(editor, 'omega', 'end');

    await userEvent.keyboard(`${TO_START}{Shift>}{ArrowRight}{ArrowRight}{/Shift}{Delete}`);

    expect(textsOf(editor)).toEqual(['omega']);
  });

  test('marking to the start from a first paragraph selected as a block goes into that paragraph', async () => {
    const editor = await openBlocks(paragraph('alpha'), paragraph('omega'));
    editor.commands.setNodeSelection(0);
    editor.view.focus();

    await userEvent.keyboard(`${EXTEND_TO_START}!`);

    expect(textsOf(editor)).toEqual(['!alpha', 'omega']);
  });

  test('Shift and Right behind the last block of an open tab leave the tabs and the cursor alone', async () => {
    const tab = (label: string, block: object) => component('Tab', { label }, block);
    const editor = await openBlocks(
      component('Tabs', {}, tab('Garden', picture), tab('Kitchen', paragraph('hidden'))),
      paragraph('omega'),
    );
    const behindPicture = 2 + (editor.state.doc.nodeAt(2)?.nodeSize ?? 0);
    editor.view.focus();
    const cursor = new GapCursor(editor.state.doc.resolve(behindPicture));
    editor.view.dispatch(editor.state.tr.setSelection(cursor));

    await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}');

    expect(editor.state.selection.toJSON()).toEqual(cursor.toJSON());
  });
});

describe('the key to the start of a page', () => {
  const picture = component('img', { src: PIXEL, alt: 'pixel' });

  test.each<[string, object, string[]]>([
    ['paragraph', paragraph('alpha'), ['!alpha']],
    ['to-do list', toDos('alpha', 'beta'), ['!alphabeta']],
    ['quote with a to-do', quote(toDos('alpha')), ['!alpha']],
    ['callout', callout(paragraph('alpha')), ['!alpha']],
    ['picture', picture, ['!', '']],
    ['closed accordion', closedAccordion, ['!', 'hidden']],
  ])('puts the next letter there when the first block is a %s', async (_, first, start) => {
    const editor = await openBlocks(first, paragraph('omega'));
    await putCaretIn(editor, 'omega', 'end');

    await userEvent.keyboard(`${TO_START}!`);

    expect(textsOf(editor)).toEqual([...start, 'omega']);
  });

  test.each<[string, object]>([
    ['to-do list', toDos('alpha', 'beta')],
    ['callout', callout(paragraph('alpha'))],
    ['picture', picture],
    ['closed accordion', closedAccordion],
    ['table', table('alpha', 'beta')],
  ])('with Shift, marks everything up to there when the first block is a %s', async (_, first) => {
    const editor = await openBlocks(first, paragraph('middle'), paragraph('omega'));
    await putCaretIn(editor, 'omega', 'start');

    await userEvent.keyboard(`${EXTEND_TO_START}{Delete}`);

    expect(textsOf(editor)).toEqual(['omega']);
  });

  test('with Shift, leaves what stands below the cursor alone in a table', async () => {
    const editor = await openBlocks(picture, table('alpha', 'middle'), paragraph('omega'));
    await putCaretIn(editor, 'middle', 'start');

    await userEvent.keyboard(`${EXTEND_TO_START}{Delete}`);

    expect(editor.state.doc.textContent).toBe('middleomega');
  });

  test('has the keys of a Mac there: Cmd+Up goes to the start, Shift+Home selects to it', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    onTestFinished(() => platform.mockRestore());
    const editor = await openBlocks(toDos('alpha'), paragraph('omega'));
    await putCaretIn(editor, 'omega', 'end');
    await userEvent.keyboard('{ControlOrMeta>}{ArrowUp}{/ControlOrMeta}!');
    expect(textsOf(editor)).toEqual(['!alpha', 'omega']);

    await putCaretIn(editor, 'omega', 'end');
    await userEvent.keyboard('{Shift>}{Home}{/Shift}{Delete}');
    expect(textsOf(editor)).toEqual(['']);
  });

  test('leaves a cursor that stands above a first picture where it is', async () => {
    const editor = await openBlocks(picture, paragraph('omega'));
    await putCaretIn(editor, 'omega', 'start');
    await userEvent.keyboard(TO_START);
    const { selection } = editor.state;
    expect(selection.head).toBe(0);

    await userEvent.keyboard(TO_START);
    expect(editor.state.selection.toJSON()).toEqual(selection.toJSON());
    await userEvent.keyboard(EXTEND_TO_START);
    expect(editor.state.selection.toJSON()).toEqual(selection.toJSON());
  });

  test('leaves a cursor above a first table where it is, also after marking to the end', async () => {
    const editor = await openBlocks(table('alpha'), paragraph('omega'));
    await putCaretIn(editor, 'alpha', 'start');
    await userEvent.keyboard('{ArrowUp}');
    const { selection } = editor.state;
    expect(selection.head).toBe(0);

    await userEvent.keyboard(TO_START);
    expect(editor.state.selection.toJSON()).toEqual(selection.toJSON());
    await userEvent.keyboard(EXTEND_TO_START);
    expect(editor.state.selection.toJSON()).toEqual(selection.toJSON());

    await userEvent.keyboard(EXTEND_TO_END);
    expect(editor.state.selection.empty).toBe(false);
    await userEvent.keyboard(EXTEND_TO_START);
    expect(editor.state.selection.toJSON()).toEqual(selection.toJSON());
  });
});

describe('after Select all', () => {
  const SELECT_ALL = '{ControlOrMeta>}a{/ControlOrMeta}';

  test.each([
    { key: '{ArrowRight}', first: toDos('alpha'), last: paragraph('omega'), at: 'end' },
    { key: '{ArrowLeft}', first: toDos('alpha'), last: paragraph('omega'), at: 'start' },
    {
      key: '{ArrowRight}',
      first: callout(paragraph('alpha')),
      last: paragraph('omega'),
      at: 'end',
    },
    { key: '{ArrowRight}', first: paragraph('alpha'), last: codeLines('omega'), at: 'end' },
    { key: '{ArrowLeft}', first: paragraph('alpha'), last: codeLines('omega'), at: 'start' },
  ])('$key lets go, and the next letter stands at the $at', async ({ key, first, last, at }) => {
    const editor = await openBlocks(first, last);

    await userEvent.keyboard(`${SELECT_ALL}${key}!`);

    expect(textsOf(editor)).toEqual(at === 'end' ? ['alpha', 'omega!'] : ['!alpha', 'omega']);
  });

  test('with Shift, an arrow changes what is marked and lets nothing go', async () => {
    const editor = await openBlocks(paragraph('alpha'), paragraph('omega'));

    await userEvent.keyboard(`${SELECT_ALL}{Shift>}{ArrowLeft}{/Shift}`);

    const { from, to } = editor.state.selection;
    expect(editor.state.doc.textBetween(from, to)).toBe('alphaomeg');
  });

  test.runIf(!isMacOS())('Ctrl+Shift+Home marks nothing any more', async () => {
    const editor = await openBlocks(paragraph('alpha'), paragraph('omega'));

    await userEvent.keyboard(`${SELECT_ALL}{Control>}{Shift>}{Home}{/Shift}{/Control}!`);

    expect(textsOf(editor)).toEqual(['!alpha', 'omega']);
  });

  test.runIf(!isMacOS())('Ctrl+Right selects no divider at the end', async () => {
    const editor = await openBlocks(paragraph('alpha'), divider);

    await userEvent.keyboard(`${SELECT_ALL}{Control>}{ArrowRight}{/Control}`);
    expect(editor.state.selection.empty).toBe(true);

    await userEvent.keyboard('!');
    expect(textsOf(editor)).toEqual(['alpha', '', '!']);
  });

  test.runIf(!isMacOS())('Ctrl+Left stays out of a closed accordion at the end', async () => {
    const editor = await openBlocks(paragraph('alpha'), closedAccordion);

    await userEvent.keyboard(`${SELECT_ALL}{Control>}{ArrowLeft}{/Control}!`);

    expect(textsOf(editor)).toEqual(['!alpha', 'hidden']);
  });

  test.runIf(!isMacOS()).each(['[[Roadmap]]', '$x^2$'])(
    'Ctrl+Left goes in front of a last line that is only %s',
    async (line) => {
      const markdown = getSharedMarkdownManager();
      const [last] = markdown.parse(line).content ?? [];
      const editor = await openBlocks(paragraph('alpha'), last as object);

      await userEvent.keyboard(`${SELECT_ALL}{Control>}{ArrowLeft}{/Control}q`);

      expect(markdown.serialize(editor.getJSON()).trim()).toBe(`alpha\n\nq${line}`);
    },
  );

  test.runIf(!isMacOS()).each([
    { first: hebrew, last: 'keep omega', key: '{ArrowLeft}', end: 'keep !omega' },
    { first: hebrew, last: 'keep omega', key: '{ArrowRight}', end: 'keep omega!' },
    {
      first: 'alpha',
      last: `${hebrew} ${hebrewBelow}`,
      key: '{ArrowRight}',
      end: `${hebrew} !${hebrewBelow}`,
    },
    {
      first: 'alpha',
      last: `${hebrew} ${hebrewBelow}`,
      key: '{ArrowLeft}',
      end: `${hebrew} ${hebrewBelow}!`,
    },
  ])('Ctrl and $key follow the last line, not the first', async ({ first, last, key, end }) => {
    const editor = await openBlocks(paragraph(first), paragraph(last));

    await userEvent.keyboard(`${SELECT_ALL}{Control>}${key}{/Control}!`);

    expect(textsOf(editor)).toEqual([first, end]);
  });

  test.runIf(!isMacOS()).each([
    { key: '{End}', texts: ['alpha', 'omega!'] },
    { key: '{Home}', texts: ['alpha', '!omega'] },
    { key: '{Control>}{ArrowRight}{/Control}', texts: ['alpha', 'omega!'] },
    { key: '{Control>}{Home}{/Control}', texts: ['!alpha', 'omega'] },
  ])('$key moves on from the last line', async ({ key, texts }) => {
    const editor = await openBlocks(toDos('alpha'), paragraph('omega'));

    await userEvent.keyboard(`${SELECT_ALL}${key}!`);

    expect(textsOf(editor)).toEqual(texts);
  });

  test('on a Mac, Cmd+Left starts from the first line', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    onTestFinished(() => platform.mockRestore());
    const editor = await openBlocks(toDos('alpha'), paragraph('omega'));
    editor.commands.selectAll();

    await userEvent.keyboard('{Meta>}{ArrowLeft}{/Meta}!');

    expect(textsOf(editor)).toEqual(['!alpha', 'omega']);
  });

  test.each([
    ['in a right-to-left interface', readRightToLeft, toDos(hebrew)],
    ['in a left-to-right interface', () => {}, paragraph(hebrew)],
  ])('the arrows follow the direction of the text %s', async (_, prepare, first) => {
    prepare();
    const editor = await openBlocks(first, paragraph(hebrewBelow));

    await userEvent.keyboard(`${SELECT_ALL}{ArrowRight}!`);
    expect(textsOf(editor)).toEqual([`!${hebrew}`, hebrewBelow]);

    await userEvent.keyboard(`${SELECT_ALL}{ArrowLeft}!`);
    expect(textsOf(editor)).toEqual([`!${hebrew}`, `${hebrewBelow}!`]);
  });
});

describe('the key to the end of a page longer than two screens', () => {
  const LINES = Array.from({ length: 60 }, (_, index) => paragraph(`Line ${index + 1}.`));
  const list = (...items: string[]) => ({
    type: 'list',
    content: items.map((item) => ({ type: 'listItem', content: [paragraph(item)] })),
  });
  const picture = component('img', { src: PIXEL, alt: 'pixel' });

  const textsFrom = (editor: Editor, index: number) =>
    editor.state.doc.children.slice(index).map((node) => node.textContent);

  async function copiedText(): Promise<string | undefined> {
    const copied = Promise.withResolvers<string | undefined>();
    document.addEventListener(
      'copy',
      ({ clipboardData }) => copied.resolve(clipboardData?.getData('text/plain')),
      { once: true },
    );
    await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
    return copied.promise;
  }

  test.each<[string, object, string[]]>([
    ['paragraph', paragraph('beta'), ['beta!']],
    ['list', list('alpha', 'beta'), ['alphabeta!']],
    ['table', table('alpha', 'beta'), ['alphabeta!']],
    [
      'code block',
      { type: 'codeBlock', content: [{ type: 'text', text: 'alpha\nbeta' }] },
      ['alpha\nbeta!'],
    ],
    ['picture', picture, ['', '!']],
    ['closed accordion', closedAccordion, ['hidden', '!']],
  ])('puts the next letter at the end when the last block is a %s', async (_, block, end) => {
    const editor = await openBlocks(...LINES, block);
    await putCaretIn(editor, 'Line 1.', 'end');

    await userEvent.keyboard(`${TO_END}!`);

    expect(textsFrom(editor, LINES.length)).toEqual(end);
    expect(textsFrom(editor, 0).slice(0, LINES.length)).toEqual(
      LINES.map((_line, index) => `Line ${index + 1}.`),
    );
  });

  test.each<[string, object, string[]]>([
    ['paragraph', paragraph('beta'), ['beta']],
    ['list', list('alpha', 'beta'), ['alpha', 'beta']],
    ['table', table('alpha', 'beta'), ['alpha', 'beta']],
    ['table with an empty last cell', table('alpha', ''), ['alpha', '']],
    ['picture', picture, []],
    ['closed accordion', closedAccordion, ['hidden']],
    ['HTML preview', htmlPreview, ['hidden']],
  ])('with Shift, copy and Delete take a last %s too', async (_, block, end) => {
    const editor = await openBlocks(...LINES, block);
    await putCaretIn(editor, 'Line 59.', 'start');

    await userEvent.keyboard(EXTEND_TO_END);

    expect((await copiedText())?.split('\n\n')).toEqual(['Line 59.', 'Line 60.', ...end]);
    await userEvent.keyboard('{Delete}');
    expect(textsFrom(editor, 57)).toEqual(['Line 58.', '']);
  });

  test('has the keys of a Mac there: Cmd+Down goes to the end, Shift+End selects to it, and Cmd+Shift+Down where no block is left to pass', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    onTestFinished(() => platform.mockRestore());
    const editor = await openBlocks(...LINES, table('alpha', 'beta'));
    await putCaretIn(editor, 'Line 1.', 'end');

    await userEvent.keyboard('{ControlOrMeta>}{ArrowDown}{/ControlOrMeta}!');
    expect(textsFrom(editor, LINES.length)).toEqual(['alphabeta!']);

    for (const [from, keys] of [
      ['Line 60.', '{Shift>}{End}{/Shift}'],
      ['alpha', '{ControlOrMeta>}{Shift>}{ArrowDown}{/Shift}{/ControlOrMeta}'],
    ] as const) {
      await putCaretIn(editor, from, 'start');
      await userEvent.keyboard(keys);
      const { selection, doc } = editor.state;
      expect(doc.textBetween(selection.from, selection.to)).toBe(
        from === 'alpha' ? 'alphabeta!' : 'Line 60.alphabeta!',
      );
    }
  });

  test('puts the next letter above a last HTML preview, not into its hidden code', async () => {
    const editor = await openBlocks(...LINES, htmlPreview);
    await putCaretIn(editor, 'Line 1.', 'end');

    await userEvent.keyboard(`${TO_END}!`);

    expect(textsFrom(editor, 59)).toEqual(['Line 60.!', 'hidden']);
  });

  test.each([
    ['behind a last table', [paragraph('alpha'), table('beta')], 'beta', '{ArrowDown}'],
    ['in an empty last paragraph', [paragraph('alpha'), paragraph('')], 'alpha', '{ArrowDown}'],
  ])('leaves a cursor that stands %s where it is', async (_, content, text, toLastPlace) => {
    const editor = await openBlocks(...content);
    await putCaretIn(editor, text, 'end');
    await userEvent.keyboard(toLastPlace);
    const { selection } = editor.state;
    expect(selection.from).toBeGreaterThan(textPosition(editor, text) + text.length);

    await userEvent.keyboard(TO_END);
    expect(editor.state.selection.toJSON()).toEqual(selection.toJSON());
    await userEvent.keyboard(EXTEND_TO_END);
    expect(editor.state.selection.toJSON()).toEqual(selection.toJSON());
  });

  const longList = LINES.map((_line, index) => paragraph(`${index}`));
  const screenshotUrl = new URL(realShotUrl, window.location.href).href;
  const screenshot = component('img', { src: screenshotUrl, alt: 'Screenshot', loading: 'eager' });
  const listOf = (...items: object[]) => ({
    type: 'list',
    content: items.map((item) => ({ type: 'listItem', content: [paragraph(''), item] })),
  });

  test.each([
    ['the last text', longList, TO_END],
    ['the last text with Shift', longList, EXTEND_TO_END],
    ['a picture that ends the last block', [...longList, screenshot], TO_END],
  ])('scrolls %s clear of the composer', async (_, items, key) => {
    const loadedPicture = new Image();
    loadedPicture.src = screenshotUrl;
    await loadedPicture.decode();
    const composerHeight = 100;
    publishAskComposerHeight(composerHeight + ASK_COMPOSER_HEIGHT_RESERVE_PX);
    onTestFinished(() => publishAskComposerHeight(null));
    const editor = await openBlocks(...LINES, listOf(...items));
    const insideLastBlock = editor.view.dom.lastElementChild?.firstElementChild;
    const isLastBlockDrawn = () =>
      insideLastBlock?.checkVisibility({ contentVisibilityAuto: true });
    const shownPictures = () =>
      Array.from(editor.view.dom.querySelectorAll('.ok-image-slot')).filter(
        (slot) =>
          slot.querySelector('[aria-busy="true"]') === null &&
          slot.querySelector('img')?.naturalWidth,
      );
    await expect.poll(shownPictures).toHaveLength(items.length - longList.length);
    await putCaretIn(editor, 'Line 1.', 'end');
    expect(isLastBlockDrawn()).toBe(false);

    await userEvent.keyboard(key);
    await expect.poll(isLastBlockDrawn).toBe(true);

    const caretBottom = () => editor.view.coordsAtPos(editor.state.selection.head).bottom;
    const pane = editor.view.dom.closest(DOCUMENT_SCROLL_HOST_SELECTOR);
    const paneBottom = pane?.getBoundingClientRect().bottom ?? 0;
    await expect.poll(caretBottom).toBeLessThan(paneBottom - composerHeight + 1);
    expect(caretBottom()).toBeGreaterThan(0);
  });
});
