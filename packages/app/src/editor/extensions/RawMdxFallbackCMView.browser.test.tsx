import { EditorView as CodeMirrorView } from '@codemirror/view';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { Editor, type Extensions, type NodeViewProps } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { NodeSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { updateYFragment } from '@tiptap/y-tiptap';
import { createElement, use } from 'react';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import { EditorContent } from '@/editor/EditorContent';
import { dynamicActivate } from '@/lib/activate-locale';
import { ParkingActivity } from '@/lib/activity-park';
import { i18n } from '@/lib/i18n';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import {
  advanceTime,
  makeTimeSkippable,
} from '../../../tests/foundation/controlled-time.test-helper';
import {
  clickWithPointer,
  dragPressedBlockTo,
  moveHeldPointer,
  movePointerOnto,
  pressPointerOn,
} from '../../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { TiptapFindReplace } from '../find-replace/tiptap-find-replace-extension';
import { RawMdxFallback } from './raw-mdx-fallback';
import { sharedExtensions } from './shared';

const boxLoad = vi.hoisted(() => ({ current: Promise.withResolvers<void>() }));

vi.mock(import('./RawMdxFallbackCMView'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    RawMdxFallbackView: (props: NodeViewProps) => {
      use(boxLoad.current.promise);
      return createElement(actual.RawMdxFallbackView, props);
    },
  };
});

const { RawMdxFallbackView } =
  await vi.importActual<typeof import('./RawMdxFallbackCMView')>('./RawMdxFallbackCMView');

vi.mock('@/lib/brain-listing', () => ({
  listBrainEntries: async () => ({ entries: [], truncated: false }),
}));

const originalFetch = globalThis.fetch;

function makeEditor(): NodeViewProps['editor'] {
  const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    isDestroyed: false,
    isEditable: true,
    state: {},
    extensionManager: { extensions: [] },
    commands: {
      undo: () => true,
      redo: () => true,
    },
    chain: () => ({
      focus: () => ({
        setNodeSelection: () => ({
          deleteSelection: () => ({
            run: () => true,
          }),
        }),
      }),
    }),
    on: (event: string, handler: (...args: unknown[]) => void) => {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
    },
    off: (event: string, handler: (...args: unknown[]) => void) => {
      handlers.get(event)?.delete(handler);
    },
  } as unknown as NodeViewProps['editor'];
}

function makeProps(editor = makeEditor(), reason = 'Parse failed'): NodeViewProps {
  return {
    editor,
    node: {
      attrs: { reason },
      textContent: '# heading\n\nbody',
    },
    getPos: () => 0,
  } as unknown as NodeViewProps;
}

function Harness({ props, wordWrap }: { props: NodeViewProps; wordWrap: boolean }) {
  return (
    <PersonalSettingsTestProvider settings={{ 'editor.wordWrap': wordWrap }}>
      <RawMdxFallbackView {...props} />
    </PersonalSettingsTestProvider>
  );
}

function findCmContent(container: HTMLElement): Promise<HTMLElement> {
  return waitFor(() => {
    const content = container.querySelector('.cm-content');
    assert(content instanceof HTMLElement, 'Expected the mounted CodeMirror content');
    return content;
  });
}

beforeEach(() => {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (brainApiRoute(input) === 'tags') {
      return Response.json({ tags: [] });
    }
    return Response.json({}, { status: 404 });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
  i18n.activate('en');
  boxLoad.current.resolve();
  boxLoad.current = Promise.withResolvers<void>();
});

