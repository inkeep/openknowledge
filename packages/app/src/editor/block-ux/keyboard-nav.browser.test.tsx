import { NodeSelection, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { withEmptyFileList } from '../../../tests/browser/editor-files.test-helper';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BubbleMenuBar } from '../bubble-menu/BubbleMenuBar';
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
        <div className="p-12">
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

test('Escape right after a paragraph is selected leaves the editor, and the toolbar that was about to open stays closed until somebody comes back', async () => {
  const editor = await openBlocks(paragraph('alpha'));
  editor.commands.setNodeSelection(0);
  await expect.poll(toolbarIsVisible).toBe(true);
  editor.commands.setTextSelection(1);
  await expect.poll(toolbarIsVisible).toBe(false);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const left = new Promise((resolve) =>
    editor.view.dom.addEventListener('blur', resolve, { once: true }),
  );
  editor.commands.setNodeSelection(0);
  await userEvent.keyboard('{Escape}');
  await left;
  await vi.advanceTimersByTimeAsync(1000);
  vi.useRealTimers();

  expect(describeSelection(editor.state.selection).nodeType).toBe('paragraph');
  expect(toolbarIsVisible()).toBe(false);

  editor.view.dom.focus();
  await expect.poll(toolbarIsVisible).toBe(true);
});

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const component = (componentName: string, props: object, ...content: object[]) => ({
  type: 'jsxComponent',
  attrs: { componentName, kind: 'element', props },
  content,
});
const callout = (...content: object[]) => component('Callout', { type: 'note' }, ...content);
const closedAccordion = component('Accordion', { title: 'Closed' }, paragraph('hidden'));
const table = (...cells: string[]) => ({
  type: 'table',
  content: [
    {
      type: 'tableRow',
      content: cells.map((cell) => ({ type: 'tableCell', content: [paragraph(cell)] })),
    },
  ],
});
const divider = { type: 'thematicBreak' };

const BLOCKS_WITH_TEXT: Array<[string, object]> = [
  ['paragraph', paragraph('beta')],
  ['list', { type: 'list', content: [{ type: 'listItem', content: [paragraph('beta')] }] }],
  ['quote', { type: 'blockquote', content: [paragraph('beta')] }],
  ['code block', { type: 'codeBlock', content: [{ type: 'text', text: 'beta' }] }],
];

function textAndBlocks(editor: Editor): { text: string; blocks: string[] } {
  const blocks: string[] = [];
  editor.state.doc.descendants((node) => {
    if (!node.isText) blocks.push(node.type.name);
  });
  return { text: editor.state.doc.textContent, blocks };
}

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
