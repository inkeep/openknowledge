import { NodeSelection, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BubbleMenuBar } from '../bubble-menu/BubbleMenuBar';
import { textPosition } from '../editor-rig.test-helper';
import { sharedExtensions } from '../extensions/shared';

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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

async function openDocument(...content: object[]): Promise<Editor> {
  await page.viewport(1000, 800);
  const getEditor = renderDocument({ type: 'doc', content });
  const editor = await vi.waitFor(getEditor);
  editor.view.dom.focus();
  return editor;
}

function placeCaretAfter(editor: Editor, text: string) {
  editor.commands.setTextSelection(textPosition(editor, text) + text.length);
}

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
    const editor = await openDocument(paragraph('alpha'), block);
    placeCaretAfter(editor, 'beta');
    const { blocks } = textAndBlocks(editor);

    await userEvent.keyboard('{Escape}!');

    expect(textAndBlocks(editor)).toEqual({ text: 'alphabeta!', blocks });
  },
);

test('Escape after Select all puts the caret after the last text, and a second one leaves the editor', async () => {
  const editor = await openDocument(paragraph('alpha'), paragraph('beta'), divider);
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
    const editor = await openDocument(paragraph('alpha'), paragraph('beta'), block);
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
  const editor = await openDocument(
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
  const editor = await openDocument(block);

  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Escape}');

  await expect.poll(() => document.activeElement).not.toBe(editor.view.dom);
});

test.each([
  ['alpha', 'beta', 'alphabeta!'],
  ['beta', 'alpha', 'alpha!beta'],
])(
  'Escape with the cells from %s to %s selected puts the caret in the last one',
  async (from, to, text) => {
    const editor = await openDocument(table('alpha', 'beta'));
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
    const editor = await openDocument(block, divider, paragraph('middle'), divider, block);
    const { blocks } = textAndBlocks(editor);
    const text = editor.state.doc.child(0).textContent;

    for (const arrow of ['{ArrowDown}', '{ArrowUp}']) {
      placeCaretAfter(editor, 'middle');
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
  const editor = await openDocument(callout(), paragraph('middle'), callout(), paragraph('end'));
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