describe('RawMdxFallbackView word-wrap preference wiring', () => {
  test('RawMdxFallbackView names the nested CodeMirror textbox', async () => {
    const props = makeProps();
    const { container } = render(<Harness props={props} wordWrap={true} />);

    const content = await findCmContent(container);
    expect(within(container).getByRole('textbox', { name: /\S/ })).toBe(content);
  });

  test('renames the mounted nested CodeMirror textbox when the app language changes', async () => {
    const props = makeProps();
    const { container } = render(<Harness props={props} wordWrap={true} />);
    const content = await findCmContent(container);
    expect(
      within(container).getByRole('textbox', { name: 'Editing broken MDX source: Parse failed' }),
    ).toBe(content);

    await act(() => dynamicActivate('fr'));

    expect(
      within(container).getByRole('textbox', {
        name: "Modification d'une source MDX cassée : Parse failed",
      }),
    ).toBe(content);
  });

  test.each([
    {
      reason: 'Unregistered component: ',
      hint: 'expression',
      badge: 'expression',
      editing: 'Editing MDX source: expression',
      reading: 'MDX source: expression',
    },
    {
      reason: 'Unregistered component: Cards',
      hint: 'Unknown component: Cards',
      badge: 'unknown',
      editing: 'Editing MDX source: Unknown component: Cards',
      reading: 'MDX source: Unknown component: Cards',
    },
    {
      reason: 'Unmatched opening tag',
      hint: 'Unmatched opening tag',
      badge: 'parse error',
      editing: 'Editing broken MDX source: Unmatched opening tag',
      reading: 'Broken MDX source: Unmatched opening tag',
    },
  ])('names a source box kept for "$reason"', async ({ reason, hint, badge, editing, reading }) => {
    for (const [isEditable, name] of [
      [true, editing],
      [false, reading],
    ] as const) {
      const props = makeProps({ ...makeEditor(), isEditable } as NodeViewProps['editor'], reason);
      const { container, unmount } = render(<Harness props={props} wordWrap={true} />);
      const content = await findCmContent(container);
      expect(within(container).getByRole('textbox', { name })).toBe(content);
      expect(within(container).getByTitle(hint).textContent).toBe(badge);
      unmount();
    }
  });

  test('applies editor.wordWrap to the nested CodeMirror instance', async () => {
    const props = makeProps();
    const { container } = render(<Harness props={props} wordWrap={false} />);

    const content = await findCmContent(container);

    await waitFor(() => expect(getComputedStyle(content).whiteSpace).toBe('pre'));
  });

  test('hot-swaps nested CodeMirror line wrapping without remounting', async () => {
    const props = makeProps();
    const { container, rerender } = render(<Harness props={props} wordWrap={true} />);

    const content = await findCmContent(container);
    const cmEditor = container.querySelector('.cm-editor');
    expect(getComputedStyle(content).whiteSpace).toBe('break-spaces');

    rerender(<Harness props={props} wordWrap={false} />);

    await waitFor(() => {
      expect(getComputedStyle(content).whiteSpace).toBe('pre');
    });
    expect(container.querySelector('.cm-editor')).toBe(cmEditor);
  });
});

test('keeps edits entered as the raw source box mounts in typing order', async ({
  onTestFinished,
}) => {
  const original = 'Original step body.';
  const editor = new Editor({
    extensions: [StarterKit, RawMdxFallback],
    content: {
      type: 'doc',
      content: [{ type: 'rawMdxFallback', content: [{ type: 'text', text: original }] }],
    },
  });
  onTestFinished(() => editor.destroy());

  const enterSpaceOnMount = (container: HTMLDivElement | null) => {
    if (!container) return;
    const cm = CodeMirrorView.findFromDOM(within(container).getByRole('textbox'));
    if (!cm) throw new Error('The mounted raw source box has no CodeMirror view');
    cm.focus();
    cm.dispatch({
      changes: { from: original.length, insert: ' ' },
      selection: { anchor: original.length + 1 },
    });
  };

  const props = makeProps(editor);
  const view = () => (
    <div ref={enterSpaceOnMount}>
      <Harness props={{ ...props, node: editor.state.doc.child(0) }} wordWrap={false} />
    </div>
  );
  const { getByRole, rerender } = render(view());
  const textbox = getByRole('textbox');
  expect(editor.state.doc.textContent).toBe(`${original} `);
  rerender(view());
  await userEvent.keyboard('EDITED');
  expect(editor.state.doc.textContent).toBe(`${original} EDITED`);

  editor.view.dispatch(editor.state.tr.insertText('Shared edit. ', 1));
  rerender(view());
  expect(textbox.textContent).toBe(`Shared edit. ${original} EDITED`);
});

const REASON = 'Parse failed';
const markdown = new MarkdownManager({ extensions: sharedExtensions, unknownComponents: 'source' });

function pageWith(source: string, extensions: Extensions = [StarterKit, RawMdxFallback]): Editor {
  const editor = new Editor({
    extensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'rawMdxFallback',
          attrs: { reason: REASON },
          content: [{ type: 'text', text: source }],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'After.' }] },
      ],
    },
  });
  onTestFinished(() => {
    cleanup();
    editor.destroy();
  });
  return editor;
}

function Shell({ editor, visible = true }: { editor: Editor; visible?: boolean }) {
  return (
    <PersonalSettingsTestProvider settings={{ 'editor.wordWrap': false }}>
      <ParkingActivity visible={visible}>
        <EditorContent editor={editor} />
      </ParkingActivity>
    </PersonalSettingsTestProvider>
  );
}

const sourceBox = page.getByRole('textbox', { name: new RegExp(REASON) });
const boxHasFocus = () => document.activeElement?.closest('.raw-mdx-fallback-cm') != null;

async function clickLoadingBox(): Promise<void> {
  await sourceBox.click();
  expect(document.activeElement).toBeInstanceOf(HTMLTextAreaElement);
}

test('a block shown as source shows it once, and a jump to its text goes to its box', async () => {
  const stylesheet = document.createElement('style');
  document.head.append(stylesheet);
  onTestFinished(() => stylesheet.remove());
  stylesheet.textContent = await commands.buildAppStylesheet();
  const source = '{/* for authors only */}';
  const editor = pageWith(source, [StarterKit, RawMdxFallback, TiptapFindReplace]);
  render(<Shell editor={editor} />);
  await expect.element(sourceBox).toHaveValue(source);
  expect(editor.view.dom.innerText).not.toContain(source);

  boxLoad.current.resolve();
  await expect.element(sourceBox).toHaveClass('cm-content');
  expect(editor.view.dom.innerText.split(source)).toHaveLength(2);
  const box = sourceBox.element().getBoundingClientRect();
  const inText = editor.view.coordsAtPos(5);
  expect(inText.bottom).toBeGreaterThan(box.top);
  expect(inText.top).toBeLessThan(box.bottom);

  editor.commands.setFindQuery('authors', { activeIndex: 0 });
  const highlight = sourceBox.element().closest('.ok-find-match-active');
  assert(highlight);
  expect(getComputedStyle(highlight).boxShadow).not.toBe('none');
  const word = () => sourceBox.element().querySelector('.ok-find-match-active');
  assert(word());
  expect(word()?.textContent).toBe('authors');
  expect(getComputedStyle(highlight).backgroundColor).toBe('rgba(0, 0, 0, 0)');
  editor.commands.clearFindMatches();
  expect(sourceBox.element().closest('.ok-find-match')).toBeNull();
  expect(word()).toBeNull();
});

test('typing in a box that is still loading goes on in the loaded editor, with no moment without focus', async () => {
  const editor = pageWith('<Steps>\n\nOriginal step body.\n\n</Steps>');
  render(<Shell editor={editor} />);
  const text = () => editor.state.doc.child(0).textContent;
  await expect.element(sourceBox).toBeVisible();
  expect(sourceBox.element().closest('[aria-busy="true"]')).not.toBeNull();
  await clickLoadingBox();
  await userEvent.keyboard(
    '{Control>}{End}{/Control}{ArrowUp}{ArrowUp}{End} EDITED{Enter}Second line.',
  );
  await expect.poll(text).toBe('<Steps>\n\nOriginal step body. EDITED\nSecond line.\n\n</Steps>');

  const focusedOnArrival = Promise.withResolvers<boolean>();
  const arrival = new MutationObserver(async () => {
    if (!editor.view.dom.querySelector('.raw-mdx-fallback-cm')) return;
    arrival.disconnect();
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    focusedOnArrival.resolve(boxHasFocus());
  });
  arrival.observe(editor.view.dom, { childList: true, subtree: true });
  boxLoad.current.resolve();
  expect(await focusedOnArrival.promise).toBe(true);

  await userEvent.keyboard(' STILL HERE');
  await expect
    .poll(text)
    .toBe('<Steps>\n\nOriginal step body. EDITED\nSecond line. STILL HERE\n\n</Steps>');
});

test('keeps the first keystroke after returning to a raw editor that loaded while parked', async ({
  task,
}) => {
  const original = 'Original raw source.';
  const editor = pageWith(original);
  const { rerender } = render(<Shell editor={editor} />);
  await clickLoadingBox();
  await userEvent.keyboard('{End}');
  expect(document.activeElement).toMatchObject({
    selectionStart: original.length,
    selectionEnd: original.length,
  });

  const editorDom = editor.view.dom;
  rerender(<Shell editor={editor} visible={false} />);
  expect(editorDom.isConnected).toBe(false);
  expect(document.activeElement).toBe(document.body);
  await act(async () => boxLoad.current.resolve());
  await waitFor(() => expect(editorDom.querySelector('.raw-mdx-fallback-cm')).not.toBeNull(), {
    container: editorDom,
    timeout: task.timeout / 2,
  });
  expect(editorDom.isConnected).toBe(false);

  rerender(<Shell editor={editor} />);
  expect(editorDom.isConnected).toBe(true);
  expect(sourceBox.element()).not.toBeInstanceOf(HTMLTextAreaElement);
  await userEvent.keyboard('!');
  await expect.poll(() => editor.state.doc.child(0).textContent).toBe(`${original}!`);
});

test('leaving the box turns source that now parses into its component, and keeps the node of source that does not', async ({
  task,
}) => {
  makeTimeSkippable();
  const editor = pageWith('<Foo>text</Bar>', sharedExtensions);
  boxLoad.current.resolve();
  render(<Shell editor={editor} />);
  await expect
    .poll(() => editor.view.dom.querySelector('.raw-mdx-fallback-cm .cm-content'), {
      timeout: task.timeout / 2,
    })
    .not.toBeNull();
  const replaceSource = async (source: string) => {
    await sourceBox.click();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
    await cdp().send('Input.insertText', { text: source });
    await expect.poll(() => editor.state.doc.child(0).textContent).toBe(source);
  };
  const leave = async () => {
    await page.getByText('After.', { exact: true }).click();
    await expect.poll(boxHasFocus).toBe(false);
    await advanceTime(100);
  };

  await replaceSource('<Foo>text</Baz>');
  const typed = editor.state.doc.child(0);
  await leave();
  expect(editor.state.doc.child(0)).toBe(typed);

  await replaceSource('<Callout type="info">\n\nfixed content\n\n</Callout>');
  await leave();
  expect(editor.state.doc.child(0).attrs.componentName).toBe('Callout');
  expect(markdown.serialize(editor.getJSON())).toBe(
    '<Callout type="info">\n\nfixed content\n\n</Callout>\n\nAfter.\n',
  );
});

test('text composed in the box survives edits that arrive while it is being composed', async () => {
  const GLYPHS = '日本語';
  const stored = new Y.Doc();
  const shared = new Y.Doc();
  stored.on('update', (update, origin) => {
    if (origin !== shared) Y.applyUpdate(shared, update, stored);
  });
  shared.on('update', (update, origin) => {
    if (origin !== stored) Y.applyUpdate(stored, update, shared);
  });
  const editor = new Editor({
    extensions: [...sharedExtensions, Collaboration.configure({ document: shared })],
  });
  onTestFinished(() => {
    cleanup();
    editor.destroy();
    shared.destroy();
    stored.destroy();
  });
  const fragment = stored.getXmlFragment('default');
  const arrive = (source: string) =>
    stored.transact(() => {
      updateYFragment(stored, fragment, editor.schema.nodeFromJSON(markdown.parse(source)), {
        mapping: new Map(),
        isOMark: new Map(),
      });
    });
  const occurrences = (needle: string) => fragment.toString().split(needle).length - 1;
  arrive('<CustomWidget>\n\nAAA\n\n</CustomWidget>\n');
  boxLoad.current.resolve();
  render(<Shell editor={editor} />);

  await expect
    .poll(() => editor.view.dom.querySelector('.raw-mdx-fallback-cm .cm-content'))
    .not.toBeNull();
  const content = editor.view.dom.querySelector<HTMLElement>('.raw-mdx-fallback-cm .cm-content');
  const box = content && CodeMirrorView.findFromDOM(content);
  if (!content || !box) throw new Error('The source box did not open');
  box.focus();
  box.dispatch({ selection: { anchor: box.state.doc.toString().indexOf('AAA') + 'AAA'.length } });
  let composing = false;
  content.addEventListener('compositionstart', () => {
    composing = true;
  });
  content.addEventListener('compositionend', () => {
    composing = false;
  });
  const compose = () =>
    cdp().send('Input.imeSetComposition', {
      text: GLYPHS,
      selectionStart: GLYPHS.length,
      selectionEnd: GLYPHS.length,
    });
  const commit = () => cdp().send('Input.insertText', { text: GLYPHS });

  await compose();
  expect(composing).toBe(true);
  expect(occurrences(GLYPHS)).toBe(1);
  arrive(`<CustomWidget>\n\nFIRST AAA${GLYPHS}\n\n</CustomWidget>\n`);
  await expect.poll(() => content.textContent).toContain('FIRST AAA');
  expect(content.isConnected).toBe(true);
  expect(composing).toBe(true);
  await commit();
  await expect.poll(() => composing).toBe(false);
  expect(editor.state.doc.child(0).textContent).toBe(
    `<CustomWidget>\n\nFIRST AAA${GLYPHS}\n\n</CustomWidget>`,
  );

  await compose();
  expect(composing).toBe(true);
  arrive('<CustomWidget>\n\nREPLACED\n\n</CustomWidget>\n');
  await expect.poll(() => content.textContent).toContain('REPLACED');
  await commit();
  await userEvent.keyboard('!');
  await expect.poll(() => occurrences('!')).toBe(1);
  expect(occurrences('REPLACED')).toBe(1);
  expect(occurrences(GLYPHS)).toBe(1);
});

test.each([
  ['another field', ''],
  ['a source block of another page', 'raw-mdx-fallback-cm'],
])(
  'moving a selected source block with an edit above it leaves typing in %s',
  async (_where, className) => {
    const { editor } = await openPageWithSourceBox();
    const elsewhere = document.body.appendChild(document.createElement('div'));
    onTestFinished(() => elsewhere.remove());
    elsewhere.className = className;
    const field = elsewhere.appendChild(document.createElement('input'));
    field.focus();
    editor.view.dispatch(editor.state.tr.insertText('More ', 1));
    expect(field).toHaveFocus();
  },
);

async function openPageWithSourceBox() {
  const editor = new Editor({
    extensions: sharedExtensions,
    content: markdown.parse('Before\n\n<UnknownWidget>\n\nInside\n\n</UnknownWidget>\n\nAfter\n'),
  });
  onTestFinished(() => {
    cleanup();
    editor.destroy();
  });
  boxLoad.current.resolve();
  render(<Shell editor={editor} />);

  await userEvent.click(page.getByText('Inside', { exact: true }));
  await waitFor(() => expect(editor.state.selection).toBeInstanceOf(NodeSelection));
  return {
    editor,
    expectBlocks: (blocks: string[]) =>
      waitFor(() =>
        expect(editor.state.doc.children.map((block) => block.textContent)).toEqual(blocks),
      ),
  };
}

test.for([
  ['Backspace', '{ControlOrMeta>}a{/ControlOrMeta}{Backspace}'],
  ['Delete', '{ControlOrMeta>}a{/ControlOrMeta}{Delete}'],
  ['Shift+Backspace', '{ControlOrMeta>}a{/ControlOrMeta}{Shift>}{Backspace}{/Shift}'],
  ['Backspace with Ctrl or Cmd still held', '{ControlOrMeta>}a{Backspace}{/ControlOrMeta}'],
  ['Delete with Ctrl or Cmd still held', '{ControlOrMeta>}a{Delete}{/ControlOrMeta}'],
])('Select All and %s empty the raw source box, not the page', async ([, keys]) => {
  const { expectBlocks } = await openPageWithSourceBox();

  await userEvent.keyboard(keys);
  await expectBlocks(['Before', '', 'After']);

  await userEvent.keyboard('Box');
  await expectBlocks(['Before', 'Box', 'After']);
});

test('Select All from a menu selects the raw source box, not the page', async () => {
  const { expectBlocks } = await openPageWithSourceBox();

  // oxlint-disable-next-line typescript/no-deprecated -- execCommand is the only way a page can run the browser's own Select All, the command a menu runs
  document.execCommand('selectAll');
  await userEvent.keyboard('Box');

  await expectBlocks(['Before', 'Box', 'After']);
});

async function openSharedPage(source: string) {
  const document = new Y.Doc();
  const editor = new Editor({
    extensions: [...sharedExtensions, Collaboration.configure({ document })],
  });
  editor.commands.setContent(markdown.parse(source));
  onTestFinished(() => {
    cleanup();
    editor.destroy();
    document.destroy();
  });
  boxLoad.current.resolve();
  renderWithI18n(
    <div className="px-24 py-4">
      <EditorContent editor={editor} />
    </div>,
  );
  return { editor, document };
}

test('a window over the page and marks on its lines from a browser extension change nothing in it', async () => {
  const source =
    'Wrapped\nby hand.\n\n<UnknownWidget>\n\nInside\n\n</UnknownWidget>\n\nSee [the plan](plan.md) here.\n';
  const { editor } = await openSharedPage(source);
  const written = () => markdown.serialize(editor.getJSON());
  const lines = () => [...editor.view.dom.querySelectorAll('p')];
  await screen.findByText('Inside');

  const search = renderWithI18n(
    <Dialog open>
      <DialogContent>
        <DialogTitle>Search</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  await expect.element(page.getByRole('dialog')).toBeVisible();
  expect(written()).toBe(source);
  expect(lines().map((line) => line.ariaHidden)).toEqual(['true', 'true']);
  search.unmount();
  await expect.poll(() => lines().map((line) => line.ariaHidden)).toEqual([null, null]);

  for (const line of lines()) line.dataset.proofread = '';
  await userEvent.click(page.getByText('See the plan here.'));
  await userEvent.keyboard('{End}Z');
  await expect.poll(written).toBe(source.replace('here.', 'here.Z'));
});

function blocksOf(editor: Editor): string[] {
  return editor.state.doc.children.map((block) =>
    block.type.name === 'list'
      ? block.children.map((item) => `- ${item.textContent}`).join('\n')
      : block.textContent,
  );
}

async function gripOf(line: HTMLElement): Promise<HTMLElement> {
  await userEvent.hover(line);
  return waitFor(() => {
    const grip = window.document.querySelector<HTMLElement>('.ok-drag-grip');
    if (!grip?.checkVisibility({ visibilityProperty: true })) throw new Error('no handle shown');
    const middle = grip.getBoundingClientRect().top + grip.getBoundingClientRect().height / 2;
    const { top, bottom } = line.getBoundingClientRect();
    if (middle < top || middle > bottom) throw new Error('the handle is not beside the line yet');
    return grip;
  });
}

const BROKEN_NOTE = '<UnknownWidget>\n\nInside\n\n</UnknownWidget>';

test.each([
  ['a paragraph above the box', `Target\n\n${BROKEN_NOTE}`, 'paragraph'],
  ['a paragraph below the box', `${BROKEN_NOTE}\n\nTarget`, 'paragraph'],
  ['a list item below the box', `${BROKEN_NOTE}\n\n- First\n- Target`, 'listItem'],
])(
  'after a source box is corrected, the first press on the handle of %s selects that block',
  async (_name, source, type) => {
    const { editor } = await openSharedPage(source);
    const boxText = await screen.findByText('Inside');
    await userEvent.click(boxText);
    await userEvent.keyboard(
      '{ControlOrMeta>}a{/ControlOrMeta}<Callout title="Fixed">{Enter}{Enter}One{Enter}{Enter}Two{Enter}{Enter}Three{Enter}{Enter}</Callout>',
    );
    const grip = await gripOf(await screen.findByText('Target'));

    const release = await pressPointerOn(grip);
    await waitFor(() => expect(editor.view.dom.querySelector('.callout')).not.toBeNull());
    await release();

    await waitFor(() => expect(editor.state.selection).toBeInstanceOf(NodeSelection));
    const { node } = editor.state.selection as NodeSelection;
    expect([node.type.name, node.textContent]).toEqual([type, 'Target']);
  },
);

test.each([
  ['a list item', '- First\n- Target\n\nLast', ['Fair', '- Target\n- First', 'Last']],
  ['a paragraph', 'First\n\nTarget\n\nLast', ['Fair', 'Target', 'First', 'Last']],
])(
  '%s can be dragged by its handle from the press that ends the source box',
  async (_name, below, blocks) => {
    const { editor } = await openSharedPage(`${BROKEN_NOTE}\n\n${below}`);
    await userEvent.click(await screen.findByText('Inside'));
    await userEvent.keyboard(
      '{ControlOrMeta>}a{/ControlOrMeta}<Callout title="Fixed">{Enter}{Enter}Fair{Enter}{Enter}</Callout>',
    );
    const grip = await gripOf(await screen.findByText('Target'));
    const { left, top, height } = grip.getBoundingClientRect();

    await pressPointerOn(grip);
    await waitFor(() => expect(editor.view.dom.querySelector('.callout')).not.toBeNull());
    const first = (await screen.findByText('First')).getBoundingClientRect();
    await dragPressedBlockTo(
      { clientX: left + 8, clientY: top + height / 2 },
      { clientX: first.left + 1, clientY: first.top + 2 },
    );

    await waitFor(() => expect(blocksOf(editor)).toEqual(blocks));
  },
);

async function addTextAboveAsColleague({ document }: { document: Y.Doc }) {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
  const added = new Y.XmlElement('paragraph');
  added.insert(0, [new Y.XmlText('Added by a colleague')]);
  peer.getXmlFragment('default').insert(0, [added]);
  Y.applyUpdate(document, Y.encodeStateAsUpdate(peer));
  peer.destroy();
  await screen.findByText('Added by a colleague');
}

async function deleteLastBlock({ editor }: { editor: Editor }) {
  const { doc } = editor.state;
  editor.view.dispatch(
    editor.state.tr.delete(doc.content.size - doc.child(1).nodeSize, doc.content.size),
  );
}

async function deleteFirstListItem({ editor }: { editor: Editor }) {
  const item = editor.state.doc.child(0).child(0);
  editor.view.dispatch(editor.state.tr.delete(1, 1 + item.nodeSize));
}

function dragHiddenHandleAsFirefoxDoes(handle: HTMLElement) {
  expect(handle).not.toBeVisible();
  const { left, top } = handle.getBoundingClientRect();
  handle.dispatchEvent(
    new DragEvent('dragstart', {
      bubbles: true,
      clientX: left,
      clientY: top + 10,
      dataTransfer: new DataTransfer(),
    }),
  );
}

describe.each([
  [
    'another person adds text above it',
    'paragraph',
    'Target\n\nOther',
    addTextAboveAsColleague,
    ['Added by a colleague', 'Target', 'Other'],
  ],
  ['a change on this page deletes it', 'paragraph', 'Other\n\nTarget', deleteLastBlock, ['Other']],
  [
    'a change on this page deletes it',
    'list item',
    '- Target\n- Second\n- Other',
    deleteFirstListItem,
    ['- Second\n- Other'],
  ],
])('when %s, the press on a %s', (_change, block, source, change, blocks) => {
  test.each([
    ['the handle', `Select ${block}`, false],
    ['the + button', 'Add block below', false],
    ['the handle, then dragged,', `Select ${block}`, true],
  ])('of %s does nothing', async (_control, name, dragged) => {
    const page = await openSharedPage(source);
    await gripOf(await screen.findByText('Target'));
    const control = screen.getByRole('button', { name });
    const { left, top, height } = control.getBoundingClientRect();
    const pressed = { clientX: left + 10, clientY: top + height / 2 };
    const release = await pressPointerOn(control);

    await change(page);
    await moveHeldPointer({ ...pressed, clientX: pressed.clientX + 1 });
    const other = screen.getByText('Other');
    if (dragged) {
      const { right, bottom } = other.getBoundingClientRect();
      for (const step of [4, 8]) {
        await moveHeldPointer({ ...pressed, clientX: pressed.clientX + step });
      }
      await moveHeldPointer({ clientX: right, clientY: bottom - 2 });
      dragHiddenHandleAsFirefoxDoes(control);
    }
    await release(dragged ? other : undefined);

    await gripOf(other);
    expect(blocksOf(page.editor)).toEqual(blocks);
    expect(page.editor.state.selection.empty).toBe(true);
  });
});

test.each([
  [
    'a click between the two buttons',
    (grip: HTMLElement) => clickWithPointer(grip.parentElement ?? grip, { x: 21, y: 10 }),
  ],
  [
    'a + button let go beside it',
    async () => {
      const release = await pressPointerOn(screen.getByRole('button', { name: 'Add block below' }));
      await release(screen.getByText('Last'));
    },
  ],
  [
    'a touch that the system cancels',
    async (grip: HTMLElement) => {
      const { left, top } = grip.getBoundingClientRect();
      const touchPoints = [browserPoint(left + 10, top + 10)];
      const cancelled = new Promise((resolve) => {
        window.addEventListener('pointercancel', resolve, { once: true });
      });
      await cdp().send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints });
      await cdp().send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      await cancelled;
    },
  ],
])('%s ends the press: the next change on the page hides the handle', async (_gesture, press) => {
  const { editor } = await openSharedPage('Target\n\nLast');
  const grip = await gripOf(await screen.findByText('Target'));
  const pressed = vi.fn();
  grip.parentElement?.addEventListener('pointerdown', pressed);

  await press(grip);
  expect(pressed).toHaveBeenCalledOnce();
  expect(grip).toBeVisible();
  editor.commands.insertContentAt(editor.state.doc.content.size, 'Added');

  expect(grip).not.toBeVisible();
});

test('the first press on the handle of the corrected box itself selects the component', async () => {
  const { editor } = await openSharedPage(`${BROKEN_NOTE}\n\nLast`);
  await userEvent.click(await screen.findByText('Inside'));
  await userEvent.keyboard(
    '{ControlOrMeta>}a{/ControlOrMeta}<Callout title="Fixed">{Enter}{Enter}One{Enter}{Enter}</Callout>',
  );
  const box = editor.view.dom.querySelector<HTMLElement>('.raw-mdx-fallback-wrapper');
  if (!box) throw new Error('no source box');
  await userEvent.hover(box);
  const grip = await waitFor(() => {
    const found = window.document.querySelector<HTMLElement>('.ok-drag-grip');
    if (!found?.checkVisibility({ visibilityProperty: true })) throw new Error('no handle shown');
    return found;
  });

  const release = await pressPointerOn(grip);
  await waitFor(() => expect(editor.view.dom.querySelector('.callout')).not.toBeNull());
  await release();

  await waitFor(() => expect(editor.state.selection).toBeInstanceOf(NodeSelection));
  const { node } = editor.state.selection as NodeSelection;
  expect([node.type.name, node.textContent]).toEqual(['jsxComponent', 'One']);
});

test('a handle let go beside itself after the page moved goes back beside its block', async () => {
  const { editor } = await openSharedPage(`${BROKEN_NOTE}\n\nTarget`);
  await userEvent.click(await screen.findByText('Inside'));
  await userEvent.keyboard(
    '{ControlOrMeta>}a{/ControlOrMeta}<Callout title="Fixed">{Enter}{Enter}One{Enter}{Enter}Two{Enter}{Enter}Three{Enter}{Enter}</Callout>',
  );
  const grip = await gripOf(await screen.findByText('Target'));

  const release = await pressPointerOn(grip);
  await waitFor(() => expect(editor.view.dom.querySelector('.callout')).not.toBeNull());
  const line = screen.getByText('Target');
  await release(line);
  await movePointerOnto(line);

  await waitFor(() => {
    const { top, height } = grip.getBoundingClientRect();
    const middle = top + height / 2;
    expect(middle).toBeGreaterThan(line.getBoundingClientRect().top);
    expect(middle).toBeLessThan(line.getBoundingClientRect().bottom);
  });
});
